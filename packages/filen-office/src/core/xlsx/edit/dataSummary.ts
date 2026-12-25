import { advancedFilterRefusal } from "../../sheet/data/advancedFilter"
import { consolidate, consolidateRefusal, type ConsolidateSource, type ConsolidateValue } from "../../sheet/data/consolidate"
import type { FilterCell } from "../../sheet/filter/criteria"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetCommandOf,
	type SheetId,
	type SheetRange
} from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../../sheet/registry"
import { SortType } from "../../sheet/sort/order"
import type { Slicing } from "../../slicing"
import type { SheetStore } from "../model/store"
import type { XlsxSheetModel } from "../model/types"
import { setCells } from "./cells"
import { holdsData } from "./dataTools"
import type { XlsxDocument } from "./document"
import { advancedFilterInPlace, advancedRows, readCell } from "./filter"

// Consolidate and Advanced Filter over a workbook. Both read cells as a filter does (a formula's result, a date's
// serial) and write values as en-US entries: numbers, booleans and errors as such, everything else as text, as one undo
// step. Advanced Filter's copy keeps each cell's format; shown in place, it filters as filter.ts keeps it.

function cellAt(document: XlsxDocument, model: XlsxSheetModel, row: number, col: number): FilterCell {
	return readCell(document, model, row, col, (model.store as SheetStore).locate(row, col), true)
}

// A value as a canonical (en-US) entry.
function entryOf(value: number | string | boolean | null): string {
	if (value === null) return ""
	if (typeof value === "number") return String(value)
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE"

	return value === "" ? "" : `'${value}`
}

function cellEntry(cell: FilterCell): string {
	switch (cell.type) {
		case SortType.NUMBER:
			return entryOf(cell.number)
		case SortType.BOOLEAN:
			return entryOf(cell.number !== 0)
		case SortType.BLANK:
			return ""
		case SortType.ERROR:
			return cell.text
		default:
			return entryOf(cell.text)
	}
}

interface Block {
	readonly rows: number[]
	readonly cols: number[]
	readonly inputs: string[]
	readonly styles: number[]
}

// A cell to write: its entry, and the format it takes (-1 for the one typing implies).
interface Cell {
	readonly input: string
	readonly style: number
}

// `block` written from `to` on: refused where it would write over data (unless `replace`) or past the grid.
async function writeBlock(
	document: XlsxDocument,
	sheet: SheetId,
	to: { readonly row: number; readonly col: number },
	block: readonly (readonly Cell[])[],
	replace: boolean,
	changes: SheetChangeSink,
	slicing: Slicing | undefined
): Promise<SheetHandled> {
	const model = await document.ready(sheet, slicing)
	const store = model.store as SheetStore
	const out: Block = { rows: [], cols: [], inputs: [], styles: [] }
	let occupied = false

	for (let r = 0; r < block.length; r++) {
		const line = block[r] ?? []

		for (let c = 0; c < line.length; c++) {
			const row = to.row + r
			const col = to.col + c

			if (row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) return { refused: { reason: "tooLarge" } }

			const cell = line[c]
			const input = cell?.input ?? ""

			if (holdsData(store, row, col)) occupied = true
			else if (input === "") continue

			out.rows.push(row)
			out.cols.push(col)
			out.inputs.push(input)
			out.styles.push(input === "" ? -1 : (cell?.style ?? -1))
		}
	}

	if (out.inputs.length === 0) return null
	if (out.inputs.length > SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }
	if (occupied && !replace) return { refused: { reason: "occupied" } }

	return setCells(
		document,
		sheet,
		{
			rows: Uint32Array.from(out.rows),
			cols: Uint16Array.from(out.cols),
			inputs: out.inputs,
			styles: Int32Array.from(out.styles),
			canonical: new Uint8Array(out.inputs.length).fill(1),
			// Text is quoted, so what is not keeps its kind in a Text-format cell copied with its format.
			literal: Uint8Array.from(out.styles, style => (style < 0 ? 0 : 1))
		},
		changes,
		undefined,
		slicing
	)
}

function overlaps(a: SheetRange, b: SheetRange): boolean {
	return a.startRow <= b.endRow && b.startRow <= a.endRow && a.startCol <= b.endCol && b.startCol <= a.endCol
}

