import {
	DECORATION_FLOATS,
	DECORATION_INTS,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	LINE_FLOATS,
	LINE_INTS,
	LineInt,
	TextLayout,
	splitUpright,
	type DecorationKind,
	type UprightMeasure
} from "../../text/index"
import {
	TURN_FLOATS,
	TURN_INTS,
	TurnInt,
	turnMatrixAt,
	turnRect,
	turnsOf,
	type BoxAngle,
	type TurnAngle,
	type TurnedRect,
	type TurnMatrix,
	type WARP
} from "./turns"

// A page's display list: the text lines of every story on it (core/text layout), plus graphics (fills,
// borders, rules), placed objects and the paragraphs the lines come from, all in typed arrays. Coordinates
// are px from the page's top left corner.

// graphicFloats: x, y, width, height. graphicInts: kind, key, layer.
export const GRAPHIC_FLOATS = 4
export const GRAPHIC_INTS = 3

export const GraphicInt = { KIND: 0, KEY: 1, LAYER: 2 } as const

export const PageGraphic = {
	// A fill: key is a DecorationTable colour key.
	SHADING: 1,
	// A border line drawn as its box (width or height is the line's thickness): key is a border key.
	BORDER: 2,
	// The rule between columns (w:cols w:sep).
	COLUMN_SEPARATOR: 3,
	// A note separator drawn without a separator story.
	NOTE_SEPARATOR: 4,
	// A changed-line bar in the margin (tracked changes shown as markup).
	REVISION_BAR: 5,
	// A cell's diagonal border from the box's top left to its bottom right corner (w:tl2br), and from its top
	// right to its bottom left (w:tr2bl): key is a border key, the line's width the border's.
	DIAGONAL_DOWN: 6,
	DIAGONAL_UP: 7,
	// A table cell's box on one row, nothing drawn: key is the cell's LaidTables.cellKey. Only layouts for editing
	// have them (pointing at a cell's edge).
	CELL: 8
} as const

export type PageGraphic = (typeof PageGraphic)[keyof typeof PageGraphic]

export const Layer = {
	// Behind the text: fills, floating objects with behindDoc.
	BEHIND: 0,
	// With the text: borders, inline and wrapped objects.
	TEXT: 1,
	// In front of the text.
	FRONT: 2
} as const

export type Layer = (typeof Layer)[keyof typeof Layer]

// Clip rectangles (rows of exact height cut their cells' content): clipFloats x, y, width, height; clipInts
// the lines [first, end) and objects [first, end) drawn through the clip.
// A turn record's unused warp map.
const IDENTITY_MAP: readonly number[] = [1, 0, 0, 1, 0, 0]

export const CLIP_FLOATS = 4
export const CLIP_INTS = 4

// objectFloats: x, y, width, height. objectInts: object id (DocumentLayout.objects), layer, source.
export const OBJECT_FLOATS = 4
export const OBJECT_INTS = 3

export const ObjectInt = { ID: 0, LAYER: 1, SOURCE: 2 } as const

// Where a source paragraph lives on the page.
export const Region = {
	BODY: 0,
	HEADER: 1,
	FOOTER: 2,
	FOOTNOTE: 3,
	ENDNOTE: 4,
	TEXTBOX: 5,
	// Line numbers in the margin (w:lnNumType); the source names no item.
	LINE_NUMBER: 6,
	// A list marker, a page number or other generated text with no paragraph of its own.
	GENERATED: 7
} as const

export type Region = (typeof Region)[keyof typeof Region]

export const SourceFlag = {
	// The paragraph sits in a table cell.
	IN_TABLE: 1,
	// The paragraph's text contains page-dependent fields.
	PAGE_FIELDS: 2,
	// The text depends on the document's page count (NUMPAGES, SECTIONPAGES).
	TOTAL_FIELDS: 4,
	// The paragraph's lines are neither numbered nor counted (w:suppressLineNumbers).
	NO_LINE_NUMBERS: 8,
	// The paragraph ends its table cell: its mark is the end-of-cell mark.
	CELL_END: 16,
	// The paragraph opens the last cell of its table row: the row's end mark goes beside its first line (at
	// SourceMark.ROW).
	ROW_END: 32,
	// The paragraph ends a section (not the last): SectionMark << SECTION_SHIFT, how the next section starts.
	SECTION_MASK: 7 << 6,
	// The paragraph's East Asian characters lie sideways with its lines in text running top to bottom (a vert text
	// box): uprightSince leaves them.
	SIDEWAYS: 512,
	// The fill behind the paragraph (its shading's, its cell's, the page's) is dark. Recorded only by layouts for editing.
	DARK: 1024
} as const

export const SECTION_SHIFT = 6

// How the section after a section break starts (ST_SectionMark), as SourceFlag.SECTION_MASK holds it.
export const SectionMark = { NEXT_PAGE: 1, CONTINUOUS: 2, EVEN_PAGE: 3, ODD_PAGE: 4, NEXT_COLUMN: 5 } as const

export type SectionMark = (typeof SectionMark)[keyof typeof SectionMark]

// The SourceFlag bits a section break whose next section starts as `type` (ST_SectionMark) gives its paragraph.
export function sectionBreakFlags(type: string | null | undefined): number {
	const mark =
		type === "continuous"
			? SectionMark.CONTINUOUS
			: type === "evenPage"
				? SectionMark.EVEN_PAGE
				: type === "oddPage"
					? SectionMark.ODD_PAGE
					: type === "nextColumn"
						? SectionMark.NEXT_COLUMN
						: SectionMark.NEXT_PAGE

	return mark << SECTION_SHIFT
}

// sourceMarks: what formatting marks need of a source, SOURCE_MARK_FLOATS per source. START and END: the edges of the
// area its lines are laid out in (column, cell or frame), where a break's rule runs to; STYLE: the text style of its
// paragraph mark (an integer); ROW: for a ROW_END source, the x of its row's trailing edge, else NaN; PUSHED:
// how far below its paragraph's top its first line starts (text wrapping around drawings), NaN without that line.
export const SOURCE_MARK_FLOATS = 5

export const SourceMark = { START: 0, END: 1, STYLE: 2, ROW: 3, PUSHED: 4 } as const

// sourceInts: region, story, item (the first paragraph of a joined group), flags. Line SOURCE values index
// these; the source's text is what the line's text offsets index.
export const SOURCE_INTS = 4

const NO_FOOTNOTES: readonly number[] = []

export const SourceInt = { REGION: 0, STORY: 1, ITEM: 2, FLAGS: 3 } as const

// Where a float is placed: how far (px) from where its references begin, in the frame they are measured in, which is
// the page's (`turn` 0) or a section's sideways one (Area.turn, Area.mirrored). `onPage`: placed against the page on an
// axis, where the frame is sideways: only offsets from the page give its place.
export interface FloatPlace {
	readonly x: number
	readonly y: number
	readonly turn: 0 | TurnAngle
	readonly mirrored: boolean
	readonly onPage: boolean
}

// What append() copies from: a growing output or a finished page.
export interface OutputView {
	readonly text: TextLayout
	readonly graphicCount: number
	readonly graphicFloats: Float32Array
	readonly graphicInts: Int32Array
	readonly objectCount: number
	readonly objectFloats: Float32Array
	readonly objectInts: Int32Array
	// By object id, where the floats their offsets alone do not say are placed: aligned ones, and those following
	// the text of a section's sideways frame. Recorded only by layouts for editing (Engine.recordMarks).
	readonly floatPlaces?: ReadonlyMap<number, FloatPlace> | undefined
	readonly sourceCount: number
	readonly sourceInts: Int32Array
	readonly sourceTexts: readonly string[]
	// The part each source's item belongs to (its paragraph may come from an overlay part), -1 without one.
	readonly sourceParts: Int32Array
	// The object (DocumentLayout.objects id) whose text box each source's paragraph is laid out in, -1 for none.
	readonly sourceOwners: Int32Array
	// Recorded only by layouts for editing (Engine.recordMarks): `marked` says whether any source has them.
	readonly sourceMarks: Float32Array
	readonly marked: boolean
	// Per source, when the layout records them, SOURCE_MAP_INTS per laid-out item of its paragraphs: all in
	// one pool per page, source s using [sourceMapRanges[2s], sourceMapRanges[2s + 1]) of it.
	readonly sourceMapPool: Int32Array
	readonly sourceMapRanges: Int32Array
	readonly clipCount: number
	readonly clipFloats: Float32Array
	readonly clipInts: Int32Array
	// Text turned sideways in a box (layout/turns.ts).
	readonly turnCount: number
	readonly turnFloats: Float32Array
	readonly turnInts: Int32Array
}

// A source's map from items to its text: part, item, start and end offset of what the item laid out, in
// text order (items of one paragraph ascending). Items that laid out nothing have no entry.
export const SOURCE_MAP_INTS = 4

const PIN_INTS = 10
// A body block's start (blockStart): lines, graphics, objects, clips and turns.
const BLOCK_INTS = 5

