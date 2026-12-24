import { beforeEach, describe, expect, it, vi } from "vitest"
import { onlineManager } from "@tanstack/react-query"
import type { Dir, File as SdkFile, NormalDirsAndFiles, UserInfo, UuidStr } from "@filen/sdk-rs"
import type { ConflictAnswer, NameConflict } from "@/features/drive/lib/nameConflicts"

// startDirectoryUpload's top-level plan end to end: the real walk, conflict check, naming, quota pre-flight and merge,
// with the sdk client, the query client and the prompt mocked down.
const { createDirectory, uploadFile, listDirectory, getUserInfo, ask, toast } = vi.hoisted(() => ({
	createDirectory: vi.fn<(parentUuid: string | null, name: string) => Promise<Dir>>(),
	uploadFile: vi.fn<(parentUuid: string | null, transferId: string, file: File, runId?: string) => Promise<SdkFile>>(),
	listDirectory: vi.fn<(target: { uuid?: string }) => Promise<NormalDirsAndFiles>>(),
	getUserInfo: vi.fn<() => Promise<UserInfo>>(),
	ask: vi.fn<(args: { conflicts: readonly NameConflict[] }) => Promise<ConflictAnswer | null>>(),
	toast: { success: vi.fn(), error: vi.fn(), loading: vi.fn(() => "scan"), dismiss: vi.fn() }
}))

vi.mock("@/lib/sdk/client", () => ({
	sdkApi: {
		createDirectory,
		uploadFile,
		listDirectory,
		getUserInfo,
		openTransferRun: vi.fn(),
		releaseJob: vi.fn(),
		cancelTransfer: vi.fn(),
		setProgressSink: vi.fn(),
		uploadNames: (names: string[]) => fakeUploadNames(names)
	}
}))
vi.mock("@/queries/client", async () => ({ queryClient: (await import("@/tests/testQueryClient")).createTestQueryClient() }))
vi.mock("sonner", () => ({ toast }))
vi.mock("@/features/transfers/lib/transferStartToast", () => ({ toastTransferStarted }))
vi.mock("@/features/drive/lib/nameConflictAsk", () => ({ askNameConflicts: ask }))

const { toastTransferStarted } = vi.hoisted(() => ({ toastTransferStarted: vi.fn() }))

import "@/lib/i18n"
import { startDirectoryUpload } from "@/features/drive/lib/uploadDirectory"
import { discardUploadClaims } from "@/features/drive/lib/uploadClaims"
import { useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { useReminderStore } from "@/features/shell/store/useReminderStore"
import { cancelTransfers } from "@/features/transfers/lib/control"
import { queryClient } from "@/queries/client"
import { ACCOUNT_QUERY_KEY, fetchAccount } from "@/queries/account"
import { discardListingPatches } from "@/features/drive/queries/drive"
import { socketAuthenticated } from "@/lib/sdk/socketSession"
import { testUuid } from "@/tests/support/uuid"
import { testUserInfo } from "@/tests/support/userInfo"
import { fakeUploadNames } from "@/tests/support/uploadNames"
import { directoryEntry, fileEntry, lastReadDirectoryEntry, unreadableDirectoryEntry } from "@/tests/support/fileSystemEntries"

function sdkDir(name: string, parent: string): Dir {
	return {
		uuid: testUuid(`${parent}/${name}`),
		parent: parent as UuidStr,
		color: "default",
		timestamp: 1n,
		favorited: false,
		meta: { type: "decoded", data: { name } }
	}
}

function sdkFile(name: string, parent: string): SdkFile {
	return {
		uuid: testUuid(`file-${name}-${parent}`),
		stableUUID: undefined,
		parent: parent as UuidStr,
		size: 4n,
		favorited: false,
		region: "",
		bucket: "",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name, mime: "text/plain", modified: 1n, size: 4n, key: "k", version: 2 } }
	}
}

let counter = 0
let target: UuidStr
// What each directory of the drive holds, by uuid.
let remote: Map<string, NormalDirsAndFiles>

// "<parent>/<name>=<content>" per uploaded file, the target as ".".
async function uploads(): Promise<string[]> {
	const names = new Map([[target as string, "."]])

	for (const [parent, name] of createDirectory.mock.calls) {
		names.set(testUuid(`${parent ?? "root"}/${name}`), name)
	}

	for (const entry of remote.get(target)?.dirs ?? []) {
		names.set(entry.uuid, entry.meta.type === "decoded" ? entry.meta.data.name : "")
	}

	const lines = await Promise.all(
		uploadFile.mock.calls.map(
			async ([parent, , file]) => `${names.get(parent ?? "") ?? String(parent)}/${file.name}=${await file.text()}`
		)
	)

	return lines.sort()
}

