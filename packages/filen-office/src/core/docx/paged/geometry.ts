import { appendAll } from "../../arrays"
import type { Node } from "prosemirror-model"
import {
	BREAK_CHAR,
	BREAK_FLAGS,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_LEVEL_SHIFT,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt,
	lineEndX,
	nextCluster,
	type HitTester,
	type TextLayout
} from "../../text/index"
import {
	CLIP_FLOATS,
	CLIP_INTS,
	Region,
	SOURCE_INTS,
	SOURCE_MARK_FLOATS,
	SourceFlag,
	SourceInt,
	SourceMark,
	type PageDisplayList
} from "../layout/index"
import { ref, refItem, refPart } from "../layout/edits"
import {
	TURN_INTS,
	TurnInt,
	turnAngleOf,
	turnMatrixAt,
	turnRect,
	turnX,
	turnY,
	turnsOf,
	unturnX,
	type TurnAngle,
	type TurnMatrix,
	type TurnedRect
} from "../layout/turns"
import { docxSchema } from "../edit/index"
import { tableMap } from "../edit/tables/map"
import { Item, type StoryPart } from "../model/index"
import { NO_TEXT, PageCells, UNMERGED, cellBoxes } from "./cells"
import type { StoryEdits, TopEntry } from "./edits"
import { JoinedParagraphs, memberAt, memberOf, type Block, type Located } from "./joined"
import { offsetMap, type OffsetMap } from "./maps"
import type { PageIndex } from "./pages"

// Caret, selection and pointer geometry of one story's editing document over its laid-out pages, from the
// display lists alone (no DOM): where a position is drawn, which position is under a point, the boxes a
// selection covers, and caret motion by lines. Coordinates are px in page space.

// Which side of a line break a position belongs to: -1 the end of the line before it, 1 the start of the
// line after it (positions where a line wraps are both).
export type Affinity = -1 | 1

export interface CaretBox {
	readonly page: number
	readonly line: number
	readonly x: number
	readonly top: number
	readonly height: number
	// The line's base direction is right to left.
	readonly rtl: boolean
	// The line runs sideways (layout/turns.ts): the caret then lies across the page, from (x, top) `width` long
	// (height 0).
	readonly turn?: TurnAngle
	readonly width?: number
	// The line has a frame of its own (it runs sideways, or turns or a warp left it upright): the caret's x in it, what
	// moving between lines keeps.
	readonly along?: number
}

export interface HitResult {
	readonly pos: number
	readonly affinity: Affinity
	readonly page: number
	readonly line: number
	// The point is over a block the editor keeps as one atom (a locked block): `pos` is the atom's position.
	readonly atom: boolean
}

export interface PageRect {
	readonly page: number
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

// The pages as currently shown, by index (a relayout under way may still show earlier pages).
export interface PageSource {
	// With what it shows (laid out again when it was evicted).
	page(index: number): PageDisplayList | undefined
	// As shown, evicted or not (its sources are there either way); page() by default.
	info?(index: number): PageDisplayList | undefined
	// Pages [first, last] with what they show for a reader that keeps none of them: evicted ones laid out again for it
	// alone (they stay evicted), a run of them at once. Without it, read() reads each page with page().
	peek?(first: number, last: number): (PageDisplayList | undefined)[]
	// The cell (a ref) the pages' boxes with `key` are of (LaidTables.cellOf).
	cell?(key: number): number | undefined
}

// Evicted pages read() lays out again in one run from the one asked for (those right after it that are evicted too),
// and the most it keeps for the read at once.
const READ_RUN = 16
const READ_KEPT = 2 * READ_RUN

// The source lines of a paragraph are laid out under: its own, or that of the first of the paragraphs it is joined to.
interface Held {
	readonly part: number
	readonly item: number
	readonly entry: TopEntry
}

// Where the story's lines of a page stand among its table cells and text columns.
interface LinePlaces {
	readonly cells: PageCells
	// Per line: the innermost cell it is in, -1 for none (and for other stories' lines).
	readonly homes: Int32Array
	// Per line: the left and right edge of the column it is laid out in, of a table's line those of the outermost table.
	readonly spans: Float64Array
	// The text columns, and per line the one it (or its outermost table) stands in, -1 for none: a frame's lines, and
	// sideways ones.
	readonly columns: readonly TextColumn[]
	readonly inColumns: Int32Array
	// Per box: its cell (a ref) in the model, -1 for one not known.
	readonly refs: Float64Array
	// Per cell: whether lines are in it (or in one inside it).
	readonly filled: Uint8Array
	// Per line: the top and bottom of what the rows of exact height around it show, undefined when none cuts a line.
	readonly cuts: Float64Array | undefined
}

// A column text is laid out in, as far down the page as the story's lines and tables in it go.
interface TextColumn extends ColumnBox {
	top: number
	bottom: number
}

// The x extent of the column (or table cell column) a line stands in.
export interface ColumnBox {
	readonly left: number
	readonly right: number
}

const nodes = docxSchema.nodes

// Room drawn for a selected paragraph mark at a line's end.
const MARK_WIDTH = 5
// Lines whose mark boxes are remembered before starting over.
const LINE_BOXES_LIMIT = 8192

// Boxes of many ranges (marks), four numbers per box (top, height, left, width) line by line in the page's
// order, and the index of each box's range. Grown as needed and reused draw after draw: drawing a page's
// marks on each keystroke allocates nothing.
export class MarkBoxes {
	values = new Float64Array(256)
	owners = new Int32Array(64)
	count = 0

	clear(): void {
		this.count = 0
	}

	// Room for one more box, of range `owner`: its index (its numbers are values[4 * index...]).
	add(owner: number): number {
		const count = this.count

		if (count === this.owners.length) {
			const owners = new Int32Array(count * 2)
			const values = new Float64Array(count * 8)

			owners.set(this.owners)
			values.set(this.values)
			this.owners = owners
			this.values = values
		}

		this.owners[count] = owner
		this.count = count + 1

		return count
	}
}

// What one line's marks measured: the line's identity (see lineIdentity) and text, the boxes (left, width
// pairs) of each part of it measured, and the next remembered line with the same hash.
interface LineMemo {
	readonly identity: Float64Array
	readonly text: string
	readonly parts: {
		readonly from: number
		readonly to: number
		readonly past: boolean
		// Of the paragraph the line ends (it may show others joined to it).
		readonly last: boolean
		readonly boxes: Float64Array
	}[]
	next: LineMemo | undefined
}

const HASH_BITS = new Float64Array(1)
const HASH_WORDS = new Uint32Array(HASH_BITS.buffer)

export class PagedGeometry {
	readonly story: StoryEdits
	readonly index: PageIndex
	readonly pages: PageSource
	readonly tester: HitTester
	readonly region: Region
	private readonly maps = new WeakMap<
		Node,
		{ pool: Int32Array; start: number; end: number; text: string; shadow: Node; result: OffsetMap }
	>()
	private readonly columns = new WeakMap<PageDisplayList, { group: Int32Array; boxes: ColumnBox[] }>()
	private readonly places = new WeakMap<PageDisplayList, LinePlaces>()
	// Per page: the sources repeating a table's header rows (undefined: none).
	private readonly repeated = new WeakMap<PageDisplayList, { readonly sources: Uint8Array | undefined }>()
	private readonly joined: JoinedParagraphs
	private ranges = new WeakMap<PageDisplayList, { range: { from: number; to: number } | undefined }>()
	// Each page's sources located in the document as it is (null: none), filled as asked for.
	private locatedOn = new WeakMap<PageDisplayList, (Located | null)[]>()
	// The document both are of: an edit drops them all (a page's entries kept from an earlier document would keep
	// that document's nodes alive).
	private locatedIn: Node | undefined = undefined
	// Boxes rangesBoxes() measured, by what their line shows (lineIdentity and text, wherever it is and
	// whichever page holds it; keyed by their hash) and the marked part of it: a line laid out again as it was
	// (an edit in another line or on another page) is not measured again; measuring is most of the cost.
	private readonly lineBoxes = new Map<number, LineMemo>()
	private lineBoxesCount = 0
	// lineIdentity()'s scratch, and the part of the line's source text it covers.
	private identity = new Float64Array(64)
	private identityLow = 0
	private identityHigh = 0
	private readonly rectsScratch: PageRect[] = []
	// A story shown on many pages (a header) is located on this page first.
	private preferred = -1
	// Pages with sideways text: the turn of each line (-1 for none) and each turn's matrix.
	private readonly turned = new WeakMap<PageDisplayList, { readonly lines: Int32Array; readonly matrices: readonly TurnMatrix[] }>()
	private readonly turnedScratch: TurnedRect = { x: 0, y: 0, width: 0, height: 0 }

	// The pages read() laid out again for the read under way, by index (oldest first); undefined outside one.
	private reading: Map<number, PageDisplayList | undefined> | undefined = undefined

	constructor(story: StoryEdits, index: PageIndex, pages: PageSource, tester: HitTester, region: Region = Region.BODY) {
		this.story = story
		this.index = index
		this.pages = pages
		this.tester = tester
		this.region = region
		this.joined = new JoinedParagraphs(story, (block, part, item) => {
			const entry = story.entries[story.entryAt(block.pos)]

			return entry !== undefined && this.firstShowing({ part, item, entry }) !== undefined
		})
	}

	// Whether the story is drawn whole on each page that shows it: a header, a footer or a text box in one.
	private get repeats(): boolean {
		const stories = this.story.edits.model.stories
		let story = stories[this.story.story.story.index] ?? this.story.story.story

		while (story.kind === "textbox") {
			const parent = stories[story.parent]

			if (parent === undefined) return false

			story = parent
		}

		return story.kind === "header" || story.kind === "footer"
	}

	// Runs `fn`, whose lookups by position (locate, markerText, atomText, pageOf...) may read many pages, keeping none of
	// them: an evicted page it reads is laid out again for it alone, with the evicted pages right after it in one run
	// (READ_RUN), instead of each page restored (laid out and kept) one at a time. Nothing may change the document or
	// the layout while it runs.
	read<T>(fn: () => T): T {
		if (this.reading !== undefined || this.pages.peek === undefined) return fn()

		this.reading = new Map()

		try {
			return fn()
		} finally {
			this.reading = undefined
		}
	}

	// Page `index` with what it shows (see read()).
	private pageAt(index: number): PageDisplayList | undefined {
		const reading = this.reading
		const pages = this.pages

		if (reading === undefined || pages.peek === undefined) return pages.page(index)
		if (reading.has(index)) return reading.get(index)

		const info = pages.info?.(index)

		if (info === undefined || info.resident) return pages.page(index)

		let last = index

		while (last - index < READ_RUN - 1 && pages.info?.(last + 1)?.resident === false) last++

		const laid = pages.peek(index, last)

		for (let k = 0; k < laid.length; k++) {
			if (reading.size >= READ_KEPT) {
				const oldest = reading.keys().next().value

				if (oldest !== undefined) reading.delete(oldest)
			}

			reading.set(index + k, laid[k])
		}

		return reading.get(index)
	}

