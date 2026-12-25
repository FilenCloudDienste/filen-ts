import type { LineProps, ShapeRef, TableCellProps, TableModel } from "../../model"
import { areasOf, coveringRange, type CellArea } from "../apply/table"
import type { CellRange, DeckOp } from "../ops"
import { EMU_PER_PX } from "../../../drawingml/reader"

// The Table Layout and Table Design commands on a selection of cells (the cell the caret is in, or a range): ops out,
// each command one history step (several ops go through oneStep). Rows and columns go in beside the selection and
// take its formatting; deleting every row or column deletes the table, as PowerPoint does. The commands read a
// table's shape (sizes and merged areas): from the model in the worker, from the render's table layer on the page.

export interface TableShape {
	// Column widths and row heights, EMU.
	readonly grid: readonly number[]
	readonly heights: readonly number[]
	readonly areas: readonly CellArea[]
}

export function tableShapeOf(table: TableModel): TableShape | undefined {
	const areas = areasOf(table)

	return areas === undefined ? undefined : { grid: table.grid, heights: table.rows.map(row => row.h), areas }
}

// The shape a table frame's render layer carries (SlideLayer.table: px edges, areas as row, col, rows, cols).
export function tableShapeOfLayer(layer: {
	readonly columnEdges: readonly number[]
	readonly rowEdges: readonly number[]
	readonly areas: ArrayLike<number>
}): TableShape {
	const sizes = (edges: readonly number[]): number[] => edges.slice(1).map((edge, k) => Math.round((edge - (edges[k] ?? 0)) * EMU_PER_PX))
	const areas: CellArea[] = []

	for (let k = 0; k + 3 < layer.areas.length; k += 4)
		areas.push({ r: layer.areas[k] ?? 0, c: layer.areas[k + 1] ?? 0, rows: layer.areas[k + 2] ?? 1, cols: layer.areas[k + 3] ?? 1 })

	return { grid: sizes(layer.columnEdges), heights: sizes(layer.rowEdges), areas }
}

interface LayerEdges {
	// From the table's start edge: its right edge in a right-to-left table.
	readonly columnEdges: readonly number[]
	readonly rowEdges: readonly number[]
	readonly flags?: TableModel["flags"]
}

// The layer x (px) of a distance from the table's start edge.
function physicalX(shape: LayerEdges, offset: number): number {
	return shape.flags?.rtl === true ? (shape.columnEdges[shape.columnEdges.length - 1] ?? 0) - offset : offset
}

// The horizontal extent (px in the layer's space) of grid columns col..col + cols - 1.
export function columnsBox(shape: LayerEdges, col: number, cols: number): { readonly x: number; readonly width: number } {
	const start = shape.columnEdges[col] ?? 0
	const width = (shape.columnEdges[col + cols] ?? start) - start

	return { x: shape.flags?.rtl === true ? physicalX(shape, start + width) : start, width }
}

// The cell under a point of the table (px in the layer's space), as its merged area's origin; undefined outside it.
export function cellAt(shape: LayerEdges, areas: readonly CellArea[], x: number, y: number): CellRange | undefined {
	const offset = physicalX(shape, x)

	if (offset < 0 || y < 0) return undefined

	const col = shape.columnEdges.findIndex((edge, k) => k > 0 && offset < edge) - 1
	const row = shape.rowEdges.findIndex((edge, k) => k > 0 && y < edge) - 1

	if (col < 0 || row < 0) return undefined

	const area = areas.find(each => row >= each.r && row < each.r + each.rows && col >= each.c && col < each.c + each.cols)

	return area === undefined ? undefined : { row: area.r, col: area.c, rows: area.rows, cols: area.cols }
}

export type TableCommand =
	| "insertAbove"
	| "insertBelow"
	| "insertLeft"
	| "insertRight"
	| "deleteRows"
	| "deleteColumns"
	| "deleteTable"
	| "merge"
	| "split"
	| "distributeRows"
	| "distributeColumns"

// The range a selection covers in whole merged cells.
export function selectionRange(table: TableShape, range: CellRange): CellRange {
	return coveringRange(table.areas, range)
}

export function canMerge(table: TableShape, range: CellRange): boolean {
	const covering = selectionRange(table, range)

	return covering.rows > 1 || covering.cols > 1
}

// A selection of exactly one cell: a merged cell splits back, a single cell splits in two columns.
export function canSplit(table: TableShape, range: CellRange): boolean {
	const area = table.areas.find(each => each.r === range.row && each.c === range.col)

	if (area === undefined || area.rows !== range.rows || area.cols !== range.cols) return false

	return area.rows > 1 || area.cols > 1 || table.grid.length < 1000
}

// The whole table as a range.
export function wholeTable(table: TableShape): CellRange {
	return { row: 0, col: 0, rows: table.heights.length, cols: table.grid.length }
}

function evenly(values: readonly number[], at: number, count: number): number[] {
	let total = 0

	for (let k = at; k < at + count; k++) total += values[k] ?? 0

	const each = Math.round(total / count)

	return Array.from({ length: count }, (_, k) => (k === count - 1 ? total - each * (count - 1) : each))
}

