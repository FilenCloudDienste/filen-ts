import type { Node } from "prosemirror-model"
import { LINE_FLOATS, LINE_INTS, LineFloat, LineInt } from "../../../text/index"
import { Item, type StoryPart } from "../../model/index"
import { ref } from "../../layout/edits"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, SOURCE_INTS, SourceFlag, SourceInt, type PageDisplayList } from "../../layout/index"
import type { ObjectHit, ObjectHitProvider } from "../../paged/objects"
import { cellBoxes } from "../../paged/cells"
import type { PagedEditor } from "../../paged/editor"
import type { HitResult } from "../../paged/geometry"
import { DOCX_CELL_EDGES, type DocxCellEdge } from "../commands/tables"
import { docxSchema } from "../schema"
import { tableRightToLeft } from "../snapshot/table"
import { tableMap } from "./map"
import { minColumn, tableCellMargins } from "./margins"
import { openColumnWidths } from "./laid"
import { columnWidths, type PlacedTable } from "./ops"

// Column borders of the active story's tables, for dragging a column's width: the vertical border line a
// press is on (within TOLERANCE screen px), as the grid column it ends (`part` "column:<index>", what
// table.column.width takes) at the table's position. A table's left edge (its right edge in a right-to-left
// table) and borderless cells have no border to drag.
//
// The page holds borders and text lines, not cells, so the cell boundary a border stands on comes from the
// text: a border is as tall as the row that drew it, a cell's lines lie between its borders (a cell a vertical
// merge continues has the lines of the merge's first cell) and the row's cells are in grid order (reversed when
// the table is right to left). A border among a cell's lines is a nested table's, or no table's.

const TOLERANCE = 3
// How far a cell's text starts inside its border (Word's default cell margin, px): for placing a boundary
// between cells that have no text to go by.
const MARGIN = 108 / 15
const nodes = docxSchema.nodes

// The table cell a text line is in, at one nesting level.
interface Level {
	readonly tablePos: number
	readonly table: Node
	readonly row: number
	readonly cell: number
}

interface PlacedLine {
	readonly left: number
	readonly right: number
	readonly middle: number
	// Outermost first.
	readonly levels: readonly Level[]
}

interface Range {
	readonly left: number
	readonly right: number
}

// The story's lines in table cells on the page, with the cells they are in.
function placedLines(editor: PagedEditor, page: PageDisplayList): PlacedLine[] {
	const text = page.text
	const doc = editor.session.state.doc
	const out: PlacedLine[] = []

	for (let line = 0; line < text.lineCount; line++) {
		const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

		if (((page.sourceInts[source * SOURCE_INTS + SourceInt.FLAGS] ?? 0) & SourceFlag.IN_TABLE) === 0) continue

		const hit = editor.geometry.atLine(page, line, text.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0)

		if (hit === undefined || hit.atom) continue

		const $pos = doc.resolve(hit.pos)
		const levels: Level[] = []

		for (let depth = 1; depth + 2 <= $pos.depth; depth++) {
			const table = $pos.node(depth)

			if (table.type === nodes.table)
				levels.push({ tablePos: $pos.before(depth), table, row: $pos.index(depth), cell: $pos.index(depth + 1) })
		}

		if (levels.length === 0) continue

		// A sideways line by what it covers on the page, as the borders are.
		const { x, y, width, height } = editor.geometry.pageBox(page, line)

		out.push({ left: x, right: x + width, middle: y + height / 2, levels })
	}

	return out
}

// Whether a table of the active story is laid out right to left (w:bidiVisual).
export function rightToLeft(editor: PagedEditor, table: Node): boolean {
	return tableRightToLeft(editor.session.story.part, editor.session.context, table)
}

// The widths (twips) of the columns of a table of the story being edited, as the commands on them take them.
function shownWidths(editor: PagedEditor, table: PlacedTable): number[] {
	const session = editor.session

	return columnWidths(session.state.doc, session.context, session.story.part, table, openColumnWidths(editor, table))
}

