import {
	MAX_TWIPS,
	boolArg,
	choiceArg,
	field,
	hexArg,
	intArg,
	optional,
	stringArg,
	type DocxCommandInfo,
	type DocxCommandParser
} from "./base"
import {
	DOCX_BORDER_STYLES,
	MAX_BORDER_SIZE,
	MIN_BORDER_SIZE,
	shadingFillArgs,
	type DocxBorderStyle,
	type DocxShadingFill
} from "./formatting"

// Table structure and properties. Commands act on the cells the selection touches.

// Word's limits: 63 columns, 32767 rows.
export const MAX_TABLE_COLUMNS = 63
export const MAX_TABLE_ROWS = 32767

export type DocxTableAlign = "start" | "center" | "end"
export type DocxCellVAlign = "top" | "center" | "bottom"

// Which edges of the selected cells table.borders sets (Word's Borders menu): every edge, the selection's outer
// edges, the edges between its cells, one side, or none (every edge cleared).
export const DOCX_TABLE_BORDER_PRESETS = [
	"all",
	"outside",
	"inside",
	"none",
	"top",
	"bottom",
	"left",
	"right",
	"insideH",
	"insideV"
] as const

export type DocxTableBorderPreset = (typeof DOCX_TABLE_BORDER_PRESETS)[number]

// A cell border: style, width in eighths of a point, colour ("auto" or "RRGGBB").
export interface DocxCellBorder {
	readonly style: DocxBorderStyle
	readonly size: number
	readonly color: string
}

// One edge of a cell as it shows on the page (left and right as drawn, whichever way the table runs).
export const DOCX_CELL_EDGES = ["top", "bottom", "left", "right"] as const

export type DocxCellEdge = (typeof DOCX_CELL_EDGES)[number]

// The border the Borders menu draws when none is given: Word's ½ pt single automatic line.
export const DEFAULT_CELL_BORDER: DocxCellBorder = Object.freeze({ style: "single", size: 4, color: "auto" })

// w:trHeight's rule: at least the height, exactly it, or as tall as the content (no height).
export type DocxRowHeightRule = "atLeast" | "exact" | "auto"

// AutoFit: columns sized to their content, the table as wide as the text area, or fixed column widths.
export type DocxTableAutoFit = "contents" | "window" | "fixed"

// The table style options (w:tblLook): which of the style's conditional formats apply.
export const DOCX_TABLE_STYLE_OPTIONS = ["headerRow", "totalRow", "bandedRows", "firstColumn", "lastColumn", "bandedColumns"] as const

export type DocxTableStyleOption = (typeof DOCX_TABLE_STYLE_OPTIONS)[number]

// A cell's text direction (ST_TextDirection): horizontal, top to bottom (rotated 90°), bottom to top (270°).
export type DocxCellTextDirection = "lrTb" | "tbRl" | "btLr"

// Cell margins in twips: Word's Table Options take at most 22 inches.
export const MAX_CELL_MARGIN = MAX_TWIPS

// Margins of the selected cells (w:tcMar), twips.
export interface DocxCellMargins {
	readonly top: number
	readonly bottom: number
	readonly left: number
	readonly right: number
}

// How table.sort compares the column's cells (Word's Sort Type).
export const DOCX_TABLE_SORT_KINDS = ["text", "number", "date"] as const

export type DocxTableSortKind = (typeof DOCX_TABLE_SORT_KINDS)[number]

// What separates the cells of a row in text (Word's Separate text at): a tab, a comma, a semicolon, each paragraph
// a cell, or one other character.
export const DOCX_TABLE_SEPARATORS = ["tab", "comma", "semicolon", "paragraph"] as const

export type DocxTableSeparator = (typeof DOCX_TABLE_SEPARATORS)[number] | { readonly char: string }

