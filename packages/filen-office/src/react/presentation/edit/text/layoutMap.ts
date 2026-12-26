import type { Node } from "prosemirror-model"
import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FRAGMENT_LEVEL_SHIFT,
	FragmentFloat,
	FragmentInt,
	FragmentKind,
	HitTester,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt,
	MeasureCache,
	StyleTable,
	TextLayout,
	lineEndX,
	type TextMeasurer
} from "../../../../core/text/index"
import {
	TEXT_STYLE_FLOATS,
	TEXT_STYLE_INTS,
	TextStyleFloat,
	TextStyleInt,
	type TransferableTextLayout
} from "../../../../core/presentation/output"
import type { Run, TextBody } from "../../../../core/presentation/model"

// Positions of the body being edited over the worker's layout of it (a TransferableTextLayout, in TextPage px):
// editor document position <-> (paragraph, offset in the paragraph's laid-out text), the caret's and the selection's
// boxes, the position at a point, and line moves. The laid-out text of a paragraph is its marker (bullet or number,
// and its tab) then its runs, where a field shows its current text and a break is one character; document positions
// count text by UTF-16 unit and every atom (break, field, kept content) as one. Carets are measured on this thread
// over the transferred lines through core/text's HitTester, so they sit where the worker placed the glyphs.

export interface CaretBox {
	readonly x: number
	readonly top: number
	readonly height: number
}

export interface SelectionBox {
	readonly x: number
	readonly top: number
	readonly width: number
	readonly height: number
}

const KIND_TEXT = 0
const KIND_ATOM = 1

// Per paragraph: its runs' starts and lengths in the document and in the laid-out text.
interface ParagraphMap {
	readonly docStart: number
	readonly size: number
	readonly prefix: number
	// [docOffset, docLength, layoutOffset, layoutLength, kind] per run.
	readonly runs: Int32Array
}

const RUN_INTS = 5

// What the worker adds to a layout when it can: the marker length and the run ends per paragraph, and each font
// key's kerning (absent: the editor takes the stored run lengths and kerning on).
type RunOffsets = TransferableTextLayout & {
	readonly prefixes?: Int32Array
	readonly runStarts?: Int32Array
	readonly runEnds?: Int32Array
	readonly kerning?: Uint8Array
}

function docLength(run: Run): number {
	return run.kind === "r" ? run.text.length : 1
}

// A run's laid-out length without the worker's run ends: text by its length, a break or an equation (an inline box)
// one, a field or kept content by the text the model holds.
function storedLength(run: Run): number {
	return run.kind === "br" || run.kind === "math" ? 1 : run.text.length
}

// The measuring tables the HitTester reads, rebuilt from the transferred rows on `cache` (the fonts of this thread's
// realm, keyed in the transferred order).
function styleTableOf(layout: RunOffsets, cache: MeasureCache): StyleTable {
	const table = new StyleTable(cache)
	const count = Math.max(16, layout.styleCount)
	const keys = layout.fonts.map((css, key) => cache.font(css, (layout.kerning?.[key] ?? 1) === 1))

	table.fontKey = new Int32Array(count)
	table.smallFontKey = new Int32Array(count)
	table.caps = new Uint8Array(count)
	table.letterSpacing = new Float64Array(count)
	table.scaleX = new Float64Array(count)
	table.em = new Float64Array(count)
	table.ascent = new Float64Array(count)
	table.descent = new Float64Array(count)

	for (let id = 0; id < layout.styleCount; id++) {
		const ints = id * TEXT_STYLE_INTS
		const floats = id * TEXT_STYLE_FLOATS

		table.fontKey[id] = keys[layout.styleInts[ints + TextStyleInt.FONT] ?? 0] ?? 0
		table.smallFontKey[id] = keys[layout.styleInts[ints + TextStyleInt.SMALL_FONT] ?? 0] ?? 0
		table.caps[id] = layout.styleInts[ints + TextStyleInt.CAPS] ?? 0
		table.letterSpacing[id] = layout.styleFloats[floats + TextStyleFloat.LETTER_SPACING] ?? 0
		table.scaleX[id] = layout.styleFloats[floats + TextStyleFloat.SCALE_X] ?? 1
		table.em[id] = layout.styleFloats[floats + TextStyleFloat.EM] ?? 0
		table.ascent[id] = layout.styleFloats[floats + TextStyleFloat.ASCENT] ?? 0
		table.descent[id] = layout.styleFloats[floats + TextStyleFloat.DESCENT] ?? 0
	}

	return table
}

