import { BidiClass } from "../text/classes"
import { bidiClassTable } from "../text/unicode"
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

// A horizontal line of text, its characters in reading order (on a right-to-left line that order follows no edge: words
// run left, and a blank or a colon may come before the words right of it).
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
// The most characters a page may draw and still be read for fields (a page of more is dense prose, not a form).
export const PDF_DETECT_MAX_CHARS = 50_000
// The most places collected before the overlap checks; later ones are left out.
const MAX_CANDIDATES = 4 * PDF_DETECT_MAX_PER_PAGE
// The most characters and vertical lines the box and rule checks look at on one page; past it, the boxes and rules
// not yet checked are left out (only a page built to stall detection gets near it).
const MAX_VISITS = 2_000_000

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
// The colon and leaders that may come before a right-to-left label in its line's order.
const LEADERS = /^[\s:.…]+/u
const LETTER = /\p{L}/u
// How far a label may sit from its field, and its longest text.
const LABEL_GAP = 200
const LABEL_ABOVE = 14
const LABEL_MAX = 60
// The most characters read for a label that is picked by place (blanks collapse, so more than it keeps).
const LABEL_READ = 4 * LABEL_MAX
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
	// How many of its letters are left-to-right and right-to-left ones.
	readonly ltr: number
	readonly rtl: number
	// Its characters' indexes by left edge.
	readonly byX: readonly number[]
}

function lineBoxes(lines: readonly DetectLine[]): LineBox[] {
	const classes = bidiClassTable()
	const boxes: LineBox[] = []

	for (const line of lines) {
		const { chars } = line
		let x0 = Infinity
		let y0 = Infinity
		let x1 = -Infinity
		let y1 = -Infinity
		let ltr = 0
		let rtl = 0

		for (const { c, rect } of chars) {
			const direction = classes.get(c.codePointAt(0) ?? 0)

			if (direction === BidiClass.L) ltr++
			else if (direction === BidiClass.R || direction === BidiClass.AL) rtl++

			x0 = Math.min(x0, rect[0])
			y0 = Math.min(y0, rect[1])
			x1 = Math.max(x1, rect[2])
			y1 = Math.max(y1, rect[3])
		}

		if (x0 >= x1) continue

		const byX = Array.from(chars, (_, index) => index).sort((a, b) => (chars[a]?.rect[0] ?? 0) - (chars[b]?.rect[0] ?? 0))

		boxes.push({ line, rect: [x0, y0, x1, y1], ltr, rtl, byX })
	}

	return boxes
}

// Bands of this many points index the visible characters by the rows their boxes span: a rule looks at the band it
// sits on and the one above, a box at the few its height spans.
const CHAR_BAND = 20
// A character spanning more bands than this (a huge glyph) is kept apart, and every look includes it.
const CHAR_MAX_BANDS = 4

// The visible characters by band, and what is left of the page's visit budget.
interface CharIndex {
	readonly bands: ReadonlyMap<number, readonly DetectChar[]>
	readonly tall: readonly DetectChar[]
	left: number
}

function charIndex(lines: readonly LineBox[]): CharIndex {
	const bands = new Map<number, DetectChar[]>()
	const tall: DetectChar[] = []

	for (const { line } of lines) {
		for (const char of line.chars) {
			if (blank(char.c)) continue

			const first = Math.floor(char.rect[1] / CHAR_BAND)
			const last = Math.floor(char.rect[3] / CHAR_BAND)

			// Not finite, upside down or huge: looked at by every query.
			if (!(last - first >= 0 && last - first < CHAR_MAX_BANDS)) {
				tall.push(char)

				continue
			}

			for (let band = first; band <= last; band++) {
				const chars = bands.get(band)

				if (chars === undefined) bands.set(band, [char])
				else chars.push(char)
			}
		}
	}

	return { bands, tall, left: MAX_VISITS }
}

