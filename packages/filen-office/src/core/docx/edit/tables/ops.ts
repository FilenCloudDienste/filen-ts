import { appendAll } from "../../../arrays"
import { Fragment, type ContentMatch, type Mark, type Node, type NodeType, type ResolvedPos } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state"
import { Item, Revision, RevisionFlag, type StoryPart } from "../../model/index"
import { Ns } from "../../model/namespaces"
import { openDocumentTranslation } from "../../layout/geometry"
import { heavier } from "../../layout/table"
import type { PropsStore, ResolvedBorder, TableLook, WidthProps } from "../../props/index"
import { textWidthAt } from "../../stories/bodySection"
import { formulaTextDate } from "../../../sheet/input/locale"
import type { SheetLocale } from "../../../sheet/protocol"
import { minuteDate, setParagraphChange, splitParagraphMark, withParagraphChange } from "../../review/track"
import { MAX_TWIPS } from "../commands/base"
import type { DocxShadingFill } from "../commands/formatting"
import { fillOf } from "../formats"
import {
	MAX_TABLE_COLUMNS,
	MAX_TABLE_ROWS,
	type DocxCellBorder,
	type DocxCellEdge,
	type DocxCellMargins,
	type DocxCellTextDirection,
	type DocxCellVAlign,
	type DocxRowHeightRule,
	type DocxTableAlign,
	type DocxTableAutoFit,
	type DocxTableBorderPreset,
	type DocxTableSeparator,
	type DocxTableSortKind,
	type DocxTableStyleOption
} from "../commands/tables"
import { MAIN, dataAttr, type ElementData } from "../copies"
import { splitInto } from "../split"
import { DEFAULT_TABLE_LOOK } from "../../styles/index"
import type { Mutable } from "../../styles/merge"
import type { DocxEditContext } from "../context"
import { markCommand, markSplit, markerNode } from "../invariants/core"
import type { DocxEditorSession } from "../session"
import { minColumn, tableCellMargins } from "./margins"
import { NO_MARKERS, NO_SOURCE, NO_WRAPPERS, docxSchema, tableEdge, type MarkerAttrs, type MarkerList } from "../schema"
import {
	RECORD_KEYS,
	cellOverrides,
	ownItem,
	previousGrid,
	baseCellProps,
	baseRowProps,
	baseTableProps,
	propertySource,
	rowGrid,
	rowOverrides,
	sourceCellProps,
	sourceChanges,
	sourceRowProps,
	sourceTableProps,
	tableMap,
	tableOverrides,
	unresolvedChange,
	type CellBorderOverrides,
	type CellBorderSide,
	type CellChange,
	type CellOverrides,
	type GridChange,
	type MapRow,
	type RowOverrides,
	type ShadingTheme,
	type TableCellMargins,
	type TableMap,
	type TableOverrides,
	type TableRect,
	type TrackStamp
} from "./map"

// Table structure and property edits as transactions of a story's session. Edits of a few rows are steps
// on those rows, made from the end of the table backwards (positions read before stay valid); edits of
// every row (columns, widths) rebuild the table in one step, keeping the nodes of what did not change. Rows
// and cells an edit adds are new (no source), modelled on a neighbour whose properties they copy (their
// row_props / cell_props `from`). A cell's width in twips (w:tcW) is its `colwidth` once an edit changed it.
// While changes are tracked, inserted and deleted rows and cells are recorded (revision bits with a stamp)
// instead of being removed, and property changes (style, alignment, widths, header rows, shading, vertical
// alignment) as w:tblPrChange / w:tblGridChange / w:trPrChange / w:tcPrChange records holding the properties
// before them. Merges and splits apply untracked, as in Word, which never tracks them (it warns "This action
// will not be marked as a change"; w:cellMerge comes only from its document compare).

const nodes = docxSchema.nodes
const marks = docxSchema.marks

// Grid column width when a table has no grid to go by (twips, 1").
const DEFAULT_COLUMN = 1440

// A command's transaction (it records its own tracked changes), an undo step of its own.
function finish(tr: Transaction): Transaction {
	return closeHistory(markCommand(tr))
}

// ---- where the selection is -----------------------------------------------------------------------------

export interface TableAt {
	readonly table: Node
	readonly pos: number
	readonly map: TableMap
	// The cells at the selection's ends (row, index).
	readonly anchor: { readonly row: number; readonly index: number }
	readonly head: { readonly row: number; readonly index: number }
	// The rows and grid columns the selection touches, and that rectangle grown to whole merged cells.
	readonly cells: TableRect
	readonly rect: TableRect
	// Tables around it.
	readonly depth: number
}

const located = new WeakMap<EditorState, TableAt | null>()

// The innermost table holding both ends of the selection, or null.
export function tableAt(state: EditorState, part: StoryPart, store: PropsStore): TableAt | null {
	const cached = located.get(state)

	if (cached !== undefined) return cached

	const found = locate(state, part, store)

	located.set(state, found)

	return found
}

function locate(state: EditorState, part: StoryPart, store: PropsStore): TableAt | null {
	const { $from, $to } = state.selection

	for (let d = Math.min($from.depth, $to.depth) - 2; d >= 1; d--) {
		const table = $from.node(d)

		if (table.type !== nodes.table || $to.node(d) !== table || $from.before(d) !== $to.before(d)) continue

		const pos = $from.before(d)
		const map = tableMap(table, part, store)
		const anchor = { row: $from.index(d), index: $from.index(d + 1) }
		const head = { row: $to.index(d), index: $to.index(d + 1) }
		const a = map.row(anchor.row)
		const b = map.row(head.row)
		const aStart = a.starts[anchor.index] ?? 0
		const bStart = b.starts[head.index] ?? 0
		const cells = {
			top: Math.min(anchor.row, head.row),
			bottom: Math.max(anchor.row, head.row) + 1,
			left: Math.min(aStart, bStart),
			right: Math.max(aStart + (a.spans[anchor.index] ?? 1), bStart + (b.spans[head.index] ?? 1))
		}
		let depth = 0

		for (let k = d - 1; k >= 1; k--) if ($from.node(k).type === nodes.table) depth++

		return { table, pos, map, anchor, head, cells, rect: map.normalize(cells), depth }
	}

	return null
}

// Whether the selection's cells can be merged: more than one cell, every row of the area covered by cells.
export function canMerge(at: TableAt): boolean {
	return at.map.areasIn(at.rect) > 1 && tiles(at.map, at.rect)
}

// Whether the selection is one cell (a merged one counts as one), which a split divides.
export function canSplit(at: TableAt): boolean {
	return at.map.areasIn(at.rect) === 1 && tiles(at.map, at.rect)
}

// Every row of `rect` has cells covering exactly its columns.
function tiles(map: TableMap, rect: TableRect): boolean {
	for (let r = rect.top; r < rect.bottom; r++) {
		const row = map.row(r)
		let covered = 0

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0
			const end = start + (row.spans[index] ?? 1)

			if (end <= rect.left || start >= rect.right) continue
			if (start < rect.left || end > rect.right) return false

			covered += end - start
		}

		if (covered !== rect.right - rect.left) return false
	}

	return true
}

// ---- tracking -------------------------------------------------------------------------------------------

// The stamp edits are recorded with: undefined while changes are not tracked, null when they are but there
// is no author to record (the command is refused).
export function trackStamp(context: DocxEditContext): TrackStamp | null | undefined {
	if (!context.review.tracking) return undefined

	const author = context.identity.author

	if (author === undefined || author === "") return null

	return { author, date: minuteDate(context.identity.now()), id: context.ids.next("revision") }
}

// Who recorded the property change a table, row or cell has, and when: an edit's, else the source's still unresolved.
function changeOf(part: StoryPart, store: PropsStore, node: Node): { readonly author?: string; readonly date?: string } | undefined {
	if (node.type === nodes.table) {
		const own = tableOverrides(node).change

		return own === undefined && unresolvedChange(part, node, Revision.TableProperties)
			? sourceTableProps(part, store, ownItem(part, node, Item.Table), false).change
			: own
	}

	if (node.type === nodes.table_row) {
		const own = rowOverrides(node).change

		return own === undefined && unresolvedChange(part, node, Revision.RowProperties)
			? sourceRowProps(part, store, ownItem(part, node, Item.Row), false).change
			: own
	}

	const own = cellOverrides(node).change

	return own === undefined && unresolvedChange(part, node, Revision.CellProperties)
		? sourceCellProps(part, store, ownItem(part, node, Item.Cell), false).change
		: own
}

// The stamp a change of `row`'s properties or its cells' is recorded with. RTF gives the property changes of a row, its
// table's among them, one author and one date (\\trauthN, \\trdateN): there it is that of a change the row has, where the
// same author made it. `facing`: only a side is set that the row's cells share with those changed; whoever made it.
function rowStamp(
	context: DocxEditContext,
	part: StoryPart,
	table: Node,
	row: Node,
	stamp: TrackStamp | undefined,
	facing = false
): TrackStamp | undefined {
	if (stamp === undefined || context.format !== "rtf") return stamp

	let made = changeOf(part, context.store, table) ?? changeOf(part, context.store, row)

	for (let index = 0; index < row.childCount && made === undefined; index++) made = changeOf(part, context.store, row.child(index))

	return made?.author === undefined || made.date === undefined || (made.author !== stamp.author && !facing)
		? stamp
		: { ...stamp, author: made.author, date: made.date }
}

// The properties a row's, cell's or table's overrides hold (what a change record keeps as "before").
function ownOverrides<T extends object>(value: T): Partial<T> {
	return withoutKeys(value, RECORD_KEYS)
}

function inserted(node: Node): boolean {
	return ((node.attrs["revision"] as number) & RevisionFlag.Inserted) !== 0
}

// Whether a tracked edit of a row's or cell's properties records a change: not on one inserted as a tracked
// change, or in a row that is (its properties are part of the insertion), nor over the source's own change
// still unresolved (one change per property element: the first stays).
function recordsOn(part: StoryPart, node: Node, row?: Node): boolean {
	if (inserted(node) || (row !== undefined && inserted(row))) return false

	return node.type === nodes.table_row
		? !unresolvedChange(part, node, Revision.RowProperties)
		: !unresolvedChange(part, node, Revision.CellProperties) && !unresolvedChange(part, node, Revision.CellMerge)
}

// `next`, a row's new overrides, with what a tracked edit records: the change before it (the record the row
// has stays; one an edit undid goes).
function trackedRow(part: StoryPart, row: Node, next: RowOverrides, stamp: TrackStamp | undefined): RowOverrides {
	if (stamp === undefined) return next

	const current = rowOverrides(row)
	const change = current.change ?? (recordsOn(part, row) ? { ...stamp, props: ownOverrides(current) } : undefined)

	if (change === undefined || sameValue(ownOverrides(next), change.props)) return withoutKeys(next, ["change"])

	return { ...next, change }
}

// The same for a cell of `row`, `colwidth` its new width and `span` its new span.
function trackedCell(
	part: StoryPart,
	row: Node,
	cell: Node,
	next: CellOverrides,
	colwidth: number | null,
	stamp: TrackStamp | undefined,
	span = cell.attrs["colspan"] as number
): CellOverrides {
	if (stamp === undefined) return next

	const current = cellOverrides(cell)
	const before = cell.attrs["colspan"] as number
	const change: CellChange | undefined =
		current.change ??
		(recordsOn(part, cell, row)
			? { ...stamp, props: ownOverrides(current), colwidth: cell.attrs["colwidth"] as number | null }
			: undefined)

	if (change === undefined) return withoutKeys(next, ["change"])

	return withCellChange(
		next,
		span === before || change.colspan !== undefined || change.reshaped === true ? change : { ...change, colspan: before },
		colwidth,
		span
	)
}

// `next`, the overrides of a cell of width `colwidth` and span `span`, with its record `change`: a span the cell has
// again goes from it, and the record with it when nothing else differs.
function withCellChange(next: CellOverrides, change: CellChange, colwidth: number | null, span: number): CellOverrides {
	const { colspan, ...rest } = change

	if (colspan !== undefined && colspan !== span) return { ...next, change }

	return colwidth === change.colwidth && sameValue(ownOverrides(next), change.props)
		? withoutKeys(next, ["change"])
		: { ...next, change: rest }
}

// A table inserted as a tracked change (every row of it): its properties are part of the insertion.
function insertedTable(table: Node): boolean {
	for (let r = 0; r < table.childCount; r++) if (!inserted(table.child(r))) return false

	return table.childCount > 0
}

// A table's new props (`props`, as the edit leaves them, with style `styleId` and grid `grid`) with what a
// tracked edit records: w:tblPrChange for its properties and w:tblGridChange for its grid, each the first.
function trackedTable(
	part: StoryPart,
	table: Node,
	next: { readonly props?: TableOverrides; readonly styleId?: string | null; readonly grid?: readonly number[] },
	stamp: TrackStamp | undefined
): TableOverrides {
	const current = tableOverrides(table)
	let props: TableOverrides = next.props ?? current

	if (stamp === undefined || insertedTable(table)) return props

	const styleId = next.styleId === undefined ? (table.attrs["styleId"] as string | null) : next.styleId

	if (styleId !== table.attrs["styleId"] || !sameValue(ownOverrides(props), ownOverrides(current))) {
		const change =
			current.change ??
			(unresolvedChange(part, table, Revision.TableProperties)
				? undefined
				: { ...stamp, styleId: table.attrs["styleId"] as string | null, props: ownOverrides(current) })

		props =
			change === undefined || (change.styleId === styleId && sameValue(ownOverrides(props), change.props))
				? withoutKeys(props, ["change"])
				: { ...props, change }
	}

	const grid = table.attrs["grid"] as readonly number[]

	if (next.grid !== undefined && !sameNumbers(next.grid, grid)) {
		const change = current.gridChange ?? (unresolvedChange(part, table, Revision.TableGrid) ? undefined : { ...stamp, grid })

		props =
			change === undefined || sameNumbers(change.grid, next.grid)
				? withoutKeys(props, ["gridChange"])
				: { ...props, gridChange: change }
	}

	return props
}

function sameNumbers(a: readonly number[], b: readonly number[]): boolean {
	return a === b || (a.length === b.length && a.every((value, k) => value === b[k]))
}

// ---- building blocks ------------------------------------------------------------------------------------

function withoutKeys<T extends object>(value: T, drop: readonly string[]): Partial<T> {
	const out: Record<string, unknown> = {}

	for (const [key, entry] of Object.entries(value)) if (!drop.includes(key) && entry !== undefined) out[key] = entry

	return out as Partial<T>
}

function sameValue(a: object, b: object): boolean {
	return JSON.stringify(withoutKeys(a, [])) === JSON.stringify(withoutKeys(b, []))
}

// `marks` with the row_props / cell_props mark of `type` holding `value` (none when empty).
function withValue(type: Mark["type"], current: readonly Mark[], value: object): readonly Mark[] {
	const clean = withoutKeys(value, [])

	return Object.keys(clean).length === 0 ? type.removeFromSet(current) : type.create({ value: clean }).addToSet(current)
}

// Sets a row's or cell's overrides to `value` (none when empty), as a step.
function setOverrides(tr: Transaction, pos: number, node: Node, value: object): void {
	const type = node.type === nodes.table_row ? marks.row_props : marks.cell_props
	const clean = withoutKeys(value, [])

	if (Object.keys(clean).length === 0) {
		if (type.isInSet(node.marks) !== undefined) tr.removeNodeMark(pos, type)
	} else {
		tr.addNodeMark(pos, type.create({ value: clean }))
	}
}

// A row with other overrides (as a node).
function rowWith(row: Node, value: RowOverrides): Node {
	return sameValue(rowOverrides(row), value) ? row : row.mark(withValue(marks.row_props, row.marks, value))
}

// A cell's marks with its recorded property change (if any) marked as made before a merge or split.
function reshaped(cell: Node): readonly Mark[] {
	const overrides = cellOverrides(cell)

	if (overrides.change === undefined || overrides.change.reshaped === true) return cell.marks

	const { colspan: _colspan, ...change } = overrides.change

	return withValue(marks.cell_props, cell.marks, { ...overrides, change: { ...change, reshaped: true } })
}

// A cell with another span or width (as a node).
function cellWith(
	cell: Node,
	attrs: { readonly colspan?: number; readonly colwidth?: number | null; readonly vMerge?: string | null }
): Node {
	const next: Record<string, unknown> = { ...cell.attrs, ...attrs }

	return Object.keys(attrs).every(key => next[key] === cell.attrs[key]) ? cell : cell.type.create(next, cell.content, cell.marks)
}

// A new paragraph formatted as `model` (the first paragraph of the cell a new cell is modelled on).
function emptyParagraph(model: Node | null | undefined): Node {
	const attrs = model?.type === nodes.paragraph ? model.attrs : undefined

	return nodes.paragraph.create({
		styleId: attrs?.["styleId"] ?? null,
		align: attrs?.["align"] ?? null,
		indent: attrs?.["indent"] ?? null
	})
}

