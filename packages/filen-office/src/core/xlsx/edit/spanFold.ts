import type { SheetId, SheetRange } from "../../sheet/protocol"
import type { FormulaChange } from "../refs/cells"
import type { AxisShift } from "../refs/axis"
import { formulaStep, resizedFrom, resizedRefs, type RefPlan, type ResizedRefs } from "../refs/plan"
import type { SheetStore } from "../model/store"
import { ENTRY_BYTES, CellLog, type CellState } from "./history"
import type { XlsxDocument } from "./document"

// What the moves of one command (rows or columns inserted or deleted at several spans, each moved on its own) keep to be
// undone together. The first keeps its own, as a command of one span does; of the ones after it, each formula's record
// and result are kept once, before the first and after the last of them, by formula id: positions change with every
// move, ids do not (but an array's whose spill changed), so the cells are found again in the sheet.

interface FoldedFormula {
	change: FormulaChange | null
	// Its result, where one of the moves recalculated it.
	result: { readonly before: CellState; after: CellState } | null
	// Whether the inverse move may not give it back by itself (RefPlan.lostFormulas).
	lost: boolean
}

interface FoldedCell {
	readonly row: number
	readonly col: number
	readonly formula: FoldedFormula
}

const FOLDED_BYTES = 96

// Two changes of one formula, one after the other, as one. A text alone stands for a record otherwise the same.
function joined(first: FormulaChange, next: FormulaChange): FormulaChange {
	return {
		id: first.id,
		before: typeof first.before === "string" && typeof next.before !== "string" ? { ...next.before, text: first.before } : first.before,
		after: typeof next.after === "string" && typeof first.after !== "string" ? { ...first.after, text: next.after } : next.after
	}
}

export class SpanFold {
	// Moves made.
	moves = 0
	// The rows or columns of each, where the command named them.
	readonly ranges: SheetRange[] = []
	// Of deletions, over every move: the cells taken, at their positions before the command, whether an array formula or a
	// data table was among them, and the names of one cell cut (upper case).
	readonly removed: { row: number; col: number }[] = []
	removedArray = false
	readonly cutCellNames = new Set<string>()
	private readonly sheets = new Map<SheetId, Map<number, FoldedFormula>>()
	// The moves whose formula changes are kept here.
	private readonly shifts: AxisShift[] = []
	private readonly moved: SheetId
	// The ranges formulaStep keeps between undo and redo, by sheet.
	private readonly resizes = new Map<SheetId, ResizedRefs>()

	// `sheet`: the one whose rows or columns move.
	constructor(sheet: SheetId) {
		this.moved = sheet
	}
	// Of the ids recalculating gave a cell in place of its own, by sheet: the one it had.
	private readonly replaced = new Map<SheetId, Map<number, number>>()

	private formula(sheet: SheetId, id: number): FoldedFormula {
		let formulas = this.sheets.get(sheet)

		if (formulas === undefined) {
			formulas = new Map()
			this.sheets.set(sheet, formulas)
		}

		let formula = formulas.get(id)

		if (formula === undefined) {
			formula = { change: null, result: null, lost: false }
			formulas.set(id, formula)
		}

		return formula
	}

	// Marks a formula to be given to the engine again, under the id its cell had before the moves.
	private lose(sheet: SheetId, id: number): void {
		const replaced = this.replaced.get(sheet)
		let own = id

		for (let next = replaced?.get(own); next !== undefined; next = replaced?.get(own)) own = next

		this.formula(sheet, own).lost = true
	}

	// Applies the formula changes a folded plan left out and keeps them, a deletion's shared children among `lost`. The
	// bytes kept besides.
	formulas(document: XlsxDocument, plans: RefPlan["foldedFormulas"], shift: AxisShift): number {
		const deletion = shift.type === "delete"
		let bytes = 0

		this.shifts.push(shift)

		for (const [sheet, { changes, cells, children }] of plans) {
			const model = document.model(sheet)
			const store = model?.store as SheetStore | undefined

			if (model === null || store === undefined) continue

			const resizes = resizedRefs()

			formulaStep(document.workbook, model, changes, cells, sheet === this.moved ? [shift] : [], resizes).apply()

			// As they were before the first of the moves.
			const { before } = this.resizesOf(sheet)

			for (const [id, ref] of resizes.before) if (!before.has(id)) before.set(id, ref)

			for (const change of changes) {
				const formula = this.formula(sheet, change.id)

				if (formula.change === null) bytes += FOLDED_BYTES

				formula.change = formula.change === null ? change : joined(formula.change, change)

				if (deletion) this.lose(sheet, change.id)
			}

			if (deletion)
				for (let k = 0; k + 1 < children.length; k += 2)
					this.lose(sheet, store.formula(store.locate(children[k] ?? 0, children[k + 1] ?? 0)))
		}

		return bytes
	}

