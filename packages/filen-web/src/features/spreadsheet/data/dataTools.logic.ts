import { splitText, type SheetLayout, type SheetRange, type SheetTableLayout, type SheetTextSplit } from "@filen/office/core/sheet"

// What the data tools decide before they send a command: the table holding a cell, the split a Text to columns
// dialog's choices make, and its preview.

// The table holding the cell, or null.
export function tableAt(layout: SheetLayout | null, row: number, col: number): SheetTableLayout | null {
	for (const table of layout?.extensions?.tables?.tables ?? []) {
		const { range } = table

		if (row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol) {
			return table
		}
	}

	return null
}

// A table's rows Remove duplicates works on: its header and data rows, its totals row left out.
export function tableDataRange(table: SheetTableLayout): SheetRange {
	return { ...table.range, endRow: Math.max(table.range.startRow, table.range.endRow - table.totalsRows) }
}

export interface DelimiterChoices {
	readonly tab: boolean
	readonly semicolon: boolean
	readonly comma: boolean
	readonly space: boolean
	// The other delimiter's character, "" for none.
	readonly other: string
}

export interface SplitChoices {
	readonly kind: "delimited" | "fixed"
	readonly delimiters: DelimiterChoices
	readonly consecutive: boolean
	readonly qualifier: '"' | "'" | ""
	// The fixed-width break positions as typed.
	readonly breaks: string
}

// Character positions typed as "4, 10": ascending, each once; null when one is not a positive whole number.
export function parseBreaks(text: string): number[] | null {
	const parts = text
		.split(/[,;\s]+/)
		.map(part => part.trim())
		.filter(part => part !== "")
	const positions = new Set<number>()

	for (const part of parts) {
		if (!/^\d+$/.test(part)) {
			return null
		}

		const position = Number(part)

		if (position <= 0) {
			return null
		}

		positions.add(position)
	}

	return [...positions].sort((a, b) => a - b)
}

// The split the choices make; null when they make none (no delimiter, or breaks that do not read).
export function splitOf(choices: SplitChoices): SheetTextSplit | null {
	if (choices.kind === "fixed") {
		const breaks = parseBreaks(choices.breaks)

		return breaks === null ? null : { kind: "fixed", breaks }
	}

	const { tab, semicolon, comma, space, other } = choices.delimiters
	const delimiters = (tab ? "\t" : "") + (semicolon ? ";" : "") + (comma ? "," : "") + (space ? " " : "") + other.slice(0, 1)

	return delimiters === "" ? null : { kind: "delimited", delimiters, consecutive: choices.consecutive, qualifier: choices.qualifier }
}

// The first texts split, and the most columns one of them makes.
export function splitPreview(texts: readonly string[], split: SheetTextSplit | null): { rows: string[][]; columns: number } {
	const rows = texts.map(text => (split === null ? [text] : splitText(text, split)))

	return { rows, columns: rows.reduce((most, row) => Math.max(most, row.length), 0) }
}