// `view` with only the objects `at` names (stackObjects: the slot each takes), in that order.
export function withObjectsAt(view: OutputView, at: Int32Array): OutputView {
	const objectFloats = new Float32Array(at.length * OBJECT_FLOATS)
	const objectInts = new Int32Array(at.length * OBJECT_INTS)

	for (let k = 0; k < at.length; k++) {
		const o = at[k] ?? 0

		objectFloats.set(view.objectFloats.subarray(o * OBJECT_FLOATS, (o + 1) * OBJECT_FLOATS), k * OBJECT_FLOATS)
		objectInts.set(view.objectInts.subarray(o * OBJECT_INTS, (o + 1) * OBJECT_INTS), k * OBJECT_INTS)
	}

	return {
		text: view.text,
		graphicCount: view.graphicCount,
		graphicFloats: view.graphicFloats,
		graphicInts: view.graphicInts,
		objectCount: at.length,
		objectFloats,
		objectInts,
		floatPlaces: view.floatPlaces,
		sourceCount: view.sourceCount,
		sourceInts: view.sourceInts,
		sourceTexts: view.sourceTexts,
		sourceParts: view.sourceParts,
		sourceOwners: view.sourceOwners,
		sourceMarks: view.sourceMarks,
		marked: view.marked,
		sourceMapPool: view.sourceMapPool,
		sourceMapRanges: view.sourceMapRanges,
		clipCount: view.clipCount,
		clipFloats: view.clipFloats,
		clipInts: view.clipInts,
		turnCount: view.turnCount,
		turnFloats: view.turnFloats,
		turnInts: view.turnInts
	}
}

// A position in an output to roll back to or move content after.
export class OutputMark {
	lines = 0
	graphics = 0
	objects = 0
	sources = 0
	clips = 0
	turns = 0

	copy(from: OutputMark): this {
		this.lines = from.lines
		this.graphics = from.graphics
		this.objects = from.objects
		this.sources = from.sources
		this.clips = from.clips
		this.turns = from.turns

		return this
	}
}

function clamp(value: number, low: number, high: number): number {
	return Math.max(low, Math.min(value, high))
}

// The count of the list (in blockStart's order) `mark` holds.
function blockEnd(mark: OutputMark, k: number): number {
	return k === 0 ? mark.lines : k === 1 ? mark.graphics : k === 2 ? mark.objects : k === 3 ? mark.clips : mark.turns
}

function growF32(a: Float32Array, size: number): Float32Array<ArrayBuffer> {
	const out = new Float32Array(Math.max(size, a.length * 2))

	out.set(a)

	return out
}

function growI32(a: Int32Array, size: number): Int32Array<ArrayBuffer> {
	const out = new Int32Array(Math.max(size, a.length * 2))

	out.set(a)

	return out
}