// Charges `count` visits to the page's budget; false when it would run out (and then it has).
function spend(index: CharIndex, count: number): boolean {
	if (count > index.left) {
		index.left = 0

		return false
	}

	index.left -= count

	return true
}

// Calls `visit` with every visible character whose box may reach rows y0 to y1 (one spanning two bands twice); false
// when the visit budget ran out first.
function eachChar(index: CharIndex, y0: number, y1: number, visit: (char: DetectChar) => void): boolean {
	if (!spend(index, index.tall.length)) return false

	for (const char of index.tall) visit(char)

	const first = Math.floor(y0 / CHAR_BAND)
	const last = Math.floor(y1 / CHAR_BAND)

	if (!(last - first >= 0 && last - first <= TEXT_MAX_HEIGHT / CHAR_BAND + 1)) return true

	for (let band = first; band <= last; band++) {
		const chars = index.bands.get(band)

		if (chars === undefined) continue
		if (!spend(index, chars.length)) return false

		for (const char of chars) visit(char)
	}

	return true
}

// Whether a visible character's centre lies inside `rect` (at most TEXT_MAX_HEIGHT tall); null when the visit budget
// ran out.
function hasText(index: CharIndex, rect: PdfRect): boolean | null {
	let found = false
	const complete = eachChar(index, rect[1], rect[3], ({ rect: char }) => {
		const x = (char[0] + char[2]) / 2
		const y = (char[1] + char[3]) / 2

		if (x > rect[0] && x < rect[2] && y > rect[1] && y < rect[3]) found = true
	})

	return complete ? found : null
}

// A place found: its label is worked out only for the places kept.
interface Candidate {
	readonly kind: PdfDetectedField["kind"]
	readonly rect: PdfRect
	// The line its underscores or box character are part of, which alone names it; null: any line on its row does.
	readonly line: LineBox | null
	// Its left and right edges as drawn.
	readonly x0: number
	readonly x1: number
}

interface Page {
	readonly lines: readonly LineBox[]
	readonly fields: readonly Candidate[]
	// Whether most of its letters are right-to-left ones, and whether most of any line's are.
	readonly rtl: boolean
	readonly someRtl: boolean
}

type Side = "left" | "right"

interface Beside {
	readonly label: string
	// How far from the field the text starts.
	readonly gap: number
	readonly line: LineBox
}

function onRow(rect: PdfRect, middle: number): boolean {
	return rect[1] <= middle && rect[3] >= middle
}

// How far a character starts from x on one side of it.
function distance(rect: PdfRect, x: number, side: Side): number {
	return side === "right" ? rect[0] - x : x - rect[2]
}

// Where in `byX` the visible character nearest to x on one side stands, or -1.
function placeBeside({ byX, line: { chars } }: LineBox, x: number, side: Side): number {
	const right = side === "right"
	const edge = right ? x - 1 : x + 1
	let low = 0
	let high = byX.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((chars[byX[middle] ?? 0]?.rect[0] ?? 0) >= edge) high = middle
		else low = middle + 1
	}

	for (let at = right ? low : low - 1; at >= 0 && at < byX.length; at += right ? 1 : -1) {
		const char = chars[byX[at] ?? 0]

		if (char !== undefined && !blank(char.c) && distance(char.rect, x, side) >= -1) return at
	}

	return -1
}

// The text from `place` in `byX` away from x, picked by where it stands: up to `stop` from x, the next fill or a gap
// wider than the text is tall (another field's place), in the line's order.
function textFrom({ byX, line: { chars } }: LineBox, place: number, x: number, side: Side, keep: "start" | "end", stop: number): string {
	const right = side === "right"
	const picked: number[] = []
	// How far from x the text reaches, once it is more than a colon or leaders.
	let end = Infinity

	for (let at = place; at >= 0 && at < byX.length && picked.length < LABEL_READ; at += right ? 1 : -1) {
		const index = byX[at] ?? 0
		const char = chars[index]

		if (char === undefined) break

		const { c, rect } = char
		const near = distance(rect, x, side)

		if (near < -1) continue
		if (near >= stop || isFill(c) || near - end > rect[3] - rect[1]) break

		picked.push(index)

		const far = right ? rect[2] - x : x - rect[0]

		if (end !== Infinity) end = Math.max(end, far)
		else if (!LEADERS.test(c)) end = far
	}

	const text = picked
		.sort((a, b) => a - b)
		.map(index => chars[index]?.c ?? "")
		.join("")

	return cleanLabel(text.replace(LEADERS, ""), keep)
}