async function consolidateCells(
	document: XlsxDocument,
	command: SheetCommandOf<"data.consolidate">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const refusal = consolidateRefusal(command)

	if (refusal !== null) return { refused: refusal }

	const sources: ConsolidateSource[] = []

	for (const { sheet, range } of command.sources) {
		if (document.entry(sheet)?.kind !== "worksheet") return { refused: { reason: "unsupported", detail: "consolidate" } }

		const model = await document.ready(sheet, slicing)

		sources.push({
			rows: range.endRow - range.startRow + 1,
			cols: range.endCol - range.startCol + 1,
			value: (row, col): ConsolidateValue => {
				const cell = cellAt(document, model, range.startRow + row, range.startCol + col)

				return cell.type === SortType.BLANK ? null : cell.type === SortType.NUMBER ? cell.number : cell.text
			},
			label: (row, col) => document.cellView(sheet, range.startRow + row, range.startCol + col).text
		})
	}

	const result = consolidate(sources, command.fn, command.topRow, command.leftColumn)
	const height = result.length
	const width = result.reduce((most, line) => Math.max(most, line.length), 0)

	if (height === 0 || width === 0) return null

	const target: SheetRange = {
		startRow: command.to.row,
		startCol: command.to.col,
		endRow: command.to.row + height - 1,
		endCol: command.to.col + width - 1
	}

	if (command.sources.some(source => source.sheet === command.sheet && overlaps(source.range, target)))
		return { refused: { reason: "unsupported", detail: "consolidateOverlap" } }

	const handled = await writeBlock(
		document,
		command.sheet,
		command.to,
		result.map(line => line.map(value => ({ input: entryOf(value), style: -1 }))),
		command.replace === true,
		changes,
		slicing
	)

	if (handled !== null && !("refused" in handled))
		changes.select(command.sheet, { activeRow: target.startRow, activeCol: target.startCol, ranges: [target] })

	return handled
}

async function advancedFilter(
	document: XlsxDocument,
	command: SheetCommandOf<"filter.advanced">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const refusal = advancedFilterRefusal(command)

	if (refusal !== null) return { refused: refusal }

	const { sheet, range, unique, copyTo } = command
	const model = await document.ready(sheet, slicing)
	const store = model.store as SheetStore
	const last = Math.min(range.endRow, store.rowExtent - 1)
	const pass = await advancedRows(document, model, range, last, command.criteria, unique, slicing)

	if ("reason" in pass) return { refused: pass }
	if (copyTo === undefined) return advancedFilterInPlace(document, model, range, pass, command.criteria, unique, changes)

	const passing: number[] = []

	pass.forEach((passes, index) => {
		if (passes === 1) passing.push(range.startRow + 1 + index)
	})

	const width = range.endCol - range.startCol + 1
	const target: SheetRange = {
		startRow: copyTo.row,
		startCol: copyTo.col,
		endRow: copyTo.row + passing.length,
		endCol: copyTo.col + width - 1
	}

	if (overlaps(target, range)) return { refused: { reason: "unsupported", detail: "advancedFilterOverlap" } }

	// Values with their cells' formats, as Excel copies them: a date stays a date, a percentage a percentage.
	const block: Cell[][] = []

	for (const row of [range.startRow, ...passing]) {
		const line: Cell[] = []

		for (let col = range.startCol; col <= range.endCol; col++) {
			const slot = store.locate(row, col)

			line.push({ input: cellEntry(cellAt(document, model, row, col)), style: slot < 0 ? -1 : store.style(slot) })
		}

		block.push(line)
	}

	const handled = await writeBlock(document, sheet, copyTo, block, command.replace === true, changes, slicing)

	if (handled !== null && !("refused" in handled))
		changes.select(sheet, { activeRow: target.startRow, activeCol: target.startCol, ranges: [target] })

	return handled
}

export const dataSummaryFeature = defineSheetFeature<XlsxDocument>({
	id: "dataSummary",
	commands: {
		"data.consolidate": {
			info: { write: true },
			run: (context, command) => consolidateCells(context.doc, command, context.changes, context.slicing)
		},
		"filter.advanced": {
			info: { write: true },
			run: (context, command) => advancedFilter(context.doc, command, context.changes, context.slicing)
		}
	}
})
