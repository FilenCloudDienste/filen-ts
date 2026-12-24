import {
	EN_US_LOCALE,
	SCENARIO_MAX_CELLS,
	cellName,
	localizedNumber,
	type SheetCellAt,
	type SheetId,
	type SheetLocale,
	type SheetRange,
	type SheetSummary
} from "@filen/office/core/sheet"
import { resolveReference } from "@/features/spreadsheet/data/dataSummary.logic"

// What the What-If Analysis dialogs read from what is typed: one cell of the sheet shown, a list of changing cells, a
// number in the user's locale.

export type WhatIfAction = "goalSeek" | "scenarios" | "dataTable"

// One cell typed ("B5", "$B$5", "Sheet1!B5") on the sheet shown; null for anything else (another sheet, a range).
export function typedCell(text: string, sheets: readonly SheetSummary[], current: SheetId): SheetCellAt | null {
	const typed = text.trim() === "" ? null : resolveReference(text, sheets, current)

	if (typed === null || typed.sheet !== current) {
		return null
	}

	const { range } = typed

	return range.startRow === range.endRow && range.startCol === range.endCol ? { row: range.startRow, col: range.startCol } : null
}

// Changing cells typed as references on the sheet shown, separated by commas or semicolons ("A1,B2:B4"), each cell
// once in order; null when one does not read, or past SCENARIO_MAX_CELLS.
export function typedCells(text: string, sheets: readonly SheetSummary[], current: SheetId): SheetCellAt[] | null {
	const cells: SheetCellAt[] = []
	const seen = new Set<string>()

	for (const part of text.split(/[,;]/)) {
		if (part.trim() === "") {
			continue
		}

		const typed = resolveReference(part, sheets, current)

		if (typed === null || typed.sheet !== current || !fits(typed.range, SCENARIO_MAX_CELLS - cells.length)) {
			return null
		}

		for (let row = typed.range.startRow; row <= typed.range.endRow; row++) {
			for (let col = typed.range.startCol; col <= typed.range.endCol; col++) {
				const key = `${String(row)}:${String(col)}`

				if (!seen.has(key)) {
					seen.add(key)
					cells.push({ row, col })
				}
			}
		}
	}

	return cells.length === 0 || cells.length > SCENARIO_MAX_CELLS ? null : cells
}

function fits(range: SheetRange, left: number): boolean {
	return (range.endRow - range.startRow + 1) * (range.endCol - range.startCol + 1) <= left
}

// Cells as a list typed back ("A1,B2,B3").
export function cellsText(cells: readonly SheetCellAt[]): string {
	return cells.map(cell => cellName(cell.row, cell.col)).join(",")
}

// Whether another scenario has the name typed, as the session compares them.
export function scenarioNameTaken(name: string, others: readonly string[]): boolean {
	const typed = name.trim().toLowerCase()

	return others.some(other => other.toLowerCase() === typed)
}

// A number typed in the user's locale (en-US's form too); null for anything else.
export function typedNumber(text: string, locale: SheetLocale): number | null {
	const trimmed = text.trim()

	if (trimmed === "") {
		return null
	}

	return (localizedNumber(trimmed, locale) ?? localizedNumber(trimmed, EN_US_LOCALE))?.value ?? null
}

// A number as the dialogs show it: up to 15 significant digits, in the locale's decimal point.
export function shownNumber(value: number, locale: SheetLocale): string {
	const text = String(Number(value.toPrecision(15)))

	return locale.decimal === "." ? text : text.replace(".", locale.decimal)
}