	// The page showing position `pos` (locate(pos, 1)'s), told from the pages' sources when the paragraph holding it is
	// on one page alone (no page is laid out again for it); else located.
	pageOf(pos: number): number | undefined {
		const block = this.textblock(pos)
		const held = block === undefined ? undefined : this.heldBy(block)

		if (held === undefined) return undefined

		let found: number | undefined

		for (const index of this.index.pagesOf(held.entry)) {
			if (!this.shows(index, held)) continue
			if (found !== undefined) return this.locate(pos, 1)?.page

			found = index
		}

		return found
	}

	// Positions of a story drawn on several pages (a header, a footer) are located on `page` (-1: the first).
	preferPage(page: number): void {
		this.preferred = page
	}

	// ---- sideways text ------------------------------------------------------------------------------------

	// The turn `line` is drawn through, -1 for none (a page without turns answers at once).
	private turnOf(page: PageDisplayList, line: number): number {
		if (page.turnCount === 0) return -1

		let turned = this.turned.get(page)

		if (turned === undefined) {
			const matrices: TurnMatrix[] = []

			for (let t = 0; t < page.turnCount; t++) matrices.push(turnMatrixAt(page.turnFloats, page.turnInts, t))

			turned = {
				lines: turnsOf(page.turnCount, page.turnInts, page.text.lineCount, TurnInt.LINE_FROM) ?? new Int32Array(0),
				matrices
			}
			this.turned.set(page, turned)
		}

		return turned.lines[line] ?? -1
	}

	private matrixOf(page: PageDisplayList, turn: number): TurnMatrix | undefined {
		return turn < 0 ? undefined : this.turned.get(page)?.matrices[turn]
	}

	// The box `line` covers on the page (written into the scratch rect, read before the next call).
	pageBox(page: PageDisplayList, line: number): TurnedRect {
		const floats = page.text.lineFloats
		const x = floats[line * LINE_FLOATS + LineFloat.X] ?? 0
		const y = floats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
		const width = floats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0
		const height = floats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
		const out = this.turnedScratch
		const matrix = this.matrixOf(page, this.turnOf(page, line))

		if (matrix !== undefined) return turnRect(matrix, x, y, width, height, out)

		out.x = x
		out.y = y
		out.width = width
		out.height = height

		return out
	}

	// A caret box of `line`'s own frame as drawn on the page.
	private onPage(page: PageDisplayList, box: CaretBox): CaretBox {
		const turn = this.turnOf(page, box.line)
		const matrix = this.matrixOf(page, turn)

		if (matrix === undefined) return box

		const angle = turnAngleOf(matrix)

		const x0 = turnX(matrix, box.x, box.top)
		const x1 = turnX(matrix, box.x, box.top + box.height)
		const y0 = turnY(matrix, box.x, box.top)
		const y1 = turnY(matrix, box.x, box.top + box.height)

		// Turns nested in a sideways page can add up to upright (or upside down) text, and a warped box's fit shears or
		// scales it: a caret standing up, through the middle of its mapped segment (a sheared one leans).
		if (angle === 0 || angle === 180)
			return { ...box, x: (x0 + x1) / 2, top: Math.min(y0, y1), height: Math.abs(y1 - y0), along: box.x }

		return {
			...box,
			x: Math.min(x0, x1),
			top: (y0 + y1) / 2,
			height: 0,
			width: Math.abs(x1 - x0),
			along: box.x,
			turn: angle
		}
	}

	// The boxes of `line` pushed to `out` from `from` on, in the line's frame, as they cover the page.
	private rectsOnPage(page: PageDisplayList, line: number, out: PageRect[], from: number): void {
		const matrix = this.matrixOf(page, this.turnOf(page, line))

		if (matrix === undefined) return

		for (let k = from; k < out.length; k++) {
			const rect = out[k]

			if (rect === undefined) continue

			const box = turnRect(matrix, rect.x, rect.y, rect.width, rect.height, this.turnedScratch)

			out[k] = { page: rect.page, x: box.x, y: box.y, width: box.width, height: box.height }
		}
	}

	// ---- sources -----------------------------------------------------------------------------------------

	private storyLine(page: PageDisplayList, line: number): number {
		const source = page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
		const at = source * SOURCE_INTS

		if (
			source < 0 ||
			page.sourceInts[at + SourceInt.REGION] !== this.region ||
			page.sourceInts[at + SourceInt.STORY] !== this.story.story.story.index
		)
			return -1

		return source
	}

	// Drops what was found in an earlier document.
	private current(): void {
		const doc = this.story.document

		if (doc === this.locatedIn) return

		this.locatedIn = doc
		this.ranges = new WeakMap()
		this.locatedOn = new WeakMap()
	}

	// The paragraph `source` shows, the first of them when they are joined (its `group`).
	private located(page: PageDisplayList, source: number): Located | undefined {
		this.current()

		let values = this.locatedOn.get(page)

		if (values === undefined) {
			values = []
			this.locatedOn.set(page, values)
		}

		const cached = values[source]

		if (cached !== undefined) return cached ?? undefined

		const found = this.joined.paragraph(page.sourceParts[source] ?? -1, page.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1)
		const located = found === undefined ? undefined : this.joined.with(found, page, source)

		values[source] = located ?? null

		return located
	}

	private mapOf(page: PageDisplayList, source: number, located: Located): OffsetMap {
		const pool = page.sourceMapPool
		const start = page.sourceMapRanges[source * 2] ?? 0
		const end = page.sourceMapRanges[source * 2 + 1] ?? 0
		const text = page.sourceTexts[source] ?? ""
		const cached = this.maps.get(located.node)

		if (cached !== undefined && cached.text === text && cached.shadow === located.shadow) {
			if (cached.pool === pool && cached.start === start) return cached.result

			// A page laid out again holds its paragraphs' maps in a new pool: one equal to the old is the same map.
			if (sameRange(cached.pool, cached.start, cached.end, pool, start, end)) {
				cached.pool = pool
				cached.start = start
				cached.end = end

				return cached.result
			}
		}

		const result = offsetMap(
			located.node,
			located.shadow,
			located.part,
			located.item,
			text,
			{ pool: end > start ? pool : undefined, start, end },
			located.group === undefined ? undefined : located.from
		)

		this.maps.set(located.node, { pool, start, end, text, shadow: located.shadow, result })

		return result
	}

	// The position text offset `at` of `source` stands for (`located`: what the source shows); where joined paragraphs
	// meet, the end of the one before it when `before`, else the start of the one after it.
	private positionAt(page: PageDisplayList, source: number, located: Located, at: number, before: boolean): number {
		const member = memberAt(located, at, before)

		return member.pos + 1 + (this.mapOf(page, source, member).toPm[at] ?? 0)
	}

	// The textblock holding `pos` (its position) in the story's document, or the nearest one after it.
	private textblock(pos: number): Block | undefined {
		const doc = this.story.document
		const clamped = Math.max(0, Math.min(pos, doc.content.size))
		const $pos = doc.resolve(clamped)

		if ($pos.parent.isTextblock) return { node: $pos.parent, pos: $pos.before() }

		let found: { node: Node; pos: number } | undefined

		doc.nodesBetween(clamped, doc.content.size, (node, at) => {
			if (found !== undefined) return false

			if (node.isTextblock) {
				found = { node, pos: at }

				return false
			}

			return true
		})

		return found
	}

	// Whether page `index` shows `held`, read from its sources.
	private shows(index: number, held: Held): boolean {
		const page = this.pages.info?.(index) ?? this.pageAt(index)

		if (page === undefined) return false

		for (let source = 0; source < page.sourceCount; source++) if (this.isSource(page, source, held)) return true

		return false
	}

	// The paragraphs (refs) of this story in the region page `index` has sources of.
	private sourceKeys(index: number): Set<number> {
		const page = this.pages.info?.(index) ?? this.pageAt(index)
		const keys = new Set<number>()

		for (let source = 0; source < (page?.sourceCount ?? 0); source++) {
			const at = source * SOURCE_INTS

			if (
				page?.sourceInts[at + SourceInt.REGION] === this.region &&
				page.sourceInts[at + SourceInt.STORY] === this.story.story.story.index
			)
				keys.add(ref(page.sourceParts[source] ?? -1, page.sourceInts[at + SourceInt.ITEM] ?? -1))
		}

		return keys
	}

	// The first page showing `held`, undefined for none.
	private firstShowing(held: Held): number | undefined {
		return this.index.pagesOf(held.entry).find(index => this.shows(index, held))
	}

	// The source `block` is laid out under when it is its own (pages may show none of it).
	private ownSource(block: Block): Held | undefined {
		const key = this.story.keyOf(block.pos, block.node)
		const entry = this.story.entries[this.story.entryAt(block.pos)]

		return key === undefined || entry === undefined ? undefined : { part: key.part, item: key.item, entry }
	}

	// The source of the paragraphs `block` is joined to (their marks hidden), when no page shows one of its own.
	private joinedSource(block: Block): Held | undefined {
		for (let before = this.joined.before(block); before !== undefined; before = this.joined.before(before)) {
			const held = this.ownSource(before)
			const pages = held === undefined ? [] : this.index.pagesOf(held.entry).filter(index => this.shows(index, held))
			const page =
				pages.length === 0
					? undefined
					: this.pageAt(pages.find(index => this.pages.info?.(index)?.resident !== false) ?? pages[0] ?? -1)

			if (held === undefined || page === undefined) continue

			for (let source = 0; source < page.sourceCount; source++) {
				const found = this.isSource(page, source, held) ? this.located(page, source) : undefined

				if (found !== undefined && memberOf(found, block.pos) !== undefined) return held
			}

			return undefined
		}

		return undefined
	}

	// The source the pages show `block` under, undefined for none.
	private heldBy(block: Block): Held | undefined {
		const own = this.ownSource(block)

		return own !== undefined && this.firstShowing(own) !== undefined ? own : this.joinedSource(block)
	}

	// What `source` of `page` shows of `block`, laid out under it.
	private member(page: PageDisplayList, source: number, block: Block): Located | undefined {
		const found = this.located(page, source)

		return found?.group === undefined ? found : memberOf(found, block.pos)
	}

	// Whether `page` has a source of this story in the region, read from its sources.
	private showsStory(page: PageDisplayList): boolean {
		const story = this.story.story.story.index

		for (let source = 0; source < page.sourceCount; source++) {
			const at = source * SOURCE_INTS

			if (page.sourceInts[at + SourceInt.REGION] === this.region && page.sourceInts[at + SourceInt.STORY] === story) return true
		}

		return false
	}