function textLayoutOf(layout: TransferableTextLayout): TextLayout {
	const out = new TextLayout()

	out.lineCount = layout.lineCount
	out.fragmentCount = layout.fragmentCount
	out.decorationCount = layout.decorationCount
	// Transferred buffers are plain ArrayBuffers (never shared): the layout's own array types.
	out.lineFloats = layout.lineFloats as Float32Array<ArrayBuffer>
	out.lineInts = layout.lineInts as Int32Array<ArrayBuffer>
	out.fragmentFloats = layout.fragmentFloats as Float32Array<ArrayBuffer>
	out.fragmentInts = layout.fragmentInts as Int32Array<ArrayBuffer>
	out.decorationFloats = layout.decorationFloats as Float32Array<ArrayBuffer>
	out.decorationInts = layout.decorationInts as Int32Array<ArrayBuffer>

	return out
}

// One measuring cache per page realm: prefix widths of the same fonts are asked for over and over while typing.
let sharedCache: { readonly measurer: TextMeasurer; readonly cache: MeasureCache } | undefined

export function measureCacheFor(measurer: TextMeasurer): MeasureCache {
	if (sharedCache?.measurer !== measurer) sharedCache = { measurer, cache: new MeasureCache(measurer) }

	return sharedCache.cache
}

export class LayoutMap {
	readonly layout: TextLayout
	readonly texts: readonly string[]
	private readonly tester: HitTester
	private readonly styles: StyleTable
	private readonly paragraphs: ParagraphMap[] = []
	// Per paragraph, its lines [first, end).
	private readonly lineStart: Int32Array
	private readonly lineEnd: Int32Array

	// `doc` and `body` are the document and the body that was laid out (body = docToBody(doc)).
	constructor(doc: Node, body: TextBody, transferred: RunOffsets, cache: MeasureCache) {
		this.layout = textLayoutOf(transferred)
		this.texts = transferred.texts
		this.styles = styleTableOf(transferred, cache)
		this.tester = new HitTester(this.styles)

		const count = body.paragraphs.length

		this.lineStart = new Int32Array(count).fill(-1)
		this.lineEnd = new Int32Array(count).fill(-1)

		let pos = 1

		body.paragraphs.forEach((paragraph, p) => {
			const node = doc.maybeChild(p)
			const size = node?.content.size ?? 0
			const text = transferred.texts[p] ?? ""
			const runs = new Int32Array(paragraph.runs.length * RUN_INTS)
			let stored = 0

			for (const run of paragraph.runs) stored += storedLength(run)

			const exact = transferred.runEnds !== undefined && transferred.runStarts !== undefined
			const prefix = transferred.prefixes?.[p] ?? Math.max(0, text.length - stored)
			const first = transferred.runStarts?.[p] ?? 0
			let docOffset = 0
			let layoutOffset = prefix

			paragraph.runs.forEach((run, r) => {
				const length = exact ? (transferred.runEnds?.[first + r] ?? layoutOffset) - layoutOffset : storedLength(run)
				const at = r * RUN_INTS

				runs[at] = docOffset
				runs[at + 1] = docLength(run)
				runs[at + 2] = layoutOffset
				runs[at + 3] = Math.max(0, length)
				runs[at + 4] = run.kind === "r" ? KIND_TEXT : KIND_ATOM
				docOffset += docLength(run)
				layoutOffset += Math.max(0, length)
			})

			this.paragraphs.push({ docStart: pos, size, prefix, runs })
			pos += size + 2
		})

		for (let line = 0; line < this.layout.lineCount; line++) {
			const source = this.layout.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0

			if (source < 0 || source >= count) continue
			if ((this.lineStart[source] ?? -1) < 0) this.lineStart[source] = line

			this.lineEnd[source] = line + 1
		}
	}

