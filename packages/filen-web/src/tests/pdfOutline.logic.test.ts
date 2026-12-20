import { describe, expect, it, vi } from "vitest"
import type { PdfOutlineItem } from "@filen/office/dom/pdf"
import {
	carryOutlineState,
	currentSection,
	hasChildren,
	nextSibling,
	outlineAddPlace,
	outlineEditedPath,
	outlineFind,
	outlineKeyMove,
	outlineMove,
	OUTLINE_END,
	outlineKeyTarget,
	outlinePositions,
	OUTLINE_RESOLVE_MARGIN,
	parentOf,
	previousSibling,
	rowsToResolve,
	visibleRows
} from "@/features/preview/lib/pdfOutline.logic"

const item = (title: string, depth: number, index: number): PdfOutlineItem => ({ title, depth, dest: [depth], index })

// 0 Intro, 1 Methods (2 Data, 3 Model (4 Fit)), 5 Results
const OUTLINE = [
	item("Intro", 0, 0),
	item("Methods", 0, 1),
	item("Data", 1, 0),
	item("Model", 1, 1),
	item("Fit", 2, 0),
	item("Results", 0, 2)
]

describe("the outline pane's tree", () => {
	it("hides a collapsed item's descendants", () => {
		expect(visibleRows(OUTLINE, new Set())).toEqual([0, 1, 2, 3, 4, 5])
		expect(visibleRows(OUTLINE, new Set([1]))).toEqual([0, 1, 5])
		expect(visibleRows(OUTLINE, new Set([3]))).toEqual([0, 1, 2, 3, 5])
		// A collapsed leaf hides nothing.
		expect(visibleRows(OUTLINE, new Set([2]))).toEqual([0, 1, 2, 3, 4, 5])
		expect([hasChildren(OUTLINE, 1), hasChildren(OUTLINE, 2), hasChildren(OUTLINE, 5)]).toEqual([true, false, false])
		expect([parentOf(OUTLINE, 4), parentOf(OUTLINE, 2), parentOf(OUTLINE, 5)]).toEqual([3, 1, null])
	})

	it("moves with the tree keys", () => {
		const open = new Set<number>()
		const rows = visibleRows(OUTLINE, open)

		expect(outlineKeyMove(OUTLINE, rows, open, 0, "ArrowDown")).toEqual({ kind: "focus", index: 1 })
		expect(outlineKeyMove(OUTLINE, rows, open, 0, "ArrowUp")).toBeNull()
		expect(outlineKeyMove(OUTLINE, rows, open, 1, "ArrowRight")).toEqual({ kind: "focus", index: 2 })
		expect(outlineKeyMove(OUTLINE, rows, open, 1, "ArrowLeft")).toEqual({ kind: "collapse", index: 1 })
		expect(outlineKeyMove(OUTLINE, rows, open, 4, "ArrowLeft")).toEqual({ kind: "focus", index: 3 })
		expect(outlineKeyMove(OUTLINE, rows, open, 2, "End")).toEqual({ kind: "focus", index: 5 })
		expect(outlineKeyMove(OUTLINE, rows, open, 5, "Home")).toEqual({ kind: "focus", index: 0 })

		const closed = new Set([1])

		expect(outlineKeyMove(OUTLINE, visibleRows(OUTLINE, closed), closed, 1, "ArrowRight")).toEqual({ kind: "expand", index: 1 })
		expect(outlineKeyMove(OUTLINE, visibleRows(OUTLINE, closed), closed, 1, "ArrowDown")).toEqual({ kind: "focus", index: 5 })
	})

	it("resolves only the rows on screen and the margin, once each", () => {
		const rows = Array.from({ length: 200 }, (_, index) => index)

		expect(rowsToResolve(rows, 50, 60, new Map())).toEqual(rows.slice(50 - OUTLINE_RESOLVE_MARGIN, 60 + OUTLINE_RESOLVE_MARGIN + 1))
		expect(rowsToResolve(rows, 0, 5, new Map([[0, 1]]))).toEqual(rows.slice(1, 5 + OUTLINE_RESOLVE_MARGIN + 1))
	})

	it("marks the last section at or before the current page", () => {
		const resolved = new Map<number, number | null>([
			[0, 1],
			[1, 3],
			[2, 3],
			[3, 7],
			[5, null]
		])

		expect(currentSection(resolved, 1)).toBe(0)
		expect(currentSection(resolved, 4)).toBe(2)
		expect(currentSection(resolved, 9)).toBe(3)
		expect(currentSection(new Map(), 3)).toBeNull()
	})

	it("toggles the outline with its key only where the pane or the rail shows", () => {
		const base = { hasOutline: true, editing: false, paneShows: true, railShows: true }

		expect(outlineKeyTarget(base)).toBe("pane")
		expect(outlineKeyTarget({ ...base, paneShows: false })).toBe("none")
		expect(outlineKeyTarget({ ...base, editing: true })).toBe("rail")
		expect(outlineKeyTarget({ ...base, editing: true, railShows: false })).toBe("none")
		expect(outlineKeyTarget({ ...base, hasOutline: false })).toBe("none")
	})
})

