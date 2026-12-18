import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange, type SheetRefusal } from "../protocol"

// Excel's Data Tools (support.microsoft.com, "Filter for unique values or remove duplicate values", "Split text into
// different columns with the Convert Text to Columns Wizard"), and Calc's Data > Text to Columns: the commands and
// the parts both the workbook and the text file paths share. Declared here, free of the workbook's modules.

declare module "../protocol" {
	interface SheetCommandMap {
		// The rows of `range` whose values in `columns` (sheet column indices inside the range) repeat an earlier row's
		// removed, the rows after them moving up inside the range, as Excel removes duplicates: values compare as the
		// cells show them, case aside; the header row (`header`) and hidden rows stay where they are; cells outside the
		// range do not move. The range's last rows are left empty (their formats kept).
		"data.removeDuplicates": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly header: boolean
			readonly columns: readonly number[]
		}
		// The cells of one column (`range`) split into columns from `to` on, by delimiters or at fixed widths. Each
		// resulting column is read as typed ("general"), kept as text ("text") or left out ("skip"; the columns after it
		// close up); absent formats are "general". Writing over cells that hold data outside the source column is
		// refused (occupied) unless `replace`.
		"data.textToColumns": {
			readonly sheet: SheetId
			readonly range: SheetRange
			readonly to: { readonly row: number; readonly col: number }
			readonly split: SheetTextSplit
			readonly formats?: readonly SheetSplitFormat[]
			readonly replace?: boolean
		}
	}

	interface SheetQueryMap {
		// What data.removeDuplicates would remove: the duplicate rows and the rows that stay (header aside).
		"data.duplicates": {
			request: {
				readonly sheet: SheetId
				readonly range: SheetRange
				readonly header: boolean
				readonly columns: readonly number[]
			}
			result: SheetDuplicateCount | { readonly refused: SheetRefusal }
		}
	}
}

export interface SheetDuplicateCount {
	readonly duplicates: number
	readonly unique: number
}

// How a text is split: at any of `delimiters` (each character one; runs of them one when `consecutive`), text between
// `qualifier`s kept whole (a doubled qualifier inside is one); or at the character offsets `breaks` (ascending).
export type SheetTextSplit =
	| {
			readonly kind: "delimited"
			readonly delimiters: string
			readonly consecutive: boolean
			readonly qualifier: '"' | "'" | ""
	  }
	| { readonly kind: "fixed"; readonly breaks: readonly number[] }

export type SheetSplitFormat = "general" | "text" | "skip"

// The most columns one text splits into (the sheet's width).
export const MAX_SPLIT_COLUMNS = SHEET_MAX_COLS

// The text split as asked. A text without a delimiter (or shorter than the first break) is one field.
export function splitText(text: string, split: SheetTextSplit): string[] {
	if (split.kind === "fixed") {
		const fields: string[] = []
		let start = 0

		for (const at of split.breaks) {
			if (at <= start || at >= text.length) continue

			fields.push(text.slice(start, at))
			start = at
		}

		fields.push(text.slice(start))

		return fields
	}

	const { delimiters, consecutive, qualifier } = split
	const fields: string[] = []
	let field = ""
	// The field began with a qualifier: delimiters inside the qualified text are part of it.
	let quoted = false
	let inside = false
	// The previous character ended a field (a run of delimiters collapses after it when `consecutive`).
	let afterDelimiter = false

	for (let index = 0; index < text.length; index++) {
		const char = text.charAt(index)

		if (inside) {
			if (char === qualifier) {
				if (text.charAt(index + 1) === qualifier) {
					field += char
					index++
				} else inside = false
			} else field += char

			continue
		}

		if (qualifier !== "" && char === qualifier && field === "" && !quoted) {
			quoted = true
			inside = true
			afterDelimiter = false

			continue
		}

		if (delimiters.includes(char)) {
			if (consecutive && afterDelimiter) continue

			fields.push(field)
			field = ""
			quoted = false
			afterDelimiter = true

			continue
		}

		field += char
		afterDelimiter = false
	}

	if (!(consecutive && afterDelimiter && fields.length > 0)) fields.push(field)

	return fields
}

// A split field as cells.set reads input: "general" as typed, except that a leading "=" or "'" stays text (a split
// never makes a formula); "text" always text.
export function splitInput(field: string, format: SheetSplitFormat): string {
	if (field === "") return ""

	return format === "text" || field.startsWith("=") || field.startsWith("'") ? `'${field}` : field
}

// Which of `count` rows repeat an earlier one, by `key`: 1 marks a duplicate.
export function duplicateFlags(count: number, key: (item: number) => string): Uint8Array {
	const seen = new Set<string>()
	const flags = new Uint8Array(count)

	for (let item = 0; item < count; item++) {
		const value = key(item)

		if (seen.has(value)) flags[item] = 1
		else seen.add(value)
	}

	return flags
}

// Two shown values compare case aside, as Excel's Remove Duplicates compares them.
export function duplicateKeyPart(text: string): string {
	return text.toLowerCase()
}

// Separates a row's values in its key: no cell text holds it.
export const KEY_SEPARATOR = "\u0000"

// Why the command's range or columns cannot be taken, or null.
export function removeDuplicatesRefusal(range: SheetRange, columns: readonly number[]): SheetRefusal | null {
	if (!inGrid(range)) return { reason: "tooLarge" }

	if (columns.length === 0 || columns.some(col => !Number.isInteger(col) || col < range.startCol || col > range.endCol))
		return { reason: "unsupported", detail: "duplicateColumns" }

	return null
}

// Why a text to columns cannot run over `range` to `to`, or null: the source is one column.
export function textToColumnsRefusal(range: SheetRange, to: { readonly row: number; readonly col: number }): SheetRefusal | null {
	if (!inGrid(range) || !inGrid({ startRow: to.row, startCol: to.col, endRow: to.row, endCol: to.col })) return { reason: "tooLarge" }

	if (range.startCol !== range.endCol) return { reason: "unsupported", detail: "textToColumnsWidth" }

	return null
}

export function inGrid(range: SheetRange): boolean {
	return (
		Number.isInteger(range.startRow) &&
		Number.isInteger(range.endRow) &&
		Number.isInteger(range.startCol) &&
		Number.isInteger(range.endCol) &&
		range.startRow >= 0 &&
		range.startCol >= 0 &&
		range.startRow <= range.endRow &&
		range.startCol <= range.endCol &&
		range.endRow < SHEET_MAX_ROWS &&
		range.endCol < SHEET_MAX_COLS
	)
}
