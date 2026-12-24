import { beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { File as SdkFile, NormalDirsAndFiles, UuidStr } from "@filen/sdk-rs"
import type { ConflictAnswer, NameConflict } from "@/features/drive/lib/nameConflicts"

// Convert-on-upload checks a HEIC file's name as the ".jpg" it becomes. One that goes up unconverted (transparent, or a
// failed conversion) must still never land on a name the directory holds or another upload takes.
const { uploadFile, listDirectory, ask, transform } = vi.hoisted(() => ({
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>(),
	listDirectory: vi.fn<(target: unknown) => Promise<NormalDirsAndFiles>>(),
	ask: vi.fn<(args: { conflicts: readonly NameConflict[] }) => Promise<ConflictAnswer | null>>(),
	transform: vi.fn<(bytes: Uint8Array) => Promise<Blob | null>>()
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: { uploadFile, listDirectory, cancelTransfer: vi.fn(), getUserInfo: vi.fn(), setProgressSink: vi.fn() }
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(), dismiss: vi.fn() } }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted: vi.fn() }))
vi.mock("@/features/drive/lib/nameConflictAsk", () => ({ askNameConflicts: ask }))
vi.mock("@/features/drive/lib/heicUpload", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/drive/lib/heicUpload")>()),
	defaultHeicUploadDeps: { convert: { transform }, readPreference: () => Promise.resolve(true) }
}))

import { startUploads } from "@/features/drive/lib/upload"
import { startDirectoryUpload } from "@/features/drive/lib/uploadDirectory"
import { claimUploadName, claimedUploadNames, discardUploadClaims } from "@/features/drive/lib/uploadClaims"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY } from "@/queries/account"
import { discardListingPatches } from "@/features/drive/queries/drive"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"

function sdkFile(name: string, parent: UuidStr): SdkFile {
	return {
		uuid: testUuid(`file-${name}-${parent}`),
		stableUUID: undefined,
		parent,
		size: 4n,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "image/heic", modified: 1n, size: 4n, key: "k", version: 2 } }
	}
}

function browserFile(name: string): File {
	return new File([new Uint8Array(4)], name)
}

function fileEntry(name: string): FileSystemEntry {
	return {
		name,
		isFile: true,
		isDirectory: false,
		file: (resolve: (file: File) => void) => {
			resolve(browserFile(name))
		}
	} as unknown as FileSystemEntry
}

let dirCounter = 0

function nextDir(): UuidStr {
	dirCounter++

	return testUuid(`upload-heic${String(dirCounter)}`)
}

// The two uploads that check names at the top level, each given picked files.
const UPLOADS: [string, (names: string[], dir: UuidStr) => Promise<void>][] = [
	["startUploads", (names, dir) => startUploads(names.map(browserFile), dir)],
	["startDirectoryUpload", (names, dir) => startDirectoryUpload({ kind: "entries", entries: names.map(fileEntry) }, dir)]
]

function holds(dir: UuidStr, ...names: string[]): void {
	listDirectory.mockResolvedValue({ dirs: [], files: names.map(name => sdkFile(name, dir)) })
}

function uploadedNames(): string[] {
	return uploadFile.mock.calls.map(([, , file]) => file.name).sort()
}

beforeEach(() => {
	vi.clearAllMocks()
	queryClient.clear()
	discardListingPatches()
	discardUploadClaims()
	socketAuthenticated()
	onlineManager.setOnline(true)
	useTransfersStore.setState({ transfers: [] })
	queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed: 0n, maxStorage: 1n << 40n })
	uploadFile.mockImplementation((parent, _id, file) => Promise.resolve(sdkFile(file.name, (parent ?? testUuid("root")) as UuidStr)))
	transform.mockResolvedValue(null)
})

