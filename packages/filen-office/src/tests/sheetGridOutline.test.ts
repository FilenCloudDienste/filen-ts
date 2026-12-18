import { describe, expect, it } from "vitest"
import { AxisFlag, type SheetAxisLayout, type SheetLayout } from "../core/sheet/protocol"
import { createGridAxis } from "../react/sheet/axis"
import { OUTLINE_STEP, axisOutline, outlineGutter } from "../react/sheet/outline"
import { paintChrome } from "../react/sheet/paint/chrome"
import { outlineCommand } from "../react/sheet/selection"
import { DEFAULT_THEME } from "../react/sheet/theme"
import { gridView, outlineHit, rowHeaderWidth, screenOf } from "../react/sheet/view"
import { RecordingCanvas } from "./sheetGridCanvas"

// The outline bar: groups read from the layout, the header bands widened by it, presses on its buttons and brackets,
// and what the chrome layer draws there.

const L1 = 1 << AxisFlag.OUTLINE_SHIFT
const L2 = 2 << AxisFlag.OUTLINE_SHIFT

function axisLayout(defaultSize: number, entries: readonly [index: number, flags: number, count?: number][]): SheetAxisLayout {
	const hidden = (flags: number): boolean => (flags & AxisFlag.HIDDEN) !== 0

	return {
		defaultSize,
		indices: Uint32Array.from(entries, entry => entry[0]),
		sizes: Float32Array.from(entries, entry => (hidden(entry[1]) ? 0 : defaultSize)),
		styles: new Uint32Array(entries.length),
		flags: Uint16Array.from(entries, entry => entry[1]),
		counts: Uint32Array.from(entries, entry => entry[2] ?? 1)
	}
}

function layout(rows: SheetAxisLayout, cols: SheetAxisLayout, extra: Partial<SheetLayout> = {}): SheetLayout {
	return {
		sheet: 0,
		version: 1,
		rowCount: 20,
		colCount: 10,
		rows,
		cols,
		merges: new Uint32Array(0),
		pane: null,
		zoom: 100,
		gridLines: true,
		headings: true,
		rightToLeft: false,
		protection: null,
		...extra
	}
}

// Rows 1-4 grouped, 2-3 a level deeper (summary row 5); columns 2-3 grouped and collapsed (summary column 4).
const ROWS = axisLayout(20, [
	[1, L1],
	[2, L2, 2],
	[4, L1]
])
const COLS = axisLayout(64, [
	[2, L1 | AxisFlag.HIDDEN, 2],
	[4, AxisFlag.COLLAPSED]
])

function view(extra: Partial<SheetLayout> = {}) {
	const sheet = layout(ROWS, COLS, extra)
	const axes = { rows: createGridAxis(ROWS, 200, 1), cols: createGridAxis(COLS, 40, 1), scale: 1 }

	return gridView(axes, sheet, { top: 0, left: 0 }, 900, 400)
}

describe("outline groups from a layout", () => {
	it("reads each level's groups once per layout", () => {
		const outline = axisOutline(ROWS, true)

		expect(outline.depth).toBe(2)
		expect(outline.groups[0]).toEqual([{ level: 1, start: 1, end: 4 }])
		expect(outline.groups[1]).toEqual([{ level: 2, start: 2, end: 3 }])
		expect(axisOutline(ROWS, true)).toBe(outline)
		expect(outlineGutter(outline)).toBe(3 * OUTLINE_STEP)
		expect(axisOutline(axisLayout(20, [[3, AxisFlag.HIDDEN]]), true).depth).toBe(0)
	})
})

