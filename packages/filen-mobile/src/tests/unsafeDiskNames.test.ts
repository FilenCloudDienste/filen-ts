/**
 * Whoever wrote an item chose its name, and the server cannot see it. A name such as "../../files/x.jpg" must never
 * leave the directory the item is saved into. Runs on the encoding-faithful expo-file-system mock, whose Paths.join
 * collapses ".." like the real one.
 */
import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockDownload, mockCopyToMediaStore, mockUnlink, mockSaveToLibraryAsync } = vi.hoisted(() => ({
	mockDownload: vi.fn(),
	mockCopyToMediaStore: vi.fn(),
	mockUnlink: vi.fn(),
	mockSaveToLibraryAsync: vi.fn()
}))

vi.mock("expo-crypto", async () => await import("@/tests/mocks/expoCrypto"))

vi.mock("expo-file-system", async () => await import("@/tests/mocks/strictUriExpoFileSystem"))

vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))

vi.mock("@/constants", async () => await import("@/tests/mocks/constants"))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))

vi.mock("react-native-blob-util", () => ({
	default: {
		media: { copyToMediaStore: mockCopyToMediaStore },
		fs: {
			dirs: { LegacyDownloadDir: "/public/Download" },
			exists: async () => true,
			unlink: mockUnlink
		}
	}
}))

vi.mock("@/features/transfers/transfers", () => ({
	default: { download: mockDownload }
}))

vi.mock("expo-media-library/legacy", () => ({ saveToLibraryAsync: mockSaveToLibraryAsync }))

vi.mock("@/hooks/useMediaPermissions", () => ({ hasAllNeededMediaPermissions: vi.fn() }))

vi.mock("@/lib/alerts", () => ({ default: { error: vi.fn() } }))

vi.mock("@/lib/i18n", () => ({ default: { t: (key: string) => key } }))

import { Platform } from "react-native"
import * as FileSystem from "expo-file-system"
import { strictFs, strictFsHelpers } from "@/tests/mocks/strictUriExpoFileSystem"
import { downloadDriveItemToDevice, downloadFileItemToTmp, saveDriveItemToPhotos } from "@/features/drive/driveDownload"
import { diskName } from "@/lib/diskName"
import type { DriveItem } from "@/types"

function makeItem(type: "file" | "directory", name: string): DriveItem {
	return {
		type,
		data: {
			uuid: "11111111-1111-4111-8111-111111111111",
			size: 1n,
			undecryptable: false,
			decryptedMeta: { name, mime: "image/jpeg", size: 1n, modified: 1000, created: 1000 }
		}
	} as unknown as DriveItem
}

const UNSAFE_NAMES: [string, string][] = [
	["../../../document/x.jpg", ".._.._.._document_x.jpg"],
	["../x.jpg", ".._x.jpg"],
	["..", "__"],
	[".", "_"],
	["", "_"],
	["a/b.jpg", "a_b.jpg"],
	["a\u0000b.jpg", "a_b.jpg"]
]

// Everything the app keeps next to the places it saves into.
const APP_FILES = ["file:///document/sqlite.db", "file:///document/Downloads/old.txt", "file:///cache/filen-tmp/other/upload.bin"]

beforeEach(() => {
	strictFs.clear()
	mockUnlink.mockReset().mockResolvedValue(undefined)
	mockCopyToMediaStore.mockReset().mockResolvedValue(undefined)
	mockSaveToLibraryAsync.mockReset().mockResolvedValue(undefined)

	for (const uri of APP_FILES) {
		new FileSystem.File(uri).parentDirectory.create({ intermediates: true, idempotent: true })
		strictFs.set(uri, new Uint8Array([1]))
	}

	mockDownload.mockReset().mockImplementation(async ({ destination }: { destination: FileSystem.File | FileSystem.Directory }) => {
		if (destination instanceof FileSystem.File) {
			destination.writeSync("new")

			return { files: [destination], directories: [] }
		}

		destination.create()
		new FileSystem.File(destination, "inner.txt").writeSync("new")

		return { errors: [], scanErrors: [] }
	})
})

function newFiles(): string[] {
	return [...strictFs].filter(([uri, entry]) => entry !== "dir" && !APP_FILES.includes(uri)).map(([uri]) => uri)
}

function expectAppFilesUntouched(): void {
	expect(APP_FILES.map(uri => strictFs.get(uri))).toEqual(APP_FILES.map(() => new Uint8Array([1])))
}