// The nearest text of `row` on one side of x, for `field`.
function nearest(page: Page, row: readonly LineBox[], field: Candidate, x: number, side: Side): Beside | null {
	const check = field.kind === "checkbox"
	const usual = check === (side === "right")
	const limit = check || field.line !== null ? Infinity : LABEL_GAP
	const keep = check ? "start" : "end"
	const byPlace = ({ ltr, rtl }: LineBox): boolean => !usual || rtl > ltr
	let best: Beside | null = null

	for (const line of row) {
		const { chars } = line.line
		const place = placeBeside(line, x, side)
		const char = chars[line.byX[place] ?? -1]

		if (char === undefined) continue

		const gap = distance(char.rect, x, side)

		if (gap > limit || (best !== null && gap >= best.gap)) continue

		const label = byPlace(line)
			? textFrom(line, place, x, side, keep, Infinity)
			: check
				? textAfter(line.line, x)
				: textBefore(line.line, x)

		if (label.length > 0) best = { label, gap, line }
	}

	if (best === null || !byPlace(best.line)) return best

	// A drawn box or rule leaves no more than a blank in a right-to-left line: the text ends at the next one past its start.
	const { gap, line } = best
	const middle = (field.rect[1] + field.rect[3]) / 2
	let stop = Infinity

	for (const { rect } of page.fields) {
		const at = distance(rect, x, side)

		if (at > gap && at < stop && onRow(rect, middle)) stop = at
	}

	if (stop === Infinity) return best

	const label = textFrom(line, placeBeside(line, x, side), x, side, keep, stop)

	return label.length > 0 ? { label, gap, line } : null
}

// Whether a field with text on both its sides is named as on a right-to-left form, by `other`.
function mirrored(page: Page, row: readonly LineBox[], field: Candidate, usual: Beside, other: Beside): boolean {
	const check = field.kind === "checkbox"
	const middle = (field.rect[1] + field.rect[3]) / 2
	let { x0, x1 } = field

	for (const { kind, rect, line, x0: left, x1: right } of page.fields) {
		if (kind !== field.kind || line !== field.line || !onRow(rect, middle)) continue

		x0 = Math.min(x0, left)
		x1 = Math.max(x1, right)
	}

	// Text at only one end of the row's fields: the side their labels are on.
	const before = nearest(page, row, field, x0, "left") !== null
	const after = nearest(page, row, field, x1, "right") !== null

	if (before !== after) return check ? before : after
	if (row.every(line => line.rtl === 0)) return false
	// A check box stands by its own label.
	if (check && Math.abs(usual.gap - other.gap) > (field.rect[3] - field.rect[1]) / 2) return other.gap < usual.gap

	return page.rtl || row.every(line => line.ltr === 0)
}

