import { describe, expect, it } from "vitest"
import { AxisFlag, SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetAxisLayout, type SheetLayout, type SheetRange } from "../core/sheet/protocol"
import { createGridAxis, type GridAxis } from "../react/sheet/axis"
import type { GridAxes } from "../react/sheet/model"
import { keyMove, pageStep, screenCol, type GridKey } from "../react/sheet/navigation"
import {
	addSelection,
	axisSelection,
	cellSelection,
	extendSelection,
	fromSelectionState,
	singleCell,
	wholeAxis,
	type GridPoint,
	type GridSelection
} from "../react/sheet/selection"

// The selection after a key: Tab and Enter through selected ranges, whole rows and columns extended, a merge left as
// one cell, and the page keys, each over hidden rows and columns.

type Run = readonly [first: number, last: number]

function hiddenRuns(defaultSize: number, runs: readonly Run[]): SheetAxisLayout {
	return {
		defaultSize,
		indices: Uint32Array.from(runs, run => run[0]),
		sizes: new Float32Array(runs.length),
		styles: new Uint32Array(runs.length),
		flags: new Uint16Array(runs.length).fill(AxisFlag.HIDDEN),
		counts: Uint32Array.from(runs, run => run[1] - run[0] + 1)
	}
}

interface Sheet {
	readonly layout: SheetLayout
	readonly axes: GridAxes
	readonly merges: readonly SheetRange[]
	// How often a move asked an axis for its next shown index.
	readonly asked: () => number
}

function sheet({
	hiddenRows = [],
	hiddenCols = [],
	merges = [],
	rows = 200,
	cols = 26
}: {
	hiddenRows?: readonly Run[]
	hiddenCols?: readonly Run[]
	merges?: readonly SheetRange[]
	rows?: number
	cols?: number
} = {}): Sheet {
	const rowLayout = hiddenRuns(20, hiddenRows)
	const colLayout = hiddenRuns(80, hiddenCols)
	let asked = 0
	const counted = (axis: GridAxis): GridAxis => ({
		...axis,
		nextShown: (index, direction) => {
			asked++

			return axis.nextShown?.(index, direction) ?? -1
		}
	})

	return {
		layout: {
			sheet: 0,
			version: 1,
			rowCount: 10,
			colCount: 5,
			rows: rowLayout,
			cols: colLayout,
			merges: new Uint32Array(0),
			pane: null,
			zoom: 100,
			gridLines: true,
			headings: true,
			rightToLeft: false,
			protection: null
		},
		axes: { rows: counted(createGridAxis(rowLayout, rows, 1)), cols: counted(createGridAxis(colLayout, cols, 1)), scale: 1 },
		merges,
		asked: () => asked
	}
}

function range(startRow: number, startCol: number, endRow: number, endCol: number): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

// The ranges selected as Ctrl selects them, `active` the active cell (by default the last range's first).
function selected(ranges: readonly SheetRange[], active?: readonly [number, number]): GridSelection {
	const last = ranges[ranges.length - 1] as SheetRange
	const anchor = { row: last.startRow, col: last.startCol }

	return {
		active: active === undefined ? anchor : { row: active[0], col: active[1] },
		anchor,
		focus: { row: last.endRow, col: last.endCol },
		ranges
	}
}

function pressed(name: string): GridKey {
	const parts = name.split("+")

	return {
		key: parts[parts.length - 1] ?? "",
		shiftKey: parts.includes("Shift"),
		ctrlKey: parts.includes("Ctrl"),
		metaKey: false,
		altKey: false
	}
}

function move(on: Sheet, key: string, selection: GridSelection, page = 10): { selection: GridSelection; reveal: GridPoint } {
	const moved = keyMove(pressed(key), selection, on.axes, on.layout, on.merges, page)

	if (moved?.kind !== "select") throw new Error(`${key} selects nothing`)

	return moved
}

// The active cells `count` presses of a key go to.
function walk(on: Sheet, key: string, selection: GridSelection, count: number): (readonly [number, number])[] {
	const cells: (readonly [number, number])[] = []
	let at = selection

	for (let press = 0; press < count; press++) {
		const { selection: next, reveal } = move(on, key, at)

		expect(next).toEqual({ ...at, active: next.active })
		if (next !== at) expect(reveal).toEqual(next.active)

		cells.push([next.active.row, next.active.col])
		at = next
	}

	return cells
}

