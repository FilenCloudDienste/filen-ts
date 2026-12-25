import type { SheetCommandOf, SheetQueryRequest, SheetQueryResult, SheetRange } from "../protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../registry"
import { withSegment } from "../sort/text"
import { TEXT_SHEET, type TextSheetDocument } from "../text"
import {
	KEY_SEPARATOR,
	MAX_SPLIT_COLUMNS,
	duplicateFlags,
	duplicateKeyPart,
	removeDuplicatesRefusal,
	splitText,
	textToColumnsRefusal
} from "./tools"

// Remove Duplicates and Text to Columns over a text file (CSV, TSV): its fields as the file holds them. A split field
// is stored as it is (a text file holds no types); a skipped column is left out.

interface DuplicatePlan {
	readonly first: number
	readonly last: number
	readonly flags: Uint8Array
}

function duplicatePlan(document: TextSheetDocument, request: SheetQueryRequest<"data.duplicates">): DuplicatePlan {
	const { range, header, columns } = request
	const table = document.rows
	const first = range.startRow + (header ? 1 : 0)
	const last = Math.min(range.endRow, table.length - 1)
	const count = Math.max(0, last - first + 1)
	const flags = duplicateFlags(count, item => {
		const row = table[first + item] ?? []

		return columns.map(col => duplicateKeyPart(row[col] ?? "")).join(KEY_SEPARATOR)
	})

	return { first, last, flags }
}

function countDuplicates(document: TextSheetDocument, request: SheetQueryRequest<"data.duplicates">): SheetQueryResult<"data.duplicates"> {
	const refusal = removeDuplicatesRefusal(request.range, request.columns)

	if (refusal !== null) return { refused: refusal }

	const { flags } = duplicatePlan(document, request)
	let duplicates = 0

	for (const flag of flags) duplicates += flag

	return { duplicates, unique: flags.length - duplicates }
}

// Rows rewritten as an undoable step: `after` replaces `rows`' current fields. The table takes copies: later edits
// change its rows in place. A smaller `rowCount` ends the file there; every row past it must be in `rows`, in ascending
// order, so an undo puts it back.
function rewriteRows(
	document: TextSheetDocument,
	rows: readonly number[],
	after: readonly string[][],
	span: SheetRange,
	changes: SheetChangeSink,
	rowCount = document.rows.length
): SheetHandled {
	const before = rows.map(row => document.rows[row] ?? [])
	const rowCountBefore = document.rows.length
	const apply = (values: readonly string[][], count: number, sink: SheetChangeSink): void => {
		const { width } = document
		const { length } = document.rows

		rows.forEach((row, index) => {
			document.rows[row] = (values[index] ?? []).slice()
		})

		if (document.rows.length > count) document.rows.length = count

		document.reshaped()
		sink.content(TEXT_SHEET, span)

		if (document.width !== width || document.rows.length !== length) sink.layout(TEXT_SHEET)
	}

	apply(after, rowCount, changes)

	let bytes = 64

	for (const row of after) for (const text of row) bytes += 16 + text.length * 2
	for (const row of before) bytes += 16 + row.length * 8

	return { bytes, undo: sink => apply(before, rowCountBefore, sink), redo: sink => apply(after, rowCount, sink) }
}

export function removeTextDuplicates(
	document: TextSheetDocument,
	command: SheetCommandOf<"data.removeDuplicates">,
	changes: SheetChangeSink
): SheetHandled {
	const refusal = removeDuplicatesRefusal(command.range, command.columns)

	if (refusal !== null) return { refused: refusal }

	const { first, last, flags } = duplicatePlan(document, command)

	if (!flags.includes(1)) return null

	const { startCol, endCol } = command.range
	const table = document.rows
	const kept: number[] = []

	for (let item = 0; item < flags.length; item++) if (flags[item] === 0) kept.push(first + item)

	const rows: number[] = []
	const after: string[][] = []

	for (let row = first; row <= last; row++) {
		const source = kept[row - first]
		const old = table[row] ?? []

		if (source === row) continue

		rows.push(row)
		after.push(withSegment(old, source === undefined ? [] : (table[source] ?? []), startCol, endCol))
	}

	// A row left without text at the end of the file would be written as an empty record: the removed ones go with it.
	let rowCount = table.length

	if (last === rowCount - 1)
		while (rowCount > first + kept.length && after[after.length - 1 - (table.length - rowCount)]?.every(text => text === "") === true)
			rowCount--

	return rewriteRows(document, rows, after, { startRow: first, endRow: last, startCol, endCol }, changes, rowCount)
}

export function textToColumnsText(
	document: TextSheetDocument,
	command: SheetCommandOf<"data.textToColumns">,
	changes: SheetChangeSink
): SheetHandled {
	const { range, to, split, formats = [], replace = false } = command
	const refusal = textToColumnsRefusal(range, to)

	if (refusal !== null) return { refused: refusal }

	const table = document.rows
	const source = range.startCol
	const last = Math.min(range.endRow, table.length - 1)
	const rows: number[] = []
	const after: string[][] = []
	let occupied = false
	let width = 0

	for (let row = range.startRow; row <= last; row++) {
		const text = table[row]?.[source] ?? ""

		if (text === "") continue

		const fields = splitText(text, split)
		const kept = fields.filter((_, index) => formats[index] !== "skip")
		const target = to.row + (row - range.startRow)

		// A destination row past the file's end is not one of its rows.
		if (to.col + kept.length > MAX_SPLIT_COLUMNS) return { refused: { reason: "tooLarge" } }
		if (target >= table.length) return { refused: { reason: "tooLarge", detail: "pastEnd" } }

		const old = table[target] ?? []
		const next = old.slice()

		for (let index = 0; index < kept.length; index++) {
			const col = to.col + index

			if (!(target === row && col === source) && (old[col] ?? "") !== "") occupied = true

			while (next.length <= col) next.push("")

			next[col] = kept[index] ?? ""
		}

		while (next.length > old.length && next[next.length - 1] === "") next.pop()

		width = Math.max(width, kept.length)
		rows.push(target)
		after.push(next)
	}

	if (rows.length === 0) return null
	if (occupied && !replace) return { refused: { reason: "occupied" } }

	return rewriteRows(
		document,
		rows,
		after,
		{ startRow: to.row, endRow: to.row + (last - range.startRow), startCol: to.col, endCol: to.col + Math.max(0, width - 1) },
		changes
	)
}

export const textDataToolsFeature = defineSheetFeature<TextSheetDocument>({
	id: "dataTools",
	commands: {
		"data.removeDuplicates": {
			info: { write: true },
			run: (context, command) => removeTextDuplicates(context.doc, command, context.changes)
		},
		"data.textToColumns": {
			info: { write: true },
			run: (context, command) => textToColumnsText(context.doc, command, context.changes)
		}
	},
	queries: {
		"data.duplicates": { run: (context, request) => countDuplicates(context.doc, request) }
	}
})
