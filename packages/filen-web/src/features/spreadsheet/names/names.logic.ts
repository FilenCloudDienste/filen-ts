import {
	definedNameProblem,
	delocalizeFormula,
	localizeFormula,
	quotedSheetName,
	referenceText,
	sameDefinedName,
	shownDefinedName,
	type SheetDefinedName,
	type SheetId,
	type SheetLocale,
	type SheetRange,
	type SheetSummary
} from "@filen/office/core/sheet"
import { NAME_COLLATOR } from "@/features/spreadsheet/lib/nameBox.logic"

// Defined names as the Name Manager lists them and its New and Edit Name dialog takes them: the reference a
// selection gives, formulas shown and read in the regional format (files keep en-US syntax), and the rows sorted as
// Excel sorts them.

// A selection as a name refers to it: each range absolute on its sheet, several joined by "," (Excel's union).
export function selectionReference(sheet: string, ranges: readonly SheetRange[]): string {
	const prefix = `${quotedSheetName(sheet)}!`

	return ranges
		.map(
			range =>
				prefix +
				referenceText({
					kind: "cell",
					range: range.startRow !== range.endRow || range.startCol !== range.endCol,
					...range,
					startRowAbs: true,
					startColAbs: true,
					endRowAbs: true,
					endColAbs: true
				})
		)
		.join(",")
}

// What a name refers to as the dialog shows it: "=" and the formula as the regional format types it.
export function shownRefersTo(formula: string, locale: SheetLocale): string {
	return `=${localizeFormula(formula, locale)}`
}

// What the dialog's "Refers to" gives the session: the file's syntax, without its "=".
export function typedRefersTo(text: string, locale: SheetLocale): string {
	const trimmed = text.trim()

	return delocalizeFormula(trimmed.startsWith("=") ? trimmed.slice(1) : trimmed, locale)
}

export interface NameRow {
	readonly key: string
	readonly entry: SheetDefinedName
	readonly name: string
	readonly scope: string | null
}

// The names by shown name, then the workbook's before a sheet's, as Excel's Name Manager lists them.
export function nameRows(names: readonly SheetDefinedName[], sheets: readonly SheetSummary[]): NameRow[] {
	const sheetName = new Map(sheets.map(entry => [entry.id, entry.name]))

	return names
		.map(entry => ({
			key: `${String(entry.sheet)}|${entry.name}`,
			entry,
			name: shownDefinedName(entry.name),
			scope: entry.sheet === null ? null : (sheetName.get(entry.sheet) ?? null)
		}))
		.sort(
			(a, b) =>
				NAME_COLLATOR.compare(a.name, b.name) ||
				(a.scope === b.scope ? 0 : a.scope === null ? -1 : b.scope === null ? 1 : NAME_COLLATOR.compare(a.scope, b.scope))
		)
}

// The name the dialog gives the session: an edited name's own spelling while the user left it as shown (a built-in
// name keeps its prefix), else as typed.
export function submittedName(typed: string, editing: SheetDefinedName | null): string {
	const name = typed.trim()

	return editing !== null && name === shownDefinedName(editing.name) ? editing.name : name
}

// Whether the name box's typed name defines a new name for the selection, as Excel's Name Box does: a name without a
// sheet, valid, that neither the sheet's own names nor the workbook's hold.
export function definesName(name: string, own: SheetId, names: readonly SheetDefinedName[]): boolean {
	return (
		definedNameProblem(name) === null &&
		!names.some(entry => (entry.sheet === null || entry.sheet === own) && sameDefinedName(entry.name, name))
	)
}