export type TableCommand =
	| { readonly type: "table.insert"; readonly rows: number; readonly cols: number }
	| { readonly type: "table.delete" }
	| { readonly type: "table.row.insertAbove" }
	| { readonly type: "table.row.insertBelow" }
	| { readonly type: "table.row.delete" }
	// `widths` (these and other commands on columns): the grid columns' widths as laid out (twips), which a table whose
	// grid gives none goes by; the paged editor gives them.
	| { readonly type: "table.column.insertLeft"; readonly widths?: readonly number[] }
	| { readonly type: "table.column.insertRight"; readonly widths?: readonly number[] }
	| { readonly type: "table.column.delete" }
	| { readonly type: "table.cells.merge"; readonly widths?: readonly number[] }
	| { readonly type: "table.cell.split"; readonly rows: number; readonly cols: number; readonly widths?: readonly number[] }
	| { readonly type: "table.row.header" }
	| { readonly type: "table.style"; readonly styleId: string }
	| { readonly type: "table.align"; readonly align: DocxTableAlign }
	// Twips; `index` a grid column.
	| { readonly type: "table.column.width"; readonly index: number; readonly twips: number; readonly widths?: readonly number[] }
	| ({ readonly type: "table.cell.shading" } & DocxShadingFill)
	| { readonly type: "table.cell.vAlign"; readonly align: DocxCellVAlign }
	| { readonly type: "table.distributeColumns"; readonly widths?: readonly number[] }
	| { readonly type: "table.borders"; readonly preset: DocxTableBorderPreset; readonly border?: DocxCellBorder }
	// One edge of the selected cell drawn with `border` (Word's Border Painter), on the cells either side of it.
	| { readonly type: "table.cell.border"; readonly edge: DocxCellEdge; readonly border: DocxCellBorder }
	// Twips; 0 with rule "auto".
	| { readonly type: "table.row.height"; readonly twips: number; readonly rule: DocxRowHeightRule }
	// Whether the selected rows may break across pages (w:cantSplit off).
	| { readonly type: "table.row.allowBreak"; readonly allow: boolean }
	// The table's default cell margins (w:tblCellMar), twips.
	| {
			readonly type: "table.cellMargins"
			readonly top: number
			readonly bottom: number
			readonly left: number
			readonly right: number
	  }
	// `widths`: the grid columns' widths as laid out (twips), which "fixed" and "window" keep; the paged editor gives them.
	| { readonly type: "table.autoFit"; readonly mode: DocxTableAutoFit; readonly widths?: readonly number[] }
	| { readonly type: "table.styleOption"; readonly option: DocxTableStyleOption; readonly on: boolean }
	| { readonly type: "table.cell.textDirection"; readonly direction: DocxCellTextDirection }
	// The selected cells' own margins (w:tcMar), or null for the table's.
	| { readonly type: "table.cell.margins"; readonly margins: DocxCellMargins | null }
	// The selected rows (every row when the selection is in one row) made as tall as each other: their laid-out heights
	// (twips, from the paged editor) shared out, as a minimum height.
	| { readonly type: "table.distributeRows"; readonly heights?: readonly number[] }
	// Sorts the selected rows (the table's when the selection is in one row) by grid column `column`; `header`: the
	// first of them stays where it is.
	| {
			readonly type: "table.sort"
			readonly column: number
			readonly kind: DocxTableSortKind
			readonly descending: boolean
			readonly header: boolean
	  }
	// Splits the table above the selection's first row (Word's Split Table).
	| { readonly type: "table.split" }
	// The selected paragraphs as a table, a paragraph a row (or with "paragraph", `columns` paragraphs a row).
	| { readonly type: "table.fromText"; readonly separator: DocxTableSeparator; readonly columns?: number }
	// The table as text: a paragraph per row, its cells' text separated.
	| { readonly type: "table.toText"; readonly separator: DocxTableSeparator }

const table = { write: true, scope: "story", group: "table", context: "table" } as const

