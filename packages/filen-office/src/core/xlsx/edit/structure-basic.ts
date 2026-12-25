import { partKey } from "../../opc/partNames"
import { Relationships } from "../../opc/relationships"
import { sliceClock, type SliceClock, type Slicing } from "../../slicing"
import {
	SHEET_MAX_COLS,
	SHEET_MAX_EDIT_CELLS,
	SHEET_MAX_ROWS,
	type SheetAxis,
	type SheetAxisSpan,
	type SheetId,
	type SheetRange,
	type SheetRefusal
} from "../../sheet/protocol"
import { reportNameLooks } from "../../sheet/cf/xlsx"
import { defaultColWidth } from "../../sheet/sizes/sizes"
import type { SheetChangeSink, SheetHandled } from "../../sheet/registry"
import type { AxisEdit } from "../../sheet/model/edits"
import { absoluteCell, sameSheet } from "../../sheet/refs/formulaRefs"
import { ChangeLog } from "../model/changes"
import { FormulaTable } from "../model/formulas"
import { BLOCK_ROWS, SheetStore, type CellWrite, type RowProperties } from "../model/store"
import { SheetStrings } from "../model/strings"
import { CellKind, FormulaKind, RowFlag, type XlsxSheetEntry, type XlsxSheetModel } from "../model/types"
import { XlsxSheet } from "../read/index"
import { preimage, type AxisShift } from "../refs/axis"
import { planRefEdit, type RefPlan } from "../refs/plan"
import { moveAxisSpans } from "../../sheet/axisSpans"
import { relationshipType } from "../write/index"
import type { XlsxDocument } from "./document"
import { StyleLimitError, appendXf, reportLogged, restoreEngineCells, restoringEngine } from "./format"
import { holdsLockedCell } from "./lockedCells"
import { documentHeadings } from "./structure-view"
import type { FormulaEngine, RecalculatedCell } from "../../sheet/formula/index"
import { CellLog, NO_SPILL_MARKS, rowState, type CellState, type ShownResult } from "./history"
import { SpanFold } from "./spanFold"

// Rows and columns inserted or deleted, and sheets added and renamed. Every construct that refers to cells moves
// through the references catalogue (refs/plan.ts), or the edit is refused with the construct that cannot move.

const SHEET_NAME = /^[^\\/?*[\]:]{1,31}$/

function locked(detail: string): { refused: SheetRefusal } {
	return { refused: { reason: "structureLocked", detail } }
}

export function engineSet(document: XlsxDocument, sheet: SheetId, cells: readonly { row: number; col: number }[]): void {
	const engine = document.engine
	const model = document.model(sheet)
	const index = document.engineIndex(sheet)

	if (engine === null || model === null || index < 0 || cells.length === 0) return

	document.restoredResults(
		document.guarded(() =>
			engine.set(
				index,
				cells.map(cell => document.engineCell(model, cell.row, cell.col))
			)
		)
	)
}

// The cells of the arrays running into an area whose cells an undo puts back, by what each spills over in the document or
// the engine, calculating it again with the area as the edit's inverse left it, has it spill over: those of the document,
// given to the engine with the area's (restoreEngineCells, which clears the rest), else values in the array's way.
export function spillsInto(document: XlsxDocument, sheet: SheetId, area: SheetRange): { row: number; col: number }[] {
	const engine = document.engine
	const store = document.model(sheet)?.store as SheetStore | undefined
	const cells: { row: number; col: number }[] = []

	if (engine === null || store === undefined) return cells

	for (const { row, col, size } of engine.spillsOf(document.engineIndex(sheet))) {
		const formula = store.formula(store.locate(row, col))
		const ref = formula < 0 ? null : store.formulas.ref(formula)
		const rows = ref === null ? 1 : ref.endRow - row + 1
		const cols = ref === null ? 1 : ref.endCol - col + 1
		const height = Math.max(rows, size.rows)
		const width = Math.max(cols, size.cols)

		if (row > area.endRow || row + height <= area.startRow || col > area.endCol || col + width <= area.startCol) continue

		for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) cells.push({ row: row + r, col: col + c })
	}

	return cells
}

// A sheet's cells whose formula a plan changed, at their positions after it.
export function planCellsOf(plan: Pick<RefPlan, "formulaCells">, sheet: SheetId): { row: number; col: number }[] {
	const pairs = plan.formulaCells.get(sheet) ?? []
	const cells: { row: number; col: number }[] = []

	for (let k = 0; k + 1 < pairs.length; k += 2) cells.push({ row: pairs[k] ?? 0, col: pairs[k + 1] ?? 0 })

	return cells
}

