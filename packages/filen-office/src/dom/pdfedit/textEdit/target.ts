import type * as Mupdf from "mupdf"
import { isMatchedFace, matchPdfFont, pdfFontFace, type PdfFontMatch } from "../../../core/pdfedit/fontMatch"
import type { TextOverlayFrame } from "../../../core/pdfedit/textLayout"
import { readStext, type PdfQuad, type PdfRect, type StextBlock, type StextChar, type StextLine, type StextPage } from "./stext"

// What a click on a page can edit: the text block (or line) under the point, read from MuPDF's structured text, with
// what the editor is prefilled with (text, size, colour, bold/italic, the closest bundled family) and the frame the
// new text is laid out in. Of a block with lines side by side (a table's cells, a bullet and its item) it is the line at
// the point, with those that continue it. Text that cannot be replaced faithfully is refused: glyphs drawn as shapes (no
// text under the point, but filled outlines), Type 3 fonts (glyphs are drawings), vertical writing, and baselines that
// bend (characters off their line, or lines of one block not parallel). Everything here is display space (points, y down,
// as the page is shown) and plain data, so a target crosses the worker boundary as it is.

export interface TextEditChar {
	readonly c: string
	readonly x: number
	readonly y: number
	readonly quad: PdfQuad
}

// Where other text stands (a line, or a glyph turned by a right angle), from the first baseline's start: how far along
// it starts and ends, and how far under it its top and baseline are (points).
export interface TextPlace {
	readonly start: number
	readonly end: number
	readonly top: number
	readonly bottom: number
}

export interface TextEditTarget {
	// The text the editor starts with: the block's lines joined by line feeds, a space where glyphs leave a word gap.
	readonly text: string
	// The glyphs the edit replaces, in reading order, and each one's offset in `text`.
	readonly chars: readonly TextEditChar[]
	readonly offsets: readonly number[]
	// Where the new text goes (core/pdfedit/textLayout.ts); width null for a single line, as long as its text.
	readonly frame: TextOverlayFrame
	// How far a line may grow past the block's start and end edges, to other text beside it or the page's edge.
	readonly clear: readonly [number, number]
	// How far under the first baseline another line may stand before the page's edge.
	readonly below: number
	// The other text at the block's lines and lower. Without what already prints over other text (a watermark).
	readonly others: readonly TextPlace[]
	// The block shows more than one font, size or colour (a face in several subsets is one font, as are a font and the one
	// an edit sets in its place, and blanks show none): laid out again it keeps only the commonest.
	readonly mixed: boolean
	// Axis-aligned bounds of the glyphs, for placing the editor; `angle` is the baseline's rotation, degrees clockwise.
	readonly bounds: PdfRect
	readonly angle: number
	readonly size: number
	readonly color: number
	readonly font: PdfFontMatch
	// The document's font name, as MuPDF reports it.
	readonly fontName: string
	// The page's display size, the size of the overlay page the new text is laid out on.
	readonly pageWidth: number
	readonly pageHeight: number
}

export type TextEditRefusal = "cantEdit"

export type TextEditHit =
	| { readonly kind: "target"; readonly target: TextEditTarget }
	| { readonly kind: "refused"; readonly reason: TextEditRefusal }
	// Nothing at the point: the place for new text ("Add text").
	| { readonly kind: "none" }

export interface HitTestOptions {
	// "block" (default): the block under the point, or its paragraph there where lines stand side by side; "line": only the
	// line.
	readonly unit?: "block" | "line"
}

// Points of slack around a block's box when hit-testing.
const HIT_SLACK = 2
// A character further off its line's baseline than this share of its size bends the line; lines no further off each
// other's share one.
const BASELINE_TOLERANCE = 0.25
// Lines whose directions' cross product exceeds this are not parallel.
const PARALLEL_TOLERANCE = 0.02
// A gap wider than this share of the size between two glyphs is a word space.
export const WORD_GAP = 0.2
// Consecutive lines whose baselines are closer than this share of the size stand side by side (a table's cells).
export const SAME_ROW = 0.5
// Of the size: a gap in a line wider than this is no hole a word left.
const HOLE_WIDTH = 8
// Of the size: the gaps between a justified line's words differ by less than this.
const EVEN_SPACES = 0.1
// What numbers or marks a list's item: "-", "1.", "2.1", "(a)", "iv)".
const ITEM_MARK = /^(?:\P{L}{1,5}|\(?(?:\p{L}|[ivxIVX]+)[.)])$/u
// Of the size: kept between a line that grows and the text beside it or the page's edge.
export const CLEAR_MARGIN = 0.5
// Of the size: baselines closer than this print over each other.
export const ROW_CLEARANCE = 0.9
// A block narrower than this many ems is short lines set one under the other (an address, a heading, labels), not a
// paragraph wrapped at its edge: its lines may grow past it.
const PARAGRAPH_WIDTH = 15
// Of the smaller glyph's size, along and across the baseline: two glyphs that share more print over each other.
const PRINTED_OVER = [0.2, 0.3] as const
// Text this many times larger than the text it prints over is a mark across the page, not in the way of an edit.
const MARK_SCALE = 1.5
// Of the size: how close to a line, and how near its baseline, text drawn out of order continues that line.
const JOIN_GAP = 0.5
const JOIN_BASELINE = 0.05
// Of the size: neighbours on a line may share this much.
const JOIN_OVERLAP = 0.1
// Of the size: text further from a line's box than this never continues it. More than JOIN_GAP, a box says little.
const JOIN_REACH = 2
// Points: sizes closer than this look the same.
const SAME_SIZE = 0.1
// Filled outlines no taller than this (points) under the point read as text drawn as shapes.
const SHAPE_TEXT_MAX_HEIGHT = 72
const TYPE3_NAME = /^Type3\b/u