// The cell boundary of row `r` of `table` at x `edge`, given the x range of each cell's lines: the number of
// cells before it (1 to the row's cell count); the cell it is inside of; or undefined when none fits.
function boundary(
	editor: PagedEditor,
	table: PlacedTable,
	r: number,
	ranges: readonly (Range | undefined)[],
	edge: number
): { readonly cells: number } | { readonly inside: number } | undefined {
	const map = table.map
	const row = map.row(r)
	const count = row.starts.length

	for (let index = 0; index < count; index++) {
		const range = ranges[index]

		if (range !== undefined && range.left < edge - 1 && range.right > edge + 1) return { inside: index }
	}

	const known = ranges.flatMap((range, index) => (range === undefined ? [] : [{ index, ...range }]))
	const first = known[0]
	const last = known[known.length - 1]
	const rtl =
		first !== undefined && last !== undefined && first.index !== last.index ? last.left < first.left : rightToLeft(editor, map.table)
	const before = (range: Range): boolean => (rtl ? range.left >= edge - 1 : range.right <= edge + 1)
	const fits: number[] = []

	for (let k = 1; k <= count; k++) if (known.every(cell => before(cell) === cell.index < k)) fits.push(k)

	if (fits.length <= 1) return fits.length === 0 ? undefined : { cells: fits[0] ?? 1 }

	// Cells without text next to the border: the boundary the grid puts nearest it, placed from the cells with
	// text.
	const offsets = [0]

	for (const width of shownWidths(editor, table)) offsets.push((offsets[offsets.length - 1] ?? 0) + width)

	const anchors = known.map(cell => ({
		at: offsets[row.starts[cell.index] ?? 0] ?? 0,
		x: rtl ? cell.right + MARGIN : cell.left - MARGIN
	}))
	const a = anchors[0] ?? { at: 0, x: edge }
	const b = anchors[anchors.length - 1] ?? a
	const slope = b.at !== a.at ? (b.x - a.x) / (b.at - a.at) : rtl ? -1 / 15 : 1 / 15
	let best = fits[0] ?? 1
	let distance = Infinity

	for (const k of fits) {
		const away = Math.abs(a.x + slope * ((offsets[row.starts[k] ?? row.end] ?? 0) - a.at) - edge)

		if (away < distance) {
			distance = away
			best = k
		}
	}

	return { cells: best }
}

// The table and grid column of the border at x `edge` over [top, bottom], among the tables at nesting level
// `level` of the lines `within` keeps.
function columnAt(
	editor: PagedEditor,
	lines: readonly PlacedLine[],
	level: number,
	within: (line: PlacedLine) => boolean,
	edge: number,
	top: number,
	bottom: number
): { readonly tablePos: number; readonly column: number } | undefined {
	const inBand = (line: PlacedLine): boolean => line.middle >= top - 1 && line.middle <= bottom + 1
	const own = lines.filter(line => line.levels.length > level && within(line))
	let table: Level | undefined
	let distance = Infinity

	// The table of the band's line nearest the border.
	for (const line of own) {
		if (!inBand(line)) continue

		const away = edge < line.left ? line.left - edge : edge > line.right ? edge - line.right : 0

		if (away < distance) {
			distance = away
			table = line.levels[level]
		}
	}

	if (table === undefined) return undefined

	const tablePos = table.tablePos
	const map = tableMap(table.table, editor.session.story.part, editor.session.context.store)
	const lineAt = (line: PlacedLine): Level | undefined => line.levels[level]
	const ofTable = own.filter(line => lineAt(line)?.tablePos === tablePos)
	// The row that drew the border: the last with lines in its band (rows above reach into it only with merges).
	let r = -1

	for (const line of ofTable) if (inBand(line)) r = Math.max(r, lineAt(line)?.row ?? -1)

	const row = map.row(r)
	const ranges: (Range | undefined)[] = []

	for (let index = 0; index < row.starts.length; index++) {
		let cellRow = r
		let cell = index

		// A cell a merge continues has the lines of the merge's first cell.
		if (map.continues(r, index)) {
			cellRow = map.chain(r, index).top
			cell = map.cellExactly(cellRow, row.starts[index] ?? 0, row.spans[index] ?? 1)
		}

		let range: Range | undefined

		for (const line of ofTable) {
			const at = lineAt(line)

			if (at?.row !== cellRow || at.cell !== cell) continue

			range = range === undefined ? line : { left: Math.min(range.left, line.left), right: Math.max(range.right, line.right) }
		}

		ranges.push(range === undefined ? undefined : { left: range.left, right: range.right })
	}

	const found = boundary(editor, { map, pos: tablePos }, r, ranges, edge)
	const cells = found !== undefined && "cells" in found ? found.cells : 0
	// A border shorter than the row (a nested table's) leaves some of the row's lines out of its band.
	const whole = ofTable.every(line => lineAt(line)?.row !== r || inBand(line))

	if (cells === 0 || !whole) {
		const inside = found !== undefined && "inside" in found ? found.inside : -1
		const nested = columnAt(
			editor,
			ofTable,
			level + 1,
			line => lineAt(line)?.row === r && (inside < 0 || lineAt(line)?.cell === inside),
			edge,
			top,
			bottom
		)

		// Without a nested table there, a row whose exact height cuts its lines off still drew the border.
		if (nested !== undefined || cells === 0) return nested
	}

	const cell = cells - 1

	return { tablePos, column: (row.starts[cell] ?? 0) + (row.spans[cell] ?? 1) - 1 }
}