// The bounds of the cells `keep` takes.
export function cellBounds(
	cells: readonly { row: number; col: number }[],
	keep: (row: number, col: number) => boolean = () => true
): { startRow: number; startCol: number; endRow: number; endCol: number } | null {
	let startRow = Infinity
	let startCol = Infinity
	let endRow = -1
	let endCol = -1

	for (const { row, col } of cells) {
		if (!keep(row, col)) continue

		startRow = Math.min(startRow, row)
		endRow = Math.max(endRow, row)
		startCol = Math.min(startCol, col)
		endCol = Math.max(endCol, col)
	}

	return endRow < 0 ? null : { startRow, startCol, endRow, endCol }
}

// Whole rows or columns.
function linesOf(axis: SheetAxis, at: number, count: number): SheetRange {
	return axis === "rows"
		? { startRow: at, startCol: 0, endRow: at + count - 1, endCol: SHEET_MAX_COLS - 1 }
		: { startRow: 0, startCol: at, endRow: SHEET_MAX_ROWS - 1, endCol: at + count - 1 }
}

// Moves over several spans, in the order given (axisMoveOrder), as one step.
export function moveSpans(
	document: XlsxDocument,
	sheet: SheetId,
	axis: SheetAxis,
	type: "insert" | "delete",
	spans: readonly SheetAxisSpan[] | SheetRefusal,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const fold = new SpanFold(sheet)

	return moveAxisSpans(spans, changes, ({ at, count }) => moveAxis(document, sheet, axis, type, at, count, changes, slicing, fold))
}

