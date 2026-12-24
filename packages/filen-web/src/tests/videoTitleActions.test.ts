import { beforeEach, describe, expect, it, vi } from "vitest"

// A stacked movie downloads whole or not at all: the index leaves out what it can't find.

const { playableFiles, startDownloads } = vi.hoisted(() => ({
	playableFiles: vi.fn<(stableUuids: string[]) => Promise<{ uuid: string }[]>>(),
	startDownloads: vi.fn(() => Promise.resolve())
}))

vi.mock("@/features/videos/lib/index", () => ({ videoLibrary: { playableFiles } }))
vi.mock("@/features/drive/lib/item", () => ({ narrowItem: (file: { uuid: string }) => ({ type: "file", data: file }) }))
vi.mock("@/features/drive/lib/reveal", () => ({ defaultRevealDeps: {}, runOpenContainingDirectory: vi.fn() }))
vi.mock("@/features/drive/lib/download", () => ({ startDownloads }))

import { downloadVideoFile } from "@/features/videos/lib/titleActions"

beforeEach(() => {
	playableFiles.mockReset()
})

describe("downloadVideoFile", () => {
	it("downloads every part", async () => {
		playableFiles.mockResolvedValue([{ uuid: "cd1" }, { uuid: "cd2" }])

		expect(await downloadVideoFile(["cd1", "cd2"])).toBe(true)
		expect(playableFiles).toHaveBeenCalledExactlyOnceWith(["cd1", "cd2"])
		expect(startDownloads).toHaveBeenCalledExactlyOnceWith([
			{ type: "file", data: { uuid: "cd1" } },
			{ type: "file", data: { uuid: "cd2" } }
		])
	})

	it("starts nothing when a part is gone", async () => {
		playableFiles.mockResolvedValue([{ uuid: "cd1" }])

		expect(await downloadVideoFile(["cd1", "cd2"])).toBe(false)
		expect(startDownloads).not.toHaveBeenCalled()
	})
})