	// A line of the paragraph at `block` on the pages shown: its page, source and located paragraph.
	private sourceOf(block: Block): { page: PageDisplayList; source: number; located: Located } | undefined {
		const held = this.heldBy(block)

		if (held === undefined) return undefined

		for (const index of this.index.pagesOf(held.entry)) {
			// A long block's pages without the paragraph are passed over unread (an evicted one is not laid out again).
			if (!this.shows(index, held)) continue

			const page = this.pageAt(index)

			if (page === undefined) continue

			for (let source = 0; source < page.sourceCount; source++) {
				const located = this.isSource(page, source, held) ? this.member(page, source, block) : undefined

				if (located !== undefined) return { page, source, located }
			}
		}

		return undefined
	}

	// Whether `source` of `page` is `held` (of this story in the region).
	private isSource(page: PageDisplayList, source: number, held: Held): boolean {
		const at = source * SOURCE_INTS

		return (
			page.sourceParts[source] === held.part &&
			page.sourceInts[at + SourceInt.ITEM] === held.item &&
			page.sourceInts[at + SourceInt.REGION] === this.region &&
			page.sourceInts[at + SourceInt.STORY] === this.story.story.story.index
		)
	}

	// The story positions page `pageIndex` shows: from its first paragraph's start to its last's end, or
	// undefined when it shows none of the story.
	pageRange(pageIndex: number): { readonly from: number; readonly to: number } | undefined {
		const page = this.pageAt(pageIndex)

		if (page === undefined) return undefined

		this.current()

		const cached = this.ranges.get(page)

		if (cached !== undefined) return cached.range

		const text = page.text
		let from = Infinity
		let to = -Infinity
		let previous = -1

		for (let line = 0; line < text.lineCount; line++) {
			const source = this.storyLine(page, line)

			if (source < 0 || source === previous) continue

			previous = source

			const located = this.located(page, source)

			if (located === undefined) continue

			const last = located.group?.at(-1) ?? located

			from = Math.min(from, located.pos)
			to = Math.max(to, last.pos + last.node.nodeSize)
		}

		const range = from === Infinity ? undefined : { from, to }

		this.ranges.set(page, { range })

		return range
	}

	// The text a list marker draws before the paragraph holding `pos` ("1.\t"), or "" (none, or not laid out). A
	// picture bullet (the marker's one object) reads as a bullet character.
	markerText(pos: number): string {
		const block = this.textblock(pos)
		const found = block === undefined ? undefined : this.sourceOf(block)

		// Joined paragraphs share the first one's marker.
		if (found === undefined || (found.located.group !== undefined && found.located.group[0] !== found.located)) return ""

		const start = this.mapOf(found.page, found.source, found.located).toLayout[0] ?? 0

		return start > 0 ? (found.page.sourceTexts[found.source] ?? "").slice(0, start).replaceAll("\ufffc", "\u2022") : ""
	}

	// The text drawn for the inline atom at `pos` (a note reference's number or mark), or "" (none, or not laid out).
	atomText(pos: number): string {
		const block = this.textblock(pos)
		const found = block === undefined ? undefined : this.sourceOf(block)

		if (block === undefined || found === undefined) return ""

		const offset = pos - block.pos - 1

		if (offset < 0 || offset >= block.node.content.size) return ""

		const map = this.mapOf(found.page, found.source, found.located).toLayout
		const from = map[offset] ?? 0
		const to = map[offset + 1] ?? from

		return to > from ? (found.page.sourceTexts[found.source] ?? "").slice(from, to).replaceAll("\ufffc", "") : ""
	}

	// ---- positions -> boxes -------------------------------------------------------------------------------

	// Where position `pos` is drawn (with `affinity` choosing between a line's end and the next line's start).
	locate(pos: number, affinity: Affinity = 1): CaretBox | undefined {
		const box = this.locateIn(pos, affinity)
		const page = box === undefined ? undefined : this.pageAt(box.page)

		return box === undefined || page === undefined ? box : this.onPage(page, box)
	}

	// locate() in the frame of the line found (the page's, unless the line runs sideways).
	private locateIn(pos: number, affinity: Affinity): CaretBox | undefined {
		const block = this.textblock(pos)

		if (block === undefined) return undefined

		const own = this.ownSource(block)

		const found = own === undefined ? undefined : this.locateUnder(own, block, pos, affinity)

		if (found !== undefined || (own !== undefined && this.firstShowing(own) !== undefined)) return found

		const held = this.joinedSource(block)

		return held === undefined ? undefined : this.locateUnder(held, block, pos, affinity)
	}

	// locateIn() of `pos`, in `block`, among the lines of source `held`.
	private locateUnder(held: Held, block: Block, pos: number, affinity: Affinity): CaretBox | undefined {
		const offset = Math.max(0, Math.min(pos - block.pos - 1, block.node.content.size))
		const pages = this.index.pagesOf(held.entry)
		const order = this.preferred >= 0 && pages.includes(this.preferred) ? [this.preferred, ...pages] : pages
		// Its offset in the source's text, once a page laid out tells it (-1).
		let known = this.repeats ? -1 : this.residentOffset(order, held, block, offset)
		let fallback: CaretBox | undefined

		for (const index of order) {
			if (!this.shows(index, held) || (known >= 0 && this.passes(index, held, known))) continue

			const page = this.pageAt(index)

			if (page === undefined) continue

			const text = page.text

			for (let line = 0; line < text.lineCount; line++) {
				const source = this.storyLine(page, line)

				if (source < 0 || !this.isSource(page, source, held)) continue

				const at = this.offsetOn(page, source, block, offset)

				if (at < 0) continue
				if (!this.repeats) known = at

				const start = text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0
				const end = text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0
				const flags = text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0

				if (at < start || at > end) continue

				const box = this.box(page, line, at)

				if (at < end || (flags & LineFlag.LAST) !== 0 || affinity < 0) return box

				fallback ??= box
			}
		}

		return fallback
	}

	// Offset `offset` of `block` in the text of `source`, -1 when the source does not show the block.
	private offsetOn(page: PageDisplayList, source: number, block: Block, offset: number): number {
		const located = this.member(page, source, block)

		return located === undefined ? -1 : (this.mapOf(page, source, located).toLayout[offset] ?? 0)
	}

	// offsetOn() a page of `order` that needs no laying out, when one is evicted (-1: none is, or all are).
	private residentOffset(order: readonly number[], held: Held, block: Block, offset: number): number {
		const evicted = (index: number): boolean => this.pages.info?.(index)?.resident === false

		if (!order.some(evicted)) return -1

		for (const index of order) {
			const page = evicted(index) || !this.shows(index, held) ? undefined : this.pageAt(index)

			if (page === undefined) continue

			for (let source = 0; source < page.sourceCount; source++) {
				const at = this.isSource(page, source, held) ? this.offsetOn(page, source, block, offset) : -1

				if (at >= 0) return at
			}
		}

		return -1
	}

	// Whether evicted page `index` shows other parts of `held`'s text than the one offset `at` is in (told from
	// PageDisplayList.sourceSpans; a text with page numbers may differ from page to page).
	private passes(index: number, held: Held, at: number): boolean {
		const page = this.pages.info?.(index)
		const spans = page?.sourceSpans

		if (page === undefined || spans === undefined) return false

		for (let source = 0; source < page.sourceCount; source++) {
			if (!this.isSource(page, source, held)) continue

			const flags = page.sourceInts[source * SOURCE_INTS + SourceInt.FLAGS] ?? 0

			if ((flags & (SourceFlag.PAGE_FIELDS | SourceFlag.TOTAL_FIELDS)) !== 0) return false
			if (at >= (spans[source * 2] ?? 0) && at <= (spans[source * 2 + 1] ?? 0)) return false
		}

		return true
	}

