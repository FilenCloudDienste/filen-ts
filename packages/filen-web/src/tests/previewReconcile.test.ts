import { describe, expect, it } from "vitest"
import type { DirMeta, File, FileMeta } from "@filen/sdk-rs"
import { narrowItem, type DriveItem } from "@/features/drive/lib/item"
import {
	reconcilePreviewDialog,
	reconcilePreviewSources,
	removePreviewDialogItem,
	stepPreviewDialog,
	type PreviewDialogFields
} from "@/features/preview/lib/previewReconcile"
import { setPreviewDirty } from "@/features/preview/store/usePreviewUnsavedGuard"
import { testUuid } from "@/tests/support/uuid"
import { mockDir, receiverRow } from "@/tests/fixtures/sdk"

function mockFile(overrides: Partial<File> = {}): File {
	return {
		uuid: testUuid("file"),
		stableUUID: undefined,
		parent: testUuid("parent"),
		size: 1_024n,
		favorited: false,
		region: "de-1",
		bucket: "filen-1",
		timestamp: 1_700_000_000_000n,
		chunks: 1n,
		canMakeThumbnail: true,
		meta: {
			type: "decoded",
			data: { name: "report.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		},
		...overrides
	}
}

function fileAt(label: string): DriveItem {
	return narrowItem(mockFile({ uuid: testUuid(label) }))
}

describe("reconcilePreviewSources — removed", () => {
	it("drops the removed slot and keeps the current item visible when an earlier slot goes", () => {
		const items = [fileAt("a"), fileAt("b"), fileAt("c")]
		const next = reconcilePreviewSources({ items, index: 2 }, { type: "removed", uuid: testUuid("a") })

		expect(next).not.toBeNull()
		expect(next?.items.map(item => item.data.uuid)).toEqual([testUuid("b"), testUuid("c")])
		// index steps back one so the same item (c) stays under the anchor.
		expect(next?.index).toBe(1)
	})

	it("advances to the neighbour when the current slot is removed", () => {
		const items = [fileAt("a"), fileAt("b"), fileAt("c")]
		const next = reconcilePreviewSources({ items, index: 1 }, { type: "removed", uuid: testUuid("b") })

		expect(next?.index).toBe(1)
		expect(next?.items.map(item => item.data.uuid)).toEqual([testUuid("a"), testUuid("c")])
	})

	it("clamps to the new last slot when the removed current item was last", () => {
		const items = [fileAt("a"), fileAt("b")]
		const next = reconcilePreviewSources({ items, index: 1 }, { type: "removed", uuid: testUuid("b") })

		expect(next?.index).toBe(0)
	})

	it("returns null (close) when the only remaining slot is removed", () => {
		const items = [fileAt("a")]
		const next = reconcilePreviewSources({ items, index: 0 }, { type: "removed", uuid: testUuid("a") })

		expect(next).toBeNull()
	})

	it("leaves state untouched when the uuid is not in the pager", () => {
		const state = { items: [fileAt("a")], index: 0 }
		const next = reconcilePreviewSources(state, { type: "removed", uuid: testUuid("z") })

		expect(next).toBe(state)
	})

	it("a repeated removal of the same uuid no-ops — the overlay's local removal and the socket echo of the same mutation converge", () => {
		// Trashing the open item from the preview's own menu removes its slot twice in the real app: once
		// from the local success handler and once from the server's socket echo, in EITHER order. The
		// second application must find nothing and return the state untouched — an index-keyed removal
		// here once dropped the surviving NEIGHBOUR on the second pass and collapsed a two-sibling pager
		// into a spurious close.
		const first = reconcilePreviewSources({ items: [fileAt("a"), fileAt("b")], index: 0 }, { type: "removed", uuid: testUuid("a") })

		expect(first).not.toBeNull()
		expect(first?.items.map(item => item.data.uuid)).toEqual([testUuid("b")])

		if (first === null) {
			throw new Error("unreachable")
		}

		const second = reconcilePreviewSources(first, { type: "removed", uuid: testUuid("a") })

		expect(second).toBe(first)
	})
})

describe("reconcilePreviewSources — moved, revised, resync", () => {
	it("drops a moved file like a removal", () => {
		const items = [fileAt("a"), fileAt("b")]
		const moved = narrowItem(mockFile({ uuid: testUuid("a"), parent: testUuid("elsewhere") }))
		const next = reconcilePreviewSources({ items, index: 0 }, { type: "moved", item: moved })

		expect(next?.items.map(item => item.data.uuid)).toEqual([testUuid("b")])
	})

	it("keeps a moved file, in its new directory, where the listing keeps its row", () => {
		const items = [fileAt("a"), fileAt("b")]
		const moved = narrowItem(mockFile({ uuid: testUuid("a"), parent: testUuid("elsewhere") }))
		const state = { items, index: 0 }
		const next = reconcilePreviewSources(state, { type: "moved", item: moved }, null, true)

		expect(next?.index).toBe(0)
		expect(next?.items.map(item => item.data.uuid)).toEqual([testUuid("a"), testUuid("b")])
		expect(next?.items[0]?.data.parent).toBe(testUuid("elsewhere"))
		expect(next?.items[1]).toBe(items[1])
		// The echo again, or a file the pager does not hold.
		expect(next === null ? null : reconcilePreviewSources(next, { type: "moved", item: moved }, null, true)).toBe(next)
		expect(reconcilePreviewSources(state, { type: "moved", item: narrowItem(mockFile({ uuid: testUuid("z") })) }, null, true)).toBe(
			state
		)
		expect(reconcilePreviewSources({ items: [fileAt("a")], index: 0 }, { type: "moved", item: moved }, null, true)).not.toBeNull()
	})

	it("keeps a moved shared row as it is", () => {
		const state = { items: [receiverRow(7)], index: 0 }
		const uuid = state.items[0]?.data.uuid ?? testUuid("none")
		const moved = narrowItem(mockFile({ uuid, parent: testUuid("elsewhere") }))

		expect(reconcilePreviewSources(state, { type: "moved", item: moved }, null, true)).toBe(state)
	})

	it("keeps the protected slot through a removal, a move or a restore", () => {
		const state = { items: [fileAt("a"), fileAt("b")], index: 0 }
		const moved = narrowItem(mockFile({ uuid: testUuid("a"), parent: testUuid("elsewhere") }))

		expect(reconcilePreviewSources(state, { type: "removed", uuid: testUuid("a") }, testUuid("a"))).toBe(state)
		expect(reconcilePreviewSources(state, { type: "moved", item: moved }, testUuid("a"))).toBe(state)
		expect(reconcilePreviewSources(state, { type: "restored", uuid: testUuid("a") }, testUuid("a"))).toBe(state)
		expect(reconcilePreviewSources(state, { type: "removed", uuid: testUuid("b") }, testUuid("a"))?.items).toHaveLength(1)
	})

	it("leaves the pager alone for a revision or a resync — the overlay answers those", () => {
		const state = { items: [fileAt("a")], index: 0 }
		const revision = { item: narrowItem(mockFile({ uuid: testUuid("a2") })) }

		expect(reconcilePreviewSources(state, { type: "revised", revision })).toBe(state)
		expect(reconcilePreviewSources(state, { type: "resync" })).toBe(state)
	})
})

describe("reconcilePreviewSources — metadata", () => {
	it("re-derives an owned file's title from the fresh meta", () => {
		const items = [narrowItem(mockFile())]
		const meta: FileMeta = {
			type: "decoded",
			data: { name: "renamed.pdf", mime: "application/pdf", modified: 1_700_000_000_000n, size: 1_024n, key: "k", version: 2 }
		}

		const next = reconcilePreviewSources({ items, index: 0 }, { type: "fileMeta", uuid: testUuid("file"), meta })

		expect(next?.items[0]?.data.decryptedMeta?.name).toBe("renamed.pdf")
	})

	it("re-derives an owned directory's title from the fresh meta", () => {
		const items = [narrowItem(mockDir())]
		const meta: DirMeta = { type: "decoded", data: { name: "Renamed" } }

		const next = reconcilePreviewSources({ items, index: 0 }, { type: "folderMeta", uuid: testUuid("dir"), meta })

		expect(next?.items[0]?.data.decryptedMeta?.name).toBe("Renamed")
	})
})

// The dialog host skips its re-render when the fold hands its state back.
describe("reconcilePreviewSources — unchanged state", () => {
	it("returns the same state for an event about a file the pager does not hold", () => {
		const state = { items: [fileAt("a"), fileAt("b")], index: 1 }
		const meta: FileMeta = {
			type: "decoded",
			data: { name: "x.pdf", mime: "application/pdf", modified: 0n, size: 1n, key: "k", version: 2 }
		}

		expect(reconcilePreviewSources(state, { type: "removed", uuid: testUuid("elsewhere") })).toBe(state)
		expect(reconcilePreviewSources(state, { type: "fileMeta", uuid: testUuid("elsewhere"), meta })).toBe(state)
		expect(
			reconcilePreviewSources(state, { type: "folderMeta", uuid: testUuid("a"), meta: { type: "decoded", data: { name: "d" } } })
		).toBe(state)
		expect(reconcilePreviewSources(state, { type: "resync" })).toBe(state)
	})

	it("patches a favorite set elsewhere into its slot only, and holds the state when nothing changes", () => {
		const state = { items: [fileAt("a"), fileAt("b")], index: 0 }
		const next = reconcilePreviewSources(state, { type: "favorited", uuid: testUuid("b"), favorited: true })

		expect(next?.items[1]?.data.favorited).toBe(true)
		expect(next?.items[0]).toBe(state.items[0])
		expect(reconcilePreviewSources(state, { type: "favorited", uuid: testUuid("a"), favorited: false })).toBe(state)
		expect(reconcilePreviewSources(state, { type: "favorited", uuid: testUuid("elsewhere"), favorited: true })).toBe(state)
	})

	it("replaces only the renamed slot", () => {
		const state = { items: [fileAt("a"), fileAt("b")], index: 0 }
		const meta: FileMeta = {
			type: "decoded",
			data: { name: "renamed.pdf", mime: "application/pdf", modified: 0n, size: 1n, key: "k", version: 2 }
		}
		const next = reconcilePreviewSources(state, { type: "fileMeta", uuid: testUuid("b"), meta })

		expect(next).not.toBe(state)
		expect(next?.items[0]).toBe(state.items[0])
		expect(next?.items[1]?.data.decryptedMeta?.name).toBe("renamed.pdf")
	})
})

describe("preview dialog updaters", () => {
	function previewDialog(labels: string[], index: number): PreviewDialogFields {
		return { kind: "preview", items: labels.map(fileAt), index }
	}

	it("leave any other dialog, or no dialog, untouched", () => {
		const other: PreviewDialogFields = { kind: "rename", items: [fileAt("a")] }

		expect(reconcilePreviewDialog(other, { type: "removed", uuid: testUuid("a") })).toBe(other)
		expect(removePreviewDialogItem(other, testUuid("a"))).toBe(other)
		expect(stepPreviewDialog(other, 1)).toBe(other)
		expect(reconcilePreviewDialog(null, { type: "resync" })).toBeNull()
	})

	it("return the same dialog when an event changes nothing, so the host skips its re-render", () => {
		const dialog = previewDialog(["a", "b"], 0)

		expect(reconcilePreviewDialog(dialog, { type: "removed", uuid: testUuid("z") })).toBe(dialog)
		expect(removePreviewDialogItem(dialog, testUuid("z"))).toBe(dialog)
	})

	it("fold a removal into items and index, and close once the last slot goes", () => {
		const next = reconcilePreviewDialog(previewDialog(["a", "b", "c"], 2), { type: "removed", uuid: testUuid("a") })

		expect(next?.kind).toBe("preview")
		expect(next?.items.map(item => item.data.uuid)).toEqual([testUuid("b"), testUuid("c")])
		expect(next?.index).toBe(1)
		expect(removePreviewDialogItem(previewDialog(["a"], 0), testUuid("a"))).toBeNull()
	})

	it("keep a slot with unsaved edits through a remote removal, but not through the overlay's own", () => {
		const dialog = previewDialog(["a", "b"], 0)

		setPreviewDirty(true)

		expect(reconcilePreviewDialog(dialog, { type: "removed", uuid: testUuid("a") })).toBe(dialog)
		expect(removePreviewDialogItem(dialog, testUuid("a"))?.items.map(item => item.data.uuid)).toEqual([testUuid("b")])

		setPreviewDirty(false)
	})

	it("keep a moved file only where the listing keeps its row", () => {
		const moved = narrowItem(mockFile({ uuid: testUuid("a"), parent: testUuid("elsewhere") }))

		expect(reconcilePreviewDialog(previewDialog(["a"], 0), { type: "moved", item: moved })).toBeNull()
		expect(reconcilePreviewDialog(previewDialog(["a"], 0), { type: "moved", item: moved }, true)?.items).toHaveLength(1)
	})

	it("step by one sibling without wrapping", () => {
		expect(stepPreviewDialog(previewDialog(["a", "b"], 0), 1)?.index).toBe(1)
		expect(stepPreviewDialog(previewDialog(["a", "b"], 1), 1)?.index).toBe(1)
		expect(stepPreviewDialog(previewDialog(["a", "b"], 1), -1)?.index).toBe(0)
	})
})
