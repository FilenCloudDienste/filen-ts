import type { PdfRect } from "./state"

// Finding where a flat form wants fields, from what its page draws (page space: points, origin top left, y down):
// runs of underscores and box characters in its text, empty boxes and blank rules in its line art. Each place becomes
// a text field or a check box, named by the text beside it. Places that overlap a field the page has, or one found
// before them, are left out.

export interface DetectChar {
	readonly c: string
	// The character's box (its advance by the font's ascent and descent).
	readonly rect: PdfRect
}

// A horizontal line of text, its characters in reading order.
export interface DetectLine {
	readonly chars: readonly DetectChar[]
}

// A horizontal rule and a vertical one, as stroked or drawn as thin fills.
export interface DetectRule {
	readonly x0: number
	readonly x1: number
	readonly y: number
}

export interface DetectVertical {
	readonly x: number
	readonly y0: number
	readonly y1: number
}

export interface DetectInput {
	// The page's box: [0, 0, width, height].
	readonly box: PdfRect
	readonly lines: readonly DetectLine[]
	// Stroked axis-aligned rectangles.
	readonly boxes: readonly PdfRect[]
	readonly rules: readonly DetectRule[]
	readonly verticals: readonly DetectVertical[]
	// The fields' widgets the page has.
	readonly existing: readonly PdfRect[]
}

export interface PdfDetectedField {
	readonly kind: "text" | "checkbox"
	readonly rect: PdfRect
	// The text beside it ("" when none).
	readonly label: string
}

// The most fields one page gets.
export const PDF_DETECT_MAX_PER_PAGE = 500

// Characters drawn as an empty box (ballot box, white squares).
const BOX_GLYPHS: ReadonlySet<string> = new Set(["☐", "□", "▢", "◻", "◽", "❏", "❐", "❑", "❒", "⬜"])
const MIN_UNDERSCORES = 3
const MIN_UNDERSCORE_WIDTH = 18
const CHECK_MIN = 6
const CHECK_MAX = 24
const TEXT_MIN_HEIGHT = 9
const TEXT_MAX_HEIGHT = 48
const TEXT_MIN_WIDTH = 36
const FIELD_HEIGHT = 18
const FIELD_MAX_HEIGHT = 22
// How far a label may sit from its field, and its longest text.
const LABEL_GAP = 200
const LABEL_ABOVE = 14
const LABEL_MAX = 60
// The share of the smaller of two rects their overlap may cover before one is dropped.
const OVERLAP = 0.2

function area(rect: PdfRect): number {
	return Math.max(0, rect[2] - rect[0]) * Math.max(0, rect[3] - rect[1])
}

function overlaps(a: PdfRect, b: PdfRect): boolean {
	const width = Math.min(a[2], b[2]) - Math.max(a[0], b[0])
	const height = Math.min(a[3], b[3]) - Math.max(a[1], b[1])

	if (width <= 0 || height <= 0) return false

	return width * height > OVERLAP * Math.max(1, Math.min(area(a), area(b)))
}

function inside(rect: PdfRect, box: PdfRect): boolean {
	return rect[0] >= box[0] - 0.5 && rect[1] >= box[1] - 0.5 && rect[2] <= box[2] + 0.5 && rect[3] <= box[3] + 0.5
}

function blank(c: string): boolean {
	return c.trim().length === 0
}

function isFill(c: string): boolean {
	return c === "_" || BOX_GLYPHS.has(c)
}

// A label from raw text: whitespace collapsed, a trailing colon or leader dropped, at most LABEL_MAX characters.
export function cleanLabel(text: string, keep: "start" | "end"): string {
	const collapsed = text
		.replace(/\s+/gu, " ")
		.trim()
		.replace(/[\s:.…]+$/u, "")
		.trim()

	if (collapsed.length <= LABEL_MAX) return collapsed

	const cut = keep === "end" ? collapsed.slice(collapsed.length - LABEL_MAX) : collapsed.slice(0, LABEL_MAX)

	return cut.trim()
}

// The text of `line` before x (after the last fill run before it).
function textBefore(line: DetectLine, x: number): string {
	let text = ""

	for (const char of line.chars) {
		if (char.rect[2] > x + 1) break

		text = isFill(char.c) ? "" : text + char.c
	}

	return cleanLabel(text, "end")
}

// The text of `line` after x, up to the next fill.
function textAfter(line: DetectLine, x: number): string {
	let text = ""

	for (const char of line.chars) {
		if (char.rect[0] < x - 1) continue
		if (isFill(char.c)) break

		text += char.c
	}

	return cleanLabel(text, "start")
}

interface LineBox {
	readonly line: DetectLine
	readonly rect: PdfRect
}