describe("Tab and Enter in a selected range", () => {
	// Rows 2 and 3 and column C hidden in A1:D5.
	const gaps = sheet({ hiddenRows: [[1, 2]], hiddenCols: [[2, 2]] })
	const block = [range(0, 0, 4, 3)]

	it("go through its cells and round again", () => {
		const plain = sheet()
		const pair = [range(1, 1, 2, 2)]

		expect(walk(plain, "Tab", selected(pair), 4)).toEqual([
			[1, 2],
			[2, 1],
			[2, 2],
			[1, 1]
		])
		expect(walk(plain, "Enter", selected(pair), 4)).toEqual([
			[2, 1],
			[1, 2],
			[2, 2],
			[1, 1]
		])
		expect(walk(plain, "Shift+Tab", selected(pair), 2)).toEqual([
			[2, 2],
			[2, 1]
		])
		expect(walk(plain, "Shift+Enter", selected(pair), 2)).toEqual([
			[2, 2],
			[1, 2]
		])
	})

	it("pass over hidden rows and columns", () => {
		expect(walk(gaps, "Enter", selected(block), 9)).toEqual([
			[3, 0],
			[4, 0],
			[0, 1],
			[3, 1],
			[4, 1],
			[0, 3],
			[3, 3],
			[4, 3],
			[0, 0]
		])
		expect(walk(gaps, "Tab", selected(block), 9)).toEqual([
			[0, 1],
			[0, 3],
			[3, 0],
			[3, 1],
			[3, 3],
			[4, 0],
			[4, 1],
			[4, 3],
			[0, 0]
		])
		expect(walk(gaps, "Shift+Enter", selected(block), 4)).toEqual([
			[4, 3],
			[3, 3],
			[0, 3],
			[4, 1]
		])
		expect(walk(gaps, "Shift+Tab", selected(block), 4)).toEqual([
			[4, 3],
			[4, 1],
			[4, 0],
			[3, 3]
		])
	})

	it("go on from an active cell that is hidden itself", () => {
		expect(walk(gaps, "Enter", selected(block, [1, 0]), 1)).toEqual([[3, 0]])
		expect(walk(gaps, "Shift+Enter", selected(block, [2, 1]), 1)).toEqual([[0, 1]])
		expect(walk(gaps, "Tab", selected(block, [1, 1]), 1)).toEqual([[3, 0]])
		expect(walk(gaps, "Shift+Tab", selected(block, [3, 2]), 1)).toEqual([[3, 1]])
	})

	it("stay where nothing of the selection is shown", () => {
		const none = selected([range(1, 0, 2, 3), range(0, 2, 4, 2)])

		for (const key of ["Tab", "Enter", "Shift+Tab", "Shift+Enter"]) expect(move(gaps, key, none).selection).toBe(none)
	})

	it("stay on the one shown cell", () => {
		expect(walk(gaps, "Enter", selected([range(0, 0, 2, 0)]), 2)).toEqual([
			[0, 0],
			[0, 0]
		])
	})

	it("go from range to range, back to the first after the last", () => {
		const on = sheet({ hiddenRows: [[6, 7]] })
		// The middle one is hidden.
		const several = [range(0, 0, 0, 1), range(6, 0, 7, 0), range(2, 2, 3, 2)]

		expect(walk(on, "Tab", selected(several), 5)).toEqual([
			[3, 2],
			[0, 0],
			[0, 1],
			[2, 2],
			[3, 2]
		])
		expect(walk(on, "Shift+Enter", selected(several), 4)).toEqual([
			[0, 1],
			[0, 0],
			[3, 2],
			[2, 2]
		])
	})

	it("visit a cell that several ranges hold once a round", () => {
		const on = sheet()
		const overlapping = [range(0, 0, 0, 2), range(0, 1, 0, 1)]

		expect(walk(on, "Tab", selected(overlapping), 3)).toEqual([
			[0, 0],
			[0, 2],
			[0, 1]
		])
		expect(walk(on, "Shift+Tab", selected(overlapping), 3)).toEqual([
			[0, 2],
			[0, 0],
			[0, 1]
		])
		// One range selected twice.
		expect(walk(on, "Tab", selected([range(0, 0, 0, 1), range(0, 0, 0, 1)]), 2)).toEqual([
			[0, 1],
			[0, 0]
		])
	})

	it("start from an active cell in an earlier range, and in the last range when it is in none", () => {
		const on = sheet()
		const ranges = [range(0, 0, 0, 0), range(2, 0, 9, 2)]

		for (const key of ["Tab", "Enter"]) {
			expect(walk(on, key, selected(ranges, [0, 0]), 1)).toEqual([[2, 0]])
			expect(walk(on, key, selected(ranges, [0, 5]), 1)).toEqual([[2, 0]])
			expect(walk(on, `Shift+${key}`, selected(ranges, [0, 0]), 1)).toEqual([[9, 2]])
			expect(walk(on, `Shift+${key}`, selected(ranges, [0, 5]), 1)).toEqual([[9, 2]])
			expect(walk(on, key, selected([range(2, 0, 9, 2)], [0, 5]), 1)).toEqual([[2, 0]])
			expect(walk(on, `Shift+${key}`, selected([range(2, 0, 9, 2)], [0, 5]), 1)).toEqual([[9, 2]])
		}
	})

	it("stop at a merge once, on its first cell, also with that cell's row or column hidden", () => {
		const merge = range(1, 0, 3, 1)
		const cells = [range(0, 0, 4, 2)]
		const down = [
			[1, 0],
			[4, 0],
			[0, 1],
			[4, 1],
			[0, 2]
		]

		expect(walk(sheet({ merges: [merge] }), "Enter", selected(cells), 5)).toEqual(down)
		expect(walk(sheet({ merges: [merge], hiddenRows: [[1, 1]] }), "Enter", selected(cells), 5)).toEqual(down)
		expect(walk(sheet({ merges: [merge], hiddenRows: [[1, 1]] }), "Tab", selected(cells), 5)).toEqual([
			[0, 1],
			[0, 2],
			[1, 0],
			[2, 2],
			[3, 2]
		])
		expect(walk(sheet({ merges: [merge], hiddenCols: [[0, 0]] }), "Shift+Tab", selected(cells, [4, 1]), 5)).toEqual([
			[3, 2],
			[2, 2],
			[1, 2],
			[1, 0],
			[0, 2]
		])
		// All of it hidden: no stop.
		expect(walk(sheet({ merges: [merge], hiddenRows: [[1, 3]] }), "Enter", selected(cells), 1)).toEqual([[4, 0]])
	})

	it("pass a merge whose first cell lies outside the range", () => {
		const on = sheet({ merges: [range(0, 1, 2, 1)] })

		expect(walk(on, "Enter", selected([range(1, 1, 4, 1)], [3, 1]), 3)).toEqual([
			[4, 1],
			[3, 1],
			[4, 1]
		])
	})

	it("cross hidden, merged and doubly selected runs of a whole column at once", () => {
		const last = SHEET_MAX_ROWS - 1
		const filtered = sheet({ hiddenRows: [[1, 900_000]], rows: 900_100 })

		expect(walk(filtered, "Enter", selected([range(0, 0, last, 1)]), 1)).toEqual([[900_001, 0]])
		expect(filtered.asked()).toBeLessThan(20)

		// Column C hidden: every line but the first is merged.
		const merged = sheet({ merges: [range(0, 0, last, 0), range(0, 1, last, 1)], hiddenCols: [[2, 2]], rows: SHEET_MAX_ROWS })

		expect(walk(merged, "Tab", selected([range(0, 0, last, 2)]), 3)).toEqual([
			[0, 1],
			[0, 0],
			[0, 1]
		])
		expect(walk(merged, "Shift+Tab", selected([range(0, 0, last, 2)]), 2)).toEqual([
			[0, 1],
			[0, 0]
		])
		expect(merged.asked()).toBeLessThan(100)

		const twice = sheet({ rows: SHEET_MAX_ROWS })

		expect(walk(twice, "Shift+Enter", selected([range(0, 0, last, 0), range(0, 0, last, 0)]), 1)).toEqual([[last, 0]])
		expect(twice.asked()).toBeLessThan(20)
	})

	it("reach the end of whole rows and columns past the rows and columns drawn, unless hidden", () => {
		const last = SHEET_MAX_ROWS - 1
		const column = selected([range(0, 1, last, 1)])

		expect(walk(sheet(), "Shift+Enter", column, 1)).toEqual([[last, 1]])
		expect(walk(sheet({ hiddenRows: [[300, last]] }), "Shift+Enter", column, 1)).toEqual([[299, 1]])
		expect(walk(sheet({ hiddenRows: [[20, last]] }), "Enter", selected([range(0, 1, last, 1)], [19, 1]), 1)).toEqual([[0, 1]])
	})
})