// The text naming a field: a text field's on its row to its left, else just above it, a check box's on its row to its
// right; on a right-to-left form on the other side.
function labelOf(page: Page, field: Candidate): string {
	const { rect, x0, x1 } = field
	const check = field.kind === "checkbox"
	const middle = (rect[1] + rect[3]) / 2
	let row = field.line === null ? page.lines.filter(line => onRow(line.rect, middle)) : [field.line]

	if (!page.someRtl && check) row = row.filter(line => line.rect[2] > x1).slice(0, 1)

	const usual = check ? nearest(page, row, field, x1, "right") : nearest(page, row, field, x0, "left")
	const beside = !page.someRtl ? null : check ? nearest(page, row, field, x0, "left") : nearest(page, row, field, x1, "right")
	// On a left-to-right page only a right-to-left line's words (not an item's number) may be a label there.
	const other = beside !== null && (page.rtl || (beside.line.rtl > beside.line.ltr && LETTER.test(beside.label))) ? beside : null

	if (usual !== null && other !== null) return mirrored(page, row, field, usual, other) ? other.label : usual.label
	if (usual !== null || other !== null) return (usual ?? other)?.label ?? ""
	if (check || field.line !== null) return ""

	for (const { line, rect: bounds, ltr, rtl } of page.lines) {
		if (bounds[3] > rect[1] + 1 || bounds[3] < rect[1] - LABEL_ABOVE || bounds[2] < rect[0] || bounds[0] > rect[2]) continue

		const text = line.chars.map(char => char.c).join("")
		const label = cleanLabel(rtl > ltr ? text.replace(LEADERS, "") : text, "start")

		if (label.length > 0) return label
	}

	return ""
}

function underscoreFields(lines: readonly LineBox[], found: Candidate[]): void {
	for (const line of lines) {
		if (found.length >= MAX_CANDIDATES) return

		const { chars } = line.line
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
			// Between right-to-left words a run's characters go left.
			let x0 = Infinity
			let x1 = -Infinity

			for (let index = start; index <= end; index++) {
				const rect = chars[index]?.rect

				if (rect === undefined) continue

				x0 = Math.min(x0, rect[0])
				x1 = Math.max(x1, rect[2])
			}

			if (first !== undefined && last !== undefined && end - start + 1 >= MIN_UNDERSCORES && x1 - x0 >= MIN_UNDERSCORE_WIDTH) {
				const bottom = Math.max(first.rect[3], last.rect[3])
				const height = Math.min(FIELD_MAX_HEIGHT, Math.max(12, first.rect[3] - first.rect[1]))

				found.push({ kind: "text", rect: [x0, bottom - height, x1, bottom], line, x0, x1 })

				if (found.length >= MAX_CANDIDATES) return
			}

			start = end + 1
		}
	}
}

function glyphFields(lines: readonly LineBox[], found: Candidate[]): void {
	for (const line of lines) {
		for (const char of line.line.chars) {
			if (found.length >= MAX_CANDIDATES) return
			if (!BOX_GLYPHS.has(char.c)) continue

			const [x0, y0, x1, y1] = char.rect
			const height = y1 - y0
			const side = Math.min(CHECK_MAX, Math.max(CHECK_MIN, Math.min(x1 - x0, height * 0.8)))
			// The square stands on the baseline (about a fifth of the box above its bottom).
			const baseline = y1 - height * 0.2
			const cx = (x0 + x1) / 2

			found.push({
				kind: "checkbox",
				rect: [cx - side / 2, baseline - side, cx + side / 2, baseline],
				line,
				x0,
				x1
			})
		}
	}
}