export function hitTestText(page: Mupdf.PDFPage, point: readonly [number, number], options: HitTestOptions = {}): TextEditHit {
	const stext = joinLines(readStext(page))
	const [px, py] = point
	const found = textAt(stext, px, py)

	if (found !== null) {
		const bounds = page.getBounds()

		return targetOf(stext, linesToEdit(found, px, py, options.unit), bounds[2], bounds[3])
	}

	// No text under the point: outlines there are text drawn as shapes (or a drawing; neither can be edited as text).
	const shapes = readStext(page, true).vectors.some(
		vector => !vector.rectangle && vector.bbox[3] - vector.bbox[1] <= SHAPE_TEXT_MAX_HEIGHT && inside(vector.bbox, px, py, 0)
	)

	return shapes ? { kind: "refused", reason: "cantEdit" } : { kind: "none" }
}

interface TextAt {
	readonly block: StextBlock
	// The line whose box holds the point.
	readonly line?: StextLine
}

// The smallest text at a point, so that a mark across the page does not hide what it prints over or under; between
// lines, the block with the smallest box there.
function textAt({ blocks }: StextPage, px: number, py: number): TextAt | null {
	let found: TextAt | null = null
	let least = Infinity

	for (const block of blocks) {
		for (const line of block.lines) {
			const size = sizeAt(line, px, py)

			if (size < least) {
				least = size
				found = { block, line }
			}
		}
	}

	if (found !== null) return found

	for (const block of blocks) {
		const [x0, y0, x1, y1] = block.bbox
		const area = (x1 - x0) * (y1 - y0)

		if (area < least && isBeside(block, px, py)) {
			least = area
			found = { block }
		}
	}

	return found
}

// The size of a line's glyph at a point, or as much larger as a mark's in a gap between its words; Infinity where the
// line's box does not reach.
function sizeAt({ chars, dir }: StextLine, px: number, py: number): number {
	if (!isAt(chars, dir, px, py, 0)) return Infinity

	const glyph = chars.find(char => isInked(char) && isAt([char], dir, px, py, 0))

	return glyph?.size ?? MARK_SCALE * Math.max(...chars.map(({ size }) => size))
}

// Whether a point is in a block's box or right beside it; beside its lines where they are turned by anything but a
// right angle, as the box then holds mostly blank page.
function isBeside({ bbox, lines }: StextBlock, px: number, py: number): boolean {
	const used = lines.filter(line => line.chars.length > 0)
	const isTurned = used.some(line => Math.min(...unit(line.dir).map(Math.abs)) > PARALLEL_TOLERANCE)

	return isTurned ? used.some(line => isAt(line.chars, line.dir, px, py, HIT_SLACK)) : used.length > 0 && inside(bbox, px, py, HIT_SLACK)
}

// The lines an edit at a point is about: the block's, or where they stand side by side only the one there (else the
// nearest of the nearest row) and those that continue it, as set one under the other they would print over the rows below.
function linesToEdit({ block: { lines }, line }: TextAt, px: number, py: number, wanted: HitTestOptions["unit"]): readonly StextLine[] {
	const inked = lines.filter(({ chars }) => chars.some(isInked))

	if (wanted !== "line" && !standSideBySide(inked)) return lines

	const at = line !== undefined && inked.includes(line) ? line : nearestTo(inked, px, py)

	if (at === undefined) return lines
	if (wanted === "line") return [at]

	const [dx, dy] = unit(at.dir)
	const index = inked.indexOf(at)
	const run = paragraphOf(
		inked.map(other => startOf(other, dx, dy)),
		index,
		index,
		at.chars[0]?.size ?? 0,
		dx,
		dy
	)

	return run === null ? [at] : inked.slice(run[0], run[1] + 1)
}

function nearestTo(lines: readonly StextLine[], px: number, py: number): StextLine | undefined {
	let nearest: StextLine | undefined
	let [nextTo, off] = [Infinity, Infinity]

	for (const line of lines) {
		const [reach, down] = distanceTo(line.chars, line.dir, px, py)

		if (down < off || (down === off && reach < nextTo)) {
			nearest = line
			nextTo = reach
			off = down
		}
	}

	return nearest
}