describe("the outline's sibling positions", () => {
	it("states each item's place among its siblings", () => {
		expect(outlinePositions(OUTLINE)).toEqual([
			{ posInSet: 1, setSize: 3 },
			{ posInSet: 2, setSize: 3 },
			{ posInSet: 1, setSize: 2 },
			{ posInSet: 2, setSize: 2 },
			{ posInSet: 1, setSize: 1 },
			{ posInSet: 3, setSize: 3 }
		])
		// A sibling after a deeper subtree is counted under its own parent, not the subtree's.
		expect(outlinePositions([item("A", 0, 0), item("A1", 1, 0), item("A1a", 2, 0), item("A2", 1, 1), item("B", 0, 1)])).toEqual([
			{ posInSet: 1, setSize: 2 },
			{ posInSet: 1, setSize: 2 },
			{ posInSet: 1, setSize: 1 },
			{ posInSet: 2, setSize: 2 },
			{ posInSet: 2, setSize: 2 }
		])
		expect(outlinePositions([])).toEqual([])
	})

	it("is linear in a large flat outline: no sibling search per item", () => {
		const flat = Array.from({ length: 20_000 }, (_, index) => item(String(index), 0, index))
		const searches = [
			vi.spyOn(Array.prototype, "indexOf"),
			vi.spyOn(Array.prototype, "lastIndexOf"),
			vi.spyOn(Array.prototype, "findIndex"),
			vi.spyOn(Array.prototype, "includes")
		]

		try {
			const positions = outlinePositions(flat)
			const calls = searches.reduce((total, spy) => total + spy.mock.calls.length, 0)

			expect(calls).toBe(0)
			expect(positions[0]).toEqual({ posInSet: 1, setSize: 20_000 })
			expect(positions[19_999]).toEqual({ posInSet: 20_000, setSize: 20_000 })
		} finally {
			for (const spy of searches) spy.mockRestore()
		}
	})
})

describe("editing the outline", () => {
	// Hidden items (a link out of the document) are counted in the indexes: Methods is the third item read.
	const READ = [
		item("Intro", 0, 0),
		item("Methods", 0, 2),
		item("Data", 1, 0),
		item("Model", 1, 1),
		item("Fit", 2, 0),
		item("Results", 0, 3)
	]

	it("finds an item's siblings", () => {
		expect([previousSibling(READ, 3), previousSibling(READ, 2), previousSibling(READ, 5)]).toEqual([2, null, 1])
		expect([nextSibling(READ, 1), nextSibling(READ, 3), nextSibling(READ, 5)]).toEqual([5, null, null])
	})

	it("moves an item one step, addressing items by their indexes as read", () => {
		expect(outlineMove(READ, 5, "up")).toEqual({ path: [3], was: "Results", parent: [], index: 2 })
		expect(outlineMove(READ, 0, "down")).toEqual({ path: [0], was: "Intro", parent: [], index: 2 })
		expect(outlineMove(READ, 3, "in")).toEqual({ path: [2, 1], was: "Model", parent: [2, 0], index: OUTLINE_END })
		expect(outlineMove(READ, 4, "out")).toEqual({ path: [2, 1, 0], was: "Fit", parent: [2], index: 2 })
		expect([outlineMove(READ, 0, "up"), outlineMove(READ, 5, "down"), outlineMove(READ, 2, "in"), outlineMove(READ, 0, "out")]).toEqual(
			[null, null, null, null]
		)
	})

	it("adds after the focused item, or at the end", () => {
		expect(outlineAddPlace(READ, 3)).toEqual({ parent: [2], index: 2 })
		expect(outlineAddPlace(READ, 1)).toEqual({ parent: [], index: 3 })
		expect(outlineAddPlace([], null)).toEqual({ parent: [], index: OUTLINE_END })
	})
})

