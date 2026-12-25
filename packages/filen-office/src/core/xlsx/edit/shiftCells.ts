import { SHEET_MAX_COLS, SHEET_MAX_EDIT_CELLS, SHEET_MAX_ROWS, type SheetAxis, type SheetId, type SheetRange } from "../../sheet/protocol"
import { defineSheetFeature, type SheetChangeSink, type SheetHandled } from "../../sheet/registry"
import { sliceClock, type SliceClock, type Slicing } from "../../slicing"
import { appendAll } from "../../arrays"
import type { EngineCell, RecalculatedCell } from "../../sheet/formula/index"
import type { CellWrite, SheetStore } from "../model/store"
import { CellKind, type XlsxDefinedName, type XlsxSheetModel, type XlsxSourceCell } from "../model/types"
import { inBand, meetsMoved, shiftCell, splits, type AxisShift } from "../refs/axis"
import { planRefEdit } from "../refs/plan"
import type { XlsxDocument } from "./document"
import { reportLogged, restoreEngineCells, restoringEngine } from "./format"
import { CellLog, StoreSnapshot, cellKeyOf, type CellState } from "./history"
import { arrayRefs } from "./legacyArrays"
import { changedNames, rebuildEngine } from "./sheets"
import { cellBounds, moveAxis, planCellsOf, spillsInto } from "./structure-basic"

// Excel's Insert and Delete of cells (support.microsoft.com, "Insert or delete cells, rows, and columns"): cells
// inserted with the cells there shifted down or right, or deleted with the cells after them shifted up or left.
// What refers to the cells follows them through the references catalogue (refs/plan.ts, its band rules), or the
// edit is refused with the construct that cannot.

// "cells.shift" is declared with the text files' own handler (core/sheet/shift/text.ts), which keeps the text path
// free of the workbook's modules.

// What a step holds beyond its plan, logs and snapshots.
const STEP_BYTES = 512

// The array formulas a shift moves or cuts through.
interface ShiftedArrays {
	// The cells of those moved and those cut through, by cellKeyOf of where they lie after the shift; `emptied`: one cut
	// through that spilled over more than its own cell.
	readonly anchors: ReadonlyMap<number, { readonly row: number; readonly col: number; readonly cut: boolean; readonly emptied: boolean }>
	// What those not moved whole spilled, where it lies before the shift, to be emptied.
	readonly results: readonly { readonly row: number; readonly col: number }[]
}

// What the deletion of an array's own cell leaves of its results goes with it, as deleting its row takes it; a dynamic
// array cut through spills again from its own cell, none of its old results in its way. One the engine holds at the
// file's results keeps them. Under manual calculation the sheet still shows what one the engine has blocked since spilled
// before: emptied too.
function shiftedArrays(document: XlsxDocument, sheet: SheetId, shift: AxisShift): ShiftedArrays {
	const anchors = new Map<number, { row: number; col: number; cut: boolean; emptied: boolean }>()
	const results: { row: number; col: number }[] = []
	const engine = document.engine
	const index = document.engineIndex(sheet)

	if (engine === null || index < 0) return { anchors, results }

	for (const { row, col, size } of engine.spillsOf(index)) {
		const range = { startRow: row, startCol: col, endRow: row + size.rows - 1, endCol: col + size.cols - 1 }

		if (!meetsMoved(range, shift)) continue

		const anchor = shiftCell(row, col, shift)

		if (anchor !== null) {
			const split = shift.axis === "rows" ? splits(row, range.endRow, shift) : splits(col, range.endCol, shift)
			const cut = (split || !inBand(range, shift)) && !engine.heldAt(index, row, col)

			if (cut || anchor.row !== row || anchor.col !== col)
				anchors.set(cellKeyOf(anchor.row, anchor.col), { ...anchor, cut, emptied: cut && size.rows * size.cols > 1 })
			if (!cut) continue
		}

		appendAll(results, engine.spilledPast(index, row, col, { rows: 1, cols: 1 }))
	}

	const model = document.model(sheet)

	if (document.holdsResults && model !== null) {
		const store = model.store as SheetStore
		const known = new Set(results.map(({ row, col }) => cellKeyOf(row, col)))

		for (const range of arrayRefs(model)) {
			const { startRow: row, startCol: col, endRow, endCol } = range

			if (!meetsMoved(range, shift) || !document.spillsAt(store, store.locate(row, col), row, col) || engine.heldAt(index, row, col))
				continue

			const split = shift.axis === "rows" ? splits(row, endRow, shift) : splits(col, endCol, shift)

			// Moved whole, it takes them along.
			if (shiftCell(row, col, shift) !== null && inBand(range, shift) && !split) continue

			store.forEachCell(range, (r, c, slot) => {
				if (store.kind(slot) === CellKind.EMPTY || store.formula(slot) >= 0 || known.has(cellKeyOf(r, c))) return
				if (document.writtenAt(sheet, r, c) || !engine.keepsSpilled(index, { row, col }, r, c)) return

				known.add(cellKeyOf(r, c))
				results.push({ row: r, col: c })
			})
		}
	}

	return { anchors, results }
}