// Where a line's text begins, on its baseline.
function startOf(line: StextLine, dx: number, dy: number): { readonly x: number; readonly y: number } {
	const chars = logicalOrder(line, dx, dy)
	const from = chars[0] ?? { x: 0, y: 0 }
	const reach = extent(chars, from, dx, dy)[readsLeftward(chars, dx, dy) ? 1 : 0]

	return { x: from.x + reach * dx, y: from.y + reach * dy }
}

// The first and last of the lines under each other around those from `first` to `last`: each begins under the one before,
// with no other line beside it. `starts` is where each line's text begins. Null when the lines given do not.
export function paragraphOf(
	starts: readonly { readonly x: number; readonly y: number }[],
	first: number,
	last: number,
	size: number,
	dx: number,
	dy: number
): readonly [number, number] | null {
	const continues = (index: number): boolean => {
		const start = starts[index]
		const above = starts[index - 1]

		return (
			start !== undefined &&
			above !== undefined &&
			across(start.x, start.y, above, dx, dy) > SAME_ROW * size &&
			Math.abs(along(start.x, start.y, above, dx, dy)) <= SAME_ROW * size &&
			starts.every(other => other === start || onNextRow(other, start, size, dx, dy))
		)
	}

	for (let index = first + 1; index <= last; index++) if (!continues(index)) return null

	while (continues(first)) first--
	while (continues(last + 1)) last++

	return [first, last]
}

interface RowPart {
	readonly start: number
	readonly end: number
	readonly row: number
	readonly size: number
	readonly chars: readonly StextChar[]
}

interface RowGap {
	// The index of its row.
	readonly at: number
	readonly start: number
	readonly end: number
	readonly before: RowPart
	readonly after: RowPart
	// Nothing follows `after` on the row.
	readonly isLast: boolean
}

// Whether lines of a block stand beside each other on one baseline (a table's cells, a bullet and its item), rather than
// as the parts of a running line with a hole in it, left by a word replaced by a shorter one. A hole is narrow and the
// text after it does not line up with another row's, as in a column. A row without a hole there runs across it: the next
// one above or below, past others with holes. Or all are the rows of a wrapped paragraph. Evenly wide gaps in a line that
// fills a block with an unbroken one are the word spaces of justified text. Not asked of lines that are not parallel, or
// vertical: such a block is refused as a whole.
function standSideBySide(lines: readonly StextLine[]): boolean {
	const origin = lines[0]?.chars[0]
	const [dx, dy] = unit(lines[0]?.dir ?? [1, 0])

	if (origin === undefined) return false
	if (lines.some(line => line.wmode !== 0 || Math.abs(turnOf(line, dx, dy)[1]) > PARALLEL_TOLERANCE)) return false

	const parts = lines.flatMap(({ chars }): RowPart[] => {
		const [head] = chars
		const [start, end] = extent(chars.filter(isInked), origin, dx, dy)

		return head === undefined ? [] : [{ start, end, row: across(head.x, head.y, origin, dx, dy), size: head.size, chars }]
	})
	const rows = rowsOf(parts)

	if (rows.length === parts.length) return false

	const from = Math.min(...parts.map(part => part.start))
	const edge = Math.max(...parts.map(part => part.end))
	const fills = (row: readonly RowPart[], at: number): boolean => {
		const [head] = row
		const slack = SAME_ROW * (head?.size ?? 0)

		// The first line of a paragraph may be indented.
		return (at === 0 || (head?.start ?? 0) - from <= slack) && edge - Math.max(...row.map(part => part.end)) <= slack
	}
	const isRunning = rows.some((row, at) => row.length === 1 && at > 0 && fills(row, at))
	const gaps = rows.flatMap((row, at) => {
		const own = gapsOf(row, at)
		const widths = own.map(gap => gap.end - gap.start)
		const [smallest, widest] = [Math.min(...widths), Math.max(...widths)]
		const isSpaced = own.length > 1 && widest - smallest <= EVEN_SPACES * (row[0]?.size ?? 0)

		return isRunning && isSpaced && fills(row, at) ? [] : own
	})

	// Whether a row ends where a paragraph is wrapped: the next row's first word would not have fit.
	const isWrapped = (at: number): boolean => {
		const last = rows[at]?.at(-1)
		const [next] = rows[at + 1] ?? []
		const blank = next?.chars.findIndex(char => !isInked(char)) ?? -1
		const [start, end] = next === undefined ? [0, 0] : extent(next.chars.slice(0, blank < 1 ? undefined : blank), origin, dx, dy)

		return last !== undefined && edge - from >= PARAGRAPH_WIDTH * last.size && last.end + (end - start) + last.size > edge
	}
	const linesUp = (gap: RowGap, other: RowGap): boolean => {
		const near = (a: number, b: number): boolean => Math.abs(a - b) <= SAME_ROW * gap.before.size

		if (gap.at === other.at) return false
		if (near(gap.end, other.end)) return true

		return (
			Math.abs(gap.at - other.at) === 1 &&
			(near(gap.after.end, other.after.end) || near((gap.end + gap.after.end) / 2, (other.end + other.after.end) / 2))
		)
	}
	const overlaps = (gap: RowGap, at: number): boolean =>
		gaps.some(other => other.at === at && other.start < gap.end && other.end > gap.start)
	const isRunAcross = (gap: RowGap, step: 1 | -1): boolean => {
		const middle = (gap.start + gap.end) / 2
		let at = gap.at + step

		while (overlaps(gap, at)) at += step

		return rows[at]?.some(part => part.start <= middle && part.end >= middle) ?? false
	}

	return gaps.some(gap => {
		const { at, end, before } = gap
		const text = before.chars.map(char => char.c).join("")

		if (end - gap.start > HOLE_WIDTH * before.size || ITEM_MARK.test(text.trim())) return true
		if (rows.some(([first], row) => row !== at && first !== undefined && Math.abs(first.start - end) <= SAME_ROW * before.size))
			return true

		const aligned = gaps.filter(other => linesUp(gap, other))

		// Wrapped rows all end at the paragraph's edge.
		if (isRunAcross(gap, -1) || isRunAcross(gap, 1))
			return aligned.some(other => !(gap.isLast && other.isLast && isWrapped(at) && isWrapped(other.at)))

		// Or every row has a hole there.
		return aligned.length > 0 || !(overlaps(gap, at - 1) || overlaps(gap, at + 1)) || !isWrapped(Math.min(at, rows.length - 2))
	})
}

