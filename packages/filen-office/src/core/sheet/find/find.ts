import { maxOf, minOf } from "../../arrays"
import { sliceClock, type SliceClock } from "../../slicing"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetAbortSignal,
	type SheetCell,
	type SheetCommandOf,
	type SheetId,
	type SheetQueryRequest,
	type SheetQueryResult,
	type SheetRange
} from "../protocol"
import type { SheetChangeSink, SheetEditStep, SheetHandled, SheetReadContext } from "../registry"
import { findMatcher, type FindMatcher } from "./match"

// Find and Replace over a session's cells, whatever holds them (an xlsx document, a text file): the find query and
// the find.replace command. Cells are visited row by row (or, with "Search: By Columns", column by column) from the
// cell after `from`, through the scope's other sheets in tab order, and round to `from` itself, as Excel's "Find Next"
// goes. A workbook search covers the visible worksheets. Values are matched as the cells show them, formulas as they
// are typed, notes and threaded comments by their text; a format to match leaves out cells formatted otherwise;
// Replace works on what is typed (Excel's Replace looks in formulas only) and writes each changed cell as if it was
// typed again, as Excel does; with no text, a format's cells are typed over whole. Replace All is one step of the
// history.

declare module "../protocol" {
	interface SheetCommandMap {
		// Replaces `text` with `replacement` in what the cells hold as typed: in `cells` (triples sheet, row, col: the
		// match Replace stands on) or, when absent, in every match of the scope (Replace All). One undoable step.
		"find.replace": {
			readonly scope: { readonly sheet: SheetId } | "workbook"
			readonly text: string
			readonly replacement: string
			readonly matchCase: boolean
			readonly wholeCell: boolean
			readonly cells?: Uint32Array
			// Only these ranges of the scope's sheet (a selection of more than one cell), as the find query's `within`.
			readonly within?: readonly SheetRange[]
			// Only cells of this format (a key from the find.format query), as the find query's `format`. With it, an
			// empty `text` replaces what each of its cells holds, a format-only cell's nothing too.
			readonly format?: string
		}
	}
	interface SheetQueryMap {
		// Excel's "Choose Format From Cell": the cell's format as a key the find query and find.replace match by,
		// taken once (inserting cells or restyling that one later leaves it as it was); null when the cell is not
		// in a sheet that holds cells. Keys hold for the session.
		"find.format": { request: SheetCell; result: string | null }
	}
}

// Cells scanned between two looks at the slice clock and the abort signal.
const SCAN_ROWS = 2048

// A sheet's notes or threaded comments as a search reads them: their cells in row order (row * SHEET_MAX_COLS + col)
// and each cell's texts (a thread's comments, a note's one text).
export interface FindAnnotations {
	readonly cells: Float64Array
	readonly texts: readonly (readonly string[])[]
}

// One sheet's cells as a search reads them.
export interface FindSheet {
	// Visits the cells of `range` holding a value or a formula (with `formatted`, also those kept only for their
	// format), row by row; stops when `visit` answers true, and answers whether it did.
	scan(range: SheetRange, visit: (row: number, col: number) => boolean, formatted?: boolean): boolean
	// What the cell shows.
	shown(row: number, col: number): string
	// What editing the cell starts from; null when that is hidden (a protected sheet's hidden formula): such a cell
	// is matched by its value, and never replaced.
	typed(row: number, col: number): string | null
	// Whether an array formula or a data table fills the cell: it is found as any other, and never replaced alone.
	filled(row: number, col: number): boolean
	// The cell's format as a key: cells that look alike (font, fill, borders, alignment, number format) have equal keys.
	format(row: number, col: number): string
	// The sheet's notes or threaded comments; null for none (or when they do not read).
	annotations(kind: "notes" | "comments"): Promise<FindAnnotations | null>
	// The cell's text constant as typed (a quote prefix kept); null for a formula or its array's results, a
	// number, a hidden or an empty cell.
	text(row: number, col: number): string | null
}

