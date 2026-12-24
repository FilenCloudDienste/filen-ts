import { SHEET_MAX_COLS, SHEET_MAX_ROWS, columnName, type SheetRange } from "@filen/office/core/sheet"
import {
	NORMAL_MARGINS,
	readAreas,
	type SheetPageSetup,
	type SheetPrintMargins,
	type SheetPrintPatch,
	type SheetPrintSpan
} from "@filen/office/core/sheet/print"

// Page Layout's choices as print.setup patches: margin presets, the print area, manual page breaks, print titles and
// header and footer sections, as Excel's Page Layout tab and Page Setup dialog make them.

export type MarginPreset = "normal" | "wide" | "narrow"

// Excel's presets, in inches.
export const MARGIN_PRESETS: Readonly<Record<MarginPreset, SheetPrintMargins>> = {
	normal: NORMAL_MARGINS,
	wide: { left: 1, right: 1, top: 1, bottom: 1, header: 0.5, footer: 0.5 },
	narrow: { left: 0.25, right: 0.25, top: 0.75, bottom: 0.75, header: 0.3, footer: 0.3 }
}

export const MARGIN_SIDES: readonly (keyof SheetPrintMargins)[] = ["top", "bottom", "left", "right", "header", "footer"]

const EPSILON = 1e-6

export function sameMargins(a: SheetPrintMargins, b: SheetPrintMargins): boolean {
	return MARGIN_SIDES.every(side => Math.abs(a[side] - b[side]) < EPSILON)
}

// The preset the margins are, or "custom".
export function marginPresetOf(margins: SheetPrintMargins): MarginPreset | "custom" {
	for (const preset of ["normal", "wide", "narrow"] as const) if (sameMargins(margins, MARGIN_PRESETS[preset])) return preset

	return "custom"
}

// A margin as typed (inches): a number from 0 to under 50, or null.
export function marginOf(text: string): number | null {
	const trimmed = text.trim().replace(",", ".")

	if (!/^[0-9]*\.?[0-9]+$/.test(trimmed)) return null

	const value = Number(trimmed)

	return Number.isFinite(value) && value >= 0 && value < 50 ? value : null
}

function wholeRows(range: SheetRange): boolean {
	return range.startCol === 0 && range.endCol === SHEET_MAX_COLS - 1
}

function wholeCols(range: SheetRange): boolean {
	return range.startRow === 0 && range.endRow === SHEET_MAX_ROWS - 1
}

function withIndex(list: readonly number[], index: number): number[] {
	return list.includes(index) ? [...list] : [...list, index].sort((a, b) => a - b)
}

// Insert Page Break: a row break above the active cell's row and a column break left of its column; a whole row
// selected breaks rows only, a whole column columns only. Null when nothing would change (A1).
export function insertBreakPatch(
	setup: SheetPageSetup,
	active: { readonly row: number; readonly col: number },
	range: SheetRange
): Pick<SheetPrintPatch, "rowBreaks" | "colBreaks"> | null {
	const rows = wholeRows(range)
	const cols = wholeCols(range)
	const row = rows ? range.startRow : active.row
	const col = cols ? range.startCol : active.col
	const patch: { rowBreaks?: number[]; colBreaks?: number[] } = {}

	if (!cols && row > 0 && !setup.rowBreaks.includes(row)) patch.rowBreaks = withIndex(setup.rowBreaks, row)
	if (!rows && col > 0 && !setup.colBreaks.includes(col)) patch.colBreaks = withIndex(setup.colBreaks, col)

	return Object.keys(patch).length === 0 ? null : patch
}

// Remove Page Break: the manual breaks at the active cell's top and left edges (a whole row or column selected: that
// axis's only). Null when there are none there.
export function removeBreakPatch(
	setup: SheetPageSetup,
	active: { readonly row: number; readonly col: number },
	range: SheetRange
): Pick<SheetPrintPatch, "rowBreaks" | "colBreaks"> | null {
	const rows = wholeRows(range)
	const cols = wholeCols(range)
	const row = rows ? range.startRow : active.row
	const col = cols ? range.startCol : active.col
	const patch: { rowBreaks?: number[]; colBreaks?: number[] } = {}

	if (!cols && setup.rowBreaks.includes(row)) patch.rowBreaks = setup.rowBreaks.filter(index => index !== row)
	if (!rows && setup.colBreaks.includes(col)) patch.colBreaks = setup.colBreaks.filter(index => index !== col)

	return Object.keys(patch).length === 0 ? null : patch
}

