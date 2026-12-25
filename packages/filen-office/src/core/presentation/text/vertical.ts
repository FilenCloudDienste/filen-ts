import {
	BREAK_FLAGS,
	BREAK_NONE,
	Caps,
	DECORATION_FLOATS,
	DECORATION_INTS,
	DecorationKind,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FragmentFlag,
	FragmentFloat,
	FragmentInt,
	FragmentKind,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt,
	MeasureCache,
	PreparedParagraph,
	StyleTable,
	TextLayout,
	clusterCount,
	nextCluster,
	splitUpright as splitUprightClusters,
	type FontExtents,
	type TextMeasurer,
	type TextStyle
} from "../../text/index"
import { isLower } from "../../text/caseRuns"
import { DecorationFloat } from "../../text/displayList"
import type { TextPage } from "../output"
import type { BodySession } from "./body"
import { pageOf, type PageObjects } from "./page"

// Vertical DrawingML text (a:bodyPr@vert, ECMA-376 §20.1.10.83 ST_TextVerticalType). core/text has no vertical
// writing mode, so both kinds below are built from the horizontal layout of the same body and measurer.
//
// - eaVert and mongolianVert: "some fonts are displayed as if rotated by 90 degrees while some fonts (mostly East
//   Asian) are displayed vertical". The body is laid out in the turned box as vert is (lines wrap across the box's
//   height and run top to bottom), and its East Asian characters (the ea font slot, by script) become one fragment
//   per cluster flagged UPRIGHT, which the painters turn back upright in their cell. eaVert lines follow each other
//   right to left, as vert's do; mongolianVert's run "top down then LEFT RIGHT", so its lines are mirrored across
//   the turned page.
// - wordArtVert and wordArtVertRtl: "one letter on top of another". The body is laid out horizontally across the
//   column's length (the box's height) with every character as wide as its em (StackedStyles), so lines wrap and
//   align as the columns do: l at the top, ctr in the middle, r at the bottom, the justify family at the top. Each
//   line then becomes a column, its characters drawn upright one under the other, each advancing by its em;
//   wordArtVert columns run from the left edge rightwards, wordArtVertRtl ones from the right edge leftwards. Every
//   character is its own line on the page (the painters place a line's fragments on one baseline), so selection and
//   find still map to the paragraph text; a line without characters keeps its column as one empty line, for the
//   caret. The columns of a shape sized to its text (spAutoFit) are as long as it is high, or longer for its longest
//   word or a line it was one line high for (columnLength).

// How a body's page is turned onto its box: vert, eaVert and mongolianVert lines run top to bottom (90°), vert270
// bottom to top; horizontal and stacked WordArt text is not turned.
export function turnOf(vertical: string): 0 | 90 | 270 {
	if (vertical === "vert" || vertical === "eaVert" || vertical === "mongolianVert") return 90
	if (vertical === "vert270") return 270

	return 0
}

export function isStacked(vertical: string): boolean {
	return vertical === "wordArtVert" || vertical === "wordArtVertRtl"
}

// Text measured in its clusters, whatever the font.
class ClusterMeasurer implements TextMeasurer {
	readonly kerningControl = true
	private readonly drawn: TextMeasurer

	constructor(drawn: TextMeasurer) {
		this.drawn = drawn
	}

	measure(_font: string, _kerning: boolean, texts: readonly string[], count: number, widths: Float64Array): void {
		for (let i = 0; i < count; i++) {
			const text = texts[i] ?? ""

			widths[i] = clusterCount(text, 0, text.length)
		}
	}

	fontExtents(font: string): FontExtents {
		return this.drawn.fontExtents(font)
	}
}

// The style table stacked text is laid out by: `drawn`'s styles (added in the same order), every cluster an em wide.
export class StackedStyles extends StyleTable {
	constructor(drawn: StyleTable) {
		super(new MeasureCache(new ClusterMeasurer(drawn.cache.measurer)), drawn.rule)
	}

	override add(style: TextStyle): number {
		const id = super.add(style)
		const em = this.em[id] ?? 0

		this.letterSpacing[id] = 0
		this.scaleX[id] = em
		this.spaceWidth[id] = em
		// Capitals may be more characters than the text's (ß): its own are counted, stackUpright flags them.
		this.caps[id] = Caps.NONE

		return id
	}