// The parts of each baseline from its start to its end, the rows from the first down.
function rowsOf(parts: readonly RowPart[]): RowPart[][] {
	const rows: RowPart[][] = []

	for (const part of parts.toSorted((a, b) => a.row - b.row)) {
		const row = rows.at(-1)
		const [head] = row ?? []

		if (row !== undefined && head !== undefined && part.row - head.row <= BASELINE_TOLERANCE * Math.min(part.size, head.size))
			row.push(part)
		else rows.push([part])
	}

	return rows.map(row => row.sort((a, b) => a.start - b.start))
}

function gapsOf(row: readonly RowPart[], at: number): RowGap[] {
	const gaps: RowGap[] = []
	let [before] = row

	for (const [index, after] of row.entries()) {
		if (before === undefined || index === 0) continue
		if (after.start >= before.end)
			gaps.push({ at, start: before.end, end: after.start, before, after, isLast: index === row.length - 1 })
		if (after.end >= before.end) before = after
	}

	return gaps
}

// Whether a point is in the box around glyphs that runs along `dir`, or no further than `slack` from it.
function isAt(chars: readonly StextChar[], dir: readonly [number, number], px: number, py: number, slack: number): boolean {
	return Math.max(...distanceTo(chars, dir, px, py)) <= slack
}

// How far a point is from the box around glyphs that runs along `dir`, along it and across; 0 inside it. Glyphs without
// a size or width run nowhere and are nowhere near.
function distanceTo(chars: readonly StextChar[], dir: readonly [number, number], px: number, py: number): readonly [number, number] {
	const [dx, dy] = unit(dir)

	if (dx === 0 && dy === 0) return [Infinity, Infinity]

	const point = { x: px, y: py }
	let [start, end, top, bottom] = [Infinity, -Infinity, Infinity, -Infinity]

	for (const { quad } of chars) {
		for (let k = 0; k < 8; k += 2) {
			const [x, y] = [quad[k] ?? 0, quad[k + 1] ?? 0]
			const reach = along(x, y, point, dx, dy)
			const down = across(x, y, point, dx, dy)

			start = Math.min(start, reach)
			end = Math.max(end, reach)
			top = Math.min(top, down)
			bottom = Math.max(bottom, down)
		}
	}

	return [Math.max(start, -end, 0), Math.max(top, -bottom, 0)]
}

// The part of a target from text offset `start` to `end` (a word or a selection inside the block), laid out on the
// first selected glyph's baseline from its start edge (to its end edge in a line read from the right), without wrapping.
// Null when the range holds no glyph.
export function narrowTarget(target: TextEditTarget, start: number, end: number): TextEditTarget | null {
	const chars: TextEditChar[] = []
	const offsets: number[] = []

	target.offsets.forEach((offset, index) => {
		const char = target.chars[index]

		if (char !== undefined && offset >= start && offset < end) {
			chars.push(char)
			offsets.push(offset - start)
		}
	})

	const first = chars[0]

	if (first === undefined) return null

	const [dx, dy] = target.frame.direction
	const [startEdge, endEdge] = extent(chars, first, dx, dy)
	const origin: [number, number] = [first.x + startEdge * dx, first.y + startEdge * dy]
	const lineStart = target.text.lastIndexOf("\n", start - 1) + 1
	const lineEnd = lineEndAt(target.text, start)
	const line = target.chars.filter((_char, index) => {
		const offset = target.offsets[index] ?? -1

		return offset >= lineStart && offset < lineEnd
	})
	const leftward = readsLeftward(line, dx, dy)

	return {
		...target,
		text: target.text.slice(start, end),
		chars,
		offsets,
		frame: {
			origin,
			direction: target.frame.direction,
			width: null,
			lineHeight: target.frame.lineHeight,
			rightToLeft: leftward,
			...(leftward ? { end: endEdge - startEdge } : {})
		},
		bounds: quadBounds(chars.map(char => char.quad))
	}
}