	get paragraphCount(): number {
		return this.paragraphs.length
	}

	// The paragraph holding document position `pos` and the offset in its laid-out text.
	toLayout(pos: number): { readonly paragraph: number; readonly offset: number } {
		let paragraph = this.paragraphs.length - 1

		for (let p = 0; p < this.paragraphs.length; p++) {
			const map = this.paragraphs[p] as ParagraphMap

			if (pos <= map.docStart + map.size) {
				paragraph = p
				break
			}
		}

		const map = this.paragraphs[paragraph]

		if (map === undefined) return { paragraph: 0, offset: 0 }

		const local = Math.max(0, Math.min(map.size, pos - map.docStart))
		const runs = map.runs

		for (let at = 0; at < runs.length; at += RUN_INTS) {
			const start = runs[at] ?? 0
			const length = runs[at + 1] ?? 0

			if (local > start + length || (local === start + length && at + RUN_INTS < runs.length && length > 0)) continue

			const layoutStart = runs[at + 2] ?? 0

			if (local <= start) return { paragraph, offset: layoutStart }
			if ((runs[at + 4] ?? 0) === KIND_ATOM) return { paragraph, offset: layoutStart + (runs[at + 3] ?? 0) }

			return { paragraph, offset: layoutStart + Math.min(local - start, runs[at + 3] ?? 0) }
		}

		const last = runs.length - RUN_INTS

		return { paragraph, offset: last < 0 ? map.prefix : (runs[last + 2] ?? 0) + (runs[last + 3] ?? 0) }
	}

	// The document position of laid-out offset `offset` of `paragraph` (inside an atom: its nearer edge; inside the
	// marker: the paragraph's start).
	toDoc(paragraph: number, offset: number): number {
		const map = this.paragraphs[Math.max(0, Math.min(this.paragraphs.length - 1, paragraph))]

		if (map === undefined) return 1

		const runs = map.runs

		for (let at = 0; at < runs.length; at += RUN_INTS) {
			const layoutStart = runs[at + 2] ?? 0
			const layoutLength = runs[at + 3] ?? 0

			if (offset > layoutStart + layoutLength) continue

			const docStart = runs[at] ?? 0

			if (offset <= layoutStart) return map.docStart + docStart

			if ((runs[at + 4] ?? 0) === KIND_ATOM) {
				return map.docStart + docStart + (offset - layoutStart >= layoutLength / 2 ? (runs[at + 1] ?? 1) : 0)
			}

			return map.docStart + docStart + Math.min(runs[at + 1] ?? 0, offset - layoutStart)
		}

		return map.docStart + map.size
	}

	private lineFloat(line: number, field: number): number {
		return this.layout.lineFloats[line * LINE_FLOATS + field] ?? 0
	}

	private lineInt(line: number, field: number): number {
		return this.layout.lineInts[line * LINE_INTS + field] ?? 0
	}

	// The line showing offset `offset` of `paragraph`: the first whose text holds it, a wrap's end going to the next
	// line's start (a caret after a line break is on the next line). `beforeWrap`: a soft wrap's end stays on the line it
	// ends, one place in the text being the end of one line and the start of the next.
	lineOf(paragraph: number, offset: number, beforeWrap = false): number {
		const from = this.lineStart[paragraph] ?? -1
		const to = this.lineEnd[paragraph] ?? -1

		if (from < 0) return -1

		for (let line = from; line < to; line++) {
			const end = this.lineInt(line, LineInt.TEXT_END)

			if (offset < end || line === to - 1) return line
			if (offset === end && (this.lineInt(line, LineInt.FLAGS) & LineFlag.LINE_BREAK) === 0 && line + 1 < to) {
				return beforeWrap ? line : line + 1
			}
		}

		return to - 1
	}