// `rtl`: a right-to-left table, whose left and right are the model's end and start sides.
export function tableCommandOps(target: ShapeRef, table: TableShape, selection: CellRange, command: TableCommand, rtl = false): DeckOp[] {
	const range = selectionRange(table, selection)
	const before = range.col
	const after = range.col + range.cols
	const rowCount = table.heights.length
	const colCount = table.grid.length
	const deleteTable: DeckOp = { family: "shape", kind: "delete", slide: target.slide, shapes: [target.id] }
	// New lines are formatted like the selected ones: without `like`, as the line before them.
	const insertColumns = (at: number): DeckOp[] => [
		{ family: "table", kind: "insertColumns", target, at, count: range.cols, ...(at === before ? { like: before } : {}) }
	]

	switch (command) {
		case "insertAbove":
			return [{ family: "table", kind: "insertRows", target, at: range.row, count: range.rows, like: range.row }]
		case "insertBelow":
			return [{ family: "table", kind: "insertRows", target, at: range.row + range.rows, count: range.rows }]
		case "insertLeft":
			return insertColumns(rtl ? after : before)
		case "insertRight":
			return insertColumns(rtl ? before : after)
		case "deleteRows":
			return range.rows >= rowCount
				? [deleteTable]
				: [{ family: "table", kind: "deleteRows", target, at: range.row, count: range.rows }]
		case "deleteColumns":
			return range.cols >= colCount
				? [deleteTable]
				: [{ family: "table", kind: "deleteColumns", target, at: range.col, count: range.cols }]
		case "deleteTable":
			return [deleteTable]
		case "merge":
			return canMerge(table, range) ? [{ family: "table", kind: "merge", target, range }] : []
		case "split":
			return [{ family: "table", kind: "split", target, row: range.row, col: range.col }]
		case "distributeRows": {
			const rows = range.rows > 1 ? range : wholeTable(table)
			const heights = evenly(table.heights, rows.row, rows.rows)

			// One op for every line (the table copied once for its undo), none when they are even already.
			return heights.every((height, k) => table.heights[rows.row + k] === height)
				? []
				: [{ family: "table", kind: "setRowHeights", target, row: rows.row, heights }]
		}
		case "distributeColumns": {
			const cols = range.cols > 1 ? range : wholeTable(table)
			const widths = evenly(table.grid, cols.col, cols.cols)

			return widths.every((width, k) => table.grid[cols.col + k] === width)
				? []
				: [{ family: "table", kind: "setColumnWidths", target, col: cols.col, widths }]
		}
	}
}

// Fill, borders, margins or alignment on every cell of the selection.
export function cellPropsOp(target: ShapeRef, table: TableShape, selection: CellRange, props: TableCellProps): DeckOp {
	return { family: "table", kind: "setCellProps", target, range: selectionRange(table, selection), props }
}

// The Borders menu: which sides of the selected cells take the pen's line. Left and right are the table's physical
// sides (mirrored onto the model's start and end sides in a right-to-left table).
export type CellBorderPreset =
	| "all"
	| "outside"
	| "inside"
	| "top"
	| "bottom"
	| "left"
	| "right"
	| "insideH"
	| "insideV"
	| "none"
	| "tl2br"
	| "bl2tr"

type CellSide = "l" | "r" | "t" | "b"
type BorderSet = { -readonly [side in CellSide | "tl2br" | "bl2tr"]?: LineProps | "none" }

const OPPOSITE: Readonly<Record<CellSide, CellSide>> = { l: "r", r: "l", t: "b", b: "t" }
const SIDES: readonly CellSide[] = ["t", "b", "l", "r"]

function wantsSide(preset: CellBorderPreset, side: CellSide, outer: boolean): boolean {
	switch (preset) {
		case "all":
		case "none":
			return true
		case "outside":
			return outer
		case "inside":
			return !outer
		case "top":
			return outer && side === "t"
		case "bottom":
			return outer && side === "b"
		case "left":
			return outer && side === "l"
		case "right":
			return outer && side === "r"
		case "insideH":
			return !outer && (side === "t" || side === "b")
		case "insideV":
			return !outer && (side === "l" || side === "r")
		case "tl2br":
		case "bl2tr":
			return false
	}
}

