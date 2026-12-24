import {
	absoluteReferences,
	builtInName,
	definedNameAt,
	definedNameProblem,
	delocalizeFormula,
	localizeFormula,
	qualifyReferences,
	quotedSheetName,
	referenceText,
	relativeNameAt,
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
// selection gives, formulas shown and read in the regional format (files keep en-US syntax) and from the active cell
// (files keep relative references as read from A1), and the rows sorted as Excel sorts them.

// Where the dialogs read and show references from: the sheet shown and its active cell as they opened.
export interface NameBase {
	readonly sheet: string
	readonly row: number
	readonly col: number
}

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

// What a name refers to as the dialog shows it: "=" and the formula as the regional format types it at the base cell.
export function shownRefersTo(entry: SheetDefinedName, locale: SheetLocale, base: NameBase): string {
	return `=${localizeFormula(definedNameAt(entry, base.row, base.col), locale)}`
}

// What the dialog's "Refers to" gives the session: the file's syntax, without its "=", each reference on a sheet (the
// base's when typed without one).
function typedFormula(text: string, locale: SheetLocale, base: NameBase): string {
	const trimmed = text.trim()

	return qualifyReferences(delocalizeFormula(trimmed.startsWith("=") ? trimmed.slice(1) : trimmed, locale), base.sheet)
}

// An ordinary name's typed formula, its relative references as read from A1.
export function typedRefersTo(text: string, locale: SheetLocale, base: NameBase): string {
	return relativeNameAt(typedFormula(text, locale, base), -base.row, -base.col)
}

// The formula the dialog gives the session for `name`: an edited name's own while the user left it as shown, else as
// typed. A built-in name's references are absolute and on `scope`, the sheet it belongs to, when typed without one, as
// the page setup writes them: no cell reads it.
export function submittedFormula(
	name: string,
	text: string,
	editing: SheetDefinedName | null,
	locale: SheetLocale,
	base: NameBase,
	scope: string | null = null
): string {
	const builtIn = builtInName(name)

	if (editing !== null && builtInName(editing.name) === builtIn && text === shownRefersTo(editing, locale, base)) return editing.formula

	return builtIn
		? absoluteReferences(typedFormula(text, locale, { ...base, sheet: scope ?? base.sheet }))
		: typedRefersTo(text, locale, base)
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