describe("the outline bar in the grid view", () => {
	it("widens the header bands by each axis's bar", () => {
		const shown = view()

		expect(shown.rows.gutter).toBe(3 * OUTLINE_STEP)
		expect(shown.cols.gutter).toBe(2 * OUTLINE_STEP)
		expect(shown.cols.header).toBe(3 * OUTLINE_STEP + rowHeaderWidth(200, true))
		expect(shown.rows.header).toBe(2 * OUTLINE_STEP + 20)
	})

	it("keeps a band for the level buttons where the sheet hides its headings", () => {
		const shown = view({ headings: false })

		expect(shown.rows.header).toBe(2 * OUTLINE_STEP + 20)
		expect(shown.cols.header).toBeGreaterThan(3 * OUTLINE_STEP)
	})

	it("hit-tests the level buttons, a group's button and its bracket", () => {
		const shown = view()
		const middle = (row: number): number => screenOf(shown.rows, row) + 10

		// Row level buttons sit in the column headings' part of the corner.
		expect(outlineHit(shown, OUTLINE_STEP / 2, shown.cols.gutter + 5)).toEqual({ axis: "rows", edit: { op: "level", level: 1 } })
		expect(outlineHit(shown, 2.5 * OUTLINE_STEP, shown.cols.gutter + 5)).toEqual({ axis: "rows", edit: { op: "level", level: 3 } })
		expect(outlineHit(shown, OUTLINE_STEP / 2, 5)).toBeNull()
		// The level-1 group's button on its summary row 5, the level-2 one's on row 4.
		expect(outlineHit(shown, OUTLINE_STEP / 2, middle(5))).toEqual({ axis: "rows", edit: { op: "collapse", at: 1, level: 1 } })
		expect(outlineHit(shown, 1.5 * OUTLINE_STEP, middle(4))).toEqual({ axis: "rows", edit: { op: "collapse", at: 2, level: 2 } })
		// The bracket along row 2.
		expect(outlineHit(shown, OUTLINE_STEP / 2, middle(2))).toEqual({ axis: "rows", edit: { op: "collapse", at: 1, level: 1 } })
		expect(outlineHit(shown, OUTLINE_STEP / 2, middle(8))).toBeNull()
		// The collapsed column group expands from its summary column.
		expect(outlineHit(shown, screenOf(shown.cols, 4) + 32, OUTLINE_STEP / 2)).toEqual({
			axis: "cols",
			edit: { op: "expand", at: 2, level: 1 }
		})
	})

	it("puts the button before a group when summaries sit above it", () => {
		const shown = view({ summaryAbove: true })

		expect(outlineHit(shown, OUTLINE_STEP / 2, screenOf(shown.rows, 0) + 10)).toEqual({
			axis: "rows",
			edit: { op: "collapse", at: 1, level: 1 }
		})
	})

	it("draws the level buttons and a + on a collapsed group", () => {
		const shown = view()
		const canvas = new RecordingCanvas()

		paintChrome(canvas, { view: shown, theme: DEFAULT_THEME, pixelRatio: 1, selection: null, merges: [], guide: null })

		const texts = canvas.calls.filter(call => call.op === "fillText").map(call => call.args[0])

		expect(texts).toEqual(expect.arrayContaining(["1", "2", "3"]))
		// The row headings start past the bar.
		const label = canvas.calls.find(call => call.op === "fillText" && call.args[0] === "6")

		expect(label?.args[1]).toBeGreaterThan(3 * OUTLINE_STEP)
		// The + of the collapsed column group: a vertical stroke inside the top bar.
		const plus = canvas.calls.find(
			call =>
				call.op === "fillRect" &&
				call.args[2] === 1 &&
				call.args[3] === 11 - 6 &&
				(call.args[1] as number) < OUTLINE_STEP &&
				Math.abs((call.args[0] as number) - (screenOf(shown.cols, 4) + 32)) <= 1
		)

		expect(plus).toBeDefined()
	})
})

describe("group and ungroup on a selection", () => {
	it("groups columns when whole columns are selected, rows otherwise", () => {
		const whole = { startRow: 0, startCol: 2, endRow: 1_048_575, endCol: 3 }
		const cells = { startRow: 4, startCol: 1, endRow: 6, endCol: 2 }

		expect(outlineCommand("group", 0, [whole])).toEqual({
			type: "axis.outline",
			sheet: 0,
			axis: "cols",
			edit: { op: "group", spans: [{ start: 2, end: 3 }] }
		})
		expect(outlineCommand("ungroup", 0, [cells])).toEqual({
			type: "axis.outline",
			sheet: 0,
			axis: "rows",
			edit: { op: "ungroup", spans: [{ start: 4, end: 6 }] }
		})
	})
})