// The ops a Borders preset makes: each cell draws its own sides, so a side on the selection's edge is set on the
// neighbouring cell's facing side as well (a shared edge never keeps the other cell's line). One op for the range
// when every selected cell takes the same sides, else one per merged area.
export function cellBordersOps(
	target: ShapeRef,
	table: TableShape,
	selection: CellRange,
	preset: CellBorderPreset,
	line: LineProps,
	rtl = false
): DeckOp[] {
	const range = selectionRange(table, selection)
	const physical: CellBorderPreset = rtl && preset === "left" ? "right" : rtl && preset === "right" ? "left" : preset
	const value: LineProps | "none" = physical === "none" ? "none" : line
	const lastRow = range.row + range.rows
	const lastCol = range.col + range.cols
	const inRange = (area: CellArea): boolean =>
		area.r >= range.row && area.r + area.rows <= lastRow && area.c >= range.col && area.c + area.cols <= lastCol
	const inside = new Map<CellArea, BorderSet>()
	const outside = new Map<CellArea, BorderSet>()
	const put = (held: Map<CellArea, BorderSet>, area: CellArea, side: keyof BorderSet): void => {
		let set = held.get(area)

		if (set === undefined) {
			set = {}
			held.set(area, set)
		}

		set[side] = value
	}
	const neighbours = (area: CellArea, side: CellSide): CellArea[] =>
		table.areas.filter(other =>
			side === "t" || side === "b"
				? (side === "t" ? other.r + other.rows === area.r : other.r === area.r + area.rows) &&
					other.c < area.c + area.cols &&
					area.c < other.c + other.cols
				: (side === "l" ? other.c + other.cols === area.c : other.c === area.c + area.cols) &&
					other.r < area.r + area.rows &&
					area.r < other.r + other.rows
		)

	for (const area of table.areas) {
		if (!inRange(area)) continue

		const outer: Readonly<Record<CellSide, boolean>> = {
			t: area.r === range.row,
			b: area.r + area.rows === lastRow,
			l: area.c === range.col,
			r: area.c + area.cols === lastCol
		}

		for (const side of SIDES) {
			if (!wantsSide(physical, side, outer[side])) continue

			put(inside, area, side)

			if (outer[side]) for (const other of neighbours(area, side)) put(outside, other, OPPOSITE[side])
		}

		if (physical === "none") {
			put(inside, area, "tl2br")
			put(inside, area, "bl2tr")
		} else if (physical === "tl2br" || physical === "bl2tr") {
			put(inside, area, physical)
		}
	}

	const op = (at: CellRange, borders: BorderSet): DeckOp => ({
		family: "table",
		kind: "setCellProps",
		target,
		range: at,
		props: { borders }
	})
	const areaRange = (area: CellArea): CellRange => ({ row: area.r, col: area.c, rows: area.rows, cols: area.cols })
	const sets = [...inside.values()]
	const first = sets[0]
	const sameSides = (a: BorderSet, b: BorderSet): boolean => {
		const keys = Object.keys(a)

		return keys.length === Object.keys(b).length && keys.every(key => key in b)
	}
	const uniform = first !== undefined && sets.length === table.areas.filter(inRange).length && sets.every(set => sameSides(set, first))
	const ops: DeckOp[] = uniform ? [op(range, first)] : [...inside].map(([area, borders]) => op(areaRange(area), borders))

	for (const [area, borders] of outside) ops.push(op(areaRange(area), borders))

	return ops
}

// The Cell Margins presets (PowerPoint's): left and right, top and bottom, EMU.
export const CELL_MARGIN_PRESETS: readonly {
	readonly id: "normal" | "none" | "narrow" | "wide"
	readonly marL: number
	readonly marR: number
	readonly marT: number
	readonly marB: number
}[] = [
	{ id: "normal", marL: 91440, marR: 91440, marT: 45720, marB: 45720 },
	{ id: "none", marL: 0, marR: 0, marT: 0, marB: 0 },
	{ id: "narrow", marL: 45720, marR: 45720, marT: 45720, marB: 45720 },
	{ id: "wide", marL: 137160, marR: 137160, marT: 137160, marB: 137160 }
]

// A style of the gallery (or none, `styleId` null), or one flag set with the style kept.
export function tableStyleOp(
	target: ShapeRef,
	change: {
		readonly styleId?: string | null
		readonly flag?: keyof TableModel["flags"]
		readonly on?: boolean
	}
): DeckOp {
	return {
		family: "table",
		kind: "setStyle",
		target,
		...(change.styleId === undefined ? {} : { styleId: change.styleId }),
		...(change.flag === undefined ? {} : { flags: { [change.flag]: change.on ?? true } })
	}
}

// The built-in styles the gallery offers (Medium Style 2 in each accent and dark; the renderer and LibreOffice draw
// them by id, render/tableStyles.ts).
export const TABLE_STYLE_GALLERY: readonly { readonly id: string; readonly accent: number | undefined }[] = [
	{ id: "{5C22544A-7EE6-4342-B048-85BDC9FD1C3A}", accent: 1 },
	{ id: "{21E4AEA4-8DFA-4A89-87EB-49C32662AFE0}", accent: 2 },
	{ id: "{F5AB1C69-6EDB-4FF4-983F-18BD219EF322}", accent: 3 },
	{ id: "{00A15C55-8517-42AA-B614-E9B94910E393}", accent: 4 },
	{ id: "{7DF18680-E054-41AD-8BC1-D1AEF772440D}", accent: 5 },
	{ id: "{93296810-A885-4BE3-A3E7-6D5BEEA58F35}", accent: 6 },
	{ id: "{073A0DAA-6AF3-43AB-8588-CEC1D06C72B9}", accent: undefined }
]