// The overrides of a new cell with `model`'s properties, no tracked change of its among them.
function lookOf(part: StoryPart, model: Node): Record<string, unknown> {
	const overrides: Record<string, unknown> = withoutKeys(cellOverrides(model), ["from", "ins", "del", "change"])
	const source = propertySource(part, model, Item.Cell)

	if (source !== NO_SOURCE) overrides["from"] = source

	return overrides
}

// A new cell modelled on `model` (its properties copied), `span` grid columns and `colwidth` twips wide.
function newCell(
	part: StoryPart,
	model: Node | undefined,
	span: number,
	vMerge: string | null,
	colwidth: number | null,
	stamp: TrackStamp | undefined
): Node {
	const overrides: Record<string, unknown> = model === undefined ? {} : lookOf(part, model)

	if (stamp !== undefined) overrides["ins"] = stamp

	return nodes.table_cell.create(
		{ colspan: span, vMerge, colwidth, revision: stamp === undefined ? 0 : RevisionFlag.Inserted },
		emptyParagraph(model?.firstChild),
		withValue(marks.cell_props, [], overrides)
	)
}

// A new row modelled on `model` (properties copied) holding `cells`, next to it: inside the content controls and
// custom XML elements around it too.
function newRow(part: StoryPart, model: Node | undefined, cells: readonly Node[], stamp: TrackStamp | undefined): Node {
	const overrides: Record<string, unknown> = model === undefined ? {} : withoutKeys(rowOverrides(model), ["from", "ins", "del", "change"])
	const source = model === undefined ? NO_SOURCE : propertySource(part, model, Item.Row)

	if (source !== NO_SOURCE) overrides["from"] = source
	if (stamp !== undefined) overrides["ins"] = stamp

	return nodes.table_row.create(
		{ revision: stamp === undefined ? 0 : RevisionFlag.Inserted, wrappers: model?.attrs["wrappers"] ?? NO_WRAPPERS },
		cells,
		withValue(marks.row_props, [], overrides)
	)
}

// A cell holding nothing but one empty paragraph: what a merge leaves out.
function emptyCell(cell: Node): boolean {
	const only = cell.childCount === 1 ? cell.firstChild : null

	return (
		only !== null &&
		only.type === nodes.paragraph &&
		only.content.size === 0 &&
		only.marks.length === 0 &&
		(only.attrs["before"] as MarkerList).length === 0 &&
		only.attrs["sectPr"] === NO_SOURCE
	)
}

function caretIn(tr: Transaction, pos: number): Transaction {
	const at = Math.max(0, Math.min(pos, tr.doc.content.size))

	return tr.setSelection(TextSelection.near(tr.doc.resolve(at)))
}

// The caret in the row at `pos`: in its first cell a vertical merge from above does not cover (those no page shows).
function caretInRow(tr: Transaction, pos: number): Transaction {
	const row = tr.doc.nodeAt(pos)
	let cellPos = pos + 1

	if (row?.type === nodes.table_row) {
		let shown = -1

		row.forEach((cell, offset) => {
			if (shown < 0 && cell.attrs["vMerge"] !== "continue") shown = offset
		})
		cellPos += Math.max(0, shown)
	}

	return caretIn(tr, cellPos + 2)
}

// The end of row `r` (the position after it).
function rowEnd(map: TableMap, pos: number, r: number): number {
	return map.rowPos(pos, r) + map.table.child(r).nodeSize
}

function cellEnd(map: TableMap, pos: number, r: number, index: number): number {
	return map.cellPos(pos, r, index) + map.cell(r, index).nodeSize
}

// A table's map and where it is.
export type PlacedTable = Pick<TableAt, "map" | "pos">

// Whether the grid gives no width for some of its columns.
export function hasOpenColumns(map: TableMap): boolean {
	return map.grid.length < map.width || map.grid.some(width => !(width > 0))
}

// The widths (twips) of a table's grid columns: its grid's; of a column it gives none, as laid out (`laid`), else the
// widest preferred width (w:tcW in twips) of a cell spanning it alone, else the average of the others, or where
// nothing gives a width, equal ones that fit the space the table is in.
export function columnWidths(doc: Node, context: DocxEditContext, part: StoryPart, table: PlacedTable, laid?: readonly number[]): number[] {
	const { map } = table
	const count = map.width
	const widths = Array.from({ length: count }, (_, c) => Math.max(0, map.grid[c] ?? 0))
	const open = widths.map(width => !(width > 0))

	if (!open.includes(true)) return widths
	if (laid !== undefined && laid.length >= count)
		return widths.map((width, c) => (open[c] === true ? Math.max(1, Math.round(laid[c] ?? 0)) : width))

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0

			if (row.spans[index] === 1 && open[start] === true)
				widths[start] = Math.max(widths[start] ?? 0, cellWidth(part, context.store, map.cell(r, index)))
		}
	}

	const known = widths.filter(width => width > 0)

	if (known.length === count) return widths

	const fill =
		known.length > 0
			? Math.round(known.reduce((sum, width) => sum + width, 0) / known.length)
			: Math.min(
					DEFAULT_COLUMN,
					Math.max(1, Math.floor(availableWidth(doc.resolve(table.pos + 1), context, part, context.store) / count))
				)

	return widths.map(width => (width > 0 ? width : fill))
}

// Whether nothing gives the table's columns a width, neither its grid nor a cell: its content does.
function sizedByContent(part: StoryPart, store: PropsStore, map: TableMap): boolean {
	if (map.grid.some(width => width > 0)) return false

	for (let r = 0; r < map.height; r++) {
		const row = map.table.child(r)

		for (let index = 0; index < row.childCount; index++) if (preferredWidth(part, store, row.child(index))) return false
	}

	return true
}

// Whether a cell has a preferred width (w:tcW): one an edit gave it, else its (or its model's, or a copy's) own.
export function preferredWidth(part: StoryPart, store: PropsStore, cell: Node): boolean {
	if (cell.attrs["colwidth"] !== null) return true

	const overrides = cellOverrides(cell)

	if (overrides.autoWidth === true) return false

	const props = baseCellProps(part, store, cell)

	if (props === undefined) {
		const copied = overrides.copy?.children.find(entry => entry.uri === MAIN && entry.name === "tcW")
		const type = copied === undefined ? undefined : dataAttr(copied, "type")

		return copied !== undefined && type !== "auto" && type !== "nil" && Number(dataAttr(copied, "w") ?? "0") > 0
	}

	const width = props.width

	return width !== undefined && width.type !== "auto" && width.type !== "nil" && width.value > 0
}

function widthOf(grid: readonly number[], start: number, span: number): number {
	let width = 0

	for (let c = start; c < start + span; c++) width += grid[c] ?? 0

	return width
}

// `widths` scaled to add up to `total`, as integers, none narrower than `min`.
function scaled(widths: readonly number[], total: number, min: number): number[] {
	const sum = widths.reduce((acc, value) => acc + value, 0)

	if (sum <= 0) return widths.map(() => Math.max(min, Math.floor(total / Math.max(1, widths.length))))

	const out = widths.map(value => Math.max(min, Math.round((value * total) / sum)))
	const drift = total - out.reduce((acc, value) => acc + value, 0)
	const last = out.length - 1

	if (last >= 0) out[last] = Math.max(min, (out[last] ?? 0) + drift)

	return out
}

// Replaces the table with one made of `rows` (the old nodes where nothing changed) and `attrs`; returns where
// cell `index` of row `r` of it starts.
function replaceTable(tr: Transaction, at: TableAt, rows: readonly Node[], attrs: object): (r: number, index: number) => number {
	const table = at.table.type.create({ ...at.table.attrs, ...attrs }, Fragment.fromArray([...rows]), at.table.marks)

	tr.replaceWith(at.pos, at.pos + at.table.nodeSize, table)

	return (r, index) => {
		let pos = at.pos + 1

		for (let k = 0; k < Math.min(r, table.childCount - 1); k++) pos += table.child(k).nodeSize

		const row = table.child(Math.min(r, table.childCount - 1))

		pos++

		for (let k = 0; k < Math.min(index, row.childCount - 1); k++) pos += row.child(k).nodeSize

		return pos
	}
}

// ---- insert and delete a table --------------------------------------------------------------------------

// Where the selection allows a new table: the paragraph at its start, in a container blocks go into.
export function canInsertTable(state: EditorState): boolean {
	const $from = state.selection.$from

	if ($from.parent.type !== nodes.paragraph || $from.depth < 1) return false

	const container = $from.node($from.depth - 1)

	if (tablesAnywhere(container.type)) return true

	const index = $from.index($from.depth - 1)

	return container.canReplaceWith(index, index, nodes.table)
}

const anywhere = new Map<NodeType, boolean>()

// Whether a container's content takes a table before any of its blocks (a repetition of blocks: matching its
// content from the start, linear in its children, is not needed on every snapshot).
function tablesAnywhere(type: NodeType): boolean {
	let known = anywhere.get(type)

	if (known === undefined) {
		const start = type.contentMatch
		const loop = start.matchType(nodes.table)

		// Every block leads from the start, and from after a block, to the same state, which takes a table.
		const same = (match: ContentMatch | null): boolean => match === null || match === loop

		known =
			loop !== null &&
			loop.matchType(nodes.table) === loop &&
			Object.values(nodes).every(other => same(start.matchType(other)) && same(loop.matchType(other)))
		anywhere.set(type, known)
	}

	return known
}

// The width a table at `$from` (in the paragraph it goes in at, or in the table) fills: the enclosing cell's less its
// table's cell margins, else the section's text width (twips).
function availableWidth($from: ResolvedPos, context: DocxEditContext, part: StoryPart, store: PropsStore): number {
	for (let d = $from.depth - 1; d >= 2; d--) {
		if ($from.node(d).type !== nodes.table_cell) continue

		const cell = $from.node(d)
		const map = tableMap($from.node(d - 2), part, store)
		const row = map.row($from.index(d - 2))
		const index = $from.index(d - 1)
		const start = row.starts[index] ?? 0
		const span = row.spans[index] ?? 1
		const width =
			(cell.attrs["colwidth"] as number | null) ??
			widthOf(columnWidths($from.doc, context, part, { map, pos: $from.before(d - 2) }), start, span)

		return Math.max(1, width - tableCellMargins(part, context, $from.node(d - 2)))
	}

	return Math.max(1, Math.round(textWidthAt(context, $from.doc, $from.pos)))
}

// What a new table of `cols` equal columns at the selection gets: Table Grid where the document defines it (else
// borders of its own), and the width each column takes of the space it fills (twips).
export function newTableLayout(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	cols: number
): { readonly styleId: string | null; readonly props: TableOverrides; readonly column: number } {
	const gridStyle = context.styles.byName("Table Grid", "table")
	const min = minColumn(tableCellMargins(part, context, null, gridStyle?.id ?? null))
	const column = Math.max(min, Math.floor(availableWidth(state.selection.$from, context, part, context.store) / Math.max(1, cols)))

	return { styleId: gridStyle?.id ?? null, props: gridStyle === undefined ? { borders: true, look: true } : { look: true }, column }
}

// `joined`: the transaction whose undo step it joins (the selection the table replaces, deleted just before).
export function insertTable(
	state: EditorState,
	session: DocxEditorSession,
	rows: number,
	cols: number,
	joined?: Transaction
): Transaction | null {
	const context = session.context

	if (!canInsertTable(state) || rows < 1 || cols < 1 || rows > MAX_TABLE_ROWS || cols > MAX_TABLE_COLUMNS) return null

	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { styleId, props, column } = newTableLayout(state, context, session.story.part, cols)
	const tableRows: Node[] = []

	for (let r = 0; r < rows; r++) {
		const cells = Array.from({ length: cols }, () =>
			nodes.table_cell.create({ colspan: 1, colwidth: column }, nodes.paragraph.create())
		)

		tableRows.push(
			nodes.table_row.create(
				{ revision: stamp === undefined ? 0 : RevisionFlag.Inserted },
				cells,
				stamp === undefined ? [] : [marks.row_props.create({ value: { ins: stamp } })]
			)
		)
	}

	const table = nodes.table.create({ styleId, grid: Array.from({ length: cols }, () => column), props }, tableRows)
	const tr = state.tr
	const $from = state.selection.$from
	const paragraph = $from.parent
	let at: number

	// Word and LibreOffice show tables with no paragraph between them as one table: right after a table (a locked
	// one, a control ending with one), the new one gets a paragraph of its own before it (the split below at offset 0).
	let depth = $from.depth - 1
	let before = $from.node(depth).maybeChild($from.index(depth) - 1)

	// The first block of a control: what comes before the control.
	while (before === null && depth > 0 && $from.node(depth).type === nodes.sdt) {
		depth--
		before = $from.node(depth).maybeChild($from.index(depth) - 1)
	}

	const afterTable = tableEdge(before, true)

	if (!afterTable && (paragraph.content.size === 0 || $from.parentOffset === 0)) {
		at = $from.before()
		tr.insert(at, table)
	} else {
		// Split at the caret in place, the table between the halves. The first half ends with a new paragraph mark
		// (inserted by the change while tracking; rejecting it joins the halves again once the table is gone); the
		// original mark, with its revision, its section and a section change, ends the second.
		const from = $from.before()
		const { first, later } = splitParagraphMark(paragraph, session, stamp)
		const second = paragraph.type.create(
			{ ...paragraph.attrs, before: NO_MARKERS, revision: later.revision },
			null,
			withParagraphChange(
				paragraph.marks.filter(mark => mark.type !== marks.para_id),
				later.change
			)
		)
		const change = marks.section_change.isInSet(paragraph.marks)

		splitInto(tr, $from.pos, [second])
		tr.setNodeAttribute(from, "sectPr", NO_SOURCE)
		tr.setNodeAttribute(from, "revision", first.revision)

		if (change !== undefined) tr.removeNodeMark(from, change)

		setParagraphChange(tr, from, paragraph, first.change)
		markSplit(tr)

		at = $from.pos + 1
		tr.insert(at, table)
	}

	caretIn(tr, at + 4)

	// One undo step with the deletion before it.
	return joined === undefined ? finish(tr) : markCommand(tr.setMeta("appendedTransaction", joined))
}

export function deleteTable(state: EditorState, context: DocxEditContext, at: TableAt): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	return finish(stamp === undefined ? removeTable(state.tr, at) : trackRowDeletion(state.tr, at, 0, at.map.height, stamp))
}

function removeTable(tr: Transaction, at: TableAt): Transaction {
	const end = at.pos + at.table.nodeSize

	if (tr.doc.resolve(at.pos).parent.childCount === 1) tr.replaceWith(at.pos, end, nodes.paragraph.create())
	else tr.delete(at.pos, end)

	return caretIn(tr, at.pos)
}

// Takes out the tables at `positions` (the editor's own, after a save refused them), as one step.
export function removeNewTables(state: EditorState, positions: readonly number[]): Transaction | null {
	const tr = state.tr

	for (const pos of [...positions].sort((a, b) => b - a)) {
		const table = tr.doc.nodeAt(pos)

		if (table === null || table.type !== nodes.table) continue

		if (tr.doc.resolve(pos).parent.childCount === 1) tr.replaceWith(pos, pos + table.nodeSize, nodes.paragraph.create())
		else tr.delete(pos, pos + table.nodeSize)
	}

	return tr.docChanged ? finish(tr) : null
}

// ---- rows -----------------------------------------------------------------------------------------------

export function insertRows(state: EditorState, context: DocxEditContext, part: StoryPart, at: TableAt, below: boolean): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos, cells: selected } = at
	const count = selected.bottom - selected.top

	if (map.height + count > MAX_TABLE_ROWS) return null

	const ref = below ? selected.bottom - 1 : selected.top
	const refRow = map.row(ref)
	const made: Node[] = []

	for (let k = 0; k < count; k++) {
		const cells: Node[] = []

		for (let index = 0; index < refRow.starts.length; index++) {
			const model = map.cell(ref, index)
			let vMerge: string | null = null

			// Inside a vertical merge, the new cell continues it.
			if (below) {
				const next = ref + 1 < map.height ? map.cellExactly(ref + 1, refRow.starts[index] ?? 0, refRow.spans[index] ?? 1) : -1

				if (next >= 0 && map.continues(ref + 1, next)) vMerge = "continue"
			} else if (map.continues(ref, index)) {
				vMerge = "continue"
			}

			cells.push(newCell(part, model, refRow.spans[index] ?? 1, vMerge, model.attrs["colwidth"] as number | null, stamp))
		}

		made.push(newRow(part, refRow.node, cells, stamp))
	}

	const tr = state.tr
	const insertAt = below ? rowEnd(map, pos, selected.bottom - 1) : map.rowPos(pos, selected.top)

	tr.insert(insertAt, made)

	return finish(caretInRow(tr, insertAt))
}