export async function shiftCells(
	document: XlsxDocument,
	sheet: SheetId,
	range: SheetRange,
	type: "insert" | "delete",
	axis: SheetAxis,
	changes: SheetChangeSink,
	slicing?: Slicing
): Promise<SheetHandled> {
	const target = document.entry(sheet)

	if (target === undefined || target.kind !== "worksheet") return { refused: { reason: "structureLocked", detail: "sheet" } }

	const { startRow, startCol, endRow, endCol } = range

	if (
		![startRow, startCol, endRow, endCol].every(Number.isInteger) ||
		startRow < 0 ||
		startCol < 0 ||
		startRow > endRow ||
		startCol > endCol ||
		endRow >= SHEET_MAX_ROWS ||
		endCol >= SHEET_MAX_COLS
	)
		return { refused: { reason: "tooLarge" } }

	const rows = axis === "rows"
	const at = rows ? startRow : startCol
	const count = rows ? endRow - startRow + 1 : endCol - startCol + 1
	const band = rows ? { start: startCol, end: endCol } : { start: startRow, end: endRow }
	const limit = rows ? SHEET_MAX_ROWS : SHEET_MAX_COLS

	// Every column (row) of the sheet: whole rows (columns), as Excel inserts or deletes them.
	if (band.start === 0 && band.end === (rows ? SHEET_MAX_COLS : SHEET_MAX_ROWS) - 1)
		return moveAxis(document, sheet, axis, type, at, count, changes, slicing)

	await document.readyAllSheets(slicing)

	if (!document.allReady) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	const model = target.model

	if (model === null) return { refused: { reason: "structureLocked", detail: "unreadSheet" } }

	// A protected sheet allows inserting and deleting whole rows and columns alone (§18.3.1.85).
	if (model.protection !== null) return { refused: { reason: "protectedSheet", detail: `${type}Cells` } }

	const store = model.store as SheetStore
	const shift: AxisShift = { type, axis, at, count, band }
	const cross = (lo: number, hi: number): SheetRange =>
		rows
			? { startRow: lo, startCol: band.start, endRow: hi, endCol: band.end }
			: { startRow: band.start, startCol: lo, endRow: band.end, endCol: hi }

	// Excel will not push cells off the sheet (nor would an undo bring them back).
	if (type === "insert") {
		let pushed = false

		store.forEachCell(cross(limit - count, limit - 1), () => {
			pushed = true
		})

		if (pushed) return { refused: { reason: "tooLarge", detail: "cells" } }
	}

	// The band's cells from `at` on: each one's place, and where it goes unless deleted. As many as one edit writes.
	const moved: { readonly write: CellWrite; readonly source: XlsxSourceCell | null }[] = []
	const vacated: number[] = []
	// Results the session shows for deleted formula cells the file keeps none for, given back on undo.
	const shown: { readonly row: number; readonly col: number; readonly state: CellState }[] = []
	let deletedStrings = 0
	let visited = 0

	store.forEachCell(cross(at, limit - 1), (row, col, slot) => {
		if (++visited > SHEET_MAX_EDIT_CELLS) return

		const index = rows ? row : col

		vacated.push(row, col)

		if (type === "delete" && index < at + count) {
			const state = document.state(sheet, row, col)

			if (store.kind(slot) === CellKind.SHARED_STRING) deletedStrings++
			if (state.shown !== undefined) shown.push({ row, col, state })

			return
		}

		const next = type === "insert" ? index + count : index - count

		moved.push({
			write: {
				row: rows ? next : row,
				col: rows ? col : next,
				kind: store.kind(slot),
				value: store.value(slot),
				style: store.style(slot),
				formula: store.formula(slot),
				origin: -1
			},
			// A cell holding markup the model does not carries it along (the source of the row it lands in is not its own).
			source: store.carriesMarkup(slot) ? store.sourceCell(slot, model.part) : null
		})
	})

	if (visited > SHEET_MAX_EDIT_CELLS) return { refused: { reason: "tooLarge" } }

	// An engine an earlier edit dropped is built from the cells as they stand, so this edit is what it recalculates.
	await document.engineBeforeRows(changes)

	const planned = await planRefEdit(document.workbook, { kind: "axis", sheet, shift })

	if (!planned.ok) return { refused: planned.refusal }

	const plan = planned.plan
	const workbook = document.workbook
	const shared = workbook.sharedStrings

	// Every position written: the cells' old places emptied, their new ones filled, the added table columns' headers.
	const writes = new Map<number, CellWrite>()

	for (let k = 0; k + 1 < vacated.length; k += 2) {
		const row = vacated[k] ?? 0
		const col = vacated[k + 1] ?? 0

		writes.set(cellKeyOf(row, col), { row, col, kind: CellKind.EMPTY, value: 0, style: 0, formula: -1, origin: -1 })
	}

	for (const { write, source } of moved)
		writes.set(cellKeyOf(write.row, write.col), source === null ? write : { ...write, origin: store.carry(source) })

	const arrays = shiftedArrays(document, sheet, shift)
	// Results the engine alone holds (left for Calculate Now under manual calculation): emptied there, where they lie
	// and where the shift puts them, or they stay in the way of their own array.
	const pending: { readonly row: number; readonly col: number }[] = []

	for (const { row, col } of arrays.results) {
		const slot = store.locate(row, col)
		const at = shiftCell(row, col, shift)

		if (slot < 0) {
			pending.push({ row, col })

			if (at !== null) pending.push(at)
		}

		if (slot < 0 || at === null) continue
		if (store.kind(slot) === CellKind.SHARED_STRING) deletedStrings++

		writes.set(cellKeyOf(at.row, at.col), {
			...at,
			kind: CellKind.EMPTY,
			value: 0,
			style: store.style(slot),
			formula: -1,
			origin: -1
		})
	}

	for (const header of plan.headers) {
		const source = store.locate(header.row, header.styleFrom)
		let index = shared.find(header.name)

		if (index < 0) index = shared.append(header.name)

		writes.set(cellKeyOf(header.row, header.col), {
			row: header.row,
			col: header.col,
			kind: CellKind.SHARED_STRING,
			value: index,
			style: source < 0 ? 0 : store.style(source),
			formula: -1,
			origin: -1
		})
	}

	const references = plan.headers.length - deletedStrings
	const cells = [...writes.values()]
	const region = cellBounds(cells)
	// What the engine gets, per sheet, as (row, col) pairs: every written position, and every cell whose formula
	// changed (on the edited sheet, those not written already).
	const engineCells = new Map<SheetId, Uint32Array>()
	const written = new Uint32Array(cells.length * 2)
	const extra: number[] = []

	cells.forEach((cell, k) => {
		written[k * 2] = cell.row
		written[k * 2 + 1] = cell.col
	})

	for (const [formulaSheet, pairs] of plan.formulaCells) {
		if (formulaSheet !== sheet) {
			engineCells.set(formulaSheet, pairs)

			continue
		}

		for (let k = 0; k + 1 < pairs.length; k += 2) {
			const key = cellKeyOf(pairs[k] ?? 0, pairs[k + 1] ?? 0)

			if (!writes.has(key) && arrays.anchors.get(key)?.cut !== true) extra.push(pairs[k] ?? 0, pairs[k + 1] ?? 0)
		}
	}

	for (const { row, col } of pending) if (!writes.has(cellKeyOf(row, col))) extra.push(row, col)

	// An array cut through calculates again, whether its formula changed or not.
	for (const [key, { row, col, cut }] of arrays.anchors) if (cut && !writes.has(key)) extra.push(row, col)

	engineCells.set(sheet, extra.length === 0 ? written : Uint32Array.from([...written, ...extra]))

	const inverse: AxisShift = { ...shift, type: type === "insert" ? "delete" : "insert" }
	// What the engine recalculated beyond the moved cells, given back on undo.
	const post = new CellLog()
	// The store as it was and as the edit leaves it, columns too: a later insert of columns shifts a block's columns
	// in place, and the undo of that insert need not shift them back.
	const before = new StoreSnapshot(store, true)
	const calculations = document.calculations
	const counted = (sign: number): void => {
		if (references === 0) return

		shared.adjustReferences(sign * references)
		workbook.changes.sharedStringsAppended()
	}

	store.setCells(cells)
	workbook.changes.sheetRows(sheet)
	counted(1)

	const after = new StoreSnapshot(store, true)
	const marks = document.spillMarks(sheet)
	const clockOf = (): SliceClock | undefined => (slicing === undefined ? undefined : sliceClock(slicing))
	const turn = async (clock: SliceClock | undefined): Promise<void> => {
		if (clock?.due === true) await clock.pause()
	}
	const settle = async (edit: AxisShift): Promise<void> => {
		document.shiftShown(sheet, edit)
		document.structureChanged(true)
		await document.loadTables()
	}
	const report = (sink: SheetChangeSink): void => {
		if (region !== null) sink.content(sheet, region)

		for (const [formulaSheet] of plan.formulaCells) {
			if (formulaSheet === sheet) continue

			const bounds = cellBounds(planCellsOf(plan, formulaSheet))

			if (bounds !== null) sink.content(formulaSheet, bounds)
		}

		const own = cellBounds(planCellsOf(plan, sheet))

		if (own !== null) sink.content(sheet, own)

		reportLogged(post, sink, "content")
		sink.layout(sheet)
	}
	// A cell as the engine gets it: an array moved holds what lies over its range, one cut through nothing but its own
	// cell (its results are emptied, and what lies there now is in its way).
	const engineCell = (model: XlsxSheetModel, row: number, col: number): EngineCell => {
		const cell = document.engineCell(model, row, col)
		const array = model.id === sheet && cell.spill !== undefined ? arrays.anchors.get(cellKeyOf(row, col)) : undefined

		if (array === undefined) return cell

		return {
			...cell,
			restored: true,
			...(array.cut && { spill: { rows: 1, cols: 1 } }),
			...(array.emptied && { emptied: true as const })
		}
	}
	// The engine gets every cell the edit moved or whose formula changed, as they now stand, evaluation held until it has
	// those of every sheet: calculated before, a formula moved already would read cells not moved yet. Undone, the arrays
	// among them come with what they spill over. Redone, what it recalculated is returned. `spilled`: what else it holds in
	// the way of an array cut through.
	const engineSync = async (
		log: CellLog | null,
		sink: SheetChangeSink,
		undone = false,
		spilled: ShiftedArrays["results"] = []
	): Promise<RecalculatedCell[]> => {
		const engine = document.engine

		if (engine === null) return []

		const lists = [...engineCells].map(([engineSheet, pairs]) => {
			const list: { row: number; col: number }[] = []

			for (let k = 0; k + 1 < pairs.length; k += 2) list.push({ row: pairs[k] ?? 0, col: pairs[k + 1] ?? 0 })

			if (engineSheet === sheet && spilled.length > 0) {
				const given = new Set(list.map(({ row, col }) => cellKeyOf(row, col)))

				appendAll(
					list,
					spilled.filter(({ row, col }) => !given.has(cellKeyOf(row, col)))
				)
			}

			return [engineSheet, list] as const
		})

		if (undone) {
			await restoringEngine(document, clockOf(), async cleared => {
				for (const [engineSheet, list] of lists)
					await restoreEngineCells(
						document,
						engineSheet,
						engineSheet === sheet && region !== null ? [...list, ...spillsInto(document, sheet, region)] : list,
						undefined,
						cleared
					)
			})

			return []
		}

		const results = await document.guardedSliced(async () => {
			engine.holdEvaluation()

			for (const [engineSheet, list] of lists) {
				const engineModel = document.model(engineSheet)
				const index = document.engineIndex(engineSheet)

				if (engineModel === null || index < 0) continue

				engine.set(
					index,
					list.map(({ row, col }) => engineCell(engineModel, row, col))
				)
			}

			// Redone, the log has the results, but where some may wait for Calculate Now (restoredResults).
			return await engine.releaseEvaluation(log !== null || document.holdsResults, clockOf())
		})

		if (log !== null)
			for (const [k, [engineSheet, list]] of lists.entries())
				await document.applyRecalculatedSliced(engineSheet, list, k === 0 ? results : [], log, sink, clockOf())

		return results
	}

	const namesBefore = workbook.definedNames.slice()

	plan.apply()

	// A defined name the edit moved: the engine holds the names as it was built (named expressions, the text INDIRECT
	// reads, a one-cell name spelled as its cell), and a cell move changes none of them. It is given the moved cells
	// first, which settles the dynamic arrays' ranges and recalculates what reads the cells through other ranges, then
	// the names as they now are, with what reads the moved names recalculated and logged; on undo and redo the same
	// once the cells are back. Without a live engine (or one that cannot take the names in place) it is built again
	// from the workbook as it stands: a structure edit after this one recalculates through it.
	const namesAfter = workbook.definedNames.slice()
	const names = changedNames(document, namesBefore)
	// On undo and redo: the log puts back what the edit changed, so nothing the engine gives is stored.
	const syncNames = (before: readonly XlsxDefinedName[], sink: SheetChangeSink): void => {
		if (names.size > 0 && document.engine !== null) document.syncEngine(before, new Map(), null, sink, [], false)
	}

	await settle(shift)
	await turn(clockOf())

	// The edit's own under manual calculation: what they spill is stored now.
	for (const { row, col, cut } of arrays.anchors.values())
		if (cut) post.touch(sheet, row, col, () => document.state(sheet, row, col), true)

	await engineSync(post, changes)

	if (names.size > 0 && !(document.engine !== null && document.syncEngine(namesBefore, new Map(), post, changes)))
		await rebuildEngine(document, plan, names, post, changes)

	// Sealed after a rebuild too, which returns unsealed when there is nothing to build.
	post.seal((s, r, c) => document.state(s, r, c))

	report(changes)

	return {
		bytes: plan.bytes + post.bytes + before.bytes + after.bytes + marks.bytes + (engineCells.get(sheet)?.byteLength ?? 0) + STEP_BYTES,
		undo: async sink => {
			await document.restoreLogSliced(post, "before", clockOf())
			plan.revert()
			before.restore(store)
			workbook.changes.sheetRows(sheet)
			counted(-1)
			await settle(inverse)
			document.restoreSpillMarks(sheet, marks)

			for (const { row, col, state } of shown) document.write(sheet, row, col, state, true)

			await turn(clockOf())
			await engineSync(null, sink, true)
			syncNames(namesAfter, sink)
			document.snapshotRestored(sheet, calculations)
			report(sink)
		},
		redo: async sink => {
			// The engine may have calculated an array since that waited when the edit was made: it then holds results the
			// sheet does not show.
			const { results: spilled } = shiftedArrays(document, sheet, shift)

			after.restore(store)
			document.restoreSpillMarks(sheet, marks)
			workbook.changes.sheetRows(sheet)
			counted(1)
			plan.apply()
			await settle(shift)
			await turn(clockOf())

			const results = await engineSync(null, sink, false, spilled)

			await document.restoreLogSliced(post, "after", clockOf())
			document.restoredResults(results)
			syncNames(namesBefore, sink)
			document.snapshotRestored(sheet, calculations)
			report(sink)
		}
	}
}

export const shiftCellsFeature = defineSheetFeature<XlsxDocument>({
	id: "shiftCells",
	commands: {
		"cells.shift": {
			info: { write: true },
			run: (context, command) =>
				shiftCells(context.doc, command.sheet, command.range, command.edit, command.axis, context.changes, context.slicing)
		}
	}
})
