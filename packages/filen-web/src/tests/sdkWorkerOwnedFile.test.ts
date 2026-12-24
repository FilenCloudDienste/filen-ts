import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Remote } from "comlink"
import type { Contact, File, FilePublicLink, FileVersion, StringifiedClient } from "@filen/sdk-rs"
import type { SdkWorkerApi } from "@/workers/sdk.worker"

// A Shared by me file's row names no stable id, and the SDK refuses such a file for every drive operation: each
// file-taking op has to hand it the user's own file instead.

const DRIVE_ROOT = "00000000-0000-4000-8000-000000000000"

const { exposed, fakeClient } = vi.hoisted(() => {
	const op = () => vi.fn<(...args: unknown[]) => Promise<unknown>>()

	return {
		exposed: new Map<"api", unknown>(),
		fakeClient: {
			root: vi.fn(() => ({ uuid: "00000000-0000-4000-8000-000000000000" })),
			getFileOptional: vi.fn<(uuid: string) => Promise<File | undefined>>(),
			updateFileMetadata: op(),
			moveFile: op(),
			trashFile: op(),
			restoreFile: op(),
			setFavorite: op(),
			listFileVersions: op(),
			restoreFileVersion: op(),
			getFileLinkStatus: op(),
			publicLinkFile: op(),
			updateFileLink: op(),
			removeFileLink: op(),
			shareFile: op(),
			free: vi.fn()
		}
	}
})

vi.mock("@filen/sdk-rs", () => ({
	default: vi.fn(),
	initThreadPool: vi.fn(),
	UnauthClient: { from_config: () => ({ free: vi.fn(), fromStringified: () => fakeClient }) }
}))

vi.mock("comlink", () => ({
	expose: (api: unknown) => {
		exposed.set("api", api)
	},
	proxy: (value: unknown) => value,
	transfer: (value: unknown) => value
}))

await import("@/workers/sdk.worker")

const api = exposed.get("api") as Remote<SdkWorkerApi>

function file(overrides: Partial<File> = {}): File {
	return {
		uuid: crypto.randomUUID(),
		stableUUID: crypto.randomUUID(),
		parent: crypto.randomUUID(),
		size: 1n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1n,
		chunks: 1n,
		canMakeThumbnail: false,
		meta: { type: "decoded", data: { name: "a.txt", mime: "text/plain", modified: 1n, size: 1n, key: "k", version: 2 } },
		...overrides
	}
}

const OWN = file()
// A Shared by me root's row: no stable id, its own uuid as its parent.
const ROW = file({ stableUUID: undefined, parent: OWN.uuid })
const VERSION = { uuid: crypto.randomUUID() } as FileVersion
const LINK = { linkUuid: crypto.randomUUID() } as FilePublicLink
const CONTACT = {} as Contact

type FileOp = [name: string, run: (row: File) => Promise<unknown>, op: ReturnType<typeof vi.fn>]

const OPS: FileOp[] = [
	["renameFile", row => api.renameFile(row, "b.txt"), fakeClient.updateFileMetadata],
	["moveFile", row => api.moveFile(row, null), fakeClient.moveFile],
	["trashFile", row => api.trashFile(row), fakeClient.trashFile],
	["setFavorited", row => api.setFavorited(row, true), fakeClient.setFavorite],
	["listFileVersionsOp", row => api.listFileVersionsOp(row), fakeClient.listFileVersions],
	["restoreFileVersionOp", row => api.restoreFileVersionOp(row, VERSION), fakeClient.restoreFileVersion],
	["getFileLinkStatus", row => api.getFileLinkStatus(row), fakeClient.getFileLinkStatus],
	["createFileLink", row => api.createFileLink(row), fakeClient.publicLinkFile],
	["updateFileLink", row => api.updateFileLink(row, LINK), fakeClient.updateFileLink],
	["removeFileLink", row => api.removeFileLink(row, LINK), fakeClient.removeFileLink],
	["shareFile", row => api.shareFile(row, CONTACT), fakeClient.shareFile]
]

beforeEach(async () => {
	vi.clearAllMocks()
	await api.injectClient("session" as unknown as StringifiedClient)

	for (const [, , op] of OPS) {
		op.mockResolvedValue({ type: "file", ...OWN })
	}

	fakeClient.restoreFile.mockResolvedValue(OWN)
	fakeClient.getFileOptional.mockResolvedValue(OWN)
})

describe("file ops on a Shared by me row", () => {
	it.each(OPS)("%s runs on the user's own file", async (_name, run, op) => {
		await run(ROW)

		expect(fakeClient.getFileOptional).toHaveBeenCalledExactlyOnceWith(ROW.uuid)
		expect(op).toHaveBeenCalledOnce()
		expect(op.mock.calls[0]?.[0]).toBe(OWN)
	})

	it.each(OPS)("%s looks nothing up for a file that names its stable id", async (_name, run, op) => {
		await run(OWN)

		expect(fakeClient.getFileOptional).not.toHaveBeenCalled()
		expect(op.mock.calls[0]?.[0]).toBe(OWN)
	})

	// Someone else's file, or a linked one, never resolves: the lookup answers for the account's own only.
	it.each(OPS)("%s refuses a file that isn't the user's or is gone", async (_name, run, op) => {
		fakeClient.getFileOptional.mockResolvedValue(undefined)

		await expect(run(ROW)).rejects.toMatchObject({ species: "plain", kind: "FileNotFound" })
		expect(op).not.toHaveBeenCalled()
	})

	it.each(OPS)("%s takes a file in the trash for gone", async (_name, run, op) => {
		fakeClient.getFileOptional.mockResolvedValue(file({ parent: "trash" }))

		await expect(run(ROW)).rejects.toMatchObject({ kind: "FileNotFound" })
		expect(op).not.toHaveBeenCalled()
	})

	it("restoreFile takes the file out of the trash: the way back of a trash run on such a row", async () => {
		const trashed = file({ parent: "trash" })

		fakeClient.getFileOptional.mockResolvedValue(trashed)

		await api.restoreFile(ROW)

		expect(fakeClient.restoreFile).toHaveBeenCalledExactlyOnceWith(trashed)
	})

	it("setFavorited never looks a directory up as a file", async () => {
		const dir = {
			uuid: crypto.randomUUID(),
			parent: DRIVE_ROOT,
			color: "default",
			timestamp: 1n,
			favorited: false,
			meta: { type: "decoded", data: { name: "Dir" } }
		} as const

		await api.setFavorited(dir, true)

		expect(fakeClient.getFileOptional).not.toHaveBeenCalled()
		expect(fakeClient.setFavorite).toHaveBeenCalledExactlyOnceWith(dir, true)
	})

	it("asks once for ops that run at the same time", async () => {
		await Promise.all([api.getFileLinkStatus(ROW), api.listFileVersionsOp(ROW)])

		expect(fakeClient.getFileOptional).toHaveBeenCalledOnce()
	})
})