// A document's sheets as a search reads them.
export interface FindDocument {
	// The sheets a workbook search covers, in tab order.
	searched(): readonly SheetId[]
	// A sheet, parsed when it is not yet; null for one that holds no cells to search.
	sheet(sheet: SheetId, context: SheetReadContext<unknown>): Promise<FindSheet | null>
	// Writes typed entries into one sheet as one step (cells.set).
	write(
		sheet: SheetId,
		cells: { readonly rows: Uint32Array; readonly cols: Uint16Array; readonly inputs: readonly string[] },
		changes: SheetChangeSink
	): Promise<SheetHandled> | SheetHandled
	// Puts `replacement` in place of [from, to) of a cell's text constant as typed (FindSheet.text) as one step: the
	// cell stays text, its format and its text's runs kept. Null when nothing changes.
	splice(
		sheet: SheetId,
		cell: { readonly row: number; readonly col: number; readonly from: number; readonly to: number; readonly replacement: string },
		changes: SheetChangeSink
	): Promise<SheetHandled> | SheetHandled
}

class Aborted extends Error {
	constructor() {
		super("The find was aborted")
	}
}

function checked(signal: SheetAbortSignal | undefined): void {
	if (signal?.aborted === true) throw new Aborted()
}

// The ranges a search walks in a sheet, in order, from `from` on: `from` itself first when `at`.
function after(from: { readonly row: number; readonly col: number }, at: boolean, byColumns: boolean): SheetRange[] {
	const ranges: SheetRange[] = []

	if (byColumns) {
		const startRow = at ? from.row : from.row + 1

		if (startRow < SHEET_MAX_ROWS) ranges.push({ startRow, startCol: from.col, endRow: SHEET_MAX_ROWS - 1, endCol: from.col })
		if (from.col + 1 < SHEET_MAX_COLS)
			ranges.push({ startRow: 0, startCol: from.col + 1, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 })

		return ranges
	}

	const startCol = at ? from.col : from.col + 1

	if (startCol < SHEET_MAX_COLS) ranges.push({ startRow: from.row, startCol, endRow: from.row, endCol: SHEET_MAX_COLS - 1 })
	if (from.row + 1 < SHEET_MAX_ROWS)
		ranges.push({ startRow: from.row + 1, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 })

	return ranges
}

// The ranges before `from` in a sheet, in order, and `from` itself last when `at`.
function before(from: { readonly row: number; readonly col: number }, at: boolean, byColumns: boolean): SheetRange[] {
	const ranges: SheetRange[] = []

	if (byColumns) {
		const endRow = at ? from.row : from.row - 1

		if (from.col > 0) ranges.push({ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: from.col - 1 })
		if (endRow >= 0) ranges.push({ startRow: 0, startCol: from.col, endRow, endCol: from.col })

		return ranges
	}

	const endCol = at ? from.col : from.col - 1

	if (from.row > 0) ranges.push({ startRow: 0, startCol: 0, endRow: from.row - 1, endCol: SHEET_MAX_COLS - 1 })
	if (endCol >= 0) ranges.push({ startRow: from.row, startCol: 0, endRow: from.row, endCol })

	return ranges
}

const WHOLE: SheetRange = { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: SHEET_MAX_COLS - 1 }

interface Walk {
	readonly sheet: SheetId
	readonly ranges: readonly SheetRange[]
}

// The sheets and ranges a search walks, in order: once round from `from`, which comes first ("at", "before") or last.
export function walks(
	document: FindDocument,
	scope: SheetQueryRequest<"find">["scope"],
	from: SheetCell | undefined,
	start: "after" | "at" | "before",
	byColumns = false
): Walk[] {
	const sheets = scope === "workbook" ? [...document.searched()] : [scope.sheet]

	if (from === undefined || !sheets.includes(from.sheet)) return sheets.map(sheet => ({ sheet, ranges: [WHOLE] }))

	const at = sheets.indexOf(from.sheet)
	const order = sheets.slice(at + 1).concat(sheets.slice(0, at))

	return [
		{ sheet: from.sheet, ranges: after(from, start !== "after", byColumns) },
		...order.map(sheet => ({ sheet, ranges: [WHOLE] })),
		{ sheet: from.sheet, ranges: before(from, start === "after", byColumns) }
	]
}