// Whether the target's lines are wrapped at its width, rather than each as long as its text.
export function wrapsText({ frame, size }: Pick<TextEditTarget, "frame" | "size">): boolean {
	return frame.width !== null && frame.width >= PARAGRAPH_WIDTH * size
}

// The frame for new text placed at `point` (the top-left of the first line, display space), horizontal.
export function newTextFrame(point: readonly [number, number], size: number, width: number | null = null): TextOverlayFrame {
	return { origin: [point[0], point[1] + size * 0.8], direction: [1, 0], width, lineHeight: size * 1.2 }
}

// Where the text line holding `offset` ends (its line feed, or the text's end).
export function lineEndAt(text: string, offset: number): number {
	const end = text.indexOf("\n", offset)

	return end === -1 ? text.length : end
}

// How far the glyphs reach along the baseline, from `from`.
export function extent(
	chars: readonly TextEditChar[],
	from: { readonly x: number; readonly y: number },
	dx: number,
	dy: number
): [number, number] {
	let start = Infinity
	let end = -Infinity

	for (const { quad } of chars) {
		const left = along(quad[0], quad[1], from, dx, dy)
		const right = along(quad[2], quad[3], from, dx, dy)

		start = Math.min(start, left, right)
		end = Math.max(end, left, right)
	}

	return [start, end]
}

// Whether the glyphs' line comes after `previous`'s, not beside it on the same baseline.
export function onNextRow(
	previous: { readonly x: number; readonly y: number },
	char: { readonly x: number; readonly y: number },
	size: number,
	dx: number,
	dy: number
): boolean {
	return Math.abs(across(char.x, char.y, previous, dx, dy)) > SAME_ROW * size
}

// A line whose reading order runs against its baseline (right-to-left text).
function readsLeftward(chars: readonly { readonly x: number; readonly y: number }[], dx: number, dy: number): boolean {
	const first = chars[0]
	const last = chars[chars.length - 1]

	return first !== undefined && last !== undefined && along(last.x, last.y, first, dx, dy) < 0
}

export function targetOf(stext: StextPage, lines: readonly StextLine[], pageWidth: number, pageHeight: number): TextEditHit {
	const used = lines.filter(line => line.chars.length > 0)
	const firstLine = used[0]
	const firstChar = firstLine?.chars[0]

	if (firstLine === undefined || firstChar === undefined) return { kind: "none" }

	const length = Math.hypot(firstLine.dir[0], firstLine.dir[1]) || 1
	const dx = firstLine.dir[0] / length
	const dy = firstLine.dir[1] / length

	for (const line of used) {
		if (line.wmode !== 0) return refused()
		if (Math.abs(line.dir[0] * dy - line.dir[1] * dx) > PARALLEL_TOLERANCE * Math.hypot(line.dir[0], line.dir[1])) return refused()

		const head = line.chars[0]

		for (const char of line.chars) {
			if (TYPE3_NAME.test(stext.fonts[char.font]?.name ?? "")) return refused()
			if (head !== undefined && Math.abs(across(char.x, char.y, head, dx, dy)) > BASELINE_TOLERANCE * Math.max(char.size, 1))
				return refused()
		}
	}

	let text = ""
	const chars: TextEditChar[] = []
	const offsets: number[] = []
	const styleCounts = new Map<string, { count: number; char: StextChar }>()

	used.forEach((line, index) => {
		if (index > 0) text += "\n"

		let previous: StextChar | undefined

		for (const char of logicalOrder(line, dx, dy)) {
			if (previous !== undefined && previous.c !== " " && char.c !== " " && gap(previous, char, dx, dy) > WORD_GAP * char.size)
				text += " "

			offsets.push(text.length)
			chars.push({ c: char.c, x: char.x, y: char.y, quad: char.quad })
			text += char.c
			previous = char

			const key = `${String(char.font)}/${String(Math.round(char.size * 10))}/${String(char.color)}`
			const style = styleCounts.get(key)

			if (style === undefined) styleCounts.set(key, { count: 1, char })
			else style.count++
		}
	})

	let dominant: StextChar = firstChar
	let best = 0

	for (const { count, char } of styleCounts.values()) {
		if (count > best) {
			best = count
			dominant = char
		}
	}

	const [minAlong, maxAlong] = extent(chars, firstChar, dx, dy)
	// From each line down to the next: none between lines side by side, or up to another column.
	const steps = used.flatMap(({ chars: [head] }, index) => {
		const above = used[index - 1]?.chars[0]
		const step = head === undefined || above === undefined ? 0 : across(head.x, head.y, above, dx, dy)

		return step > SAME_ROW * dominant.size ? [step] : []
	})
	const firstEnd = lineEndAt(text, 0)
	const leftward = readsLeftward(
		chars.filter((_char, index) => (offsets[index] ?? 0) < firstEnd),
		dx,
		dy
	)
	const origin: [number, number] = [firstChar.x + minAlong * dx, firstChar.y + minAlong * dy]
	const lineHeight = steps.length > 0 ? steps.reduce((sum, step) => sum + step, 0) / steps.length : dominant.size * 1.2
	const traits = stext.fonts[dominant.font] ?? { name: "", bold: false, italic: false, serif: false, mono: false }

	return {
		kind: "target",
		target: {
			text,
			chars,
			offsets,
			frame: {
				// The first line's baseline at the block's start edge.
				origin,
				direction: [dx, dy],
				width: used.length > 1 ? maxAlong - minAlong : null,
				lineHeight,
				...(leftward ? { end: maxAlong - minAlong } : {})
			},
			...clearAround(stext, used, origin, maxAlong - minAlong, dominant.size, [dx, dy], [pageWidth, pageHeight]),
			bounds: quadBounds(chars.map(char => char.quad)),
			angle: (Math.atan2(dy, dx) * 180) / Math.PI,
			size: dominant.size,
			color: dominant.color,
			font: matchPdfFont(traits),
			fontName: traits.name,
			mixed: used.some(line => line.chars.some(char => char.c.trim().length > 0 && !looksLike(stext, char, dominant))),
			pageWidth,
			pageHeight
		}
	}
}