// axis.insert and axis.delete of one span. `fold`: what the moves of one command keep together (moveSpans).
export async function moveAxis(
	document: XlsxDocument,
	sheet: SheetId,
	axis: SheetAxis,
	type: "insert" | "delete",
	at: number,
	count: number,
	changes: SheetChangeSink,
	slicing?: Slicing,
	fold = new SpanFold(sheet)
): Promise<SheetHandled> {
	const target = document.entry(sheet)
	const limit = axis === "rows" ? SHEET_MAX_ROWS : SHEET_MAX_COLS

	if (target === undefined || target.kind !== "worksheet") return locked("sheet")
	if (!Number.isInteger(at) || !Number.isInteger(count) || at < 0 || count <= 0 || at + count > limit)
		return { refused: { reason: "tooLarge" } }

	const action = type === "insert" ? (axis === "rows" ? "insertRows" : "insertColumns") : axis === "rows" ? "deleteRows" : "deleteColumns"
	const protection = document.protects(sheet, action)

	if (protection !== null) return { refused: protection }

	await document.readyAllSheets()

	if (!document.allReady) return locked("unreadSheet")

	// Whatever a protected sheet allows, only lines whose every cell is unlocked are deleted, as in Excel.
	if (type === "delete" && holdsLockedCell(document, sheet, linesOf(axis, at, count)))
		return { refused: { reason: "protectedSheet", detail: action } }

	// An engine an earlier edit dropped (a moved defined name, a failed recalculation) is built from the cells as
	// they stand, so this edit is what it recalculates.
	await document.engineBeforeRows(changes)

	const model = target.model as XlsxSheetModel
	const store = model.store as SheetStore

	// Excel will not push cells off the sheet (nor would an undo bring them back).
	if (type === "insert" && (axis === "rows" ? store.rowExtent : store.colExtent) + count > limit)
		return { refused: { reason: "tooLarge", detail: "cells" } }

	const edit: AxisShift = { type, axis, at, count }
	const index = document.engineIndex(sheet)
	const engine = document.engine
	const engineRefusal = engine === null || index < 0 ? null : engine.moveRefusal(index, edit)

	if (engineRefusal === "spill") return { refused: { reason: "arrayFormula", detail: "spill" } }
	if (engineRefusal === "tooLarge") return { refused: { reason: "tooLarge", detail: "engine" } }

	const place = fold.moves
	const planned = await planRefEdit(document.workbook, { kind: "axis", sheet, shift: edit }, place > 0)

	if (!planned.ok) return { refused: planned.refusal }

	// Nothing below may hold the plan: a move after the first keeps none of its formulas.
	const { apply, revert, headers } = planned.plan
	const lostFormulas: RefPlan["lostFormulas"] = place > 0 ? new Map() : planned.plan.lostFormulas
	const calculations = document.calculations

	const taken = fold.removed.length
	const range = linesOf(axis, at, count)
	// What the moves before this one recalculated in cells it takes: only the results shown need putting back.
	const gone = new CellLog()
	// Of a move after the first, only those of the cells it takes, which moving the rest back does not give: undone, the
	// command has the first's in the end.
	const marks = place === 0 ? document.spillMarks(sheet) : type === "delete" ? document.spillMarks(sheet, range) : NO_SPILL_MARKS
	const arrays: SheetRange[] = []

	fold.ranges.push(range)

	if (type === "delete")
		store.forEachCell(range, (row, col, slot) => {
			const formula = store.formula(slot)

			if (formula < 0 && store.kind(slot) === CellKind.EMPTY) return

			fold.removed.push({ row, col })

			if (formula < 0) return

			const before = fold.take(sheet, formula)

			if (before !== null && (before.shown !== undefined || document.state(sheet, row, col).shown !== undefined))
				gone.touch(sheet, row, col, () => before, true)

			const kind = store.formulas.kind(formula)

			if (kind === FormulaKind.ARRAY || kind === FormulaKind.DATA_TABLE) fold.removedArray = true
			if (kind === FormulaKind.ARRAY && document.spillsAt(store, slot, row, col))
				arrays.push({ ...(store.formulas.ref(formula) ?? range) })
		})

	let post = new CellLog()
	const inverse: AxisEdit = { type: type === "insert" ? "delete" : "insert", axis, at, count }
	// The defined names of one absolute cell before a deletion, by name and scope: one the deletion cuts is held by the
	// engine as that cell in every formula reading it, and its insert on undo gives those formulas no cell back.
	const nameKey = (name: { readonly name: string; readonly sheet: SheetId | null }): string =>
		`${name.name.toUpperCase()}\n${String(name.sheet)}`
	const cellNames = new Set(
		type === "delete" ? document.workbook.definedNames.filter(name => absoluteCell(name.formula) !== null).map(nameKey) : []
	)
	// The results shown for deleted formulas the file keeps none for, given back on undo.
	let deletedShown: ReadonlyMap<number, ShownResult> = new Map()
	const forward = (): void => {
		apply()
		document.nameCellsMoved()

		for (const ref of arrays) document.leaveArray(sheet, ref)

		deletedShown = document.shiftShown(sheet, edit)
		document.structureChanged()
	}
	// The engine live when the edit is made or redone, its index of the sheet then: one built since the edit (none
	// there was then, or it was dropped) is moved too, or it would keep the rows the workbook no longer has.
	const liveEngine = (): { engine: FormulaEngine; index: number } | null => {
		const live = document.engine
		const at = document.engineIndex(sheet)

		return live === null || at < 0 ? null : { engine: live, index: at }
	}
	const engineForward = async (clock: SliceClock | undefined): Promise<RecalculatedCell[]> => {
		const live = liveEngine()

		if (live === null) return []

		const results = await document.guardedSliced(() =>
			type === "insert"
				? live.engine.insertSliced(live.index, axis, at, count, clock)
				: live.engine.removeSliced(live.index, axis, at, count, clock)
		)

		// The headers the plan writes for new table columns, to the engine empty cells: a formula over them reads them too.
		if (headers.length === 0 || document.engine !== live.engine) return results

		const written = headers.map(({ row, col }) => document.engineCell(model, row, col))

		return [...results, ...document.guarded(() => live.engine.set(live.index, written))]
	}
	// The cells whose formula the move changed, as reported.
	const changed: [SheetId, SheetRange][] = []

	for (const [formulaSheet] of planned.plan.formulaCells) {
		// On the edited sheet, cells past `at` are in the moved region, which `moved` invalidates.
		const bounds = cellBounds(
			planCellsOf(planned.plan, formulaSheet),
			(row, col) => formulaSheet !== sheet || (axis === "rows" ? row : col) < at
		)

		if (bounds !== null) changed.push([formulaSheet, bounds])
	}

	const report = (sink: SheetChangeSink): void => {
		for (const [contentSheet, bounds] of changed) sink.content(contentSheet, bounds)

		reportLogged(post, sink, "content")
		sink.moved(sheet, axis, at, type === "insert" ? count : -count)
		sink.layout(sheet)
	}

	const clockOf = (): SliceClock | undefined => (slicing === undefined ? undefined : sliceClock(slicing))
	const turn = async (clock: SliceClock | undefined): Promise<void> => {
		if (clock?.due === true) await clock.pause()
	}
	// Before the engine's own move, one indivisible call: a turn whatever the slice holds, so it runs in a task of its
	// own and our work around it never shares one with it.
	const turnBeforeEngine = async (clock: SliceClock | undefined): Promise<void> => {
		if (clock !== undefined && liveEngine() !== null) await clock.pause()
	}
	const clock = clockOf()

	let bytes = planned.plan.bytes + (fold.removed.length - taken) * 16 + gone.bytes + marks.bytes

	await turn(clock)
	forward()

	if (place > 0) bytes += fold.formulas(document, planned.plan.foldedFormulas, edit)

	// The names of one cell the deletion cut (upper case): undone, the formulas reading them are given again, the
	// engine having left them #REF! where it spelled the cell.
	if (cellNames.size > 0)
		for (const name of document.workbook.definedNames)
			if (cellNames.has(nameKey(name)) && absoluteCell(name.formula) === null) fold.cutCellNames.add(name.name.toUpperCase())

	const inherited = type === "insert" ? await inheritFormat(document, sheet, model, axis, at, count, post, clock) : null

	await document.loadTables()
	await turnBeforeEngine(clock)
	await document.applySliced(await engineForward(clock), post, changes, clock)
	document.positionalCellsMoved(sheet, post, changes)
	await sealSliced(document, post, clock)

	fold.logged(post)

	if (place > 0) {
		reportLogged(post, changes, "content")

		const { left, bytes: results } = fold.results(post)

		post = left
		bytes += results
	}

	bytes += post.bytes + deletedShown.size * 48 + (inherited?.bytes ?? 0)
	fold.moves++
	report(changes)

	const restoreFolded = async (which: "before" | "after", sink: SheetChangeSink, clock: SliceClock | undefined): Promise<void> => {
		const log = fold.resultLog(document)

		await document.restoreLogSliced(log, which, clock)
		reportLogged(log, sink, "content")
	}

	return {
		bytes,
		undo: async sink => {
			const clock = clockOf()

			if (place > 0 && place === fold.moves - 1) await restoreFolded("before", sink, clock)

			await document.restoreLogSliced(post, "before", clock)
			inherited?.revert()
			revert()

			if (place === 1) fold.revertFormulas(document)

			document.nameCellsMoved()
			document.shiftShown(sheet, inverse)
			document.restoreShown(sheet, deletedShown)

			if (place === 0) document.restoreSpillMarks(sheet, marks)
			else document.addSpillMarks(sheet, marks)

			await document.restoreLogSliced(gone, "before", clock)
			document.structureChanged()
			await document.loadTables()
			await turn(clock)

			// The engine now live: one built since a deletion holds no record of it, and is dropped (inserting).
			const live = liveEngine()

			if (clock !== undefined && live !== null) await clock.pause()

			if (live !== null) {
				document.restoredResults(
					await document.guardedSliced(() =>
						// The edit's undo, so told: a deletion's puts back the defined names it cut.
						type === "insert"
							? live.engine.removeSliced(live.index, axis, at, count, clock, true)
							: live.engine.insertSliced(live.index, axis, at, count, clock, true)
					)
				)

				// The rows or columns of every move are back: what the engine cannot give back by itself, as the workbook has
				// it before the command.
				if (type === "delete" && place === 0) {
					const { removed, cutCellNames } = fold
					const restored = [...removed, ...fold.ranges.flatMap(area => spillsInto(document, sheet, area))]
					// With `cleared`, evaluation is held (restoringEngine).
					const give = async (cleared?: Set<string>): Promise<void> => {
						await restoreEngineCells(document, sheet, restored, clock, cleared)

						// A deletion's #REF! does not come back with the rows: the engine gets those formulas again, where
						// they were before the edit.
						for (const [formulaSheet] of lostFormulas) {
							const cells = planCellsOf({ formulaCells: lostFormulas }, formulaSheet)

							engineSet(
								document,
								formulaSheet,
								formulaSheet === sheet
									? cells.map(cell =>
											axis === "rows"
												? { row: preimage(cell.row, edit), col: cell.col }
												: { row: cell.row, col: preimage(cell.col, edit) }
										)
									: cells
							)
						}

						for (const [formulaSheet, cells] of fold.lost(document)) engineSet(document, formulaSheet, cells)

						// The cells, the names and the results shown are back: each formula reading a cut name of one cell
						// reads that cell again (nameCellsMoved spelled it so).
						for (const [formulaSheet, cells] of document.cellsNaming(document.namesReading(cutCellNames)))
							engineSet(document, formulaSheet, cells)
					}

					// Of two dynamic arrays in each other's way the one calculated first spills: with any, each part is calculated
					// before the next, so one put back takes its cells again first. Else what reads them is recalculated once.
					if (fold.removedArray || document.engine?.hasSpills === true) await give()
					else if (restored.length > 0 || lostFormulas.size > 0 || fold.moves > 1 || cutCellNames.size > 0)
						await restoringEngine(document, clock, give)
				}

				if (place === 0) {
					document.positionalCellsMoved(sheet, null, sink)

					// Undoing a deletion puts the sheet's cells back as they were. The formulas of several moves were put back together,
					// after the engine told what some of the moves gave them.
					if (type === "delete" || fold.moves > 1) document.snapshotRestored(sheet, calculations, type === "delete")
				}
			}

			report(sink)
		},
		redo: async sink => {
			const clock = clockOf()

			await turn(clock)
			forward()

			const last = place === fold.moves - 1

			if (last && place > 0) fold.applyFormulas(document)

			await inherited?.apply(clock)
			await document.loadTables()
			await turnBeforeEngine(clock)

			const results = await engineForward(clock)

			await document.restoreLogSliced(post, "after", clock)

			if (last && place > 0) await restoreFolded("after", sink, clock)

			document.restoredResults(results)

			// (As undone.)
			if (last && place > 0) document.snapshotRestored(sheet, calculations, false)
			if (last) document.positionalCellsMoved(sheet, null, sink)

			report(sink)
		}
	}
}