function lineBoxes(lines: readonly DetectLine[]): LineBox[] {
	const boxes: LineBox[] = []

	for (const line of lines) {
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity

		for (const { rect } of line.chars) {
			x0 = Math.min(x0, rect[0])
			y0 = Math.min(y0, rect[1])
			x1 = Math.max(x1, rect[2])
			y1 = Math.max(y1, rect[3])
		}

		if (x0 < x1) boxes.push({ line, rect: [x0, y0, x1, y1] })
	}

	return boxes
}

// Whether a visible character's centre lies inside `rect`.
function hasText(lines: readonly LineBox[], rect: PdfRect): boolean {
	for (const { line, rect: bounds } of lines) {
		if (bounds[2] < rect[0] || bounds[0] > rect[2] || bounds[3] < rect[1] || bounds[1] > rect[3]) continue

		for (const { c, rect: char } of line.chars) {
			const x = (char[0] + char[2]) / 2
			const y = (char[1] + char[3]) / 2

			if (!blank(c) && x > rect[0] && x < rect[2] && y > rect[1] && y < rect[3]) return true
		}
	}

	return false
}

// The text naming a field: on its row to its left, else just above it.
function labelOf(lines: readonly LineBox[], rect: PdfRect): string {
	const middle = (rect[1] + rect[3]) / 2
	let best: { readonly label: string; readonly gap: number } | null = null

	for (const { line, rect: bounds } of lines) {
		if (bounds[1] > middle || bounds[3] < middle || bounds[0] >= rect[0]) continue

		const label = textBefore(line, rect[0])
		const end = line.chars.reduce(
			(last, char) => (char.rect[2] <= rect[0] + 1 && !blank(char.c) ? Math.max(last, char.rect[2]) : last),
			-Infinity
		)
		const gap = rect[0] - end

		if (label.length > 0 && gap <= LABEL_GAP && (best === null || gap < best.gap)) best = { label, gap }
	}

	if (best !== null) return best.label

	for (const { line, rect: bounds } of lines) {
		if (bounds[3] > rect[1] + 1 || bounds[3] < rect[1] - LABEL_ABOVE || bounds[2] < rect[0] || bounds[0] > rect[2]) continue

		const label = cleanLabel(line.chars.map(char => char.c).join(""), "start")

		if (label.length > 0) return label
	}

	return ""
}

function underscoreFields(lines: readonly LineBox[]): PdfDetectedField[] {
	const found: PdfDetectedField[] = []

	for (const { line } of lines) {
		const chars = line.chars
		let start = 0

		while (start < chars.length) {
			if (chars[start]?.c !== "_") {
				start++

				continue
			}

			let end = start

			while (chars[end + 1]?.c === "_") end++

			const first = chars[start]
			const last = chars[end]

			if (
				first !== undefined &&
				last !== undefined &&
				end - start + 1 >= MIN_UNDERSCORES &&
				last.rect[2] - first.rect[0] >= MIN_UNDERSCORE_WIDTH
			) {
				const bottom = Math.max(first.rect[3], last.rect[3])
				const height = Math.min(FIELD_MAX_HEIGHT, Math.max(12, first.rect[3] - first.rect[1]))
				const before = textBefore(line, first.rect[0])

				found.push({ kind: "text", rect: [first.rect[0], bottom - height, last.rect[2], bottom], label: before })
			}

			start = end + 1
		}
	}

	return found
}

function glyphFields(lines: readonly LineBox[]): PdfDetectedField[] {
	const found: PdfDetectedField[] = []

	for (const { line } of lines) {
		for (const char of line.chars) {
			if (!BOX_GLYPHS.has(char.c)) continue

			const [x0, y0, x1, y1] = char.rect
			const height = y1 - y0
			const side = Math.min(CHECK_MAX, Math.max(CHECK_MIN, Math.min(x1 - x0, height * 0.8)))
			// The square stands on the baseline (about a fifth of the box above its bottom).
			const baseline = y1 - height * 0.2
			const cx = (x0 + x1) / 2

			found.push({ kind: "checkbox", rect: [cx - side / 2, baseline - side, cx + side / 2, baseline], label: textAfter(line, x1) })
		}
	}

	return found
}

function boxFields(input: DetectInput, lines: readonly LineBox[]): PdfDetectedField[] {
	const found: PdfDetectedField[] = []

	for (const rect of input.boxes) {
		const width = rect[2] - rect[0]
		const height = rect[3] - rect[1]

		if (hasText(lines, rect)) continue

		if (
			width >= CHECK_MIN &&
			width <= CHECK_MAX &&
			height >= CHECK_MIN &&
			height <= CHECK_MAX &&
			Math.abs(width - height) <= 0.2 * Math.max(width, height)
		) {
			const middle = (rect[1] + rect[3]) / 2
			const row = lines.find(({ rect: bounds }) => bounds[1] <= middle && bounds[3] >= middle && bounds[2] > rect[2])

			found.push({ kind: "checkbox", rect, label: row === undefined ? "" : textAfter(row.line, rect[2]) })

			continue
		}

		if (height < TEXT_MIN_HEIGHT || height > TEXT_MAX_HEIGHT || width < Math.max(TEXT_MIN_WIDTH, 2.5 * height)) continue

		const field: PdfRect = [rect[0] + 1, rect[1] + 1, rect[2] - 1, rect[3] - 1]

		found.push({ kind: "text", rect: field, label: labelOf(lines, field) })
	}

	return found
}