// `zoom`: screen px per page px (the tolerance is the same on screen at every zoom).
function borderAt(editor: PagedEditor, pageIndex: number, x: number, y: number, zoom = 1): ObjectHit | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const floats = page.graphicFloats
	const ints = page.graphicInts
	let border = -1
	let distance = TOLERANCE / (zoom > 0 ? zoom : 1)

	for (let k = 0; k < page.graphicCount; k++) {
		if (ints[k * GRAPHIC_INTS] !== PageGraphic.BORDER) continue

		const left = floats[k * GRAPHIC_FLOATS] ?? 0
		const top = floats[k * GRAPHIC_FLOATS + 1] ?? 0
		const width = floats[k * GRAPHIC_FLOATS + 2] ?? 0
		const height = floats[k * GRAPHIC_FLOATS + 3] ?? 0

		if (height <= width || y < top || y > top + height) continue

		const away = Math.abs(left + width / 2 - x)

		if (away <= distance) {
			distance = away
			border = k
		}
	}

	if (border < 0) return undefined

	const box = {
		x: floats[border * GRAPHIC_FLOATS] ?? 0,
		y: floats[border * GRAPHIC_FLOATS + 1] ?? 0,
		width: floats[border * GRAPHIC_FLOATS + 2] ?? 0,
		height: floats[border * GRAPHIC_FLOATS + 3] ?? 0
	}
	const found = columnAt(editor, placedLines(editor, page), 0, () => true, box.x + box.width / 2, box.y, box.y + box.height)

	return found === undefined
		? undefined
		: { kind: "tableBorder", story: editor.activeStory, pos: found.tablePos, box, part: `column:${String(found.column)}` }
}

export const TABLE_HITS: readonly ObjectHitProvider[] = [{ kind: "tableBorder", hit: borderAt }]

// What dragging a column border (a "tableBorder" hit) changes: the grid column it ends (table.column.width's
// index), the grid's widths in twips, whether the table is right to left (a drag to the right then narrows the
// column) and the narrowest a column may get (room for its cell margins).
export interface DocxTableBorder {
	readonly column: number
	readonly widths: readonly number[]
	readonly rtl: boolean
	readonly minTwips: number
}

const COLUMN_PART = /^column:(\d+)$/