function stagedUris(): string[] {
	return mockDownload.mock.calls.map(([{ destination }]) => (destination as FileSystem.File).uri)
}

describe("diskName", () => {
	it.each(["photo.jpg", "a\\b.txt", "Mu\u0308ll.pdf", "..hidden", "...", " ..", "%2e%2e", "50% off.jpg", "x".repeat(300)])(
		"keeps %s, which is a single component, as it is",
		name => {
			expect(diskName(name)).toBe(name)
		}
	)

	it.each(UNSAFE_NAMES)("replaces %j with %j", (name, safe) => {
		expect(diskName(name)).toBe(safe)
	})
})

describe.each(["ios", "android"] as const)("unsafe names on %s", os => {
	beforeEach(() => {
		Platform.OS = os

		return () => {
			Platform.OS = "ios"
		}
	})

	it.each(UNSAFE_NAMES)("Download saves the file %j as %j and deletes nothing else", async (name, safe) => {
		const staged: string[] = []

		mockDownload.mockImplementation(async ({ destination }: { destination: FileSystem.File }) => {
			staged.push(destination.uri)
			destination.writeSync("new")

			return { files: [destination], directories: [] }
		})

		expect((await downloadDriveItemToDevice({ item: makeItem("file", name) })).success).toBe(true)

		expect(staged[0]).toMatch(/^file:\/\/\/cache\/filen-tmp\/mock-uuid-\d+\/[^/]+$/)
		expectAppFilesUntouched()

		if (os === "ios") {
			expect(newFiles()).toEqual([`file:///document/Downloads/${safe}`])
		} else {
			expect(newFiles()).toEqual([])
			expect(mockUnlink.mock.calls).toEqual([[`/public/Download/Filen/${safe}`]])
			expect(mockCopyToMediaStore.mock.lastCall?.[0]).toEqual({ name: safe, parentFolder: "Filen", mimeType: "image/jpeg" })
		}
	})

	it.each(UNSAFE_NAMES)("Download saves the directory %j as %j and deletes nothing else", async (name, safe) => {
		expect((await downloadDriveItemToDevice({ item: makeItem("directory", name) })).success).toBe(true)

		expectAppFilesUntouched()

		if (os === "ios") {
			expect(newFiles()).toEqual([`file:///document/Downloads/${safe}/inner.txt`])
		} else {
			expect(newFiles()).toEqual([])
			expect(mockUnlink.mock.calls).toEqual([[`/public/Download/Filen/${safe}/inner.txt`]])
			expect(mockCopyToMediaStore.mock.lastCall?.[0]).toMatchObject({ name: "inner.txt", parentFolder: `Filen/${safe}` })
		}
	})

	it.each(UNSAFE_NAMES)("Save to photos and Export stage %j inside a directory of their own", async name => {
		await saveDriveItemToPhotos(makeItem("file", name))

		expect(newFiles()).toEqual([])

		const file = await downloadFileItemToTmp(makeItem("file", name))

		file?.parentDirectory.delete()

		for (const uri of stagedUris()) {
			expect(uri).toMatch(/^file:\/\/\/cache\/filen-tmp\/mock-uuid-\d+\/[^/]+$/)
		}

		expect(newFiles()).toEqual([])
		expectAppFilesUntouched()
	})
})

it("iOS: an incomplete directory finds the previous copies of files whose names are percent-encoded on disk", async () => {
	const names = ["50% [off] #1.txt", "Sub Directory/50%25 ^x|.txt"]

	mockDownload.mockImplementation(async ({ destination }: { destination: FileSystem.Directory }) => {
		for (const name of names) {
			strictFsHelpers.writeFileAt(destination.uri, name, new Uint8Array([mockDownload.mock.calls.length]))
		}

		return { errors: [{ path: "/big.bin", error: new Error("entry failed") }], scanErrors: [] }
	})

	await downloadDriveItemToDevice({ item: makeItem("directory", "100% mine") })

	const saved = newFiles()

	await downloadDriveItemToDevice({ item: makeItem("directory", "100% mine") })

	expect(saved).toHaveLength(names.length)
	expect(newFiles().sort()).toEqual(saved.sort())
	expect(saved.map(uri => strictFs.get(uri))).toEqual(names.map(() => new Uint8Array([2])))
})