// What an insert takes from its neighbour besides cells: the axis format, put again on redo, taken back on undo
// before the plan's revert.
interface InheritedFormat {
	readonly bytes: number
	apply(clock: SliceClock | undefined): Promise<void>
	revert(): void
}

// Cells written to the store at once.
const INHERIT_BATCH = 1024

// Excel's Insert Options default: inserted rows (columns) take the format of the row above (column to the left), of
// the one below (to the right) at the sheet's first. The axis format is copied, and a cell of the neighbour whose
// format differs from what an empty cell of the new line shows gets an empty cell of that format in each new line;
// values, heights, widths and hidden state stay. Past the edit's cell limit only the axis format is copied. Called
// after the plan's shift; the cells go into `log`.
async function inheritFormat(
	document: XlsxDocument,
	sheet: SheetId,
	model: XlsxSheetModel,
	axis: SheetAxis,
	at: number,
	count: number,
	log: CellLog,
	clock: SliceClock | undefined
): Promise<InheritedFormat | null> {
	const store = model.store as SheetStore
	const rows = axis === "rows"
	const source = at > 0 ? at - 1 : at + count
	const end = at + count

	if (source >= (rows ? SHEET_MAX_ROWS : SHEET_MAX_COLS)) return null

	const pause = async (): Promise<void> => {
		if (clock?.due === true) await clock.pause()
	}
	let budget = SHEET_MAX_EDIT_CELLS
	let bytes = 0
	let apply: (clock: SliceClock | undefined) => Promise<void> = () => Promise.resolve()
	let revert = (): void => undefined

	if (rows) {
		const state = rowState(store, source)

		if ((state.flags & RowFlag.CUSTOM_FORMAT) !== 0 && state.style >= 0 && count <= budget) {
			const style = state.style

			budget -= count
			bytes += count * 16
			apply = async clock => {
				for (let from = at; from < end; from += BLOCK_ROWS) {
					const batch: RowProperties[] = []

					for (let row = from; row < Math.min(end, from + BLOCK_ROWS); row++)
						batch.push({ row, height: Number.NaN, style, flags: RowFlag.CUSTOM_FORMAT })

					store.setRows(batch)

					if (clock?.due === true) await clock.pause()
				}

				document.workbook.changes.sheetRows(sheet)
			}
		}
	} else {
		const shifted = model.cols
		const range = shifted.find(entry => source >= entry.first && source <= entry.last)

		// An insert inside a column range widens it: the new columns have its format already.
		if (range !== undefined && range.style >= 0 && !shifted.some(entry => entry.first < end && entry.last >= at)) {
			const next = [
				...shifted,
				{ first: at, last: end - 1, width: defaultColWidth(model.format, document.digitPx), style: range.style, flags: 0 }
			].sort((a, b) => a.first - b.first)

			bytes += 64
			apply = () => {
				model.cols = next
				document.workbook.changes.sheetSection(sheet, "cols")

				return Promise.resolve()
			}
			revert = () => {
				model.cols = shifted
			}
		}
	}

	await apply(clock)

	// The neighbour's cells whose format the new lines would not show: (position across, format) pairs.
	const copied: number[] = []
	let fits = true

	store.forEachCell(
		rows
			? { startRow: source, startCol: 0, endRow: source, endCol: SHEET_MAX_COLS - 1 }
			: { startRow: 0, startCol: source, endRow: SHEET_MAX_ROWS - 1, endCol: source },
		(row, col, slot) => {
			if (!fits) return

			const style = store.style(slot)

			if (style === (rows ? document.startingStyle(model, at, col) : document.startingStyle(model, row, at))) return

			copied.push(rows ? col : row, style)
			fits = (copied.length / 2) * count <= budget
		}
	)

	if (!fits || copied.length === 0) return { bytes, apply, revert }

	// A default-format cell without content is no cell: a record of its own stands for it.
	let plain = -1

	const base = document.workbook.styles.cellXfs[0]

	if (base !== undefined && copied.some((value, k) => k % 2 === 1 && value === 0)) {
		try {
			plain = appendXf(document, { ...base }, true)
		} catch (error) {
			if (!(error instanceof StyleLimitError)) throw error
		}
	}

	const pending: CellWrite[] = []
	const flush = async (): Promise<void> => {
		store.setCells(pending)
		pending.length = 0
		document.workbook.changes.sheetRows(sheet)
		await pause()
	}

	for (let line = at; line < end; line++) {
		for (let k = 0; k + 1 < copied.length; k += 2) {
			const style = copied[k + 1] === 0 ? plain : (copied[k + 1] ?? -1)
			const row = rows ? line : (copied[k] ?? 0)
			const col = rows ? (copied[k] ?? 0) : line

			// A cell the plan wrote there (a new table column's header) keeps its own.
			if (style < 0 || store.locate(row, col) >= 0) continue

			const state = document.state(sheet, row, col)

			log.touch(sheet, row, col, () => state, true)
			pending.push({ row, col, kind: CellKind.EMPTY, value: 0, style, formula: -1, origin: -1 })

			if (pending.length >= INHERIT_BATCH) await flush()
		}
	}

	if (pending.length > 0) await flush()

	return { bytes, apply, revert }
}