	// The soft hyphen a column breaks at has a cell, which shows the hyphen.
	override hyphenWidth(): number {
		return 0
	}
}

// What the columns of a stacked body are measured by (px, indents included).
export interface StackedExtent {
	// Its longest word and its longest line.
	word: number
	line: number
	// The largest character of the line whose largest is the smallest.
	cell: number
}

// The longest stretch of `p` (px) lines do not break in, its first one starting `indent` along the line.
export function longestWord(p: PreparedParagraph, indent: number): number {
	let width = indent
	let longest = 0

	for (let item = 0; item < p.count; item++) {
		// A tab inside a hanging indent takes the text to the indent.
		if (width < 0 && p.text.charCodeAt(p.start[item] ?? 0) === 0x09) width = 0

		width += p.width[item] ?? 0
		longest = Math.max(longest, width)
		width = (p.breakAfter[item] ?? BREAK_NONE) === BREAK_NONE ? width + (p.space[item] ?? 0) : 0
	}

	return longest
}

// How far (px) a box may be from a length and still be sized for it: files round boxes to EMU, a change under half a px
// leaves a shape as it is (spAutoFitXfrm).
const SIZED = 0.5

// The height a stacked body's text box needs for `columns` columns as long as `line`.
function heightOf(line: number, columns: number, gap: number): number {
	return line * columns + (columns - 1) * gap
}

// Whether a text box is just as high as its columns are with the longest line in each.
export function filled(extent: StackedExtent, height: number, columns: number, gap: number): boolean {
	return extent.line > 0 && Math.abs(heightOf(extent.line, columns, gap) - height) < SIZED
}

// The column length (px) of a stacked body whose shape is sized to its text (spAutoFit): the shape's height, but at least
// the longest word, and the longest line where the height was sized for it. Where that height holds no two characters it
// was sized for a line of horizontal text, which would read as a row: the columns are then as long as the longest line, up
// to the text box's width (`across`), what a line had before the text was stacked. `grows`: so they are in a higher shape
// too.
export function columnLength(extent: StackedExtent, height: number, across: number, columns: number, gap: number, grows: boolean): number {
	const line = heightOf(extent.line, columns, gap)
	const longest = line - across < SIZED ? line : across
	const lines = grows || height < heightOf(2 * extent.cell, columns, gap) || longest - height < SIZED ? longest : 0

	return Math.max(height, heightOf(extent.word, columns, gap), lines)
}

