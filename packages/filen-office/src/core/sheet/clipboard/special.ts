import type { SheetPasteSpecial } from "../protocol"
import { rewriteFormula, sameSheet, type RefArea } from "../refs/formulaRefs"
import type { CellPosition } from "../refs/cellRef"
import { MAX_COLUMNS, MAX_ROWS } from "../model/model"

// Paste Special's formula and arithmetic rules, apart from any document model. Formulas are in the file's (en-US)
// syntax, without the "=".

export type PasteOperation = Exclude<SheetPasteSpecial["operation"], "none">

const OPERATORS: Readonly<Record<PasteOperation, string>> = { add: "+", subtract: "-", multiply: "*", divide: "/" }

// Where the copied cell at (row, col) lands when the copy is pasted transposed; null for a cell the copy left out (a
// filtered copy holds its visible rows only).
export type TransposedLanding = (row: number, col: number) => CellPosition | null

function onGrid(area: RefArea): boolean {
	return (
		Math.min(area.startRow, area.endRow, area.startCol, area.endCol) >= 0 &&
		Math.max(area.startRow, area.endRow) < MAX_ROWS &&
		Math.max(area.startCol, area.endCol) < MAX_COLUMNS
	)
}

// A copied formula pasted transposed, `rows` down and `cols` right of the cell it was copied from. A reference to
// cells of the copy (on `copied`, the formula's own sheet when it names none) goes to where those cells land, its
// row and column anchors swapped with its axes, as Excel and Calc transpose it; any other moves as a copy moves it
// (relative parts by the cell's own displacement). One pushed off the grid becomes #REF!.
export function transposedFormula(formula: string, copied: string, landing: TransposedLanding, rows: number, cols: number): string {
	return rewriteFormula(formula, ref => {
		const area = ref.area

		if (area === null || ref.external) return undefined

		if (area.kind === "cell" && ref.lastSheet === null && (ref.sheet === null || sameSheet(ref.sheet, copied))) {
			const start = landing(area.startRow, area.startCol)
			const end = landing(area.endRow, area.endCol)

			if (start !== null && end !== null) {
				return {
					...ref,
					area: {
						...area,
						startRow: start.row,
						startCol: start.col,
						endRow: end.row,
						endCol: end.col,
						startRowAbs: area.startColAbs,
						startColAbs: area.startRowAbs,
						endRowAbs: area.endColAbs,
						endColAbs: area.endRowAbs
					}
				}
			}
		}

		if (rows === 0 && cols === 0) return undefined

		const moveRows = area.kind !== "cols"
		const moveCols = area.kind !== "rows"
		const next: RefArea = {
			...area,
			startRow: moveRows && !area.startRowAbs ? area.startRow + rows : area.startRow,
			endRow: moveRows && !area.endRowAbs ? area.endRow + rows : area.endRow,
			startCol: moveCols && !area.startColAbs ? area.startCol + cols : area.startCol,
			endCol: moveCols && !area.endColAbs ? area.endCol + cols : area.endCol
		}

		return onGrid(next) ? { ...ref, area: next } : null
	})
}

// A number as an operand: in brackets when negative, so 5-(-3) never reads as 5--3.
function numberOperand(value: number): string {
	return value < 0 ? `(${String(value)})` : String(value)
}

// One side of a combined entry: a formula (bracketed, so its own operators bind first) or a number.
export type PasteOperand = { readonly formula: string } | { readonly value: number }

function operandText(operand: PasteOperand): string {
	return "formula" in operand ? `(${operand.formula})` : numberOperand(operand.value)
}

// The entry a cell holding `held` takes when `pasted` is pasted over it with `operation`, in the file's syntax: the
// number when both are numbers (15 significant digits, as a spreadsheet keeps; #DIV/0! dividing by 0), else a formula
// combining the two.
export function combinedEntry(held: PasteOperand, pasted: PasteOperand, operation: PasteOperation): string {
	if ("value" in held && "value" in pasted) {
		const a = held.value
		const b = pasted.value

		if (operation === "divide" && b === 0) return "#DIV/0!"

		const result = operation === "add" ? a + b : operation === "subtract" ? a - b : operation === "multiply" ? a * b : a / b

		return Number.isFinite(result) ? String(Number(result.toPrecision(15))) : "#NUM!"
	}

	return `=${operandText(held)}${OPERATORS[operation]}${operandText(pasted)}`
}