export interface FindVisit {
	readonly sheet: SheetId
	readonly row: number
	readonly col: number
	readonly cells: FindSheet
	// A note's or a thread's texts, when the walk reads annotations.
	readonly texts: readonly string[] | null
}

// What a walk visits, and in which order: the cells holding something (with `formatted`, those kept for their format
// too), or the cells with notes or threaded comments; by rows or by columns.
export interface WalkOptions {
	readonly within: readonly SheetRange[] | null
	readonly source: "cells" | "notes" | "comments"
	readonly formatted: boolean
	readonly byColumns: boolean
	// By columns, how many passing cells of one range are held and ordered: its first ones, or with `last` its last
	// ones. One more than the caller lists, for it to tell there are more.
	readonly keep: number
	readonly last: boolean
}

export const CELLS: WalkOptions = { within: null, source: "cells", formatted: false, byColumns: false, keep: 0, last: false }

// The `count` lowest keys added (with `last`, the highest), with their texts: a heap whose top is the one to drop
// first, so holding and ordering them costs nothing past `count`.
class KeptKeys {
	private readonly count: number
	private readonly sign: number
	// Keys as the heap orders them (negated with `last`): the greatest on top.
	private readonly heap: number[] = []
	private readonly texts: (readonly string[] | null)[] = []

	constructor(count: number, last: boolean) {
		this.count = count
		this.sign = last ? -1 : 1
	}

	get size(): number {
		return this.heap.length
	}

	add(key: number, texts: readonly string[] | null): void {
		const { heap } = this
		const value = key * this.sign

		if (heap.length < this.count) {
			let at = heap.length

			heap.push(value)
			this.texts.push(texts)

			while (at > 0) {
				const parent = (at - 1) >>> 1

				if ((heap[parent] ?? 0) >= value) break

				this.move(parent, at)
				at = parent
			}

			heap[at] = value
			this.texts[at] = texts

			return
		}

		if (heap.length === 0 || value >= (heap[0] ?? 0)) return

		let at = 0

		for (;;) {
			const left = at * 2 + 1

			if (left >= heap.length) break

			const right = left + 1
			const child = right < heap.length && (heap[right] ?? 0) > (heap[left] ?? 0) ? right : left

			if ((heap[child] ?? 0) <= value) break

			this.move(child, at)
			at = child
		}

		heap[at] = value
		this.texts[at] = texts
	}

	private move(from: number, to: number): void {
		this.heap[to] = this.heap[from] ?? 0
		this.texts[to] = this.texts[from] ?? null
	}

	// The keys held, lowest first, with their texts; empties the heap.
	drain(): { readonly keys: Float64Array; readonly texts: Map<number, readonly string[]> } {
		const keys = Float64Array.from(this.heap, value => value * this.sign).sort()
		const texts = new Map<number, readonly string[]>()

		for (let i = 0; i < this.heap.length; i++) {
			const held = this.texts[i]

			if (held !== null && held !== undefined) texts.set((this.heap[i] ?? 0) * this.sign, held)
		}

		this.heap.length = 0
		this.texts.length = 0

		return { keys, texts }
	}
}

// Visits the annotated cells of `range`, row by row, as FindSheet.scan visits cells.
function scanAnnotations(
	annotations: FindAnnotations,
	range: SheetRange,
	visit: (row: number, col: number, texts: readonly string[]) => boolean
): boolean {
	const { cells, texts } = annotations
	const first = range.startRow * SHEET_MAX_COLS
	let low = 0
	let high = cells.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((cells[middle] ?? 0) < first) low = middle + 1
		else high = middle
	}

	for (let i = low; i < cells.length; i++) {
		const key = cells[i] ?? 0
		const row = Math.floor(key / SHEET_MAX_COLS)
		const col = key - row * SHEET_MAX_COLS

		if (row > range.endRow) break
		if (col < range.startCol || col > range.endCol) continue
		if (visit(row, col, texts[i] ?? [])) return true
	}

	return false
}

