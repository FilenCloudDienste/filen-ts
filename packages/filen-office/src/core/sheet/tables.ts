import type { SheetRange } from "./protocol"

// What a grid and a host need of tables without the workbook code: the tables a layout lists, the built-in table
// styles, and the range a table grows to when an entry is typed beside it.

declare module "./protocol" {
	interface SheetCommandMap {
		// `range` as a table; `header`: its first row holds the column names.
		"table.create": { readonly sheet: SheetId; readonly range: SheetRange; readonly header: boolean }
		// The table holding the cell made a range of plain cells.
		"table.toRange": { readonly sheet: SheetId; readonly row: number; readonly col: number }
		// The table holding the cell over `range`: its first row kept, overlapping the table as it is.
		"table.resize": { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly range: SheetRange }
		// The table's style (null: none) and style options; what is left out stays as it is.
		"table.style": {
			readonly sheet: SheetId
			readonly row: number
			readonly col: number
			readonly style?: string | null
			readonly firstColumn?: boolean
			readonly lastColumn?: boolean
			readonly rowStripes?: boolean
			readonly columnStripes?: boolean
		}
		// The table's header row or totals row shown or not.
		"table.header": { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly show: boolean }
		"table.totals": { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly show: boolean }
		// The table's filter buttons shown or not (off, what its filter hides is shown).
		"table.filter": { readonly sheet: SheetId; readonly row: number; readonly col: number; readonly show: boolean }
	}

	interface SheetLayoutExtensionMap {
		// The sheet's tables.
		readonly tables?: SheetTablesLayout
	}
}

export interface SheetTableLayout {
	readonly name: string
	readonly range: SheetRange
	readonly headerRows: number
	readonly totalsRows: number
	// Its style's name (null: none) and style options (tableStyleInfo).
	readonly style: string | null
	readonly firstColumn: boolean
	readonly lastColumn: boolean
	readonly rowStripes: boolean
	readonly columnStripes: boolean
	// Whether it shows filter buttons.
	readonly filter: boolean
}

export interface SheetTablesLayout {
	readonly tables: readonly SheetTableLayout[]
}

// The built-in table styles (ECMA-376 Part 1 §18.8.40 ST_TableStyleType presets): TableStyleLight1-21,
// TableStyleMedium1-28 and TableStyleDark1-11.
export const TABLE_STYLE_GROUPS = [
	{ group: "light", prefix: "TableStyleLight", count: 21 },
	{ group: "medium", prefix: "TableStyleMedium", count: 28 },
	{ group: "dark", prefix: "TableStyleDark", count: 11 }
] as const

export function builtInTableStyle(name: string): boolean {
	return TABLE_STYLE_GROUPS.some(({ prefix, count }) => {
		if (!name.startsWith(prefix)) return false

		const rest = name.slice(prefix.length)

		return /^[1-9]\d?$/.test(rest) && Number(rest) <= count
	})
}

// Excel's table AutoExpansion: the table an entry typed at the cell grows (its first cell) and the range it takes,
// when the cell lies just below it (a table without a totals row) or just right of it, in no table; null otherwise.
export function tableExpansion(
	tables: readonly SheetTableLayout[],
	row: number,
	col: number
): { readonly row: number; readonly col: number; readonly range: SheetRange } | null {
	const inside = (range: SheetRange): boolean =>
		row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol

	if (tables.some(table => inside(table.range))) return null

	for (const { range, totalsRows } of tables) {
		if (totalsRows === 0 && row === range.endRow + 1 && col >= range.startCol && col <= range.endCol)
			return { row: range.startRow, col: range.startCol, range: { ...range, endRow: row } }
		if (col === range.endCol + 1 && row >= range.startRow && row <= range.endRow)
			return { row: range.startRow, col: range.startCol, range: { ...range, endCol: col } }
	}

	return null
}