// Reset All Page Breaks; null when there are none.
export function resetBreaksPatch(setup: SheetPageSetup): Pick<SheetPrintPatch, "rowBreaks" | "colBreaks"> | null {
	return setup.rowBreaks.length === 0 && setup.colBreaks.length === 0 ? null : { rowBreaks: [], colBreaks: [] }
}

// Whether a manual break is at the active cell's edges (Remove Page Break offered).
export function breakAt(setup: SheetPageSetup, active: { readonly row: number; readonly col: number }, range: SheetRange): boolean {
	return removeBreakPatch(setup, active, range) !== null
}

// Add to Print Area: the selection's ranges after the print area's.
export function addedPrintArea(setup: SheetPageSetup, ranges: readonly SheetRange[]): SheetRange[] {
	return [...(setup.printArea ?? []), ...ranges]
}

// A range as the Page Setup dialog shows it: $A$1:$C$10, whole rows $1:$3, whole columns $A:$C.
export function rangeText(range: SheetRange): string {
	if (wholeRows(range)) return `$${String(range.startRow + 1)}:$${String(range.endRow + 1)}`
	if (wholeCols(range)) return `$${columnName(range.startCol)}:$${columnName(range.endCol)}`

	const start = `$${columnName(range.startCol)}$${String(range.startRow + 1)}`

	return range.startRow === range.endRow && range.startCol === range.endCol
		? start
		: `${start}:$${columnName(range.endCol)}$${String(range.endRow + 1)}`
}

export function printAreaText(area: readonly SheetRange[] | null): string {
	return area === null ? "" : area.map(rangeText).join(",")
}

// Whether every reference in the text is on the sheet: a part's sheet name, when it has one, is the sheet's (sheet
// names compare case-insensitively; a quoted name doubles its apostrophes).
function onSheet(text: string, sheet: string): boolean {
	const own = sheet.toUpperCase()
	let quoted = false
	let start = 0

	for (let i = 0; i < text.length; i++) {
		const char = text[i]

		if (char === "'") quoted = !quoted
		else if (char === "," && !quoted) start = i + 1
		else if (char === "!" && !quoted) {
			const name = text.slice(start, i).trim().replace(/^=/, "")
			const wrapped = name.length >= 2 && name.startsWith("'") && name.endsWith("'")

			// An apostrophe outside a fully quoted name does not read as a sheet name.
			if (!wrapped && name.includes("'")) return false

			const unquoted = wrapped ? name.slice(1, -1).replace(/''/g, "'") : name

			if (unquoted.toUpperCase() !== own) return false
		}
	}

	// An unclosed quote hides a "!" from the check above.
	return !quoted
}

// The references as typed on the sheet: ranges, or null when one does not read or names another sheet (a print
// area and print titles belong to their own sheet).
function sheetAreas(text: string, sheet: string): SheetRange[] | null {
	return onSheet(text, sheet) ? readAreas(text) : null
}

// A print area as typed (ranges separated by commas, the sheet's own name before each allowed): null for none,
// "invalid" when a part does not read or names another sheet.
export function printAreaOf(text: string, sheet: string): SheetRange[] | null | "invalid" {
	if (text.trim() === "") return null

	return sheetAreas(text, sheet) ?? "invalid"
}

export function titleRowsText(span: SheetPrintSpan | null): string {
	return span === null ? "" : `$${String(span.first + 1)}:$${String(span.last + 1)}`
}

export function titleColsText(span: SheetPrintSpan | null): string {
	return span === null ? "" : `$${columnName(span.first)}:$${columnName(span.last)}`
}

// Rows to repeat as typed ($1:$2): null for none, "invalid" for anything but one span of whole rows.
export function titleRowsOf(text: string, sheet: string): SheetPrintSpan | null | "invalid" {
	if (text.trim() === "") return null

	const ranges = sheetAreas(text, sheet)
	const range = ranges?.[0]

	return ranges?.length === 1 && range !== undefined && wholeRows(range) ? { first: range.startRow, last: range.endRow } : "invalid"
}

export function titleColsOf(text: string, sheet: string): SheetPrintSpan | null | "invalid" {
	if (text.trim() === "") return null

	const ranges = sheetAreas(text, sheet)
	const range = ranges?.[0]

	return ranges?.length === 1 && range !== undefined && wholeCols(range) && !wholeRows(range)
		? { first: range.startCol, last: range.endCol }
		: "invalid"
}