// A row the author inserted in this editor while changes were tracked: deleting it takes it out for good.
function ownInsertion(row: Node, author: string): boolean {
	return ((row.attrs["revision"] as number) & RevisionFlag.Inserted) !== 0 && rowOverrides(row).ins?.author === author
}

// Rows [top, bottom) deleted as a tracked change: each is marked deleted, except rows the author inserted while
// tracking, which go (the whole table when nothing else is left).
function trackRowDeletion(tr: Transaction, at: TableAt, top: number, bottom: number, stamp: TrackStamp): Transaction {
	const { map, pos } = at
	let left = map.height

	for (let r = top; r < bottom; r++) if (ownInsertion(map.table.child(r), stamp.author)) left--

	if (left === 0) return removeTable(tr, at)

	for (let r = bottom - 1; r >= top; r--) {
		const row = map.table.child(r)

		if (ownInsertion(row, stamp.author)) {
			// A run of them at once.
			let first = r

			while (first > top && ownInsertion(map.table.child(first - 1), stamp.author)) first--

			removeRows(tr, map, pos, first, r + 1)
			r = first

			continue
		}

		const rowPos = map.rowPos(pos, r)
		const revision = row.attrs["revision"] as number

		if ((revision & RevisionFlag.Deleted) === 0) {
			tr.setNodeAttribute(rowPos, "revision", revision | RevisionFlag.Deleted)
			setOverrides(tr, rowPos, row, { ...rowOverrides(row), del: stamp })
		}
	}

	return caretInRow(tr, tr.mapping.map(map.rowPos(pos, top)))
}

// Takes rows [top, bottom) out of the table (not all of them), as steps. A vertical merge starting in them
// that goes on below is held by the first row left, with its content.
export function removeRows(tr: Transaction, map: TableMap, pos: number, top: number, bottom: number): void {
	if (bottom < map.height) {
		const row = map.row(bottom)

		for (let index = row.starts.length - 1; index >= 0; index--) {
			if (!map.continues(bottom, index)) continue

			const chain = map.chain(bottom, index)

			if (chain.top < top) continue

			const restart = map.cellExactly(chain.top, row.starts[index] ?? 0, row.spans[index] ?? 1)
			const cellPos = map.cellPos(pos, bottom, index)
			const cell = map.cell(bottom, index)
			const content: Node[] = []

			if (restart >= 0) map.cell(chain.top, restart).forEach(block => content.push(block))
			if (restart < 0 || !emptyCell(cell)) cell.forEach(block => content.push(block))

			tr.replaceWith(
				cellPos,
				cellPos + cell.nodeSize,
				cell.type.create({ ...cell.attrs, vMerge: chain.bottom - bottom > 1 ? "restart" : null }, content, cell.marks)
			)
		}
	}

	tr.delete(map.rowPos(pos, top), rowEnd(map, pos, bottom - 1))
}

export function deleteRows(state: EditorState, context: DocxEditContext, at: TableAt): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos } = at
	const { top, bottom } = at.cells
	const tr = state.tr

	if (stamp !== undefined) return finish(trackRowDeletion(tr, at, top, bottom, stamp))
	if (top === 0 && bottom === map.height) return finish(removeTable(tr, at))

	removeRows(tr, map, pos, top, bottom)

	return finish(caretInRow(tr, bottom < map.height ? map.rowPos(pos, top) : map.rowPos(pos, top - 1)))
}

// ---- columns --------------------------------------------------------------------------------------------

// The widths of the columns an insertion adds: one per selected cell of the row with the most of them, as wide
// as that cell (Word inserts as many columns as are selected, each as wide as the one it copies; a cell
// spanning grid columns is one column).
function addedWidths(map: TableMap, rect: TableRect, grid: readonly number[]): number[] {
	let widest: number[] = []

	for (let r = rect.top; r < rect.bottom; r++) {
		const row = map.row(r)
		const widths: number[] = []

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0
			const span = row.spans[index] ?? 1

			if (start >= rect.left && start + span <= rect.right) widths.push(widthOf(grid, start, span))
		}

		if (widths.length > widest.length) widest = widths
	}

	return widest.length > 0 ? widest : [widthOf(grid, rect.left, rect.right - rect.left)]
}

export function insertColumns(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	right: boolean,
	laid?: readonly number[]
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, cells: selected } = at
	const width = map.width
	const old = columnWidths(state.doc, context, part, at, laid)
	const added = addedWidths(map, selected, old)
	const count = added.length

	if (width + count > MAX_TABLE_COLUMNS) return null

	const boundary = right ? selected.right : selected.left
	const refColumn = right ? selected.right - 1 : selected.left
	// Columns their content sizes stay so.
	const contents = sizedByContent(part, context.store, map)
	const total = old.reduce((sum, value) => sum + value, 0)
	const wider = total + added.reduce((sum, value) => sum + value, 0)
	// The table keeps its width; one whose grid gives none grows while there is room.
	const room = map.grid.some(value => value > 0)
		? total
		: Math.max(total, Math.min(wider, availableWidth(state.doc.resolve(at.pos + 1), context, part, context.store)))
	const grid = contents
		? Array.from({ length: width + count }, () => 0)
		: scaled([...old.slice(0, boundary), ...added, ...old.slice(boundary)], room, minColumn(tableCellMargins(part, context, at.table)))
	const widthAt = (start: number, span: number): number | null => (contents ? null : widthOf(grid, start, span))
	// Old grid column -> new.
	const moved = (column: number): number => (column < boundary ? column : column + count)
	const rows: Node[] = []
	let caret = -1

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const node = row.node
		const cells: Node[] = []
		let overrides: RowOverrides = rowOverrides(node)
		let insertAt = -1

		if (boundary < row.before) overrides = trackedRow(part, node, { ...overrides, gridBefore: row.before + count }, stamp)
		else if (boundary > row.end) {
			if (boundary <= row.end + row.after) overrides = trackedRow(part, node, { ...overrides, gridAfter: row.after + count }, stamp)
		} else {
			const covering = map.cellAt(r, boundary)

			insertAt = covering >= 0 && (row.starts[covering] ?? 0) < boundary ? -1 : covering >= 0 ? covering : row.starts.length
		}

		for (let index = 0; index <= row.starts.length; index++) {
			if (index === insertAt) {
				const modelIndex = map.cellAt(r, refColumn) >= 0 ? map.cellAt(r, refColumn) : Math.min(index, row.starts.length - 1)
				const model = modelIndex >= 0 ? map.cell(r, modelIndex) : undefined

				if (r === at.anchor.row) caret = cells.length

				for (let k = 0; k < count; k++) cells.push(newCell(part, model, 1, null, widthAt(boundary + k, 1), stamp))
			}

			if (index === row.starts.length) break

			const start = row.starts[index] ?? 0
			const span = row.spans[index] ?? 1
			const grows = start < boundary && boundary < start + span
			const newSpan = grows ? span + count : span

			if (grows && r === at.anchor.row) caret = cells.length

			cells.push(trackedWidth(part, node, map.cell(r, index), { colspan: newSpan, colwidth: widthAt(moved(start), newSpan) }, stamp))
		}

		rows.push(rowWith(node.copy(Fragment.fromArray(cells)), overrides))
	}

	const tr = state.tr
	const cellPos = replaceTable(tr, at, rows, { grid, props: propsAttr(at.table, trackedTable(part, at.table, { grid }, stamp)) })

	return finish(caretIn(tr, cellPos(at.anchor.row, Math.max(0, caret)) + 2))
}

export function deleteColumns(state: EditorState, context: DocxEditContext, at: TableAt): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map } = at
	const { left, right } = at.cells
	const tr = state.tr

	// Tracked: the cells inside the columns are marked deleted (w:cellDel, which Word reads as a cell deletion
	// to accept or reject, though its own column deletion asks and applies untracked). A cell holds one tracked
	// change at most (CT_TcPr), so columns of cells the author inserted while tracking go for good, and inserted
	// cells of another kind keep the columns from being deleted as a tracked change.
	const inside = (r: number, index: number): boolean => {
		const start = map.row(r).starts[index] ?? 0

		return start >= left && start + (map.row(r).spans[index] ?? 1) <= right
	}
	let cells = 0
	let own = 0
	let inserted = 0

	if (stamp !== undefined) {
		for (let r = 0; r < map.height; r++) {
			for (let index = 0; index < map.row(r).starts.length; index++) {
				if (!inside(r, index)) continue

				const cell = map.cell(r, index)

				cells++

				if (((cell.attrs["revision"] as number) & RevisionFlag.Inserted) === 0) continue

				inserted++

				if (cellOverrides(cell).ins?.author === stamp.author) own++
			}
		}

		if (inserted > 0 && own < cells) return null
	}

	if (stamp !== undefined && inserted === 0) {
		const rows: Node[] = []

		for (let r = 0; r < map.height; r++) {
			const row = map.row(r)
			const cells: Node[] = []

			for (let index = 0; index < row.starts.length; index++) {
				const cell = map.cell(r, index)
				const revision = cell.attrs["revision"] as number

				if (!inside(r, index) || (revision & RevisionFlag.Deleted) !== 0) {
					cells.push(cell)

					continue
				}

				cells.push(
					cell.type.create(
						{ ...cell.attrs, revision: revision | RevisionFlag.Deleted },
						cell.content,
						withValue(marks.cell_props, cell.marks, { ...cellOverrides(cell), del: stamp })
					)
				)
			}

			rows.push(cells.every((cell, index) => cell === row.node.child(index)) ? row.node : row.node.copy(Fragment.fromArray(cells)))
		}

		const cellPos = replaceTable(tr, at, rows, {})

		return finish(caretIn(tr, cellPos(at.anchor.row, at.anchor.index) + 2))
	}

	if (left === 0 && right >= map.width) return finish(removeTable(tr, at))

	const grid = [...map.grid]

	grid.splice(left, Math.max(0, Math.min(right, grid.length) - left))

	const columns = [{ left, right }]
	const rows: Node[] = []
	// Per row left, the cell where the columns were (the one after them, or one they were part of), else its last: its
	// row and index before.
	const places: { readonly row: number; readonly index: number }[] = []
	let anchor = 0

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const rest = withoutColumns(row, columns)
		const cells: Node[] = []
		let place = -1
		let last = 0

		// Where its row goes with its cells, the row below takes its place.
		if (r === at.anchor.row) anchor = rows.length

		for (let index = 0; index < row.starts.length; index++) {
			const span = rest.spans[index] ?? 0
			const start = rest.starts[index] ?? 0
			const cell = map.cell(r, index)

			if (span === 0) continue
			if (place < 0 && start + span > left) place = index

			last = index

			cells.push(span === row.spans[index] ? cell : narrowed(cell, span, widthOf(grid, start, span)))
		}

		// A row whose cells all go goes with them.
		if (cells.length === 0) continue

		let node =
			cells.length === row.starts.length && cells.every((cell, index) => cell === row.node.child(index))
				? row.node
				: row.node.copy(Fragment.fromArray(cells))

		if (rest.before !== row.before || rest.after !== row.after)
			node = rowWith(node, { ...rowOverrides(node), gridBefore: rest.before, gridAfter: rest.after })

		rows.push(node)
		places.push({ row: r, index: place < 0 ? last : place })
	}

	if (rows.length === 0) return finish(removeTable(tr, at))

	const caret = Math.min(anchor, rows.length - 1)
	const place = places[caret] ?? { row: 0, index: 0 }
	// A vertical merge's first cell stands for the whole of it: its rows all keep their cell, so stay next to each other.
	const top = map.chain(place.row, place.index).top
	const { starts, spans } = map.row(place.row)
	const covering = map.cellExactly(top, starts[place.index] ?? 0, spans[place.index] ?? 1)
	const kept = withoutColumns(map.row(top), columns).spans.slice(0, covering)
	const index = kept.filter(span => span > 0).length
	const cellPos = replaceTable(tr, at, rows, { grid })

	return finish(caretIn(tr, cellPos(caret - (place.row - top), index) + 2))
}

// Grid columns [left, right).
interface GridColumns {
	readonly left: number
	readonly right: number
}

// A row less grid columns `columns` (runs of them apart from each other): per cell the columns it still spans (0: it
// lay in them) and the one it then starts at, and the columns before and after the cells.
function withoutColumns(
	row: MapRow,
	columns: readonly GridColumns[]
): { readonly spans: readonly number[]; readonly starts: readonly number[]; readonly before: number; readonly after: number } {
	const taken = (from: number, to: number): number =>
		columns.reduce((sum, { left, right }) => sum + Math.max(0, Math.min(to, right) - Math.max(from, left)), 0)

	return {
		spans: row.starts.map((start, index) => {
			const span = row.spans[index] ?? 1

			return span - taken(start, start + span)
		}),
		starts: row.starts.map(start => start - taken(0, start)),
		before: row.before - taken(0, row.before),
		after: row.after - taken(row.end, row.end + row.after)
	}
}

// A cell left spanning `span` columns `width` twips wide (0: the grid gives them no width, nor then the cell).
function narrowed(cell: Node, span: number, width: number): Node {
	const colwidth = width > 0 ? width : null
	const next = cellWith(cell, { colspan: span, colwidth })
	const overrides = cellOverrides(cell)

	return overrides.change === undefined
		? next
		: next.mark(withValue(marks.cell_props, next.marks, withCellChange(overrides, overrides.change, colwidth, span)))
}

// ---- merge and split ------------------------------------------------------------------------------------

export function mergeCells(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	laid?: readonly number[]
): Transaction | null {
	if (!canMerge(at)) return null

	const { map, pos, rect } = at
	const span = rect.right - rect.left
	const width = widthOf(columnWidths(state.doc, context, part, at, laid), rect.left, span)
	const tall = rect.bottom - rect.top > 1
	const moved: Node[] = []
	// The markers between the cells that go and after their blocks, in their order: each run of them goes
	// into the `before` of the next block moved, the last into the merged cell's last paragraph.
	const pending: MarkerAttrs[] = []
	const markers = (list: MarkerList): void => {
		appendAll(pending, list)
	}
	const move = (block: Node): void => {
		if (pending.length === 0) {
			moved.push(block)

			return
		}

		moved.push(
			block.type.create(
				{ ...block.attrs, before: [...pending, ...(block.attrs["before"] as MarkerList)] },
				block.content,
				block.marks
			)
		)
		pending.length = 0
	}
	const groups: { row: number; first: number; last: number }[] = []

	for (let r = rect.top; r < rect.bottom; r++) {
		const row = map.row(r)
		let first = -1
		let last = -1

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0

			if (start < rect.left || start >= rect.right) continue
			if (first < 0) first = index

			last = index
		}

		groups.push({ row: r, first, last })

		for (let index = first; index <= last; index++) {
			const cell = map.cell(r, index)

			if (r === rect.top && index === first) {
				// The kept cell's own end markers come after its blocks, before those moved in.
				markers(cell.attrs["end"] as MarkerList)

				continue
			}

			// The first cell of a lower row stays (continuing the merge) with its markers.
			const own = r === rect.top || index > first

			if (own) markers(cell.attrs["before"] as MarkerList)
			if (!emptyCell(cell)) cell.forEach(move)
			if (own) markers(cell.attrs["end"] as MarkerList)
		}
	}

	const tr = state.tr
	// Translated from OpenDocument, a merge has one look, that of its first cell.
	const look = openDocumentTranslation(context.model.settings) ? lookOf(part, map.cell(rect.top, groups[0]?.first ?? 0)) : undefined

	for (let k = groups.length - 1; k >= 0; k--) {
		const { row: r, first, last } = groups[k] as { row: number; first: number; last: number }
		const keep = map.cell(r, first)
		let content: Node[]
		let end = keep.attrs["end"] as MarkerList

		if (r === rect.top) {
			content = []
			keep.forEach(block => content.push(block))
			appendAll(content, moved)

			if (content.at(-1)?.type === nodes.table) content.push(nodes.paragraph.create())

			// Word wants a cell to end with a paragraph: the markers after the last block go into it.
			const last = content.at(-1)

			if (pending.length > 0 && last?.type === nodes.paragraph) {
				content[content.length - 1] = last.copy(last.content.append(Fragment.from(pending.map(markerNode))))
				end = []
			} else {
				end = [...pending]
			}
		} else {
			content = [emptyParagraph(keep.firstChild)]
		}

		tr.replaceWith(
			map.cellPos(pos, r, first),
			cellEnd(map, pos, r, last),
			keep.type.create(
				{
					...keep.attrs,
					...(r === rect.top || look === undefined ? {} : { src: NO_SOURCE }),
					colspan: span,
					colwidth: width,
					vMerge: r === rect.top ? (tall ? "restart" : null) : "continue",
					end
				},
				content,
				r === rect.top || look === undefined ? reshaped(keep) : withValue(marks.cell_props, keep.marks, look)
			)
		)

		// The rows a merge spans repeat as header rows or not, as its first row does.
		const header = map.row(rect.top).header

		if (map.row(r).header !== header)
			setOverrides(tr, map.rowPos(pos, r), map.row(r).node, { ...rowOverrides(map.row(r).node), header })
	}

	return finish(caretIn(tr, map.cellPos(pos, rect.top, groups[0]?.first ?? 0) + 2))
}

