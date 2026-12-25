import { Item, type StoryPart } from "../../model/index"
import { ref } from "../../layout/edits"
import type { LaidRow } from "../../layout/laidTables"
import { twips } from "../../layout/units"
import type { PagedEditor } from "../../paged/editor"
import type { DocxEditorCommand } from "../commands"
import { docxSchema } from "../schema"
import { hasOpenColumns, selectedRows, tableAt, type PlacedTable, type TableAt } from "./ops"

// What the pages show of the table at the selection, for the commands that keep it: AutoFit's fixed and window
// modes keep the columns' widths, as commands on columns do of a table whose grid gives them none, Distribute Rows
// shares out the rows' heights. A row is found on the pages by the first paragraph of one of its cells: the layout's
// row holding it.

// Twips in a layout px.
const TWIPS_PER_PX = 1 / twips(1)
// What a whole number of twips may be off by after the way through px.
const ROUNDING = 0.01

// The row (an item of `part`) holding item `item` directly in one of its cells, or -1.
function rowHolding(part: StoryPart, item: number): number {
	for (let k = item - 1; k >= 0; k--) if (part.kinds[k] === Item.Row && part.end(k) > item) return k

	return -1
}

// Row `r` of the table as last laid out.
function laidRow(editor: PagedEditor, at: PlacedTable, r: number): LaidRow | undefined {
	const row = at.map.table.child(r)

	for (let index = 0; index < row.childCount; index++) {
		const first = row.child(index).firstChild

		if (first?.type !== docxSchema.nodes.paragraph) continue

		const key = editor.story.keyOf(at.map.cellPos(at.pos, r, index) + 1, first)
		const part = key === undefined ? undefined : editor.edits.part(key.part)
		const item = key === undefined || part === undefined ? -1 : rowHolding(part, key.item)

		if (key !== undefined && item >= 0) return editor.layout.laidTables.row(ref(key.part, item))
	}

	return undefined
}

// `command` with the measurements the table at the selection has on the pages, where it takes them and they are
// known; else as it is.
export function withTableGeometry(editor: PagedEditor, command: DocxEditorCommand): DocxEditorCommand {
	switch (command.type) {
		case "table.autoFit": {
			const at = command.mode === "contents" || command.widths !== undefined ? null : selectedTable(editor)
			const widths = at === null ? undefined : laidWidths(editor, at)?.map(width => Math.round(width))

			return widths === undefined ? command : { ...command, widths }
		}
		case "table.column.insertLeft":
		case "table.column.insertRight":
		case "table.column.width":
		case "table.distributeColumns":
		case "table.cells.merge":
		case "table.cell.split": {
			const at = command.widths === undefined ? selectedTable(editor) : null
			const widths = at === null ? undefined : openColumnWidths(editor, at)

			return widths === undefined ? command : { ...command, widths }
		}
		case "table.distributeRows": {
			const at = command.heights === undefined ? selectedTable(editor) : null
			const heights = at === null ? undefined : laidHeights(editor, at)

			return heights === undefined ? command : { ...command, heights }
		}
		default:
			return command
	}
}

function selectedTable(editor: PagedEditor): TableAt | null {
	const session = editor.session

	return tableAt(session.state, session.story.part, session.context.store)
}

// The columns' widths (whole twips, their content fitting) as laid out, of a table of the story being edited whose grid
// does not give them all; else undefined.
export function openColumnWidths(editor: PagedEditor, table: PlacedTable): number[] | undefined {
	return hasOpenColumns(table.map) ? laidWidths(editor, table)?.map(width => Math.ceil(width - ROUNDING)) : undefined
}

// The grid's widths (twips) as the first row laid out has them.
function laidWidths(editor: PagedEditor, at: PlacedTable): number[] | undefined {
	for (let r = 0; r < at.map.height; r++) {
		const grid = laidRow(editor, at, r)?.grid

		if (grid === undefined) continue

		return grid.length < at.map.width ? undefined : grid.map(width => Math.max(0, width * TWIPS_PER_PX))
	}

	return undefined
}

// The heights (twips) of the rows Distribute Rows shares out, when every one of them is laid out.
function laidHeights(editor: PagedEditor, at: TableAt): number[] | undefined {
	const { top, bottom } = selectedRows(at)
	const heights: number[] = []

	for (let r = top; r < bottom; r++) {
		const height = laidRow(editor, at, r)?.height

		if (height === undefined) return undefined

		heights.push(Math.max(0, Math.round(height * TWIPS_PER_PX)))
	}

	return heights
}