export function stackUpright(
	out: TextLayout,
	texts: readonly string[],
	// The style of each paragraph's mark, which gives an empty line its height.
	marks: ArrayLike<number>,
	session: BodySession,
	// The horizontal layout's width (the column length, the box's height) and height (the box's width).
	length: number,
	across: number,
	leftToRight: boolean,
	// The page objects of the stacked layout (its equations).
	objects: (stacked: TextLayout) => PageObjects | undefined
): TextPage {
	const styles = session.styles
	const cache = session.env.cache
	const stacked = new TextLayout()
	// The decorations over the fragment being stacked.
	const over: number[] = []
	// The line's fragments as their text runs: right-to-left ones come in the order they show across a line.
	const order: number[] = []
	const byText = (a: number, b: number): number =>
		(out.fragmentInts[a * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0) -
		(out.fragmentInts[b * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0)

	for (let line = 0; line < out.lineCount; line++) {
		const lf = line * LINE_FLOATS
		const li = line * LINE_INTS
		const top = out.lineFloats[lf + LineFloat.TOP] ?? 0
		const height = out.lineFloats[lf + LineFloat.HEIGHT] ?? 0
		const flags = out.lineInts[li + LineInt.FLAGS] ?? 0
		const source = out.lineInts[li + LineInt.SOURCE] ?? 0
		const text = texts[source] ?? ""
		const columnX = leftToRight ? top : across - top - height
		const center = columnX + height / 2
		const first = out.lineInts[li + LineInt.FIRST_FRAGMENT] ?? 0
		const count = out.lineInts[li + LineInt.FRAGMENT_COUNT] ?? 0
		const lineStart = out.lineInts[li + LineInt.TEXT_START] ?? 0
		const lineEnd = out.lineInts[li + LineInt.TEXT_END] ?? 0
		const baseline = out.lineFloats[lf + LineFloat.BASELINE] ?? 0
		// Only the last of the line's characters ends it.
		const within = flags & ~(LineFlag.LAST | LineFlag.HYPHENATED | BREAK_FLAGS)
		// The line's text without the break ending it, and where the spaces it ends in start: they carry no decoration.
		const textEnd = (flags & BREAK_FLAGS) === 0 ? lineEnd : lineEnd - 1
		let hanging = textEnd
		let y = out.lineFloats[lf + LineFloat.X] ?? 0
		const mark = marks[source] ?? 0
		// The stacked line whose text ends last, and where that is.
		let tail = -1
		let tailEnd = -1

		while (hanging > lineStart && text.charCodeAt(hanging - 1) === 0x20) hanging--

		// Adds text [start, end) as a stacked line `tall` high at y, with the decorations over it.
		const add = (start: number, end: number, width: number, tall: number, ascent: number, style: number, info: number, aux: number) => {
			const x = center - width / 2
			const added = stacked.addLine(y, tall, y + ascent, x, width, start, end, within, source)

			stacked.addFragment(x, width, 0, 0, start, end, style, info, aux)

			if (end > tailEnd) {
				tail = added
				tailEnd = end
			}

			if (start < hanging) {
				const space = text.charCodeAt(start) === 0x20 && (styles.underlineWords[style] ?? 0) !== 0

				for (const d of over) {
					const kind = (out.decorationInts[d * DECORATION_INTS] ?? 0) as DecorationKind
					const key = out.decorationInts[d * DECORATION_INTS + 1] ?? 0
					const from = out.decorationFloats[d * DECORATION_FLOATS + DecorationFloat.Y] ?? 0
					const thick = out.decorationFloats[d * DECORATION_FLOATS + DecorationFloat.HEIGHT] ?? 0

					// A highlight fills the cell and no more: the font's extents reach into the characters above and below.
					if (kind === DecorationKind.HIGHLIGHT) stacked.addDecoration(kind, key, x, y, width, tall)
					else if (kind !== DecorationKind.UNDERLINE || !space)
						stacked.addDecoration(kind, key, x, from + y + ascent - baseline, width, thick)
				}
			}

			y += tall
		}

		order.length = 0

		for (let k = first; k < first + count; k++) order.push(k)

		order.sort(byText)

		for (const k of order) {
			const fi = k * FRAGMENT_INTS
			const start = out.fragmentInts[fi + FragmentInt.TEXT_START] ?? 0
			const end = out.fragmentInts[fi + FragmentInt.TEXT_END] ?? 0
			const style = out.fragmentInts[fi + FragmentInt.STYLE] ?? 0
			const info = out.fragmentInts[fi + FragmentInt.INFO] ?? 0

			decorationsOver(out, line, k, over)

			if ((info & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT) {
				const aux = out.fragmentInts[fi + FragmentInt.AUX] ?? -1
				const math = (info & FRAGMENT_KIND_MASK) === FragmentKind.OBJECT ? session.maths[aux] : undefined

				// An equation stays upright in the column, centred across it, as tall as it is.
				if (math === undefined) y += out.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0
				else add(start, end, math.width, math.ascent + math.descent, math.ascent, style, info, aux)

				continue
			}

			const em = styles.em[style] ?? 0
			const ascent = styles.ascent[style] ?? 0
			const fontKey = styles.fontKey[style] ?? 0
			const caps = styles.caps[style] ?? Caps.NONE

			for (let at = start; at < end;) {
				const next = nextCluster(text, at, end)
				const hyphen = next === end && (info & FragmentFlag.HYPHEN) !== 0
				const width = hyphen ? cache.width(fontKey, "-", 0, 1) : cache.width(fontKey, text, at, next)
				const capitals =
					caps === Caps.CAPS ? FragmentFlag.CAPS : caps === Caps.SMALL_CAPS && isLower(text, at) ? FragmentFlag.SMALL_CAPS : 0

				add(at, next, width, em, ascent, style, (hyphen ? info : info & ~FragmentFlag.HYPHEN) | capitals, 0)
				at = next
			}
		}

		// The spaces ending a paragraph or a wrapped column are in no fragment (those before a break are): a cell each, for
		// the caret.
		if (textEnd > Math.max(hanging, tailEnd)) {
			const style = tail < 0 ? mark : (stacked.fragmentInts[(stacked.fragmentCount - 1) * FRAGMENT_INTS + FragmentInt.STYLE] ?? mark)
			const width = cache.width(styles.fontKey[style] ?? 0, " ", 0, 1)

			for (let at = Math.max(hanging, tailEnd); at < textEnd; at++) {
				add(at, at + 1, width, styles.em[style] ?? 0, styles.ascent[style] ?? 0, style, FragmentKind.TEXT, 0)
				stacked.lineInts[tail * LINE_INTS + LineInt.FLAGS] = within | LineFlag.HANGING
			}
		}

		if (tail < 0) {
			const top = out.lineFloats[lf + LineFloat.X] ?? 0

			stacked.addLine(top, styles.em[mark] ?? 0, top + (styles.ascent[mark] ?? 0), center, 0, lineStart, lineEnd, flags, source)
		} else {
			// The break ending the line belongs to its last character's line.
			stacked.lineInts[tail * LINE_INTS + LineInt.TEXT_END] = lineEnd
			stacked.lineInts[tail * LINE_INTS + LineInt.FLAGS] =
				flags | ((stacked.lineInts[tail * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.HANGING)
		}
	}

	const tight = stacked.compact()

	return pageOf(tight, texts, session, across, length, objects(tight))
}

// The decorations of `line` over its fragment `fragment`, one of each kind (a word-only underline has one per word), into
// `into` (reused).
function decorationsOver(out: TextLayout, line: number, fragment: number, into: number[]): void {
	into.length = 0

	const first = out.lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0
	const end = line + 1 < out.lineCount ? (out.lineInts[(line + 1) * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : out.decorationCount

	if (first === end) return

	const left = out.fragmentFloats[fragment * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0
	const width = out.fragmentFloats[fragment * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0
	// More than a neighbour's decoration reaches in by rounding.
	const least = Math.min(0.5, width / 2)
	let kind = -1

	for (let d = first; d < end; d++) {
		const x = out.decorationFloats[d * DECORATION_FLOATS + DecorationFloat.X] ?? 0
		const right = x + (out.decorationFloats[d * DECORATION_FLOATS + DecorationFloat.WIDTH] ?? 0)

		// Decorations come grouped by kind.
		if (out.decorationInts[d * DECORATION_INTS] === kind || Math.min(right, left + width) - Math.max(x, left) <= least) continue

		kind = out.decorationInts[d * DECORATION_INTS] ?? 0
		into.push(d)
	}
}

// eaVert and mongolianVert: the East Asian clusters of every text fragment become fragments of their own flagged
// UPRIGHT (core/text/upright.ts). Returns `out` itself when the body has none.
export function splitUpright(out: TextLayout, texts: readonly string[], session: BodySession): TextLayout {
	return splitUprightClusters(out, texts, { fontKey: session.styles.fontKey, cache: session.env.cache })
}

// mongolianVert: every line moved to its mirror place across the turned page's height (its decorations with it),
// so the first line ends up at the bottom, which is the left edge once the page is turned.
export function mirrorLines(out: TextLayout, height: number): void {
	for (let line = 0; line < out.lineCount; line++) {
		const lf = line * LINE_FLOATS
		const top = out.lineFloats[lf + LineFloat.TOP] ?? 0
		const dy = height - (out.lineFloats[lf + LineFloat.HEIGHT] ?? 0) - 2 * top

		out.lineFloats[lf + LineFloat.TOP] = top + dy
		out.lineFloats[lf + LineFloat.BASELINE] = (out.lineFloats[lf + LineFloat.BASELINE] ?? 0) + dy

		const firstDecoration = out.lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0
		const endDecoration =
			line + 1 < out.lineCount ? (out.lineInts[(line + 1) * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : out.decorationCount

		for (let d = firstDecoration; d < endDecoration; d++) {
			const at = d * DECORATION_FLOATS + DecorationFloat.Y

			out.decorationFloats[at] = (out.decorationFloats[at] ?? 0) + dy
		}
	}
}
