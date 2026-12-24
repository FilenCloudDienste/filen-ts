import type { SheetRange } from "../../sheet/protocol"
import type { SheetStore } from "../model/store"
import { FormulaKind, type XlsxFormulaTable, type XlsxSheetModel } from "../model/types"

// The legacy array formulas (ECMA-376 §18.3.1.40, t="array" without dynamic-array metadata) over more than one cell:
// the block a Ctrl+Shift+Enter entry fills, edited only as a whole.

export interface LegacyArray {
	readonly id: number
	readonly ref: SheetRange
}

// A legacy array over more than one cell: no dynamic-array metadata, a ref past its first cell.
function isLegacyBlock(formulas: XlsxFormulaTable, id: number): SheetRange | null {
	return formulas.cellMetadata(id) >= 0 ? null : blockOf(formulas, id)
}

// An array formula's ref past its first cell.
function blockOf(formulas: XlsxFormulaTable, id: number): SheetRange | null {
	const ref = formulas.kind(id) === FormulaKind.ARRAY ? formulas.ref(id) : null

	return ref === null || (ref.startRow === ref.endRow && ref.startCol === ref.endCol) ? null : ref
}

// The ids of a formula table's arrays over more than one cell. The table is append-only (an edit's formula is a new
// one; a structure edit moves a ref in place and never grows one cell into a block), so only formulas added since are
// read; each is checked again when asked (an OpenDocument matrix may be settled as legacy in place).
const blockIds = new WeakMap<XlsxFormulaTable, { length: number; ids: number[] }>()

function arrayBlocks(formulas: XlsxFormulaTable): readonly number[] {
	const known = blockIds.get(formulas) ?? { length: 0, ids: [] }

	if (known.length < formulas.length) {
		for (let id = known.length; id < formulas.length; id++) if (blockOf(formulas, id) !== null) known.ids.push(id)

		known.length = formulas.length
		blockIds.set(formulas, known)
	}

	return known.ids
}

// The live legacy arrays over more than one cell whose range meets `range`: their first cell still holds them.
export function legacyArraysIn(model: XlsxSheetModel, range: SheetRange): LegacyArray[] {
	const store = model.store as SheetStore
	const formulas = store.formulas
	const found: LegacyArray[] = []

	for (const id of arrayBlocks(formulas)) {
		const ref = isLegacyBlock(formulas, id)

		if (
			ref === null ||
			ref.startRow > range.endRow ||
			ref.endRow < range.startRow ||
			ref.startCol > range.endCol ||
			ref.endCol < range.startCol
		)
			continue

		if (store.formula(store.locate(ref.startRow, ref.startCol)) === id)
			found.push({ id, ref: { startRow: ref.startRow, startCol: ref.startCol, endRow: ref.endRow, endCol: ref.endCol } })
	}

	return found
}

// The live legacy array over more than one cell whose range holds the cell, or null.
export function legacyArrayAt(model: XlsxSheetModel, row: number, col: number): LegacyArray | null {
	return legacyArraysIn(model, { startRow: row, startCol: col, endRow: row, endCol: col })[0] ?? null
}
