import { BUNDLED_FAMILY_LABELS, type PdfFontMatch } from "./fontMatch"
import type { BundledFamily } from "../fonts/substitutes"

// Page marks: a watermark across each page, a header and footer (six slots, with page numbers), and Bates numbers
// (a prefix, a zero-padded counter and a suffix in one slot). What a mark says on each page and where it sits are
// decided here; pageMarkLayout.ts lays the text out, dom/pdfedit grafts it. Positions are the page's display space
// (points, y down, origin at the top-left of the page as shown, after /Rotate). Specs arrive structured-cloned:
// parsePageMarks checks them.

export type PdfMarkSlot = "topLeft" | "topCenter" | "topRight" | "bottomLeft" | "bottomCenter" | "bottomRight"

export const PDF_MARK_SLOTS: readonly PdfMarkSlot[] = ["topLeft", "topCenter", "topRight", "bottomLeft", "bottomCenter", "bottomRight"]

export type PdfMarkFace = "sans" | "serif" | "mono"

export const PDF_MARK_FACES: readonly PdfMarkFace[] = ["sans", "serif", "mono"]

export interface PdfMarkStyle {
	readonly face: PdfMarkFace
	readonly bold: boolean
	// Points per em.
	readonly size: number
	// 0xRRGGBB.
	readonly color: number
	// 0..1 (constant alpha).
	readonly opacity: number
}

// Points kept clear from the page's edges.
export interface PdfMarkMargin {
	readonly x: number
	readonly y: number
}

export interface PdfWatermarkSpec {
	readonly kind: "watermark"
	readonly text: string
	// Degrees, counter-clockwise (45 rises from bottom left to top right), about the page's centre.
	readonly angle: number
	readonly style: PdfMarkStyle
}

export interface PdfHeaderFooterSpec {
	readonly kind: "headerFooter"
	// Each slot's text; PDF_MARK_TOKENS stand for numbers.
	readonly slots: Readonly<Partial<Record<PdfMarkSlot, string>>>
	// The number the first marked page gets.
	readonly firstNumber: number
	readonly margin: PdfMarkMargin
	readonly style: PdfMarkStyle
}

export interface PdfBatesSpec {
	readonly kind: "bates"
	readonly prefix: string
	readonly suffix: string
	// The first marked page's number.
	readonly start: number
	// The number is padded with zeros to this many digits.
	readonly digits: number
	readonly slot: PdfMarkSlot
	readonly margin: PdfMarkMargin
	readonly style: PdfMarkStyle
}

export type PdfPageMarks = PdfWatermarkSpec | PdfHeaderFooterSpec | PdfBatesSpec

export type PdfPageMarksKind = PdfPageMarks["kind"]

// The header and footer's numbers: the page's number, and the last marked page's number.
export const PDF_MARK_TOKENS = { page: "{page}", pages: "{pages}" } as const

export const PDF_MARK_TEXT_MAX = 1000
export const PDF_MARK_SIZE_MIN = 4
export const PDF_MARK_SIZE_MAX = 500
export const PDF_MARK_MARGIN_MAX = 1000
export const PDF_MARK_NUMBER_MAX = 999_999_999_999
export const PDF_MARK_DIGITS_MAX = 15
// Baseline to baseline, per em.
export const PDF_MARK_LINE_HEIGHT = 1.2
// The baseline below the top of a line and above its bottom, per em (the bundled faces' ascent and descent, rounded).
const ASCENT = 0.8
const DESCENT = 0.2
// A watermark line's visual middle above its baseline, per em (half the cap height).
const MIDDLE = 0.35

const FAMILIES: Readonly<Record<PdfMarkFace, BundledFamily>> = { sans: "arimo", serif: "tinos", mono: "cousine" }

// The bundled face a mark is set in.
export function markFont(style: PdfMarkStyle): PdfFontMatch {
	const family = FAMILIES[style.face]

	return { family, label: BUNDLED_FAMILY_LABELS[family], bold: style.bold, italic: false, substitute: false, original: "" }
}

// 0xRRGGBBAA for the PDF writer.
export function markColor(style: PdfMarkStyle): number {
	return ((style.color & 0xffffff) * 256 + Math.round(style.opacity * 255)) >>> 0
}

// The Bates number of the `ordinal`th marked page (0-based).
export function batesNumber(spec: Pick<PdfBatesSpec, "prefix" | "suffix" | "start" | "digits">, ordinal: number): string {
	return `${spec.prefix}${String(spec.start + ordinal).padStart(spec.digits, "0")}${spec.suffix}`
}

const TOKEN = /\{(page|pages)\}/gu

// A header or footer slot's text on the `ordinal`th of `count` marked pages.
export function expandMarkText(text: string, firstNumber: number, ordinal: number, count: number): string {
	return text.replace(TOKEN, (_, token: string) => String(token === "page" ? firstNumber + ordinal : firstNumber + count - 1))
}

export interface PdfMarkText {
	readonly slot: PdfMarkSlot | "center"
	readonly text: string
}

// What the `ordinal`th of `count` marked pages shows, slot by slot (empty texts left out).
export function pageMarkTexts(spec: PdfPageMarks, ordinal: number, count: number): PdfMarkText[] {
	switch (spec.kind) {
		case "watermark":
			return spec.text.trim().length === 0 ? [] : [{ slot: "center", text: spec.text }]
		case "bates":
			return [{ slot: spec.slot, text: batesNumber(spec, ordinal) }]
		case "headerFooter":
			return PDF_MARK_SLOTS.flatMap(slot => {
				const text = spec.slots[slot]

				return text === undefined || text.trim().length === 0
					? []
					: [{ slot, text: expandMarkText(text, spec.firstNumber, ordinal, count) }]
			})
	}
}