// Splits the selected cell into `rows` x `cols` cells of equal width. A cell merged over several rows splits
// into a divisor of them; a cell of one row into as many rows as asked (new rows, the other cells of its row
// merged down into them), as Word does.
export function splitCell(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	rows: number,
	cols: number,
	laid?: readonly number[]
): Transaction | null {
	if (!canSplit(at)) return null

	const { map, rect } = at
	const height = rect.bottom - rect.top

	if (rows < 1 || cols < 1 || (rows === 1 && cols === 1) || (rows > height ? height !== 1 : height % rows !== 0)) return null

	const old = columnWidths(state.doc, context, part, at, laid)
	const total = widthOf(old, rect.left, rect.right - rect.left)
	const tolerance = Math.max(20, Math.round(total / 100))
	// The sub-cells' boundaries (offsets from the cell's left edge) and the grid lines the cell has.
	const wanted = Array.from({ length: cols - 1 }, (_, k) => Math.round(((k + 1) * total) / cols))
	const lines: number[] = []

	for (let c = rect.left, x = 0; c < rect.right - 1; c++) {
		x += old[c] ?? 0
		lines.push(x)
	}

	// Per old grid column, where new grid lines cut it (offsets from its left edge).
	const cuts = new Map<number, number[]>()

	for (const target of wanted) {
		if (lines.some(line => Math.abs(line - target) <= tolerance)) continue

		for (let c = rect.left, x = 0; c < rect.right; c++) {
			const end = x + (old[c] ?? 0)

			if (target > x && target < end) {
				cuts.set(c, [...(cuts.get(c) ?? []), target - x])

				break
			}

			x = end
		}
	}

	let added = 0

	for (const list of cuts.values()) added += list.length

	if (map.width + added > MAX_TABLE_COLUMNS) return null

	const grid: number[] = []
	// Old grid column -> its first new grid column (one past the last for old.length).
	const shift: number[] = []

	for (let c = 0; c < old.length; c++) {
		shift.push(grid.length)

		let used = 0

		for (const cut of (cuts.get(c) ?? []).sort((a, b) => a - b)) {
			grid.push(cut - used)
			used = cut
		}

		grid.push((old[c] ?? 0) - used)
	}

	shift.push(grid.length)

	// The sub-cells' first grid columns.
	const left = shift[rect.left] ?? 0
	const right = shift[rect.right] ?? grid.length
	const bounds = [left]

	for (let c = left, x = 0; c < right - 1; c++) {
		x += grid[c] ?? 0

		const k = bounds.length

		if (k < cols && Math.abs(x - (wanted[k - 1] ?? Number.NaN)) <= tolerance) bounds.push(c + 1)
	}

	bounds.push(right)

	if (bounds.length !== cols + 1) return null

	const respan = (start: number, span: number): number => (shift[start + span] ?? grid.length) - (shift[start] ?? 0)
	// The merge of the sub-cells in row k of the cell.
	const vMergeAt = (k: number): string | null => {
		if (rows >= height) return null

		const size = height / rows

		return size === 1 ? null : k % size === 0 ? "restart" : "continue"
	}
	const subCells = (cell: Node, k: number): Node[] => {
		const vMerge = vMergeAt(k)
		const first = cellWith(cell, { colspan: (bounds[1] ?? 0) - left, colwidth: widthOf(grid, left, (bounds[1] ?? 0) - left), vMerge })
		const out = [first === cell ? cell : first.mark(reshaped(first))]

		for (let c = 1; c < cols; c++) {
			const from = bounds[c] ?? 0
			const to = bounds[c + 1] ?? 0

			out.push(newCell(part, cell, to - from, vMerge, widthOf(grid, from, to - from), undefined))
		}

		return out
	}
	const out: Node[] = []

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const node = row.node
		const cells: Node[] = []

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0
			const span = row.spans[index] ?? 1
			const cell = map.cell(r, index)

			if (r >= rect.top && r < rect.bottom && start === rect.left) appendAll(cells, subCells(cell, r - rect.top))
			else cells.push(added === 0 ? cell : cellWith(cell, { colspan: respan(start, span) }))
		}

		let updated =
			cells.every((cell, index) => cell === node.child(index)) && cells.length === node.childCount
				? node
				: node.copy(Fragment.fromArray(cells))

		if (added > 0) {
			const before = shift[row.before] ?? row.before
			const after = respan(row.end, row.after)

			if (before !== row.before || after !== row.after)
				updated = rowWith(updated, { ...rowOverrides(updated), gridBefore: before, gridAfter: after })
		}

		out.push(updated)

		// One row into several: new rows below it, the other cells of the row merged down into them.
		if (height === 1 && rows > 1 && r === rect.top) {
			const merged = updated.copy(
				Fragment.fromArray(
					cells.map((cell, index) =>
						index >= row.starts.findIndex(start => start === rect.left) &&
						index < row.starts.findIndex(start => start === rect.left) + cols
							? cell
							: cellWith(cell, { vMerge: (cell.attrs["vMerge"] as string | null) ?? "restart" })
					)
				)
			)

			out[out.length - 1] = merged

			const first = row.starts.findIndex(start => start === rect.left)

			for (let k = 1; k < rows; k++) {
				out.push(
					newRow(
						part,
						merged,
						cells.map((cell, index) =>
							newCell(
								part,
								cell,
								cell.attrs["colspan"] as number,
								index >= first && index < first + cols ? null : "continue",
								cell.attrs["colwidth"] as number | null,
								undefined
							)
						),
						undefined
					)
				)
			}
		}
	}

	const tr = state.tr
	const cellPos = replaceTable(tr, at, out, added === 0 ? {} : { grid })

	return finish(caretIn(tr, cellPos(rect.top, map.cellAt(rect.top, rect.left)) + 2))
}

// ---- properties -----------------------------------------------------------------------------------------

// Repeats rows [0, bottom of the selection) at the top of each page, or stops the selected header rows and
// those below them from repeating. The header rows end where no vertical merge runs on.
export function toggleHeaderRows(state: EditorState, context: DocxEditContext, part: StoryPart, at: TableAt): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos } = at
	const on = !map.row(at.cells.top).header
	const whole = map.normalize({
		top: on ? at.cells.bottom - 1 : at.cells.top,
		bottom: on ? at.cells.bottom : at.cells.top + 1,
		left: 0,
		right: map.width
	})
	const from = on ? 0 : whole.top
	const to = on ? whole.bottom : map.height
	const tr = state.tr

	for (let r = to - 1; r >= from; r--) {
		const row = map.row(r)

		if (row.header === on) continue

		const next = { ...rowOverrides(row.node), header: on }

		setOverrides(tr, map.rowPos(pos, r), row.node, trackedRow(part, row.node, next, rowStamp(context, part, at.table, row.node, stamp)))
	}

	return tr.docChanged ? finish(tr) : null
}

export function setTableStyle(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	styleId: string
): Transaction | null {
	const style = context.styles.byId(styleId)
	const stamp = trackStamp(context)

	if (style === undefined || style.type !== "table" || style.id === at.table.attrs["styleId"] || stamp === null) return null

	return finish(
		setTableProps(state.tr, at, trackedTable(part, at.table, { styleId: style.id }, stamp)).setNodeAttribute(
			at.pos,
			"styleId",
			style.id
		)
	)
}

export function alignTable(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	align: DocxTableAlign
): Transaction | null {
	const current = tableOverrides(at.table)
	const stamp = trackStamp(context)

	if (current.align === align || stamp === null) return null

	return finish(setTableProps(state.tr, at, trackedTable(part, at.table, { props: { ...current, align } }, stamp)))
}

// The table's props set to `props`.
function setTableProps(tr: Transaction, at: TableAt, props: TableOverrides): Transaction {
	return sameValue(props, tableOverrides(at.table)) ? tr : tr.setNodeAttribute(at.pos, "props", propsAttr(at.table, props))
}

// The `props` attribute holding `props`: the table's own while they are its, null when they override nothing.
function propsAttr(table: Node, props: TableOverrides): TableOverrides | null {
	if (props === tableOverrides(table)) return table.attrs["props"] as TableOverrides | null

	return Object.keys(withoutKeys(props, [])).length === 0 ? null : props
}

// A cell with another span or width, its width change recorded while tracking (as a node).
function trackedWidth(
	part: StoryPart,
	row: Node,
	cell: Node,
	attrs: { readonly colspan?: number; readonly colwidth: number | null },
	stamp: TrackStamp | undefined
): Node {
	const next = cellWith(cell, attrs)

	if (stamp === undefined || (next.attrs["colwidth"] === cell.attrs["colwidth"] && next.attrs["colspan"] === cell.attrs["colspan"]))
		return next

	const current = cellOverrides(cell)
	const overrides = trackedCell(part, row, cell, current, attrs.colwidth, stamp, next.attrs["colspan"] as number)

	return sameValue(overrides, current) ? next : next.mark(withValue(marks.cell_props, next.marks, overrides))
}

// The table with grid `grid` (and table props `props`): the cells whose columns changed width take their new
// width, recorded while tracking.
function regrid(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	grid: readonly number[],
	stamp: TrackStamp | undefined,
	props?: TableOverrides
): Transaction | null {
	const { map } = at

	if (grid.length === map.grid.length && grid.every((value, k) => value === map.grid[k])) return null

	const rows: Node[] = []

	for (let r = 0; r < map.height; r++) {
		const row: MapRow = map.row(r)
		const recorded = rowStamp(context, part, at.table, row.node, stamp)
		const cells: Node[] = []

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0
			const span = row.spans[index] ?? 1
			const cell = map.cell(r, index)
			const width = widthOf(grid, start, span)

			cells.push(
				width === widthOf(map.grid, start, span) && cell.attrs["colwidth"] === null
					? cell
					: trackedWidth(part, row.node, cell, { colwidth: width }, recorded)
			)
		}

		rows.push(cells.every((cell, index) => cell === row.node.child(index)) ? row.node : row.node.copy(Fragment.fromArray(cells)))
	}

	const tr = state.tr
	const next = trackedTable(part, at.table, props === undefined ? { grid } : { grid, props }, stamp)
	const cellPos = replaceTable(tr, at, rows, { grid, props: propsAttr(at.table, next) })

	return finish(caretIn(tr, cellPos(at.anchor.row, at.anchor.index) + 2))
}

// The table's preferred width (w:tblW) as an edit left it or the source (or a copy) has it.
function tableWidth(part: StoryPart, store: PropsStore, table: Node): { readonly value: number; readonly type: string } | undefined {
	return tableOverrides(table).width ?? baseTableProps(part, store, table).width
}

// Grid column `index` to `twips`, the column right of it giving or taking the difference (a border drag);
// the last column changes the table's width, and with it a width in percent (laid out, the grid is scaled to
// it, which would move every border; Word sets the percentage the drag gives).
export function setColumnWidth(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	index: number,
	twips: number,
	laid?: readonly number[]
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const store = context.store
	const grid = columnWidths(state.doc, context, part, at, laid)
	const before = grid.reduce((sum, value) => sum + value, 0)

	if (index >= grid.length) return null

	const min = minColumn(tableCellMargins(part, context, at.table))
	let width = Math.max(min, twips)

	if (index + 1 < grid.length) {
		const pair = (grid[index] ?? 0) + (grid[index + 1] ?? 0)

		width = Math.min(width, pair - min)

		if (width < min) return null

		grid[index + 1] = pair - width
	}

	grid[index] = width

	const preferred = index + 1 < grid.length ? undefined : tableWidth(part, store, at.table)

	if (preferred?.type !== "pct" || !(preferred.value > 0) || before <= 0) return regrid(state, context, part, at, grid, stamp)

	const after = grid.reduce((sum, value) => sum + value, 0)
	const value = Math.max(1, Math.round((preferred.value * after) / before))

	return regrid(state, context, part, at, grid, stamp, { ...tableOverrides(at.table), width: { value, type: "pct" } })
}

// The selected grid columns (all of them when the selection is in one cell) made equally wide.
export function distributeColumns(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	laid?: readonly number[]
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const grid = columnWidths(state.doc, context, part, at, laid)
	const whole = at.map.areasIn(at.rect) <= 1
	const left = whole ? 0 : at.rect.left
	const right = whole ? grid.length : at.rect.right
	const count = right - left

	if (count < 2) return null

	const total = widthOf(grid, left, count)
	const each = Math.floor(total / count)

	for (let c = left; c < right; c++) grid[c] = c === right - 1 ? total - each * (count - 1) : each

	return regrid(state, context, part, at, grid, stamp)
}

type CellPatch = { readonly [K in keyof CellOverrides]?: CellOverrides[K] | undefined }

// Sets `patch` on every cell the selection touches. Translated from OpenDocument, a vertical merge has one look: its
// cells all take the patch of its first where the selection touches that, else none.
// `patch`: a key given as undefined goes.
function patchCells(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	patch: CellPatch | ((cell: Node) => CellPatch)
): Transaction | null {
	const { map, cells } = at
	const rowOf = standingRow(context, at)
	let bottom = cells.bottom

	if (openDocumentTranslation(context.model.settings))
		for (let index = 0; index < map.row(cells.bottom - 1).starts.length; index++)
			bottom = Math.max(bottom, map.chain(cells.bottom - 1, index).bottom)

	return patchEachCell(state, context, part, at, { ...cells, bottom }, (cell, r, start) => {
		const first = rowOf(r, start)

		if (first < cells.top || first >= cells.bottom) return undefined
		if (typeof patch !== "function") return patch

		return patch(first === r ? cell : map.cell(first, map.cellAt(first, start)))
	})
}

// Sets on every cell of `rect` the patch `patchOf` gives it (none: as it is), from its row and grid columns.
function patchEachCell(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	rect: TableRect,
	patchOf: (cell: Node, r: number, start: number, end: number) => CellPatch | undefined
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos } = at
	const { top, bottom, left, right } = rect
	const tr = state.tr

	for (let r = bottom - 1; r >= top; r--) {
		const row = map.row(r)
		const recorded = rowStamp(context, part, at.table, row.node, stamp)
		const facing = rowStamp(context, part, at.table, row.node, stamp, true)

		for (let index = row.starts.length - 1; index >= 0; index--) {
			const start = row.starts[index] ?? 0
			const end = start + (row.spans[index] ?? 1)

			if (start >= right || end <= left) continue

			const cell = map.cell(r, index)
			const patch = patchOf(cell, r, start, end)

			if (patch === undefined) continue

			const selected = r >= at.rect.top && r < at.rect.bottom && start >= at.rect.left && end <= at.rect.right
			const current = cellOverrides(cell)
			const patched = Object.fromEntries(Object.entries({ ...current, ...patch }).filter(([, value]) => value !== undefined))

			if (sameValue(patched, current)) continue

			setOverrides(
				tr,
				map.cellPos(pos, r, index),
				cell,
				trackedCell(part, row.node, cell, patched, cell.attrs["colwidth"] as number | null, selected ? recorded : facing)
			)
		}
	}

	return tr.docChanged ? finish(tr) : null
}

// The selected cells' fill: an RGB colour, a theme colour (written as Word writes one: its reference and the colour
// the document's theme gives, w:shd w:fill with w:themeFill and w:themeFillTint or w:themeFillShade, ECMA-376
// Part 1 §17.3.5), or none.
export function shadeCells(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	shading: DocxShadingFill
): Transaction | null {
	const theme: ShadingTheme | undefined =
		shading.fill === null || shading.theme === undefined
			? undefined
			: {
					theme: shading.theme,
					...(shading.tint === undefined ? {} : { tint: shading.tint }),
					...(shading.shade === undefined ? {} : { shade: shading.shade })
				}
	const fill = fillOf(context, shading)?.val ?? null

	return patchCells(state, context, part, at, { shading: fill, shadingTheme: theme })
}

export function alignCells(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	align: DocxCellVAlign
): Transaction | null {
	return patchCells(state, context, part, at, { vAlign: align })
}

// The cell edges a Borders preset sets on the selected cells (`rtl`: the table runs right to left, its left
// edge the cells' end). A preset whose edges all show `border` already takes them away (Word's Borders buttons
// toggle).
export function setCellBorders(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	preset: DocxTableBorderPreset,
	border: DocxCellBorder,
	rtl: boolean
): Transaction | null {
	const edges = presetEdges(preset, rtl)
	const shown = preset !== "none" && everyEdgeShows(part, context, at, edges, border)

	return setEdges(state, context, part, at, edges, preset === "none" || shown ? null : border)
}