// A header's or footer's three sections, each its codes as written (&P, &B, ...).
export interface HeaderFooterParts {
	readonly left: string
	readonly center: string
	readonly right: string
}

// The text split at its section codes (&L, &C, &R); text before any is the center's, as Excel reads it. A doubled
// ampersand and a quoted font name stay as written.
export function headerFooterParts(text: string): HeaderFooterParts {
	const parts = { left: "", center: "", right: "" }
	let section: keyof HeaderFooterParts = "center"
	let i = 0

	while (i < text.length) {
		const char = text[i] ?? ""

		if (char !== "&") {
			parts[section] += char
			i++

			continue
		}

		const next = text[i + 1] ?? ""

		if (next === "L" || next === "C" || next === "R") {
			section = next === "L" ? "left" : next === "C" ? "center" : "right"
			i += 2

			continue
		}

		if (next === '"') {
			const close = text.indexOf('"', i + 2)
			const end = close < 0 ? text.length : close + 1

			parts[section] += text.slice(i, end)
			i = end

			continue
		}

		parts[section] += text.slice(i, i + 2)
		i += 2
	}

	return parts
}

// The sections as one header or footer text: only those that hold something.
export function headerFooterText(parts: HeaderFooterParts): string {
	return (
		(parts.left === "" ? "" : `&L${parts.left}`) +
		(parts.center === "" ? "" : `&C${parts.center}`) +
		(parts.right === "" ? "" : `&R${parts.right}`)
	)
}

// Excel keeps at most 255 characters in a header or a footer.
export const MAX_HEADER_FOOTER = 255

export function headerFooterTooLong(parts: HeaderFooterParts): boolean {
	return headerFooterText(parts).length > MAX_HEADER_FOOTER
}

// Whether the sections read back as typed once joined: a section holding &L, &C or &R, ending in a lone & (it pairs
// with the next section's code) or leaving a font name (&"...) open would spill into another section.
export function headerFooterReadsBack(parts: HeaderFooterParts): boolean {
	const read = headerFooterParts(headerFooterText(parts))

	return read.left === parts.left && read.center === parts.center && read.right === parts.right
}

const SECTION_SIDES: readonly (keyof HeaderFooterParts)[] = ["left", "center", "right"]

// The sections to mark in a header or footer that cannot be written: those that do not read back on their own, else
// all of them (the length counts them together, and some codes spill only into the next section's).
export function headerFooterFaults(parts: HeaderFooterParts): readonly (keyof HeaderFooterParts)[] {
	const alone = headerFooterTooLong(parts)
		? []
		: SECTION_SIDES.filter(side => !headerFooterReadsBack({ left: "", center: "", right: "", [side]: parts[side] }))

	return alone.length === 0 ? SECTION_SIDES : alone
}

// The Page Setup dialog's fields as typed: margins in inches, the odd pages' header and footer by section, the print
// area and the titles as references.
export interface PageSetupForm {
	readonly margins: Readonly<Record<keyof SheetPrintMargins, string>>
	readonly horizontalCentered: boolean
	readonly verticalCentered: boolean
	readonly header: HeaderFooterParts
	readonly footer: HeaderFooterParts
	readonly printArea: string
	readonly titleRows: string
	readonly titleCols: string
}

export type PageSetupProblem = "margin" | "header" | "footer" | "printArea" | "titleRows" | "titleCols"

function inches(value: number): string {
	return String(Math.round(value * 100) / 100)
}

export function pageSetupFormOf(setup: SheetPageSetup): PageSetupForm {
	const margins = setup.margins

	return {
		margins: {
			top: inches(margins.top),
			bottom: inches(margins.bottom),
			left: inches(margins.left),
			right: inches(margins.right),
			header: inches(margins.header),
			footer: inches(margins.footer)
		},
		horizontalCentered: setup.horizontalCentered,
		verticalCentered: setup.verticalCentered,
		header: headerFooterParts(setup.headerFooter.odd.header),
		footer: headerFooterParts(setup.headerFooter.odd.footer),
		printArea: printAreaText(setup.printArea),
		titleRows: titleRowsText(setup.titleRows),
		titleCols: titleColsText(setup.titleCols)
	}
}