	private box(page: PageDisplayList, line: number, at: number): CaretBox {
		const text = page.text
		const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

		return {
			page: page.index,
			line,
			x: this.tester.xAtOffset(text, line, page.sourceTexts[source] ?? "", at),
			top: text.lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0,
			height: text.lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0,
			rtl: ((text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.RTL) !== 0
		}
	}

	// ---- points -> positions ------------------------------------------------------------------------------

	// The position under page point (x, y): on the story's line nearest to it in the table cell the point is in, or in
	// the text column it is nearest to where columns stand side by side; on another page for a cell whose text ends or
	// begins there. `fresh`: on this page, passing over the header rows a table repeats unless it shows nothing else.
	hitTest(pageIndex: number, x: number, y: number, fresh = false): HitResult | undefined {
		const page = this.pageAt(pageIndex)

		if (page === undefined) return undefined

		const elsewhere = fresh ? undefined : this.textElsewhere(page, x, y)

		if (elsewhere !== undefined) return elsewhere

		const line = this.lineAt(page, x, y, fresh)

		if (line < 0) return fresh ? this.hitTest(pageIndex, x, y) : undefined

		// A sideways line places the point along it in its frame.
		const matrix = this.matrixOf(page, this.turnOf(page, line))

		return this.atLine(page, line, matrix === undefined ? x : unturnX(matrix, x, y))
	}

	private lineAt(page: PageDisplayList, x: number, y: number, fresh: boolean): number {
		const { cells, homes, spans, columns, inColumns, filled, cuts } = this.placesOf(page)
		const inner = cells.at(x, y)
		let own = -1

		for (let cell = inner; cell >= 0 && own < 0; cell = cells.parents[cell] ?? -1) {
			if (filled[cell] === 1) own = this.nearestLine(page, x, y, fresh, other => cells.within(homes[other] ?? -1, cell))

			// A cell without text here: the lines of its table in the same columns, not of the header rows over them.
			if (own < 0) own = this.nearestLine(page, x, y, true, other => over(cells, homes[other] ?? -1, cell))
		}

		if (own >= 0 && this.covers(page, own, x, y, cuts)) return own

		let on = this.nearestLine(page, x, y, fresh || inner >= 0)

		if (on < 0) on = this.nearestLine(page, x, y, fresh)

		// On another cell's text running out of it.
		if (own >= 0) return this.covers(page, on, x, y, cuts) ? on : own
		if (on < 0) return on

		const box = this.shownBox(page, on, cuts)
		const { left, right, top, bottom } = columns[inColumns[on] ?? -1] ?? {
			left: spans[on * 2] ?? 0,
			right: spans[on * 2 + 1] ?? 0,
			top: box.y,
			bottom: box.y + box.height
		}
		// Another column standing beside that line's may be nearer.
		let distance = Math.max(left - x, x - right, 0)
		let nearest = -1

		columns.forEach((column, index) => {
			const beside = (column.left >= right || column.right <= left) && column.top < bottom && column.bottom > top
			const away = Math.max(column.left - x, x - column.right, 0)

			if (!beside || away >= distance) return

			distance = away
			nearest = index
		})

		const line = nearest < 0 ? -1 : this.nearestLine(page, x, y, fresh, other => inColumns[other] === nearest)

		return line < 0 ? on : line
	}

	// Whether point (x, y) is on what the page shows of `line`.
	private covers(page: PageDisplayList, line: number, x: number, y: number, cuts: Float64Array | undefined): boolean {
		const { x: left, y: top, width, height } = this.shownBox(page, line, cuts)

		return this.visible(page, line, cuts) && x >= left && x <= left + width && y >= top && y <= top + height
	}

	// Of the cell at point (x, y) with no text on the page: the end of its text when its row goes on here from the page
	// before, or its start when that did not fit the page and begins on a later one.
	private textElsewhere(page: PageDisplayList, x: number, y: number): HitResult | undefined {
		const { cells, refs, filled, cuts } = this.placesOf(page)
		const box = cells.boxAt(x, y)

		if (box < 0 || filled[cells.cells[box] ?? box] === 1) return undefined
		// On another cell's text running into it.
		if (this.covers(page, this.nearestLine(page, x, y, false), x, y, cuts)) return undefined

		const text = this.cellText(refs[box] ?? -1)

		if (text === undefined) return undefined

		const last = this.locateIn(text.to, 1)

		if (last === undefined || last.page === page.index) return undefined
		if (last.page < page.index) return { pos: text.to, affinity: 1, page: last.page, line: last.line, atom: false }

		const first = this.locateIn(text.from, 1)

		return first === undefined || first.page <= page.index
			? undefined
			: { pos: text.from, affinity: 1, page: first.page, line: first.line, atom: false }
	}

	// The start and end of the text of cell `cell` (a ref), of a vertical merge's those of the cell starting it.
	private cellText(cell: number): { readonly from: number; readonly to: number } | undefined {
		const part = cell < 0 ? undefined : this.story.edits.model.parts[refPart(cell)]

		if (part === undefined) return undefined

		const end = part.end(refItem(cell))
		let item = refItem(cell) + 1

		while (item < end && part.kind(item) !== Item.Paragraph) item = part.kind(item) === Item.Table ? part.end(item) : item + 1

		const found = item < end ? this.story.paragraphOf(part.index, item) : undefined

		if (found === undefined) return undefined

		const $pos = this.story.document.resolve(found.pos)
		let depth = $pos.depth

		while (depth > 0 && $pos.node(depth).type !== nodes.table_cell) depth--

		if (depth === 0) return undefined

		const map = tableMap($pos.node(depth - 2), this.story.part, this.story.context.store)
		const row = $pos.index(depth - 2)
		const index = $pos.index(depth - 1)
		const { top } = map.chain(row, index)
		const first = top === row ? index : map.cellAt(top, map.row(row).starts[index] ?? -1)
		const node = map.cell(top, first)
		let from = map.cellPos($pos.before(depth - 2), top, first) + 1
		let to = from + node.content.size

		// Into its first and last paragraph.
		for (let child = node.firstChild; child !== null; child = child.isTextblock ? null : child.firstChild) from++
		for (let child = node.lastChild; child !== null; child = child.isTextblock ? null : child.lastChild) to--

		return { from, to }
	}

	// The story's line nearest point (x, y) by what lines show on the page, of those `accept` takes, or -1.
	private nearestLine(page: PageDisplayList, x: number, y: number, fresh: boolean, accept?: (line: number) => boolean): number {
		const { cuts } = this.placesOf(page)
		let best = -1
		let distance = Infinity

		for (let line = 0; line < page.text.lineCount; line++) {
			if (this.storyLine(page, line) < 0 || (accept !== undefined && !accept(line)) || (fresh && this.repeatsHeader(page, line)))
				continue

			const { x: left, y: top, width, height } = this.shownBox(page, line, cuts)
			const dy = y < top ? top - y : y > top + height ? y - top - height : 0
			const dx = x < left ? left - x : x > left + width ? x - left - width : 0
			const d = dy * 1000 + dx

			if (d < distance) {
				distance = d
				best = line
			}
		}

		return best
	}

	// ---- cells and columns --------------------------------------------------------------------------------

	private placesOf(page: PageDisplayList): LinePlaces {
		const cached = this.places.get(page)

		if (cached !== undefined) return cached

		const { lineCount, lineFloats, lineInts } = page.text
		const boxes = cellBoxes(page)
		const homes = new Int32Array(lineCount).fill(-1)
		const spans = new Float64Array(lineCount * 2)
		const foreign = new Uint8Array(boxes.count)
		const texts = new Float64Array(boxes.count).fill(NO_TEXT)
		const levels = new Uint8Array(boxes.count)
		const refs = new Float64Array(boxes.count).fill(-1)
		const columns: TextColumn[] = []
		const inColumns = new Int32Array(lineCount).fill(-1)
		const cuts = lineCuts(page)
		let framed = -1

		for (let box = 0; box < boxes.count; box++) {
			const cell = this.pages.cell?.(boxes.keys[box] ?? 0) ?? -1

			refs[box] = cell
			levels[box] = this.levelOf(cell)
		}

		for (let line = 0; line < lineCount; line++) {
			const own = this.storyLine(page, line) >= 0

			if (!own && (boxes.count === 0 || !this.inTable(page, line))) continue

			const box = this.shownBox(page, line, cuts)
			const source = lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
			const start = page.sourceMarks[source * SOURCE_MARK_FLOATS + SourceMark.START] ?? Number.NaN
			const end = page.sourceMarks[source * SOURCE_MARK_FLOATS + SourceMark.END] ?? Number.NaN
			const known = page.marked && end > start
			const matrix = this.matrixOf(page, this.turnOf(page, line))
			const y = box.y + box.height / 2

			spans[line * 2] = matrix === undefined && known ? start : box.x
			spans[line * 2 + 1] = matrix === undefined && known ? end : box.x + box.width

			if (!this.inTable(page, line)) {
				if (matrix !== undefined || !known || source === framed) continue

				let column = columns.findIndex(({ left, right }) => Math.abs(left - start) <= 0.5 && Math.abs(right - end) <= 0.5)

				if (
					column < 0 &&
					this.joined.framed(page.sourceParts[source] ?? -1, page.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1)
				) {
					framed = source

					continue
				}

				if (column < 0) column = columns.push({ left: start, right: end, top: box.y, bottom: box.y + box.height }) - 1

				inColumns[line] = column
				extend(columns[column], box.y, box.y + box.height)

				continue
			}

			if (boxes.count === 0) continue

			let home: number

			if (matrix === undefined) {
				// The room it is laid out in: its text may be at an edge two cells share.
				home = known ? boxes.holding(start, end, y) : -1

				if (home < 0) home = boxes.holding(box.x + box.width / 2, box.x + box.width / 2, y)
			} else {
				const top = lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
				const left = lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0
				const along = known ? (start + end) / 2 : left + (lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0) / 2
				const across = top + (lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0) / 2
				const x = turnX(matrix, along, across)

				home = boxes.holding(x, x, turnY(matrix, along, across))
			}

			if (home < 0) continue

			if (own) {
				homes[line] = home
				foreign[home] = 0

				if (texts[home] === NO_TEXT) this.tellCell(page, source, home, texts, levels)
			} else if (texts[home] === NO_TEXT) {
				foreign[home] = 1
			}
		}

		const cells = new PageCells(boxes, foreign, texts, levels, (above, box) => this.continues(refs[above] ?? -1, refs[box] ?? -1))
		const { extents } = cells
		// The text column each table on the page stands in.
		const around = Int32Array.from({ length: extents.length / 4 }, (_, table) => {
			const column = columnAround(columns, extents[table * 4] ?? 0, extents[table * 4 + 2] ?? 0)

			extend(columns[column], extents[table * 4 + 1] ?? 0, extents[table * 4 + 3] ?? 0)

			return column
		})
		const filled = new Uint8Array(boxes.count)

		for (let line = 0; line < lineCount; line++) {
			const box = homes[line] ?? -1

			if (box < 0) continue

			const home = cells.cells[box] ?? box
			const table = cells.tables[cells.level(home, -1)] ?? -1

			homes[line] = home

			for (let at = home; at >= 0 && filled[at] === 0; at = cells.parents[at] ?? -1) filled[at] = 1

			if (table < 0) continue

			spans[line * 2] = extents[table * 4] ?? 0
			spans[line * 2 + 1] = extents[table * 4 + 2] ?? 0
			inColumns[line] = around[table] ?? -1
		}

		const places = { cells, homes, spans, columns, inColumns, refs, filled, cuts }

		this.places.set(page, places)

		return places
	}

	// Writes what PageCells is told of box `box`, which source `source` has text in.
	private tellCell(page: PageDisplayList, source: number, box: number, texts: Float64Array, levels: Uint8Array): void {
		const cell = this.cellAround(page.sourceParts[source] ?? -1, page.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1)

		texts[box] = this.mergeOf(cell) === undefined ? UNMERGED : cell + 1
		levels[box] = this.levelOf(cell)
	}

	// How many of the document's cells cell `cell` (a ref) is in, itself included.
	private levelOf(cell: number): number {
		let level = 0

		for (let at = cell; at >= 0; at = this.cellAround(refPart(at), refItem(at))) level++

		return level
	}

	private mergeOf(cell: number): "restart" | "continue" | undefined {
		const part = cell < 0 ? undefined : this.story.edits.model.parts[refPart(cell)]

		return part === undefined
			? undefined
			: this.story.context.store.cellLook(part.document, part.cells.tcPr[part.aux[refItem(cell)] ?? -1] ?? -1).vMerge
	}

	// Whether cell `cell` (a ref) goes on with the vertical merge of cell `above`, drawn right over it in the same columns;
	// undefined when the cell is not known.
	private continues(above: number, cell: number): boolean | undefined {
		const part = cell < 0 ? undefined : this.story.edits.model.parts[refPart(cell)]

		if (part === undefined) return undefined
		if (this.mergeOf(cell) !== "continue") return false

		const over = above < 0 ? undefined : this.story.edits.model.parts[refPart(above)]

		if (over === undefined) return true
		if (this.mergeOf(above) === undefined) return false

		// Under a copy of the table's header rows it goes on from the page before.
		const row = rowOf(over, refItem(above))
		const own = rowOf(part, refItem(cell))

		return !this.isHeader(over, row) || this.isHeader(part, own) || (over === part && over.end(row) === own)
	}

	private isHeader(part: StoryPart, row: number): boolean {
		return this.story.context.store.rowLook(part.document, part.rows.trPr[part.aux[row] ?? -1] ?? -1).header === true
	}

	// The cell (a ref) of the story around block or cell `item` of part `index`, -1 for none.
	private cellAround(index: number, item: number): number {
		const { model } = this.story.edits

		for (;;) {
			const part = model.parts[index]
			// An edited block is laid out from a part of its own (a row standing for its table).
			const record = this.story.edits.recordAt(index, item)
			let at = item

			while (part !== undefined && at !== record?.item) {
				at = part.parent(at)

				if (at < 0 || part.kind(at) < Item.Paragraph) return -1
				if (part.kind(at) === Item.Cell) return ref(index, at)
			}

			if (record === undefined || record.base < 0) return -1

			index = refPart(record.base)
			item = refItem(record.base)
		}
	}

	// Whether the rows of exact height around `line` show any of it.
	private visible(page: PageDisplayList, line: number, cuts: Float64Array | undefined): boolean {
		if (cuts === undefined) return true

		const { y, height } = this.pageBox(page, line)

		return y < (cuts[line * 2 + 1] ?? Infinity) - 1 && y + height > (cuts[line * 2] ?? -Infinity) + 1
	}

	// The box `line` covers on the page, as far as the rows of exact height around it show it: a line cut off whole is
	// 1 px high at the edge (written into the scratch rect, read before the next call).
	private shownBox(page: PageDisplayList, line: number, cuts: Float64Array | undefined): TurnedRect {
		const box = this.pageBox(page, line)

		if (cuts === undefined) return box

		const from = cuts[line * 2] ?? -Infinity
		const to = cuts[line * 2 + 1] ?? Infinity
		const top = Math.max(from, Math.min(box.y, to - 1))

		box.height = Math.max(top, Math.min(box.y + box.height, to)) - top
		box.y = top

		return box
	}

	// Whether `line` is of a header row its table repeats after the first time: its paragraph starts here though an
	// earlier page or line shows it (one split over pages goes on instead).
	private repeatsHeader(page: PageDisplayList, line: number): boolean {
		let repeated = this.repeated.get(page)

		if (repeated === undefined) {
			repeated = { sources: this.repeatedSources(page) }
			this.repeated.set(page, repeated)
		}

		return repeated.sources?.[page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1] === 1
	}

	private repeatedSources(page: PageDisplayList): Uint8Array | undefined {
		if (this.repeats) return undefined

		const seen = new Set<number>()
		// What other pages show, by page.
		const shown = new Map<number, ReadonlySet<number>>()
		const shows = (index: number, key: number): boolean => {
			let keys = shown.get(index)

			if (keys === undefined) {
				keys = this.sourceKeys(index)
				shown.set(index, keys)
			}

			return keys.has(key)
		}
		let sources: Uint8Array | undefined
		let previous = -1

		for (let line = 0; line < page.text.lineCount; line++) {
			const source = this.storyLine(page, line)

			if (source < 0 || source === previous || !this.inTable(page, line)) continue

			previous = source

			if ((page.text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0) !== 0) continue

			const part = page.sourceParts[source] ?? -1
			const item = page.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1
			const entry = this.story.entryOf(part, item)

			if (entry === undefined) continue

			const pages = this.index.pagesOf(entry)
			const first = pages[0] ?? page.index
			const before = pages[pages.indexOf(page.index) - 1] ?? first
			const key = ref(part, item)

			// Repeated on every page of the table: the page before shows it, but for one it had no room on.
			if (seen.has(key) || (first < page.index && (shows(before, key) || shows(first, key)))) {
				sources ??= new Uint8Array(page.sourceCount)
				sources[source] = 1
			}

			seen.add(key)
		}

		return sources
	}

	// The position at x on `line` of `page`.
	atLine(page: PageDisplayList, line: number, x: number): HitResult | undefined {
		const source = this.storyLine(page, line)

		if (source < 0) return undefined

		const text = page.text
		const content = page.sourceTexts[source] ?? ""
		const located = this.located(page, source)

		if (located === undefined) {
			// A paragraph the editor has no node for (inside a locked block): the block itself.
			const entry = this.story.entryOf(page.sourceParts[source] ?? -1, page.sourceInts[source * SOURCE_INTS + SourceInt.ITEM] ?? -1)

			return entry === undefined
				? undefined
				: { pos: this.story.starts[entry.index] ?? 0, affinity: 1, page: page.index, line, atom: true }
		}

		return this.at(page, line, source, located, Math.min(this.tester.offsetAtX(text, line, content, x), lastOffset(text, line)))
	}

	// The position at text offset `at` of `line`, at the line's end the end of what is before it.
	private at(page: PageDisplayList, line: number, source: number, located: Located, at: number): HitResult {
		const end = page.text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0
		const flags = page.text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0
		const wraps = at === end && (flags & LineFlag.LAST) === 0

		return { pos: this.positionAt(page, source, located, at, wraps), affinity: wraps ? -1 : 1, page: page.index, line, atom: false }
	}

	// ---- motion -------------------------------------------------------------------------------------------

	// The position one line down (dir 1) or up (-1) from `pos`, nearest to `goalX`; undefined at the story's
	// ends.
	verticalMove(pos: number, affinity: Affinity, goalX: number, dir: 1 | -1): HitResult | undefined {
		const caret = this.locateIn(pos, affinity)

		if (caret === undefined) return undefined

		let page = this.pageAt(caret.page)
		let index = caret.page

		if (page === undefined) return undefined

		const next = this.nextLine(page, caret.line, goalX, dir)

		if (next >= 0) return this.atLine(page, next, this.goalOn(page, caret.line, next, goalX, dir))

		if (this.repeats) return undefined

		const upright = this.turnOf(page, caret.line) < 0

		// The first (last) line of the next (previous) page with a line of the story. Pages without a source of the
		// story in the region are passed over unread (an evicted one is not laid out again).
		for (;;) {
			index += dir

			const info = this.pages.info?.(index) ?? this.pageAt(index)

			if (info === undefined) return undefined
			if (!this.showsStory(info)) continue

			page = info.resident ? info : this.pageAt(index)

			if (page === undefined) return undefined

			const found = this.edgeLine(page, dir, goalX)
			const edge = upright ? this.enter(page, found, goalX, dir, -Infinity * dir, -1) : found

			if (edge >= 0) return this.atLine(page, edge, this.goalOn(page, -1, edge, goalX, dir))
		}
	}

	// The x on line `to` that motion from line `from` (-1: from another page) by `dir` aims at, given `goalX` in
	// the frame `from` is in. Within one frame it is kept; entering a sideways line from upright ones, the point
	// where the goal meets the line's box on the side it is entered from; leaving one, the line's start (end
	// going back).
	private goalOn(page: PageDisplayList, from: number, to: number, goalX: number, dir: 1 | -1): number {
		const fromTurn = from < 0 ? -1 : this.turnOf(page, from)
		const toTurn = this.turnOf(page, to)

		if (fromTurn === toTurn) return goalX

		const floats = page.text.lineFloats
		const lineX = floats[to * LINE_FLOATS + LineFloat.X] ?? 0

		if (fromTurn >= 0) return dir > 0 ? lineX : lineX + (floats[to * LINE_FLOATS + LineFloat.WIDTH] ?? 0)

		const matrix = this.matrixOf(page, toTurn)
		const box = this.pageBox(page, to)

		if (matrix === undefined) return goalX

		const x = Math.max(box.x, Math.min(goalX, box.x + box.width))

		return unturnX(matrix, x, dir > 0 ? box.y : box.y + box.height)
	}

	// The column `line` of `page` stands in: a table cell's room for text (inside its margins), or of a text column the
	// x extent of the story's lines overlapping it, joined with lines beside it unless they stand side by side with it.
	columnBox(page: PageDisplayList, line: number): ColumnBox {
		if (this.inTable(page, line) && this.turnOf(page, line) < 0 && page.marked) {
			const marks = (page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1) * SOURCE_MARK_FLOATS

			return { left: page.sourceMarks[marks + SourceMark.START] ?? 0, right: page.sourceMarks[marks + SourceMark.END] ?? 0 }
		}

		const columns = this.columnsOf(page)
		const box = columns.boxes[columns.group[line] ?? -1]

		if (box !== undefined) return box

		const x = page.text.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0

		return { left: x, right: x + (page.text.lineFloats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0) }
	}

	// The story's lines of a page out of tables grouped into columns: lines whose x extents overlap are one column, and
	// neighbouring groups too unless some of their lines are level with each other (columns stand side by side; a short
	// line alone, centred, is in the column around it).
	private columnsOf(page: PageDisplayList): { group: Int32Array; boxes: ColumnBox[] } {
		const cached = this.columns.get(page)

		if (cached !== undefined) return cached

		const text = page.text
		const floats = text.lineFloats
		const group = new Int32Array(text.lineCount).fill(-1)
		const boxes: ColumnBox[] = []
		const left = (line: number): number => floats[line * LINE_FLOATS + LineFloat.X] ?? 0
		const right = (line: number): number => left(line) + (floats[line * LINE_FLOATS + LineFloat.WIDTH] ?? 0)
		const level = (a: readonly number[], b: readonly number[]): boolean =>
			a.some(one => {
				const top = floats[one * LINE_FLOATS + LineFloat.TOP] ?? 0
				const bottom = top + (floats[one * LINE_FLOATS + LineFloat.HEIGHT] ?? 0)

				return b.some(other => {
					const otherTop = floats[other * LINE_FLOATS + LineFloat.TOP] ?? 0

					return otherTop < bottom - 0.5 && otherTop + (floats[other * LINE_FLOATS + LineFloat.HEIGHT] ?? 0) > top + 0.5
				})
			})
		const close = (column: { left: number; right: number; lines: number[] }): void => {
			for (const line of column.lines) group[line] = boxes.length

			boxes.push({ left: column.left, right: column.right })
		}

		const lines: number[] = []

		for (let line = 0; line < text.lineCount; line++) {
			// Sideways lines stand in no column of the page's (their x runs along the text).
			if (this.storyLine(page, line) >= 0 && !this.inTable(page, line) && this.turnOf(page, line) < 0) lines.push(line)
		}

		lines.sort((a, b) => left(a) - left(b))

		const overlapping: { left: number; right: number; lines: number[] }[] = []

		for (const line of lines) {
			const last = overlapping[overlapping.length - 1]

			if (last !== undefined && left(line) <= last.right + 1) {
				last.right = Math.max(last.right, right(line))
				last.lines.push(line)
			} else {
				overlapping.push({ left: left(line), right: right(line), lines: [line] })
			}
		}

		let current: { left: number; right: number; lines: number[] } | undefined

		for (const next of overlapping) {
			if (current === undefined) {
				current = next
			} else if (level(current.lines, next.lines)) {
				close(current)
				current = next
			} else {
				current.right = Math.max(current.right, next.right)
				appendAll(current.lines, next.lines)
			}
		}

		if (current !== undefined) close(current)

		const columns = { group, boxes }

		this.columns.set(page, columns)

		return columns
	}

	private inTable(page: PageDisplayList, line: number): boolean {
		const source = page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

		return ((page.sourceInts[source * SOURCE_INTS + SourceInt.FLAGS] ?? 0) & SourceFlag.IN_TABLE) !== 0
	}

	// The story line below (above) `line` on `page`: the nearest by y in its column (x nearest to goalX
	// among lines level with each other), else the top (bottom) line of the next (previous) text column. From a table
	// cell its own lines come first, then those of its table's cells in the same columns, then what is past the table.
	private nextLine(page: PageDisplayList, line: number, goalX: number, dir: 1 | -1): number {
		const turn = this.turnOf(page, line)

		if (turn >= 0) return this.nextTurned(page, line, turn, goalX, dir)

		const { cells, homes, spans, cuts } = this.placesOf(page)
		const { y, height } = this.shownBox(page, line, cuts)
		// The line itself is never past it, however low; from one its row cuts off, the last it shows is above.
		const edge = dir > 0 ? y + Math.max(1, height) : this.visible(page, line, cuts) ? y + Math.min(0, height - 1) : y + height
		let cell = homes[line] ?? -1

		if (cell < 0) {
			const { left, right } = this.columnBox(page, line)
			const from = spans[line * 2] ?? left
			const to = spans[line * 2 + 1] ?? right
			// A table's line in no cell known: the table's rows are on other pages, and no text column is its own.
			const loose = this.inTable(page, line)
			const best = this.nearestPast(page, goalX, dir, edge, other => {
				const table = homes[other] ?? -1

				if (table < 0 && loose) return (spans[other * 2] ?? 0) < to && (spans[other * 2 + 1] ?? 0) > from

				if (table < 0) {
					const { x, width } = this.pageBox(page, other)

					return x + width >= left - 1 && x <= right + 1
				}

				// A table under it, wherever the text of its cells stands; not one floating beside it.
				const extent = cells.tables[cells.level(table, -1)] ?? -1

				return (
					(spans[other * 2] ?? 0) < to &&
					(spans[other * 2 + 1] ?? 0) > from &&
					(dir > 0 ? (cells.extents[extent * 4 + 1] ?? 0) >= edge - 0.5 : (cells.extents[extent * 4 + 3] ?? 0) <= edge + 0.5)
				)
			})

			if (best >= 0) return this.enter(page, best, goalX, dir, edge, -1)

			return loose ? -1 : this.enter(page, this.nextColumn(page, left, right, from, to, goalX, dir), goalX, dir, -Infinity * dir, -1)
		}

		// The cell's own lines, a nested table's among them.
		let best = this.nearestPast(page, goalX, dir, edge, other => cells.within(homes[other] ?? -1, cell))

		if (best >= 0) return this.enter(page, best, goalX, dir, edge, cell)

		for (;;) {
			const parent = cells.parents[cell] ?? -1
			const table = cells.tables[cell] ?? -1
			const current = cell

			best = this.inColumn(page, goalX, dir, edge, table, parent, current)

			if (best >= 0) return best

			// Past the table: anything in the cell around it, or in its text column.
			const { left, right } = this.columnAround(page, table)
			const bound = cells.extents[table * 4 + (dir > 0 ? 3 : 1)] ?? edge
			const past = dir > 0 ? Math.max(bound, edge) : Math.min(bound, edge)

			best = this.nearestPast(page, goalX, dir, past, other => {
				const home = homes[other] ?? -1

				if (parent >= 0) return cells.within(home, parent) && cells.tables[cells.level(home, parent)] !== table
				if (home >= 0 && cells.tables[cells.level(home, -1)] === table) return false

				return sameColumn(spans[other * 2] ?? 0, spans[other * 2 + 1] ?? 0, left, right)
			})

			if (best >= 0) return this.enter(page, best, goalX, dir, past, parent)
			if (parent < 0)
				return this.enter(page, this.nextColumn(page, left, right, left, right, goalX, dir), goalX, dir, -Infinity * dir, -1)

			cell = parent
		}
	}

	// The story's line nearest past y `edge` in the direction of motion, of those `accept` takes (x nearest to goalX
	// among lines level with each other), or -1. What rows of exact height cut off whole is passed over.
	private nearestPast(page: PageDisplayList, goalX: number, dir: 1 | -1, edge: number, accept: (line: number) => boolean): number {
		const { cuts } = this.placesOf(page)
		let best = -1
		let bestY = Infinity
		let bestDx = Infinity

		for (let line = 0; line < page.text.lineCount; line++) {
			if (this.storyLine(page, line) < 0 || this.repeatsHeader(page, line) || !this.visible(page, line, cuts) || !accept(line))
				continue

			// Sideways lines by the boxes they cover on the page.
			const { x, y: top, width, height } = this.shownBox(page, line, cuts)

			if (dir > 0 ? top < edge - 0.5 : top + height > edge + 0.5) continue

			const y = dir > 0 ? top : -top
			const dx = goalX < x ? x - goalX : goalX > x + width ? goalX - x - width : 0

			if (y < bestY - 0.5 || (y <= bestY + 0.5 && dx < bestDx)) {
				bestY = y
				bestDx = dx
				best = line
			}
		}

		return best
	}

	// The nearest line past `edge` in the cells of `table` (directly in cell `parent`) that goalX is over, else in those
	// over or under cell `cell`; -1 for none.
	private inColumn(page: PageDisplayList, goalX: number, dir: 1 | -1, edge: number, table: number, parent: number, cell: number): number {
		const { cells, homes } = this.placesOf(page)
		const left = cell < 0 ? (cells.extents[table * 4] ?? 0) : cells.boxes.left(cell)
		const right = cell < 0 ? (cells.extents[table * 4 + 2] ?? 0) : cells.boxes.right(cell)
		const goal = Math.max(left + 1, Math.min(goalX, right - 1))
		const under = this.nearestPast(page, goalX, dir, edge, line => {
			const at = cells.level(homes[line] ?? -1, parent)

			return at >= 0 && at !== cell && cells.tables[at] === table && goal >= cells.boxes.left(at) && goal <= cells.boxes.right(at)
		})

		return under >= 0 || cell < 0
			? under
			: this.nearestPast(page, goalX, dir, edge, line => {
					const at = homes[line] ?? -1

					return cells.level(at, parent) !== cell && over(cells, at, cell)
				})
	}

	// `line`, or when motion enters a table with it (directly in cell `parent`), the table's first (last) line past y
	// `edge` in the column goalX is over.
	private enter(page: PageDisplayList, line: number, goalX: number, dir: 1 | -1, edge: number, parent: number): number {
		if (line < 0) return line

		const { cells, homes } = this.placesOf(page)
		const table = cells.tables[cells.level(homes[line] ?? -1, parent)] ?? -1
		const found = table < 0 ? -1 : this.inColumn(page, goalX, dir, edge, table, parent, -1)

		return found < 0 ? line : found
	}

	// The room of the text column `table` stands in, or the table's own extent.
	private columnAround(page: PageDisplayList, table: number): ColumnBox {
		const { cells, columns } = this.placesOf(page)
		const left = cells.extents[table * 4] ?? 0
		const right = cells.extents[table * 4 + 2] ?? 0

		return columns[columnAround(columns, left, right)] ?? { left, right }
	}

	// The top (bottom) line of the next (previous) text column, or -1: of lines out of tables those past the text of
	// this one ([left, right]), of a table's lines those of a table past its room ([from, to]).
	private nextColumn(page: PageDisplayList, left: number, right: number, from: number, to: number, goalX: number, dir: 1 | -1): number {
		const { spans, cuts } = this.placesOf(page)
		let best = -1
		let bestScore = Infinity

		for (let line = 0; line < page.text.lineCount; line++) {
			if (this.storyLine(page, line) < 0 || this.repeatsHeader(page, line) || !this.visible(page, line, cuts)) continue

			const { x, y: top, width } = this.shownBox(page, line, cuts)

			if (
				this.inTable(page, line)
					? dir > 0
						? (spans[line * 2] ?? 0) < to - 1
						: (spans[line * 2 + 1] ?? 0) > from + 1
					: dir > 0
						? x <= right + 1
						: x + width >= left - 1
			)
				continue

			const score = (dir > 0 ? top : -top) * 1000 + Math.abs(x - goalX)

			if (score < bestScore) {
				bestScore = score
				best = line
			}
		}

		return best
	}

	// The next line (dir 1) or the one before (-1) across the lines of sideways frame `turn`, in its own frame (x
	// along the text nearest to goalX); past its first or last line, the story's line laid out after (before) the
	// frame's lines.
	private nextTurned(page: PageDisplayList, line: number, turn: number, goalX: number, dir: 1 | -1): number {
		const text = page.text
		const floats = text.lineFloats
		const top = floats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
		const height = floats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
		const from = page.turnInts[turn * TURN_INTS + TurnInt.LINE_FROM] ?? 0
		const to = Math.min(text.lineCount, page.turnInts[turn * TURN_INTS + TurnInt.LINE_TO] ?? 0)
		let best = -1
		let bestDy = Infinity
		let bestDx = Infinity

		for (let other = from; other < to; other++) {
			if (other === line || this.storyLine(page, other) < 0 || this.turnOf(page, other) !== turn || this.repeatsHeader(page, other))
				continue

			const lineTop = floats[other * LINE_FLOATS + LineFloat.TOP] ?? 0
			const lineHeight = floats[other * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
			const x = floats[other * LINE_FLOATS + LineFloat.X] ?? 0
			const end = x + (floats[other * LINE_FLOATS + LineFloat.WIDTH] ?? 0)
			const beyond = dir > 0 ? lineTop >= top + height - 0.5 : lineTop + lineHeight <= top + 0.5

			if (!beyond) continue

			const dy = dir > 0 ? lineTop - top : top - lineTop
			const dx = goalX < x ? x - goalX : goalX > end ? goalX - end : 0

			if (dy < bestDy - 0.5 || (dy <= bestDy + 0.5 && dx < bestDx)) {
				bestDy = dy
				bestDx = dx
				best = other
			}
		}

		if (best >= 0) return best

		if (dir > 0) {
			for (let other = to; other < text.lineCount; other++)
				if (this.storyLine(page, other) >= 0 && this.turnOf(page, other) !== turn && !this.repeatsHeader(page, other)) return other
		} else {
			for (let other = from - 1; other >= 0; other--)
				if (this.storyLine(page, other) >= 0 && this.turnOf(page, other) !== turn && !this.repeatsHeader(page, other)) return other
		}

		return -1
	}

	private edgeLine(page: PageDisplayList, dir: 1 | -1, goalX: number): number {
		const text = page.text
		const { cuts } = this.placesOf(page)
		let best = -1
		let bestScore = Infinity

		for (let line = 0; line < text.lineCount; line++) {
			if (this.storyLine(page, line) < 0 || this.repeatsHeader(page, line) || !this.visible(page, line, cuts)) continue

			const { x, y: top, width, height } = this.shownBox(page, line, cuts)
			const dx = goalX < x ? x - goalX : goalX > x + width ? goalX - x - width : 0
			// Down: the top line (first column); up: the bottom line (last column).
			const score = (dir > 0 ? top : -(top + height)) * 1000 + (dir > 0 ? x : -x) * 0.001 + dx * 1e-6

			if (score < bestScore) {
				bestScore = score
				best = line
			}
		}

		return best
	}

	// The start (dir -1) or end (1) of the line `pos` is drawn on.
	lineBoundary(pos: number, affinity: Affinity, dir: 1 | -1): HitResult | undefined {
		const caret = this.locateIn(pos, affinity)
		const page = caret === undefined ? undefined : this.pageAt(caret.page)

		if (caret === undefined || page === undefined) return undefined

		const text = page.text
		const line = caret.line
		const source = this.storyLine(page, line)
		const located = source < 0 ? undefined : this.located(page, source)

		if (located === undefined) return undefined

		if (dir > 0) return this.at(page, line, source, located, lastOffset(text, line))

		const start = text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0

		return { pos: this.positionAt(page, source, located, start, false), affinity: 1, page: page.index, line, atom: false }
	}

	// Whether a line wraps at `pos` (it ends one line and starts the next).
	wrapsAt(pos: number): boolean {
		const before = this.locate(pos, -1)
		const after = this.locate(pos, 1)

		return before !== undefined && after !== undefined && (before.page !== after.page || before.line !== after.line)
	}

	// The caret one step left (dir -1) or right (1) on screen along a line with right-to-left text, or
	// undefined at the line's visual edge or on a line with none (logical order is visual order there).
	visualMove(pos: number, affinity: Affinity, dir: 1 | -1): HitResult | undefined {
		const caret = this.locateIn(pos, affinity)
		const page = caret === undefined ? undefined : this.pageAt(caret.page)

		if (caret === undefined || page === undefined) return undefined

		const text = page.text
		const line = caret.line

		if (!hasRightToLeft(text, line)) return undefined

		const source = this.storyLine(page, line)
		const located = source < 0 ? undefined : this.located(page, source)

		if (located === undefined) return undefined

		const content = page.sourceTexts[source] ?? ""
		const start = text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0
		const end = lastOffset(text, line)
		let best = -1
		let bestX = dir > 0 ? Infinity : -Infinity

		for (let at = start; at <= end; at = at < end ? nextCluster(content, at, end) : end + 1) {
			if (this.positionAt(page, source, located, at, false) === pos) continue

			const x = this.tester.xAtOffset(text, line, content, at)

			if (dir > 0 ? x > caret.x + 0.5 && x < bestX : x < caret.x - 0.5 && x > bestX) {
				bestX = x
				best = at
			}
		}

		return best < 0 ? undefined : this.at(page, line, source, located, best)
	}

	// Where a line with right-to-left text goes on from its visual edge (visualMove found nothing further): its end in
	// its base direction, the way the text runs on there, and whether another line of the paragraph follows; undefined
	// on a line without such text.
	visualExit(
		pos: number,
		affinity: Affinity,
		dir: 1 | -1
	): { readonly pos: number; readonly dir: 1 | -1; readonly wraps: boolean } | undefined {
		const caret = this.locateIn(pos, affinity)
		const page = caret === undefined ? undefined : this.pageAt(caret.page)

		if (caret === undefined || page === undefined || !hasRightToLeft(page.text, caret.line)) return undefined

		const onward = caret.rtl ? (dir > 0 ? -1 : 1) : dir
		const edge = this.lineBoundary(pos, affinity, onward)

		if (edge === undefined) return undefined

		const { text, sourceTexts } = page
		// A line's end is before the break ending it, its start behind the one ending the line before.
		const beyond = onward > 0 ? lastOffset(text, caret.line) : (text.lineInts[caret.line * LINE_INTS + LineInt.TEXT_START] ?? 0) - 1
		const broken = sourceTexts[this.storyLine(page, caret.line)]?.[beyond] === BREAK_CHAR

		return { pos: edge.pos, dir: onward, wraps: broken || this.wrapsAt(edge.pos) }
	}

	// ---- selection ----------------------------------------------------------------------------------------

	// Boxes covering [from, to) on page `pageIndex`, per line and, on lines with right-to-left text, per
	// fragment; a selection running past a line's end covers the rest of the line (and the paragraph mark).
	rects(from: number, to: number, pageIndex: number, out: PageRect[] = []): PageRect[] {
		const page = this.pageAt(pageIndex)

		if (page === undefined || to < from) return out

		const text = page.text

		for (let line = 0; line < text.lineCount; line++) {
			const source = this.storyLine(page, line)

			if (source < 0) continue

			const shown = this.located(page, source)
			const count = shown?.group?.length ?? 1

			for (let k = 0; k < count; k++) {
				const located = shown?.group === undefined ? shown : shown.group[k]

				if (located === undefined) continue

				const content = located.pos + 1
				const size = located.node.content.size

				// Cheap reject before mapping: the paragraph is outside the range, or on other lines.
				if (content + size < from || content > to) continue

				const start = text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0
				const end = text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0

				if (located.to < start || located.from > end) continue

				const map = this.mapOf(page, source, located)
				const flags = text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0
				// Of joined paragraphs the last one's mark alone is drawn, and the others may end within the line.
				const last = (flags & LineFlag.LAST) !== 0 && k === count - 1
				const lineFrom = content + (map.toPm[Math.max(start, located.from)] ?? 0)
				const lineTo = last || located.to < end ? content + size : content + (map.toPm[end] ?? 0)

				if (lineTo < from || lineFrom > to || (lineTo === from && from !== to && !last) || (from === to && from !== lineFrom))
					continue

				const a = Math.max(from, lineFrom)
				const b = Math.min(to, lineTo)
				const la = map.toLayout[a - content] ?? start
				const lb = map.toLayout[b - content] ?? end
				// The selection continues past this line (its paragraph mark included at a paragraph's end).
				const past = located.to >= end && (to > lineTo || (last && to > content + size))
				const before = out.length

				this.lineRects(page, line, la, lb, past, last, out)
				this.rectsOnPage(page, line, out, before)
			}
		}

		return out
	}

	// rects() of many ranges at once (marks), in one pass over the page's lines, as numbers (see MarkBoxes) added
	// to `out`: `ranges` sorted by `from`, none longer than `longest`. For drawing many marks on each keystroke
	// without an object per box.
	rangesBoxes(
		ranges: readonly { readonly from: number; readonly to: number }[],
		longest: number,
		pageIndex: number,
		out: MarkBoxes
	): void {
		const page = this.pageAt(pageIndex)

		if (page === undefined || ranges.length === 0) return

		const text = page.text

		if (this.lineBoxesCount > LINE_BOXES_LIMIT) {
			this.lineBoxes.clear()
			this.lineBoxesCount = 0
		}

		for (let line = 0; line < text.lineCount; line++) {
			const source = this.storyLine(page, line)

			if (source < 0) continue

			const shown = this.located(page, source)
			const count = shown?.group?.length ?? 1

			for (let m = 0; m < count; m++) {
				const located = shown?.group === undefined ? shown : shown.group[m]

				if (located !== undefined) this.paragraphBoxes(ranges, longest, page, line, source, located, m === count - 1, out)
			}
		}
	}

	// rangesBoxes() of what `line` shows of paragraph `located`, the only one of its source or the last (`ends`) or not.
	private paragraphBoxes(
		ranges: readonly { readonly from: number; readonly to: number }[],
		longest: number,
		page: PageDisplayList,
		line: number,
		source: number,
		located: Located,
		ends: boolean,
		out: MarkBoxes
	): void {
		const text = page.text
		const content = located.pos + 1
		const size = located.node.content.size
		let k = firstFrom(ranges, content - longest)

		// Cheap reject before mapping: no range reaches the paragraph.
		if (k >= ranges.length || (ranges[k]?.from ?? 0) > content + size) return

		const start = text.lineInts[line * LINE_INTS + LineInt.TEXT_START] ?? 0
		const end = text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0

		if (located.to < start || located.from > end) return

		const map = this.mapOf(page, source, located)
		const flags = text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0
		// As in rects().
		const last = (flags & LineFlag.LAST) !== 0 && ends
		const lineFrom = content + (map.toPm[Math.max(start, located.from)] ?? 0)
		const lineTo = last || located.to < end ? content + size : content + (map.toPm[end] ?? 0)
		const top = text.lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
		const height = text.lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
		const matrix = this.matrixOf(page, this.turnOf(page, line))
		let memo: LineMemo | undefined

		for (k = firstFrom(ranges, lineFrom - longest); k < ranges.length; k++) {
			const range = ranges[k]

			if (range === undefined) continue

			const { from, to } = range

			if (from > lineTo) break
			// As rects() decides for one range.
			if (to < from || content + size < from || content > to) continue
			if (lineTo < from || lineFrom > to || (lineTo === from && from !== to && !last) || (from === to && from !== lineFrom)) continue

			const a = Math.max(from, lineFrom)
			const b = Math.min(to, lineTo)
			const la = (map.toLayout[a - content] ?? start) - start
			const lb = (map.toLayout[b - content] ?? end) - start
			const past = located.to >= end && (to > lineTo || (last && to > content + size))

			memo ??= this.lineMemo(page, line)

			let boxes: Float64Array | undefined

			for (let p = 0; p < memo.parts.length && boxes === undefined; p++) {
				const part = memo.parts[p]

				if (part?.from === la && part.to === lb && part.past === past && part.last === last) boxes = part.boxes
			}

			if (boxes === undefined) {
				const drawn = this.rectsScratch

				drawn.length = 0
				this.lineRects(page, line, la + start, lb + start, past, last, drawn)
				boxes = new Float64Array(drawn.length * 2)

				for (let at = 0; at < drawn.length; at++) {
					boxes[at * 2] = drawn[at]?.x ?? 0
					boxes[at * 2 + 1] = drawn[at]?.width ?? 0
				}

				memo.parts.push({ from: la, to: lb, past, last, boxes })
			}

			for (let at = 0; at + 1 < boxes.length; at += 2) {
				// Written in place: numbers passed to a call would each be allocated.
				const box = 4 * out.add(k)
				const values = out.values

				values[box] = top
				values[box + 1] = height
				values[box + 2] = boxes[at] ?? 0
				values[box + 3] = boxes[at + 1] ?? 0

				if (matrix !== undefined) {
					const turned = turnRect(matrix, boxes[at] ?? 0, top, boxes[at + 1] ?? 0, height, this.turnedScratch)

					values[box] = turned.y
					values[box + 1] = turned.height
					values[box + 2] = turned.x
					values[box + 3] = turned.width
				}
			}
		}
	}

	// What `line` measured before (or a new record): found by its identity and text.
	private lineMemo(page: PageDisplayList, line: number): LineMemo {
		const count = this.lineIdentity(page, line)
		const identity = this.identity
		const source = page.text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
		const text = page.sourceTexts[source] ?? ""
		const low = this.identityLow
		const high = this.identityHigh
		let hash = 2166136261

		// FNV-1a over the numbers' bits and the text.
		for (let k = 0; k < count; k++) {
			HASH_BITS[0] = identity[k] ?? 0
			hash = Math.imul(Math.imul(hash ^ (HASH_WORDS[0] ?? 0), 16777619) ^ (HASH_WORDS[1] ?? 0), 16777619)
		}

		for (let k = low; k < high; k++) hash = Math.imul(hash ^ text.charCodeAt(k), 16777619)

		// A small integer: a key that allocates nothing.
		hash &= 0x3fffffff

		const first = this.lineBoxes.get(hash)

		for (let memo = first; memo !== undefined; memo = memo.next) {
			if (memo.identity.length !== count || memo.text.length !== high - low) continue

			let same = true

			for (let k = 0; k < count && same; k++) same = memo.identity[k] === identity[k]
			for (let k = 0; k < high - low && same; k++) same = memo.text.charCodeAt(k) === text.charCodeAt(low + k)

			if (same) return memo
		}

		const memo: LineMemo = { identity: identity.slice(0, count), text: text.slice(low, high), parts: [], next: first }

		this.lineBoxes.set(hash, memo)
		this.lineBoxesCount++

		return memo
	}

	// Writes what decides where marks on `line` are drawn across it into `identity` (its box, flags and
	// fragments, offsets relative to its text start) and returns how many numbers; the text it covers is
	// [identityLow, identityHigh) of its source's text. Lines with equal identities and text measure alike,
	// wherever they are.
	private lineIdentity(page: PageDisplayList, line: number): number {
		const text = page.text
		const ints = line * LINE_INTS
		const floats = line * LINE_FLOATS
		const first = text.lineInts[ints + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[ints + LineInt.FRAGMENT_COUNT] ?? 0
		const start = text.lineInts[ints + LineInt.TEXT_START] ?? 0
		const size = 6 + count * (FRAGMENT_INTS + FRAGMENT_FLOATS)
		let low = start
		let high = text.lineInts[ints + LineInt.TEXT_END] ?? 0

		if (this.identity.length < size) this.identity = new Float64Array(Math.max(size, this.identity.length * 2))

		const out = this.identity
		let n = 0

		out[n++] = text.lineFloats[floats + LineFloat.X] ?? 0
		out[n++] = text.lineFloats[floats + LineFloat.WIDTH] ?? 0
		out[n++] = text.lineFloats[floats + LineFloat.HEIGHT] ?? 0
		out[n++] = text.lineInts[ints + LineInt.FLAGS] ?? 0
		out[n++] = high - start

		for (let f = first; f < first + count; f++) {
			const fi = f * FRAGMENT_INTS
			const ff = f * FRAGMENT_FLOATS
			const fragmentStart = text.fragmentInts[fi] ?? 0
			const fragmentEnd = text.fragmentInts[fi + 1] ?? 0

			low = Math.min(low, fragmentStart)
			high = Math.max(high, fragmentEnd)
			out[n++] = fragmentStart - start
			out[n++] = fragmentEnd - start

			for (let k = 2; k < FRAGMENT_INTS; k++) out[n++] = text.fragmentInts[fi + k] ?? 0
			for (let k = 0; k < FRAGMENT_FLOATS; k++) out[n++] = text.fragmentFloats[ff + k] ?? 0
		}

		out[n++] = low - start
		this.identityLow = low
		this.identityHigh = high

		return n
	}

	private lineRects(page: PageDisplayList, line: number, la: number, lb: number, past: boolean, last: boolean, out: PageRect[]): void {
		const text = page.text
		const source = text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
		const content = page.sourceTexts[source] ?? ""
		const top = text.lineFloats[line * LINE_FLOATS + LineFloat.TOP] ?? 0
		const height = text.lineFloats[line * LINE_FLOATS + LineFloat.HEIGHT] ?? 0
		const lineEnd = lineEndX(text, line)
		const flags = text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0
		const rtl = (flags & LineFlag.RTL) !== 0
		const first = text.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
		const mixed = hasRightToLeft(text, line)

		const push = (x0: number, x1: number): void => {
			const left = Math.min(x0, x1)
			const right = Math.max(x0, x1)

			if (right - left > 0.01) out.push({ page: page.index, x: left, y: top, width: right - left, height })
		}

		if (!mixed) {
			const x0 = this.tester.xAtOffset(text, line, content, la)
			const x1 = this.tester.xAtOffset(text, line, content, lb)

			push(x0, past ? Math.max(x1, lineEnd) + (last ? MARK_WIDTH : 0) : x1)

			return
		}

		for (let f = first; f < first + count; f++) {
			const fs = text.fragmentInts[f * FRAGMENT_INTS] ?? 0
			const fe = text.fragmentInts[f * FRAGMENT_INTS + 1] ?? 0
			const s = Math.max(fs, la)
			const e = Math.min(fe, lb)

			if (e <= s) continue

			push(this.tester.xInFragment(text, f, content, s), this.tester.xInFragment(text, f, content, e))
		}

		// Past the end of a right-to-left line: its left edge.
		if (past && last) push(lineEnd, rtl ? lineEnd - MARK_WIDTH : lineEnd + MARK_WIDTH)
	}

	// ---- words and paragraphs -----------------------------------------------------------------------------

	// The word around `pos` (Intl.Segmenter word boundaries over the paragraph's text; atoms count as one
	// character each), or the position itself when there is none.
	wordRange(pos: number): { from: number; to: number } {
		const block = this.textblock(pos)

		if (block === undefined) return { from: pos, to: pos }

		const node = block.node
		const content = block.pos + 1
		const text = node.textBetween(0, node.content.size, undefined, "￼")
		const offset = Math.max(0, Math.min(pos - content, text.length))
		const Segmenter = (Intl as { Segmenter?: typeof Intl.Segmenter }).Segmenter

		if (Segmenter !== undefined) {
			for (const segment of new Segmenter(undefined, { granularity: "word" }).segment(text)) {
				const end = segment.index + segment.segment.length

				if (offset >= segment.index && (offset < end || (offset === end && end === text.length))) {
					return { from: content + segment.index, to: content + end }
				}
			}

			return { from: pos, to: pos }
		}

		let from = offset
		let to = offset

		while (from > 0 && /[\p{L}\p{N}_]/u.test(text.charAt(from - 1))) from--
		while (to < text.length && /[\p{L}\p{N}_]/u.test(text.charAt(to))) to++

		return { from: content + from, to: content + to }
	}

	paragraphRange(pos: number): { from: number; to: number } {
		const block = this.textblock(pos)

		return block === undefined ? { from: pos, to: pos } : { from: block.pos + 1, to: block.pos + 1 + block.node.content.size }
	}
}

function sameRange(a: Int32Array, aStart: number, aEnd: number, b: Int32Array, bStart: number, bEnd: number): boolean {
	if (aEnd - aStart !== bEnd - bStart) return false

	for (let k = 0; k < aEnd - aStart; k++) if (a[aStart + k] !== b[bStart + k]) return false

	return true
}

// Whether `line` is right to left or holds right-to-left text.
function hasRightToLeft(text: TextLayout, line: number): boolean {
	if (((text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.RTL) !== 0) return true

	const first = text.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const count = text.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0

	for (let f = first; f < first + count; f++) {
		if ((((text.fragmentInts[f * FRAGMENT_INTS + 3] ?? 0) >> FRAGMENT_LEVEL_SHIFT) & 1) === 1) return true
	}

	return false
}

// The first range whose `from` is at least `pos` (ranges sorted by `from`).
function firstFrom(ranges: readonly { readonly from: number }[], pos: number): number {
	let low = 0
	let high = ranges.length

	while (low < high) {
		const middle = (low + high) >> 1

		if ((ranges[middle]?.from ?? 0) < pos) low = middle + 1
		else high = middle
	}

	return low
}

// The offset the caret goes to past the text of `line`: its end, before the break ending it (what is after a break is
// on the next line or page).
function lastOffset(text: TextLayout, line: number): number {
	const end = text.lineInts[line * LINE_INTS + LineInt.TEXT_END] ?? 0

	return ((text.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & BREAK_FLAGS) === 0 ? end : end - 1
}

// Whether cell `home` is in one of the cells of `cell`'s table that stand over or under it.
function over(cells: PageCells, home: number, cell: number): boolean {
	const at = cells.level(home, cells.parents[cell] ?? -1)

	return (
		at >= 0 &&
		cells.tables[at] === cells.tables[cell] &&
		Math.min(cells.boxes.right(at), cells.boxes.right(cell)) - Math.max(cells.boxes.left(at), cells.boxes.left(cell)) > 0.5
	)
}

// The narrowest of `columns` around the middle of [left, right], -1 for none.
function columnAround(columns: readonly TextColumn[], left: number, right: number): number {
	const middle = (left + right) / 2
	let found = -1
	let width = Infinity

	columns.forEach((column, index) => {
		if (column.left > middle || column.right < middle || column.right - column.left >= width) return

		found = index
		width = column.right - column.left
	})

	return found
}

function extend(column: TextColumn | undefined, top: number, bottom: number): void {
	if (column === undefined) return

	column.top = Math.min(column.top, top)
	column.bottom = Math.max(column.bottom, bottom)
}

// The row of `part` cell `cell` is in, -1 for none.
function rowOf(part: StoryPart, cell: number): number {
	let at = part.parent(cell)

	while (at >= 0 && part.kind(at) !== Item.Row) at = part.parent(at)

	return at
}

// Whether [from, to] and [left, right] are of one text column: the middle of one is in the other.
function sameColumn(from: number, to: number, left: number, right: number): boolean {
	const middle = (from + to) / 2
	const other = (left + right) / 2

	return (middle >= left && middle <= right) || (other >= from && other <= to)
}

// Per line of a table the top and bottom of what the rows of exact height it is in show, undefined when no row cuts
// lines.
function lineCuts(page: PageDisplayList): Float64Array | undefined {
	if (page.clipCount === 0) return undefined

	const { lineCount, lineInts } = page.text
	const cuts = new Float64Array(lineCount * 2)

	for (let line = 0; line < lineCount; line++) {
		cuts[line * 2] = -Infinity
		cuts[line * 2 + 1] = Infinity
	}

	for (let clip = 0; clip < page.clipCount; clip++) {
		const top = page.clipFloats[clip * CLIP_FLOATS + 1] ?? 0
		const bottom = top + (page.clipFloats[clip * CLIP_FLOATS + 3] ?? 0)

		for (let line = page.clipInts[clip * CLIP_INTS] ?? 0; line < (page.clipInts[clip * CLIP_INTS + 1] ?? 0); line++) {
			const source = lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1

			if (((page.sourceInts[source * SOURCE_INTS + SourceInt.FLAGS] ?? 0) & SourceFlag.IN_TABLE) === 0) continue

			// The inner rows' come first, shown within the outer ones'.
			cuts[line * 2] = Math.max(top, Math.min(cuts[line * 2] ?? 0, bottom))
			cuts[line * 2 + 1] = Math.max(top, Math.min(cuts[line * 2 + 1] ?? 0, bottom))
		}
	}

	return cuts
}