// One edge of the selected cell (a merged one whole) drawn with `border` (Word's Border Painter).
export function paintCellEdge(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	edge: DocxCellEdge,
	border: DocxCellBorder,
	rtl: boolean
): Transaction | null {
	return setEdges(state, context, part, at, presetEdges(edge, rtl), border)
}

const SIDES: readonly CellBorderSide[] = ["top", "bottom", "start", "end"]
const OPPOSITE: Readonly<Record<CellBorderSide, CellBorderSide>> = { top: "bottom", bottom: "top", start: "end", end: "start" }

// The edges a Borders preset sets: sides of the selection, and sides its cells have inside it.
interface PresetEdges {
	readonly outer: readonly CellBorderSide[]
	readonly inner: readonly CellBorderSide[]
}

function presetEdges(preset: DocxTableBorderPreset, rtl: boolean): PresetEdges {
	switch (preset) {
		case "all":
		case "none":
			return { outer: SIDES, inner: SIDES }
		case "outside":
			return { outer: SIDES, inner: [] }
		case "inside":
			return { outer: [], inner: SIDES }
		case "insideH":
			return { outer: [], inner: ["top", "bottom"] }
		case "insideV":
			return { outer: [], inner: ["start", "end"] }
		case "left":
			return { outer: [rtl ? "end" : "start"], inner: [] }
		case "right":
			return { outer: [rtl ? "start" : "end"], inner: [] }
		default:
			return { outer: [preset], inner: [] }
	}
}

// The sides of the selected cell of row `r` over grid columns [start, end) that lie on `edges`.
function sidesOn(at: TableAt, edges: PresetEdges, r: number, start: number, end: number): CellBorderSide[] {
	const rect = at.rect
	const outer = {
		top: r === rect.top,
		// A vertical merge's first cell stands for the whole of it.
		bottom: r === rect.bottom - 1 || continuesTo(at, r, start) >= rect.bottom - 1,
		start: start === rect.left,
		end: end === rect.right
	}

	return SIDES.filter(side => (outer[side] ? edges.outer : edges.inner).includes(side))
}

// The cells across the selection's outer edges `outer`, each with its side facing it. One reaching beyond the
// selection there keeps its own border, which runs the whole of its side (beside the selection a merge has a cell per
// row, whose side is the row's), and so does one across an edge the pages do not draw as one line. Translated from
// OpenDocument, a merge has one line on each side: its first cell stands for it.
function facingCells(
	part: StoryPart,
	context: DocxEditContext,
	at: TableAt,
	outer: readonly CellBorderSide[]
): { row: number; index: number; side: CellBorderSide }[] {
	const { map, rect } = at
	const out: { row: number; index: number; side: CellBorderSide }[] = []

	if (outer.length === 0) return out

	const table = tableSpacing(part, context, at.table)
	// Translated from OpenDocument, cells with separate borders still share those beside each other.
	const openDocument = openDocumentTranslation(context.model.settings)
	const apart = (r: number): boolean => {
		const spacing = openDocument ? undefined : (baseRowProps(part, context.store, map.row(r).node).cellSpacing ?? table)

		return spacing !== undefined && spacing.value > 0 && (spacing.type === "dxa" || spacing.type === "pct")
	}

	for (const side of outer) {
		if (side === "top" || side === "bottom") {
			const r = side === "top" ? rect.top - 1 : rect.bottom

			if (r < 0 || r >= map.height) continue
			if ((openDocument && table !== undefined) || apart(r) || apart(side === "top" ? rect.top : rect.bottom - 1)) continue

			map.row(r).starts.forEach((start, index) => {
				const span = map.row(r).spans[index] ?? 1

				if (start < rect.left || start + span > rect.right) return

				const row = openDocument ? map.chain(r, index).top : r

				out.push({ row, index: row === r ? index : map.cellExactly(row, start, span), side: OPPOSITE[side] })
			})

			continue
		}

		for (let r = rect.top; r < rect.bottom; r++) {
			if (apart(r)) continue

			const index = map.cellAt(r, side === "start" ? rect.left - 1 : rect.right)

			if (index < 0 || map.cellAt(r, side === "start" ? rect.left : rect.right - 1) < 0) continue

			if (openDocument && map.vMerge(r, index) !== null) {
				const chain = map.chain(r, index)

				if (chain.top === r && chain.bottom <= rect.bottom) out.push({ row: r, index, side: OPPOSITE[side] })

				r = chain.bottom - 1

				continue
			}

			out.push({ row: r, index, side: OPPOSITE[side] })
		}
	}

	return out
}

// The row of the cell whose sides a cell of the selection has, by its row and first column: its own. Translated from
// OpenDocument, a vertical merge has one look, that of its first cell.
function standingRow(context: DocxEditContext, at: TableAt): (r: number, start: number) => number {
	if (!openDocumentTranslation(context.model.settings)) return r => r

	const { map } = at
	// By column, the merge asked for last.
	const chains = new Map<number, { readonly top: number; readonly bottom: number }>()

	return (r, start) => {
		const known = chains.get(start)

		if (known !== undefined && r >= known.top && r < known.bottom) return known.top

		const index = map.cellAt(r, start)

		if (index < 0 || map.vMerge(r, index) === null) return r

		const chain = map.chain(r, index)

		chains.set(start, chain)

		return chain.top
	}
}

// Sets `edges` of the selection to `border` (null: none) on the cells either side of them, so that neither one's own
// border wins over the other's, nor hides it.
function setEdges(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	edges: PresetEdges,
	border: DocxCellBorder | null
): Transaction | null {
	const { map, rect } = at
	const rowOf = standingRow(context, at)
	const facing = new Map<string, CellBorderSide[]>()
	let { top, bottom } = rect
	const face = (r: number, index: number, side: CellBorderSide): void => {
		const key = `${String(r)}:${String(map.row(r).starts[index] ?? 0)}`

		facing.set(key, [...(facing.get(key) ?? []), side])
		top = Math.min(top, r)
		bottom = Math.max(bottom, r + 1)
	}

	for (const { row, index, side } of facingCells(part, context, at, edges.outer)) {
		const start = map.row(row).starts[index] ?? 0
		const span = map.row(row).spans[index] ?? 1

		if (openDocumentTranslation(context.model.settings)) {
			// The merge's cells all look as its first does.
			for (let r = row, { bottom: end } = map.chain(row, index); r < end; r++) face(r, map.cellExactly(r, start, span), side)

			continue
		}

		face(row, index, side)

		// A vertical merge's first cell stands for the whole of it.
		const first = side === "bottom" ? map.chain(row, index).top : row

		if (first < row) face(first, map.cellExactly(first, start, span), side)
	}

	return patchEachCell(state, context, part, at, { top, bottom, left: 0, right: Infinity }, (cell, r, start, end) => {
		const selected = r >= rect.top && r < rect.bottom && start >= rect.left && end <= rect.right
		const sides = selected ? sidesOn(at, edges, rowOf(r, start), start, end) : (facing.get(`${String(r)}:${String(start)}`) ?? [])

		if (sides.length === 0) return undefined

		const borders: Record<string, DocxCellBorder | null> = { ...cellOverrides(cell).borders }

		for (const side of sides) borders[side] = border

		return { borders: borders as CellBorderOverrides }
	})
}

// Whether `edges` of the selection all show `border` now: the selected cells' own there (an edit's, else the source's
// or a copy's w:tcBorders), else the table's (its own w:tblBorders, else its style's) for where the edge lies, and
// the cells across the outer edges neither hide it nor win over it.
function everyEdgeShows(part: StoryPart, context: DocxEditContext, at: TableAt, edges: PresetEdges, border: DocxCellBorder): boolean {
	const { map, rect } = at
	const table = tableBorders(part, context, at.table)
	const line = resolvedBorder(border)
	const rowOf = standingRow(context, at)
	let any = false

	for (let r = rect.top; r < rect.bottom; r++) {
		const row = map.row(r)

		for (let index = 0; index < row.starts.length; index++) {
			const start = row.starts[index] ?? 0
			const end = start + (row.spans[index] ?? 1)

			if (start >= rect.right || end <= rect.left) continue

			if (rowOf(r, start) !== r) continue

			const cell = map.cell(r, index)

			for (const side of sidesOn(at, edges, r, start, end)) {
				let shown = cellBorder(part, context.store, cell, side)

				if (shown === undefined) {
					const outer =
						side === "top"
							? r === 0
							: side === "bottom"
								? continuesTo(at, r, start) === map.height - 1
								: side === "start"
									? start === 0
									: end >= map.width

					shown = table[outer ? side : insideOf(side)]
				}

				if (!shown || shown.style !== border.style || shown.size !== border.size || shown.color !== border.color) return false

				any = true
			}
		}
	}

	return (
		any &&
		facingCells(part, context, at, edges.outer).every(({ row, index, side }) => {
			const own = cellBorder(part, context.store, map.cell(row, index), side)
			// (Between two rows the pages draw the table's border from the upper one alone.)
			const other = own === undefined && side !== "top" ? (table[insideOf(side)] ?? undefined) : own

			// Two of one look: either.
			return other === undefined || (other !== null && heavier(line, resolvedBorder(other)) === line)
		})
	)
}

function insideOf(side: CellBorderSide): "insideH" | "insideV" {
	return side === "top" || side === "bottom" ? "insideH" : "insideV"
}

function resolvedBorder(border: DocxCellBorder): ResolvedBorder {
	return { ...border, color: border.color === "auto" ? undefined : border.color, space: 0, shadow: false, frame: false }
}

// Border `side` of a cell: an edit's, else its source's (or a copy's) w:tcBorders; undefined where it gives none.
function cellBorder(part: StoryPart, store: PropsStore, cell: Node, side: CellBorderSide): DocxCellBorder | null | undefined {
	const overrides = cellOverrides(cell)
	const set = overrides.borders?.[side]

	if (set !== undefined) return set

	const props = baseCellProps(part, store, cell)

	if (props !== undefined) return borderOf(props.borders?.[side])

	const names = side === "start" ? ["left", "start"] : side === "end" ? ["right", "end"] : [side]
	const data = overrides.copy?.children
		.find(child => child.uri === MAIN && child.name === "tcBorders")
		?.children.find(child => child.uri === MAIN && names.includes(child.name))

	return data === undefined
		? undefined
		: borderOf({
				style: dataAttr(data, "val") ?? "nil",
				size: Number(dataAttr(data, "sz") ?? "0"),
				val: dataAttr(data, "color") ?? "auto"
			})
}

type TableBorderSide = "top" | "bottom" | "start" | "end" | "insideH" | "insideV"

// A border element as a command's border (style, size, "auto" or "RRGGBB"), null for none, undefined for absent.
function borderOf(
	border: { readonly style: string; readonly size?: number; readonly val?: string } | undefined
): DocxCellBorder | null | undefined {
	if (border === undefined) return undefined
	if (border.style === "nil" || border.style === "none") return null

	return {
		style: border.style as DocxCellBorder["style"],
		size: border.size ?? 0,
		color: (border.val ?? "auto").toUpperCase() === "AUTO" ? "auto" : (border.val ?? "").toUpperCase()
	}
}

// The table's own borders by edge: an editor table's single lines, else its w:tblBorders, else its style
// hierarchy's (nearest first).
function tableBorders(part: StoryPart, context: DocxEditContext, table: Node): Partial<Record<TableBorderSide, DocxCellBorder | null>> {
	const out: Partial<Record<TableBorderSide, DocxCellBorder | null>> = {}
	const sides: readonly TableBorderSide[] = ["top", "bottom", "start", "end", "insideH", "insideV"]
	const overrides = tableOverrides(table)

	if (overrides.borders === true) for (const side of sides) out[side] = { style: "single", size: 4, color: "auto" }

	const layers = [baseTableProps(part, context.store, table).borders]

	for (
		let style = context.resolver.tableStyle((table.attrs["styleId"] as string | null) ?? undefined), depth = 0;
		style !== undefined && depth < 64;
		style = context.styles.parent(style), depth++
	)
		layers.push(style.table.borders)

	for (const layer of layers) {
		for (const side of sides) {
			const border = out[side] === undefined ? borderOf(layer?.[side]) : undefined

			if (border !== undefined) out[side] = border
		}
	}

	return out
}

// The cell spacing (w:tblCellSpacing) of the table's own properties, else of its style's.
function tableSpacing(part: StoryPart, context: DocxEditContext, table: Node): WidthProps | undefined {
	let spacing = baseTableProps(part, context.store, table).cellSpacing

	for (
		let style = context.resolver.tableStyle((table.attrs["styleId"] as string | null) ?? undefined), depth = 0;
		spacing === undefined && style !== undefined && depth < 64;
		style = context.styles.parent(style), depth++
	)
		spacing = style.table.cellSpacing

	return spacing
}

// The last row a cell starting vertical merge at row `r`, grid column `start` runs on to (itself when none).
function continuesTo(at: TableAt, r: number, start: number): number {
	let last = r

	for (let next = r + 1; next < at.map.height; next++) {
		const row = at.map.row(next)
		const index = row.starts.indexOf(start)

		if (index < 0 || at.map.cell(next, index).attrs["vMerge"] !== "continue") break

		last = next
	}

	return last
}

// Sets `patch` on the rows the selection touches.
function patchRows(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	patch: RowOverrides,
	top = at.rect.top,
	bottom = at.rect.bottom
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos } = at
	const tr = state.tr

	for (let r = bottom - 1; r >= top; r--) {
		const row = map.row(r).node
		const current = rowOverrides(row)
		const next = { ...current, ...patch }

		if (sameValue(next, current)) continue

		setOverrides(tr, map.rowPos(pos, r), row, trackedRow(part, row, next, rowStamp(context, part, at.table, row, stamp)))
	}

	return tr.docChanged ? finish(tr) : null
}

// The selected rows' height (w:trHeight): at least or exactly `twips`, or as tall as their content.
export function setRowHeight(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	twips: number,
	rule: DocxRowHeightRule
): Transaction | null {
	return patchRows(state, context, part, at, { height: rule === "auto" ? null : { value: twips, rule } })
}

// Whether the selected rows may break across pages (w:cantSplit).
export function allowRowBreak(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	allow: boolean
): Transaction | null {
	return patchRows(state, context, part, at, { cantSplit: !allow })
}

// The table's props with `patch`, recorded while tracking.
function patchTable(state: EditorState, context: DocxEditContext, part: StoryPart, at: TableAt, patch: TableOverrides): Transaction | null {
	const current = tableOverrides(at.table)
	const stamp = trackStamp(context)
	const next = { ...current, ...patch }

	if (stamp === null || sameValue(next, current)) return null

	return finish(setTableProps(state.tr, at, trackedTable(part, at.table, { props: next }, stamp)))
}

// The table's default cell margins (w:tblCellMar).
export function setCellMargins(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	margins: TableCellMargins
): Transaction | null {
	return patchTable(state, context, part, at, {
		cellMargins: { top: margins.top, bottom: margins.bottom, left: margins.left, right: margins.right }
	})
}

// The table style option `option` on or off (w:tblLook), the others as the table has them.
export function setStyleOption(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	option: DocxTableStyleOption,
	on: boolean
): Transaction | null {
	const look: Mutable<TableLook> = { ...tableLook(part, context.store, at.table) }

	switch (option) {
		case "headerRow":
			look.firstRow = on
			break
		case "totalRow":
			look.lastRow = on
			break
		case "firstColumn":
			look.firstColumn = on
			break
		case "lastColumn":
			look.lastColumn = on
			break
		case "bandedRows":
			look.noHBand = !on
			break
		case "bandedColumns":
			look.noVBand = !on
			break
	}

	return patchTable(state, context, part, at, { styleOptions: look })
}

// The table's style options: what a command set, the source's (or a copy's) w:tblLook, else Word's default
// (which a table the editor made is written with).
export function tableLook(part: StoryPart, store: PropsStore, table: Node): TableLook {
	const overrides = tableOverrides(table)

	if (overrides.styleOptions !== undefined) return overrides.styleOptions
	if (overrides.look === true) return DEFAULT_TABLE_LOOK

	const src = propertySource(part, table, Item.Table)

	if (src !== NO_SOURCE) return sourceTableProps(part, store, src, overrides.source === "rejected").look ?? DEFAULT_TABLE_LOOK

	const copied = overrides.copy?.children.find(child => child.uri === MAIN && child.name === "tblLook")

	return copied === undefined ? DEFAULT_TABLE_LOOK : lookOfData(copied)
}

const LOOK_BITS: readonly (readonly [keyof TableLook, number])[] = [
	["firstRow", 0x0020],
	["lastRow", 0x0040],
	["firstColumn", 0x0080],
	["lastColumn", 0x0100],
	["noHBand", 0x0200],
	["noVBand", 0x0400]
]