function sectionsChanged(a: HeaderFooterParts, b: HeaderFooterParts): boolean {
	return a.left !== b.left || a.center !== b.center || a.right !== b.right
}

// Whether edited sections can be written: sections left as the file has them are written back verbatim, so a stored
// text that is over-long or not in L, C, R order is never refused.
function sectionsInvalid(parts: HeaderFooterParts, shown: HeaderFooterParts): boolean {
	return sectionsChanged(parts, shown) && (headerFooterTooLong(parts) || !headerFooterReadsBack(parts))
}

// The shown form is pageSetupFormOf of the sheet's setup; the sheet is the name of the sheet the setup is for:
// references to another sheet are refused.
export function pageSetupProblems(form: PageSetupForm, shown: PageSetupForm, sheet: string): ReadonlySet<PageSetupProblem> {
	const problems = new Set<PageSetupProblem>()

	if (MARGIN_SIDES.some(side => marginOf(form.margins[side]) === null)) problems.add("margin")
	if (sectionsInvalid(form.header, shown.header)) problems.add("header")
	if (sectionsInvalid(form.footer, shown.footer)) problems.add("footer")
	if (printAreaOf(form.printArea, sheet) === "invalid") problems.add("printArea")
	if (titleRowsOf(form.titleRows, sheet) === "invalid") problems.add("titleRows")
	if (titleColsOf(form.titleCols, sheet) === "invalid") problems.add("titleCols")

	return problems
}

function sameSpan(a: SheetPrintSpan | null, b: SheetPrintSpan | null): boolean {
	return a === null || b === null ? a === b : a.first === b.first && a.last === b.last
}

function sameAreas(a: readonly SheetRange[] | null, b: readonly SheetRange[] | null): boolean {
	if (a === null || b === null) return a === b

	return (
		a.length === b.length &&
		a.every((range, k) => {
			const other = b[k]

			return (
				other !== undefined &&
				range.startRow === other.startRow &&
				range.startCol === other.startCol &&
				range.endRow === other.endRow &&
				range.endCol === other.endCol
			)
		})
	)
}

// What the dialog writes: only what differs from the sheet's setup; null when nothing does or a field is invalid. A
// header or footer section left as it was keeps its text as written.
export function pageSetupPatch(setup: SheetPageSetup, form: PageSetupForm, sheet: string): SheetPrintPatch | null {
	const shown = pageSetupFormOf(setup)

	if (pageSetupProblems(form, shown, sheet).size > 0) return null

	const patch: { -readonly [K in keyof SheetPrintPatch]: SheetPrintPatch[K] } = {}
	const margins = {
		top: marginOf(form.margins.top) ?? 0,
		bottom: marginOf(form.margins.bottom) ?? 0,
		left: marginOf(form.margins.left) ?? 0,
		right: marginOf(form.margins.right) ?? 0,
		header: marginOf(form.margins.header) ?? 0,
		footer: marginOf(form.margins.footer) ?? 0
	}

	// Margins shown rounded are kept as the file has them unless one was changed.
	if (MARGIN_SIDES.some(side => form.margins[side] !== shown.margins[side]) && !sameMargins(margins, setup.margins))
		patch.margins = margins
	if (form.horizontalCentered !== setup.horizontalCentered) patch.horizontalCentered = form.horizontalCentered
	if (form.verticalCentered !== setup.verticalCentered) patch.verticalCentered = form.verticalCentered

	const headerChanged = sectionsChanged(form.header, shown.header)
	const footerChanged = sectionsChanged(form.footer, shown.footer)

	if (headerChanged || footerChanged) {
		const odd = setup.headerFooter.odd

		patch.headerFooter = {
			...setup.headerFooter,
			odd: {
				header: headerChanged ? headerFooterText(form.header) : odd.header,
				footer: footerChanged ? headerFooterText(form.footer) : odd.footer
			}
		}
	}

	const area = printAreaOf(form.printArea, sheet)
	const rows = titleRowsOf(form.titleRows, sheet)
	const cols = titleColsOf(form.titleCols, sheet)

	if (area !== "invalid" && !sameAreas(area, setup.printArea)) patch.printArea = area
	if (rows !== "invalid" && !sameSpan(rows, setup.titleRows)) patch.titleRows = rows
	if (cols !== "invalid" && !sameSpan(cols, setup.titleCols)) patch.titleCols = cols

	return Object.keys(patch).length === 0 ? null : patch
}