describe("Shift and an arrow on whole rows and columns", () => {
	const on = sheet()
	const active = { row: 4, col: 2 }
	const row = axisSelection("rows", 4, 4, active, null)
	const col = axisSelection("cols", 2, 2, active, null)

	function lines(key: string, selection: GridSelection, page?: number): SheetRange | undefined {
		const moved = move(on, key, selection, page)

		expect(wholeAxis(moved.selection)).toBe(wholeAxis(selection))
		expect(moved.selection.active).toEqual(selection.active)
		// A point drawn already: showing it must not grow the sheet to its end.
		expect(moved.reveal.row).toBeLessThan(on.axes.rows.count)
		expect(moved.reveal.col).toBeLessThan(on.axes.cols.count)

		return moved.selection.ranges[moved.selection.ranges.length - 1]
	}

	it("keep the rows whole", () => {
		expect(lines("Shift+ArrowDown", row)).toEqual(range(4, 0, 5, SHEET_MAX_COLS - 1))
		expect(lines("Shift+ArrowUp", row)).toEqual(range(3, 0, 4, SHEET_MAX_COLS - 1))
		expect(lines("Shift+PageDown", row, 7)).toEqual(range(4, 0, 11, SHEET_MAX_COLS - 1))
		expect(lines("Shift+PageUp", row, 3)).toEqual(range(1, 0, 4, SHEET_MAX_COLS - 1))
		expect(move(on, "Shift+ArrowDown", row).reveal).toEqual({ row: 5, col: 2 })

		const further = move(on, "Shift+ArrowDown", move(on, "Shift+ArrowDown", row).selection).selection

		expect(further.ranges).toEqual([range(4, 0, 6, SHEET_MAX_COLS - 1)])
	})

	it("keep the columns whole", () => {
		expect(lines("Shift+ArrowRight", col)).toEqual(range(0, 2, SHEET_MAX_ROWS - 1, 3))
		expect(lines("Shift+ArrowLeft", col)).toEqual(range(0, 1, SHEET_MAX_ROWS - 1, 2))
		expect(lines("Shift+Home", col)).toEqual(range(0, 0, SHEET_MAX_ROWS - 1, 2))
		expect(lines("Shift+End", col)).toEqual(range(0, 2, SHEET_MAX_ROWS - 1, 4))
		expect(move(on, "Shift+ArrowRight", col).reveal).toEqual({ row: 4, col: 3 })
	})

	it("extend the last range by its own shape, the others kept", () => {
		const cells = cellSelection({ row: 0, col: 0 }, [])
		const added = axisSelection("rows", 4, 4, active, cells)

		expect(move(on, "Shift+ArrowDown", added).selection.ranges).toEqual([range(0, 0, 0, 0), range(4, 0, 5, SHEET_MAX_COLS - 1)])

		const last = addSelection(row, { row: 8, col: 1 }, [])

		expect(move(on, "Shift+ArrowDown", last).selection.ranges).toEqual([range(4, 0, 4, SHEET_MAX_COLS - 1), range(8, 1, 9, 1)])
	})

	it("leave the selection as it is along the whole axis, and with the whole sheet selected", () => {
		const all = selected([range(0, 0, SHEET_MAX_ROWS - 1, SHEET_MAX_COLS - 1)])

		for (const key of ["Shift+ArrowLeft", "Shift+ArrowRight"]) expect(move(on, key, row).selection).toBe(row)
		for (const key of ["Shift+ArrowUp", "Shift+ArrowDown", "Shift+PageDown"]) expect(move(on, key, col).selection).toBe(col)
		for (const key of ["Shift+ArrowUp", "Shift+ArrowRight", "Shift+PageDown"]) expect(move(on, key, all).selection).toBe(all)
	})

	it("move only the column with Home and End over the whole sheet", () => {
		const all = selected([range(0, 0, SHEET_MAX_ROWS - 1, SHEET_MAX_COLS - 1)])
		const home = move(on, "Shift+Home", all)
		const end = move(on, "Shift+End", all)

		expect(home.selection.ranges).toEqual([range(0, 0, SHEET_MAX_ROWS - 1, 0)])
		expect(home.reveal).toEqual({ row: 0, col: 0 })
		expect(end.selection.ranges).toEqual([range(0, 0, SHEET_MAX_ROWS - 1, 4)])
		expect(end.reveal).toEqual({ row: 0, col: 4 })
		expect(move(on, "Ctrl+Shift+End", all).selection.ranges).toEqual([range(0, 0, 9, 4)])
	})

	it("take a merge on the way whole", () => {
		const merged = sheet({ merges: [range(5, 2, 7, 3)] })
		const { selection } = move(merged, "Shift+ArrowDown", row)

		expect(selection.ranges).toEqual([range(4, 0, 7, SHEET_MAX_COLS - 1)])
		expect(move(merged, "Shift+ArrowDown", selection).selection.ranges).toEqual([range(4, 0, 8, SHEET_MAX_COLS - 1)])
	})
})