function drop(...entries: FileSystemEntry[]): Promise<void> {
	return startDirectoryUpload({ kind: "entries", entries }, target)
}

function account(storageUsed: bigint, maxStorage: bigint): void {
	queryClient.setQueryData(ACCOUNT_QUERY_KEY, { storageUsed, maxStorage })
	getUserInfo.mockResolvedValue(testUserInfo({ storageUsed, maxStorage }))
}

beforeEach(async () => {
	vi.clearAllMocks()
	getUserInfo.mockResolvedValue(testUserInfo({}))
	await fetchAccount()
	queryClient.clear()
	discardListingPatches()
	discardUploadClaims()
	socketAuthenticated()
	onlineManager.setOnline(true)
	useTransfersStore.setState({ transfers: [], uploadBatches: {} })
	useReminderStore.getState().closeStorageFull()
	account(0n, 1n << 40n)

	counter++
	target = testUuid(`plan-target-${String(counter)}`)
	remote = new Map()
	listDirectory.mockImplementation(({ uuid }) => Promise.resolve(remote.get(uuid ?? "") ?? { dirs: [], files: [] }))
	createDirectory.mockImplementation((parent, name) => Promise.resolve(sdkDir(name, parent ?? "root")))
	uploadFile.mockImplementation((parent, _id, file) => Promise.resolve(sdkFile(file.name, parent ?? "root")))
})

describe("a drop holding the same top-level name twice", () => {
	const mixed = (): FileSystemEntry[] => [directoryEntry("dir", []), fileEntry("readme.txt", "A"), fileEntry("readme.txt", "B")]
	const twins = (): FileSystemEntry[] => [
		directoryEntry("photos", [fileEntry("1.jpg", "A"), directoryEntry("sub", [fileEntry("s.jpg", "A")])]),
		directoryEntry("photos", [fileEntry("1.jpg", "B"), directoryEntry("sub", [fileEntry("s.jpg", "B")])])
	]

	it.each([
		["Skip", { choices: ["skip"], nested: "replace" } satisfies ConflictAnswer],
		["a dismissed prompt", null]
	])("leaves out only the file that clashes on %s", async (_name, answer) => {
		ask.mockResolvedValue(answer)

		await drop(...mixed())

		expect(ask.mock.calls[0]?.[0].conflicts).toMatchObject([{ index: 2, name: "readme.txt" }])
		expect(await uploads()).toEqual(["./readme.txt=A"])
	})

	it("numbers only the file that clashes on Keep both", async () => {
		ask.mockResolvedValue({ choices: ["keepBoth"], nested: "replace" })

		await drop(...mixed())

		expect(await uploads()).toEqual(["./readme (1).txt=B", "./readme.txt=A"])
	})

	it("answers each apart when the target holds the name too", async () => {
		remote.set(target, { dirs: [], files: [sdkFile("readme.txt", target)] })
		ask.mockResolvedValue({ choices: ["replace", "skip"], nested: "replace" })

		await drop(...mixed())

		expect(await uploads()).toEqual(["./readme.txt=A"])
	})

	it("leaves out only the second directory on Skip", async () => {
		ask.mockResolvedValue({ choices: ["skip"], nested: "replace" })

		await drop(...twins())

		expect(createDirectory.mock.calls.map(([, name]) => name)).toEqual(["photos", "sub"])
		expect(await uploads()).toEqual(["photos/1.jpg=A", "sub/s.jpg=A"])
	})

	it("uploads the second directory under a number on Keep both, each with a row of its picked name", async () => {
		ask.mockResolvedValue({ choices: ["keepBoth"], nested: "replace" })

		await drop(...twins())

		expect(createDirectory.mock.calls.filter(([parent]) => parent === target).map(([, name]) => name)).toEqual(["photos", "photos (1)"])
		expect(await uploads()).toEqual(["photos (1)/1.jpg=B", "photos/1.jpg=A", "sub/s.jpg=A", "sub/s.jpg=B"])
	})

	it("writes both into one remote directory on Merge, replacing nothing, their key nowhere to be seen", async () => {
		ask.mockResolvedValue({ choices: ["merge"], nested: "replace" })
		uploadFile.mockImplementation((parent, _id, file) =>
			file.name === "s.jpg" ? Promise.reject(new Error("nope")) : Promise.resolve(sdkFile(file.name, parent ?? "root"))
		)

		await drop(...twins())

		expect(new Set(createDirectory.mock.calls.map(([parent, name]) => `${parent ?? "root"}/${name}`))).toEqual(
			new Set([`${target}/photos`, `${testUuid(`${target}/photos`)}/sub`])
		)

		const lines = await uploads()

		expect(lines.filter(line => line.startsWith("photos/")).map(line => line.split("=")[0])).toEqual([
			"photos/1 (1).jpg",
			"photos/1.jpg"
		])
		expect(
			useTransfersStore
				.getState()
				.transfers.map(row => row.name)
				.sort()
		).toEqual(["photos", "photos", "photos/sub/s.jpg"])
		expect(toastTransferStarted).toHaveBeenCalledExactlyOnceWith(
			{ direction: "upload", name: "photos", count: 2, noun: "items" },
			"scan"
		)
	})
})