// A copied w:tblLook: its attributes, else its hex mask (§17.4.56).
function lookOfData(data: ElementData): TableLook {
	const out: Mutable<TableLook> = { ...DEFAULT_TABLE_LOOK }
	const explicit = LOOK_BITS.some(([key]) => dataAttr(data, key) !== undefined)
	const mask = Number.parseInt(dataAttr(data, "val") ?? "0", 16)

	for (const [key, bit] of LOOK_BITS) {
		const value = dataAttr(data, key)

		out[key] = explicit ? value !== undefined && !/^(?:0|false|off)$/i.test(value) : Number.isFinite(mask) && (mask & bit) !== 0
	}

	return out
}

// AutoFit: columns sized to their content (no preferred widths), the table as wide as the text area, or fixed
// column widths (w:tblLayout fixed). Fixed and window keep the widths the columns have, as Word does, writing them
// into the grid and the cells: `laid`, the grid's widths as laid out (twips), else as the table gives them.
export function autoFitTable(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	mode: DocxTableAutoFit,
	laid?: readonly number[]
): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const current = tableOverrides(at.table)
	const props: TableOverrides = {
		...current,
		layout: mode === "fixed" ? "fixed" : "autofit",
		width: mode === "window" ? { value: 5000, type: "pct" } : { value: 0, type: "auto" }
	}
	const contents = mode === "contents"
	const { map } = at
	// Sized by content: the grid gives no widths either (gridCol 0, as a table nothing has laid out yet has).
	const grid = contents
		? Array.from({ length: Math.max(map.grid.length, map.width) }, () => 0)
		: keptWidths(state, part, context, at, laid)
	const rows: Node[] = []
	let changed = !sameValue(props, current)

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const recorded = rowStamp(context, part, at.table, row.node, stamp)
		const cells: Node[] = []

		for (let index = 0; index < row.starts.length; index++) {
			const cell = map.cell(r, index)
			const overrides = cellOverrides(cell)
			const colwidth = contents ? null : widthOf(grid, row.starts[index] ?? 0, row.spans[index] ?? 1)
			const { autoWidth: _autoWidth, ...rest } = overrides
			const next: CellOverrides = contents ? { ...rest, autoWidth: true } : rest

			if (colwidth === cell.attrs["colwidth"] && sameValue(next, overrides)) {
				cells.push(cell)

				continue
			}

			const sized = cellWith(cell, { colwidth })
			const tracked = trackedCell(part, row.node, cell, next, colwidth, recorded)

			cells.push(sized.mark(withValue(marks.cell_props, sized.marks, tracked)))
			changed = true
		}

		rows.push(cells.every((cell, index) => cell === row.node.child(index)) ? row.node : row.node.copy(Fragment.fromArray(cells)))
	}

	if (!changed && sameNumbers(grid, at.table.attrs["grid"] as readonly number[])) return null

	const tr = state.tr
	const next = trackedTable(part, at.table, { props, grid }, stamp)
	const cellPos = replaceTable(tr, at, rows, { grid, props: propsAttr(at.table, next) })

	return finish(caretIn(tr, cellPos(at.anchor.row, at.anchor.index) + 2))
}

// The widths (twips) of the table's grid columns as they are: `laid` (as laid out) when it covers them, else as
// columnWidths gives them; none narrower than its cell margins leave room for.
function keptWidths(
	state: EditorState,
	part: StoryPart,
	context: DocxEditContext,
	at: TableAt,
	laid: readonly number[] | undefined
): number[] {
	const count = at.map.width
	const min = minColumn(tableCellMargins(part, context, at.table))
	const widths = laid !== undefined && laid.length >= count ? laid.slice(0, count) : columnWidths(state.doc, context, part, at)

	return widths.map(width => Math.max(min, Math.round(width)))
}

// A cell's preferred width in twips (an edit's, else its source's w:tcW of type dxa), 0 when it has none.
function cellWidth(part: StoryPart, store: PropsStore, cell: Node): number {
	const own = cell.attrs["colwidth"] as number | null

	if (own !== null) return own
	if (cellOverrides(cell).autoWidth === true) return 0

	const width = baseCellProps(part, store, cell)?.width

	return width?.type === "dxa" && width.value > 0 ? width.value : 0
}

export function setCellTextDirection(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	direction: DocxCellTextDirection
): Transaction | null {
	return patchCells(state, context, part, at, { textDirection: direction })
}

// The selected cells' own margins (w:tcMar), or none (null: the table's margins apply).
export function setOwnCellMargins(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	margins: DocxCellMargins | null
): Transaction | null {
	return patchCells(state, context, part, at, cell => {
		if (margins !== null) return { margins: { top: margins.top, bottom: margins.bottom, left: margins.left, right: margins.right } }

		// A source's w:tcMar is taken away; margins an edit gave the cell go.
		return { margins: ownMargins(part, context, cell) ? null : undefined }
	})
}

// Whether a cell's source (or the copy it is) has margins of its own (w:tcMar).
function ownMargins(part: StoryPart, context: DocxEditContext, cell: Node): boolean {
	const props = baseCellProps(part, context.store, cell)

	if (props === undefined) return cellOverrides(cell).copy?.children.some(child => child.uri === MAIN && child.name === "tcMar") === true

	return props.margins !== undefined
}

// The rows a row command spanning rows acts on: the selected ones, or every row when the selection is in one.
export function selectedRows(at: TableAt): { readonly top: number; readonly bottom: number } {
	return at.rect.bottom - at.rect.top > 1 ? { top: at.rect.top, bottom: at.rect.bottom } : { top: 0, bottom: at.map.height }
}

// The rows of selectedRows made equally tall (Word's Distribute Rows): what they take together shared out as each
// one's minimum height. `laid`: their heights as laid out (twips), else their own heights, which every row then needs.
export function distributeRows(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	at: TableAt,
	laid?: readonly number[]
): Transaction | null {
	const { top, bottom } = selectedRows(at)
	const count = bottom - top

	if (count < 2) return null

	let total = 0

	for (let r = top; r < bottom; r++) {
		const height = laid !== undefined && laid.length === count ? laid[r - top] : rowHeightOf(part, context.store, at.map.row(r).node)

		if (height === undefined || !(height > 0)) return null

		total += height
	}

	const each = Math.max(1, Math.min(MAX_TWIPS, Math.round(total / count)))

	return patchRows(state, context, part, at, { height: { value: each, rule: "atLeast" } }, top, bottom)
}

// A row's own height (twips): an edit's, else its source's (or a copy's); undefined when as tall as its content.
function rowHeightOf(part: StoryPart, store: PropsStore, row: Node): number | undefined {
	const overrides = rowOverrides(row)

	if (overrides.height !== undefined) return overrides.height?.value

	const height = baseRowProps(part, store, row).height

	return height === undefined || height.rule === "auto" || height.value <= 0 ? undefined : height.value
}

// ---- sort ----------------------------------------------------------------------------------------------

const collator = new Intl.Collator(undefined, { sensitivity: "accent", numeric: false })

// The first number in a text, digits grouped by threes: with "." as the decimal symbol "," groups them, with ","
// "." does; spaces group them in both.
const POINT_NUMBER = /[-+\u2212]?(?:(?:\d{1,3}(?:[,\u00a0\u202f ]\d{3})+(?!\d)|\d+)(?:\.\d+)?|\.\d+)/
const COMMA_NUMBER = /[-+\u2212]?(?:(?:\d{1,3}(?:[.\u00a0\u202f ]\d{3})+(?!\d)|\d+)(?:,\d+)?|,\d+)/

// How a sort reads numbers and dates: the document's decimal symbol (w:decimalSymbol, which Word writes from the
// regional settings) and the day, month and year order of its default language.
export interface SortLocale {
	readonly decimal: "." | ","
	readonly dateOrder: SheetLocale["dateOrder"]
}

const dateOrders = new Map<string, SheetLocale["dateOrder"]>()

// The order a language writes numeric dates in (en-US's when it is none Intl knows).
function dateOrderOf(language: string | undefined): SheetLocale["dateOrder"] {
	const tag = language ?? ""
	let order = dateOrders.get(tag)

	if (order !== undefined) return order

	order = "mdy"

	try {
		const parts = new Intl.DateTimeFormat(tag === "" ? "en-US" : tag, { year: "numeric", month: "numeric", day: "numeric" })
			.formatToParts(0)
			.map(part => part.type)
			.filter(type => type === "year" || type === "month" || type === "day")

		order = parts[0] === "year" ? "ymd" : parts[0] === "day" ? "dmy" : "mdy"
	} catch {
		// Not a language tag Intl takes.
	}

	dateOrders.set(tag, order)

	return order
}

export function sortLocale(context: DocxEditContext): SortLocale {
	return {
		decimal: context.model.settings.decimalSymbol === "," ? "," : ".",
		dateOrder: dateOrderOf(context.styles.defaultRun.lang?.latin ?? undefined)
	}
}

// A year-less date ("5 Jan") reads in the clock's year.
function clockYear(): number {
	return new Date().getUTCFullYear()
}

// A cell's text as a sort key of `kind`: numbers and dates as their value (NaN for none, sorted first, as Word
// sorts what holds none), text as it is. Dates are the locale's numeric order, ISO dates and English month-name
// dates (d mmm yyyy, mmmm d, yyyy), each at UTC midnight so the same day written two ways keys equal.
function sortKey(text: string, kind: DocxTableSortKind, locale: SortLocale): number | string {
	const trimmed = text.trim()

	if (kind === "text") return trimmed

	if (kind === "date") {
		if (trimmed === "") return Number.NaN

		const date = formulaTextDate(
			trimmed,
			{ decimal: locale.decimal, group: "", argument: "", dateOrder: locale.dateOrder },
			clockYear,
			false
		)

		return date === null ? Number.NaN : Date.UTC(date.year, date.month - 1, date.day)
	}

	const comma = locale.decimal === ","
	const match = (comma ? COMMA_NUMBER : POINT_NUMBER).exec(trimmed)

	if (match === null) return Number.NaN

	const digits = match[0].replace(comma ? /[.\u00a0\u202f ]/g : /[,\u00a0\u202f ]/g, "").replace("\u2212", "-")

	return Number(comma ? digits.replace(",", ".") : digits)
}

function compareKeys(a: number | string, b: number | string): number {
	if (typeof a === "string" && typeof b === "string")
		return a === "" || b === "" ? (a === "" ? 0 : 1) - (b === "" ? 0 : 1) : collator.compare(a, b)

	const x = typeof a === "number" ? a : Number.NaN
	const y = typeof b === "number" ? b : Number.NaN

	if (Number.isNaN(x) || Number.isNaN(y)) return (Number.isNaN(x) ? 0 : 1) - (Number.isNaN(y) ? 0 : 1)

	return x - y
}

// The rows a sort reorders: selectedRows less the header row (`header`) and the table's repeated header rows at
// its top; null when a vertical merge crosses them (cells merged over rows cannot change places).
function sortRange(at: TableAt, header: boolean): { readonly top: number; readonly bottom: number } | null {
	const { map } = at
	const rows = selectedRows(at)
	let top = rows.top

	if (top === 0) while (top < rows.bottom && map.row(top).header) top++
	if (header && top === rows.top) top++

	if (rows.bottom - top < 2) return null

	// (Asked of every row on every snapshot: the nodes, not the map, tell.)
	for (let r = top; r < rows.bottom; r++) {
		const row = map.table.child(r)

		for (let index = 0; index < row.childCount; index++) if (row.child(index).attrs["vMerge"] !== null) return null
	}

	return { top, bottom: rows.bottom }
}

export function canSort(at: TableAt): boolean {
	return sortRange(at, false) !== null
}

// Sorts rows by the text of their cells in grid column `column` (Word's Sort, by one column): stable, rows moving
// whole with their formatting and tracked changes. A sort is not recorded as a tracked change.
export function sortRows(
	state: EditorState,
	locale: SortLocale,
	at: TableAt,
	column: number,
	kind: DocxTableSortKind,
	descending: boolean,
	header: boolean
): Transaction | null {
	const range = sortRange(at, header)
	const { map } = at

	if (range === null) return null

	const keyed: { readonly row: Node; readonly key: number | string; readonly index: number }[] = []

	for (let r = range.top; r < range.bottom; r++) {
		const index = map.cellAt(r, column)

		keyed.push({ row: map.table.child(r), key: index < 0 ? "" : sortKey(map.cell(r, index).textContent, kind, locale), index: r })
	}

	keyed.sort((a, b) => {
		const order = compareKeys(a.key, b.key)

		return order === 0 ? a.index - b.index : descending ? -order : order
	})

	if (keyed.every((entry, k) => entry.index === range.top + k)) return null

	const rows: Node[] = []

	for (let r = 0; r < map.height; r++)
		rows.push(r >= range.top && r < range.bottom ? (keyed[r - range.top]?.row ?? map.table.child(r)) : map.table.child(r))

	const tr = state.tr
	const cellPos = replaceTable(tr, at, rows, {})

	return finish(caretIn(tr, cellPos(range.top, 0) + 2))
}

// ---- split, and conversions to and from text ----------------------------------------------------------

// A new empty paragraph, inserted as a tracked change while tracking.
function newParagraph(stamp: TrackStamp | undefined): Node {
	return nodes.paragraph.create(
		{ revision: stamp === undefined ? 0 : RevisionFlag.Inserted },
		null,
		stamp === undefined ? [] : withParagraphChange([], { inserted: stamp })
	)
}

// Splits the table above the selection's first row (Word's Split Table): the rows from there on are a table of
// their own after a new paragraph, modelled on this one; above the first row, the paragraph goes before the table.
// Vertical merges crossing the split end there and start again below it.
export function splitTable(state: EditorState, context: DocxEditContext, part: StoryPart, at: TableAt): Transaction | null {
	const stamp = trackStamp(context)

	if (stamp === null) return null

	const { map, pos } = at
	const split = at.cells.top
	const tr = state.tr
	const paragraph = newParagraph(stamp)

	if (split === 0) {
		tr.insert(pos, paragraph)

		return finish(caretIn(tr, pos + 1))
	}

	const fix = (r: number, ends: boolean): Node => {
		const row = map.row(r)
		const cells: Node[] = []

		for (let index = 0; index < row.starts.length; index++) {
			const cell = map.cell(r, index)
			const vMerge = cell.attrs["vMerge"] as string | null
			const start = row.starts[index] ?? 0
			const span = row.spans[index] ?? 1
			const below = r + 1 < map.height ? map.cellExactly(r + 1, start, span) : -1
			const goesOn = below >= 0 && map.continues(r + 1, below)
			let next = vMerge

			// The last row above: a merge it starts ends with it. The first row below: a merge it continues starts
			// again, or ends when it goes no further.
			if (ends) next = vMerge === "restart" ? null : vMerge
			else if (vMerge === "continue") next = goesOn ? "restart" : null

			cells.push(next === vMerge ? cell : cellWith(cell, { vMerge: next }))
		}

		return cells.every((cell, index) => cell === row.node.child(index)) ? row.node : row.node.copy(Fragment.fromArray(cells))
	}
	const above: Node[] = []
	const below: Node[] = []

	for (let r = 0; r < map.height; r++) {
		const node = r === split - 1 ? fix(r, true) : r === split ? fix(r, false) : map.table.child(r)

		if (r < split) above.push(node)
		else below.push(node)
	}

	const table = at.table
	const overrides = tableOverrides(table)
	const src = propertySource(part, table, Item.Table)
	const own = withoutKeys(overrides, ["change", "gridChange", "source", "from"])
	const props = src === NO_SOURCE ? own : { ...own, from: src, ...(overrides.source === undefined ? {} : { source: overrides.source }) }
	const first = table.type.create({ ...table.attrs, end: NO_MARKERS }, Fragment.fromArray(above), table.marks)
	const second = table.type.create(
		{ ...table.attrs, src: NO_SOURCE, before: NO_MARKERS, props: Object.keys(props).length === 0 ? null : props },
		Fragment.fromArray(below),
		table.marks
	)

	tr.replaceWith(pos, pos + table.nodeSize, [first, paragraph, second])

	return finish(caretIn(tr, pos + first.nodeSize + 1))
}

// The character a separator stands for ("paragraph": none).
function separatorChar(separator: DocxTableSeparator): string | undefined {
	if (typeof separator === "object") return separator.char

	switch (separator) {
		case "tab":
			return "\t"
		case "comma":
			return ","
		case "semicolon":
			return ";"
		default:
			return undefined
	}
}

// The content of a paragraph cut at each `char` of its text (the character left out).
function splitContent(paragraph: Node, char: string): Fragment[] {
	const out: Fragment[] = []
	let from = 0

	paragraph.forEach((child, offset) => {
		if (!child.isText) return

		const text = child.text ?? ""

		for (let k = text.indexOf(char); k >= 0; k = text.indexOf(char, k + char.length)) {
			out.push(paragraph.content.cut(from, offset + k))
			from = offset + k + char.length
		}
	})

	out.push(paragraph.content.cut(from))

	return out
}