	// The line showing a caret at `pos`.
	lineAtPos(pos: number, beforeWrap = false): number {
		const { paragraph, offset } = this.toLayout(pos)

		return this.lineOf(paragraph, offset, beforeWrap)
	}

	// Whether `pos` is the soft wrap that ends `line`: a caret that came to it on that line is drawn before the wrap.
	endsLine(pos: number, line: number): boolean {
		return this.lineAtPos(pos) !== line && this.lineAtPos(pos, true) === line
	}

	caret(pos: number, beforeWrap = false): CaretBox | undefined {
		const { paragraph, offset } = this.toLayout(pos)
		const line = this.lineOf(paragraph, offset, beforeWrap)

		if (line < 0) return undefined

		const text = this.texts[paragraph] ?? ""

		return {
			x: this.tester.xAtOffset(this.layout, line, text, offset),
			top: this.lineFloat(line, LineFloat.TOP),
			height: this.lineFloat(line, LineFloat.HEIGHT)
		}
	}

	// The style (an index into the page's styles) of the text a caret at `pos` takes on: the text fragment before it on
	// its line, else the first one after it; -1 on a line without text (an empty paragraph's).
	styleAt(pos: number, beforeWrap = false): number {
		const { paragraph, offset } = this.toLayout(pos)
		const line = this.lineOf(paragraph, offset, beforeWrap)

		if (line < 0) return -1

		const prefix = this.paragraphs[paragraph]?.prefix ?? 0
		const first = this.lineInt(line, LineInt.FIRST_FRAGMENT)
		const count = this.lineInt(line, LineInt.FRAGMENT_COUNT)
		let before = -1
		let beforeStart = -1
		let after = -1
		let afterStart = Infinity

		for (let f = first; f < first + count; f++) {
			const start = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0
			const info = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.INFO] ?? 0

			// The marker (bullet or number) is drawn in its own style.
			if ((info & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT || start < prefix) continue

			const style = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.STYLE] ?? -1

			if (start < offset && start > beforeStart) {
				before = style
				beforeStart = start
			} else if (start >= offset && start < afterStart) {
				after = style
				afterStart = start
			}
		}