// Seals a log's entries in parts, yielding between them once the clock's slice is up.
async function sealSliced(document: XlsxDocument, log: CellLog, clock: SliceClock | undefined): Promise<void> {
	const state = (s: SheetId, r: number, c: number): CellState => document.state(s, r, c)

	for (let from = 0; ; from += SEAL_PART) {
		log.seal(state, from, Math.min(log.size, from + SEAL_PART))

		if (from + SEAL_PART >= log.size) break
		if (clock?.due === true) await clock.pause()
	}
}

// Log entries sealed between two looks at the slice clock.
const SEAL_PART = 4096

// --- Sheets ---

// Excel's rules for a sheet name: 1-31 characters, none of \ / ? * [ ] :, no apostrophe first or last, not
// "History" (reserved), unique whatever the case.
export function sheetNameRefusal(document: XlsxDocument, name: string, except: SheetId | null): SheetRefusal | null {
	if (!SHEET_NAME.test(name) || name.startsWith("'") || name.endsWith("'") || name.toUpperCase() === "HISTORY")
		return { reason: "sheetName", detail: "invalid" }

	if (document.workbook.sheets.some(entry => entry.id !== except && sameSheet(entry.name, name)))
		return { reason: "sheetName", detail: "taken" }

	return null
}

export function newSheetPart(document: XlsxDocument): string {
	const changes = document.workbook.changes
	// A deleted sheet's part too: the change log holds it as removed.
	const taken = new Set([...document.workbook.sheets.map(entry => entry.part), ...changes.parts.keys()].map(partKey))

	for (let n = 1; ; n++) {
		const name = `xl/worksheets/sheet${String(n)}.xml`

		// Nor a name a sheet added and taken away again had: its relationships' ids are retired with it.
		if (!taken.has(name) && !document.workbook.opc.has(name) && !(changes instanceof ChangeLog && changes.hadName(name))) return name
	}
}

