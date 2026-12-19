import {
	SHEET_ERROR_CODES,
	SHEET_MAX_BLOCK_CELLS,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	SheetValueKind,
	type SheetBlockStyle,
	type SheetQueryRequest,
	type SheetQueryResult,
	type SheetRange
} from "../../sheet/protocol"
import type { SheetStore } from "../model/store"
import type { XlsxSheetModel } from "../model/types"
import { typedSerial, type XlsxDocument } from "./document"
import { legacyArraysIn, type LegacyArray } from "./legacyArrays"

// A range's cells at once ("cells.block"): their values, formulas (in the file's own en-US syntax), shown texts or
// formats, read from the store as the grid shows them, never through the session's locale. A protected sheet's
// hidden formula reads as its value's entry, and a cell its protection hides whole reads as empty.

type BlockRequest = SheetQueryRequest<"cells.block">
type BlockResult = SheetQueryResult<"cells.block">

const DEFAULT_FONT = "Calibri"
const DEFAULT_SIZE = 11
// #VALUE!: an error text no code names.
const UNKNOWN_ERROR = SHEET_ERROR_CODES.get("#VALUE!") ?? 2015

function validRange(range: SheetRange): boolean {
	const { startRow, startCol, endRow, endCol } = range

	return (
		Number.isInteger(startRow) &&
		Number.isInteger(startCol) &&
		Number.isInteger(endRow) &&
		Number.isInteger(endCol) &&
		startRow >= 0 &&
		startCol >= 0 &&
		startRow <= endRow &&
		startCol <= endCol &&
		endRow < SHEET_MAX_ROWS &&
		endCol < SHEET_MAX_COLS
	)
}

// Strings each held once, by their index.
class StringTable {
	readonly strings: string[] = []
	private readonly index = new Map<string, number>()

	add(text: string): number {
		let at = this.index.get(text)

		if (at === undefined) {
			at = this.strings.length
			this.strings.push(text)
			this.index.set(text, at)
		}

		return at
	}
}

export async function readBlock(document: XlsxDocument, request: BlockRequest): Promise<BlockResult> {
	const { sheet, range, what } = request

	if (!validRange(range)) return { refused: "tooLarge" }

	const rows = range.endRow - range.startRow + 1
	const cols = range.endCol - range.startCol + 1

	if (rows * cols > SHEET_MAX_BLOCK_CELLS) return { refused: "tooLarge" }

	const kind = document.sheets().find(summary => summary.id === sheet)?.kind

	if (kind !== "worksheet" && kind !== "macrosheet") return { refused: "sheet" }

	const model = await document.ready(sheet)

	return what === "formats" ? formats(document, model, range, rows, cols) : values(document, model, range, rows, cols, what)
}

function values(
	document: XlsxDocument,
	model: XlsxSheetModel,
	range: SheetRange,
	rows: number,
	cols: number,
	what: "values" | "formulas" | "text"
): BlockResult {
	const store = model.store as SheetStore
	const styles = document.styles
	const protectedSheet = model.protection !== null
	const kinds = new Uint8Array(rows * cols)
	const numbers = new Float64Array(rows * cols)
	const strings = new StringTable()
	const arrays = what === "formulas" ? legacyArraysIn(model, range) : []
	const put = (at: number, text: string): void => {
		if (text === "") return

		kinds[at] = SheetValueKind.STRING
		numbers[at] = strings.add(text)
	}

	for (let row = range.startRow, at = 0; row <= range.endRow; row++) {
		for (let col = range.startCol; col <= range.endCol; col++, at++) {
			const slot = store.locate(row, col)

			if (slot < 0) continue

			const xf = store.style(slot)

			if (protectedSheet && styles.protection(xf)?.hideAll === true) continue

			if (what === "text") {
				put(at, document.shownAt(model, row, col, slot).text)
				continue
			}

			const formula = store.formula(slot)
			const hidden = protectedSheet && styles.formulaHidden(xf)

			if (what === "formulas" && !hidden) {
				const array = formula < 0 ? arrayAt(arrays, row, col) : undefined
				const id = formula >= 0 ? formula : array?.id

				if (id !== undefined) {
					const first = array?.ref

					put(at, `=${document.shownFormulaText(model, id, first?.startRow ?? row, first?.startCol ?? col)}`)
					continue
				}
			}

			const value = document.shownValue(model, row, col, store.kind(slot), store.value(slot), formula)

			// Never a Date or null from a stored cell.
			if (typeof value !== "number" && typeof value !== "boolean" && typeof value !== "string") continue

			if (what === "formulas") {
				put(at, entryText(document, xf, value))
				continue
			}

			if (typeof value === "number") {
				kinds[at] = styles.numFmt(xf).isDate ? SheetValueKind.DATE : SheetValueKind.NUMBER
				numbers[at] = value
			} else if (typeof value === "boolean") {
				kinds[at] = SheetValueKind.BOOLEAN
				numbers[at] = value ? 1 : 0
			} else if (value.startsWith("'")) {
				kinds[at] = SheetValueKind.STRING
				numbers[at] = strings.add(value.slice(1))
			} else {
				kinds[at] = SheetValueKind.ERROR
				numbers[at] = SHEET_ERROR_CODES.get(value.toUpperCase()) ?? UNKNOWN_ERROR
			}
		}
	}

	return { rows, cols, kinds, numbers, strings: strings.strings }
}

function arrayAt(arrays: readonly LegacyArray[], row: number, col: number): LegacyArray | undefined {
	return arrays.find(
		array => row >= array.ref.startRow && row <= array.ref.endRow && col >= array.ref.startCol && col <= array.ref.endCol
	)
}

// A constant as its entry in the file's own syntax: a number through a date format as a date, text as it is.
function entryText(document: XlsxDocument, xf: number, value: number | boolean | string): string {
	if (typeof value === "number") return document.styles.numFmt(xf).isDate ? typedSerial(value, document.dateBase) : String(value)
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE"

	return value.startsWith("'") ? value.slice(1) : value
}

function formats(document: XlsxDocument, model: XlsxSheetModel, range: SheetRange, rows: number, cols: number): BlockResult {
	const store = model.store as SheetStore
	const styleIndex = new Uint32Array(rows * cols)
	const styles: SheetBlockStyle[] = []
	const byXf = new Map<number, number>()
	const base = document.styles.renderStyle(0)
	const font = base.font ?? DEFAULT_FONT
	const size = base.size ?? DEFAULT_SIZE

	for (let row = range.startRow, at = 0; row <= range.endRow; row++) {
		for (let col = range.startCol; col <= range.endCol; col++, at++) {
			const slot = store.locate(row, col)
			const xf = slot < 0 ? document.startingStyle(model, row, col) : store.style(slot)
			let index = byXf.get(xf)

			if (index === undefined) {
				const look = document.styles.renderStyle(xf)

				index = styles.length
				styles.push({
					numFmt: document.styles.numFmtCode(xf),
					bold: look.bold === true,
					italic: look.italic === true,
					underline: look.underline ?? null,
					size: look.size ?? size,
					font: look.font ?? font,
					color: look.color ?? 0,
					fill: look.fill ?? null,
					align: look.align ?? null,
					valign: look.valign ?? null,
					wrap: look.wrap === true
				})
				byXf.set(xf, index)
			}

			styleIndex[at] = index
		}
	}

	return { rows, cols, styleIndex, styles }
}