// The page's text with each block that only continues lines of an earlier one put into those: MuPDF starts a block of its
// own for text drawn out of order, such as a word an edit set in the middle of a line.
function joinLines(stext: StextPage): StextPage {
	const blocks: { bbox: PdfRect; lines: StextLine[] }[] = []

	for (const block of stext.blocks) {
		const joined = block.lines.length > 0 && blocks.some(host => joinBlock(host, block.lines))

		if (!joined) blocks.push({ bbox: block.bbox, lines: [...block.lines] })
	}

	return { ...stext, blocks }
}

// Asked for every two blocks of the page, which may hold thousands: nothing is copied or measured for one elsewhere.
function joinBlock(host: { bbox: PdfRect; lines: StextLine[] }, lines: readonly StextLine[]): boolean {
	let joined: readonly StextLine[] = host.lines
	let bbox = host.bbox

	for (const line of lines) {
		if (!isNear(bbox, line)) return false

		const next = withLine(joined, line)

		if (next === null) return false

		joined = next
		bbox = union(bbox, line.bbox)
	}

	host.lines = [...joined]
	host.bbox = bbox

	return true
}

// `lines` with `line` put into the first of them it continues; null when it continues none.
function withLine(lines: readonly StextLine[], line: StextLine): StextLine[] | null {
	for (const [at, other] of lines.entries()) {
		const place = isNear(other.bbox, line) ? placeIn(other, line) : -1

		if (place !== -1) {
			return lines.with(at, { ...other, bbox: union(other.bbox, line.bbox), chars: other.chars.toSpliced(place, 0, ...line.chars) })
		}
	}

	return null
}

// Whether `line` stands close enough to a box to continue text in it.
function isNear(bbox: PdfRect, { bbox: own, chars: [first] }: StextLine): boolean {
	const reach = JOIN_REACH * (first?.size ?? 0)

	return own[0] <= bbox[2] + reach && own[2] >= bbox[0] - reach && own[1] <= bbox[3] + reach && own[3] >= bbox[1] - reach
}

// The index in `host`'s glyphs at which `line` continues it; -1 when it does not. Only for text read from the left.
function placeIn(host: StextLine, line: StextLine): number {
	const head = host.chars[0]
	const first = line.chars[0]

	if (head === undefined || first === undefined || host.wmode !== 0 || line.wmode !== 0) return -1

	const [dx, dy] = unit(host.dir)
	const [cos, sin] = turnOf(line, dx, dy)
	const size = Math.min(head.size, first.size)

	if (cos < 0 || Math.abs(sin) > PARALLEL_TOLERANCE || Math.max(head.size, first.size) >= MARK_SCALE * size) return -1
	if (Math.abs(across(first.x, first.y, head, dx, dy)) > JOIN_BASELINE * size) return -1
	if ([...host.chars, ...line.chars].some(char => (char.bidi & 1) === 1)) return -1

	const inked = line.chars.filter(isInked)

	if (inked.length === 0) return -1

	const [start, end] = extent(inked, head, dx, dy)
	let place = host.chars.length
	let nearest = Infinity

	for (const [index, char] of host.chars.entries()) {
		const [left, right] = extent([char], head, dx, dy)
		const after = left + right > start + end
		const gap = after ? left - end : start - right

		if (isInked(char) && gap < -JOIN_OVERLAP * size) return -1
		if (after) place = Math.min(place, index)

		nearest = Math.min(nearest, gap)
	}

	return nearest <= JOIN_GAP * size ? place : -1
}

function isInked(char: { readonly c: string }): boolean {
	return char.c.trim().length > 0
}

function unit([x, y]: readonly [number, number]): readonly [number, number] {
	const length = Math.hypot(x, y) || 1

	return [x / length, y / length]
}