describe("a selected merge", () => {
	const merge = range(0, 0, 0, 2)
	const on = sheet({ merges: [merge] })
	const opened = fromSelectionState({ activeRow: 0, activeCol: 0, ranges: [merge] }, [merge])

	it("is one cell, however it was selected", () => {
		expect(singleCell(opened, [merge])).toBe(true)
		expect(singleCell(cellSelection({ row: 0, col: 0 }, [merge]), [merge])).toBe(true)
		// Unmerged since, it is three.
		expect(singleCell(cellSelection({ row: 0, col: 0 }, [merge]), [])).toBe(false)
		expect(singleCell(opened, [])).toBe(false)
		expect(singleCell(cellSelection({ row: 4, col: 4 }, []), [])).toBe(true)
		expect(singleCell(selected([range(0, 0, 1, 2)]), [merge])).toBe(false)
		expect(singleCell(selected([merge, range(3, 0, 3, 0)]), [merge])).toBe(false)
	})

	it("is left by Enter and Tab as by the arrows", () => {
		const middle = fromSelectionState({ activeRow: 4, activeCol: 3, ranges: [range(4, 3, 5, 4)] }, [])
		const inside = sheet({ merges: [range(4, 3, 5, 4)] })

		expect(move(on, "Enter", opened).selection).toEqual(cellSelection({ row: 1, col: 0 }, []))
		expect(move(on, "Tab", opened).selection).toEqual(cellSelection({ row: 0, col: 3 }, []))
		expect(move(inside, "Shift+Enter", middle).selection).toEqual(cellSelection({ row: 3, col: 3 }, []))
		expect(move(inside, "Shift+Tab", middle).selection).toEqual(cellSelection({ row: 4, col: 2 }, []))
	})

	it("is left from its first cell with the active cell on a covered one", () => {
		// C1 dragged back to A1, then merged.
		const back = extendSelection(cellSelection({ row: 0, col: 2 }, []), { row: 0, col: 0 }, [])

		expect(move(on, "Enter", back).selection.active).toEqual({ row: 1, col: 0 })
		expect(move(on, "ArrowDown", back).selection.active).toEqual({ row: 1, col: 0 })
		expect(move(on, "Tab", back).selection.active).toEqual({ row: 0, col: 3 })
	})

	it("cycles again once unmerged, and inside a larger range", () => {
		const clicked = cellSelection({ row: 0, col: 0 }, [merge])

		expect(walk(sheet(), "Tab", clicked, 3)).toEqual([
			[0, 1],
			[0, 2],
			[0, 0]
		])
		expect(walk(on, "Enter", selected([range(0, 0, 1, 2)]), 4)).toEqual([
			[1, 0],
			[1, 1],
			[1, 2],
			[0, 0]
		])
	})
})