	// Notes the ids a move's sealed log says it replaced.
	logged(log: CellLog): void {
		for (let i = 0; i < log.size; i++) {
			const before = log.before[i]?.formula ?? -1
			const after = log.after[i]?.formula ?? -1

			if (before < 0 || after < 0 || before === after) continue

			const sheet = log.sheets[i] ?? 0
			let replaced = this.replaced.get(sheet)

			if (replaced === undefined) {
				replaced = new Map()
				this.replaced.set(sheet, replaced)
			}

			replaced.set(after, before)
		}
	}

	// Takes the formulas' results out of a move's sealed log: the log of what is left, and the bytes kept besides.
	results(log: CellLog): { readonly left: CellLog; readonly bytes: number } {
		const left = new CellLog()
		let bytes = 0

		for (let i = 0; i < log.size; i++) {
			const sheet = log.sheets[i] ?? 0
			const before = log.before[i]
			const after = log.after[i]

			if (before === undefined || after === undefined) continue

			if (before.formula < 0 || before.formula !== after.formula) {
				const first = this.take(sheet, before.formula) ?? before

				left.touch(sheet, log.rows[i] ?? 0, log.cols[i] ?? 0, () => first, log.direct[i] === true)
				left.after.push(after)

				if (log.spilled.has(i)) left.spilled.add(left.size - 1)

				continue
			}

			const formula = this.formula(sheet, before.formula)

			if (formula.result === null) {
				formula.result = { before, after }
				bytes += ENTRY_BYTES
			} else formula.result.after = after
		}

		return { left, bytes }
	}

	// A formula's result as it was before the moves, no longer kept here (null when none changed it): its cell is about to be
	// deleted, or has another id from now on.
	take(sheet: SheetId, id: number): CellState | null {
		const formula = this.sheets.get(sheet)?.get(id)
		const before = formula?.result?.before ?? null

		if (formula !== undefined) formula.result = null

		return before
	}

	private shiftsOf(sheet: SheetId): readonly AxisShift[] {
		return sheet === this.moved ? this.shifts : []
	}

	private resizesOf(sheet: SheetId): ResizedRefs {
		const known = this.resizes.get(sheet) ?? resizedRefs()

		this.resizes.set(sheet, known)

		return known
	}

	// The formulas' records as they were before the first folded move.
	revertFormulas(document: XlsxDocument): void {
		for (const [sheet, formulas] of this.sheets) {
			const model = document.model(sheet)

			if (model !== null)
				formulaStep(document.workbook, model, changesOf(formulas), [], this.shiftsOf(sheet), this.resizesOf(sheet)).revert()
		}
	}

	// The formulas' records as they were after the last move, the cells where it left them.
	applyFormulas(document: XlsxDocument): void {
		for (const [sheet, formulas] of this.sheets) {
			const model = document.model(sheet)
			const cells = this.cells(document, sheet).flatMap(({ row, col, formula }) => (formula.change === null ? [] : [row, col]))

			if (model !== null)
				formulaStep(document.workbook, model, changesOf(formulas), cells, this.shiftsOf(sheet), this.resizesOf(sheet)).apply()
		}
	}

	// The folded formulas' results before the first and after the last folded move, the cells where the last left them.
	resultLog(document: XlsxDocument): CellLog {
		const log = new CellLog()

		for (const sheet of this.sheets.keys())
			for (const { row, col, formula } of this.cells(document, sheet)) {
				const { result } = formula

				if (result === null) continue

				log.touch(sheet, row, col, () => result.before, false)
				log.after.push(result.after)
			}

		return log
	}

	// The formulas the inverse moves may not have given back, by sheet, where the cells are now.
	lost(document: XlsxDocument): [SheetId, FoldedCell[]][] {
		return [...this.sheets.keys()].map(sheet => [sheet, this.cells(document, sheet).filter(cell => cell.formula.lost)])
	}

	// The cells of a sheet whose formula is folded, row by row; with those of an array that Calculate Now gave another size
	// since.
	private cells(document: XlsxDocument, sheet: SheetId): FoldedCell[] {
		const store = document.store(sheet)
		const folded = this.sheets.get(sheet)
		const cells: FoldedCell[] = []

		if (store === null || folded === undefined) return cells

		const formulas = new Map(folded)

		for (const [id, formula] of folded) for (const resized of resizedFrom(store.formulas, id, folded)) formulas.set(resized, formula)

		for (const block of store.blocks) {
			if (block.formulas === null) continue

			for (let i = 0; i < block.rowCount; i++)
				for (let k = block.rowStarts[i] ?? 0; k < (block.rowStarts[i + 1] ?? 0); k++) {
					const formula = formulas.get(block.formulas[k] ?? -1)

					if (formula !== undefined) cells.push({ row: block.firstRow + (block.rows[i] ?? 0), col: block.cols[k] ?? 0, formula })
				}
		}

		return cells
	}
}

function changesOf(formulas: ReadonlyMap<number, FoldedFormula>): FormulaChange[] {
	return [...formulas.values()].flatMap(({ change }) => change ?? [])
}
