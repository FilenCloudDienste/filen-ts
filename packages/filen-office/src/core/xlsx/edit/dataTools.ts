import {
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCommandOf,
	type SheetId,
	type SheetQueryRequest,
	type SheetQueryResult,
	type SheetRange
} from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetEditStep, type SheetHandled } from "../../sheet/registry"
import {
	KEY_SEPARATOR,
	duplicateFlags,
	duplicateKeyPart,
	removeDuplicatesRefusal,
	splitInput,
	splitText,
	textToColumnsRefusal
} from "../../sheet/data/tools"
import type { Slicing } from "../../slicing"
import { deleteNotes } from "../comments/edit"
import { annotationStore } from "../comments/store"
import { linksOf, removeLinks } from "../hyperlinks/edit"
import type { SheetStore } from "../model/store"
import { CellKind, type XlsxSheetModel } from "../model/types"
import { intersects } from "../refs/moveRefs"
import { deleteThreadsIn } from "../threaded/edit"
import { clearCells, setCells } from "./cells"
import type { XlsxDocument } from "./document"
import { movableLines, reorderLines } from "./sort"

// Remove Duplicates and Text to Columns over a workbook. Removing duplicates reorders the range's visible rows as a
// sort does (sort.ts: formulas move as copies, formats, notes and links along, and what cannot move is refused), the
// kept rows first in their order and the duplicates after them, whose contents are then cleared with the notes,
// threaded comments and hyperlinks that moved along with them: one undo step.
// Text to columns writes the split fields as typed entries (cells.set), each column read as asked.

// A row's key: its values in `columns` as the cells show them, case aside.
function rowKey(document: XlsxDocument, sheet: SheetId, row: number, columns: readonly number[]): string {
	let key = ""

	for (let k = 0; k < columns.length; k++) {
		if (k > 0) key += KEY_SEPARATOR

		key += duplicateKeyPart(document.cellView(sheet, row, columns[k] ?? 0).text)
	}

	return key
}

async function countDuplicates(
	document: XlsxDocument,
	request: SheetQueryRequest<"data.duplicates">,
	slicing: Slicing | undefined
): Promise<SheetQueryResult<"data.duplicates">> {
	const refusal = removeDuplicatesRefusal(request.range, request.columns)

	if (refusal !== null) return { refused: refusal }

	const model = await document.ready(request.sheet, slicing)
	const { firstLine, visible } = movableLines(model, request.range, true, request.header)
	const flags = duplicateFlags(visible.length, item => rowKey(document, request.sheet, firstLine + (visible[item] ?? 0), request.columns))
	let duplicates = 0

	for (const flag of flags) duplicates += flag

	return { duplicates, unique: flags.length - duplicates }
}

// Consecutive rows as ranges over the columns.
function rowRanges(rows: readonly number[], startCol: number, endCol: number): SheetRange[] {
	const sorted = rows.slice().sort((a, b) => a - b)
	const ranges: SheetRange[] = []

	for (const row of sorted) {
		const last = ranges[ranges.length - 1]

		if (last !== undefined && last.endRow + 1 === row) ranges[ranges.length - 1] = { ...last, endRow: row }
		else ranges.push({ startRow: row, endRow: row, startCol, endCol })
	}

	return ranges
}

export async function removeDuplicates(
	document: XlsxDocument,
	command: SheetCommandOf<"data.removeDuplicates">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const { sheet, range, header, columns } = command
	const refusal = removeDuplicatesRefusal(range, columns)

	if (refusal !== null) return { refused: refusal }

	// The rows the duplicates end up on, emptied once moved there.
	const emptied: number[] = []
	const moved = await reorderLines(
		document,
		{ sheet, range, rows: true, header, caseSensitive: false },
		lines => {
			const flags = duplicateFlags(lines.count, item => rowKey(document, sheet, lines.line(item), columns))
			const order: number[] = []

			for (let item = 0; item < lines.count; item++) if (flags[item] === 0) order.push(item)

			for (let place = order.length; place < lines.count; place++) emptied.push(lines.line(place))

			for (let item = 0; item < lines.count; item++) if (flags[item] === 1) order.push(item)

			return order
		},
		null,
		changes,
		slicing
	)

	if (moved !== null && "refused" in moved) return moved
	if (emptied.length === 0) return moved

	const steps: SheetEditStep[] = moved === null ? [] : [moved]
	const ranges = rowRanges(emptied, range.startCol, range.endCol)

	for (const run of [
		() => clearCells(document, sheet, ranges, "contents", changes, slicing),
		() => dropAnnotations(document, sheet, ranges, changes, steps)
	]) {
		const handled = await run()

		if (handled === null) continue

		if ("refused" in handled) {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(changes)

			return handled
		}

		steps.push(handled)
	}

	return combine(steps)
}