describe("carrying the tree's state over an edit", () => {
	const A = item("A", 0, 0)
	const B = item("B", 0, 1)
	const B1 = item("B1", 1, 0)
	const C = item("C", 0, 2)

	it("follows an address through a move, an add and a delete", () => {
		const down = { kind: "move", path: [1], title: "B", parent: [], index: 2 } as const

		expect([
			outlineEditedPath([1], down),
			outlineEditedPath([1, 0], down),
			outlineEditedPath([2], down),
			outlineEditedPath([0], down)
		]).toEqual([[2], [2, 0], [1], [0]])
		expect(outlineEditedPath([2], { kind: "move", path: [2], title: "C", parent: [1], index: OUTLINE_END })).toEqual([1, OUTLINE_END])
		expect(outlineEditedPath([2], { kind: "add", title: "N", parent: [], index: 1 })).toEqual([3])
		expect([outlineEditedPath([1, 0], { kind: "delete", path: [1] }), outlineEditedPath([2], { kind: "delete", path: [1] })]).toEqual([
			null,
			[1]
		])
	})

	it("finds items by address, OUTLINE_END being the last of a parent's items", () => {
		expect(outlineFind([A, B, B1, C], [[1, 0], [2], [OUTLINE_END], [1, OUTLINE_END], [5]])).toEqual([2, 3, 3, 2, null])
	})

	it("keeps the focus on the item moved, so a second move moves it further", () => {
		const before = [A, B, C]
		const after = [A, item("C", 0, 1), item("B", 0, 2)]
		const moved = carryOutlineState(before, after, 1, new Set(), { kind: "move", path: [1], title: "B", parent: [], index: 2 })

		expect(moved.focused).toBe(2)
		expect(outlineMove(after, moved.focused, "up")).toEqual({ path: [2], was: "B", parent: [], index: 1 })
	})

	it("keeps collapsed items collapsed across a move, under their new indexes", () => {
		const before = [A, B, B1, C]
		const after = [A, item("C", 0, 1), item("B", 0, 2), item("B1", 1, 0)]
		const moved = carryOutlineState(before, after, 1, new Set([1]), { kind: "move", path: [1], title: "B", parent: [], index: 2 })

		expect(moved).toEqual({ focused: 2, collapsed: new Set([2]) })
	})

	it("focuses a bookmark added, and the row after a deleted one", () => {
		const added = [A, item("New", 0, 1), item("B", 0, 2), item("C", 0, 3)]

		expect(carryOutlineState([A, B, C], added, 0, new Set(), { kind: "add", title: " New ", parent: [], index: 1 }).focused).toBe(1)
		expect(carryOutlineState([A, B, B1, C], [A, item("C", 0, 1)], 1, new Set([1]), { kind: "delete", path: [1] })).toEqual({
			focused: 1,
			collapsed: new Set()
		})
		expect(carryOutlineState([A, B], [A], 1, new Set(), { kind: "delete", path: [1] }).focused).toBe(0)
	})

	it("shows the item moved under a collapsed one, expanding it", () => {
		const A1 = item("A1", 1, 0)
		const before = [A, A1, B]
		const indent = outlineMove(before, 2, "in")

		expect(indent).toEqual({ path: [1], was: "B", parent: [0], index: OUTLINE_END })

		const after = [A, A1, item("B", 1, 1)]
		const moved = carryOutlineState(before, after, 2, new Set([0]), {
			kind: "move",
			path: [1],
			title: "B",
			parent: [0],
			index: OUTLINE_END
		})

		expect(moved).toEqual({ focused: 2, collapsed: new Set() })
		expect(visibleRows(after, moved.collapsed)).toContain(moved.focused)
	})

	it("focuses the nearest row shown when the item deleted was after a collapsed one", () => {
		const A1 = item("A1", 1, 0)
		const deleted = carryOutlineState([A, A1, B], [A, A1], 2, new Set([0]), { kind: "delete", path: [1] })

		expect(deleted).toEqual({ focused: 0, collapsed: new Set([0]) })
		expect(visibleRows([A, A1], deleted.collapsed)).toContain(deleted.focused)
	})

	it("does not follow a refused delete through the next outline read", () => {
		// The delete of B was refused; the outline read next is a rename of C.
		const renamed = [A, B, B1, item("D", 0, 2)]
		const carried = carryOutlineState([A, B, B1, C], renamed, 1, new Set([1]), { kind: "delete", path: [1] })

		expect(carried).toEqual({ focused: 1, collapsed: new Set([1]) })
	})

	it("keeps items by address where the outline read is not the edit's", () => {
		const refused = carryOutlineState([A, B, B1, C], [A, B, B1, C], 1, new Set([1]), {
			kind: "move",
			path: [1],
			title: "B",
			parent: [],
			index: 7
		})

		expect(refused).toEqual({ focused: 1, collapsed: new Set([1]) })
	})
})