describe.each(UPLOADS)("%s — names of HEIC files that go up unconverted", (_name, upload) => {
	it("keeps the picked name when it is free", async () => {
		const dir = nextDir()

		holds(dir, "other.heic")
		await upload(["logo.heic"], dir)

		expect(ask).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["logo.heic"])
	})

	it("numbers the name when the directory holds it, instead of making a new version of that file", async () => {
		const dir = nextDir()

		holds(dir, "Logo.heic")
		await upload(["logo.heic"], dir)

		expect(ask).not.toHaveBeenCalled()
		expect(uploadedNames()).toEqual(["logo (1).heic"])
		expect(listDirectory).toHaveBeenCalledOnce()
	})

	it("numbers the name when the conversion failed too", async () => {
		const dir = nextDir()

		transform.mockRejectedValue(new Error("decode failed"))
		holds(dir, "logo.heic")
		await upload(["logo.heic"], dir)

		expect(uploadedNames()).toEqual(["logo (1).heic"])
	})

	it("numbers the name when another upload into the directory claims it", async () => {
		const dir = nextDir()

		holds(dir)

		const release = claimUploadName(dir, "logo.heic", "file")

		await upload(["logo.heic"], dir)
		release()

		expect(uploadedNames()).toEqual(["logo (1).heic"])
	})

	it("carries a Keep both given for the converted name over", async () => {
		const dir = nextDir()

		holds(dir, "logo.jpg")
		ask.mockResolvedValue({ choices: ["keepBoth"], nested: "replace" })
		await upload(["logo.heic"], dir)

		expect(ask.mock.calls[0]?.[0].conflicts.map(conflict => conflict.name)).toEqual(["logo.jpg"])
		expect(uploadedNames()).toEqual(["logo (1).heic"])
	})

	it("replaces only the converted name the user was asked about", async () => {
		const dir = nextDir()

		holds(dir, "logo.jpg", "logo.heic")
		ask.mockResolvedValue({ choices: ["replace"], nested: "replace" })
		await upload(["logo.heic"], dir)

		expect(uploadedNames()).toEqual(["logo (1).heic"])
	})

	it("uploads a converted file under the name that was checked, whatever holds the picked one", async () => {
		const dir = nextDir()

		transform.mockResolvedValue(new Blob([new Uint8Array(2)], { type: "image/jpeg" }))
		holds(dir, "logo.heic")
		await upload(["logo.heic"], dir)

		expect(uploadedNames()).toEqual(["logo.jpg"])
	})

	it("claims the unconverted name until the upload settled", async () => {
		const dir = nextDir()
		const sent = Promise.withResolvers<SdkFile>()

		uploadFile.mockReturnValueOnce(sent.promise)
		holds(dir, "logo.heic")

		const done = upload(["logo.heic"], dir)

		await vi.waitFor(() => {
			expect(uploadFile).toHaveBeenCalledOnce()
		})
		expect(claimedUploadNames(dir)?.has("logo (1).heic")).toBe(true)

		sent.resolve(sdkFile("logo (1).heic", dir))
		await done

		expect(claimedUploadNames(dir)).toBeUndefined()
	})
})

describe("startUploads — two HEIC files of one name going up unconverted", () => {
	it("gives each its own name", async () => {
		const dir = nextDir()

		holds(dir)
		ask.mockResolvedValue({ choices: ["keepBoth"], nested: "replace" })
		await startUploads([browserFile("logo.heic"), browserFile("logo.heic")], dir)

		expect(uploadedNames()).toEqual(["logo (1).heic", "logo.heic"])
	})

	it("keeps a prompted file off the name one of the same pick took and settled while the prompt was open", async () => {
		const dir = nextDir()
		const answer = Promise.withResolvers<ConflictAnswer | null>()

		holds(dir, "logo.jpg")
		ask.mockReturnValue(answer.promise)

		const done = startUploads([browserFile("logo (1).heic"), browserFile("logo.heic")], dir)

		await vi.waitFor(() => {
			expect(uploadFile).toHaveBeenCalledOnce()
			expect(claimedUploadNames(dir)?.has("logo (1).heic")).toBe(false)
		})

		answer.resolve({ choices: ["keepBoth"], nested: "replace" })
		await done

		expect(uploadedNames()).toEqual(["logo (1).heic", "logo (2).heic"])
	})
})
