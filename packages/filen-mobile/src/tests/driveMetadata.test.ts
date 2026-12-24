import { vi, describe, it, expect, beforeEach } from "vitest"

const h = vi.hoisted(() => ({ order: [] as string[] }))

// ─── Module boundary mocks ───────────────────────────────────────────────────
//
// Importing driveMetadata.ts pulls in the SDK + auth/cache/query chain at module
// load. Stub those boundaries so the test stays a fast, isolated unit test.

vi.mock("@filen/sdk-rs", () => ({
	CreatedTime: { Keep: { new: () => ({}) } },
	DirColor: {},
	NonRootNormalItem: {
		File: class {
			constructor(public readonly data: unknown) {}
		}
	},
	NonRootNormalItem_Tags: {}
}))

vi.mock("@/lib/auth", () => ({
	default: { getSdkClients: vi.fn() }
}))

vi.mock("@/lib/cache", () => ({
	default: { cacheNewNormalDir: vi.fn(), cacheNewFile: vi.fn(), cacheDriveItem: vi.fn() }
}))

vi.mock("@/lib/sdkUnwrap", () => ({
	unwrapDirMeta: vi.fn(),
	unwrapFileMeta: vi.fn(),
	unwrapParentUuid: vi.fn(),
	unwrappedDirIntoDriveItem: vi.fn(),
	unwrappedFileIntoDriveItem: vi.fn()
}))

vi.mock("@/features/drive/queries/useDriveItems.query", () => ({
	driveItemsQueryUpdateRoot: vi.fn(() => h.order.push("root")),
	driveItemsQueryUpdateGlobal: vi.fn(() => h.order.push("global"))
}))

vi.mock("@/features/drive/socketCreateBatcher", () => ({ default: { flushNow: () => h.order.push("flush") } }))

// ─── Actual imports ──────────────────────────────────────────────────────────

import { favorite, rename, setDirColor } from "@/features/drive/driveMetadata"
import auth from "@/lib/auth"
import { unwrappedDirIntoDriveItem, unwrappedFileIntoDriveItem, unwrapParentUuid } from "@/lib/sdkUnwrap"
import events from "@/lib/events"
import type { DirColor } from "@filen/sdk-rs"
import type { DriveItem } from "@/types"

// ─── Creates still queued for the listings ───────────────────────────────────

describe("a just uploaded file", () => {
	const item = { type: "file", data: { uuid: "f", favorited: false, decryptedMeta: { name: "a" } } } as unknown as DriveItem

	beforeEach(() => {
		vi.mocked(unwrapParentUuid).mockReturnValue("dir")
		vi.mocked(unwrappedFileIntoDriveItem).mockReturnValue(item)
		vi.mocked(auth.getSdkClients).mockResolvedValue({
			authedSdkClient: {
				// A create can be queued up to the moment the call returns.
				setFavorite: vi.fn(async () => {
					h.order = []

					return { inner: [{ region: "r" }] }
				}),
				updateFileMetadata: vi.fn(async () => {
					h.order = []

					return { region: "r" }
				})
			}
		} as never)
	})

	it.each([
		["favorite", () => favorite({ item, favorited: true }), ["root", "global"]],
		["rename", () => rename({ item, newName: "b" }), ["global"]]
	] as const)("%s lets its queued create land first", async (_, change, writes) => {
		await change()

		expect(h.order[0]).toBe("flush")
		expect(h.order.filter(entry => entry !== "flush")).toEqual(writes)
	})
})

// ─── setDirColor — search/preview self-heal ──────────────────────────────────

describe("setDirColor", () => {
	it("emits driveItemUpdated with the pre-change uuid and the recolored item", async () => {
		const updatedItem = {
			type: "directory",
			data: {
				uuid: "dir-new",
				parent: null
			}
		} as unknown as DriveItem

		vi.mocked(auth.getSdkClients).mockResolvedValue({
			authedSdkClient: {
				setDirColor: vi.fn(async () => ({}))
			}
		} as never)
		vi.mocked(unwrappedDirIntoDriveItem).mockReturnValue(updatedItem)
		vi.mocked(unwrapParentUuid).mockReturnValue(null)

		const updates: { previousUuid: string; item: DriveItem }[] = []
		const sub = events.subscribe("driveItemUpdated", payload => updates.push(payload))

		const original = {
			type: "directory",
			data: {
				uuid: "dir-old"
			}
		} as unknown as DriveItem

		await setDirColor({ item: original, color: "blue" as unknown as DirColor })

		sub.remove()

		expect(updates).toHaveLength(1)
		expect(updates[0]?.previousUuid).toBe("dir-old")
		expect(updates[0]?.item).toBe(updatedItem)
	})
})