export const TABLE_COMMANDS: readonly DocxCommandInfo<TableCommand["type"]>[] = [
	{
		type: "table.insert",
		labelKey: "docx.table.insert",
		icon: "table-insert",
		// No key of Word's; one a user binds opens the host's size dialog.
		hostShortcut: true,
		write: true,
		scope: "story",
		group: "table",
		input: "tableSize"
	},
	{ type: "table.delete", labelKey: "docx.table.delete", icon: "table-delete", ...table },
	{ type: "table.row.insertAbove", labelKey: "docx.table.row.insertAbove", icon: "row-insert-above", ...table },
	{ type: "table.row.insertBelow", labelKey: "docx.table.row.insertBelow", icon: "row-insert-below", ...table },
	{ type: "table.row.delete", labelKey: "docx.table.row.delete", icon: "row-delete", ...table },
	{ type: "table.column.insertLeft", labelKey: "docx.table.column.insertLeft", icon: "column-insert-left", ...table },
	{ type: "table.column.insertRight", labelKey: "docx.table.column.insertRight", icon: "column-insert-right", ...table },
	{ type: "table.column.delete", labelKey: "docx.table.column.delete", icon: "column-delete", ...table },
	{ type: "table.cells.merge", labelKey: "docx.table.cells.merge", icon: "cells-merge", ...table },
	{ type: "table.cell.split", labelKey: "docx.table.cell.split", icon: "cell-split", input: "tableSize", ...table },
	{ type: "table.row.header", labelKey: "docx.table.row.header", icon: "row-header", ...table },
	{ type: "table.style", labelKey: "docx.table.style", icon: "table-style", input: "choice", ...table },
	{ type: "table.align", labelKey: "docx.table.align", icon: "table-align", input: "choice", ...table },
	{ type: "table.column.width", labelKey: "docx.table.column.width", icon: "column-width", ...table },
	{ type: "table.cell.shading", labelKey: "docx.table.cell.shading", icon: "cell-shading", input: "color", ...table },
	{ type: "table.cell.vAlign", labelKey: "docx.table.cell.vAlign", icon: "cell-valign", input: "choice", ...table },
	{ type: "table.distributeColumns", labelKey: "docx.table.distributeColumns", icon: "columns-distribute", ...table },
	{ type: "table.borders", labelKey: "docx.table.borders", icon: "cell-borders", input: "choice", ...table },
	{ type: "table.cell.border", labelKey: "docx.table.cell.border", icon: "border-painter", ...table },
	{ type: "table.row.height", labelKey: "docx.table.row.height", icon: "row-height", ...table },
	{ type: "table.row.allowBreak", labelKey: "docx.table.row.allowBreak", icon: "row-break", ...table },
	{ type: "table.cellMargins", labelKey: "docx.table.cellMargins", icon: "cell-margins", ...table },
	{ type: "table.autoFit", labelKey: "docx.table.autoFit", icon: "table-autofit", input: "choice", ...table },
	{ type: "table.styleOption", labelKey: "docx.table.styleOption", icon: "table-style-options", input: "choice", ...table },
	{
		type: "table.cell.textDirection",
		labelKey: "docx.table.cell.textDirection",
		icon: "text-direction",
		input: "choice",
		...table
	},
	{ type: "table.cell.margins", labelKey: "docx.table.cell.margins", icon: "cell-margins", ...table },
	{ type: "table.distributeRows", labelKey: "docx.table.distributeRows", icon: "rows-distribute", ...table },
	{ type: "table.sort", labelKey: "docx.table.sort", icon: "table-sort", input: "choice", ...table },
	{ type: "table.split", labelKey: "docx.table.split", icon: "table-split", ...table },
	{
		type: "table.fromText",
		labelKey: "docx.table.fromText",
		icon: "table-from-text",
		write: true,
		scope: "story",
		group: "table",
		input: "choice"
	},
	{ type: "table.toText", labelKey: "docx.table.toText", icon: "table-to-text", input: "choice", ...table }
]

const TABLE_ALIGNS = new Set<string>(["start", "center", "end"])
const CELL_ALIGNS = new Set<string>(["top", "center", "bottom"])
const BORDER_PRESETS = new Set<string>(DOCX_TABLE_BORDER_PRESETS)
const BORDER_STYLES = new Set<string>(DOCX_BORDER_STYLES)
const CELL_EDGES = new Set<string>(DOCX_CELL_EDGES)
const HEIGHT_RULES = new Set<string>(["atLeast", "exact", "auto"])
const AUTO_FITS = new Set<string>(["contents", "window", "fixed"])
const STYLE_OPTIONS = new Set<string>(DOCX_TABLE_STYLE_OPTIONS)
const TEXT_DIRECTIONS = new Set<string>(["lrTb", "tbRl", "btLr"])
const SORT_KINDS = new Set<string>(DOCX_TABLE_SORT_KINDS)
const SEPARATORS = new Set<string>(DOCX_TABLE_SEPARATORS)
// A separator character of one's own: printable, not a space or a paragraph or line break.
const SEPARATOR_CHAR = /^[^\p{Cc}\p{Z}\p{Cs}]$/u