// The paragraphs a conversion to a table takes: the sibling blocks the selection touches, all paragraphs holding
// no section break (Word converts no break or table with them), with where they lie.
function selectedParagraphs(state: EditorState): { readonly from: number; readonly to: number; readonly blocks: readonly Node[] } | null {
	const { $from, $to } = state.selection
	const depth = Math.min($from.sharedDepth($to.pos), $from.depth - 1, $to.depth - 1)

	if (depth < 0 || $from.depth !== depth + 1 || $to.depth !== depth + 1) return null

	const container = $from.node(depth)
	const first = $from.index(depth)
	const last = $to.index(depth)
	const blocks: Node[] = []

	for (let index = first; index <= last; index++) {
		const block = container.child(index)

		if (block.type !== nodes.paragraph || block.attrs["sectPr"] !== NO_SOURCE) return null

		blocks.push(block)
	}

	return { from: $from.before(depth + 1), to: $to.after(depth + 1), blocks }
}

export function canConvertText(state: EditorState): boolean {
	return selectedParagraphs(state) !== null
}

// The selected paragraphs as a table (Word's Convert Text to Table): a paragraph a row, cut into cells at
// `separator`, or with "paragraph" `columns` paragraphs a row. Each cell holds its part of the text with the
// paragraph's formatting; the table is as table.insert makes one, as wide as the space it fills. While tracking, the
// text is recorded as deleted and the table as inserted (the transaction is the user's edit).
export function tableFromText(
	state: EditorState,
	context: DocxEditContext,
	part: StoryPart,
	separator: DocxTableSeparator,
	columns: number | undefined
): Transaction | null {
	const selected = selectedParagraphs(state)

	if (selected === null) return null

	const char = separatorChar(separator)
	const cellRows: Node[][] = []

	const piece = (paragraph: Node, content: Fragment, first: boolean): Node =>
		paragraph.type.create(
			first ? { ...paragraph.attrs, sectPr: NO_SOURCE } : { ...paragraph.attrs, sectPr: NO_SOURCE, before: NO_MARKERS },
			content,
			first
				? paragraph.marks
				: paragraph.marks.filter(mark => mark.type !== marks.paragraph_change && mark.type !== marks.section_change)
		)

	if (char === undefined) {
		const per = Math.max(1, columns ?? 1)

		for (let k = 0; k < selected.blocks.length; k += per)
			cellRows.push(selected.blocks.slice(k, k + per).map(block => piece(block, block.content, true)))
	} else {
		for (const block of selected.blocks) cellRows.push(splitContent(block, char).map((content, k) => piece(block, content, k === 0)))
	}

	const cols = Math.max(columns ?? 1, ...cellRows.map(row => row.length))

	if (cols > MAX_TABLE_COLUMNS || cellRows.length > MAX_TABLE_ROWS) return null

	const { styleId, props, column } = newTableLayout(state, context, part, cols)
	const rows = cellRows.map(cells =>
		nodes.table_row.create(
			null,
			Array.from({ length: cols }, (_, k) => {
				const content = cells[k]

				return nodes.table_cell.create({ colspan: 1, colwidth: column }, content ?? emptyParagraph(cells[0]))
			})
		)
	)
	const table = nodes.table.create({ styleId, grid: Array.from({ length: cols }, () => column), props }, rows)
	const $from = state.doc.resolve(selected.from)
	const container = $from.parent
	const index = $from.index()
	const after = state.doc.resolve(selected.to).index()
	const out: Node[] = []

	// Word wants no table right after another (they would show as one) and a paragraph after a table that ends a cell.
	if (tableEdge(container.maybeChild(index - 1), true)) out.push(nodes.paragraph.create())

	out.push(table)

	if (after >= container.childCount || tableEdge(container.maybeChild(after), false)) out.push(nodes.paragraph.create())

	const tr = state.tr.replaceWith(selected.from, selected.to, out)

	return closeHistory(caretIn(tr, selected.from + (out[0] === table ? 0 : (out[0]?.nodeSize ?? 0)) + 4))
}

// The table as text (Word's Convert Table to Text): a paragraph per row, its cells' first paragraphs joined by
// `separator` (with "paragraph" every paragraph of every cell one of its own); a cell's further blocks follow its
// row's paragraph. While tracking, the table is recorded as deleted and the text as inserted (the user's edit).
export function tableToText(state: EditorState, at: TableAt, separator: DocxTableSeparator): Transaction | null {
	const { map } = at
	const char = separatorChar(separator)
	const out: Node[] = []

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const rest: Node[] = []
		let line: Node | null = null

		for (let index = 0; index < row.starts.length; index++) {
			const cell = map.cell(r, index)
			const merged = cell.attrs["vMerge"] === "continue"

			if (char === undefined) {
				if (!merged) cell.forEach(block => out.push(block))

				continue
			}

			const first = merged ? null : cell.firstChild
			const text = first?.type === nodes.paragraph ? first : null

			if (line === null) line = text ?? emptyParagraph(first)
			else line = line.copy(line.content.append(Fragment.from(docxSchema.text(char))).append(text?.content ?? Fragment.empty))

			if (!merged)
				cell.forEach((block, _offset, k) => {
					if (k > 0 || text === null) rest.push(block)
				})
		}

		if (line !== null) out.push(line.type.create({ ...line.attrs, sectPr: NO_SOURCE }, line.content, line.marks))

		appendAll(out, rest)
	}

	if (out.length === 0) out.push(nodes.paragraph.create())

	const tr = state.tr.replaceWith(at.pos, at.pos + at.table.nodeSize, out)

	return closeHistory(caretIn(tr, at.pos + 1))
}

// ---- for accepting and rejecting tracked changes --------------------------------------------------------

// Takes back the tracked insertion or deletion (`flag`) of cell `index` of row `r` of the table at `pos`: the
// bit and its stamp go, the cell stays (accept a cell insertion, reject a cell deletion).
export function clearCellRevision(tr: Transaction, pos: number, r: number, index: number, flag: number): void {
	const table = tr.doc.nodeAt(pos)

	if (table === null || table.type !== nodes.table || r >= table.childCount || index >= table.child(r).childCount) return

	let cellPos = pos + 1

	for (let k = 0; k < r; k++) cellPos += table.child(k).nodeSize

	const row = table.child(r)

	cellPos++

	for (let k = 0; k < index; k++) cellPos += row.child(k).nodeSize

	const cell = row.child(index)

	tr.setNodeAttribute(cellPos, "revision", (cell.attrs["revision"] as number) & ~flag)
	setOverrides(tr, cellPos, cell, withoutKeys(cellOverrides(cell), [flag === RevisionFlag.Inserted ? "ins" : "del"]))
}

type CellRef = { readonly row: number; readonly index: number }

// `cells` by row, indices ascending; null when one is no cell of `map`.
function cellsByRow(map: TableMap, cells: readonly CellRef[]): Map<number, number[]> | null {
	const byRow = new Map<number, number[]>()

	for (const { row, index } of cells) {
		if (row < 0 || row >= map.height || index < 0 || index >= map.row(row).starts.length) return null

		byRow.set(
			row,
			[...new Set([...(byRow.get(row) ?? []), index])].sort((a, b) => a - b)
		)
	}

	return byRow
}

// The runs of grid columns that go when every row loses them: per run the cells taken out of some row cover it whole,
// no row keeps a cell lying in it, and those reaching into it only get narrower. The cells after them move left alike,
// so a vertical merge keeps its column. Null otherwise.
function uniformColumns(map: TableMap, byRow: ReadonlyMap<number, readonly number[]>): readonly GridColumns[] | null {
	// Per first column of the cells taken out, the end of the widest.
	const ends = new Map<number, number>()

	for (const [r, indices] of byRow) {
		const row = map.row(r)

		for (const index of indices) {
			const start = row.starts[index] ?? 0

			ends.set(start, Math.max(ends.get(start) ?? 0, start + (row.spans[index] ?? 1)))
		}
	}

	const runs: { left: number; right: number; whole: boolean }[] = []

	for (const [left, right] of [...ends].sort((a, b) => a[0] - b[0])) {
		const last = runs[runs.length - 1]

		if (last !== undefined && left <= last.right) last.right = Math.max(last.right, right)
		else runs.push({ left, right, whole: false })
	}

	let rows = 0

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const gone = new Set(byRow.get(r))
		const { spans } = withoutColumns(row, runs)

		if (spans.some((span, index) => span === 0 && !gone.has(index))) return null
		if (gone.size < row.starts.length) rows++

		for (const run of runs) {
			let covered = 0

			for (const index of gone) {
				const start = row.starts[index] ?? 0

				if (start >= run.left && start < run.right) covered += row.spans[index] ?? 1
			}

			if (covered === run.right - run.left) run.whole = true
		}
	}

	return rows > 0 && runs.every(run => run.whole) ? runs : null
}

// Whether the table of `map` has the grid of one without the cells `byRow` (rejecting an insertion put it back, and the
// spans): rows wider than it with them, all within it and every vertical merge as it is without them.
function fitsWithout(map: TableMap, byRow: ReadonlyMap<number, readonly number[]>): boolean {
	const width = map.grid.length
	let wider = false
	let above = new Map<number, number>()

	for (let r = 0; r < map.height; r++) {
		const row = map.row(r)
		const gone = new Set(byRow.get(r))
		const here = new Map<number, number>()
		let column = row.before

		if (row.end + row.after > width) wider = true
		if (gone.size === row.starts.length) continue

		for (let index = 0; index < row.starts.length; index++) {
			const span = row.spans[index] ?? 1

			if (gone.has(index)) continue
			if (map.continues(r, index) && above.get(column) !== span) return false

			here.set(column, span)
			column += span
		}

		if (column + row.after > width) return false

		above = here
	}

	return wider && above.size > 0
}

// Whether removeCells can take `cells` out of the table of `map` (a dry run).
export function canRemoveCells(map: TableMap, cells: readonly CellRef[]): boolean {
	const byRow = cellsByRow(map, cells)

	if (byRow === null) return false
	if (uniformColumns(map, byRow) !== null || fitsWithout(map, byRow)) return true

	let emptied = 0

	for (const [r, indices] of byRow) {
		const row = map.row(r)
		const from = row.starts[indices[0] ?? 0] ?? 0
		const merged = (k: number): boolean => {
			if (k < 0 || k >= map.height) return false

			const other = map.row(k)

			return other.starts.some((start, index) => start + (other.spans[index] ?? 1) > from && map.vMerge(k, index) !== null)
		}

		if (merged(r) || merged(r - 1) || merged(r + 1)) return false
		if (indices.length === row.starts.length) emptied++
	}

	return emptied < map.height
}

// Takes cells (row, index) out of the table at `pos` (accept a cell deletion, reject a cell insertion), as
// steps from the end: the row's later cells move left, a row losing every cell goes. False, with nothing done,
// when that would leave no row, or move a cell a vertical merge runs through (in the row, or in the rows
// next to it from the first cell taken out on) unless every row loses the same grid columns. Those columns then
// leave the grid and what reaches into them in the other rows, as deleting them untracked does, but for what rejecting
// the changes of `tr`'s tables put back without them already.
export function removeCells(tr: Transaction, map: TableMap, pos: number, cells: readonly CellRef[]): boolean {
	const byRow = cellsByRow(map, cells)

	if (byRow === null || !canRemoveCells(map, cells)) return false

	const putBack = tr.getMeta(PUT_BACK) as PutBack | undefined
	const columns = putBack?.grids.has(map.grid) === true ? null : uniformColumns(map, byRow)
	const grid = [...map.grid]
	let reach = 0

	// (A grid narrower than a row holds no width for the columns.)
	if (columns !== null && grid.length >= map.width) for (const { left, right } of [...columns].reverse()) grid.splice(left, right - left)

	if (putBack?.rows === true) for (const r of byRow.keys()) reach = Math.max(reach, map.row(r).end + map.row(r).after)

	for (let r = map.height - 1; r >= 0; r--) {
		const indices = byRow.get(r)

		if (indices === undefined && columns === null) continue

		const row = map.row(r)

		if (indices?.length === row.starts.length) {
			tr.delete(map.rowPos(pos, r), rowEnd(map, pos, r))

			continue
		}

		// (Where rows' columns were put back, one ending before those the cells go from has them without the columns.)
		if (columns !== null && row.end + row.after >= reach) {
			const rest = withoutColumns(row, columns)

			rest.spans.forEach((span, index) => {
				if (span === 0 || span === row.spans[index]) return

				const cell = map.cell(r, index)
				const cellPos = map.cellPos(pos, r, index)
				const next = narrowed(cell, span, widthOf(grid, rest.starts[index] ?? 0, span))

				for (const name of ["colspan", "colwidth"]) tr.setNodeAttribute(cellPos, name, next.attrs[name])
				if (cellOverrides(next) !== cellOverrides(cell)) setOverrides(tr, cellPos, cell, cellOverrides(next))
			})

			if (rest.before !== row.before || rest.after !== row.after)
				setOverrides(tr, map.rowPos(pos, r), row.node, {
					...rowOverrides(row.node),
					gridBefore: rest.before,
					gridAfter: rest.after
				})
		}

		for (const index of [...(indices ?? [])].reverse()) tr.delete(map.cellPos(pos, r, index), cellEnd(map, pos, r, index))
	}

	if (columns !== null) tr.setNodeAttribute(pos, "grid", grid)

	return true
}

// Takes back the tracked insertion or deletion (`flag`) of row `r` of the table at `pos`: the bit and its
// stamp go, the row stays.
export function clearRowRevision(tr: Transaction, pos: number, r: number, flag: number): void {
	const table = tr.doc.nodeAt(pos)

	if (table === null || table.type !== nodes.table || r >= table.childCount) return

	let rowPos = pos + 1

	for (let k = 0; k < r; k++) rowPos += table.child(k).nodeSize

	const row = table.child(r)

	tr.setNodeAttribute(rowPos, "revision", (row.attrs["revision"] as number) & ~flag)
	setOverrides(tr, rowPos, row, withoutKeys(rowOverrides(row), [flag === RevisionFlag.Inserted ? "ins" : "del"]))
}

// ---- accepting and rejecting tracked property changes ---------------------------------------------------

// A tracked property change to accept or reject: of the table (row -1), of row `row` (cell -1) or of its cell
// `cell`; the editor's record of its properties ("change") or of the table's grid ("grid"), or the source's
// own changes the node holds ("source": its w:tblPrChange and w:tblGridChange, w:trPrChange and
// w:tblPrExChange, or w:tcPrChange and w:cellMerge; one change, as the review index counts them).
export interface TableChangeItem {
	readonly row: number
	readonly cell: number
	readonly what: "change" | "grid" | "source"
}

// Rows and cells (by index, cells as removeCells takes them: rows counted before any row goes) the same
// resolution takes out of the table.
export interface TableRemoval {
	readonly rows: readonly number[]
	readonly cells: readonly { readonly row: number; readonly index: number }[]
}

// What rejecting changes in a transaction put back as it was before columns were inserted: the grids of tables (as
// their nodes hold them), and whether rows' own columns (cells' spans, those before and after the cells).
const PUT_BACK = "docxTablePutBack"

interface PutBack {
	readonly grids: Set<readonly number[]>
	rows: boolean
}

// What resolving the items of one table changes.
class TableEdit {
	readonly table: Node
	props: TableOverrides
	readonly attrs: Record<string, unknown> = {}
	readonly rows = new Map<number, RowOverrides>()
	readonly cells = new Map<string, { overrides: CellOverrides; attrs: Record<string, unknown> }>()
	// Whether a tracked change of the table's grid is resolved too.
	resolvesGrid = false
	// Whether the grid before that change was put back, and the columns before or after a row's cells.
	gridPutBack = false
	offsetsPutBack = false
	// What the editor's record of the grid became, once resolved.
	gridRecord: "accepted" | "rejected" | undefined
	// Cells whose width is that of the grid columns they span (start, span) in the grid the edit leaves.
	readonly spanWidths = new Map<string, { readonly start: number; readonly span: number }>()

	constructor(table: Node) {
		this.table = table
		this.props = tableOverrides(table)
	}

	get changed(): boolean {
		return this.props !== tableOverrides(this.table) || Object.keys(this.attrs).length > 0 || this.rows.size > 0 || this.cells.size > 0
	}

	row(r: number): RowOverrides {
		return this.rows.get(r) ?? rowOverrides(this.table.child(r))
	}

	cell(r: number, index: number): { overrides: CellOverrides; attrs: Record<string, unknown> } {
		const key = `${String(r)}:${String(index)}`
		let entry = this.cells.get(key)

		if (entry === undefined) {
			entry = { overrides: cellOverrides(this.table.child(r).child(index)), attrs: {} }
			this.cells.set(key, entry)
		}

		return entry
	}