// False when the visit budget ran out (the rules are then not looked at).
function boxFields(input: DetectInput, index: CharIndex, found: Candidate[]): boolean {
	for (const rect of input.boxes) {
		if (found.length >= MAX_CANDIDATES) return true

		const width = rect[2] - rect[0]
		const height = rect[3] - rect[1]
		const check =
			width >= CHECK_MIN &&
			width <= CHECK_MAX &&
			height >= CHECK_MIN &&
			height <= CHECK_MAX &&
			Math.abs(width - height) <= 0.2 * Math.max(width, height)

		if (!check && (height < TEXT_MIN_HEIGHT || height > TEXT_MAX_HEIGHT || width < Math.max(TEXT_MIN_WIDTH, 2.5 * height))) continue

		const filled = hasText(index, rect)

		if (filled === null) return false
		if (filled) continue

		if (check) {
			found.push({ kind: "checkbox", rect, line: null, x0: rect[0], x1: rect[2] })

			continue
		}

		const field: PdfRect = [rect[0] + 1, rect[1] + 1, rect[2] - 1, rect[3] - 1]

		found.push({ kind: "text", rect: field, line: null, x0: field[0], x1: field[2] })
	}

	return true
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

// A rule some vertical line crosses or meets inside its ends belongs to a table's grid; null when the visit budget ran
// out.
function inGrid(rule: DetectRule, index: VerticalBands, chars: CharIndex): boolean | null {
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

	let at = low

	for (; at < lines.length; at++) {
		const line = lines[at]

		if (line === undefined || line.x >= rule.x1 - 2) break
		if (line.y0 <= rule.y + 1 && line.y1 >= rule.y - 1) return spend(chars, at - low + 1) ? true : null
	}

	return spend(chars, at - low) ? false : null
}

function ruleFields(input: DetectInput, index: CharIndex, found: Candidate[]): void {
	const grid = input.rules.length > 0 ? verticalBands(input.verticals, input.box) : null

	for (const rule of input.rules) {
		if (found.length >= MAX_CANDIDATES) return
		if (rule.x1 - rule.x0 < TEXT_MIN_WIDTH) continue

		const gridded = grid === null ? false : inGrid(rule, grid, index)

		if (gridded === null) return
		if (gridded) continue

		let ceiling = -Infinity
		let underlines = false
		// Text more than FIELD_HEIGHT + 1 above the rule leaves the field its full height, so only the bands from there
		// down to the rule matter.
		const complete = eachChar(index, rule.y - FIELD_HEIGHT - 1, rule.y, ({ rect }) => {
			if (rect[2] <= rule.x0 + 1 || rect[0] >= rule.x1 - 1 || rect[1] >= rule.y) return
			// Text standing on the rule: the rule underlines it.
			if (rect[3] > rule.y - 8) underlines = true
			else ceiling = Math.max(ceiling, rect[3])
		})

		if (!complete) return
		if (underlines) continue

		const height = Math.min(FIELD_HEIGHT, rule.y - ceiling - 1)

		if (height < TEXT_MIN_HEIGHT) continue

		const rect: PdfRect = [rule.x0, rule.y - height, rule.x1, rule.y - 0.5]

		found.push({ kind: "text", rect, line: null, x0: rule.x0, x1: rule.x1 })
	}
}

// The number of characters in `lines`, or Infinity past PDF_DETECT_MAX_CHARS.
function charCount(lines: readonly DetectLine[]): number {
	let count = 0

	for (const line of lines) {
		count += line.chars.length

		if (count > PDF_DETECT_MAX_CHARS) return Infinity
	}

	return count
}

// The fields a page's drawing asks for, in the order found (underscores, box characters, boxes, rules), none
// overlapping another or a field the page has, at most PDF_DETECT_MAX_PER_PAGE. A page of more than
// PDF_DETECT_MAX_CHARS characters gets none.
export function detectFormFields(input: DetectInput): PdfDetectedField[] {
	if (charCount(input.lines) > PDF_DETECT_MAX_CHARS) return []

	const lines = lineBoxes(input.lines)
	const index = charIndex(lines)
	const candidates: Candidate[] = []

	underscoreFields(lines, candidates)
	glyphFields(lines, candidates)

	if (boxFields(input, index, candidates)) ruleFields(input, index, candidates)

	const kept: Candidate[] = []

	for (const candidate of candidates) {
		if (kept.length >= PDF_DETECT_MAX_PER_PAGE) break
		if (!inside(candidate.rect, input.box) || area(candidate.rect) <= 0) continue
		if (input.existing.some(rect => overlaps(rect, candidate.rect))) continue
		if (kept.some(field => overlaps(field.rect, candidate.rect))) continue

		kept.push(candidate)
	}

	const letters = lines.reduce((balance, { ltr, rtl }) => balance + rtl - ltr, 0)
	const page: Page = { lines, fields: candidates, rtl: letters > 0, someRtl: lines.some(({ ltr, rtl }) => rtl > ltr) }

	return kept.map(field => ({ kind: field.kind, rect: field.rect, label: labelOf(page, field) }))
}