		return before >= 0 ? before : after
	}

	// Where text typed at `pos` shows before the worker lays it out again (the editor's echo): the paragraph and laid-out
	// offset it goes in and the caret after it, measured in the style of the text fragment it extends on this thread's
	// fonts (the worker's layout then confirms or corrects it). Undefined where no text fragment takes it (an empty
	// line, an atom, right-to-left text).
	echo(pos: number, inserted: string): { readonly paragraph: number; readonly offset: number; readonly caret: CaretBox } | undefined {
		const { paragraph, offset } = this.toLayout(pos)
		const line = this.lineOf(paragraph, offset)

		if (line < 0 || inserted.length === 0) return undefined

		const first = this.lineInt(line, LineInt.FIRST_FRAGMENT)
		const count = this.lineInt(line, LineInt.FRAGMENT_COUNT)
		let fragment = -1

		for (let f = first; f < first + count; f++) {
			const start = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0
			const info = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.INFO] ?? 0

			if ((info & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT || (info >> FRAGMENT_LEVEL_SHIFT) % 2 === 1 || start > offset) continue

			fragment = f
		}

		const at = this.caret(pos)

		if (fragment < 0 || at === undefined) return undefined

		const style = this.layout.fragmentInts[fragment * FRAGMENT_INTS + FragmentInt.STYLE] ?? 0
		const letter =
			(this.styles.letterSpacing[style] ?? 0) +
			(this.layout.fragmentFloats[fragment * FRAGMENT_FLOATS + FragmentFloat.LETTER_SPACING] ?? 0)
		const text = (this.styles.caps[style] ?? 0) === 0 ? inserted : inserted.toUpperCase()
		const width =
			this.styles.cache.measure(this.styles.fontKey[style] ?? 0, text, 0, text.length) * (this.styles.scaleX[style] ?? 1) +
			letter * text.length

		return { paragraph, offset, caret: { x: at.x + width, top: at.top, height: at.height } }
	}

	// The boxes of [from, to): one per line it covers, from the start (or the line's start) to the end (or the line's
	// end, a paragraph's end showing the width of a space).
	selection(from: number, to: number): SelectionBox[] {
		if (from >= to) return []

		const start = this.toLayout(from)
		const end = this.toLayout(to)
		const out: SelectionBox[] = []

		for (let p = start.paragraph; p <= end.paragraph; p++) {
			const first = this.lineStart[p] ?? -1
			const last = this.lineEnd[p] ?? -1
			const text = this.texts[p] ?? ""

			if (first < 0) continue

			for (let line = first; line < last; line++) {
				const textStart = Math.max(this.lineInt(line, LineInt.TEXT_START), this.paragraphs[p]?.prefix ?? 0)
				const textEnd = this.lineInt(line, LineInt.TEXT_END)
				const a = p === start.paragraph ? Math.max(start.offset, textStart) : textStart
				const b = p === end.paragraph ? Math.min(end.offset, textEnd) : textEnd

				if (a > b || (a === b && !(p < end.paragraph && line === last - 1))) continue

				// A selected paragraph end shows as a sliver past the line.
				const past = p < end.paragraph && line === last - 1 ? this.lineFloat(line, LineFloat.HEIGHT) * 0.25 : 0

				if (this.runsBothWays(line)) {
					this.fragmentBoxes(line, text, a, b, past, out)

					continue
				}

				const x1 = this.tester.xAtOffset(this.layout, line, text, a)
				let x2 = this.tester.xAtOffset(this.layout, line, text, b)

				if (past > 0) x2 = Math.max(x1, x2) + past

				this.box(line, x1, x2, out)
			}
		}

		return out
	}

	private box(line: number, x1: number, x2: number, out: SelectionBox[]): void {
		out.push({
			x: Math.min(x1, x2),
			top: this.lineFloat(line, LineFloat.TOP),
			width: Math.abs(x2 - x1),
			height: this.lineFloat(line, LineFloat.HEIGHT)
		})
	}

	// Whether `line` is right to left or holds right-to-left text.
	private runsBothWays(line: number): boolean {
		if ((this.lineInt(line, LineInt.FLAGS) & LineFlag.RTL) !== 0) return true

		const first = this.lineInt(line, LineInt.FIRST_FRAGMENT)

		for (let f = first; f < first + this.lineInt(line, LineInt.FRAGMENT_COUNT); f++)
			if ((((this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) >> FRAGMENT_LEVEL_SHIFT) & 1) === 1) return true

		return false
	}

	// The boxes of text [a, b) of a line whose text runs both ways: one per fragment, one for the spaces hanging past the
	// last of them, and a sliver `past` wide for the paragraph's end (at the left of a line running right to left).
	private fragmentBoxes(line: number, text: string, a: number, b: number, past: number, out: SelectionBox[]): void {
		const first = this.lineInt(line, LineInt.FIRST_FRAGMENT)
		let drawn = this.lineInt(line, LineInt.TEXT_START)

		for (let f = first; f < first + this.lineInt(line, LineInt.FRAGMENT_COUNT); f++) {
			const start = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0
			const end = this.layout.fragmentInts[f * FRAGMENT_INTS + FragmentInt.TEXT_END] ?? 0
			const from = Math.max(start, a)
			const to = Math.min(end, b)

			drawn = Math.max(drawn, end)

			if (to > from)
				this.box(line, this.tester.xInFragment(this.layout, f, text, from), this.tester.xInFragment(this.layout, f, text, to), out)
		}

		const hanging = Math.max(a, drawn)

		if (b > hanging) {
			const x1 = this.tester.xAtOffset(this.layout, line, text, hanging)
			const x2 = this.tester.xAtOffset(this.layout, line, text, b)

			if (x1 !== x2) this.box(line, x1, x2, out)
		}

		if (past === 0) return

		const x = lineEndX(this.layout, line)

		this.box(line, x, (this.lineInt(line, LineInt.FLAGS) & LineFlag.RTL) !== 0 ? x - past : x + past, out)
	}

	// The line nearest (x, y): containing y, then nearest in x among them (columns), else nearest by distance.
	lineAt(x: number, y: number): number {
		let best = -1
		let distance = Infinity

		for (let line = 0; line < this.layout.lineCount; line++) {
			const top = this.lineFloat(line, LineFloat.TOP)
			const height = this.lineFloat(line, LineFloat.HEIGHT)
			const left = this.lineFloat(line, LineFloat.X)
			const width = Math.max(this.lineFloat(line, LineFloat.WIDTH), 1)
			const dy = y < top ? top - y : y > top + height ? y - top - height : 0
			const dx = x < left ? left - x : x > left + width ? x - left - width : 0
			const d = dy * 4 + dx

			if (d < distance) {
				distance = d
				best = line
			}
		}

		return best
	}

	// Where a caret stands at the end of `line` (layout offset): before the space hanging at a soft wrap, what is typed
	// there following the line's last word; a wrap without a space is the end itself.
	private caretEnd(line: number): number {
		const end = this.lineInt(line, LineInt.TEXT_END)
		const wrapped = (this.lineInt(line, LineInt.FLAGS) & (LineFlag.LAST | LineFlag.LINE_BREAK)) === 0

		return wrapped && /\s/u.test((this.texts[this.lineInt(line, LineInt.SOURCE)] ?? "")[end - 1] ?? "") ? end - 1 : end
	}

	// The document position nearest (x, y) in TextPage px; right of a wrapped line its wrap (endsLine tells), with
	// `caret` where End puts the caret on that line.
	posAt(x: number, y: number, caret = false): number {
		const line = this.lineAt(x, y)

		if (line < 0) return 1

		const paragraph = this.lineInt(line, LineInt.SOURCE)
		const text = this.texts[paragraph] ?? ""
		const at = this.tester.offsetAtX(this.layout, line, text, x)

		return this.toDoc(paragraph, Math.max(this.paragraphs[paragraph]?.prefix ?? 0, caret ? Math.min(at, this.caretEnd(line)) : at))
	}

	// Whether the character at (x, y), whose nearest position is `pos`, is the one before it: on that character's far half,
	// or past the end of the line wrapped there.
	pointsBefore(pos: number, x: number, y: number): boolean {
		if (this.endsLine(pos, this.lineAt(x, y))) return true

		return this.selection(this.lineEdge(pos, "start"), pos).some(box => x > box.x && x < box.x + box.width)
	}

	// The position one line up or down from `pos` at `goalX` (undefined past the first or last line); past a
	// line's text where End puts the caret on it.
	lineMove(pos: number, direction: 1 | -1, goalX: number, beforeWrap = false): number | undefined {
		const line = this.lineAtPos(pos, beforeWrap)
		const target = line + direction

		if (line < 0 || target < 0 || target >= this.layout.lineCount) return undefined

		const targetParagraph = this.lineInt(target, LineInt.SOURCE)
		const text = this.texts[targetParagraph] ?? ""
		const at = Math.min(this.tester.offsetAtX(this.layout, target, text, goalX), this.caretEnd(target))

		return this.toDoc(targetParagraph, Math.max(this.paragraphs[targetParagraph]?.prefix ?? 0, at))
	}

	// The start or end of the line showing `pos` (Home, End); an end is where that line ends, at a soft wrap too.
	lineEdge(pos: number, edge: "start" | "end", beforeWrap = false): number {
		const { paragraph, offset } = this.toLayout(pos)
		const line = this.lineOf(paragraph, offset, beforeWrap)

		if (line < 0) return pos

		if (edge === "start")
			return this.toDoc(paragraph, Math.max(this.lineInt(line, LineInt.TEXT_START), this.paragraphs[paragraph]?.prefix ?? 0))

		const end = this.caretEnd(line)

		// Before the break character of a line break.
		return this.toDoc(paragraph, (this.lineInt(line, LineInt.FLAGS) & LineFlag.LINE_BREAK) !== 0 ? end - 1 : end)
	}
}