	// The table with what the edit changed.
	build(): Node {
		const rows: Node[] = []
		const grid = (this.attrs["grid"] ?? this.table.attrs["grid"]) as readonly number[]

		for (const [key, { start, span }] of this.spanWidths) {
			const entry = this.cells.get(key)

			if (entry !== undefined) entry.attrs["colwidth"] = widthOf(grid, start, span)
		}

		this.table.forEach((row, _offset, r) => {
			let cells: Node[] | undefined

			row.forEach((cell, _cellOffset, index) => {
				const entry = this.cells.get(`${String(r)}:${String(index)}`)

				if (entry === undefined) return

				cells ??= []

				for (let k = cells.length; k < index; k++) cells.push(row.child(k))

				cells.push(
					cell.type.create(
						{ ...cell.attrs, ...entry.attrs },
						cell.content,
						withValue(marks.cell_props, cell.marks, entry.overrides)
					)
				)
			})

			let next = row

			if (cells !== undefined) {
				for (let k = cells.length; k < row.childCount; k++) cells.push(row.child(k))

				next = row.copy(Fragment.fromArray(cells))
			}

			const overrides = this.rows.get(r)

			if (overrides !== undefined) next = next.mark(withValue(marks.row_props, next.marks, overrides))

			rows.push(next)
		})

		const props = Object.keys(withoutKeys(this.props, [])).length === 0 ? null : this.props

		return this.table.type.create({ ...this.table.attrs, ...this.attrs, props }, Fragment.fromArray(rows), this.table.marks)
	}
}

// `value` without the keys it leaves undefined.
function defined<T extends object>(value: { readonly [K in keyof T]?: T[K] | undefined }): T {
	return withoutKeys(value, []) as T
}

// A w:cellMerge state (ST_AnnotationVMerge: "cont", merged with the cell above; "rest", split from it) as the
// cell's vMerge, the cell's being `current`.
function mergeState(state: string, current: string | null, continuedBelow: boolean): string | null {
	if (state === "cont") return "continue"

	return current === "continue" ? (continuedBelow ? "restart" : null) : current
}

// Rows wider than the grid and merges continuing under none, of `table` with the removal made.
function tableFaults(table: Node, part: StoryPart, store: PropsStore, removal: TableRemoval | undefined): number {
	const grid = (table.attrs["grid"] as readonly number[]).length
	const goneRows = new Set(removal?.rows ?? [])
	const goneCells = new Set((removal?.cells ?? []).map(cell => `${String(cell.row)}:${String(cell.index)}`))
	let faults = 0
	let above = new Map<number, { span: number; merged: boolean }>()

	table.forEach((row, _offset, r) => {
		if (goneRows.has(r)) return

		const offsets = rowGrid(part, store, row)
		const here = new Map<number, { span: number; merged: boolean }>()
		let column = offsets.before

		row.forEach((cell, _cellOffset, index) => {
			if (goneCells.has(`${String(r)}:${String(index)}`)) return

			const span = Math.max(1, cell.attrs["colspan"] as number)
			const vMerge = cell.attrs["vMerge"] as string | null
			const up = above.get(column)

			if (vMerge === "continue" && (up === undefined || up.span !== span || !up.merged)) faults++

			here.set(column, { span, merged: vMerge !== null })
			column += span
		})

		if (grid > 0 && column + offsets.after > grid) faults++

		above = here
	})

	return faults
}

// Accepts or rejects `items` of the table at `pos` (in tr's document) as one step that moves no position. An
// accepted change keeps the properties and drops its record; a rejected one restores the properties before it.
// What would change the table's structure (its grid, a row's grid columns before or after its cells, a cell's
// span or vertical merge) is made only when the table, with `removal` made, has no more rows wider than its grid
// and merges continuing under none than before: otherwise the items doing it stay as they are, returned with those
// that cannot be resolved without another.
export function resolveTableChanges(
	tr: Transaction,
	pos: number,
	items: readonly TableChangeItem[],
	accept: boolean,
	part: StoryPart,
	store: PropsStore,
	removal?: TableRemoval
): TableChangeItem[] {
	const table = tr.doc.nodeAt(pos)

	if (table === null || table.type !== nodes.table || items.length === 0) return []

	const run = (structure: boolean): { edit: TableEdit; structural: TableChangeItem[]; refused: TableChangeItem[] } => {
		const edit = new TableEdit(table)
		const refused: TableChangeItem[] = []
		const structural: TableChangeItem[] = []

		edit.resolvesGrid = items.some(
			item =>
				item.row < 0 &&
				(item.what === "grid" ||
					(item.what === "source" && sourceChanges(part, ownItem(part, table, Item.Table)).has(Revision.TableGrid)))
		)

		for (const item of items) {
			if (item.row >= table.childCount || (item.cell >= 0 && item.cell >= table.child(Math.max(0, item.row)).childCount)) continue

			const changes =
				item.row < 0
					? resolveTable(edit, item, accept, part, store)
					: item.cell < 0
						? resolveRow(edit, item, accept, part, store)
						: resolveCell(edit, item, accept, part, store)

			if (changes === null) continue

			if (changes === "refused") {
				refused.push(item)

				continue
			}

			if (changes.structural) structural.push(item)
			if (!changes.structural || structure) changes.apply()
		}

		resolveWidths(edit, items)

		return { edit, structural, refused }
	}

	const first = run(true)
	const place = (edit: TableEdit): void => {
		if (!edit.changed) return

		const next = edit.build()

		tr.replaceWith(pos, pos + table.nodeSize, next)

		const rows = edit.offsetsPutBack || (!accept && [...edit.cells.values()].some(cell => cell.attrs["colspan"] !== undefined))

		if (!edit.gridPutBack && !rows) return

		const putBack: PutBack = (tr.getMeta(PUT_BACK) as PutBack | undefined) ?? { grids: new Set(), rows: false }

		if (edit.gridPutBack) putBack.grids.add(next.attrs["grid"] as readonly number[])
		if (rows) putBack.rows = true

		tr.setMeta(PUT_BACK, putBack)
	}

	if (first.structural.length > 0 && tableFaults(first.edit.build(), part, store, removal) > tableFaults(table, part, store, removal)) {
		place(run(false).edit)

		return [...first.refused, ...first.structural]
	}

	place(first.edit)

	return first.refused
}

// With the editor's record of the grid resolved, the width and span recorded in cells whose own (older) change is not
// among `items` (merged or split since, a cell's are another span's): rejected, the cell takes them back; accepted,
// those it has now are the ones before its change.
function resolveWidths(edit: TableEdit, items: readonly TableChangeItem[]): void {
	if (edit.gridRecord === undefined) return

	const resolved = new Set(items.filter(item => item.what === "change").map(item => `${String(item.row)}:${String(item.cell)}`))

	edit.table.forEach((row, _offset, r) => {
		row.forEach((cell, _cellOffset, index) => {
			const { change, ...rest } = cellOverrides(cell)

			if (change === undefined || change.reshaped === true || resolved.has(`${String(r)}:${String(index)}`)) return

			const { colspan: span, colwidth: width } = cell.attrs as { readonly colspan: number; readonly colwidth: number | null }
			const colspan = change.colspan ?? span
			const colwidth = rest.autoWidth === true ? null : change.colwidth

			if (colspan === span && colwidth === width) return

			const entry = edit.cell(r, index)

			if (edit.gridRecord === "accepted") {
				entry.overrides = withCellChange(rest, { ...change, colspan: span, colwidth: width }, width, span)

				return
			}

			if (colspan !== span) entry.attrs["colspan"] = colspan

			entry.attrs["colwidth"] = colwidth
			entry.overrides = withCellChange(rest, change, colwidth, colspan)
		})
	})
}

// What resolving one item does (`apply`), and whether that changes the table's structure; null: nothing; "refused":
// it goes only together with another.
type Resolution = { readonly structural: boolean; readonly apply: () => void } | "refused" | null

function resolveTable(edit: TableEdit, item: TableChangeItem, accept: boolean, part: StoryPart, store: PropsStore): Resolution {
	const props = (): TableOverrides => edit.props
	const grid = edit.table.attrs["grid"] as readonly number[]

	if (item.what === "change") {
		const change = props().change

		if (change === undefined) return null

		return {
			structural: false,
			apply: () => {
				const current = props()

				if (accept) {
					edit.props = withoutKeys(current, ["change"])

					return
				}

				edit.attrs["styleId"] = change.styleId
				edit.props = defined<TableOverrides>({
					...change.props,
					from: current.from,
					copy: current.copy,
					gridChange: current.gridChange,
					source: current.source
				})
			}
		}
	}

	if (item.what === "grid") {
		const change: GridChange | undefined = props().gridChange

		if (change === undefined) return null

		return {
			structural: !accept && !sameNumbers(change.grid, grid),
			apply: () => {
				edit.props = withoutKeys(props(), ["gridChange"])
				edit.gridRecord = accept ? "accepted" : "rejected"

				if (accept) return

				edit.attrs["grid"] = change.grid
				edit.gridPutBack = true
			}
		}
	}

	const src = ownItem(part, edit.table, Item.Table)
	const changes = sourceChanges(part, src)

	if (src === NO_SOURCE || props().source !== undefined || changes.size === 0) return null

	const before = changes.has(Revision.TableGrid) ? previousGrid(part, changes.get(Revision.TableGrid)) : undefined
	const restore = !accept && before !== undefined && !sameNumbers(before, grid)

	return {
		structural: restore,
		apply: () => {
			const current = props()

			if (accept) {
				edit.props = { ...current, source: "accepted" }

				return
			}

			edit.props = defined<TableOverrides>({ change: current.change, gridChange: current.gridChange, source: "rejected" as const })

			if (changes.has(Revision.TableProperties)) edit.attrs["styleId"] = sourceTableProps(part, store, src, true).styleId ?? null
			if (before !== undefined) edit.gridPutBack = true
			if (restore) edit.attrs["grid"] = before
		}
	}
}

function resolveRow(edit: TableEdit, item: TableChangeItem, accept: boolean, part: StoryPart, store: PropsStore): Resolution {
	const row = edit.table.child(item.row)
	const current = edit.row(item.row)

	if (item.what === "change") {
		const change = current.change

		if (change === undefined) return null

		const restored = (now: RowOverrides): RowOverrides =>
			defined({ ...change.props, from: now.from, copy: now.copy, ins: now.ins, del: now.del, source: now.source })
		const grid = rowGrid(part, store, row)
		const before = rowGrid(part, store, row.mark(withValue(marks.row_props, row.marks, restored(current))))
		const moves = !accept && (before.before !== grid.before || before.after !== grid.after)

		return {
			structural: moves,
			apply: () => {
				const now = edit.row(item.row)

				if (moves) edit.offsetsPutBack = true

				edit.rows.set(item.row, accept ? withoutKeys(now, ["change"]) : restored(now))
			}
		}
	}

	const src = ownItem(part, row, Item.Row)

	if (src === NO_SOURCE || current.source !== undefined || sourceChanges(part, src).size === 0) return null

	const now = rowGrid(part, store, row)
	const before = sourceRowProps(part, store, src, true)
	const moves = !accept && ((before.gridBefore ?? 0) !== now.before || (before.gridAfter ?? 0) !== now.after)

	return {
		structural: moves,
		apply: () => {
			const value = edit.row(item.row)

			if (moves) edit.offsetsPutBack = true

			edit.rows.set(
				item.row,
				accept
					? { ...value, source: "accepted" }
					: defined<RowOverrides>({
							from: value.from,
							ins: value.ins,
							del: value.del,
							change: value.change,
							source: "rejected" as const
						})
			)
		}
	}
}

function resolveCell(edit: TableEdit, item: TableChangeItem, accept: boolean, part: StoryPart, store: PropsStore): Resolution {
	const row = edit.table.child(item.row)
	const cell = row.child(item.cell)
	const current = cellOverrides(cell)

	if (item.what === "change") {
		const change = current.change

		if (change === undefined) return null

		const spanNow = Math.max(1, cell.attrs["colspan"] as number)
		const offsets = rowGrid(part, store, row)
		let start = offsets.before
		let columns = offsets.before + offsets.after

		row.forEach((other, _offset, index) => {
			const span = Math.max(1, other.attrs["colspan"] as number)

			if (index < item.cell) start += span

			columns += span
		})

		// The span before columns were inserted in the cell goes back with the grid before them, or where the row then
		// fits the grid; else, while the grid's change is tracked, it stays recorded as the insertion would record it.
		const spanned = change.reshaped !== true && change.colspan !== undefined && change.colspan !== spanNow ? change.colspan : undefined
		const restored =
			spanned !== undefined &&
			(edit.resolvesGrid || columns - spanNow + spanned === (edit.table.attrs["grid"] as readonly number[]).length)
		const pending = spanned === undefined || restored ? undefined : tableOverrides(edit.table).gridChange

		// The insertion's own record: rejected with the grid only.
		if (!accept && pending !== undefined && pending.id === change.id) return "refused"

		return {
			structural: !accept && restored,
			apply: () => {
				const entry = edit.cell(item.row, item.cell)
				const now = entry.overrides
				const left = (props: CellOverrides): CellOverrides => {
					if (pending === undefined || spanned === undefined || pending.id === change.id) return withoutKeys(props, ["change"])

					const { grid: _grid, ...stamp } = pending

					return { ...props, change: { ...stamp, props: ownOverrides(props), colwidth: change.colwidth, colspan: spanned } }
				}

				if (accept) {
					entry.overrides = left(now)

					return
				}

				entry.overrides = left(
					defined<CellOverrides>({
						...change.props,
						from: now.from,
						copy: now.copy,
						ins: now.ins,
						del: now.del,
						source: now.source
					})
				)

				if (pending !== undefined) return

				if (change.reshaped !== true) {
					entry.attrs["colwidth"] = change.colwidth
					if (restored) entry.attrs["colspan"] = spanned

					return
				}

				// Merged or split since: the width of the columns it spans now, in the grid the resolution leaves.
				edit.spanWidths.set(`${String(item.row)}:${String(item.cell)}`, { start, span: spanNow })
			}
		}
	}

	const src = ownItem(part, cell, Item.Cell)
	const changes = sourceChanges(part, src)

	if (src === NO_SOURCE || current.source !== undefined || changes.size === 0) return null

	const span = cell.attrs["colspan"] as number
	const vMerge = cell.attrs["vMerge"] as string | null
	let nextSpan = span
	let nextMerge = vMerge

	if (!accept && changes.has(Revision.CellProperties)) {
		const before = sourceCellProps(part, store, src, true)

		nextSpan = Math.max(1, before.gridSpan ?? 1)
		nextMerge = before.vMerge ?? null
	}

	const merge = changes.get(Revision.CellMerge)

	if (merge !== undefined) {
		const reader = part.reader
		// ECMA-376 17.13.5.3: w:vMerge is the setting the revision applied (none given when absent), w:vMergeOrig the
		// one it removed ("rest", not merged, when absent); with neither the revision may be ignored.
		const revised = reader.attr(merge, Ns.W, "vMerge")
		const removed = reader.attr(merge, Ns.W, "vMergeOrig")
		const original = removed ?? (revised === undefined ? undefined : "rest")
		const state = accept ? revised : original
		const below = item.row + 1 < edit.table.childCount ? edit.table.child(item.row + 1) : null
		let continued = false

		if (below !== null) {
			// The cell below in the same grid columns.
			const offsets = (node: Node): number[] => {
				const out: number[] = []
				let column = rowGrid(part, store, node).before

				node.forEach(child => {
					out.push(column)
					column += Math.max(1, child.attrs["colspan"] as number)
				})

				return out
			}
			const start = offsets(row)[item.cell] ?? 0
			const index = offsets(below).indexOf(start)

			continued = index >= 0 && below.child(index).attrs["vMerge"] === "continue"
		}

		if (state !== undefined) nextMerge = mergeState(state, nextMerge, continued)
	}

	return {
		structural: nextSpan !== span || nextMerge !== vMerge,
		apply: () => {
			const entry = edit.cell(item.row, item.cell)
			const now = entry.overrides

			entry.attrs["revision"] = (cell.attrs["revision"] as number) & ~RevisionFlag.Merged

			if (accept) {
				entry.overrides = { ...now, source: "accepted" }
			} else {
				entry.overrides = defined<CellOverrides>({
					from: now.from,
					ins: now.ins,
					del: now.del,
					change: now.change,
					source: "rejected" as const
				})
				entry.attrs["colwidth"] = null
			}

			if (nextSpan !== span) entry.attrs["colspan"] = nextSpan
			if (nextMerge !== vMerge) entry.attrs["vMerge"] = nextMerge
		}
	}
}
