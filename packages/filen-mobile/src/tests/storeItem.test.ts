import { vi, describe, it, expect, beforeEach } from "vitest"

const h = vi.hoisted(() => ({
	storeFile: vi.fn(),
	storeDirectory: vi.fn(),
	appendOfflineSyncErrors: vi.fn(),
	findOwnDirectory: vi.fn()
}))

vi.mock("@/features/offline/offline", () => ({ default: { storeFile: h.storeFile, storeDirectory: h.storeDirectory } }))
vi.mock("@/features/offline/store/useOffline.store", () => ({ appendOfflineSyncErrors: h.appendOfflineSyncErrors }))
vi.mock("@/features/drive/driveSelectors", () => ({
	isFileItem: (item: { type: string }) => item.type === "file" || item.type === "sharedFile" || item.type === "sharedRootFile"
}))

vi.mock("@filen/sdk-rs", async () => await import("@/tests/mocks/sdkRs"))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/features/drive/ownDirectory", () => ({ findOwnDirectory: h.findOwnDirectory }))

import { storeItemOffline } from "@/features/offline/storeItem"
import type { DriveItem } from "@/types"
import type { OfflineParent } from "@/features/offline/offlineHelpers"

const parent = { tag: "parent" } as unknown as OfflineParent

describe("storeItemOffline", () => {
	beforeEach(() => {
		vi.clearAllMocks()
	})

	it("stores a file without touching the offline error list", async () => {
		const item = { type: "file", data: { uuid: "f" } } as unknown as DriveItem

		await storeItemOffline({ item, parent })

		expect(h.storeFile).toHaveBeenCalledWith({ file: item, parent })
		expect(h.storeDirectory).not.toHaveBeenCalled()
		expect(h.appendOfflineSyncErrors).not.toHaveBeenCalled()
	})

	it("stores a directory and surfaces only its degraded warnings", async () => {
		const item = { type: "directory", data: { uuid: "d" } } as unknown as DriveItem
		const degraded = { uuid: "a", degraded: true }

		h.storeDirectory.mockResolvedValue([degraded, { uuid: "b" }, { uuid: "c", degraded: false }])

		await storeItemOffline({ item, parent })

		expect(h.storeDirectory).toHaveBeenCalledWith({ directory: item, parent })
		expect(h.appendOfflineSyncErrors).toHaveBeenCalledWith([degraded])
	})

	it("looks up a directory known by uuid only, once for the files under it", async () => {
		const files = ["f1", "f2"].map(uuid => ({ type: "file", data: { uuid } }) as unknown as DriveItem)
		const dir = { tag: "Dir", inner: [{ uuid: "album" }] }

		h.findOwnDirectory.mockResolvedValue(dir)
		await Promise.all(files.map(item => storeItemOffline({ item, parent: { kind: "uuid", uuid: "album" } })))

		expect(h.findOwnDirectory).toHaveBeenCalledExactlyOnceWith("album")

		for (const file of files) {
			expect(h.storeFile).toHaveBeenCalledWith({ file, parent: expect.objectContaining({ tag: "Normal", inner: [dir] }) })
		}

		h.findOwnDirectory.mockResolvedValue(null)

		await expect(storeItemOffline({ item: files[0] as DriveItem, parent: { kind: "uuid", uuid: "album" } })).rejects.toThrow(
			"directory_not_found"
		)
		expect(h.storeFile).toHaveBeenCalledTimes(2)
	})

	it("propagates a store failure", async () => {
		const item = { type: "directory", data: { uuid: "d" } } as unknown as DriveItem

		h.storeDirectory.mockRejectedValue(new Error("boom"))

		await expect(storeItemOffline({ item, parent })).rejects.toThrow("boom")
		expect(h.appendOfflineSyncErrors).not.toHaveBeenCalled()
	})
})