// The margins of `value` (each 0 to MAX_CELL_MARGIN), or undefined.
function marginsArg(value: object): DocxCellMargins | undefined {
	const top = intArg(value, "top", 0, MAX_CELL_MARGIN)
	const bottom = intArg(value, "bottom", 0, MAX_CELL_MARGIN)
	const left = intArg(value, "left", 0, MAX_CELL_MARGIN)
	const right = intArg(value, "right", 0, MAX_CELL_MARGIN)

	return top === undefined || bottom === undefined || left === undefined || right === undefined ? undefined : { top, bottom, left, right }
}

// Lengths in twips, one per row or grid column: absent, or `max` of them at most, each 0 to MAX_TWIPS.
function lengthsArg(value: object, key: string, max: number): { readonly ok: boolean; readonly value?: readonly number[] } {
	const list = field(value, key)

	if (list === undefined) return { ok: true }
	if (!Array.isArray(list) || list.length === 0 || list.length > max) return { ok: false }

	const out: number[] = []

	for (const entry of list as unknown[]) {
		if (typeof entry !== "number" || !Number.isInteger(entry) || entry < 0 || entry > MAX_TWIPS) return { ok: false }

		out.push(entry)
	}

	return { ok: true, value: out }
}

// `command` with the grid columns' widths `value` gives; undefined when they do not hold.
function withWidths<T extends object>(command: T, value: object): (T & { readonly widths?: readonly number[] }) | undefined {
	const widths = lengthsArg(value, "widths", MAX_TABLE_COLUMNS)

	if (!widths.ok) return undefined

	return widths.value === undefined ? command : { ...command, widths: widths.value }
}

function separatorArg(value: object): DocxTableSeparator | undefined {
	const separator = field(value, "separator")

	if (typeof separator === "string") return SEPARATORS.has(separator) ? (separator as DocxTableSeparator) : undefined
	if (typeof separator !== "object" || separator === null || Array.isArray(separator)) return undefined

	const char = stringArg(separator, "char", 2, 1)

	return char === undefined || !SEPARATOR_CHAR.test(char) ? undefined : { char }
}

// A border argument: absent (the default), or style, size and colour.
function cellBorderArg(value: object): { readonly ok: boolean; readonly border?: DocxCellBorder } {
	const border = field(value, "border")

	if (border === undefined) return { ok: true }
	if (typeof border !== "object" || border === null || Array.isArray(border)) return { ok: false }

	const style = choiceArg<DocxBorderStyle>(border, "style", BORDER_STYLES)
	const size = intArg(border, "size", MIN_BORDER_SIZE, MAX_BORDER_SIZE)
	const color = field(border, "color") === "auto" ? "auto" : hexArg(border, "color")

	return style === undefined || size === undefined || color === undefined ? { ok: false } : { ok: true, border: { style, size, color } }
}

function size(value: object): { rows: number; cols: number } | undefined {
	const rows = intArg(value, "rows", 1, MAX_TABLE_ROWS)
	const cols = intArg(value, "cols", 1, MAX_TABLE_COLUMNS)

	return rows === undefined || cols === undefined ? undefined : { rows, cols }
}