// Every character a spec can draw on any page (its texts, and the digits numbers are made of): what the fonts load.
export function markCharacters(spec: PdfPageMarks): string {
	switch (spec.kind) {
		case "watermark":
			return spec.text
		case "bates":
			return `${spec.prefix}${spec.suffix}0123456789`
		case "headerFooter":
			return `${PDF_MARK_SLOTS.map(slot => spec.slots[slot] ?? "").join("")}0123456789`
	}
}

export interface PdfMarkLinePlacement {
	// The baseline's start (display space, points).
	readonly origin: readonly [number, number]
	// Unit vector along the baseline.
	readonly direction: readonly [number, number]
}

// Where each line of a slot's text goes on a page of `width` × `height` points: `widths` are the lines' widths at
// `size`. Header lines stack down from the top margin, footer lines up from the bottom margin; a watermark's block is
// centred on the page and turned by `angle` about the centre.
export function placeMarkLines(
	slot: PdfMarkSlot | "center",
	widths: readonly number[],
	page: { readonly width: number; readonly height: number },
	size: number,
	margin: PdfMarkMargin,
	angle = 0
): PdfMarkLinePlacement[] {
	const lineHeight = size * PDF_MARK_LINE_HEIGHT
	const count = widths.length

	if (slot === "center") {
		const radians = (angle * Math.PI) / 180
		// y down: counter-clockwise on the page is a negative y component.
		const dx = Math.cos(radians)
		const dy = -Math.sin(radians)
		const cx = page.width / 2
		const cy = page.height / 2

		return widths.map((width, index) => {
			// Along the text's "down" (-dy, dx): the line's place in the block, its baseline below its middle.
			const down = (index - (count - 1) / 2) * lineHeight + MIDDLE * size

			return { origin: [cx - (width / 2) * dx - down * dy, cy - (width / 2) * dy + down * dx], direction: [dx, dy] }
		})
	}

	const top = slot.startsWith("top")

	return widths.map((width, index) => {
		const y = top
			? margin.y + ASCENT * size + index * lineHeight
			: page.height - margin.y - DESCENT * size - (count - 1 - index) * lineHeight
		const x = slot.endsWith("Left") ? margin.x : slot.endsWith("Right") ? page.width - margin.x - width : (page.width - width) / 2

		return { origin: [x, y], direction: [1, 0] }
	})
}

// --- Checks of structured-cloned specs ---

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isNumberIn(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
	return isNumberIn(value, min, max) && Number.isInteger(value)
}

function isMarkText(value: unknown): value is string {
	return typeof value === "string" && value.length <= PDF_MARK_TEXT_MAX
}

function isSlot(value: unknown): value is PdfMarkSlot {
	return PDF_MARK_SLOTS.some(slot => slot === value)
}

function parseStyle(value: unknown): PdfMarkStyle | null {
	if (!isRecord(value)) return null

	const { face, bold, size, color, opacity } = value
	const found = PDF_MARK_FACES.find(candidate => candidate === face)

	if (
		found === undefined ||
		typeof bold !== "boolean" ||
		!isNumberIn(size, PDF_MARK_SIZE_MIN, PDF_MARK_SIZE_MAX) ||
		!isIntegerIn(color, 0, 0xffffff) ||
		!isNumberIn(opacity, 0, 1)
	)
		return null

	return { face: found, bold, size, color, opacity }
}

function parseMargin(value: unknown): PdfMarkMargin | null {
	if (!isRecord(value)) return null

	const { x, y } = value

	return isNumberIn(x, 0, PDF_MARK_MARGIN_MAX) && isNumberIn(y, 0, PDF_MARK_MARGIN_MAX) ? { x, y } : null
}

// A well-formed spec that draws something, else null.
export function parsePageMarks(value: unknown): PdfPageMarks | null {
	if (!isRecord(value)) return null

	const style = parseStyle(value["style"])

	if (style === null) return null

	switch (value["kind"]) {
		case "watermark": {
			const { text, angle } = value

			return isMarkText(text) && text.trim().length > 0 && isNumberIn(angle, -360, 360)
				? { kind: "watermark", text, angle, style }
				: null
		}
		case "headerFooter": {
			const { slots, firstNumber } = value
			const margin = parseMargin(value["margin"])

			if (!isRecord(slots) || margin === null || !isIntegerIn(firstNumber, 0, PDF_MARK_NUMBER_MAX)) return null

			const parsed: Partial<Record<PdfMarkSlot, string>> = {}

			for (const [key, text] of Object.entries(slots)) {
				if (!isSlot(key) || !isMarkText(text)) return null
				if (text.trim().length > 0) parsed[key] = text
			}

			return Object.keys(parsed).length === 0 ? null : { kind: "headerFooter", slots: parsed, firstNumber, margin, style }
		}
		case "bates": {
			const { prefix, suffix, start, digits, slot } = value
			const margin = parseMargin(value["margin"])

			return isMarkText(prefix) &&
				isMarkText(suffix) &&
				isIntegerIn(start, 0, PDF_MARK_NUMBER_MAX) &&
				isIntegerIn(digits, 1, PDF_MARK_DIGITS_MAX) &&
				isSlot(slot) &&
				margin !== null
				? { kind: "bates", prefix, suffix, start, digits, slot, margin, style }
				: null
		}
		default:
			return null
	}
}