function inside(ranges: readonly SheetRange[], row: number, col: number): boolean {
	for (const range of ranges)
		if (row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol) return true

	return false
}

// Where a search is held to: the selection's ranges of a sheet search, none (the whole scope) otherwise.
export function heldTo(scope: SheetQueryRequest<"find">["scope"], within: readonly SheetRange[] | undefined): readonly SheetRange[] | null {
	return scope === "workbook" || within === undefined || within.length === 0 ? null : within
}

// Visits every cell of the walks the options name, in order, that `test` passes, until `take` answers true; only
// cells of `within`, when given. By columns, each range's passing cells are gathered from its row-ordered scan (only
// the ones `keep` names) and ordered column by column. Long walks give the in-thread host a turn between row runs,
// and stop when aborted.
export async function walk(
	document: FindDocument,
	planned: readonly Walk[],
	context: SheetReadContext<unknown>,
	test: (cell: FindVisit) => boolean,
	take: (cell: FindVisit) => boolean,
	options: WalkOptions = CELLS
): Promise<void> {
	const { within, source, formatted, byColumns } = options
	// The passing cells of one range, by columns, keyed col * SHEET_MAX_ROWS + row.
	const gathered = byColumns ? new KeptKeys(options.keep, options.last) : null
	const clock: SliceClock | undefined = context.slicing === undefined ? undefined : sliceClock(context.slicing)
	// The rows and columns the ranges span: nothing outside them is read.
	const bounds: SheetRange | null =
		within === null
			? null
			: {
					startRow: minOf(within.map(range => range.startRow)),
					startCol: minOf(within.map(range => range.startCol)),
					endRow: maxOf(within.map(range => range.endRow)),
					endCol: maxOf(within.map(range => range.endCol))
				}

	for (const { sheet, ranges } of planned) {
		checked(context.signal)

		const cells = await document.sheet(sheet, context)

		if (cells === null) continue

		const annotations = source === "cells" ? null : await cells.annotations(source)

		if (source !== "cells" && annotations === null) continue

		const visit = (row: number, col: number, texts: readonly string[] | null): boolean => {
			if (within !== null && !inside(within, row, col)) return false

			const cell: FindVisit = { sheet, row, col, cells, texts }

			if (!test(cell)) return false

			if (gathered === null) return take(cell)

			gathered.add(col * SHEET_MAX_ROWS + row, texts)

			return false
		}

		for (const walked of ranges) {
			const range =
				bounds === null
					? walked
					: {
							startRow: Math.max(walked.startRow, bounds.startRow),
							startCol: Math.max(walked.startCol, bounds.startCol),
							endRow: Math.min(walked.endRow, bounds.endRow),
							endCol: Math.min(walked.endCol, bounds.endCol)
						}

			if (range.startCol > range.endCol || range.startRow > range.endRow) continue

			if (annotations !== null) {
				if (scanAnnotations(annotations, range, visit)) return
			} else {
				for (let startRow = range.startRow; startRow <= range.endRow; startRow += SCAN_ROWS) {
					const part = { ...range, startRow, endRow: Math.min(range.endRow, startRow + SCAN_ROWS - 1) }

					// A single row's range (the rest of `from`'s row) keeps its columns; whole rows span them all.
					if (cells.scan(part, (row, col) => visit(row, col, null), formatted)) return

					if (clock?.due === true) await clock.pause()

					checked(context.signal)
				}
			}

			if (gathered !== null && gathered.size > 0) {
				const { keys, texts } = gathered.drain()

				for (const key of keys) {
					const col = Math.floor(key / SHEET_MAX_ROWS)
					const row = key - col * SHEET_MAX_ROWS

					if (take({ sheet, row, col, cells, texts: texts.get(key) ?? null })) return
				}
			}
		}
	}
}