// The border of a "tableBorder" hit, or undefined when the table is gone or the hit is another kind's. Widths
// are the grid table.column.width sizes (a row longer than w:tblGrid padded), read when a drag starts.
export function tableBorderOf(editor: PagedEditor, hit: ObjectHit): DocxTableBorder | undefined {
	const column = hit.kind === "tableBorder" ? COLUMN_PART.exec(hit.part ?? "")?.[1] : undefined
	const session = column === undefined ? undefined : editor.storySession(hit.story)
	const table = session?.state.doc.nodeAt(hit.pos)

	if (session === undefined || table?.type !== nodes.table) return undefined

	const index = Number(column)
	const part = session.story.part
	const map = tableMap(table, part, session.context.store)
	const placed = { map, pos: hit.pos }
	const widths =
		hit.story === editor.activeStory ? shownWidths(editor, placed) : columnWidths(session.state.doc, session.context, part, placed)

	if (index >= widths.length) return undefined

	return {
		column: index,
		widths,
		rtl: tableRightToLeft(part, session.context, table),
		minTwips: minColumn(tableCellMargins(part, session.context, table))
	}
}

// The caret that puts the selection in the table of a "tableBorder" hit pressed at text `at`: there, or, as that may be
// a nested table's, in the table's own cell around it. Undefined when the table is gone.
export function tableBorderCaret(editor: PagedEditor, hit: ObjectHit, at: HitResult): HitResult | undefined {
	const doc = editor.session.state.doc
	const table = doc.nodeAt(hit.pos)

	if (hit.story !== editor.activeStory || table?.type !== nodes.table) return undefined

	const $pos = doc.resolve(at.pos)
	let inner = $pos.depth

	while (inner > 0 && $pos.node(inner).type !== nodes.table) inner--

	if (inner > 0 && $pos.before(inner) === hit.pos) return at

	let cell: { readonly node: Node; readonly pos: number } | undefined

	for (let depth = inner; depth > 0; depth--)
		if ($pos.node(depth).type === nodes.table && $pos.before(depth) === hit.pos)
			cell = { node: $pos.node(depth + 2), pos: $pos.before(depth + 2) }

	// Pressed at text outside it: its first cell.
	const paragraph = cell === undefined ? ownTextblock(table.child(0), hit.pos + 2) : ownTextblock(cell.node, cell.pos + 1)

	return paragraph === undefined ? undefined : { pos: paragraph.pos + 1, affinity: 1, page: at.page, line: -1, atom: false }
}

// Cells of the active story's tables, for drawing one edge of one (Word's Border Painter): the cell whose box (an
// editing layout's PageGraphic.CELL) the point is in, the innermost of nested ones, or else the nearest within
// TOLERANCE screen px, and the edge of it nearest the point (`part` "edge:<edge>"); `pos` is the cell's.
function cellAt(editor: PagedEditor, pageIndex: number, x: number, y: number, zoom = 1): ObjectHit | undefined {
	const page = editor.page(pageIndex)

	if (page === undefined) return undefined

	const boxes = cellBoxes(page)
	const found = boxes.nearest(x, y, TOLERANCE / (zoom > 0 ? zoom : 1))

	if (found < 0) return undefined

	const box = { x: boxes.left(found), y: boxes.top(found), width: boxes.width(found), height: boxes.height(found) }
	const cell = editor.layout.laidTables.cellOf(boxes.keys[found] ?? 0)
	const pos = cell === undefined ? undefined : cellPosition(editor, pageIndex, box, cell)

	if (pos === undefined) return undefined

	const away: Readonly<Record<DocxCellEdge, number>> = {
		top: Math.abs(y - box.y),
		bottom: Math.abs(box.y + box.height - y),
		left: Math.abs(x - box.x),
		right: Math.abs(box.x + box.width - x)
	}
	let edge: DocxCellEdge = "top"

	for (const side of DOCX_CELL_EDGES) if (away[side] < away[edge]) edge = side

	return { kind: "tableCell", story: editor.activeStory, pos, box, part: `edge:${edge}` }
}