// The most horizontal bands the verticals are indexed in (a band is at least MIN_BAND points tall).
const MAX_BANDS = 256
const MIN_BAND = 16

// The vertical lines by horizontal band, each band's sorted by x: a rule looks only at the lines of its band, from the
// first right of its start.
interface VerticalBands {
	readonly size: number
	readonly bands: ReadonlyMap<number, readonly DetectVertical[]>
}

function verticalBands(verticals: readonly DetectVertical[], box: PdfRect): VerticalBands {
	const size = Math.max(MIN_BAND, (box[3] - box[1]) / MAX_BANDS)
	const bands = new Map<number, DetectVertical[]>()
	// Bands off the page are never looked at (a field there is dropped).
	const top = Math.floor((box[1] - 1) / size)
	const bottom = Math.floor((box[3] + 1) / size)

	for (const line of verticals) {
		const last = Math.min(bottom, Math.floor((line.y1 + 1) / size))

		for (let band = Math.max(top, Math.floor((line.y0 - 1) / size)); band <= last; band++) {
			const lines = bands.get(band)

			if (lines === undefined) bands.set(band, [line])
			else lines.push(line)
		}
	}

	for (const lines of bands.values()) lines.sort((a, b) => a.x - b.x)

	return { size, bands }
}

// A rule some vertical line crosses or meets inside its ends belongs to a table's grid.
function inGrid(rule: DetectRule, index: VerticalBands): boolean {
	const lines = index.bands.get(Math.floor(rule.y / index.size))

	if (lines === undefined) return false

	const start = rule.x0 + 2
	let low = 0
	let high = lines.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((lines[middle]?.x ?? Infinity) > start) high = middle
		else low = middle + 1
	}

	for (let at = low; at < lines.length; at++) {
		const line = lines[at]

		if (line === undefined || line.x >= rule.x1 - 2) break
		if (line.y0 <= rule.y + 1 && line.y1 >= rule.y - 1) return true
	}

	return false
}

function ruleFields(input: DetectInput, lines: readonly LineBox[]): PdfDetectedField[] {
	const found: PdfDetectedField[] = []
	const grid = input.rules.length > 0 ? verticalBands(input.verticals, input.box) : null

	for (const rule of input.rules) {
		if (rule.x1 - rule.x0 < TEXT_MIN_WIDTH || (grid !== null && inGrid(rule, grid))) continue

		let ceiling = -Infinity
		let underlines = false

		for (const { line, rect: bounds } of lines) {
			if (bounds[2] <= rule.x0 + 1 || bounds[0] >= rule.x1 - 1 || bounds[1] >= rule.y) continue

			for (const { c, rect } of line.chars) {
				if (blank(c) || rect[2] <= rule.x0 + 1 || rect[0] >= rule.x1 - 1 || rect[1] >= rule.y) continue
				// Text standing on the rule: the rule underlines it.
				if (rect[3] > rule.y - 8) underlines = true
				else ceiling = Math.max(ceiling, rect[3])
			}
		}

		if (underlines) continue

		const height = Math.min(FIELD_HEIGHT, rule.y - ceiling - 1)

		if (height < TEXT_MIN_HEIGHT) continue

		const rect: PdfRect = [rule.x0, rule.y - height, rule.x1, rule.y - 0.5]

		found.push({ kind: "text", rect, label: labelOf(lines, rect) })
	}

	return found
}

// The fields a page's drawing asks for, in the order found (underscores, box characters, boxes, rules), none
// overlapping another or a field the page has, at most PDF_DETECT_MAX_PER_PAGE.
export function detectFormFields(input: DetectInput): PdfDetectedField[] {
	const lines = lineBoxes(input.lines)
	const candidates = [...underscoreFields(lines), ...glyphFields(lines), ...boxFields(input, lines), ...ruleFields(input, lines)]
	const kept: PdfDetectedField[] = []

	for (const candidate of candidates) {
		if (kept.length >= PDF_DETECT_MAX_PER_PAGE) break
		if (!inside(candidate.rect, input.box) || area(candidate.rect) <= 0) continue
		if (input.existing.some(rect => overlaps(rect, candidate.rect))) continue
		if (kept.some(field => overlaps(field.rect, candidate.rect))) continue

		kept.push(candidate)
	}

	return kept
}