// Whether a cell matches: its text (or one of its annotation's texts) holds the pattern, and its format is the one
// asked. No pattern: the format alone.
function cellTest(
	matcher: FindMatcher | null,
	lookIn: SheetQueryRequest<"find">["lookIn"],
	format: string | null
): (cell: FindVisit) => boolean {
	return cell => {
		if (format !== null && cell.cells.format(cell.row, cell.col) !== format) return false
		if (matcher === null) return true
		if (cell.texts !== null) return cell.texts.some(text => matcher.test(text))

		return matcher.test(
			lookIn === "formulas"
				? (cell.cells.typed(cell.row, cell.col) ?? cell.cells.shown(cell.row, cell.col))
				: cell.cells.shown(cell.row, cell.col)
		)
	}
}

// The find.format query.
export async function findFormat(document: FindDocument, cell: SheetCell, context: SheetReadContext<unknown>): Promise<string | null> {
	if (cell.row >= SHEET_MAX_ROWS || cell.col >= SHEET_MAX_COLS) return null

	return (await document.sheet(cell.sheet, context))?.format(cell.row, cell.col) ?? null
}

// The find query.
export async function findCells(
	document: FindDocument,
	request: SheetQueryRequest<"find">,
	context: SheetReadContext<unknown>
): Promise<SheetQueryResult<"find">> {
	const version = context.version
	const matcher = findMatcher(request.text, request)
	const limit = Math.max(0, Math.floor(request.limit))
	const format = request.format ?? null

	if ((matcher === null && format === null) || limit === 0) return { cells: new Uint32Array(0), more: false, version }

	const start = request.start ?? "after"
	const byColumns = request.byColumns === true
	const planned = walks(document, request.scope, request.from, start, byColumns)
	const options: WalkOptions = {
		within: heldTo(request.scope, request.within),
		source: request.lookIn === "notes" || request.lookIn === "comments" ? request.lookIn : "cells",
		// A format alone finds the cells kept only for their format too, as Excel's does.
		formatted: matcher === null,
		byColumns,
		// One past the limit, listed by neither direction, tells there are more.
		keep: limit + 1,
		last: start === "before"
	}
	const test = cellTest(matcher, request.lookIn, format)

	if (start === "before") {
		// The whole walk, keeping the last `limit` matches in a ring.
		const ring = new Uint32Array(limit * 3)
		let count = 0

		await walk(
			document,
			planned,
			context,
			test,
			cell => {
				const at = (count % limit) * 3

				ring[at] = cell.sheet
				ring[at + 1] = cell.row
				ring[at + 2] = cell.col
				count++

				return false
			},
			options
		)

		if (count <= limit) return { cells: ring.slice(0, count * 3), more: false, version }

		const split = (count % limit) * 3
		const cells = new Uint32Array(limit * 3)

		cells.set(ring.subarray(split), 0)
		cells.set(ring.subarray(0, split), ring.length - split)

		return { cells, more: true, version }
	}

	const found: number[] = []
	let more = false

	await walk(
		document,
		planned,
		context,
		test,
		cell => {
			if (found.length === limit * 3) {
				more = true

				return true
			}

			found.push(cell.sheet, cell.row, cell.col)

			return false
		},
		options
	)

	return { cells: Uint32Array.from(found), more, version }
}

interface Replaced {
	readonly rows: number[]
	readonly cols: number[]
	readonly inputs: string[]
}

// What the cell is typed over with; null to leave it. No matcher (a format alone): the replacement whole.
function replaced(matcher: FindMatcher | null, cells: FindSheet, row: number, col: number, replacement: string): string | null {
	const typed = cells.typed(row, col)

	if (typed === null) return null

	const next = matcher === null ? replacement : matcher.replace(typed, replacement)

	return next === null || next === typed ? null : next
}