// The cosine and sine of the angle from a direction to the line's.
function turnOf(line: StextLine, dx: number, dy: number): readonly [number, number] {
	const [x, y] = unit(line.dir)

	return [x * dx + y * dy, y * dx - x * dy]
}

function union(a: PdfRect, b: PdfRect): PdfRect {
	return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
}

// Whether text of `dominant`'s style, laid out again, shows `char` as it is.
function looksLike({ fonts }: StextPage, char: StextChar, dominant: StextChar): boolean {
	if (char.color !== dominant.color || Math.abs(char.size - dominant.size) >= SAME_SIZE) return false
	if (char.font === dominant.font) return true

	const [font, other] = [fonts[char.font], fonts[dominant.font]]

	return (
		font !== undefined &&
		other !== undefined &&
		(pdfFontFace(font.name) === pdfFontFace(other.name) || isMatchedFace(font, matchPdfFont(other)))
	)
}

interface PlacedLine {
	readonly own: boolean
	readonly upright: boolean
	readonly glyphs: readonly (TextPlace & { readonly size: number })[]
	readonly place: TextPlace
}

// TextEditTarget.clear, .below and .others of the lines `used`, `width` wide from `start`.
function clearAround(
	stext: StextPage,
	used: readonly StextLine[],
	start: readonly [number, number],
	width: number,
	size: number,
	[dx, dy]: readonly [number, number],
	page: readonly [number, number]
): Pick<TextEditTarget, "clear" | "below" | "others"> {
	const origin = { x: start[0], y: start[1] }
	const rows = used.flatMap(({ chars: [head] }) => (head === undefined ? [] : [across(head.x, head.y, origin, dx, dy)]))
	const top = Math.min(...rows) - ROW_CLEARANCE * size
	const last = Math.max(...rows)
	const lines = stext.blocks.flatMap(block => block.lines.flatMap(line => placed(line, used.includes(line), origin, dx, dy)))
	const printsOver = overprinting(lines)
	let before = toPageEdge(start, [-dx, -dy], page)
	let after = toPageEdge([start[0] + width * dx, start[1] + width * dy], [dx, dy], page)
	const others: TextPlace[] = []

	for (const line of lines) {
		if (line.own || line.place.bottom <= top || printsOver(line)) continue

		for (const glyph of line.glyphs) {
			if (glyph.bottom <= top || glyph.top >= last) continue
			if (glyph.start + glyph.end > 2 * width) after = Math.min(after, glyph.start - width)
			else if (glyph.start + glyph.end < 0) before = Math.min(before, -glyph.end)
		}

		if (line.upright) others.push(line.place)
		else others.push(...line.glyphs.map(({ start, end, top, bottom }) => ({ start, end, top, bottom })))
	}

	const margin = CLEAR_MARGIN * size

	return {
		clear: [Math.max(0, before - margin), Math.max(0, after - margin)],
		below: toPageEdge(start, [-dy, dx], page),
		others
	}
}

// Where a line's glyphs stand; none for a blank line, or one turned by anything but a right angle: that is a mark or a
// drawing's label, and a box around it says nothing about where its ink is.
function placed(
	line: StextLine,
	own: boolean,
	origin: { readonly x: number; readonly y: number },
	dx: number,
	dy: number
): readonly PlacedLine[] {
	const [cos, sin] = turnOf(line, dx, dy)

	if (Math.min(Math.abs(cos), Math.abs(sin)) > PARALLEL_TOLERANCE) return []

	const upright = cos > 0.5
	const glyphs = line.chars.filter(isInked).map(char => {
		const { size, quad } = char

		if (upright) {
			const [start, end] = extent([char], origin, dx, dy)
			const row = across(char.x, char.y, origin, dx, dy)

			return { start, end, top: row - ROW_CLEARANCE * size, bottom: row, size }
		}

		const corners = [0, 2, 4, 6].map(at => [quad[at] ?? 0, quad[at + 1] ?? 0] as const)
		const reach = corners.map(([x, y]) => along(x, y, origin, dx, dy))
		const down = corners.map(([x, y]) => across(x, y, origin, dx, dy))

		return { start: Math.min(...reach), end: Math.max(...reach), top: Math.min(...down), bottom: Math.max(...down), size }
	})

	if (glyphs.length === 0) return []

	const place = { start: Infinity, end: -Infinity, top: Infinity, bottom: -Infinity }

	for (const { start, end, top, bottom } of glyphs) {
		place.start = Math.min(place.start, start)
		place.end = Math.max(place.end, end)
		place.top = Math.min(place.top, top)
		place.bottom = Math.max(place.bottom, bottom)
	}

	return [{ own, upright, glyphs, place }]
}

