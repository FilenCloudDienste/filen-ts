import { quotedSheetName, rangeName, type SheetId, type SheetRange, type SheetSummary } from "@filen/office/core/sheet"
import { parseNameBox } from "@/features/spreadsheet/lib/nameBox.logic"

// What the Subtotal, Consolidate and Advanced filter dialogs read from what is typed: a range on one of the
// workbook's sheets ("Sheet2!A1:C9", or the current sheet's "A1:C9"), and a reference as they show it.

export interface SheetReference {
	readonly sheet: SheetId
	readonly range: SheetRange
}

// The range typed, on the sheet it names (any case) or `current`; null when it does not read as one.
export function resolveReference(text: string, sheets: readonly SheetSummary[], current: SheetId): SheetReference | null {
	const target = parseNameBox(text)

	if (target?.kind !== "range") {
		return null
	}

	if (target.sheet === null) {
		return { sheet: current, range: target.range }
	}

	const name = target.sheet.toLowerCase()
	const found = sheets.find(entry => entry.name.toLowerCase() === name)

	return found === undefined ? null : { sheet: found.id, range: target.range }
}

// A reference as typed back: always with its sheet, as Excel lists consolidation references.
export function referenceText(reference: SheetReference, sheets: readonly SheetSummary[]): string {
	const sheet = sheets.find(entry => entry.id === reference.sheet)

	return sheet === undefined ? rangeName(reference.range) : `${quotedSheetName(sheet.name)}!${rangeName(reference.range)}`
}

export function sameReference(a: SheetReference, b: SheetReference): boolean {
	return (
		a.sheet === b.sheet &&
		a.range.startRow === b.range.startRow &&
		a.range.endRow === b.range.endRow &&
		a.range.startCol === b.range.startCol &&
		a.range.endCol === b.range.endCol
	)
}