export const parseTableCommand: DocxCommandParser<TableCommand> = (type, value) => {
	switch (type) {
		case "table.insert": {
			const dimensions = size(value)

			return dimensions === undefined ? undefined : { type, ...dimensions }
		}
		case "table.cell.split": {
			const dimensions = size(value)

			return dimensions === undefined ? undefined : withWidths({ type, ...dimensions }, value)
		}
		case "table.column.insertLeft":
		case "table.column.insertRight":
		case "table.distributeColumns":
		case "table.cells.merge":
			return withWidths({ type }, value)
		case "table.style": {
			// Style ids Word writes: at most 253 characters.
			const styleId = stringArg(value, "styleId", 253, 1)

			return styleId === undefined ? undefined : { type, styleId }
		}
		case "table.align": {
			const align = choiceArg<DocxTableAlign>(value, "align", TABLE_ALIGNS)

			return align === undefined ? undefined : { type, align }
		}
		case "table.column.width": {
			const index = intArg(value, "index", 0, MAX_TABLE_COLUMNS - 1)
			const twips = intArg(value, "twips", 0, MAX_TWIPS)

			return index === undefined || twips === undefined ? undefined : withWidths({ type, index, twips }, value)
		}
		case "table.cell.shading": {
			const fill = shadingFillArgs(value)

			return fill === undefined ? undefined : { type, ...fill }
		}
		case "table.cell.vAlign": {
			const align = choiceArg<DocxCellVAlign>(value, "align", CELL_ALIGNS)

			return align === undefined ? undefined : { type, align }
		}
		case "table.borders": {
			const preset = choiceArg<DocxTableBorderPreset>(value, "preset", BORDER_PRESETS)
			const border = cellBorderArg(value)

			if (preset === undefined || !border.ok) return undefined

			return border.border === undefined ? { type, preset } : { type, preset, border: border.border }
		}
		case "table.cell.border": {
			const edge = choiceArg<DocxCellEdge>(value, "edge", CELL_EDGES)
			const border = cellBorderArg(value)

			return edge === undefined || !border.ok || border.border === undefined ? undefined : { type, edge, border: border.border }
		}
		case "table.row.height": {
			const rule = choiceArg<DocxRowHeightRule>(value, "rule", HEIGHT_RULES)
			const twips = intArg(value, "twips", 0, MAX_TWIPS)

			if (rule === undefined || twips === undefined || (rule !== "auto" && twips === 0)) return undefined

			return { type, twips: rule === "auto" ? 0 : twips, rule }
		}
		case "table.row.allowBreak": {
			const allow = boolArg(value, "allow")

			return allow === undefined ? undefined : { type, allow }
		}
		case "table.cellMargins": {
			const margins = marginsArg(value)

			return margins === undefined ? undefined : { type, ...margins }
		}
		case "table.autoFit": {
			const mode = choiceArg<DocxTableAutoFit>(value, "mode", AUTO_FITS)

			return mode === undefined ? undefined : withWidths({ type, mode }, value)
		}
		case "table.styleOption": {
			const option = choiceArg<DocxTableStyleOption>(value, "option", STYLE_OPTIONS)
			const on = boolArg(value, "on")

			return option === undefined || on === undefined ? undefined : { type, option, on }
		}
		case "table.cell.textDirection": {
			const direction = choiceArg<DocxCellTextDirection>(value, "direction", TEXT_DIRECTIONS)

			return direction === undefined ? undefined : { type, direction }
		}
		case "table.cell.margins": {
			const margins = field(value, "margins")

			if (margins === null) return { type, margins: null }
			if (typeof margins !== "object" || Array.isArray(margins)) return undefined

			const parsed = marginsArg(margins)

			return parsed === undefined ? undefined : { type, margins: parsed }
		}
		case "table.distributeRows": {
			const heights = lengthsArg(value, "heights", MAX_TABLE_ROWS)

			if (!heights.ok) return undefined

			return heights.value === undefined ? { type } : { type, heights: heights.value }
		}
		case "table.sort": {
			const column = intArg(value, "column", 0, MAX_TABLE_COLUMNS - 1)
			const kind = choiceArg<DocxTableSortKind>(value, "kind", SORT_KINDS)
			const descending = boolArg(value, "descending")
			const header = boolArg(value, "header")

			return column === undefined || kind === undefined || descending === undefined || header === undefined
				? undefined
				: { type, column, kind, descending, header }
		}
		case "table.fromText": {
			const separator = separatorArg(value)
			const columns = optional(value, "columns", (input, key) => intArg(input, key, 1, MAX_TABLE_COLUMNS))

			if (separator === undefined || !columns.ok) return undefined

			return columns.value === undefined ? { type, separator } : { type, separator, columns: columns.value }
		}
		case "table.toText": {
			const separator = separatorArg(value)

			return separator === undefined ? undefined : { type, separator }
		}
		default:
			return { type } as TableCommand
	}
}