describe("the page keys over hidden rows and columns", () => {
	// Rows 11 to 5000 hidden, 12000 drawn.
	const on = sheet({ hiddenRows: [[10, 4999]], rows: 12_000 })

	it("move by the rows shown on screen", () => {
		const page = pageStep({ axis: on.axes.rows, first: 0, last: 5008 }, 20)

		expect(page).toBe(18)
		expect(pageStep({ axis: on.axes.rows, first: 3, last: 3 }, 20)).toBe(1)
		expect(pageStep(undefined, 20)).toBe(20)

		const from = (key: string, row: number): number => move(on, key, cellSelection({ row, col: 0 }, []), page).selection.active.row

		// Below the gap, above it, and back.
		expect(from("PageDown", 5003)).toBe(5021)
		expect(from("PageDown", 3)).toBe(5011)
		expect(from("PageUp", 5011)).toBe(3)
		expect(from("PageUp", 5021)).toBe(5003)
		expect(from("PageUp", 5)).toBe(0)
		expect(from("PageDown", 11_995)).toBe(11_999)
	})

	it("move sideways by the columns shown, past the ones drawn too", () => {
		const wide = sheet({ hiddenCols: [[3, 9]] })

		expect(screenCol(wide.axes.cols, wide.layout, 1, 4, 1)).toBe(12)
		expect(screenCol(wide.axes.cols, wide.layout, 12, 4, -1)).toBe(1)
		expect(screenCol(wide.axes.cols, wide.layout, 1, 4, -1)).toBe(0)
		expect(screenCol(wide.axes.cols, wide.layout, 24, 4, 1)).toBe(28)
		expect(screenCol(wide.axes.cols, wide.layout, SHEET_MAX_COLS - 2, 4, 1)).toBe(SHEET_MAX_COLS - 1)

		const cut = sheet({ hiddenCols: [[28, SHEET_MAX_COLS - 1]] })

		expect(screenCol(cut.axes.cols, cut.layout, 24, 8, 1)).toBe(27)
	})
})