// Steps of several sheets as one: undone in reverse.
function together(steps: readonly SheetEditStep[]): SheetEditStep {
	return {
		bytes: steps.reduce((sum, step) => sum + step.bytes, 0),
		undo: async changes => {
			for (let i = steps.length - 1; i >= 0; i--) await steps[i]?.undo(changes)
		},
		redo: async changes => {
			for (const step of steps) await step.redo(changes)
		}
	}
}

// The find.replace command.
export async function replaceCells(
	document: FindDocument,
	command: SheetCommandOf<"find.replace">,
	context: SheetReadContext<unknown> & { readonly changes: SheetChangeSink }
): Promise<SheetHandled> {
	const matcher = findMatcher(command.text, command)
	const format = command.format ?? null

	if (matcher === null && format === null) return null
	const bySheet = new Map<SheetId, Replaced>()
	let count = 0
	let tooMany = false
	// Whether a cell the replacement would change was left to the array formula or data table filling it.
	let left = false
	const inputFor = (cells: FindSheet, row: number, col: number): string | null => {
		const next = replaced(matcher, cells, row, col, command.replacement)

		if (next === null || !cells.filled(row, col)) return next

		left = true

		return null
	}
	const take = (sheet: SheetId, row: number, col: number, input: string): void => {
		let entry = bySheet.get(sheet)

		if (entry === undefined) {
			entry = { rows: [], cols: [], inputs: [] }
			bySheet.set(sheet, entry)
		}

		entry.rows.push(row)
		entry.cols.push(col)
		entry.inputs.push(input)
		count++
	}

	const held = heldTo(command.scope, command.within)

	if (command.cells !== undefined) {
		const scoped = command.scope === "workbook" ? new Set(document.searched()) : new Set([command.scope.sheet])
		const read = new Map<SheetId, FindSheet | null>()

		for (let i = 0; i + 2 < command.cells.length; i += 3) {
			const sheet = command.cells[i] ?? 0
			const row = command.cells[i + 1] ?? 0
			const col = command.cells[i + 2] ?? 0

			if (!scoped.has(sheet) || row >= SHEET_MAX_ROWS || col >= SHEET_MAX_COLS) continue
			if (held !== null && !inside(held, row, col)) continue

			let cells = read.get(sheet)

			if (cells === undefined) {
				cells = await document.sheet(sheet, context)
				read.set(sheet, cells)
			}

			if (cells === null) continue

			let holds = false

			cells.scan(
				{ startRow: row, startCol: col, endRow: row, endCol: col },
				() => {
					holds = true

					return true
				},
				matcher === null
			)

			const next = holds && (format === null || cells.format(row, col) === format) ? inputFor(cells, row, col) : null

			if (next !== null) take(sheet, row, col, next)
		}
	} else {
		await walk(
			document,
			walks(document, command.scope, undefined, "after"),
			context,
			cell => format === null || cell.cells.format(cell.row, cell.col) === format,
			cell => {
				const next = inputFor(cell.cells, cell.row, cell.col)

				if (next === null) return false

				if (count === SHEET_MAX_EDIT_CELLS) {
					tooMany = true

					return true
				}

				take(cell.sheet, cell.row, cell.col, next)

				return false
			},
			{ ...CELLS, within: held, formatted: matcher === null }
		)
	}

	if (tooMany) return { refused: { reason: "tooLarge" } }
	// Nothing else to replace in: said, rather than done without a word.
	if (count === 0 && left) return { refused: { reason: "arrayFormula" } }

	const steps: SheetEditStep[] = []
	let written = 0

	for (const [sheet, entry] of bySheet) {
		const handled = await document.write(
			sheet,
			{ rows: Uint32Array.from(entry.rows), cols: Uint16Array.from(entry.cols), inputs: entry.inputs },
			context.changes
		)

		if (handled !== null && "refused" in handled) {
			// What earlier sheets took is taken back: the replace is one step or none.
			for (let i = steps.length - 1; i >= 0; i--) await steps[i]?.undo(context.changes)

			return handled
		}

		if (handled !== null) {
			steps.push(handled)
			written += entry.inputs.length
		}
	}

	return steps.length === 0 ? null : { ...together(steps), replaced: written }
}