// The position of the cell (a ref) a box on page `pageIndex` was drawn for in the active story's document: among
// the tables around the text at the box's middle, else among all of the story's.
function cellPosition(
	editor: PagedEditor,
	pageIndex: number,
	box: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
	cell: number
): number | undefined {
	const doc = editor.session.state.doc
	const hit = editor.hitTest(pageIndex, box.x + box.width / 2, box.y + box.height / 2)

	if (hit !== undefined) {
		const $pos = doc.resolve(hit.pos)

		for (let depth = $pos.depth; depth >= 1; depth--) {
			if ($pos.node(depth).type !== nodes.table) continue

			const found = cellIn(editor, $pos.node(depth), $pos.before(depth), cell)

			if (found !== undefined) return found
		}
	}

	let found: number | undefined

	doc.descendants((node, pos) => {
		if (found !== undefined || node.isTextblock) return false
		if (node.type === nodes.table) found = cellIn(editor, node, pos, cell)

		return found === undefined
	})

	return found
}

// The position of the cell of `table` (at `tablePos`) laid out as `cell` (a ref), or undefined.
function cellIn(editor: PagedEditor, table: Node, tablePos: number, cell: number): number | undefined {
	const story = editor.session.story.part
	let rowPos = tablePos + 1

	for (let r = 0; r < table.childCount; r++) {
		const row = table.child(r)
		let cellPos = rowPos + 1

		for (let index = 0; index < row.childCount; index++) {
			const node = row.child(index)
			const src = node.attrs["src"]

			if (typeof src === "number" && src >= 0 && story.kinds[src] === Item.Cell && ref(story.index, src) === cell) return cellPos

			// A row laid out from an overlay: the cell holding one of its paragraphs there.
			const paragraph = ownTextblock(node, cellPos + 1)
			const key = paragraph === undefined ? undefined : editor.story.keyOf(paragraph.pos, paragraph.node)
			const part = key === undefined ? undefined : editor.edits.part(key.part)
			const item = key === undefined || part === undefined ? -1 : cellHolding(part, key.item)

			if (key !== undefined && item >= 0 && ref(key.part, item) === cell) return cellPos

			cellPos += node.nodeSize
		}

		rowPos += row.nodeSize
	}

	return undefined
}

// The first textblock among `node`'s content (starting at `start`), nested tables left out.
function ownTextblock(node: Node, start: number): { readonly node: Node; readonly pos: number } | undefined {
	let pos = start

	for (let index = 0; index < node.childCount; index++) {
		const child = node.child(index)

		if (child.isTextblock) return { node: child, pos }

		if (child.type !== nodes.table) {
			const inner = ownTextblock(child, pos + 1)

			if (inner !== undefined) return inner
		}

		pos += child.nodeSize
	}

	return undefined
}

// The innermost cell of `part` holding item `item`, or -1.
function cellHolding(part: StoryPart, item: number): number {
	for (let k = item - 1; k >= 0; k--) if (part.kinds[k] === Item.Cell && part.end(k) > item) return k

	return -1
}

// After every other kind, and only on request: every point of a table is in a cell.
export const TABLE_CELL_HITS: readonly ObjectHitProvider[] = [{ kind: "tableCell", hit: cellAt, onRequest: true }]

// What a "tableCell" hit points at: the caret in its cell (where table.cell.border acts) and the edge.
export interface DocxCellEdgeTarget {
	readonly caret: HitResult
	readonly edge: DocxCellEdge
}

const EDGE_PART = /^edge:(top|bottom|left|right)$/

// The cell edge of a "tableCell" hit, or undefined when the cell is gone or the hit is another kind's.
export function tableCellEdgeOf(editor: PagedEditor, hit: ObjectHit, page: number): DocxCellEdgeTarget | undefined {
	const edge = hit.kind === "tableCell" ? (EDGE_PART.exec(hit.part ?? "")?.[1] as DocxCellEdge | undefined) : undefined
	const session = edge === undefined ? undefined : editor.storySession(hit.story)
	const cell = session?.state.doc.nodeAt(hit.pos)

	if (edge === undefined || cell?.type !== nodes.table_cell || hit.story !== editor.activeStory) return undefined

	const paragraph = ownTextblock(cell, hit.pos + 1)

	return paragraph === undefined ? undefined : { caret: { pos: paragraph.pos + 1, affinity: 1, page, line: -1, atom: false }, edge }
}