describe("unreadable entries of a directory left out", () => {
	const photos = (): FileSystemEntry => directoryEntry("photos", [fileEntry("a.jpg"), unreadableDirectoryEntry("locked")])

	it.each([
		["Skip", { choices: ["skip"], nested: "replace" } satisfies ConflictAnswer],
		["a dismissed prompt", null]
	])("says nothing on %s", async (_name, answer) => {
		remote.set(target, { dirs: [sdkDir("photos", target)], files: [] })
		ask.mockResolvedValue(answer)

		await drop(photos())

		expect(createDirectory).not.toHaveBeenCalled()
		expect(uploadFile).not.toHaveBeenCalled()
		expect(toast.error).not.toHaveBeenCalled()
		expect(toast.dismiss).toHaveBeenCalledWith("scan")
	})

	it("says nothing of a directory cancelled once some of it could not be read", async () => {
		const cancelling = lastReadDirectoryEntry("slow", () => {
			cancelTransfers(Object.keys(useTransfersStore.getState().uploadBatches))
		})

		await drop(directoryEntry("photos", [unreadableDirectoryEntry("locked"), cancelling]))

		expect(createDirectory).not.toHaveBeenCalled()
		expect(toast.error).not.toHaveBeenCalled()
	})

	it("counts only the kept directory's", async () => {
		remote.set(target, { dirs: [sdkDir("photos", target)], files: [] })
		ask.mockResolvedValue({ choices: ["skip"], nested: "replace" })

		await drop(photos(), directoryEntry("docs", [fileEntry("d.txt")]))

		expect(toast.error).not.toHaveBeenCalled()
		expect(toast.success).toHaveBeenCalledExactlyOnceWith("2 items uploaded")

		await drop(photos(), directoryEntry("more", [unreadableDirectoryEntry("locked")]))

		expect(toast.error).toHaveBeenCalledExactlyOnceWith("1 item uploaded, 1 failed")
	})
})

describe("the quota pre-flight of a merge", () => {
	const PHOTOS = (): Dir => sdkDir("photos", target)

	beforeEach(() => {
		remote.set(target, { dirs: [PHOTOS(), sdkDir("docs", target)], files: [] })
		remote.set(PHOTOS().uuid, { dirs: [], files: [sdkFile("held.bin", PHOTOS().uuid)] })
	})

	it("leaves out the files of a directory merged with Skip, whose held names need no storage", async () => {
		account(0n, 15n)
		ask.mockResolvedValue({ choices: ["merge"], nested: "skip" })

		await drop(directoryEntry("photos", [fileEntry("held.bin", "0123456789"), fileEntry("new.bin", "0123456789")]))

		expect(await uploads()).toEqual(["photos/new.bin=0123456789"])
		expect(useReminderStore.getState().storageFullRequested).toBe(false)
	})

	it("still counts what is replaced, a directory merged with another policy beside it included", async () => {
		account(0n, 15n)
		ask.mockResolvedValue({ choices: ["merge", "merge"], nested: ["skip", "replace"] })

		await drop(
			directoryEntry("photos", [fileEntry("held.bin", "0123456789")]),
			directoryEntry("docs", [fileEntry("big.bin", "0123456789abcdefghij")])
		)

		expect(uploadFile).not.toHaveBeenCalled()
		expect(useReminderStore.getState().storageFullRequested).toBe(true)
	})
})