export function relativeTarget(from: string, part: string): string {
	const directory = from.slice(0, from.lastIndexOf("/") + 1)

	return part.startsWith(directory) ? part.slice(directory.length) : `/${part}`
}

// A call of SHEET or SHEETS, or a 3-D span (Jan:Mar!A1, 'Jan:My Mar'!A1). Text, not tokens: a needless match costs a
// build, never a result.
const READS_SHEET_ORDER = /\bSHEETS?\s*\(|:[\p{L}\p{N}_.\u0080-\uffff]+!|'(?:[^':]|'')+:(?:[^':]|'')+'!/iu

// Whether a formula may read the sheets by their order or count, which a sheet added, copied, moved or deleted changes.
function readsSheetOrder(document: XlsxDocument): boolean {
	const workbook = document.workbook

	if (workbook.definedNames.some(defined => READS_SHEET_ORDER.test(defined.formula))) return true

	for (const entry of workbook.sheets) {
		const formulas = entry.model?.store.formulas

		if (formulas === undefined) continue

		// A shared formula's text is its master's.
		for (let id = 0; id < formulas.length; id++) if (READS_SHEET_ORDER.test(formulas.text(id))) return true
	}

	return false
}

// Before an edit of the sheets' order or count: the engine built from the cells as they stand when none is live, only
// where a formula reads that order. One built after the edit keeps those formulas' stored results. `build`
// (SheetReadContext.engine) builds it with what that shows sent as a change of its own, for an edit the session may yet
// refuse; an edit's own changes then go with it.
export async function engineBeforeOrder(document: XlsxDocument, changes: SheetChangeSink, build?: () => Promise<void>): Promise<void> {
	if (document.engine !== null || !readsSheetOrder(document)) return

	await build?.().catch(() => undefined)
	await document.engineBeforeRows(changes)
}

// sheet.add: an empty worksheet at `index` (after the last by default), named as asked or "SheetN".
export async function addSheet(
	document: XlsxDocument,
	requested: string | undefined,
	index: number | undefined,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const workbook = document.workbook
	const sheets = workbook.sheets
	const clockOf = (): SliceClock | undefined => (slicing === undefined ? undefined : sliceClock(slicing))
	let name = requested

	if (name === undefined) {
		const taken = new Set(sheets.map(entry => entry.name.toUpperCase()))
		let n = sheets.length + 1

		while (taken.has(`SHEET${String(n)}`)) n++

		name = `Sheet${String(n)}`
	}

	const refusal = sheetNameRefusal(document, name, null)

	if (refusal !== null) return { refused: refusal }

	const at = index === undefined ? sheets.length : Math.max(0, Math.min(sheets.length, Math.floor(index)))

	if (sheets.length >= workbook.limits.maxSheets) return { refused: { reason: "tooLarge" } }

	// A sheet put between others: what refers to sheets by their position must allow the order to change (local
	// names follow their sheet by id; a 3-D reference takes the new sheet in, as in Excel).
	if (at < sheets.length) {
		const lock = await orderLock(document)

		if (lock !== null) return { refused: lock }
	}

	await document.readyAllSheets()
	await engineBeforeOrder(document, changes)
	await workbook.parts.relationships(workbook.workbookPart)

	const part = newSheetPart(document)
	const relationship = workbook.changes.addRelationship(workbook.workbookPart, {
		type: relationshipType(workbook.strict, "worksheet"),
		target: relativeTarget(workbook.workbookPart, part)
	})
	const id = workbook.allocateSheetId()
	const model = new XlsxSheet({
		id,
		part,
		store: new SheetStore([], new SheetStrings(), new FormulaTable()),
		sections: [],
		relationships: new Relationships([]),
		rootStart: 0,
		rootOpenEnd: 0,
		rootEnd: 0,
		prefix: "",
		utf16: false
	})
	// An OpenDocument spreadsheet's headers are the document's: the new sheet shows them as the others do.
	const headings = documentHeadings(document)

	if (headings !== undefined) model.view = { ...model.view, headings }

	const entry: XlsxSheetEntry = {
		id,
		name,
		state: "visible",
		kind: "worksheet",
		sheetId: sheets.reduce((highest, sheet) => Math.max(highest, sheet.sheetId), 0) + 1,
		relationshipId: relationship.id,
		part,
		model
	}
	const activeBefore = workbook.activeTab
	const activeAfter = at <= activeBefore && at < sheets.length ? activeBefore + 1 : activeBefore
	// What INDIRECT recalculates, naming the new sheet by name: its results (logged), taken back by the undo. An add
	// made without an engine logs nothing: undone under one built since, what that recalculates is stored.
	const log = new CellLog()
	let logged = false
	const added = async (sink: SheetChangeSink): Promise<void> => {
		sheets.splice(at, 0, entry)
		workbook.activeTab = activeAfter
		workbook.changes.workbookSection("sheets")

		if (activeAfter !== activeBefore) workbook.changes.workbookSection("bookViews")

		// Into the live engine where the workbook's order has it (3-D spans across it read it).
		if (document.engine !== null) {
			const clock = clockOf()
			const results = await document.insertEngineSheet(id, clock)

			if (logged) {
				await document.restoreLogSliced(log, "after", clock)
				document.restoredResults(results ?? [])
			} else if (results !== null) {
				await document.applySliced(results, log, sink, clock)
				await sealSliced(document, log, clock)
				logged = true
			}

			reportLogged(log, sink, "content")
		}

		sink.sheets()
		reportNameLooks(document, sink)
	}

	await added(changes)

	return {
		bytes: 512,
		undo: async sink => {
			const position = sheets.indexOf(entry)

			if (position >= 0) sheets.splice(position, 1)

			workbook.activeTab = activeBefore
			workbook.changes.removeRelationship(workbook.workbookPart, relationship.id)

			const clock = clockOf()

			// Out of the live engine in place, wherever it holds it (one built since the sheet was added too); what that
			// recalculates is the log's to give back.
			const results = await document.removeEngineSheet(id, clock)

			if (logged) {
				await document.restoreLogSliced(log, "before", clock)
				document.restoredResults(results ?? [])
			} else await document.applySliced(results ?? [], null, sink, clock)

			reportLogged(log, sink, "content")
			sink.sheets()
			reportNameLooks(document, sink)
		},
		redo: async sink => {
			workbook.changes.readdRelationship(workbook.workbookPart, relationship)
			await added(sink)
		}
	}
}

// Why the order of the sheets cannot change, or null: the catalogue's refusal of a move, which reads everything
// that refers to sheets by position.
export async function orderLock(document: XlsxDocument): Promise<SheetRefusal | null> {
	await document.readyAllSheets()

	if (!document.allReady) return { reason: "structureLocked", detail: "unreadSheet" }

	const first = document.workbook.sheets[0]

	if (first === undefined) return null

	const probe = await planRefEdit(document.workbook, { kind: "moveSheet", sheet: first.id, to: 0 })

	return probe.ok ? null : probe.refusal
}

// sheet.rename: the name, and every formula, defined name and part that names the sheet.
export async function renameSheet(
	document: XlsxDocument,
	sheet: SheetId,
	name: string,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const target = document.entry(sheet)

	if (target === undefined) return { refused: { reason: "sheetName", detail: "missing" } }
	if (target.name === name) return null

	const refusal = sheetNameRefusal(document, name, sheet)

	if (refusal !== null) return { refused: refusal }

	await document.readyAllSheets()

	if (!document.allReady) return locked("unreadSheet")

	const planned = await planRefEdit(document.workbook, { kind: "renameSheet", sheet, name })

	if (!planned.ok) return { refused: planned.refusal }

	const plan = planned.plan
	const workbook = document.workbook
	const from = target.name
	// What INDIRECT recalculates, naming sheets by name: its results (logged), put back by undo and redo. A rename made
	// without an engine logs nothing: undone under one built since, what that recalculates is stored, a redo logs it.
	const log = new CellLog()
	let logged = false
	const apply = async (which: "before" | "after", sink: SheetChangeSink): Promise<void> => {
		const clock = slicing === undefined ? undefined : sliceClock(slicing)

		if (which === "after") plan.apply()
		else plan.revert()

		target.name = which === "after" ? name : from
		// The names of one cell are spelled with the sheet's name in the formulas the engine is given from here on.
		document.nameCellsMoved()
		workbook.changes.workbookSection("sheets")
		document.structureChanged()

		const engine = document.engine
		const index = document.engineIndex(sheet)

		if (engine !== null && index >= 0) {
			const results = await document.guardedSliced(() => engine.renameSheetSliced(index, target.name, clock))

			if (!logged && document.engine === engine) {
				await document.applySliced(results, which === "after" ? log : null, sink, clock)

				if (which === "after") {
					await sealSliced(document, log, clock)
					logged = true
				}

				return finish(sink)
			}

			await document.restoreLogSliced(log, which, clock)
			document.restoredResults(results)
		} else if (logged) await document.restoreLogSliced(log, which, clock)

		finish(sink)
	}
	const finish = (sink: SheetChangeSink): void => {
		if (logged) {
			reportLogged(log, sink, "content")
		}

		for (const [formulaSheet] of plan.formulaCells) {
			const bounds = cellBounds(planCellsOf(plan, formulaSheet))

			if (bounds !== null) sink.content(formulaSheet, bounds)
		}

		sink.sheets()
		reportNameLooks(document, sink)
	}

	await apply("after", changes)

	return { bytes: plan.bytes, undo: sink => apply("before", sink), redo: sink => apply("after", sink) }
}