function combine(steps: readonly SheetEditStep[]): SheetHandled {
	if (steps.length <= 1) return steps[0] ?? null

	return {
		bytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		undo: async sink => {
			for (let k = steps.length - 1; k >= 0; k--) await steps[k]?.undo(sink)
		},
		redo: async sink => {
			for (const step of steps) await step.redo(sink)
		}
	}
}

function within(ranges: readonly SheetRange[], row: number, col: number): boolean {
	return ranges.some(range => row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol)
}

// The threaded comments, notes and hyperlinks over `ranges` removed, each removal pushed to `steps`: null when done,
// or why one was refused (the steps it took kept for the caller to undo).
async function dropAnnotations(
	document: XlsxDocument,
	sheet: SheetId,
	ranges: readonly SheetRange[],
	changes: SheetChangeSink,
	steps: SheetEditStep[]
): Promise<SheetHandled> {
	const store = annotationStore(document.workbook)

	await store.load(document, sheet)

	// A comments part that did not read may hold notes in `ranges`: refused rather than left on emptied cells.
	const failure = store.parts(sheet).comments === null ? null : store.failure(sheet, "notes")

	if (failure !== null) return { refused: { reason: "notesUnavailable", detail: failure } }

	// The threads go with their placeholder notes, in one pass over each part.
	const threads = await deleteThreadsIn(document, sheet, ranges, changes)

	if (threads !== null && "refused" in threads) return threads
	if (threads !== null) steps.push(threads)

	let noted = false

	for (const note of store.commentsOf(sheet)?.notes.values() ?? []) if (within(ranges, note.row, note.col)) noted = true

	if (noted) {
		const handled = await deleteNotes(document, sheet, ranges, changes)

		if (handled !== null && "refused" in handled) return handled
		if (handled !== null) steps.push(handled)
	}

	const model = document.model(sheet)
	const links = model === null ? null : linksOf(document.workbook, model)

	if (links === null || !(links === undefined || links.links.some(link => ranges.some(range => intersects(link.range, range)))))
		return null

	return removeLinks(document, sheet, ranges, changes)
}

// What a cell is split from: a text as it is, anything else as the cell shows it.
function sourceText(document: XlsxDocument, model: XlsxSheetModel, row: number, col: number, slot: number): string {
	const store = model.store as SheetStore
	const kind = store.kind(slot)

	if (store.formula(slot) < 0 && (kind === CellKind.SHARED_STRING || kind === CellKind.INLINE_STRING))
		return document.stringOf(model, kind, store.value(slot))

	return document.cellView(model.id, row, col).text
}

// Whether the cell holds a value or a formula (one showing "" included).
export function holdsData(store: SheetStore, row: number, col: number): boolean {
	const slot = store.locate(row, col)

	return slot >= 0 && (store.kind(slot) !== CellKind.EMPTY || store.formula(slot) >= 0)
}

export async function textToColumns(
	document: XlsxDocument,
	command: SheetCommandOf<"data.textToColumns">,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const { sheet, range, to, split, formats = [], replace = false } = command
	const refusal = textToColumnsRefusal(range, to)

	if (refusal !== null) return { refused: refusal }

	const model = await document.ready(sheet, slicing)
	const store = model.store as SheetStore
	const source = range.startCol
	const last = Math.min(range.endRow, store.rowExtent - 1)
	const rows: number[] = []
	const cols: number[] = []
	const inputs: string[] = []
	let occupied = false

	for (let row = range.startRow; row <= last; row++) {
		const slot = store.locate(row, source)

		if (slot < 0) continue

		const text = sourceText(document, model, row, source, slot)

		if (text === "") continue

		const target = to.row + (row - range.startRow)
		let col = to.col

		if (target >= SHEET_MAX_ROWS) return { refused: { reason: "tooLarge" } }

		const fields = splitText(text, split)

		for (let index = 0; index < fields.length; index++) {
			const format = formats[index] ?? "general"

			if (format === "skip") continue
			if (col >= SHEET_MAX_COLS) return { refused: { reason: "tooLarge" } }
			if (!(target === row && col === source) && holdsData(store, target, col)) occupied = true

			rows.push(target)
			cols.push(col)
			inputs.push(splitInput(fields[index] ?? "", format))
			col++
		}
	}

	if (inputs.length === 0) return null
	if (occupied && !replace) return { refused: { reason: "occupied" } }

	return setCells(document, sheet, { rows: Uint32Array.from(rows), cols: Uint16Array.from(cols), inputs }, changes, undefined, slicing)
}

export const dataToolsFeature = defineSheetFeature<XlsxDocument>({
	id: "dataTools",
	commands: {
		"data.removeDuplicates": {
			info: { write: true },
			run: (context, command) => removeDuplicates(context.doc, command, context.changes, context.slicing)
		},
		"data.textToColumns": {
			info: { write: true },
			run: (context, command) => textToColumns(context.doc, command, context.changes, context.slicing)
		}
	},
	queries: {
		"data.duplicates": { run: (context, request) => countDuplicates(context.doc, request, context.slicing) }
	}
})