// Line `line` of `from` with its fragments and decorations, added to `to`.
function copyLine(from: TextLayout, line: number, to: TextLayout): void {
	const f = line * LINE_FLOATS
	const i = line * LINE_INTS

	to.addLine(
		from.lineFloats[f] ?? 0,
		from.lineFloats[f + 1] ?? 0,
		from.lineFloats[f + 2] ?? 0,
		from.lineFloats[f + 3] ?? 0,
		from.lineFloats[f + 4] ?? 0,
		from.lineInts[i + LineInt.TEXT_START] ?? 0,
		from.lineInts[i + LineInt.TEXT_END] ?? 0,
		from.lineInts[i + LineInt.FLAGS] ?? 0,
		from.lineInts[i + LineInt.SOURCE] ?? 0
	)

	const first = from.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
	const count = from.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0

	for (let k = first; k < first + count; k++) {
		const ff = k * FRAGMENT_FLOATS
		const fi = k * FRAGMENT_INTS

		to.addFragment(
			from.fragmentFloats[ff] ?? 0,
			from.fragmentFloats[ff + 1] ?? 0,
			from.fragmentFloats[ff + 2] ?? 0,
			from.fragmentFloats[ff + 3] ?? 0,
			from.fragmentInts[fi] ?? 0,
			from.fragmentInts[fi + 1] ?? 0,
			from.fragmentInts[fi + 2] ?? 0,
			from.fragmentInts[fi + 3] ?? 0,
			from.fragmentInts[fi + 4] ?? 0
		)
	}

	const firstDecoration = from.lineInts[i + LineInt.FIRST_DECORATION] ?? 0
	const end = line + 1 < from.lineCount ? (from.lineInts[i + LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : from.decorationCount

	for (let d = firstDecoration; d < end; d++) {
		const df = d * DECORATION_FLOATS
		const di = d * DECORATION_INTS

		to.addDecoration(
			(from.decorationInts[di] ?? 0) as DecorationKind,
			from.decorationInts[di + 1] ?? 0,
			from.decorationFloats[df] ?? 0,
			from.decorationFloats[df + 1] ?? 0,
			from.decorationFloats[df + 2] ?? 0,
			from.decorationFloats[df + 3] ?? 0
		)
	}
}

// The copied range [first, last + 1) of source indices [from, to) under `map` (offset by `base`), or null.
function remap(map: Int32Array, base: number, from: number, to: number): [number, number] | null {
	let first = -1
	let last = -1

	for (let k = Math.max(from, base); k < to && k - base < map.length; k++) {
		const index = map[k - base] ?? -1

		if (index < 0) continue

		if (first < 0) first = index

		last = index
	}

	return first < 0 ? null : [first, last + 1]
}

const NO_MARKS = new Float32Array(0)

// The arrays of an evicted page, shared by all of them (nothing writes a finished page's arrays).
let EMPTY_OUTPUT: OutputView | undefined

function emptyOutput(): OutputView {
	EMPTY_OUTPUT ??= {
		text: new TextLayout().compact(),
		graphicCount: 0,
		graphicFloats: new Float32Array(0),
		graphicInts: new Int32Array(0),
		objectCount: 0,
		objectFloats: new Float32Array(0),
		objectInts: new Int32Array(0),
		sourceCount: 0,
		sourceInts: new Int32Array(0),
		sourceTexts: [],
		sourceParts: new Int32Array(0),
		sourceOwners: new Int32Array(0),
		sourceMarks: NO_MARKS,
		marked: false,
		sourceMapPool: new Int32Array(0),
		sourceMapRanges: new Int32Array(0),
		clipCount: 0,
		clipFloats: new Float32Array(0),
		clipInts: new Int32Array(0),
		turnCount: 0,
		turnFloats: new Float32Array(0),
		turnInts: new Int32Array(0)
	}

	return EMPTY_OUTPUT
}

// Moves the edges source `source` records (sourceMarks) by dx.
function shiftMarks(marks: Float32Array, source: number, dx: number): void {
	const at = source * SOURCE_MARK_FLOATS

	marks[at + SourceMark.START] = (marks[at + SourceMark.START] ?? 0) + dx
	marks[at + SourceMark.END] = (marks[at + SourceMark.END] ?? 0) + dx
	marks[at + SourceMark.ROW] = (marks[at + SourceMark.ROW] ?? 0) + dx
}

// The growing output of one page (or of a story laid out off-page, then appended).
export class PageOutput {
	readonly text = new TextLayout()
	graphicCount = 0
	graphicFloats = new Float32Array(GRAPHIC_FLOATS * 32)
	graphicInts = new Int32Array(GRAPHIC_INTS * 32)
	objectCount = 0
	objectFloats = new Float32Array(OBJECT_FLOATS * 8)
	objectInts = new Int32Array(OBJECT_INTS * 8)
	floatPlaces: Map<number, FloatPlace> | undefined
	sourceCount = 0
	sourceInts = new Int32Array(SOURCE_INTS * 64)
	sourceTexts: string[] = []
	sourceParts = new Int32Array(64)
	sourceOwners = new Int32Array(64)
	sourceMarks = new Float32Array(SOURCE_MARK_FLOATS * 64)
	marked = false
	sourceMapPool = new Int32Array(0)
	sourceMapRanges = new Int32Array(128)
	private mapLength = 0
	clipCount = 0
	clipFloats = new Float32Array(CLIP_FLOATS * 4)
	clipInts = new Int32Array(CLIP_INTS * 4)
	turnCount = 0
	turnFloats = new Float32Array(0)
	turnInts = new Int32Array(0)
	// Per clip, the turn whose frame its box was laid out in (-1: the page's); toPage() puts it on the page.
	private clipTurns = new Int32Array(4)
	// w:lastRenderedPageBreak offsets per source (body paragraphs only), for checks against Word's breaks.
	sourceBreaks: (readonly number[] | undefined)[] = []
	// Ranges that keep their place when the page's text moves (moveText): objects positioned on the page or
	// its margins. PIN_INTS each: from and to of lines, graphics, objects, clips and turns.
	private pins: number[] = []
	// The text wraps around something positioned on the page or its margins: section vertical alignment lays
	// the text out again rather than moving it (kept through rollbacks: at worst laid out again for nothing).
	fixedWraps = false
	// The text wraps around something positioned with a paragraph or line: justified section vertical alignment
	// lays the text out again rather than moving its blocks apart (kept through rollbacks, as fixedWraps).
	anchoredWraps = false
	// Where each body block laid out on the page starts (BLOCK_INTS each), for justified vertical alignment.
	private blockStarts: number[] = []

	reset(): void {
		this.pins.length = 0
		this.blockStarts.length = 0
		this.fixedWraps = false
		this.anchoredWraps = false
		this.text.reset()
		this.graphicCount = 0
		this.objectCount = 0
		this.floatPlaces = undefined
		this.sourceCount = 0
		this.sourceTexts.length = 0
		this.marked = false
		this.mapLength = 0
		this.sourceBreaks.length = 0
		this.clipCount = 0
		this.turnCount = 0
	}

	// What was added since `from` was laid out in the frame of the box (x, y, width, height) and is drawn turned by
	// `angle` onto it (see layout/turns.ts), or with angle WARP through `map` (a, b, c, d, e, f from the box's top left
	// corner); the turns and clips added since then lie in its frame. `flags`: TurnFlag.
	addTurn(
		angle: BoxAngle | typeof WARP,
		x: number,
		y: number,
		width: number,
		height: number,
		from: OutputMark,
		flags = 0,
		map: readonly number[] = IDENTITY_MAP
	): void {
		if (this.text.lineCount <= from.lines && this.graphicCount <= from.graphics && this.objectCount <= from.objects) return

		const index = this.turnCount

		for (let t = from.turns; t < index; t++)
			if ((this.turnInts[t * TURN_INTS + TurnInt.PARENT] ?? -1) < 0) this.turnInts[t * TURN_INTS + TurnInt.PARENT] = index

		for (let c = from.clips; c < this.clipCount; c++) if ((this.clipTurns[c] ?? -1) < 0) this.clipTurns[c] = index

		if ((index + 1) * TURN_INTS > this.turnInts.length) {
			this.turnInts = growI32(this.turnInts, (index + 1) * TURN_INTS)
			this.turnFloats = growF32(this.turnFloats, (index + 1) * TURN_FLOATS)
		}

		const f = index * TURN_FLOATS
		const i = index * TURN_INTS

		this.turnFloats[f] = x
		this.turnFloats[f + 1] = y
		this.turnFloats[f + 2] = width
		this.turnFloats[f + 3] = height

		for (let k = 0; k < 6; k++) this.turnFloats[f + 4 + k] = map[k] ?? 0

		this.turnInts[i] = angle
		this.turnInts[i + 1] = from.lines
		this.turnInts[i + 2] = this.text.lineCount
		this.turnInts[i + 3] = from.graphics
		this.turnInts[i + 4] = this.graphicCount
		this.turnInts[i + 5] = from.objects
		this.turnInts[i + 6] = this.objectCount
		this.turnInts[i + TurnInt.PARENT] = -1
		this.turnInts[i + TurnInt.FLAGS] = flags
		this.turnCount++
	}

	// Turn `turn`, laid out last over everything since `from`, settled: the objects placed in its frame outside any
	// turn within it and the clips laid out in its frame or within it are put on the page, where they are drawn
	// upright (objects) or cut (clips, in page coordinates as painters take them).
	toPage(turn: number, from: OutputMark): void {
		const i = turn * TURN_INTS
		const objectTo = this.turnInts[i + TurnInt.OBJECT_TO] ?? 0
		const rect: TurnedRect = { x: 0, y: 0, width: 0, height: 0 }
		const matrix = turnMatrixAt(this.turnFloats, this.turnInts, turn)
		const inner = turnsOf(turn, this.turnInts, objectTo, TurnInt.OBJECT_FROM)

		for (let o = this.turnInts[i + TurnInt.OBJECT_FROM] ?? 0; o < objectTo; o++) {
			if ((inner?.[o] ?? -1) >= 0) continue

			const f = o * OBJECT_FLOATS

			turnRect(
				matrix,
				this.objectFloats[f] ?? 0,
				this.objectFloats[f + 1] ?? 0,
				this.objectFloats[f + 2] ?? 0,
				this.objectFloats[f + 3] ?? 0,
				rect
			)
			this.objectFloats[f] = rect.x
			this.objectFloats[f + 1] = rect.y
			this.objectFloats[f + 2] = rect.width
			this.objectFloats[f + 3] = rect.height
		}

		// Its objects are drawn upright now; those of the turns within it keep theirs.
		this.turnInts[i + TurnInt.OBJECT_FROM] = objectTo

		const matrices = new Map<number, TurnMatrix>()

		for (let c = from.clips; c < this.clipCount; c++) {
			const owner = this.clipTurns[c] ?? -1
			const at = owner < 0 ? turn : owner
			let m = matrices.get(at)

			if (m === undefined) {
				m = turnMatrixAt(this.turnFloats, this.turnInts, at)
				matrices.set(at, m)
			}

			const f = c * CLIP_FLOATS

			turnRect(
				m,
				this.clipFloats[f] ?? 0,
				this.clipFloats[f + 1] ?? 0,
				this.clipFloats[f + 2] ?? 0,
				this.clipFloats[f + 3] ?? 0,
				rect
			)
			this.clipFloats[f] = rect.x
			this.clipFloats[f + 1] = rect.y
			this.clipFloats[f + 2] = rect.width
			this.clipFloats[f + 3] = rect.height
			this.clipTurns[c] = -1
		}
	}

	addClip(
		x: number,
		y: number,
		width: number,
		height: number,
		lineFrom: number,
		lineTo: number,
		objectFrom: number,
		objectTo: number
	): void {
		if (lineTo <= lineFrom && objectTo <= objectFrom) return

		const index = this.clipCount

		if ((index + 1) * CLIP_INTS > this.clipInts.length) {
			this.clipInts = growI32(this.clipInts, (index + 1) * CLIP_INTS)
			this.clipFloats = growF32(this.clipFloats, (index + 1) * CLIP_FLOATS)
		}

		if (index + 1 > this.clipTurns.length) this.clipTurns = growI32(this.clipTurns, index + 1)

		this.clipTurns[index] = -1

		const f = index * CLIP_FLOATS
		const i = index * CLIP_INTS

		this.clipFloats[f] = x
		this.clipFloats[f + 1] = y
		this.clipFloats[f + 2] = width
		this.clipFloats[f + 3] = height
		this.clipInts[i] = lineFrom
		this.clipInts[i + 1] = lineTo
		this.clipInts[i + 2] = objectFrom
		this.clipInts[i + 3] = objectTo
		this.clipCount++
	}

	addSource(
		region: Region,
		story: number,
		item: number,
		flags: number,
		text: string,
		breaks?: readonly number[],
		part = -1,
		map?: ArrayLike<number>,
		mapStart = 0,
		mapEnd: number = map?.length ?? 0
	): number {
		const source = this.sourceCount

		if ((source + 1) * SOURCE_INTS > this.sourceInts.length) this.sourceInts = growI32(this.sourceInts, (source + 1) * SOURCE_INTS)
		if (source + 1 > this.sourceParts.length) this.sourceParts = growI32(this.sourceParts, source + 1)
		if (source + 1 > this.sourceOwners.length) this.sourceOwners = growI32(this.sourceOwners, source + 1)
		if ((source + 1) * SOURCE_MARK_FLOATS > this.sourceMarks.length)
			this.sourceMarks = growF32(this.sourceMarks, (source + 1) * SOURCE_MARK_FLOATS)
		if ((source + 1) * 2 > this.sourceMapRanges.length) this.sourceMapRanges = growI32(this.sourceMapRanges, (source + 1) * 2)

		const at = source * SOURCE_INTS

		this.sourceInts[at] = region
		this.sourceInts[at + 1] = story
		this.sourceInts[at + 2] = item
		this.sourceInts[at + 3] = flags
		this.sourceTexts[source] = text
		this.sourceParts[source] = part
		this.sourceOwners[source] = -1
		this.sourceMarks.fill(Number.NaN, source * SOURCE_MARK_FLOATS, (source + 1) * SOURCE_MARK_FLOATS)
		this.sourceMapRanges[source * 2] = this.mapLength

		if (map !== undefined && mapEnd > mapStart) {
			const length = mapEnd - mapStart

			if (this.mapLength + length > this.sourceMapPool.length)
				this.sourceMapPool = growI32(this.sourceMapPool, this.mapLength + length)

			for (let k = 0; k < length; k++) this.sourceMapPool[this.mapLength + k] = map[mapStart + k] ?? 0

			this.mapLength += length
		}

		this.sourceMapRanges[source * 2 + 1] = this.mapLength
		this.sourceBreaks[source] = breaks
		this.sourceCount++

		return source
	}

	// Sources [from, to) are text of object `id`'s text box; those of a box inside it keep theirs.
	ownSources(from: number, to: number, id: number): void {
		for (let s = from; s < to; s++) if (this.sourceOwners[s] === -1) this.sourceOwners[s] = id
	}

	// Sources [from, to) keep their East Asian characters sideways (SourceFlag.SIDEWAYS); those of a box inside them
	// keep their own.
	keepSideways(from: number, to: number): void {
		for (let s = from; s < to; s++)
			if (this.sourceOwners[s] === -1) this.sourceInts[s * SOURCE_INTS + SourceInt.FLAGS] = this.sourceFlags(s) | SourceFlag.SIDEWAYS
	}

	sourceFlags(source: number): number {
		return this.sourceInts[source * SOURCE_INTS + SourceInt.FLAGS] ?? 0
	}

	// What formatting marks need of `source` (see SOURCE_MARK_FLOATS): `row` NaN but for a ROW_END source.
	markSource(source: number, start: number, end: number, style: number, row = Number.NaN): void {
		const at = source * SOURCE_MARK_FLOATS

		this.marked = true
		this.sourceMarks[at + SourceMark.START] = start
		this.sourceMarks[at + SourceMark.END] = end
		this.sourceMarks[at + SourceMark.STYLE] = style
		this.sourceMarks[at + SourceMark.ROW] = row
	}

	// The first line of the paragraph of `source` starts `pushed` below the paragraph's top.
	markPushed(source: number, pushed: number): void {
		this.sourceMarks[source * SOURCE_MARK_FLOATS + SourceMark.PUSHED] = pushed
	}

	addGraphic(kind: PageGraphic, key: number, layer: Layer, x: number, y: number, width: number, height: number): void {
		if (!(width > 0 && height > 0)) return

		const index = this.graphicCount

		if ((index + 1) * GRAPHIC_INTS > this.graphicInts.length) {
			this.graphicInts = growI32(this.graphicInts, (index + 1) * GRAPHIC_INTS)
			this.graphicFloats = growF32(this.graphicFloats, (index + 1) * GRAPHIC_FLOATS)
		}

		const f = index * GRAPHIC_FLOATS
		const i = index * GRAPHIC_INTS

		this.graphicFloats[f] = x
		this.graphicFloats[f + 1] = y
		this.graphicFloats[f + 2] = width
		this.graphicFloats[f + 3] = height
		this.graphicInts[i] = kind
		this.graphicInts[i + 1] = key
		this.graphicInts[i + 2] = layer
		this.graphicCount++
	}

	addObject(id: number, layer: Layer, source: number, x: number, y: number, width: number, height: number): void {
		const index = this.objectCount

		if ((index + 1) * OBJECT_INTS > this.objectInts.length) {
			this.objectInts = growI32(this.objectInts, (index + 1) * OBJECT_INTS)
			this.objectFloats = growF32(this.objectFloats, (index + 1) * OBJECT_FLOATS)
		}

		const f = index * OBJECT_FLOATS
		const i = index * OBJECT_INTS

		this.objectFloats[f] = x
		this.objectFloats[f + 1] = y
		this.objectFloats[f + 2] = width
		this.objectFloats[f + 3] = height
		this.objectInts[i] = id
		this.objectInts[i + 1] = layer
		this.objectInts[i + 2] = source
		this.objectCount++
	}

	// Puts the objects of each layer in paint order: ascending `z` (wp:anchor/@relativeHeight, ECMA-376 §20.4.2.3),
	// ties in the order they were placed. Each layer keeps its slots; objects a clip or a turn draws through keep theirs
	// (both name ranges of objects).
	// Once an object placed before `boundary` (a page's body; its header and footer follow) moves past it, returns
	// the slot each object placed before `boundary` now takes; undefined while [0, boundary) holds just them.
	stackObjects(z: (id: number) => number, boundary = this.objectCount): Int32Array | undefined {
		const count = this.objectCount
		let pinned: Uint8Array | undefined
		// The index each slot's object was placed at, once one moves.
		let origin: Int32Array | undefined

		for (let c = 0; c < this.clipCount; c++) {
			const from = this.clipInts[c * CLIP_INTS + 2] ?? 0
			const to = Math.min(count, this.clipInts[c * CLIP_INTS + 3] ?? 0)

			if (to > from) pinned ??= new Uint8Array(count)

			for (let o = from; o < to; o++) if (pinned !== undefined) pinned[o] = 1
		}

		for (let t = 0; t < this.turnCount; t++) {
			const from = this.turnInts[t * TURN_INTS + TurnInt.OBJECT_FROM] ?? 0
			const to = Math.min(count, this.turnInts[t * TURN_INTS + TurnInt.OBJECT_TO] ?? 0)

			if (to > from) pinned ??= new Uint8Array(count)

			for (let o = from; o < to; o++) if (pinned !== undefined) pinned[o] = 1
		}

		for (const layer of [Layer.BEHIND, Layer.TEXT, Layer.FRONT]) {
			const slots: number[] = []
			let ordered = true
			let last = -Infinity

			for (let o = 0; o < count; o++) {
				if (this.objectInts[o * OBJECT_INTS + 1] !== layer || pinned?.[o] === 1) continue

				const value = z(this.objectInts[o * OBJECT_INTS] ?? -1)

				if (value < last) ordered = false

				last = Math.max(last, value)
				slots.push(o)
			}

			if (ordered) continue

			const keys = slots.map(o => z(this.objectInts[o * OBJECT_INTS] ?? -1))
			const order = slots.map((_, k) => k).sort((a, b) => (keys[a] ?? 0) - (keys[b] ?? 0) || a - b)
			const floats = this.objectFloats.slice(0, count * OBJECT_FLOATS)
			const ints = this.objectInts.slice(0, count * OBJECT_INTS)
			const origins = (origin ??= Int32Array.from({ length: count }, (_, o) => o)).slice()

			for (let k = 0; k < slots.length; k++) {
				const to = slots[k] ?? 0
				const from = slots[order[k] ?? k] ?? 0

				this.objectFloats.set(floats.subarray(from * OBJECT_FLOATS, (from + 1) * OBJECT_FLOATS), to * OBJECT_FLOATS)
				this.objectInts.set(ints.subarray(from * OBJECT_INTS, (from + 1) * OBJECT_INTS), to * OBJECT_INTS)
				origin[to] = origins[from] ?? from
			}
		}

		if (origin === undefined) return undefined

		let crossed = false

		for (let o = 0; o < boundary && !crossed; o++) crossed = (origin[o] ?? o) >= boundary

		if (!crossed) return undefined

		const at = new Int32Array(boundary)

		for (let o = 0; o < count; o++) {
			const placed = origin[o] ?? o

			if (placed < boundary) at[placed] = o
		}

		return at
	}

	mark(into: OutputMark = new OutputMark()): OutputMark {
		into.lines = this.text.lineCount
		into.graphics = this.graphicCount
		into.objects = this.objectCount
		into.sources = this.sourceCount
		into.clips = this.clipCount
		into.turns = this.turnCount

		return into
	}

	rollback(mark: OutputMark): void {
		this.unpin(mark)
		this.unstart(mark)
		this.text.truncate(mark.lines)
		this.graphicCount = Math.min(this.graphicCount, mark.graphics)
		this.objectCount = Math.min(this.objectCount, mark.objects)
		this.clipCount = Math.min(this.clipCount, mark.clips)

		if (mark.turns < this.turnCount) {
			this.turnCount = mark.turns

			// What lay in a turn taken back lies in the frame it lay in.
			for (let t = 0; t < this.turnCount; t++)
				if ((this.turnInts[t * TURN_INTS + TurnInt.PARENT] ?? -1) >= mark.turns) this.turnInts[t * TURN_INTS + TurnInt.PARENT] = -1

			for (let c = 0; c < this.clipCount; c++) if ((this.clipTurns[c] ?? -1) >= mark.turns) this.clipTurns[c] = -1
		}

		if (mark.sources < this.sourceCount) {
			this.sourceCount = mark.sources
			this.sourceTexts.length = mark.sources
			this.mapLength = mark.sources > 0 ? (this.sourceMapRanges[mark.sources * 2 - 1] ?? 0) : 0
			this.sourceBreaks.length = mark.sources
		}
	}

	// Moves what was added between `from` and `to` (default: now) by (dx, dy).
	move(from: OutputMark, to: OutputMark | null, dx: number, dy: number): void {
		const text = this.text
		const lineEnd = to?.lines ?? text.lineCount

		if (dx === 0 && dy === 0) return

		for (let line = from.lines; line < lineEnd; line++) {
			const f = line * LINE_FLOATS
			const i = line * LINE_INTS

			text.lineFloats[f] = (text.lineFloats[f] ?? 0) + dy
			text.lineFloats[f + 2] = (text.lineFloats[f + 2] ?? 0) + dy
			text.lineFloats[f + 3] = (text.lineFloats[f + 3] ?? 0) + dx

			if (dx !== 0) {
				const first = text.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
				const count = text.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0

				for (let k = first; k < first + count; k++)
					text.fragmentFloats[k * FRAGMENT_FLOATS] = (text.fragmentFloats[k * FRAGMENT_FLOATS] ?? 0) + dx
			}
		}

		if (from.lines < lineEnd) {
			const firstDecoration = text.lineInts[from.lines * LINE_INTS + LineInt.FIRST_DECORATION] ?? text.decorationCount
			const lastDecoration =
				lineEnd < text.lineCount ? (text.lineInts[lineEnd * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : text.decorationCount

			for (let d = firstDecoration; d < lastDecoration; d++) {
				const f = d * DECORATION_FLOATS

				text.decorationFloats[f] = (text.decorationFloats[f] ?? 0) + dx
				text.decorationFloats[f + 1] = (text.decorationFloats[f + 1] ?? 0) + dy
			}
		}

		const graphicEnd = to?.graphics ?? this.graphicCount

		for (let g = from.graphics; g < graphicEnd; g++) {
			const f = g * GRAPHIC_FLOATS

			this.graphicFloats[f] = (this.graphicFloats[f] ?? 0) + dx
			this.graphicFloats[f + 1] = (this.graphicFloats[f + 1] ?? 0) + dy
		}

		const objectEnd = to?.objects ?? this.objectCount

		for (let o = from.objects; o < objectEnd; o++) {
			const f = o * OBJECT_FLOATS

			this.objectFloats[f] = (this.objectFloats[f] ?? 0) + dx
			this.objectFloats[f + 1] = (this.objectFloats[f + 1] ?? 0) + dy
		}

		const clipEnd = to?.clips ?? this.clipCount

		for (let c = from.clips; c < clipEnd; c++) {
			const f = c * CLIP_FLOATS

			this.clipFloats[f] = (this.clipFloats[f] ?? 0) + dx
			this.clipFloats[f + 1] = (this.clipFloats[f + 1] ?? 0) + dy
		}

		const turnEnd = to?.turns ?? this.turnCount

		for (let t = from.turns; t < turnEnd; t++) {
			const f = t * TURN_FLOATS

			this.turnFloats[f] = (this.turnFloats[f] ?? 0) + dx
			this.turnFloats[f + 1] = (this.turnFloats[f + 1] ?? 0) + dy
		}

		if (dx !== 0) {
			const sourceEnd = to?.sources ?? this.sourceCount

			for (let s = from.sources; s < sourceEnd; s++) shiftMarks(this.sourceMarks, s, dx)
		}
	}

	// East Asian characters on the lines added since `from` stand upright in their sideways text (core/text/upright.ts):
	// those lines are laid down again with them split out. Lines of turns added since, which run their own way, are
	// left as they are.
	uprightSince(from: OutputMark, measure: UprightMeasure): void {
		const text = this.text

		if (from.lines >= text.lineCount) return

		const tail = new TextLayout()
		// Only the texts of these lines (by source) are looked through.
		const texts: string[] = []
		const inner = this.innerLines(from)

		for (let line = from.lines; line < text.lineCount; line++) {
			const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0

			if (inner?.[line - from.lines] !== 1 && (this.sourceFlags(source) & SourceFlag.SIDEWAYS) === 0)
				texts[source] = this.sourceTexts[source] ?? ""

			copyLine(text, line, tail)
		}

		const split = splitUpright(tail, texts, measure)

		if (split === tail) return

		text.truncate(from.lines)

		for (let line = 0; line < split.lineCount; line++) copyLine(split, line, text)
	}

	// Per line since `from`, 1 for one of a turn added since (undefined for none).
	private innerLines(from: OutputMark): Uint8Array | undefined {
		if (this.turnCount <= from.turns) return undefined

		const out = new Uint8Array(Math.max(0, this.text.lineCount - from.lines))

		for (let t = from.turns; t < this.turnCount; t++) {
			const to = Math.min(this.text.lineCount, this.turnInts[t * TURN_INTS + TurnInt.LINE_TO] ?? 0)

			for (let line = Math.max(from.lines, this.turnInts[t * TURN_INTS + TurnInt.LINE_FROM] ?? 0); line < to; line++)
				out[line - from.lines] = 1
		}

		return out
	}

	// Mirrors what was added since `from` across the band [top, top + height): the first line ends up at its bottom
	// (lines and what they carry move whole; graphics, objects and clips take their mirrored place). A turn added
	// since is a box mirrored whole: what lies in its frame moves with it.
	mirrorSince(from: OutputMark, top: number, height: number): void {
		const text = this.text
		const sum = 2 * top + height
		// Per turn since `from`, how far its box moves, set once for the outermost (those lying in no other since).
		const turnShift: number[] = []

		for (let t = this.turnCount - 1; t >= from.turns; t--) {
			const parent = this.turnInts[t * TURN_INTS + TurnInt.PARENT] ?? -1
			const y = this.turnFloats[t * TURN_FLOATS + 1] ?? 0

			turnShift[t - from.turns] =
				parent > t && parent < this.turnCount
					? (turnShift[parent - from.turns] ?? 0)
					: sum - (this.turnFloats[t * TURN_FLOATS + 3] ?? 0) - 2 * y
		}

		const shiftOf = (owners: Int32Array | undefined, k: number): number | undefined => {
			const turn = owners?.[k] ?? -1

			return turn >= from.turns ? turnShift[turn - from.turns] : undefined
		}
		const lineTurns =
			this.turnCount > from.turns ? turnsOf(this.turnCount, this.turnInts, text.lineCount, TurnInt.LINE_FROM) : undefined

		for (let t = from.turns; t < this.turnCount; t++)
			this.turnFloats[t * TURN_FLOATS + 1] = (this.turnFloats[t * TURN_FLOATS + 1] ?? 0) + (turnShift[t - from.turns] ?? 0)

		for (let line = from.lines; line < text.lineCount; line++) {
			const f = line * LINE_FLOATS
			const dy = shiftOf(lineTurns, line) ?? sum - (text.lineFloats[f + 1] ?? 0) - 2 * (text.lineFloats[f] ?? 0)

			text.lineFloats[f] = (text.lineFloats[f] ?? 0) + dy
			text.lineFloats[f + 2] = (text.lineFloats[f + 2] ?? 0) + dy

			const first = text.lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0
			const end =
				line + 1 < text.lineCount ? (text.lineInts[(line + 1) * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : text.decorationCount

			for (let d = first; d < end; d++)
				text.decorationFloats[d * DECORATION_FLOATS + 1] = (text.decorationFloats[d * DECORATION_FLOATS + 1] ?? 0) + dy
		}

		const graphicTurns =
			lineTurns === undefined ? undefined : turnsOf(this.turnCount, this.turnInts, this.graphicCount, TurnInt.GRAPHIC_FROM)

		for (let g = from.graphics; g < this.graphicCount; g++) {
			const f = g * GRAPHIC_FLOATS
			const y = this.graphicFloats[f + 1] ?? 0

			this.graphicFloats[f + 1] = y + (shiftOf(graphicTurns, g) ?? sum - 2 * y - (this.graphicFloats[f + 3] ?? 0))
		}

		const objectTurns =
			lineTurns === undefined ? undefined : turnsOf(this.turnCount, this.turnInts, this.objectCount, TurnInt.OBJECT_FROM)

		for (let o = from.objects; o < this.objectCount; o++) {
			const f = o * OBJECT_FLOATS
			const y = this.objectFloats[f + 1] ?? 0

			this.objectFloats[f + 1] = y + (shiftOf(objectTurns, o) ?? sum - 2 * y - (this.objectFloats[f + 3] ?? 0))
		}

		for (let c = from.clips; c < this.clipCount; c++) {
			const f = c * CLIP_FLOATS
			const y = this.clipFloats[f + 1] ?? 0

			this.clipFloats[f + 1] = y + (shiftOf(this.clipTurns, c) ?? sum - 2 * y - (this.clipFloats[f + 3] ?? 0))
		}
	}

	// Something keeps its place (pin).
	get pinned(): boolean {
		return this.pins.length > 0
	}

	// What was added since `from` keeps its place when moveText moves the rest.
	pin(from: OutputMark): void {
		this.unpin(from)
		this.pins.push(
			from.lines,
			this.text.lineCount,
			from.graphics,
			this.graphicCount,
			from.objects,
			this.objectCount,
			from.clips,
			this.clipCount,
			from.turns,
			this.turnCount
		)
	}

	// Drops the pins recorded since `mark`: they start at or after it in every list.
	private unpin(mark: OutputMark): void {
		const pins = this.pins

		while (
			pins.length > 0 &&
			(pins[pins.length - PIN_INTS] ?? 0) >= mark.lines &&
			(pins[pins.length - PIN_INTS + 2] ?? 0) >= mark.graphics &&
			(pins[pins.length - PIN_INTS + 4] ?? 0) >= mark.objects &&
			(pins[pins.length - PIN_INTS + 6] ?? 0) >= mark.clips &&
			(pins[pins.length - PIN_INTS + 8] ?? 0) >= mark.turns
		)
			pins.length -= PIN_INTS
	}

	// A body block starts here (justified section vertical alignment spreads the page's blocks apart).
	blockStart(): void {
		this.blockStarts.push(this.text.lineCount, this.graphicCount, this.objectCount, this.clipCount, this.turnCount)
	}

	// Drops the block starts recorded after `mark` (any list grew since it).
	private unstart(mark: OutputMark): void {
		const starts = this.blockStarts

		while (
			starts.length > 0 &&
			((starts[starts.length - BLOCK_INTS] ?? 0) > mark.lines ||
				(starts[starts.length - BLOCK_INTS + 1] ?? 0) > mark.graphics ||
				(starts[starts.length - BLOCK_INTS + 2] ?? 0) > mark.objects ||
				(starts[starts.length - BLOCK_INTS + 3] ?? 0) > mark.clips ||
				(starts[starts.length - BLOCK_INTS + 4] ?? 0) > mark.turns)
		)
			starts.length -= BLOCK_INTS
	}

	// Moves everything but the pinned ranges by dy (section vertical alignment).
	moveText(dy: number): void {
		this.moveUnpinned(new OutputMark(), this.mark(), dy)
	}

	// How many body blocks start between `from` and `to` below the first content there (see opensBlock).
	blockGaps(from: OutputMark, to: OutputMark): number {
		const starts = this.blockStarts
		const previous = new OutputMark().copy(from)
		let gaps = 0

		for (let s = 0; s < starts.length; s += BLOCK_INTS) {
			if (!this.opensBlock(s, previous, to)) continue

			gaps++
			this.startMark(s, previous)
		}

		return gaps
	}

	// Shares `free` out evenly between the gaps of the body blocks laid out between `from` and `to` (a column of
	// the page): each block moves down by its share more than the one above it, the first stays (justified
	// section vertical alignment). Pinned ranges keep their place. Blocks that hold nothing (started, then taken
	// back) are not counted.
	spreadText(from: OutputMark, to: OutputMark, free: number): void {
		const gaps = this.blockGaps(from, to)

		if (gaps === 0) return

		const starts = this.blockStarts
		const gap = free / gaps
		const start = new OutputMark().copy(from)
		const next = new OutputMark()
		let k = 0

		for (let s = 0; s < starts.length; s += BLOCK_INTS) {
			if (!this.opensBlock(s, start, to)) continue

			this.startMark(s, next)

			if (k > 0) this.moveUnpinned(start, next, k * gap)

			start.copy(next)
			k++
		}

		this.moveUnpinned(start, to, k * gap)
	}

	// The block start at `s` is one between `previous` (the block start before it, or where the range starts) and
	// `end`: something lies before it since `previous` and after it before `end`.
	private opensBlock(s: number, previous: OutputMark, end: OutputMark): boolean {
		const starts = this.blockStarts
		let before = false
		let after = false
		let inside = true

		for (let k = 0; k < BLOCK_INTS; k++) {
			const value = starts[s + k] ?? 0
			const low = blockEnd(previous, k)

			if (value < low) inside = false
			if (value > low) before = true
			if (value < blockEnd(end, k)) after = true
		}

		return inside && before && after
	}

	private startMark(s: number, into: OutputMark): OutputMark {
		const starts = this.blockStarts

		into.lines = starts[s] ?? 0
		into.graphics = starts[s + 1] ?? 0
		into.objects = starts[s + 2] ?? 0
		into.clips = starts[s + 3] ?? 0
		into.turns = starts[s + 4] ?? 0

		return into
	}

	// Moves what was added between `start` and `end` by dy, but for the pinned ranges.
	private moveUnpinned(start: OutputMark, end: OutputMark, dy: number): void {
		const pins = this.pins
		const from = new OutputMark().copy(start)
		const to = new OutputMark()

		for (let at = 0; at < pins.length; at += PIN_INTS) {
			to.lines = clamp(pins[at] ?? 0, start.lines, end.lines)
			to.graphics = clamp(pins[at + 2] ?? 0, start.graphics, end.graphics)
			to.objects = clamp(pins[at + 4] ?? 0, start.objects, end.objects)
			to.clips = clamp(pins[at + 6] ?? 0, start.clips, end.clips)
			to.turns = clamp(pins[at + 8] ?? 0, start.turns, end.turns)
			this.move(from, to, 0, dy)
			from.lines = clamp(pins[at + 1] ?? 0, start.lines, end.lines)
			from.graphics = clamp(pins[at + 3] ?? 0, start.graphics, end.graphics)
			from.objects = clamp(pins[at + 5] ?? 0, start.objects, end.objects)
			from.clips = clamp(pins[at + 7] ?? 0, start.clips, end.clips)
			from.turns = clamp(pins[at + 9] ?? 0, start.turns, end.turns)
		}

		this.move(from, end, 0, dy)
	}

	// Bottom of the content added since `from` (lines, graphics and objects), or -Infinity.
	bottomSince(from: OutputMark): number {
		let bottom = -Infinity
		const text = this.text

		for (let line = from.lines; line < text.lineCount; line++) {
			bottom = Math.max(bottom, (text.lineFloats[line * LINE_FLOATS] ?? 0) + (text.lineFloats[line * LINE_FLOATS + 1] ?? 0))
		}

		for (let g = from.graphics; g < this.graphicCount; g++) {
			bottom = Math.max(bottom, (this.graphicFloats[g * GRAPHIC_FLOATS + 1] ?? 0) + (this.graphicFloats[g * GRAPHIC_FLOATS + 3] ?? 0))
		}

		return bottom
	}

	// Appends what `source` holds between `from` and `to` (default: all of it) whose top lies in
	// [clipTop, clipBottom), moved by (dx, dy). Sources come along whole (up to `to`), renumbered.
	append(
		source: OutputView,
		dx: number,
		dy: number,
		clipTop = -Infinity,
		clipBottom = Infinity,
		from: OutputMark | null = null,
		to: OutputMark | null = null
	): void {
		const sourceOffset = this.sourceCount
		const sourceEnd = Math.min(source.sourceCount, to?.sources ?? source.sourceCount)

		for (let s = 0; s < sourceEnd; s++) {
			const at = s * SOURCE_INTS

			this.addSource(
				(source.sourceInts[at] ?? 0) as Region,
				source.sourceInts[at + 1] ?? -1,
				source.sourceInts[at + 2] ?? -1,
				source.sourceInts[at + 3] ?? 0,
				source.sourceTexts[s] ?? "",
				undefined,
				source.sourceParts[s] ?? -1,
				source.sourceMapPool,
				source.sourceMapRanges[s * 2] ?? 0,
				source.sourceMapRanges[s * 2 + 1] ?? 0
			)
			this.sourceOwners[sourceOffset + s] = source.sourceOwners[s] ?? -1

			if (source.marked) {
				this.marked = true
				this.sourceMarks.set(
					source.sourceMarks.subarray(s * SOURCE_MARK_FLOATS, (s + 1) * SOURCE_MARK_FLOATS),
					(sourceOffset + s) * SOURCE_MARK_FLOATS
				)

				if (dx !== 0) shiftMarks(this.sourceMarks, sourceOffset + s, dx)
			}
		}

		const text = source.text
		const out = this.text
		const lineStart = from?.lines ?? 0
		const lineEnd = Math.min(text.lineCount, to?.lines ?? text.lineCount)
		const mapped = source.clipCount > 0 || source.turnCount > 0
		// New index of each copied line (-1 when clipped away), for clip rectangles and turns.
		const lineMap = mapped ? new Int32Array(Math.max(0, lineEnd - lineStart)).fill(-1) : null
		// Turned content is kept or clipped away with its box (its own y is across the box).
		const lineTurns = turnsOf(source.turnCount, source.turnInts, lineEnd, TurnInt.LINE_FROM)
		const turnTop = (turn: number, y: number): number => (turn < 0 ? y : (source.turnFloats[turn * TURN_FLOATS + 1] ?? 0))

		for (let line = lineStart; line < lineEnd; line++) {
			const f = line * LINE_FLOATS
			const i = line * LINE_INTS
			const top = turnTop(lineTurns?.[line] ?? -1, text.lineFloats[f] ?? 0)

			if (top < clipTop - 1e-3 || top >= clipBottom - 1e-3) continue

			if (lineMap !== null) lineMap[line - lineStart] = out.lineCount

			out.addLine(
				(text.lineFloats[f] ?? 0) + dy,
				text.lineFloats[f + 1] ?? 0,
				(text.lineFloats[f + 2] ?? 0) + dy,
				(text.lineFloats[f + 3] ?? 0) + dx,
				text.lineFloats[f + 4] ?? 0,
				text.lineInts[i + LineInt.TEXT_START] ?? 0,
				text.lineInts[i + LineInt.TEXT_END] ?? 0,
				text.lineInts[i + LineInt.FLAGS] ?? 0,
				(text.lineInts[i + LineInt.SOURCE] ?? 0) + sourceOffset
			)

			const first = text.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
			const count = text.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0

			for (let k = first; k < first + count; k++) {
				const ff = k * FRAGMENT_FLOATS
				const fi = k * FRAGMENT_INTS

				out.addFragment(
					(text.fragmentFloats[ff] ?? 0) + dx,
					text.fragmentFloats[ff + 1] ?? 0,
					text.fragmentFloats[ff + 2] ?? 0,
					text.fragmentFloats[ff + 3] ?? 0,
					text.fragmentInts[fi] ?? 0,
					text.fragmentInts[fi + 1] ?? 0,
					text.fragmentInts[fi + 2] ?? 0,
					text.fragmentInts[fi + 3] ?? 0,
					text.fragmentInts[fi + 4] ?? 0
				)
			}

			const firstDecoration = text.lineInts[i + LineInt.FIRST_DECORATION] ?? 0
			const lastDecoration =
				line + 1 < text.lineCount ? (text.lineInts[i + LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : text.decorationCount

			for (let d = firstDecoration; d < lastDecoration; d++) {
				const df = d * DECORATION_FLOATS
				const di = d * DECORATION_INTS

				out.addDecoration(
					(text.decorationInts[di] ?? 0) as DecorationKind,
					text.decorationInts[di + 1] ?? 0,
					(text.decorationFloats[df] ?? 0) + dx,
					(text.decorationFloats[df + 1] ?? 0) + dy,
					text.decorationFloats[df + 2] ?? 0,
					text.decorationFloats[df + 3] ?? 0
				)
			}
		}

		const graphicStart = from?.graphics ?? 0
		const graphicEnd = Math.min(source.graphicCount, to?.graphics ?? source.graphicCount)
		const graphicTurns = turnsOf(source.turnCount, source.turnInts, graphicEnd, TurnInt.GRAPHIC_FROM)
		const graphicMap = graphicTurns === undefined ? null : new Int32Array(Math.max(0, graphicEnd - graphicStart)).fill(-1)

		for (let g = graphicStart; g < graphicEnd; g++) {
			const f = g * GRAPHIC_FLOATS
			const i = g * GRAPHIC_INTS
			const y = source.graphicFloats[f + 1] ?? 0
			const kept = turnTop(graphicTurns?.[g] ?? -1, y)

			if (kept < clipTop - 1e-3 || kept >= clipBottom - 1e-3) continue

			if (graphicMap !== null) graphicMap[g - graphicStart] = this.graphicCount

			this.addGraphic(
				(source.graphicInts[i] ?? 0) as PageGraphic,
				source.graphicInts[i + 1] ?? 0,
				(source.graphicInts[i + 2] ?? 0) as Layer,
				(source.graphicFloats[f] ?? 0) + dx,
				y + dy,
				source.graphicFloats[f + 2] ?? 0,
				source.graphicFloats[f + 3] ?? 0
			)
		}

		const objectStart = from?.objects ?? 0
		const objectEnd = Math.min(source.objectCount, to?.objects ?? source.objectCount)
		const objectMap = mapped ? new Int32Array(Math.max(0, objectEnd - objectStart)).fill(-1) : null
		const objectTurns = turnsOf(source.turnCount, source.turnInts, objectEnd, TurnInt.OBJECT_FROM)

		for (let o = objectStart; o < objectEnd; o++) {
			const f = o * OBJECT_FLOATS
			const i = o * OBJECT_INTS
			const y = source.objectFloats[f + 1] ?? 0
			const kept = turnTop(objectTurns?.[o] ?? -1, y)

			if (kept < clipTop - 1e-3 || kept >= clipBottom - 1e-3) continue

			const objectSource = source.objectInts[i + 2] ?? -1
			const place = source.floatPlaces?.get(source.objectInts[i] ?? -1)

			if (place !== undefined) {
				this.floatPlaces ??= new Map()
				this.floatPlaces.set(source.objectInts[i] ?? -1, place)
			}
			if (objectMap !== null) objectMap[o - objectStart] = this.objectCount

			this.addObject(
				source.objectInts[i] ?? 0,
				(source.objectInts[i + 1] ?? 0) as Layer,
				objectSource < 0 ? -1 : objectSource + sourceOffset,
				(source.objectFloats[f] ?? 0) + dx,
				y + dy,
				source.objectFloats[f + 2] ?? 0,
				source.objectFloats[f + 3] ?? 0
			)
		}

		if (lineMap === null || objectMap === null) return

		const turnMap = this.appendTurns(source, dx, dy, from, to, lineMap, lineStart, graphicMap, graphicStart, objectMap, objectStart)
		const turnStart = from?.turns ?? 0
		// A growing output's clips may still lie in the frame of one of its turns (clipTurns).
		const clipTurns = source instanceof PageOutput ? source.clipTurns : undefined
		const clipEnd = Math.min(source.clipCount, to?.clips ?? source.clipCount)

		for (let c = from?.clips ?? 0; c < clipEnd; c++) {
			const f = c * CLIP_FLOATS
			const i = c * CLIP_INTS
			const lines = remap(lineMap, lineStart, source.clipInts[i] ?? 0, source.clipInts[i + 1] ?? 0)
			const objects = remap(objectMap, objectStart, source.clipInts[i + 2] ?? 0, source.clipInts[i + 3] ?? 0)

			if (lines === null && objects === null) continue

			const index = this.clipCount

			this.addClip(
				(source.clipFloats[f] ?? 0) + dx,
				(source.clipFloats[f + 1] ?? 0) + dy,
				source.clipFloats[f + 2] ?? 0,
				source.clipFloats[f + 3] ?? 0,
				lines?.[0] ?? this.text.lineCount,
				lines?.[1] ?? this.text.lineCount,
				objects?.[0] ?? this.objectCount,
				objects?.[1] ?? this.objectCount
			)

			const owner = clipTurns?.[c] ?? -1

			if (owner >= turnStart && this.clipCount > index) this.clipTurns[index] = turnMap[owner - turnStart] ?? -1
		}
	}

	// The turns of what append() copied, onto the copies (a turn left with nothing copied is dropped); the copy of each
	// source turn from `from`, -1 when dropped.
	private appendTurns(
		source: OutputView,
		dx: number,
		dy: number,
		from: OutputMark | null,
		to: OutputMark | null,
		lineMap: Int32Array,
		lineStart: number,
		graphicMap: Int32Array | null,
		graphicStart: number,
		objectMap: Int32Array,
		objectStart: number
	): Int32Array {
		const turnEnd = Math.min(source.turnCount, to?.turns ?? source.turnCount)
		const turnStart = from?.turns ?? 0
		const firstTurn = this.turnCount
		// The copy of each source turn, -1 when dropped.
		const turnMap = new Int32Array(Math.max(0, turnEnd - turnStart)).fill(-1)

		for (let t = turnStart; t < turnEnd; t++) {
			const f = t * TURN_FLOATS
			const i = t * TURN_INTS
			const lines = remap(lineMap, lineStart, source.turnInts[i + 1] ?? 0, source.turnInts[i + 2] ?? 0)
			const graphics =
				graphicMap === null ? null : remap(graphicMap, graphicStart, source.turnInts[i + 3] ?? 0, source.turnInts[i + 4] ?? 0)
			const objects = remap(objectMap, objectStart, source.turnInts[i + 5] ?? 0, source.turnInts[i + 6] ?? 0)

			if (lines === null && graphics === null && objects === null) continue

			const index = this.turnCount

			if ((index + 1) * TURN_INTS > this.turnInts.length) {
				this.turnInts = growI32(this.turnInts, (index + 1) * TURN_INTS)
				this.turnFloats = growF32(this.turnFloats, (index + 1) * TURN_FLOATS)
			}

			const at = index * TURN_FLOATS
			const ints = index * TURN_INTS

			this.turnFloats[at] = (source.turnFloats[f] ?? 0) + dx
			this.turnFloats[at + 1] = (source.turnFloats[f + 1] ?? 0) + dy
			this.turnFloats[at + 2] = source.turnFloats[f + 2] ?? 0
			this.turnFloats[at + 3] = source.turnFloats[f + 3] ?? 0

			for (let k = 4; k < TURN_FLOATS; k++) this.turnFloats[at + k] = source.turnFloats[f + k] ?? 0

			this.turnInts[ints] = source.turnInts[i] ?? 90
			this.turnInts[ints + 1] = lines?.[0] ?? this.text.lineCount
			this.turnInts[ints + 2] = lines?.[1] ?? this.text.lineCount
			this.turnInts[ints + 3] = graphics?.[0] ?? this.graphicCount
			this.turnInts[ints + 4] = graphics?.[1] ?? this.graphicCount
			this.turnInts[ints + 5] = objects?.[0] ?? this.objectCount
			this.turnInts[ints + 6] = objects?.[1] ?? this.objectCount
			this.turnInts[ints + TurnInt.PARENT] = t
			this.turnInts[ints + TurnInt.FLAGS] = source.turnInts[i + TurnInt.FLAGS] ?? 0
			turnMap[t - turnStart] = index
			this.turnCount++
		}

		// The frames the copies lie in: the copies of their source's (a turn's frame comes after it).
		for (let index = firstTurn; index < this.turnCount; index++) {
			const t = this.turnInts[index * TURN_INTS + TurnInt.PARENT] ?? -1
			const parent = source.turnInts[t * TURN_INTS + TurnInt.PARENT] ?? -1

			this.turnInts[index * TURN_INTS + TurnInt.PARENT] =
				parent >= turnStart && parent < turnEnd ? (turnMap[parent - turnStart] ?? -1) : -1
		}

		return turnMap
	}
}

// A finished page: tight typed arrays, transferable to another thread.
export class PageDisplayList implements OutputView {
	readonly index: number
	// The page number fields show, and its text in the section's format.
	readonly number: number
	readonly numberText: string
	readonly section: number
	readonly width: number
	readonly height: number
	readonly text: TextLayout
	readonly graphicCount: number
	readonly graphicFloats: Float32Array
	readonly graphicInts: Int32Array
	readonly objectCount: number
	readonly objectFloats: Float32Array
	readonly objectInts: Int32Array
	readonly floatPlaces: ReadonlyMap<number, FloatPlace> | undefined
	readonly sourceCount: number
	readonly sourceInts: Int32Array
	readonly sourceTexts: readonly string[]
	readonly sourceParts: Int32Array
	readonly sourceOwners: Int32Array
	readonly sourceMarks: Float32Array
	readonly marked: boolean
	readonly sourceMapPool: Int32Array
	readonly sourceMapRanges: Int32Array
	readonly clipCount: number
	readonly clipFloats: Float32Array
	readonly clipInts: Int32Array
	readonly turnCount: number
	readonly turnFloats: Float32Array
	readonly turnInts: Int32Array
	// Body blocks on the page: the first and last body item (paragraph or table) with content here.
	readonly bodyFirst: number
	readonly bodyLast: number
	// Footnotes referenced on the page (by story), wherever they are placed.
	readonly footnotes: readonly number[]
	// False for an evicted page (see evicted()): what it shows is gone, laid out again on demand.
	readonly resident: boolean
	// Stands for what the page shows as one layout of it gave it: shared by its moved copies, its evicted stand-in
	// and the same page laid out again from that stand-in; new whenever the page is laid out otherwise.
	readonly content: object
	// Where the page shows the body's objects once stacking moved some of a header or footer among them
	// (stackObjects), undefined while the body's objects are its first. Kept with the list: a page laid out again
	// for an evicted one stacks with the header and footer of that layout.
	readonly bodyObjects: Int32Array | undefined
	// An evicted page's: per source, the part of its text its lines showed (the first's start and the last's end; an
	// empty range, start past end, for none). Undefined for a page with its lines.
	readonly sourceSpans: Int32Array | undefined

	constructor(
		output: OutputView,
		info: {
			index: number
			number: number
			numberText: string
			section: number
			width: number
			height: number
			bodyFirst: number
			bodyLast: number
			footnotes?: readonly number[]
		},
		// Share the arrays of a finished page (or of an evicted one's few) instead of copying them.
		shared = false,
		resident = true,
		content?: object,
		bodyObjects?: Int32Array,
		sourceSpans?: Int32Array
	) {
		this.resident = shared && output instanceof PageDisplayList ? output.resident && resident : resident
		this.content = content ?? (shared && output instanceof PageDisplayList ? output.content : {})
		this.bodyObjects = bodyObjects ?? (shared && output instanceof PageDisplayList ? output.bodyObjects : undefined)
		this.sourceSpans = sourceSpans ?? (shared && output instanceof PageDisplayList ? output.sourceSpans : undefined)
		this.index = info.index
		this.number = info.number
		this.numberText = info.numberText
		this.section = info.section
		this.width = info.width
		this.height = info.height
		this.bodyFirst = info.bodyFirst
		this.bodyLast = info.bodyLast
		this.footnotes = info.footnotes ?? NO_FOOTNOTES
		// A growing output starts another map for its next page (reset).
		this.floatPlaces = output.floatPlaces
		if (shared) {
			this.text = output.text
			this.graphicCount = output.graphicCount
			this.graphicFloats = output.graphicFloats
			this.graphicInts = output.graphicInts
			this.objectCount = output.objectCount
			this.objectFloats = output.objectFloats
			this.objectInts = output.objectInts
			this.sourceCount = output.sourceCount
			this.sourceInts = output.sourceInts
			this.sourceTexts = output.sourceTexts
			this.sourceParts = output.sourceParts
			this.sourceOwners = output.sourceOwners
			this.sourceMarks = output.sourceMarks
			this.marked = output.marked
			this.sourceMapPool = output.sourceMapPool
			this.sourceMapRanges = output.sourceMapRanges
			this.clipCount = output.clipCount
			this.clipFloats = output.clipFloats
			this.clipInts = output.clipInts
			this.turnCount = output.turnCount
			this.turnFloats = output.turnFloats
			this.turnInts = output.turnInts

			return
		}

		this.text = output.text.compact()
		this.graphicCount = output.graphicCount
		this.graphicFloats = output.graphicFloats.slice(0, output.graphicCount * GRAPHIC_FLOATS)
		this.graphicInts = output.graphicInts.slice(0, output.graphicCount * GRAPHIC_INTS)
		this.objectCount = output.objectCount
		this.objectFloats = output.objectFloats.slice(0, output.objectCount * OBJECT_FLOATS)
		this.objectInts = output.objectInts.slice(0, output.objectCount * OBJECT_INTS)
		this.sourceCount = output.sourceCount
		this.sourceInts = output.sourceInts.slice(0, output.sourceCount * SOURCE_INTS)
		this.sourceTexts = output.sourceTexts.slice(0, output.sourceCount)
		this.sourceParts = output.sourceParts.slice(0, output.sourceCount)
		this.sourceOwners = output.sourceOwners.slice(0, output.sourceCount)
		this.marked = output.marked
		this.sourceMarks = output.marked ? output.sourceMarks.slice(0, output.sourceCount * SOURCE_MARK_FLOATS) : NO_MARKS
		this.sourceMapRanges = output.sourceMapRanges.slice(0, output.sourceCount * 2)
		this.sourceMapPool = output.sourceMapPool.slice(0, this.sourceMapRanges[output.sourceCount * 2 - 1] ?? 0)
		this.clipCount = output.clipCount
		this.clipFloats = output.clipFloats.slice(0, output.clipCount * CLIP_FLOATS)
		this.clipInts = output.clipInts.slice(0, output.clipCount * CLIP_INTS)
		this.turnCount = output.turnCount
		this.turnFloats = output.turnFloats.slice(0, output.turnCount * TURN_FLOATS)
		this.turnInts = output.turnInts.slice(0, output.turnCount * TURN_INTS)
	}

	// Bytes of the typed arrays. The source texts are not included: each is the laid-out text of a whole
	// paragraph (built once per layout of it, list markers and field results included), shared by the pages it
	// spans in this realm but copied with every page that is sent to another thread; see textLength.
	get byteLength(): number {
		return (
			this.text.byteLength +
			this.graphicFloats.byteLength +
			this.graphicInts.byteLength +
			this.objectFloats.byteLength +
			this.objectInts.byteLength +
			this.sourceInts.byteLength +
			this.sourceOwners.byteLength +
			this.sourceMarks.byteLength +
			this.clipFloats.byteLength +
			this.clipInts.byteLength +
			this.turnFloats.byteLength +
			this.turnInts.byteLength
		)
	}

	// The page without what it shows: its place, number, size and which paragraphs of which parts it holds (sources,
	// without their text, and which part of it: sourceSpans), all an index of the pages reads. Nothing else is kept; the
	// page is laid out again to be read.
	evicted(): PageDisplayList {
		if (!this.resident) return this

		// The other per-source arrays are left empty: nothing reads them of an evicted page.
		const output: OutputView = {
			...emptyOutput(),
			sourceCount: this.sourceCount,
			sourceInts: this.sourceInts,
			sourceParts: this.sourceParts
		}

		return new PageDisplayList(
			output,
			{
				index: this.index,
				number: this.number,
				numberText: this.numberText,
				section: this.section,
				width: this.width,
				height: this.height,
				bodyFirst: this.bodyFirst,
				bodyLast: this.bodyLast,
				footnotes: this.footnotes
			},
			true,
			false,
			this.content,
			undefined,
			this.spans()
		)
	}

	private spans(): Int32Array {
		const out = new Int32Array(this.sourceCount * 2)
		const { lineCount, lineInts } = this.text

		for (let source = 0; source < this.sourceCount; source++) out[source * 2] = 1

		for (let line = 0; line < lineCount; line++) {
			const at = line * LINE_INTS
			const source = lineInts[at + LineInt.SOURCE] ?? -1

			if (source < 0 || source >= this.sourceCount) continue

			const from = lineInts[at + LineInt.TEXT_START] ?? 0
			const to = lineInts[at + LineInt.TEXT_END] ?? 0
			const none = (out[source * 2] ?? 0) > (out[source * 2 + 1] ?? 0)

			out[source * 2] = none ? from : Math.min(out[source * 2] ?? 0, from)
			out[source * 2 + 1] = none ? to : Math.max(out[source * 2 + 1] ?? 0, to)
		}

		return out
	}

	// This evicted page under a new content token: it is to be laid out otherwise than the layout it stood for gave.
	relaid(): PageDisplayList {
		return new PageDisplayList(
			this,
			{
				index: this.index,
				number: this.number,
				numberText: this.numberText,
				section: this.section,
				width: this.width,
				height: this.height,
				bodyFirst: this.bodyFirst,
				bodyLast: this.bodyLast,
				footnotes: this.footnotes
			},
			true,
			false,
			{}
		)
	}

	// This page (laid out again for an evicted `stub`, showing what it showed) as the page `stub` stands for.
	restoring(stub: PageDisplayList): PageDisplayList {
		return new PageDisplayList(
			this,
			{
				index: stub.index,
				number: this.number,
				numberText: this.numberText,
				section: this.section,
				width: this.width,
				height: this.height,
				bodyFirst: this.bodyFirst,
				bodyLast: this.bodyLast,
				footnotes: this.footnotes
			},
			true,
			true,
			stub.content
		)
	}

	// UTF-16 code units of the source texts (two bytes each when copied).
	get textLength(): number {
		let length = 0

		for (const text of this.sourceTexts) length += text.length

		return length
	}

	// The same page at another index or page number (a page kept from an earlier layout): the arrays are
	// shared, page number fields are not redone.
	moved(index: number, number: number, numberText: string): PageDisplayList {
		return new PageDisplayList(
			this,
			{
				index,
				number,
				numberText,
				section: this.section,
				width: this.width,
				height: this.height,
				bodyFirst: this.bodyFirst,
				bodyLast: this.bodyLast,
				footnotes: this.footnotes
			},
			true
		)
	}

	sourceRegion(source: number): Region {
		return (this.sourceInts[source * SOURCE_INTS] ?? 0) as Region
	}

	sourceItem(source: number): number {
		return this.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1
	}

	sourceStory(source: number): number {
		return this.sourceInts[source * SOURCE_INTS + SourceInt.STORY] ?? -1
	}

	sourcePart(source: number): number {
		return this.sourceParts[source] ?? -1
	}
}
