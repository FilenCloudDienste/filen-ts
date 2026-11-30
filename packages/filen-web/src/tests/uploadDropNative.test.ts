import { beforeEach, describe, expect, it, vi } from "vitest"

const { startUploads, startDirectoryUpload } = vi.hoisted(() => ({
	startUploads: vi.fn(),
	startDirectoryUpload: vi.fn()
}))

vi.mock("@/features/drive/lib/upload", () => ({ startUploads }))
vi.mock("@/features/drive/lib/uploadDirectory", () => ({ startDirectoryUpload }))

import { uploadDroppedFiles, uploadFileSet } from "@/features/drive/lib/uploadDrop"

const directory = { name: "Photos", isDirectory: true, isFile: false } as FileSystemEntry

function drop(): { dataTransfer: DataTransfer; file: File } {
	const file = new File([], "Photos")
	const dataTransfer = {
		items: [{ webkitGetAsEntry: () => directory }],
		files: [file]
	} as unknown as DataTransfer

	return { dataTransfer, file }
}

beforeEach(() => {
	vi.clearAllMocks()
})

describe("uploadDroppedFiles and uploadFileSet (desktop and browser alike)", () => {
	it("a drop holding a directory walks it on the page", () => {
		uploadDroppedFiles(drop().dataTransfer, "parent")

		expect(startDirectoryUpload).toHaveBeenCalledExactlyOnceWith({ kind: "entries", entries: [directory] }, "parent")
		expect(startUploads).not.toHaveBeenCalled()
	})

	it("uploads plain dropped files as picked, skipping items that are no entry", () => {
		const file = new File([], "a.txt")
		const dataTransfer = {
			items: [{ webkitGetAsEntry: () => ({ name: "a.txt", isDirectory: false, isFile: true }) }, { webkitGetAsEntry: () => null }],
			files: [file]
		} as unknown as DataTransfer

		uploadDroppedFiles(dataTransfer, "parent")

		expect(startUploads).toHaveBeenCalledWith([file], "parent")
		expect(startDirectoryUpload).not.toHaveBeenCalled()
	})

	it("pasted files without an entry upload as picked", () => {
		const pasted = new File(["x"], "screenshot.png")

		uploadFileSet([pasted], [], "parent")

		expect(startUploads).toHaveBeenCalledExactlyOnceWith([pasted], "parent")
	})
})
