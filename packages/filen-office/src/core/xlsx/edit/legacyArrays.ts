import type { SheetRange } from "../../sheet/protocol"
import type { SheetStore } from "../model/store"
import { FormulaKind, type XlsxFormulaTable, type XlsxSheetModel } from "../model/types"

// The legacy array formulas (ECMA-376 §18.3.1.40, t="array" without dynamic-array metadata) over more than one cell:
// the block a Ctrl+Shift+Enter entry fills, edited only as a whole. And the cells any array formula or data table fills.

export interface LegacyArray {
	readonly id: number
	readonly ref: SheetRange
}

// A legacy array over more than one cell: no dynamic-array metadata, a ref past its first cell.
function isLegacyBlock(formulas: XlsxFormulaTable, id: number): SheetRange | null {
	return formulas.kind(id) !== FormulaKind.ARRAY || formulas.cellMetadata(id) >= 0 ? null : blockOf(formulas, id)
}

// An array formula's or a data table's ref past its first cell.
function blockOf(formulas: XlsxFormulaTable, id: number): SheetRange | null {
	const kind = formulas.kind(id)
	const ref = kind === FormulaKind.ARRAY || kind === FormulaKind.DATA_TABLE ? formulas.ref(id) : null

	return ref === null || (ref.startRow === ref.endRow && ref.startCol === ref.endCol) ? null : ref
}

// The ids of a formula table's arrays and data tables over more than one cell. The table is append-only (an edit's
// formula is a new one; a structure edit moves a ref in place and never grows one cell into a block), so only formulas
// added since are read; each is checked again when asked (an OpenDocument matrix may be settled as legacy in place).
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

// The ranges of the live arrays and data tables over more than one cell, dynamic arrays too: their first cell still
// holds them.
export function arrayRefs(model: XlsxSheetModel): SheetRange[] {
	const store = model.store as SheetStore

	return arrayBlocks(store.formulas).flatMap(id => {
		const ref = blockOf(store.formulas, id)

		return ref !== null && store.formula(store.locate(ref.startRow, ref.startCol)) === id ? [ref] : []
	})
}

// Ranges halved over and over, by first row and by first column in turn, with the area each part spans.
interface RangePart extends SheetRange {
	// Of a part not halved any more.
	readonly ranges: readonly SheetRange[]
	readonly halves: readonly RangePart[]
}

// Ranges a part holds at most without being halved.
const PART_RANGES = 8

function rangePart(ranges: readonly SheetRange[], byRow: boolean): RangePart {
	const area = { startRow: Infinity, startCol: Infinity, endRow: -1, endCol: -1 }

	for (const range of ranges) {
		area.startRow = Math.min(area.startRow, range.startRow)
		area.startCol = Math.min(area.startCol, range.startCol)
		area.endRow = Math.max(area.endRow, range.endRow)
		area.endCol = Math.max(area.endCol, range.endCol)
	}

	if (ranges.length <= PART_RANGES) return { ...area, ranges, halves: [] }

	const sorted = [...ranges].sort(byRow ? (a, b) => a.startRow - b.startRow : (a, b) => a.startCol - b.startCol)
	const middle = sorted.length >>> 1

	return { ...area, ranges: [], halves: [rangePart(sorted.slice(0, middle), !byRow), rangePart(sorted.slice(middle), !byRow)] }
}

function holdsCell(range: SheetRange, row: number, col: number): boolean {
	return row >= range.startRow && row <= range.endRow && col >= range.startCol && col <= range.endCol
}

// Finds the range holding a cell, of several the one starting furthest down, then right. Of ranges that do not overlap,
// however they lie on the sheet, only the few near the cell are looked at.
export function rangeFinder(ranges: readonly SheetRange[]): (row: number, col: number) => SheetRange | null {
	const whole = rangePart(ranges, true)

	const find = (part: RangePart, row: number, col: number, found: SheetRange | null): SheetRange | null => {
		if (!holdsCell(part, row, col)) return found

		for (const range of part.ranges)
			if (
				holdsCell(range, row, col) &&
				(found === null ||
					range.startRow > found.startRow ||
					(range.startRow === found.startRow && range.startCol > found.startCol))
			)
				found = range

		for (const half of part.halves) found = find(half, row, col, found)

		return found
	}

	return (row, col) => find(whole, row, col, null)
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

// Which cells of a sheet hold what an array formula or a data table gives rather than an entry of their own: what a
// dynamic array spills over, and the whole block of a legacy array or a data table, which is written only as one. Read
// from the live refs once, for a reader that writes nothing meanwhile; asked row by row down the sheet, each answer is
// a binary search. A dynamic array's ref is what it spilled when it last calculated: a value typed into its spill since
// counts as the array's, until it calculates where manual calculation holds it back, and for good where its formula is
// one not calculated here (its stored result is kept).
export class ArrayResults {
	private readonly formulas: XlsxFormulaTable
	// By first row.
	private readonly ranges: readonly SheetRange[]
	// The first of `ranges` below the rows asked about.
	private next = 0
	// The ranges meeting every row of [from, until), by first column, and how far right each or one before it reaches.
	private across: SheetRange[] = []
	private reach: number[] = []
	private from = 0
	private until = 0

	constructor(model: XlsxSheetModel) {
		this.formulas = model.store.formulas
		this.ranges = arrayRefs(model).sort((a, b) => a.startRow - b.startRow)
	}

	// `formula`: the cell's own (-1 for none). A dynamic array's own cell is an entry.
	holds(row: number, col: number, formula: number): boolean {
		if (formula >= 0)
			return this.formulas.kind(formula) === FormulaKind.DATA_TABLE
				? blockOf(this.formulas, formula) !== null
				: isLegacyBlock(this.formulas, formula) !== null

		if (this.ranges.length === 0) return false
		if (row < this.from || row >= this.until) this.moveTo(row)

		let low = 0
		let high = this.across.length

		while (low < high) {
			const middle = (low + high) >>> 1

			if ((this.across[middle]?.startCol ?? 0) <= col) low = middle + 1
			else high = middle
		}

		return low > 0 && (this.reach[low - 1] ?? -1) >= col
	}

	private moveTo(row: number): void {
		if (row < this.from) {
			this.next = 0
			this.across = []
		}

		const across = this.across.filter(range => range.endRow >= row)

		for (; (this.ranges[this.next]?.startRow ?? Infinity) <= row; this.next++) {
			const range = this.ranges[this.next]

			if (range !== undefined && range.endRow >= row) across.push(range)
		}

		across.sort((a, b) => a.startCol - b.startCol)

		let until = this.ranges[this.next]?.startRow ?? Infinity
		let right = -1

		this.reach = across.map(range => {
			until = Math.min(until, range.endRow + 1)
			right = Math.max(right, range.endCol)

			return right
		})
		this.across = across
		this.from = row
		this.until = until
	}
}