// Whether a line of `lines` prints over another of them (isPrintedOver). A page may hold thousands: only those standing
// as high as it are compared, looked up among lines of about the same height, so that one mark across the page does not
// widen the search among the rest.
function overprinting(lines: readonly PlacedLine[]): (line: PlacedLine) => boolean {
	// By the power of two their height comes up to, each from the top of the page down.
	const byHeight = new Map<number, PlacedLine[]>()

	for (const line of lines.toSorted((a, b) => a.place.top - b.place.top)) {
		const height = 2 ** Math.ceil(Math.log2(line.place.bottom - line.place.top))
		const group = byHeight.get(height)

		if (group === undefined) byHeight.set(height, [line])
		else group.push(line)
	}

	return line => {
		for (const [height, group] of byHeight) {
			for (let at = countAbove(group, line.place.bottom) - 1; at >= 0; at--) {
				const other = group[at]

				if (other === undefined || other.place.top + height <= line.place.top) break
				if (other !== line && isPrintedOver(line, other)) return true
			}
		}

		return false
	}
}

// How many of `sorted` (by top) start above `y`.
function countAbove(sorted: readonly PlacedLine[], y: number): number {
	let [from, to] = [0, sorted.length]

	while (from < to) {
		const middle = (from + to) >> 1

		if ((sorted[middle]?.place.top ?? Infinity) < y) from = middle + 1
		else to = middle
	}

	return from
}

// Whether `line` already prints over the edited text, or as a mark over smaller text.
function isPrintedOver(line: PlacedLine, other: PlacedLine): boolean {
	const shares = (a: TextPlace, b: TextPlace, reach: readonly [number, number]): boolean =>
		Math.min(a.end, b.end) - Math.max(a.start, b.start) > reach[0] && Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > reach[1]

	return (
		shares(line.place, other.place, [0, 0]) &&
		line.glyphs.some(glyph =>
			other.glyphs.some(under => {
				const size = Math.min(glyph.size, under.size)

				return (
					(other.own || glyph.size >= MARK_SCALE * under.size) &&
					shares(glyph, under, [PRINTED_OVER[0] * size, PRINTED_OVER[1] * size])
				)
			})
		)
	)
}

// The distance from a point to the page's edge along a unit vector.
function toPageEdge(from: readonly [number, number], direction: readonly [number, number], page: readonly [number, number]): number {
	const reach = ([0, 1] as const).map(axis => {
		const step = direction[axis]

		return step === 0 ? Infinity : ((step > 0 ? page[axis] : 0) - from[axis]) / step
	})

	return Math.max(0, Math.min(...reach))
}

function refused(): TextEditHit {
	return { kind: "refused", reason: "cantEdit" }
}

// Runs of right-to-left glyphs stored left to right (as most producers draw them) are reversed into reading order.
function logicalOrder(line: StextLine, dx: number, dy: number): StextChar[] {
	const out: StextChar[] = []
	const chars = line.chars

	for (let k = 0; k < chars.length;) {
		const char = chars[k]

		if (char === undefined) break

		if ((char.bidi & 1) === 0) {
			out.push(char)
			k++
			continue
		}

		let end = k

		while (end < chars.length && ((chars[end]?.bidi ?? 0) & 1) === 1) end++

		const run = chars.slice(k, end)
		const head = run[0]
		const tail = run[run.length - 1]
		const visual = head !== undefined && tail !== undefined && along(tail.x, tail.y, head, dx, dy) > 0

		out.push(...(visual ? run.reverse() : run))
		k = end
	}

	return out
}

export function along(x: number, y: number, from: { readonly x: number; readonly y: number }, dx: number, dy: number): number {
	return (x - from.x) * dx + (y - from.y) * dy
}

export function across(x: number, y: number, from: { readonly x: number; readonly y: number }, dx: number, dy: number): number {
	return (y - from.y) * dx - (x - from.x) * dy
}

// Distance along the baseline between two glyphs' facing edges.
function gap(a: StextChar, b: StextChar, dx: number, dy: number): number {
	const aEnd = Math.max(along(a.quad[0], a.quad[1], a, dx, dy), along(a.quad[2], a.quad[3], a, dx, dy))
	const aStart = Math.min(along(a.quad[0], a.quad[1], a, dx, dy), along(a.quad[2], a.quad[3], a, dx, dy))
	const bStart = Math.min(along(b.quad[0], b.quad[1], a, dx, dy), along(b.quad[2], b.quad[3], a, dx, dy))
	const bEnd = Math.max(along(b.quad[0], b.quad[1], a, dx, dy), along(b.quad[2], b.quad[3], a, dx, dy))

	return bStart >= aStart ? bStart - aEnd : aStart - bEnd
}

function inside(rect: PdfRect, x: number, y: number, slack: number): boolean {
	return x >= rect[0] - slack && x <= rect[2] + slack && y >= rect[1] - slack && y <= rect[3] + slack
}

export function quadBounds(quads: readonly PdfQuad[]): PdfRect {
	let x0 = Infinity
	let y0 = Infinity
	let x1 = -Infinity
	let y1 = -Infinity

	for (const quad of quads) {
		for (let k = 0; k < 8; k += 2) {
			x0 = Math.min(x0, quad[k] ?? x0)
			x1 = Math.max(x1, quad[k] ?? x1)
			y0 = Math.min(y0, quad[k + 1] ?? y0)
			y1 = Math.max(y1, quad[k + 1] ?? y1)
		}
	}

	return [x0, y0, x1, y1]
}
