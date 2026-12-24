import { parsePageRanges, type PageRangeResult } from "@filen/office/core/pdfedit/pageRanges"
import {
	PDF_MARK_DIGITS_MAX,
	PDF_MARK_MARGIN_MAX,
	PDF_MARK_NUMBER_MAX,
	PDF_MARK_SIZE_MAX,
	PDF_MARK_SIZE_MIN,
	PDF_MARK_SLOTS,
	parsePageMarks,
	type PdfMarkFace,
	type PdfMarkSlot,
	type PdfPageMarks,
	type PdfPageMarksKind
} from "@filen/office/core/pdfedit"
import { rangesToPages } from "@filen/office/core/pdfedit/pageOrder"

// The Watermark, Header & Footer and Bates numbering dialogs' form: what the user typed, kept as typed, and the plan
// it makes (the pages, and the spec the engine lays out), null while something is not valid.

export type PageMarksPages = "all" | "range"

export interface PageMarksForm {
	readonly kind: PdfPageMarksKind
	readonly pages: PageMarksPages
	readonly range: string
	// Watermark.
	readonly text: string
	readonly angle: string
	// Percent.
	readonly opacity: string
	// Header and footer.
	readonly slots: Readonly<Record<PdfMarkSlot, string>>
	readonly firstNumber: string
	// Bates numbering.
	readonly prefix: string
	readonly suffix: string
	readonly start: string
	readonly digits: string
	readonly slot: PdfMarkSlot
	// Every kind.
	readonly face: PdfMarkFace
	readonly bold: boolean
	readonly size: string
	// #rrggbb.
	readonly color: string
	// Points from the page's edges (header, footer, Bates).
	readonly margin: string
}

const NO_SLOTS: Readonly<Record<PdfMarkSlot, string>> = {
	topLeft: "",
	topCenter: "",
	topRight: "",
	bottomLeft: "",
	bottomCenter: "",
	bottomRight: ""
}

// Half an inch.
const MARGIN = "36"

// `footer`: the text a header and footer start with in the footer's center.
export function defaultPageMarksForm(kind: PdfPageMarksKind, footer = ""): PageMarksForm {
	const common = {
		kind,
		pages: "all" as const,
		range: "",
		text: "",
		angle: "45",
		opacity: "30",
		slots: NO_SLOTS,
		firstNumber: "1",
		prefix: "",
		suffix: "",
		start: "1",
		digits: "6",
		slot: "bottomRight" as const,
		face: "sans" as const,
		bold: false,
		size: "10",
		color: "#000000",
		margin: MARGIN
	}

	switch (kind) {
		case "watermark":
			return { ...common, size: "72", color: "#808080", bold: true }
		case "headerFooter":
			return { ...common, slots: { ...NO_SLOTS, bottomCenter: footer } }
		case "bates":
			return common
	}
}

// A whole number typed (digits only) within min..max, else null.
function wholeNumber(text: string, min: number, max: number): number | null {
	const trimmed = text.trim()

	if (!/^\d{1,15}$/u.test(trimmed)) return null

	const value = Number(trimmed)

	return value >= min && value <= max ? value : null
}

// A number typed (an optional sign, digits and one decimal point) within min..max, else null.
function decimal(text: string, min: number, max: number): number | null {
	const trimmed = text.trim()

	if (!/^-?(\d{1,6}(\.\d*)?|\.\d+)$/u.test(trimmed)) return null

	const value = Number(trimmed)

	return value >= min && value <= max ? value : null
}

function color(text: string): number | null {
	return /^#[0-9a-f]{6}$/iu.test(text) ? Number.parseInt(text.slice(1), 16) : null
}

// The pages the marks go on (0-based), or the range's error; every page when "all".
export function pageMarksPages(form: PageMarksForm, pageCount: number): readonly number[] | Extract<PageRangeResult, { ok: false }> {
	if (form.pages === "all") return Array.from({ length: pageCount }, (_, index) => index)

	const parsed = parsePageRanges(form.range, pageCount)

	return parsed.ok ? rangesToPages(parsed.ranges) : parsed
}

// The fields of the form that are not valid (shown as errors), by name.
export type PageMarksField = "range" | "text" | "angle" | "opacity" | "slots" | "firstNumber" | "start" | "digits" | "size" | "margin"

export interface PageMarksPlan {
	readonly pages: readonly number[]
	readonly spec: PdfPageMarks
}

export interface PageMarksCheck {
	readonly plan: PageMarksPlan | null
	readonly invalid: ReadonlySet<PageMarksField>
}

export function checkPageMarks(form: PageMarksForm, pageCount: number): PageMarksCheck {
	const invalid = new Set<PageMarksField>()
	const pages = pageMarksPages(form, pageCount)
	const size = decimal(form.size, PDF_MARK_SIZE_MIN, PDF_MARK_SIZE_MAX)
	const margin = decimal(form.margin, 0, PDF_MARK_MARGIN_MAX)
	const rgb = color(form.color) ?? 0

	if (!Array.isArray(pages)) invalid.add("range")
	if (size === null) invalid.add("size")

	const style = { face: form.face, bold: form.bold, size: size ?? PDF_MARK_SIZE_MIN, color: rgb, opacity: 1 }
	let spec: unknown = null

	switch (form.kind) {
		case "watermark": {
			const angle = decimal(form.angle, -360, 360)
			const opacity = wholeNumber(form.opacity, 1, 100)

			if (form.text.trim().length === 0) invalid.add("text")
			if (angle === null) invalid.add("angle")
			if (opacity === null) invalid.add("opacity")

			spec = { kind: "watermark", text: form.text, angle: angle ?? 0, style: { ...style, opacity: (opacity ?? 100) / 100 } }
			break
		}
		case "headerFooter": {
			const firstNumber = wholeNumber(form.firstNumber, 0, PDF_MARK_NUMBER_MAX)

			if (PDF_MARK_SLOTS.every(slot => form.slots[slot].trim().length === 0)) invalid.add("slots")
			if (firstNumber === null) invalid.add("firstNumber")
			if (margin === null) invalid.add("margin")

			spec = {
				kind: "headerFooter",
				slots: form.slots,
				firstNumber: firstNumber ?? 0,
				margin: { x: margin ?? 0, y: margin ?? 0 },
				style
			}
			break
		}
		case "bates": {
			const start = wholeNumber(form.start, 0, PDF_MARK_NUMBER_MAX)
			const digits = wholeNumber(form.digits, 1, PDF_MARK_DIGITS_MAX)

			if (start === null) invalid.add("start")
			if (digits === null) invalid.add("digits")
			if (margin === null) invalid.add("margin")

			spec = {
				kind: "bates",
				prefix: form.prefix,
				suffix: form.suffix,
				start: start ?? 0,
				digits: digits ?? 1,
				slot: form.slot,
				margin: { x: margin ?? 0, y: margin ?? 0 },
				style
			}
			break
		}
	}

	// The engine's own check decides: the form never sends what the engine refuses.
	const parsed = invalid.size === 0 ? parsePageMarks(spec) : null

	return { plan: parsed !== null && Array.isArray(pages) ? { pages, spec: parsed } : null, invalid }
}
