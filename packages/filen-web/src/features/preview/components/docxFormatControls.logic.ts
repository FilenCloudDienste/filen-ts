import type { DocxTextColor, DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { foldDigit } from "@filen/office/core/pdfedit/pageRanges"
import { HIGHLIGHT_SWATCHES, fromTwips, single, type DocxLengthUnit, type DocxSwatch } from "@/features/preview/components/docxEditor.logic"

// The Font group's editable boxes: what a typed size or font name applies. And the Paragraph dialogs' By field.

// Word's size range, 1 to 1638 pt in half-point steps (w:sz is ST_HpsMeasure, half-points).
export const DOCX_MIN_HALF_POINTS = 2
export const DOCX_MAX_HALF_POINTS = 3276

const SIZE_TEXT = /^(?:\d+(?:[.,]\d*)?|[.,]\d+)$/u

const sizeFormats = new Map<string | undefined, Intl.NumberFormat>()

// A size in points as the pickers show it, by the browser's region unless `locale` is given: ungrouped, as
// parseFontSize reads a separator as the decimal one.
export function fontSizeText(halfPoints: number, locale?: string): string {
	let format = sizeFormats.get(locale)

	if (format === undefined) {
		format = new Intl.NumberFormat(locale, { useGrouping: false })
		sizeFormats.set(locale, format)
	}

	return format.format(halfPoints / 2)
}

// A size typed in points (any script's digits; a point, comma or Arabic decimal separator) as half-points, rounded to
// the nearest half point; null for text that is no size or one outside Word's range (the box then shows the size in
// effect again; nothing is clamped).
export function parseFontSize(text: string): number | null {
	const typed = Array.from(text.trim(), foldDigit).join("").replace("\u066b", ".")

	if (!SIZE_TEXT.test(typed)) {
		return null
	}

	const halfPoints = Math.round(Number(typed.replace(",", ".")) * 2)

	return halfPoints >= DOCX_MIN_HALF_POINTS && halfPoints <= DOCX_MAX_HALF_POINTS ? halfPoints : null
}

export interface DocxFontItem {
	// What font.family takes.
	value: string
	label: string
}

// The listed font whose label is exactly what is typed (any case), by its value.
export function listedFont(text: string, items: readonly DocxFontItem[]): string | undefined {
	const lower = text.trim().toLocaleLowerCase()

	return items.find(item => item.label.toLocaleLowerCase() === lower)?.value
}

// A font name typed: a listed font it names, else the name itself, as Word applies a font that is not installed; null
// for nothing typed.
export function typedFont(text: string, items: readonly DocxFontItem[]): string | null {
	const name = text.trim()

	return name === "" ? null : (listedFont(name, items) ?? name)
}

// Whether a font's label matches what is typed: a word of it starts so (any case), as "light" finds Calibri Light.
export function fontMatches(label: string, query: string): boolean {
	const lower = label.toLocaleLowerCase()
	const typed = query.trim().toLocaleLowerCase()

	return lower.startsWith(typed) || lower.includes(` ${typed}`)
}

// Word's own width of a first-line or hanging indent: half an inch.
const SPECIAL_INDENT_TWIPS = 720

// A Paragraph dialog's Special and By fields once `special` is chosen: an empty By takes Word's width; it is `initial`'s
// again without an indent, or back at an indent of several widths (shown empty), so taking a choice back changes nothing.
export function specialIndent<T extends string>(
	special: T,
	form: { readonly by: string },
	initial: { readonly special: T; readonly by: string },
	unit: DocxLengthUnit
): { special: T; by: string } {
	const width = String(fromTwips(SPECIAL_INDENT_TWIPS, unit))
	const empty = form.by.trim() === ""

	if (special !== "firstLine" && special !== "hanging") {
		return { special, by: initial.by }
	}

	if (special === initial.special && initial.by === "" && (empty || form.by === width)) {
		return { special, by: "" }
	}

	return { special, by: empty ? width : form.by }
}

// A colour picked in the font colour grid as the command takes it (none: Automatic).
export function textColor(swatch: DocxSwatch | null): DocxTextColor {
	return swatch === null ? { kind: "auto" } : swatch.color
}

// The selection's text and highlight colours as the colour buttons show them (undefined where they differ).
export function colorsOf(values: DocxValuesSnapshot | undefined) {
	const chosenHighlight = values === undefined ? undefined : single(values.highlight)

	return {
		chosenColor: values === undefined ? undefined : single(values.color),
		chosenHighlight,
		colorRgb: values === undefined ? undefined : single(values.colorRgb),
		highlightRgb:
			chosenHighlight === undefined || chosenHighlight === "none"
				? undefined
				: HIGHLIGHT_SWATCHES.find(swatch => swatch.name === chosenHighlight)?.rgb
	}
}
