import { appendAll } from "../../arrays"
import { anchorAxis } from "../../docx/model/drawings"
import { levelNumberFormat } from "../../docx/numbering/numbering"
import { MAX_TABLE_COLUMNS } from "../../docx/props/parse"
import { drawingTheme, type DrawingTheme } from "../../drawingml/color"
import { isHidden } from "../../drawingml/nonVisual"
import { drawingReader, parseFraction } from "../../drawingml/reader"
import { symbolTable, symbolToUnicode } from "@filen/shared/symbolFonts"
import { ommlToMathTreeChecked } from "../../math/index"
import { EMU_PER_PT, ShapeStyles, ShapeWriter } from "../../ods/convert/shapes"
import { ByteKeyMap } from "../../odt/write/byteKeys"
import { paragraphAttributes, runAttributes } from "../../odt/write/inverse"
import { readProps, StyleChains, type PropertyValue, type Props } from "../../odt/write/meaning"
import { percentEncoded, URI_CHARACTERS, uriEscapeAt, uriFragment } from "../../uri"
import { encodeUtf8, escapeAttribute, escapeText, NodeKind, parseXml, type XmlDocument } from "../../xml/index"
import { odfFieldKept, odfToc } from "./odtFields"
import { formulaDrawing, formulaText, mathMarkup } from "./odtMath"
import { TextConversionError, type LossyCounts, type TextLossyKind } from "./report"
import { OFF, ownDescendants } from "./shared"

// A WordprocessingML story (the body, a header or footer, the notes, the comments) lowered to what the ODF emitter
// (core/odt/write/emit.ts) writes: content controls, smart tags and custom XML unwrapped to their content; complex
// fields to their results (PAGE, NUMPAGES and fields ODF has a field for as simple fields, HYPERLINK as a hyperlink); moves as insertions and
// deletions; symbols as characters; page and column breaks as paragraph breaks; highlighting as shading; theme fonts
// as the fonts they name; properties without an ODF form left out, and each counted. Drawings come out in one
// normalized form the converter's picture writer reads (an inline or an anchor holding a picture's blip, a text
// box's lowered content, or a shape, group, chart or diagram as `drawn` lowers them); text a drawing holds that
// nothing written can show is written after its paragraph. Relationship ids become ids of the whole package
// (hyperlinks "h…", pictures "i…"). Element and attribute names keep the prefixes the converter declares (w, r, wp, a).

export const LOWERED_NAMESPACES =
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"'

export interface LoweredFormula {
	readonly mathml: string
	// Its box, in EMU.
	readonly cx: number
	readonly cy: number
	// Its replacement image.
	readonly svg: string
}

export interface PartLinks {
	// A relationship of the part being lowered: its target and whether it is external.
	relationship(id: string): { readonly target: string; readonly external: boolean } | undefined
}

export interface Theme {
	readonly major: { readonly latin?: string; readonly eastAsia?: string; readonly cs?: string }
	readonly minor: { readonly latin?: string; readonly eastAsia?: string; readonly cs?: string }
}

// Package-wide ids the lowered stories name.
export class LoweredIds {
	readonly hyperlinks = new Map<string, string>()
	readonly pictures = new Map<string, string>()
	// Pictures (by part) shown cropped: the writer needs their own size for fo:clip.
	readonly cropped = new Set<string>()
	// Chart parts the stories lowered since the drawings last read them show, with how many frames show each.
	readonly charts = new Map<string, number>()
	// SmartArt data parts shown since then, each with the relationships of the part showing it (its drawing, named by
	// the data's dsp:dataModelExt@relId, is among them) and how many frames show it.
	readonly diagrams = new Map<string, { readonly links: PartLinks; uses: number }>()
	// Whether a lowered story shows a shape, group, chart or diagram (the theme is read for their colours).
	drawn = false
	// Equations by formula id ("f…"): MathML, box and replacement drawing; the same equation (its MathML, the key of
	// byMarkup) shares one.
	readonly formulas = new Map<string, LoweredFormula>()
	private readonly byMarkup = new Map<string, string>()
	private readonly byTarget = new Map<string, string>()

	// The id of an equation lowered before with this MathML.
	formulaOf(mathml: string): string | undefined {
		return this.byMarkup.get(mathml)
	}

	formula(formula: LoweredFormula): string {
		let id = this.byMarkup.get(formula.mathml)

		if (id === undefined) {
			id = `f${String(this.formulas.size + 1)}`
			this.formulas.set(id, formula)
			this.byMarkup.set(formula.mathml, id)
		}

		return id
	}

	hyperlink(target: string): string {
		const key = `h\u0000${target}`
		let id = this.byTarget.get(key)

		if (id === undefined) {
			id = `h${String(this.hyperlinks.size + 1)}`
			this.hyperlinks.set(id, target)
			this.byTarget.set(key, id)
		}

		return id
	}

	picture(part: string): string {
		const key = `i\u0000${part}`
		let id = this.byTarget.get(key)

		if (id === undefined) {
			id = `i${String(this.pictures.size + 1)}`
			this.pictures.set(id, part)
			this.byTarget.set(key, id)
		}

		return id
	}
}

export interface LoweredSection {
	// The w:sectPr element as lowered markup ("" for none).
	readonly sectPr: string
	readonly first: number
}

// ST_HighlightColor.
const HIGHLIGHTS: Readonly<Record<string, string>> = {
	black: "000000",
	blue: "0000FF",
	cyan: "00FFFF",
	green: "00FF00",
	magenta: "FF00FF",
	red: "FF0000",
	yellow: "FFFF00",
	white: "FFFFFF",
	darkBlue: "000080",
	darkCyan: "008080",
	darkGreen: "008000",
	darkMagenta: "800080",
	darkRed: "800000",
	darkYellow: "808000",
	darkGray: "808080",
	lightGray: "C0C0C0"
}

const KEPT_PREFIXES = new Set(["w", "r", "wp", "a", "xml"])
// Groups and canvases (wpg:wgp, a member's grpSp, wpc:wpc, lc:lockedCanvas), and their own properties' elements.
const GROUPS = new Set(["wgp", "grpSp", "wpc", "lockedCanvas"])
const GROUP_PROPERTIES = new Set(["nvGrpSpPr", "cNvPr", "cNvGrpSpPr", "grpSpPr", "extLst"])
// Nesting of groups lowered; Office itself nests far less.
const MAX_GROUP_DEPTH = 32

const CROP_SIDES = ["l", "t", "r", "b"] as const
// Lowered markup that shows something.
const VISIBLE = /<w:(?:t|delText|tab|br|cr|drawing|sym|footnoteReference|endnoteReference|softHyphen|noBreakHyphen)\b/u

// A lowered empty element, `<w:name a="v"/>`. Its values may hold a raw ">" (escapeAttribute leaves it), so the
// pattern steps over each quoted value instead of stopping at the first ">".
function emptyElement(name: string): string {
	return `<w:${name}(?: [^\\s="]+="[^"]*")*\\/>`
}

// A lowered cell a cell above spans over: what it holds is not written.
const CONTINUED_CELL = /<w:vMerge(?! w:val="restart")/u
const PARAGRAPH_END = "</w:p>"
// A bookmark's start still waiting for its paragraph.
const WAITING = Number.POSITIVE_INFINITY

const PAGE_BREAK_BEFORE = new RegExp(emptyElement("pageBreakBefore"), "u")
// What precedes pageBreakBefore in CT_PPr order.
const BREAK_BEFORE_HEAD = new RegExp(
	`^(?:${emptyElement("pStyle")})?(?:${emptyElement("keepNext")})?(?:${emptyElement("keepLines")})?`,
	"u"
)
const COMMENT_MARKS: ReadonlySet<string> = new Set(["commentRangeStart", "commentRangeEnd"])
const LOWERED_MARK = /<w:(bookmark|commentRange)(?:Start|End)((?: [^\s="]+="[^"]*")*)\/>/gu
const OUTLINE_LEVEL = new RegExp(emptyElement("outlineLvl"), "u")
const INDENT = new RegExp(emptyElement("ind"), "u")
const INDENT_SIDES: Readonly<Record<string, string>> = { start: "left", end: "right" }
const JUSTIFICATION = new RegExp(emptyElement("jc"), "u")

// A lowered start tag (`empty`: an empty element), its quoted values stepped over as emptyElement does.
function startTag(name: string, empty: boolean): string {
	return `<${name}(?: [^\\s="]+="[^"]*")*${empty ? "\\/" : ""}>`
}

// Markup the emitter writes only the text of (`content`, put in an element by `wrap`), with the bookmarks and comment
// ranges begun in it begun before it and those ended in it ended after it.
function textOnly(content: string, wrap: (content: string) => string): string {
	const marks = new Map<string, { readonly first: string; last: string }>()
	const text = content.replace(LOWERED_MARK, (mark: string, kind: string, attributes: string) => {
		const id = `${kind} ${/ w:id="([^"]*)"/u.exec(attributes)?.[1] ?? ""}`
		const known = marks.get(id)

		if (known === undefined) marks.set(id, { first: mark, last: mark })
		else known.last = mark

		return ""
	})
	let before = ""
	let after = ""

	// One ended and begun again in it goes on.
	for (const { first, last } of marks.values()) {
		if (/^<w:[a-zA-Z]+Start/u.test(first)) before += first
		if (/^<w:[a-zA-Z]+End/u.test(last)) after += last
	}

	return `${before}${wrap(text)}${after}`
}

// The runs a display equation is lowered to (math): its a:formula marked display="block". An inline equation's
// run is content of the paragraph like any other.
const DISPLAY_FORMULA_RUNS = new RegExp(
	`<w:r><w:drawing>${startTag("wp:inline", false)}${startTag("wp:extent", true)}${startTag("wp:docPr", true)}<a:formula display="block"(?: [^\\s="]+="[^"]*")*\\/><\\/wp:inline><\\/w:drawing><\\/w:r>`,
	"gu"
)
const RUN_FONTS = new RegExp(emptyElement("rFonts"), "u")
const RUN_STYLE = new RegExp(`^${emptyElement("rStyle")}`, "u")
// Attributes without a prefix (DrawingML's cx, relativeFrom...) are kept too.
const KEPT_ATTRIBUTE_PREFIXES = new Set([...KEPT_PREFIXES, ""])
// Properties that say nothing visible, left out without a count.
const SILENT = new Set(["cnfStyle", "divId", "rsid", "noProof", "webHidden", "specVanish", "proofErr", "adjustRightInd"])
const EAST_ASIAN = new Set(["autoSpaceDE", "autoSpaceDN", "kinsoku", "wordWrap", "overflowPunct", "topLinePunct"])
// Paragraph properties the emitter reads itself.
const PARAGRAPH_OWN = new Set(["pStyle", "numPr", "outlineLvl", "rPr"])
const MARK_REVISIONS = new Set(["ins", "del", "moveFrom", "moveTo", "rPrChange"])
const UNWRAPPED = new Set(["smartTag", "customXml", "dir", "bdo", "sdtContent"])
// What holds field characters: the elements whose runs are lowered, and those with fields of their own.
const FIELD_HOLDERS = new Set([
	...UNWRAPPED,
	"body",
	"p",
	"r",
	"hyperlink",
	"fldSimple",
	"ins",
	"del",
	"moveFrom",
	"moveTo",
	"sdt",
	"ruby",
	"rt",
	"rubyBase",
	"tbl",
	"tr",
	"tc",
	"AlternateContent"
])
const FIELD_STORIES = new Set(["txbxContent", "footnote", "endnote", "comment"])

type CommentMark = "Start" | "End"

// The fields open where an element's field characters are lowered (undefined: they are not lowered as runs), and
// whether it is in a deletion.
interface FieldScope {
	readonly open: { readonly node: number; code: boolean }[] | undefined
	readonly deleted: boolean
}

const NO_FIELDS: FieldScope = { open: undefined, deleted: false }
const DROPPED_INLINE = new Set([
	"proofErr",
	"permEnd",
	"moveFromRangeStart",
	"moveFromRangeEnd",
	"moveToRangeStart",
	"moveToRangeEnd",
	"customXmlInsRangeStart",
	"customXmlInsRangeEnd",
	"customXmlDelRangeStart",
	"customXmlDelRangeEnd",
	"customXmlMoveFromRangeStart",
	"customXmlMoveFromRangeEnd",
	"customXmlMoveToRangeStart",
	"customXmlMoveToRangeEnd",
	"lastRenderedPageBreak"
])
// Row and cell properties the emitter writes (emit.ts rowStyleAttribute, cellStyle).
// Bounds on what a hostile file's tables make the conversion write, checked before anything is laid out per column:
// WordprocessingML sets no column limit (ECMA-376 Part 1 CT_TblGridBase: gridCol maxOccurs unbounded), so these are past any
// real table (the corpus' widest has 22 grid columns, its most cells 119 266 in all) and bound the output: a row past
// MAX_TABLE_COLUMNS (the docx reader's own column bound) refuses, and so do the cells of every table together past
// MAX_TABLE_CELLS (counted for a table's rows at its grid's width before any is lowered).
export { MAX_TABLE_COLUMNS }
// A sanity bound known before any row is lowered: a long top-level table is lowered and written a few rows at a time,
// so the conversion's written budget bounds the rest (about a million plain cells).
const MAX_TABLE_CELLS = 2_000_000

const ROW_PROPERTIES = new Set(["trHeight", "cantSplit", "tblHeader", "cnfStyle", "jc"])
const CELL_PROPERTIES = new Set([
	"gridSpan",
	"vMerge",
	"tcW",
	"cnfStyle",
	"hideMark",
	"tcBorders",
	"tcMar",
	"shd",
	"vAlign",
	"textDirection"
])
const CELL_SIDES = new Set(["top", "left", "bottom", "right", "start", "end"])

export function isBookmark(local: string): boolean {
	return local === "bookmarkStart" || local === "bookmarkEnd"
}

// A bookmark's or a comment range's start or end, which may stand between blocks, rows and cells too.
export function isMark(local: string): boolean {
	return isBookmark(local) || COMMENT_MARKS.has(local)
}

function prefixOf(name: string): string {
	const colon = name.indexOf(":")

	return colon < 0 ? "" : name.slice(0, colon)
}

interface FieldFrame {
	// "code" until the separator, then "result".
	phase: "code" | "result"
	code: string
	// Its code in w:delInstrText: the code of a field deleted whole, which has no other.
	deletedCode: string
	// Where its result starts in the paragraph's output (-1: another paragraph), and the inline element (a change, a
	// hyperlink...) its separator sits in: the result is wrapped only when the end sits in that same element.
	resultAt: number
	paragraph: number
	scope: number
	// A table of contents written as an ODF index around its paragraphs (tocEvents).
	toc: boolean
	// Nothing separates or ends it: it ends with its paragraph.
	unclosed: boolean
}

// Where a table of contents starts or ends among the blocks one lowerBlocks call made: `at` is the index of its first
// block (start), or of the block after its last (end).
export type TocEvent =
	| { readonly kind: "start"; readonly at: number; readonly instruction: string }
	| { readonly kind: "end"; readonly at: number }

interface ParagraphOut {
	out: string
	// Inline nesting depth (hyperlinks, changes): a break splits a paragraph at depth 0 only.
	depth: number
	// Offsets in `out` where a page or column break splits it, and the break.
	splits: { at: number; kind: "page" | "column" }[]
	// Blocks written after the paragraph (text that drawings hold).
	after: string[]
	id: number
	// The inline element being written into (each change, hyperlink or field written as an element has its own).
	scope: number
	// The colour the text box's style gives runs that state none (undefined: none, or the paragraph's style states one).
	color?: string | undefined
	// A display equation's alignment (Word aligns it, not its paragraph).
	displayAlign?: "left" | "center" | "right"
}

// What the converted styles and lists hold, which lowered properties may name.
export interface LoweringStyles {
	readonly chains: StyleChains
	readonly paragraphStyles: ReadonlyMap<string, string>
	readonly characterStyles: ReadonlyMap<string, string>
	readonly lists: { has(numId: string): boolean; indent(numId: string, ilvl: number): PropertyValue | undefined }
	// Table styles with conditional formatting.
	readonly conditionalTables: ReadonlySet<string>
}

interface Counts {
	add(kind: TextLossyKind, count?: number): void
}

// Lowered property markup by the source's, with what lowering it counted (documents repeat a few property sets).
interface Memo {
	readonly markup: string
	readonly kinds: readonly TextLossyKind[]
}

const MEMO_LIMIT = 4096

export class Lowering {
	private lossy: Counts
	private readonly ids: LoweredIds
	private readonly theme: Theme | undefined
	private drawingTheme: () => DrawingTheme = () => drawingTheme(undefined, () => undefined)
	private styles: LoweringStyles = {
		chains: new StyleChains(undefined),
		paragraphStyles: new Map(),
		characterStyles: new Map(),
		lists: { has: () => false, indent: () => undefined },
		conditionalTables: new Set()
	}
	private links: PartLinks = { relationship: () => undefined }
	private document!: XmlDocument
	private fields: FieldFrame[] = []
	// Fields on the stack still in their code (output is held back while any is).
	private codeFields = 0
	// The document's field begins nothing separates or ends (unclosedFields, read when the first field begins), and
	// where on the stack the first one the paragraph being lowered began is (-1: none).
	private unclosed: ReadonlySet<number> | undefined
	private unclosedFrom = -1
	private paragraphs = 0
	private scopes = 0
	// Comments an annotation is written for, and those whose range is written up to here.
	private readonly startedComments = new Set<string>()
	private readonly openComments = new Set<string>()
	// Bookmarks started in the story and not ended yet: the paragraph each start is in, or WAITING.
	private readonly openBookmarks = new Map<string, number>()
	// The names of the story's bookmarks, by id: an end's start may be in blocks lowered before it.
	readonly bookmarkNames = new Map<string, string>()
	// Bookmark and comment range marks after a table's row, before its next one, by row.
	private readonly rowMarks = new Map<number, number[]>()
	// Bookmark marks between blocks (ODF has them in paragraphs only, Part 3 §6.2.1) on their way into a paragraph:
	// those the next one starts with, and the ends the last one takes.
	private waitingMarks = ""
	private waitingStarts: string[] = []
	private trailingEnds = ""
	// The last paragraph lowered before the last table.
	private beforeTable = 0
	// The table being lowered a few rows at a time, its last row, and the last paragraph lowered before it.
	private streamed = { table: -1, lastRow: -1, before: 0 }
	private readonly fonts = { face: (family: string) => family }

	private readonly memos = new Map<string, ByteKeyMap<Memo>>()
	// Cells the tables lowered so far are written with (each row as wide as its table), and the table being lowered's width.
	private cells = 0
	private tableWidth = 0
	// Tables the block being lowered is in; what a lowered block or outermost row costs the conversion's byte budget.
	private tableDepth = 0
	// Bytes a lowering call may make (`budget`), and what the current one has.
	private limit = Number.POSITIVE_INFINITY
	private made = 0
	// Lowering notes, comments, headers or footers: a note referenced in one is written as text there (ODF notes hold
	// no notes, and LibreOffice opens no note in a header or footer).
	private inNotes = false
	// Lowering what may hold headings: a shape and a comment hold paragraphs and lists only (ODF 1.3 Part 3 §10.6.1, §14.1).
	private headings = true
	// The colour a text box's style (a:fontRef) gives its text, RRGGBB.
	private boxColor: string | undefined
	// A page (column) break that ended the last paragraph: a break before the next.
	private pendingBreak: "page" | "column" | undefined
	// The comments the document holds (undefined: not known yet, the comments part is lowered after the notes).
	private comments: Set<string> | undefined
	// Comment range marks met between blocks, rows and cells, by comment, in order: they go at the start of the next
	// paragraph written.
	private pendingComments = new Map<string, readonly CommentMark[]>()
	// Lowering a cell that continues a vertical merge: the emitter writes nothing of it.
	private covered = false
	// Tables of contents among the body's top-level blocks (collected while lowerBlocks runs), and the paragraphs
	// (ParagraphOut.id) one started or ended in.
	private tocEvents: TocEvent[] | undefined
	private tocStart: { readonly paragraph: number; readonly instruction: string } | undefined
	private tocEnd: number | undefined
	// A table of contents' field ended in a table or text box: its index ends after the top-level block holding it.
	private tocEndDeferred = false
	// A table of contents' field is open (one is written at a time).
	private tocInside = false

	// `compute`'s markup for the element's bytes, its counts replayed on each use.
	private memo(kind: string, node: number, compute: () => string): string {
		let memos = this.memos.get(kind)

		if (memos === undefined) {
			memos = new ByteKeyMap<Memo>(MEMO_LIMIT)
			this.memos.set(kind, memos)
		}

		const raw = this.document.raw(node)
		const known = memos.get(raw)

		if (known !== undefined) {
			for (const counted of known.kinds) this.lossy.add(counted)

			return known.markup
		}

		const outer = this.lossy
		const kinds: TextLossyKind[] = []

		this.lossy = {
			add: (counted, count = 1) => {
				for (let k = 0; k < count; k++) kinds.push(counted)

				outer.add(counted, count)
			}
		}

		let markup: string

		try {
			markup = compute()
		} finally {
			this.lossy = outer
		}

		memos.set(raw, { markup, kinds })

		return markup
	}

	constructor(lossy: LossyCounts, ids: LoweredIds, theme: Theme | undefined) {
		this.lossy = lossy
		this.ids = ids
		this.theme = theme
	}

	// What one call (a run of blocks, a notes, header or footer part) may lower, charged as blocks and rows are.
	budget(limit: number): void {
		this.limit = limit
	}

	private spend(bytes: number): void {
		this.made += bytes

		if (this.made > this.limit) throw new TextConversionError("tooLarge", `Lowered markup past ${String(this.limit)} bytes.`)
	}

	// What the converted styles hold, set once they are converted (from the parts `normalize` gave).
	use(styles: LoweringStyles): void {
		this.styles = styles
	}

	// The theme text boxes take their colours from, asked for when one states any.
	useDrawingTheme(theme: () => DrawingTheme): void {
		this.drawingTheme = theme
	}

	// A part (styles, numbering) as the lowered stories have their markup: measures as numbers, language tags as
	// BCP 47, only the prefixes the converter declares.
	normalize(document: XmlDocument): XmlDocument {
		this.reset(document, { relationship: () => undefined })

		return parseXml(
			encodeUtf8(
				this.clean(document.documentElement()).replace(/^<([A-Za-z0-9]+:)?[A-Za-z0-9]+/u, match => `${match} ${LOWERED_NAMESPACES}`)
			)
		)
	}

	private reset(document: XmlDocument, links: PartLinks): void {
		this.made = 0
		this.document = document
		this.links = links
		this.unclosed = undefined
		this.startStory()
		this.startedComments.clear()
		this.openComments.clear()
		this.openBookmarks.clear()
		this.bookmarkNames.clear()
		this.rowMarks.clear()
		this.waitingMarks = ""
		this.waitingStarts = []
		this.trailingEnds = ""
		this.pendingBreak = undefined
		this.tocStart = undefined
		this.tocEnd = undefined
		this.tocEndDeferred = false
		this.tocInside = false
	}

	// Nothing a story (a part, or a note or comment of one) left open goes on into the next.
	private startStory(): void {
		this.fields = []
		this.codeFields = 0
		this.unclosedFrom = -1
		this.pendingComments = new Map()
	}

	// --- Stories ---

	// The body's top-level blocks and its sections: each section's properties and the index (into `blocks`) of its
	// first block. A section ends at a paragraph whose properties hold a w:sectPr, wherever it sits within
	// a top-level block (a content control...): the next top-level block starts the next one.
	openBody(
		document: XmlDocument,
		links: PartLinks
	): { readonly blocks: readonly number[]; readonly sections: readonly LoweredSection[] } {
		this.reset(document, links)
		this.comments ??= new Set()

		const body = this.child(document.documentElement(), "body")
		const blocks: number[] = []
		const sections: LoweredSection[] = []
		let first = 0
		let final = ""

		for (let node = body < 0 ? -1 : document.firstChildElement(body); node >= 0; node = document.nextSiblingElement(node)) {
			if (document.localName(node) === "sectPr") {
				final = this.clean(node)

				continue
			}

			blocks.push(node)

			const ends = this.sectionEnds(node)

			if (ends !== undefined) {
				sections.push({ sectPr: ends, first })
				first = blocks.length
			}
		}

		sections.push({ sectPr: final, first })

		return { blocks, sections }
	}

	// The last section properties a block's paragraphs end a section with (not looking into tables).
	private sectionEnds(node: number): string | undefined {
		const document = this.document
		const local = document.localName(node)

		if (local === "p") {
			const pPr = this.child(node, "pPr")
			const sectPr = pPr < 0 ? -1 : this.child(pPr, "sectPr")

			return sectPr < 0 ? undefined : this.clean(sectPr)
		}

		if (local === "tbl") return undefined

		let found: string | undefined

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			found = this.sectionEnds(child) ?? found

		return found
	}

	// Top-level blocks of the body lowered, as one document; `firsts`: per block, the index of the first lowered block
	// it became (-1: none).
	// `last`: the body's last run (a page break ending its last paragraph starts an empty page).
	// `tocs`: where tables of contents start and end among the lowered blocks.
	lowerBlocks(
		nodes: readonly number[],
		last: boolean
	): { readonly xml: string; readonly firsts: readonly number[]; readonly tocs: readonly TocEvent[] } {
		this.made = 0

		const blocks: string[] = []
		const firsts: number[] = []
		const tocs: TocEvent[] = []

		this.tocEvents = tocs

		try {
			for (const node of nodes) {
				const before = blocks.length

				this.block(node, blocks, () => undefined)
				firsts.push(blocks.length > before ? before : -1)

				if (this.tocEndDeferred) {
					tocs.push({ kind: "end", at: blocks.length })
					this.tocEndDeferred = false
				}
			}
		} finally {
			this.tocEvents = undefined
		}

		this.settleEnds(blocks)

		if (last) {
			this.endComments(blocks)
			appendAll(blocks, this.flushBreak())
			this.closeMarks(blocks)
		}

		return { xml: `<w:document ${LOWERED_NAMESPACES}><w:body>${blocks.join("")}</w:body></w:document>`, firsts, tocs }
	}

	private flushBreak(): string[] {
		const kind = this.pendingBreak

		this.pendingBreak = undefined

		return kind === undefined ? [] : [`<w:p><w:pPr>${this.breakBefore("", kind)}</w:pPr></w:p>`]
	}

	// A header's or footer's blocks (its tracked changes are recorded in it).
	story(document: XmlDocument, links: PartLinks, root: "hdr" | "ftr"): string {
		this.reset(document, links)
		this.inNotes = true

		const blocks: string[] = []

		try {
			for (let node = document.firstChildElement(document.documentElement()); node >= 0; node = document.nextSiblingElement(node))
				this.block(node, blocks, () => this.lossy.add("sectionLayout"))

			this.closeMarks(blocks)
			this.endComments(blocks)
		} finally {
			this.inNotes = false
		}

		return `<w:${root} ${LOWERED_NAMESPACES}>${blocks.join("")}</w:${root}>`
	}

	// The notes or comments part: each note's (comment's) blocks under its own element.
	notes(document: XmlDocument, links: PartLinks, kind: "footnotes" | "endnotes" | "comments"): string {
		this.reset(document, links)
		this.inNotes = true
		this.headings = kind !== "comments"

		try {
			return this.notesOf(document, kind)
		} finally {
			this.inNotes = false
			this.headings = true
		}
	}

	private notesOf(document: XmlDocument, kind: "footnotes" | "endnotes" | "comments"): string {
		const item = kind === "footnotes" ? "footnote" : kind === "endnotes" ? "endnote" : "comment"
		const comments = kind === "comments" ? (this.comments = new Set<string>()) : undefined
		let out = ""

		for (let node = document.firstChildElement(document.documentElement()); node >= 0; node = document.nextSiblingElement(node)) {
			if (document.localName(node) !== item) continue

			const type = document.attribute(node, "w:type")

			// Separators are page furniture ODF has no form for (its note separator is the page style's line).
			if (type === "separator" || type === "continuationSeparator" || type === "continuationNotice") continue

			const blocks: string[] = []

			this.startStory()

			for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
				this.block(child, blocks, () => undefined)

			this.closeMarks(blocks)
			this.openBookmarks.clear()
			this.endComments(blocks)
			out += `<w:${item}${this.attributes(node)}>${blocks.join("")}</w:${item}>`
			comments?.add(document.attribute(node, "w:id") ?? "")
		}

		return `<w:${kind} ${LOWERED_NAMESPACES}>${out}</w:${kind}>`
	}

	// --- Blocks ---

	private block(node: number, out: string[], sectionEnd: (sectPr: string) => void): void {
		const from = out.length

		this.lowerBlock(node, out, sectionEnd)

		// A table's rows are charged as they are lowered.
		if (this.tableDepth === 0 && this.document.localName(node) !== "tbl")
			for (let k = from; k < out.length; k++) this.spend(out[k]?.length ?? 0)
	}

	private lowerBlock(node: number, out: string[], sectionEnd: (sectPr: string) => void): void {
		const document = this.document
		const local = document.localName(node)

		if (!isMark(local)) this.settleEnds(out)

		if (document.prefix(node) !== "w") {
			if (document.localName(node) === "AlternateContent") {
				const branch = this.alternate(node)

				if (branch >= 0)
					for (let child = document.firstChildElement(branch); child >= 0; child = document.nextSiblingElement(child))
						this.block(child, out, sectionEnd)
			} else if (document.textContent(node).trim() !== "") {
				this.lossy.add("unknownElement")
				out.push(`<w:p><w:r><w:t xml:space="preserve">${escapeText(document.textContent(node))}</w:t></w:r></w:p>`)
			}

			return
		}

		switch (local) {
			case "p":
				this.paragraph(node, out, sectionEnd)
				break
			case "tbl": {
				const before = this.paragraphs

				// A table cannot start a page here: an empty paragraph does, before it.
				if (this.pendingBreak !== undefined) out.push(`<w:p><w:pPr>${this.breakBefore("", this.pendingBreak)}</w:pPr></w:p>`)

				this.pendingBreak = undefined
				out.push(this.table(node))
				this.beforeTable = before
				break
			}
			case "sdt": {
				this.lossy.add("contentControl")

				const content = this.child(node, "sdtContent")

				if (content >= 0)
					for (let child = document.firstChildElement(content); child >= 0; child = document.nextSiblingElement(child))
						this.block(child, out, sectionEnd)

				break
			}
			case "customXml":
				for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
					if (document.localName(child) !== "customXmlPr") this.block(child, out, sectionEnd)

				break
			case "ins":
			case "del":
			case "moveFrom":
			case "moveTo":
				// Block-level revisions hold whole paragraphs or tables: their content as it shows.
				this.lossy.add("trackedChange")

				if (local === "ins" || local === "moveTo")
					for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
						this.block(child, out, sectionEnd)
				else if (document.textContent(node).trim() !== "") appendAll(out, this.deletedBlocks(node))

				break
			case "altChunk":
				this.lossy.add("altChunk")
				break
			case "permStart":
				this.lossy.add("documentProtection")
				break
			case "sectPr":
			case "proofErr":
			case "permEnd":
				break
			case "bookmarkStart":
			case "bookmarkEnd":
			case "commentRangeStart":
			case "commentRangeEnd":
				this.mark(node, out)
				break
			default:
				if (document.textContent(node).trim() !== "") {
					this.lossy.add("unknownElement")
					out.push(`<w:p><w:r><w:t xml:space="preserve">${escapeText(document.textContent(node))}</w:t></w:r></w:p>`)
				}
		}
	}

	// A mark (isMark) between blocks, rows or cells, `out` those before it.
	private mark(node: number, out: readonly string[]): void {
		if (isBookmark(this.document.localName(node))) this.blockMark(node, out)
		else this.commentMark(node)
	}

	// A bookmark's start or end between blocks (rows, cells), `out` those before it. A start goes to the start of the
	// next paragraph, an end to the end of the paragraph before it: a table's last one only when the bookmark starts in
	// that table (LibreOffice drops one that starts outside the table it ends in). Without such a paragraph, or while
	// its start waits, an end goes to the next paragraph too. An end with no start before it marks nothing.
	private blockMark(node: number, out: readonly string[]): void {
		const id = this.document.attribute(node, "w:id") ?? ""
		const markup = this.clean(node)

		if (this.tableDepth === 0) this.spend(markup.length)

		if (this.document.localName(node) === "bookmarkStart") {
			this.openBookmarks.set(id, WAITING)
			this.bookmarkNames.set(id, this.document.attribute(node, "w:name") ?? "")
			this.waitingStarts.push(id)
			this.waitingMarks += markup

			return
		}

		const start = this.openBookmarks.get(id)

		if (start === undefined) return

		this.openBookmarks.delete(id)

		const before = this.covered ? undefined : out.findLast(block => block !== "")

		if (start === WAITING || before === undefined || (before.endsWith("</w:tbl>") && start <= this.beforeTable))
			this.waitingMarks += markup
		else this.trailingEnds += markup
	}

	// The marks waiting for the paragraph being lowered.
	private takeMarks(): string {
		if (this.waitingMarks === "" || this.covered) return ""

		const marks = this.waitingMarks

		for (const id of this.waitingStarts) if (this.openBookmarks.get(id) === WAITING) this.openBookmarks.set(id, this.paragraphs)

		this.waitingMarks = ""
		this.waitingStarts = []

		return marks
	}

	// The ends collected after the last of `out`, put into its last paragraph that is written.
	private settleEnds(out: string[]): void {
		if (this.trailingEnds === "") return

		const ends = this.trailingEnds

		this.trailingEnds = ""

		for (let k = out.length - 1; k >= 0; k--) {
			const block = out[k] ?? ""

			for (let at = block.lastIndexOf(PARAGRAPH_END); at >= 0;) {
				const cell = continuedAround(block, at)

				if (cell < 0) {
					out[k] = `${block.slice(0, at)}${ends}${block.slice(at)}`

					return
				}

				at = cell === 0 ? -1 : block.lastIndexOf(PARAGRAPH_END, cell - 1)
			}
		}

		this.waitingMarks = ends + this.waitingMarks
	}

	// The end of a story, cell, note or text box: no paragraph follows for the marks still waiting. The last one takes
	// them; after a table, an empty one (which Word has there anyway).
	private closeMarks(out: string[]): void {
		this.settleEnds(out)
		this.endWith(this.takeMarks(), out)
	}

	// `marks` at the end of the last of `out`, in a paragraph of their own after a table.
	private endWith(marks: string, out: string[]): void {
		if (marks === "") return

		const last = out.at(-1) ?? ""

		if (last.endsWith(PARAGRAPH_END)) out[out.length - 1] = `${last.slice(0, -PARAGRAPH_END.length)}${marks}${PARAGRAPH_END}`
		else out.push(`<w:p>${marks}${PARAGRAPH_END}`)
	}

	// Whether the document holds a comment: the emitter refuses a mark of one it does not hold.
	private hasComment(id: string): boolean {
		return this.comments?.has(id) ?? true
	}

	// A comment range's start or end, in a paragraph (`state`) or between blocks. Only what opens or closes the range is
	// written, and a held start whose end comes first holds no paragraph: the comment's reference marks a point.
	private commentMark(node: number, state?: ParagraphOut): void {
		const id = this.document.attribute(node, "w:id") ?? ""
		const start = this.document.localName(node) === "commentRangeStart"
		const held = this.pendingComments.get(id) ?? []
		const open = held.length === 0 ? this.openComments.has(id) : held.at(-1) === "Start"

		if (open === start || !this.hasComment(id)) return

		const marks: readonly CommentMark[] = start ? [...held, "Start"] : held.length > 0 ? held.slice(0, -1) : ["End"]

		this.pendingComments.delete(id)

		if (marks.length === 0) return
		if (state === undefined || this.covered) this.pendingComments.set(id, marks)
		else this.commentMarks(id, marks, state)
	}

	// Comment ranges a story ends after its last paragraph end in it: in one of their own after a table.
	private endComments(blocks: string[]): void {
		const state = { out: "" }

		for (const [id, marks] of this.pendingComments) if (marks[0] === "End") this.commentMarks(id, ["End"], state)

		this.pendingComments.clear()

		if (state.out !== "") this.spend(state.out.length)

		this.endWith(state.out, blocks)
	}

	private commentMarks(id: string, marks: readonly CommentMark[], state: { out: string }): void {
		for (const mark of marks) {
			if (mark === "Start") {
				this.startedComments.add(id)
				this.openComments.add(id)
			} else this.openComments.delete(id)

			state.out += `<w:commentRange${mark} w:id="${escapeAttribute(id)}"/>`
		}
	}

	// Paragraphs a block-level deletion held, as tracked deletions of their text.
	private deletedBlocks(node: number): string[] {
		const document = this.document
		const blocks: string[] = []

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const text = document.textContent(child)

			if (text.trim() === "") continue

			blocks.push(
				`<w:p><w:del${this.attributes(node)}><w:r><w:delText xml:space="preserve">${escapeText(text)}</w:delText></w:r></w:del></w:p>`
			)
		}

		return blocks
	}

	private paragraph(node: number, out: string[], sectionEnd: (sectPr: string) => void): void {
		const document = this.document
		const pPr = this.child(node, "pPr")
		const sectPr = pPr < 0 ? -1 : this.child(pPr, "sectPr")
		const state: ParagraphOut = { out: "", depth: 0, splits: [], after: [], id: ++this.paragraphs, scope: ++this.scopes }
		const first = out.length

		state.out = this.takeMarks()

		if (this.boxColor !== undefined) {
			const styleId = document.attribute(this.child(pPr, "pStyle"), "w:val")

			if (!this.styles.chains.paragraph(styleId).rPr.has("color")) state.color = this.boxColor
		}

		if (this.pendingComments.size > 0 && !this.suppressed() && !this.covered) {
			for (const [id, marks] of this.pendingComments) this.commentMarks(id, marks, state)

			this.pendingComments.clear()
		}

		this.inline(node, state)
		this.endUnclosed()

		// The paragraph mark's run properties (w:pPr/w:rPr) format the mark itself: they show in an empty paragraph only
		// (ODF has no mark; the emitter gives them to the paragraph's text).
		const empty = !/<w:(?:t|tab|br|cr|drawing|sym|footnoteReference|endnoteReference)\b/u.test(state.out)
		const properties = this.displayAligned(
			pPr < 0 ? "" : this.memo(`${empty ? "p" : "q"}${this.headings ? "h" : ""}`, pPr, () => this.paragraphProperties(pPr, empty)),
			state
		)

		// Pieces between page (column) breaks, as LibreOffice reads them: a break before anything visible is a break
		// before the paragraph; one after everything visible, a break before the next paragraph. A piece after a break
		// continues the paragraph on a new page, not numbered again and no heading of its own.
		const continued =
			state.splits.length === 0
				? ""
				: properties
						.replace(/<w:numPr>[\s\S]*?<\/w:numPr>|<w:numPr\/>/u, '<w:numPr><w:numId w:val="0"/></w:numPr>')
						.replace(OUTLINE_LEVEL, "")
		const pieces: { markup: string; kind: "page" | "column" | undefined; properties: string }[] = []
		let from = 0
		let kind = this.pendingBreak

		this.pendingBreak = undefined

		for (const split of state.splits) {
			pieces.push({ markup: state.out.slice(from, split.at), kind, properties: pieces.length === 0 ? properties : continued })
			from = split.at
			kind = split.kind
		}

		pieces.push({ markup: state.out.slice(from), kind, properties: pieces.length === 0 ? properties : continued })

		while (pieces.length > 1 && !VISIBLE.test(pieces[0]?.markup ?? "")) {
			const [first, second] = pieces as [(typeof pieces)[number], (typeof pieces)[number]]

			pieces.splice(0, 2, { markup: first.markup + second.markup, kind: second.kind ?? first.kind, properties: first.properties })
		}

		while (pieces.length > 1 && !VISIBLE.test(pieces.at(-1)?.markup ?? "")) {
			const last = pieces.pop()
			const before = pieces.at(-1)

			if (last === undefined || before === undefined) break

			before.markup += last.markup
			this.pendingBreak = last.kind
		}

		for (const piece of pieces) {
			const head = piece.kind === undefined ? piece.properties : this.breakBefore(piece.properties, piece.kind)

			out.push(`<w:p>${head === "" ? "" : `<w:pPr>${head}</w:pPr>`}${piece.markup}</w:p>`)
		}

		appendAll(out, state.after)

		if (this.tocStart?.paragraph === state.id) {
			this.tocEvents?.push({ kind: "start", at: first, instruction: this.tocStart.instruction })
			this.tocStart = undefined
		}

		if (this.tocEnd === state.id) {
			this.tocEvents?.push({ kind: "end", at: out.length })
			this.tocEnd = undefined
		}

		if (sectPr >= 0) sectionEnd(this.clean(sectPr))
	}

	private breakBefore(properties: string, kind: "page" | "column"): string {
		const without = properties.replace(PAGE_BREAK_BEFORE, "")

		// A column break has no form in the emitter's properties (fo:break-before="column" is not one of them).
		if (kind === "column") {
			this.lossy.add("paragraphFormat")

			return without
		}

		// pageBreakBefore sits after pStyle, keepNext and keepLines (CT_PPr order).
		const match = BREAK_BEFORE_HEAD.exec(without)
		const head = match?.[0] ?? ""

		return `${head}<w:pageBreakBefore/>${without.slice(head.length)}`
	}

	// --- Properties ---

	private paragraphProperties(pPr: number, mark = true): string {
		const document = this.document
		let props: Props | undefined
		let out = ""
		let styleId: string | undefined
		let numbering = -1

		for (let child = document.firstChildElement(pPr); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (document.prefix(child) !== "w") continue
			if (local === "sectPr") continue
			if (local === "pPrChange") {
				this.lossy.add("trackedChange")

				continue
			}

			if (local === "rPr") {
				const markup = mark ? this.memo("m", child, () => this.runProperties(child, true)) : ""

				if (markup !== "") out += `<w:rPr>${markup}</w:rPr>`

				continue
			}

			if (local === "pStyle") {
				// A style the document does not define is its default paragraph style.
				const id = document.attribute(child, "w:val") ?? ""

				if (this.styles.paragraphStyles.has(id)) {
					styleId = id
					out += this.clean(child)
				}

				continue
			}

			if (local === "numPr") {
				numbering = child

				continue
			}

			if (PARAGRAPH_OWN.has(local)) {
				out += this.clean(child)

				continue
			}

			if (SILENT.has(local)) continue

			if (EAST_ASIAN.has(local)) {
				// East Asian line breaking and spacing (w:autoSpaceDE, w:autoSpaceDN, w:kinsoku, w:wordWrap, w:overflowPunct,
				// w:topLinePunct): on by default, which ODF shows as it is; off has no form the writer gives.
				if (OFF.has(document.attribute(child, "w:val") ?? "true")) this.lossy.add("eastAsianTypography")

				continue
			}

			if (local === "spacing" || local === "ind") {
				const markup = this.measured(child)

				if (markup !== undefined) {
					out += markup

					continue
				}
			}

			if (local === "pBdr" && document.firstChildElement(child) < 0) continue

			props ??= readAll(document, pPr)

			const value = props.get(local)

			if (value !== undefined && paragraphAttributes(local, value, { tabsRelativeToIndent: true, marginLeft: 0 }) !== undefined)
				out += this.clean(child)
			else this.lossy.add("paragraphFormat")
		}

		out = this.numbered(styleId, out, numbering)

		// The outline level a style gives, as the paragraph's own (the emitter writes a heading, text:h, from it).
		if (!this.headings) out = out.replace(OUTLINE_LEVEL, "")
		else if (!OUTLINE_LEVEL.test(out)) {
			const level = this.styles.chains.paragraph(styleId).pPr.get("outlineLvl")?.attributes.get("val") ?? ""

			if (/^[0-8]$/u.test(level)) out += `<w:outlineLvl w:val="${level}"/>`
		}

		// A numbered paragraph with an outline level: written as the list item it is (a heading, text:h, in a list does
		// not show the list's label in LibreOffice); its outline level is not kept.
		if (/<w:outlineLvl\b/u.test(out) && /<w:numPr>(?![\s\S]*?<w:numId w:val="0"\/>)/u.test(out)) {
			this.lossy.add("paragraphFormat")
			out = out.replace(OUTLINE_LEVEL, "")
		}

		return out
	}

	// A paragraph holding display equations and nothing else visible takes their alignment (Word aligns a display
	// equation by its m:jc, not by the paragraph's w:jc); beside other content, an alignment the paragraph does not
	// have is counted.
	private displayAligned(properties: string, state: ParagraphOut): string {
		const align = state.displayAlign

		if (align === undefined) return properties

		const own = JUSTIFICATION.exec(properties)
		const current = own === null ? "left" : (/w:val="([^"]*)"/u.exec(own[0])?.[1] ?? "left")

		if (VISIBLE.test(state.out.replace(DISPLAY_FORMULA_RUNS, ""))) {
			if ((current === "start" ? "left" : current === "end" ? "right" : current) !== align) this.lossy.add("math")

			return properties
		}

		const jc = `<w:jc w:val="${align}"/>`

		return own === null ? `${properties}${jc}` : properties.replace(JUSTIFICATION, jc)
	}

	// Spacing and indents in twips (w:spacing, w:ind). Their East Asian forms in lines and characters (used
	// with a document grid) give way to the twips Word writes beside them; automatic spacing (an HTML paragraph's)
	// is 14 pt before and after, as LibreOffice 7.5 imports it. Undefined: written as it is.
	private measured(node: number): string | undefined {
		const document = this.document
		const local = document.localName(node)
		const attributes = document.attributes(node)
		const lines =
			local === "spacing"
				? ["beforeLines", "afterLines"]
				: ["leftChars", "rightChars", "firstLineChars", "hangingChars", "startChars", "endChars"]
		const automatic = local === "spacing" ? ["beforeAutospacing", "afterAutospacing"] : []

		if (!attributes.some(attribute => lines.includes(attribute.name.slice(2)) || automatic.includes(attribute.name.slice(2))))
			return undefined

		const kept = new Map<string, string>()

		for (const attribute of attributes) {
			const name = attribute.name.slice(2)

			if (!attribute.name.startsWith("w:") || lines.includes(name) || automatic.includes(name)) continue

			kept.set(attribute.name, valueOf(local, attribute.name, attribute.value) ?? attribute.value)
		}

		for (const name of lines) {
			const value = document.attribute(node, `w:${name}`)
			const twips = name.replace(/Lines$|Chars$/u, "")

			// Only a line or character count: its twips unknown without the grid.
			if (value !== undefined && Number(value) !== 0 && !kept.has(`w:${twips}`)) this.lossy.add("paragraphFormat")
		}

		for (const [name, side] of [
			["beforeAutospacing", "before"],
			["afterAutospacing", "after"]
		] as const) {
			if (!OFF.has(document.attribute(node, `w:${name}`) ?? "0")) {
				kept.set(`w:${side}`, "280")
				this.lossy.add("paragraphFormat")
			}
		}

		return `<w:${local}${[...kept].map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("")}/>`
	}

	// Properties `out` of a paragraph with its numbering, its own (`direct`, a w:numPr) or its style's as its own (the
	// emitter writes a paragraph's lists from its own properties): the list or the level its own leaves out is its
	// style's. With a list the style gives, the indents the style states over the list level's, which a numbering of
	// its own would put under them.
	private numbered(styleId: string | undefined, out: string, direct: number): string {
		const { chains, lists } = this.styles
		const document = this.document
		const numPr = chains.paragraph(styleId).pPr.get("numPr")

		if (numPr === undefined && direct < 0) return out

		const directId = document.attribute(this.child(direct, "numId"), "w:val")
		const numId = directId ?? /<numId val="([^"]*)"/u.exec(numPr?.children ?? "")?.[1]
		const ilvl =
			document.attribute(this.child(direct, "ilvl"), "w:val") ?? /<ilvl val="([^"]*)"/u.exec(numPr?.children ?? "")?.[1] ?? "0"

		// Numbering the document does not define numbers nothing.
		if (numId === undefined || numId === "0" || !lists.has(numId)) return `${out}<w:numPr><w:numId w:val="0"/></w:numPr>`

		const indent = directId === undefined ? chains.numberedIndent(styleId, lists.indent(numId, Number(ilvl))) : undefined
		let properties = out

		if (indent !== undefined) {
			const own = INDENT.exec(out)?.[0] ?? ""
			const attributes = new Map(indent.attributes)

			for (const [, name = "", value = ""] of own.matchAll(/ w:([A-Za-z]+)="([^"]*)"/gu)) {
				if (name === "hanging") attributes.set("firstLine", String(-Number(value)))
				else if (name !== "firstLine" || !own.includes(" w:hanging=")) attributes.set(INDENT_SIDES[name] ?? name, value)
			}

			const firstLine = Number(attributes.get("firstLine") ?? "0")

			if (firstLine < 0) attributes.delete("firstLine")

			const markup = `<w:ind${[...attributes].map(([name, value]) => ` w:${name}="${escapeAttribute(value)}"`).join("")}${firstLine < 0 ? ` w:hanging="${String(-firstLine)}"` : ""}/>`

			properties = own === "" ? `${out}${markup}` : out.replace(own, () => markup)
		}

		return `${properties}<w:numPr><w:ilvl w:val="${escapeAttribute(ilvl)}"/><w:numId w:val="${escapeAttribute(numId)}"/></w:numPr>`
	}

	private runProperties(rPr: number, mark = false): string {
		const document = this.document
		let props: Props | undefined
		let out = ""
		// Highlighting as a background colour (ODF has one text background, fo:background-color), over any shading.
		const highlight = HIGHLIGHTS[document.attribute(this.child(rPr, "highlight"), "w:val") ?? ""]

		for (let child = document.firstChildElement(rPr); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (document.prefix(child) !== "w") continue

			if (mark && MARK_REVISIONS.has(local)) {
				this.lossy.add("trackedChange")

				continue
			}

			if (local === "rPrChange") {
				this.lossy.add("trackedChange")

				continue
			}

			if (local === "rStyle") {
				if (this.styles.characterStyles.has(document.attribute(child, "w:val") ?? "")) out += this.clean(child)

				continue
			}

			if (local === "highlight" || (local === "shd" && highlight !== undefined)) continue

			if (local === "rFonts") {
				const fonts = this.fontsOf(child)

				if (fonts !== "") out += fonts

				continue
			}

			if (SILENT.has(local)) continue

			props ??= readAll(document, rPr)

			const value = props.get(local)

			if (value !== undefined && runAttributes(local, value, this.fonts, 12) !== undefined) out += this.clean(child)
			else this.lossy.add("runFormat")
		}

		if (highlight !== undefined) out += `<w:shd w:val="clear" w:color="auto" w:fill="${highlight}"/>`

		return out
	}

	// w:rFonts with theme fonts resolved to the families the theme names.
	private fontsOf(node: number): string {
		const document = this.document
		const attributes: [string, string][] = []
		const theme = (value: string | undefined, script: "latin" | "eastAsia" | "cs"): string | undefined => {
			if (value === undefined || this.theme === undefined) return undefined

			const scheme = value.startsWith("major") ? this.theme.major : this.theme.minor
			const family = value.endsWith("EastAsia") ? scheme.eastAsia : value.endsWith("Bidi") ? scheme.cs : scheme[script]

			return family === "" ? undefined : family
		}

		for (const [name, themed, script] of [
			["ascii", "asciiTheme", "latin"],
			["hAnsi", "hAnsiTheme", "latin"],
			["eastAsia", "eastAsiaTheme", "eastAsia"],
			["cs", "cstheme", "cs"]
		] as const) {
			const fromTheme = theme(document.attribute(node, `w:${themed}`), script)
			const value = fromTheme ?? document.attribute(node, `w:${name}`)

			if (fromTheme !== undefined) this.lossy.add("theme")
			if (value !== undefined) attributes.push([`w:${name}`, value])
		}

		return attributes.length === 0
			? ""
			: `<w:rFonts${attributes.map(([name, value]) => ` ${name}="${escapeAttribute(value)}"`).join("")}/>`
	}

	// --- Inline content ---

	private inline(container: number, state: ParagraphOut): void {
		const document = this.document

		for (let node = document.firstChildElement(container); node >= 0; node = document.nextSiblingElement(node)) {
			const local = document.localName(node)
			const prefix = document.prefix(node)

			if (prefix === "m") {
				this.math(node, state)

				continue
			}

			if (prefix !== "w") {
				if (local === "AlternateContent") {
					const branch = this.alternate(node)

					if (branch >= 0) this.inline(branch, state)
				} else if (document.textContent(node).trim() !== "") {
					this.lossy.add("unknownElement")
					this.text(document.textContent(node), state)
				}

				continue
			}

			switch (local) {
				case "pPr":
					break
				case "r":
					this.run(node, state)
					break
				case "hyperlink":
					this.hyperlink(node, state)
					break
				case "fldSimple":
					this.simpleField(node, state)
					break
				case "ins":
				case "moveTo":
				case "del":
				case "moveFrom":
					this.change(node, local === "ins" || local === "moveTo" ? "ins" : "del", local.startsWith("move"), state)
					break
				case "sdt": {
					this.lossy.add("contentControl")

					const content = this.child(node, "sdtContent")

					if (content >= 0) this.inline(content, state)

					break
				}
				case "dir":
				case "bdo":
					// Their text's direction (embedding, override) has no ODF form: the text is kept in its own order.
					this.lossy.add("runFormat")
					this.inline(node, state)
					break
				case "smartTag":
				case "customXml":
					this.inline(node, state)
					break
				case "bookmarkStart":
				case "bookmarkEnd":
					if (this.suppressed()) break

					// In a cell that is not written: for the next paragraph that is.
					if (this.covered) {
						this.blockMark(node, [])
						break
					}

					if (local === "bookmarkStart") {
						const id = document.attribute(node, "w:id") ?? ""

						this.bookmarkNames.set(id, document.attribute(node, "w:name") ?? "")
						this.openBookmarks.set(id, state.id)
					} else this.openBookmarks.delete(document.attribute(node, "w:id") ?? "")

					state.out += this.clean(node)
					break
				case "commentRangeStart":
				case "commentRangeEnd":
					this.commentMark(node, state)
					break
				case "subDoc":
					this.lossy.add("subDocument")
					break
				case "permStart":
					// A range a restriction leaves editable: an OpenDocument text has no such range.
					this.lossy.add("documentProtection")
					break
				default:
					if (!DROPPED_INLINE.has(local) && !UNWRAPPED.has(local) && document.textContent(node).trim() !== "") {
						this.lossy.add("unknownElement")
						this.text(document.textContent(node), state)
					} else if (UNWRAPPED.has(local)) this.inline(node, state)
			}
		}
	}

	// Whether output is held back: inside a field's code.
	private suppressed(): boolean {
		return this.codeFields > 0
	}

	private hyperlink(node: number, state: ParagraphOut): void {
		const document = this.document
		const id = document.attribute(node, "r:id")
		const anchor = document.attribute(node, "w:anchor")
		const relationship = id === undefined ? undefined : this.links.relationship(id)
		let target: string | undefined

		// The anchor names a place in the target (ECMA-376 Part 1 §17.16.22): its fragment.
		if (relationship !== undefined && relationship.external)
			target = anchor === undefined ? relationship.target : `${relationship.target}#${uriFragment(anchor)}`
		else if (anchor !== undefined) target = `#${uriFragment(anchor)}`

		const linked = target === undefined || this.suppressed() ? undefined : this.linkId(target)

		if (linked === undefined) {
			this.inline(node, state)

			return
		}

		state.out += `<w:hyperlink r:id="${linked}">`
		this.within(node, state)
		state.out += "</w:hyperlink>"
	}

	private change(node: number, kind: "ins" | "del", moved: boolean, state: ParagraphOut): void {
		if (moved) this.lossy.add("trackedChange")

		state.out += `<w:${kind}${this.attributes(node, ["w:author", "w:date", "w:id"])}>`
		this.within(node, state)
		state.out += `</w:${kind}>`
	}

	// An element's content lowered inside the element the caller opened: a scope of its own, one level deeper.
	private within(node: number, state: ParagraphOut): void {
		const scope = state.scope

		state.scope = ++this.scopes
		state.depth++
		this.inline(node, state)
		state.depth--
		state.scope = scope
	}

	// A simple field: PAGE and NUMPAGES as such, HYPERLINK as a hyperlink, any other as its result.
	private simpleField(node: number, state: ParagraphOut): void {
		const instruction = this.document.attribute(node, "w:instr") ?? ""
		const code = fieldCode(instruction)

		// A field ODF has a field for (odtFields.ts), its result its text.
		if (code === "PAGE" || code === "NUMPAGES" || odfFieldKept(instruction)) {
			const at = state.out.length

			this.within(node, state)
			this.leafField(instruction, at, state)

			return
		}

		const target = code === "HYPERLINK" ? hyperlinkTarget(instruction) : undefined
		const id = target === undefined ? undefined : this.linkId(target)

		if (id !== undefined) {
			state.out += `<w:hyperlink r:id="${id}">`
			this.within(node, state)
			state.out += "</w:hyperlink>"

			return
		}

		this.lossy.add("field")
		this.inline(node, state)
	}

	// What is written from `at` on as the result of a field the emitter writes as one element.
	private leafField(instruction: string, at: number, state: ParagraphOut): void {
		const code = fieldCode(instruction)
		const written = code === "PAGE" || code === "NUMPAGES" ? code : instruction.trim()

		state.out =
			state.out.slice(0, at) +
			textOnly(state.out.slice(at), result => `<w:fldSimple w:instr="${escapeAttribute(` ${written} `)}">${result}</w:fldSimple>`)
	}

	private run(node: number, state: ParagraphOut): void {
		const document = this.document
		const rPrNode = this.child(node, "rPr")
		let rPr = rPrNode < 0 ? "" : this.memo("r", rPrNode, () => this.runProperties(rPrNode))

		if (
			state.color !== undefined &&
			!/<w:color\b/u.test(rPr) &&
			!this.styles.chains.character(document.attribute(this.child(rPrNode, "rStyle"), "w:val")).has("color")
		)
			rPr += `<w:color w:val="${state.color}"/>`

		const open = `<w:r>${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}`
		let content = ""
		const flush = (): void => {
			if (content !== "") state.out += `${open}${content}</w:r>`
			content = ""
		}

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "fldChar") {
				flush()
				this.fieldChar(child, state)

				continue
			}

			if (local === "instrText") {
				const field = this.fields.at(-1)

				if (field !== undefined && field.phase === "code") field.code += document.textContent(child)

				continue
			}

			if (local === "delInstrText") {
				const field = this.fields.at(-1)

				if (field !== undefined && field.phase === "code") field.deletedCode += document.textContent(child)

				continue
			}

			if (this.suppressed()) continue

			switch (local) {
				case "rPr":
				case "lastRenderedPageBreak":
				case "separator":
				case "continuationSeparator":
					break
				case "t":
				case "delText":
					content += `<w:${local} xml:space="preserve">${escapeText(document.textContent(child))}</w:${local}>`
					break
				case "tab":
				case "ptab":
					content += "<w:tab/>"
					break
				case "br": {
					const type = document.attribute(child, "w:type")

					if (type === "page" || type === "column") {
						if (state.depth === 0) {
							flush()
							state.splits.push({ at: state.out.length, kind: type })
						} else this.lossy.add("paragraphFormat")
					} else content += "<w:br/>"

					break
				}
				case "cr":
				case "softHyphen":
				case "noBreakHyphen":
				case "footnoteRef":
				case "endnoteRef":
				case "annotationRef":
					content += `<w:${local}/>`
					break
				case "footnoteReference":
				case "endnoteReference":
					if (this.inNotes) this.lossy.add("nestedNote")

					content += this.clean(child)
					break
				case "commentReference": {
					const id = document.attribute(child, "w:id") ?? ""

					if (!this.hasComment(id) || this.covered) break

					// A comment with no range: a point comment where its mark is.
					if (!this.startedComments.has(id)) {
						flush()
						this.pendingComments.delete(id)
						state.out += `<w:commentRangeStart w:id="${escapeAttribute(id)}"/>`
						this.startedComments.add(id)
					}

					content += this.clean(child)
					break
				}
				case "sym": {
					// A symbol (w:sym): its character in its font; a symbol font's (Symbol, Wingdings...) as the Unicode
					// character that font draws, in the run's own font.
					const char = Number.parseInt(document.attribute(child, "w:char") ?? "", 16)
					const font = document.attribute(child, "w:font")

					if (!Number.isFinite(char) || char <= 0 || char > 0x10ffff) break

					flush()

					const table = font === undefined ? undefined : symbolTable(font)
					const mapped = table === undefined ? 0 : symbolToUnicode(table, char)
					const symbolProps =
						font === undefined || mapped !== 0
							? rPr
							: `${rPr.replace(RUN_FONTS, "")}<w:rFonts w:ascii="${escapeAttribute(font)}" w:hAnsi="${escapeAttribute(font)}"/>`

					state.out += `<w:r>${symbolProps === "" ? "" : `<w:rPr>${sortedRun(symbolProps)}</w:rPr>`}<w:t xml:space="preserve">${escapeText(String.fromCodePoint(mapped === 0 ? char : mapped))}</w:t></w:r>`
					break
				}
				case "drawing":
					flush()
					this.drawing(child, open, state)
					break
				case "pict":
				case "object":
					flush()
					this.vml(child, open, state)
					break
				case "ruby": {
					// Its text and guide text, as text:ruby (Part 3 §6.4), each lowered as runs; its alignment and sizes
					// (w:rubyPr) are not kept.
					this.lossy.add("runFormat")
					flush()

					const piece = (local: string): string => {
						const container = this.child(child, local)
						const inner: ParagraphOut = {
							out: "",
							depth: state.depth + 1,
							splits: [],
							after: state.after,
							id: state.id,
							scope: ++this.scopes,
							color: state.color
						}

						if (container >= 0) this.inline(container, inner)

						return inner.out
					}

					state.out += textOnly(
						piece("rt"),
						guide => `${open}<w:ruby><w:rt>${guide}</w:rt><w:rubyBase>${piece("rubyBase")}</w:rubyBase></w:ruby></w:r>`
					)

					break
				}
				case "AlternateContent": {
					const branch = this.alternate(child)

					if (branch >= 0) {
						flush()
						this.run(branch, state)
					}

					break
				}
				default:
					if (document.textContent(child).trim() !== "") {
						this.lossy.add("unknownElement")
						content += `<w:t xml:space="preserve">${escapeText(document.textContent(child))}</w:t>`
					}
			}
		}

		flush()
	}

	private fieldChar(node: number, state: ParagraphOut): void {
		const type = this.document.attribute(node, "w:fldCharType")

		if (type === "begin") {
			const unclosed = (this.unclosed ??= this.unclosedFields()).has(node)

			if (unclosed && this.unclosedFrom < 0) this.unclosedFrom = this.fields.length

			this.fields.push({
				phase: "code",
				code: "",
				deletedCode: "",
				resultAt: -1,
				paragraph: state.id,
				scope: -1,
				toc: false,
				unclosed
			})
			this.codeFields++

			return
		}

		const field = this.fields.at(-1)

		if (field === undefined) return

		if (type === "separate") {
			if (field.phase === "code") this.codeFields--

			field.phase = "result"
			field.resultAt = this.suppressed() ? -1 : state.out.length
			field.paragraph = state.id
			field.scope = state.scope

			// A table of contents among the body's top-level blocks, as an index around its paragraphs (one at a time).
			if (
				this.tocEvents !== undefined &&
				this.tableDepth === 0 &&
				!this.inNotes &&
				!this.tocInside &&
				!this.suppressed() &&
				fieldCode(field.code) === "TOC" &&
				odfToc(field.code) !== undefined
			) {
				field.toc = true
				this.tocInside = true
				this.tocStart = { paragraph: state.id, instruction: field.code }
			}

			return
		}

		if (type !== "end") return

		this.fields.pop()

		if (field.phase === "code") this.codeFields--

		// Its index ends after this paragraph.
		if (field.toc) {
			// A cell's or text box's paragraph writes to its own blocks, not the body's.
			if (this.tableDepth === 0 && this.tocEvents !== undefined) this.tocEnd = state.id
			else this.tocEndDeferred = true

			this.tocInside = false

			return
		}

		if (this.suppressed()) return

		const instruction = field.code.trim() === "" ? field.deletedCode : field.code
		const code = fieldCode(instruction)
		// The result is wrapped only within the element its separator sat in: a slice across a change's or hyperlink's
		// tags (the separator in one w:ins, the end in another) would not be well formed; kept as plain runs, counted.
		// Nor across a break that splits the paragraph: the splice would shift the split's offset into a tag.
		const local =
			field.paragraph === state.id &&
			field.scope === state.scope &&
			field.resultAt >= 0 &&
			field.resultAt <= state.out.length &&
			!state.splits.some(split => split.at > field.resultAt)

		if (local && (code === "PAGE" || code === "NUMPAGES" || odfFieldKept(instruction))) {
			this.leafField(instruction, field.resultAt, state)

			return
		}

		const target = code === "HYPERLINK" ? hyperlinkTarget(instruction) : undefined

		if (local && target !== undefined) {
			const id = this.linkId(target)

			// A target no URI can name: the result stays as text, counted.
			if (id !== undefined)
				state.out = `${state.out.slice(0, field.resultAt)}<w:hyperlink r:id="${id}">${state.out.slice(field.resultAt)}</w:hyperlink>`

			return
		}

		// MACROBUTTON and GOTOBUTTON show the text their instruction ends with: as text.
		if ((code === "MACROBUTTON" || code === "GOTOBUTTON") && field.resultAt < 0) {
			const shown = instruction
				.trim()
				.split(/\s+/u)
				.slice(2)
				.join(" ")
				.replace(/^"(.*)"$/u, "$1")

			this.lossy.add("field")
			this.text(shown, state)

			return
		}

		// Fields without a result shown are nothing to keep (XE, TC, bookmarks of a TOC...).
		if (code !== "" && field.resultAt >= 0) this.lossy.add("field")
	}

	// The fields begun in the paragraph just lowered that nothing separates or ends end with it, counted: what follows
	// is no field's code.
	private endUnclosed(): void {
		if (this.unclosedFrom < 0) return

		const began = this.fields.splice(this.unclosedFrom)
		const open = began.filter(field => !field.unclosed || field.phase !== "code")

		this.unclosedFrom = -1
		this.codeFields -= began.length - open.length
		this.lossy.add("field", began.length - open.length)
		appendAll(this.fields, open)
	}

	// The document's field begins with neither a separator nor an end in their story, paired as fieldChar pairs them.
	private unclosedFields(): ReadonlySet<number> {
		const document = this.document
		const scopes = new Map<number, FieldScope>([[document.documentElement(), { open: [], deleted: false }]])

		for (let node = 0; node < document.count; node++) {
			if (document.kind(node) !== NodeKind.Element || document.localName(node) !== "fldChar") continue

			const open = this.fieldScope(node, scopes).open

			if (open === undefined) continue

			const type = document.attribute(node, "w:fldCharType")
			const last = open.at(-1)

			if (type === "begin") open.push({ node, code: true })
			else if (type === "separate" && last !== undefined) last.code = false
			else if (type === "end") open.pop()
		}

		const unclosed = new Set<number>()

		for (const open of new Set([...scopes.values()].map(scope => scope.open)))
			for (const field of open ?? []) if (field.code) unclosed.add(field.node)

		return unclosed
	}

	// What a field character is lowered in: the text box, note or comment holding it, else the part. `scopes`: that of
	// each element above the field characters read so far, so that each is looked at once.
	private fieldScope(node: number, scopes: Map<number, FieldScope>): FieldScope {
		const document = this.document
		const path: number[] = []
		let at = document.parent(node)

		if (document.localName(at) !== "r" && document.localName(at) !== "Choice" && document.localName(at) !== "Fallback") return NO_FIELDS

		for (; at >= 0 && !scopes.has(at); at = document.parent(at)) path.push(at)

		let scope = scopes.get(at) ?? NO_FIELDS

		for (const holder of path.reverse()) {
			const local = document.localName(holder)

			if (FIELD_STORIES.has(local)) scope = { open: [], deleted: false }
			// The branch lowered is known from its mc:AlternateContent.
			else if (local === "Choice" || local === "Fallback") scope = scopes.get(holder) ?? NO_FIELDS
			// A block-level deletion is lowered as its text.
			else if (!FIELD_HOLDERS.has(local) || (local === "p" && scope.deleted)) scope = NO_FIELDS
			else if ((local === "del" || local === "moveFrom") && !scope.deleted) scope = { open: scope.open, deleted: true }

			scopes.set(holder, scope)

			if (local === "AlternateContent") scopes.set(this.alternate(holder), scope)
		}

		return scope
	}

	// A link target's package id, as a URI; undefined (counted) for a target no URI names.
	private linkId(target: string): string | undefined {
		const uri = linkUri(target)

		if (uri === undefined) this.lossy.add("linkTarget")

		return uri === undefined ? undefined : this.ids.hyperlink(uri)
	}

	// A text the converter could not keep as what it was, as plain text in a run.
	private text(text: string, state: ParagraphOut): void {
		if (text === "" || this.suppressed()) return

		const color = state.color === undefined ? "" : `<w:rPr><w:color w:val="${state.color}"/></w:rPr>`

		state.out += `<w:r>${color}<w:t xml:space="preserve">${escapeText(text)}</w:t></w:r>`
	}

	// Office Math (m:oMath, m:oMathPara) as a formula object in a frame of its own, inline:
	//   a:formula (id, the package formula id; text, the equation's text for a block written without frames; display="block"
	//   on a display equation)
	// in a wp:inline sized to the equation, at its runs' size (their own, their character style's, their paragraph's
	// style chain's). One that has no MathML form (or is too deep to convert) is its text, counted. A display
	// equation's alignment is its paragraph's.
	private math(node: number, state: ParagraphOut): void {
		if (this.suppressed()) return

		const document = this.document
		const facts = this.mathFacts(node)

		if (facts.tracked) this.lossy.add("trackedChange")

		try {
			const { tree, truncated } = ommlToMathTreeChecked(document, node)

			if (tree !== undefined) {
				// What the conversion leaves out of an equation nested deeper than it keeps.
				if (truncated) this.lossy.add("math")

				const size = this.mathSize(node, facts)
				const mathml = mathMarkup(tree, size)
				const known = this.ids.formulaOf(mathml)
				const formula = known === undefined ? undefined : this.ids.formulas.get(known)
				const drawn = formula ?? { mathml, ...formulaDrawing(tree, size) }
				const id = known ?? this.ids.formula(drawn)
				const align = tree.attributes?.display === "block" ? tree.attributes.align : undefined

				if (align !== undefined) state.displayAlign = align === "left" || align === "right" ? align : "center"

				state.out += `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${String(drawn.cx)}" cy="${String(drawn.cy)}"/><wp:docPr id="0" name=""/><a:formula${align === undefined ? "" : ' display="block"'} id="${id}" text="${escapeAttribute(formulaText(tree))}"/></wp:inline></w:drawing></w:r>`

				return
			}
		} catch {
			// Nesting past what the conversion's recursion holds: the equation's text.
		}

		const text = document.textContent(node)

		if (text !== "") this.lossy.add("math")

		this.text(text, state)
	}

	// What an equation's runs state (their first w:sz and w:rStyle), and whether it holds tracked changes: read
	// without recursion, an equation nested however deep.
	private mathFacts(node: number): {
		readonly sz: number
		readonly rStyle: number
		readonly tracked: boolean
	} {
		const document = this.document
		const end = document.end(node)
		let sz = -1
		let rStyle = -1
		let tracked = false

		for (let at = node + 1; at < document.count && document.start(at) < end; at++) {
			if (document.kind(at) !== NodeKind.Element) continue
			if (document.prefix(at) !== "w") continue

			const local = document.localName(at)

			if (local === "sz") {
				if (sz < 0) sz = at
			} else if (local === "rStyle") {
				if (rStyle < 0) rStyle = at
			} else if (local === "ins" || local === "del" || local === "moveFrom" || local === "moveTo") tracked = true
		}

		return { sz, rStyle, tracked }
	}

	// An equation's size in points: its runs' own, their character style's, or its paragraph's (style chain and
	// document defaults); undefined when none states one.
	private mathSize(node: number, facts: { readonly sz: number; readonly rStyle: number }): number | undefined {
		const document = this.document
		let value = facts.sz >= 0 ? document.attribute(facts.sz, "w:val") : undefined

		if (value === undefined && facts.rStyle >= 0)
			value = this.styles.chains.character(document.attribute(facts.rStyle, "w:val")).get("sz")?.attributes.get("val")

		if (value === undefined) {
			let paragraph = document.parent(node)

			while (paragraph > 0 && !(document.localName(paragraph) === "p" && document.prefix(paragraph) === "w"))
				paragraph = document.parent(paragraph)

			const pPr = paragraph > 0 ? this.child(paragraph, "pPr") : -1
			const styleId = pPr < 0 ? undefined : document.attribute(this.child(pPr, "pStyle"), "w:val")

			value = this.styles.chains.paragraph(styleId).rPr.get("sz")?.attributes.get("val")
		}

		const halfPoints = Number(value ?? Number.NaN)

		return Number.isFinite(halfPoints) && halfPoints >= 2 && halfPoints <= 3276 ? halfPoints / 2 : undefined
	}

	// --- Drawings ---

	private drawing(node: number, runOpen: string, state: ParagraphOut): void {
		const document = this.document
		const holder = document.firstChildElement(node)

		if (holder < 0) return

		// A hidden drawing is left out with its text, counted.
		if (isHidden(document, holder)) {
			this.lossy.add("drawing")

			return
		}

		const placement = document.localName(holder)
		// A picture's own blip first: in a group, a shape's picture fill can come before it.
		const picture = this.descendant(holder, "pic")
		const pictureBlip = picture < 0 ? -1 : this.descendant(picture, "blip")
		const blip = pictureBlip >= 0 ? pictureBlip : this.descendant(holder, "blip")
		const embed = blip < 0 ? undefined : (document.attribute(blip, "r:embed") ?? document.attribute(blip, "r:link"))
		const relationship = embed === undefined ? undefined : this.links.relationship(embed)
		const boxes = this.descendants(holder, "txbxContent")
		const keep = ["extent", "docPr", "simplePos", "effectExtent"]
		const wraps = ["wrapNone", "wrapSquare", "wrapTight", "wrapThrough", "wrapTopAndBottom"]
		let inner = ""

		for (let child = document.firstChildElement(holder); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (keep.includes(local) || wraps.includes(local)) inner += this.clean(child)
		}

		for (const axis of ["positionH", "positionV"] as const) {
			const { position } = anchorAxis(document, holder, axis)

			if (position >= 0) inner += this.clean(position)
		}

		const attributes = this.attributes(holder, [
			"distT",
			"distB",
			"distL",
			"distR",
			"behindDoc",
			"relativeHeight",
			"allowOverlap",
			"layoutInCell"
		])

		const data = this.descendant(holder, "graphicData")
		const top = data < 0 ? -1 : document.firstChildElement(data)
		const grouped = top >= 0 && GROUPS.has(document.localName(top))

		// A picture: a frame of its own.
		if (relationship !== undefined && !relationship.external && boxes.length === 0 && picture >= 0 && !grouped) {
			state.out += `${runOpen}<w:drawing><wp:${placement}${attributes}>${inner}${this.pictureLook(holder, blip, relationship.target)}</wp:${placement}></w:drawing></w:r>`

			return
		}

		// A lone rectangular text box shape: a frame of its own.
		const outline = this.descendant(holder, "prstGeom")
		const preset = outline < 0 ? undefined : document.attribute(outline, "prst")

		if (
			top >= 0 &&
			document.localName(top) === "wsp" &&
			boxes.length === 1 &&
			(preset === undefined || preset === "rect") &&
			this.descendant(holder, "custGeom") < 0
		) {
			const { look, color } = this.boxLook(holder, top)
			const content = this.boxBlocks(boxes[0] ?? -1, color).join("")

			state.out += `${runOpen}<w:drawing><wp:${placement}${attributes}>${inner}${look}<w:txbxContent>${content}</w:txbxContent></wp:${placement}></w:drawing></w:r>`

			return
		}

		// A shape, group, canvas, chart or diagram: drawn by the converter's shape writer.
		const drawn = this.drawn(top, state, 0)

		if (drawn !== "") {
			state.out += `${runOpen}<w:drawing><wp:${placement}${attributes}>${inner}${drawn}</wp:${placement}></w:drawing></w:r>`

			return
		}

		// Anything else (ink, a 3D model, a part that is missing): not drawn; the text it holds written after the paragraph.
		this.lossy.add("drawing")

		for (const box of boxes) appendAll(state.after, this.boxBlocks(box))
	}

	// A drawing's graphic in the lowered form the converter's shape writer reads, "" for one it has none for:
	//   - a:sp, a shape: its a:spPr (a custom outline as a:custGeom beside it, the a:spPr holding a rectangle), its
	//     a:style, a:bodyPr and a:lineEnds (the a:ln's ends), and its text as w:txbxContent (or DrawingML's a:txBody);
	//   - a:cxnSp, a straight line or connector, the same;
	//   - a:grpSp, a group or drawing canvas: its a:grpSpPr's a:xfrm (none for a canvas) and its members;
	//   - a:pic, a member picture: its a:spPr's a:xfrm and a:blip (r:embed a package picture id);
	//   - a:chart (part, the chart part) and a:diagram (data, the SmartArt data part), a member's with its a:xfrm.
	private drawn(node: number, state: ParagraphOut, depth: number): string {
		if (node < 0) return ""

		const document = this.document
		const local = document.localName(node)

		switch (local) {
			case "wsp":
			case "sp":
			case "cxnSp":
				return this.shape(node, state)
			case "pic":
				return this.memberPicture(node)
			case "graphicFrame": {
				const data = this.descendant(node, "graphicData")
				const top = data < 0 ? -1 : document.firstChildElement(data)

				return top < 0 ? "" : this.graphicPart(top, this.xfrm(this.child(node, "xfrm")))
			}
			case "chart":
			case "relIds":
				return this.graphicPart(node, "")
			default:
				return GROUPS.has(local) ? this.group(node, state, depth) : ""
		}
	}

	// A chart or SmartArt reference: the part it names, read before the frame showing it is written.
	private graphicPart(node: number, xfrm: string): string {
		const document = this.document
		const local = document.localName(node)
		const id = document.attribute(node, local === "chart" ? "r:id" : "r:dm")
		const relationship = id === undefined ? undefined : this.links.relationship(id)

		if (relationship === undefined || relationship.external || (local !== "chart" && local !== "relIds")) return ""

		this.ids.drawn = true

		if (local === "chart") {
			this.ids.charts.set(relationship.target, (this.ids.charts.get(relationship.target) ?? 0) + 1)

			return `<a:chart part="${escapeAttribute(relationship.target)}">${xfrm}</a:chart>`
		}

		const shown = this.ids.diagrams.get(relationship.target)

		if (shown === undefined) this.ids.diagrams.set(relationship.target, { links: this.links, uses: 1 })
		else shown.uses++

		return `<a:diagram data="${escapeAttribute(relationship.target)}">${xfrm}</a:diagram>`
	}

	// An a:xfrm (or wpg:xfrm) as a:xfrm: its turn, flips, offset, extent and child space.
	private xfrm(node: number): string {
		if (node < 0) return ""

		const document = this.document
		let inner = ""

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "off" || local === "chOff") inner += `<a:${local}${this.attributes(child, ["x", "y"])}/>`
			else if (local === "ext" || local === "chExt") inner += `<a:${local}${this.attributes(child, ["cx", "cy"])}/>`
		}

		return `<a:xfrm${this.attributes(node, ["rot", "flipH", "flipV"])}>${inner}</a:xfrm>`
	}

	// A shape (wps:wsp, a locked canvas's a:sp, a connector) lowered: see `drawn`.
	private shape(node: number, state: ParagraphOut): string {
		const document = this.document
		const properties = this.child(node, "spPr")
		const geometry = properties < 0 ? -1 : this.child(properties, "prstGeom")
		const preset = geometry < 0 ? undefined : document.attribute(geometry, "prst")
		const line = document.localName(node) === "cxnSp" || preset === "line" || preset === "straightConnector1"
		let shape = ""
		let custom = ""
		let ends = ""

		for (
			let child = properties < 0 ? -1 : document.firstChildElement(properties);
			child >= 0;
			child = document.nextSiblingElement(child)
		) {
			switch (document.localName(child)) {
				case "xfrm":
					shape += this.xfrm(child)
					break
				case "custGeom":
					custom = this.clean(child)
					shape += '<a:prstGeom prst="rect"/>'
					break
				case "blipFill":
					// A picture fill: drawn without a fill.
					this.lossy.add("drawing")
					break
				case "ln": {
					let lineInner = ""

					for (let part = document.firstChildElement(child); part >= 0; part = document.nextSiblingElement(part)) {
						const local = document.localName(part)

						if (local === "headEnd" || local === "tailEnd") ends += this.clean(part)
						else lineInner += this.clean(part)
					}

					shape += `<a:ln${this.attributes(child)}>${lineInner}</a:ln>`
					break
				}
				default:
					shape += this.clean(child)
			}
		}

		const style = this.child(node, "style")
		let styleInner = ""

		for (let child = style < 0 ? -1 : document.firstChildElement(style); child >= 0; child = document.nextSiblingElement(child))
			styleInner += this.clean(child)

		const body = this.child(node, "bodyPr")

		// Vertical or turned text is written horizontal.
		if (body >= 0 && ((document.attribute(body, "vert") ?? "horz") !== "horz" || Number(document.attribute(body, "rot") ?? "0") !== 0))
			this.lossy.add("drawing")

		const box = this.descendant(node, "txbxContent")
		const drawingText = box < 0 ? this.descendant(node, "txBody") : -1
		let text = ""

		if (box >= 0) {
			// A line holds no text: written after the paragraph.
			if (line) {
				this.lossy.add("drawing")
				appendAll(state.after, this.boxBlocks(box))
			} else text = `<w:txbxContent>${this.boxBlocks(box, undefined, false).join("")}</w:txbxContent>`
		} else if (drawingText >= 0 && !line) {
			let inner = ""

			for (let child = document.firstChildElement(drawingText); child >= 0; child = document.nextSiblingElement(child))
				inner += this.clean(child)

			text = `<a:txBody>${inner}</a:txBody>`
		}

		this.ids.drawn = true

		const tag = line ? "a:cxnSp" : "a:sp"

		return (
			`<${tag}><a:spPr>${shape}</a:spPr>${style < 0 ? "" : `<a:style>${styleInner}</a:style>`}` +
			`${body < 0 ? "" : `<a:bodyPr${this.attributes(body, ["lIns", "tIns", "rIns", "bIns", "anchor", "wrap"])}/>`}` +
			`${ends === "" ? "" : `<a:lineEnds>${ends}</a:lineEnds>`}${custom}${text}</${tag}>`
		)
	}

	// A group, drawing canvas or locked canvas lowered: see `drawn`. A member with no lowered form is counted, its
	// text written after the paragraph; a hidden one is left out with its text, counted.
	private group(node: number, state: ParagraphOut, depth: number): string {
		if (depth >= MAX_GROUP_DEPTH) {
			this.lossy.add("drawing")

			return ""
		}

		const document = this.document
		const properties = this.child(node, "grpSpPr")
		let members = ""
		let hidden = false
		const visit = (parent: number): void => {
			for (let child = document.firstChildElement(parent); child >= 0; child = document.nextSiblingElement(child)) {
				const local = document.localName(child)

				if (local === "AlternateContent") {
					const chosen = this.alternate(child)

					if (chosen >= 0) visit(chosen)

					continue
				}

				if (GROUP_PROPERTIES.has(local)) continue

				// A canvas's background and outline (wpc:bg, wpc:whole): drawn only when they show nothing.
				if (local === "bg" || local === "whole") {
					if (["solidFill", "gradFill", "blipFill", "pattFill"].some(fill => this.descendant(child, fill) >= 0))
						this.lossy.add("drawing")

					continue
				}

				if (isHidden(document, child)) {
					hidden = true
					this.lossy.add("drawing")

					continue
				}

				const lowered = this.drawn(child, state, depth + 1)

				if (lowered !== "") {
					members += lowered

					continue
				}

				this.lossy.add("drawing")

				for (const box of this.descendants(child, "txbxContent")) appendAll(state.after, this.boxBlocks(box))
			}
		}

		visit(node)

		// A group of hidden members alone stays a group, of nothing: its text is not the caller's to write.
		if (members === "" && !hidden) return ""

		this.ids.drawn = true

		return `<a:grpSp>${properties < 0 ? "" : `<a:grpSpPr>${this.xfrm(this.child(properties, "xfrm"))}</a:grpSpPr>`}${members}</a:grpSp>`
	}

	// A picture in a group: its place, turn, flips and picture; its crop and adjustments are not kept, counted.
	private memberPicture(node: number): string {
		const document = this.document
		const blip = this.descendant(node, "blip")
		const embed = blip < 0 ? undefined : (document.attribute(blip, "r:embed") ?? document.attribute(blip, "r:link"))
		const relationship = embed === undefined ? undefined : this.links.relationship(embed)

		if (relationship === undefined || relationship.external) return ""
		let effects = false

		for (let effect = document.firstChildElement(blip); effect >= 0; effect = document.nextSiblingElement(effect))
			if (document.localName(effect) !== "extLst") effects = true

		// An empty a:srcRect, or one of zeros, is no crop.
		const fill = this.child(node, "blipFill")
		const source = fill < 0 ? -1 : this.child(fill, "srcRect")

		if (effects || (source >= 0 && this.percentages(source, CROP_SIDES) !== "")) this.lossy.add("drawing")

		const properties = this.child(node, "spPr")

		this.ids.drawn = true

		return `<a:pic><a:spPr>${this.xfrm(properties < 0 ? -1 : this.child(properties, "xfrm"))}</a:spPr><a:blip r:embed="${this.ids.picture(relationship.target)}"/></a:pic>`
	}

	// The named ST_Percentage attributes (thousandths of a percent, or "50%" in Strict) that are set and not zero.
	private percentages(node: number, names: readonly string[]): string {
		let out = ""

		for (const name of names) {
			const value = parseFraction(this.document.attribute(node, name) ?? "", Number.NaN) * 100000

			if (Number.isFinite(value) && value !== 0) out += ` ${name}="${String(Math.round(value))}"`
		}

		return out
	}

	// A picture's blip as the converter's picture writer reads it: its id with the adjustments ODF has a form for
	// (a:alphaModFix, a:grayscl, a:biLevel, a:lum: draw:image-opacity, draw:color-mode, draw:luminance and
	// draw:contrast), its crop (a:srcRect, fo:clip) and its turn and flips (pic:spPr a:xfrm, draw:transform and
	// style:mirror). Any other effect on the picture is counted.
	private pictureLook(holder: number, blip: number, part: string): string {
		const document = this.document
		let effects = ""
		let lost = false

		for (let effect = document.firstChildElement(blip); effect >= 0; effect = document.nextSiblingElement(effect)) {
			switch (document.localName(effect)) {
				case "alphaModFix":
					// An unreadable amount keeps the opaque default, as the painters read it.
					effects += `<a:alphaModFix amt="${String(Math.round(parseFraction(document.attribute(effect, "amt") ?? "", 1) * 100000))}"/>`
					break
				case "grayscl":
					effects += "<a:grayscl/>"
					break
				case "biLevel":
					effects += "<a:biLevel/>"
					break
				case "lum":
					effects += `<a:lum${this.percentages(effect, ["bright", "contrast"])}/>`
					break
				case "extLst":
					// Artistic effects (a14:imgEffect); the other extensions (local DPI, photo editing) change nothing shown.
					if (this.descendant(effect, "imgEffect") >= 0) lost = true
					break
				default:
					lost = true
			}
		}

		// The crop and the turn are the picture's own (pic:blipFill, pic:spPr), never another shape's in a group.
		let picture = document.parent(blip)

		while (picture >= 0 && picture !== holder && document.localName(picture) !== "pic") picture = document.parent(picture)

		if (picture === holder) picture = -1

		const fill = picture < 0 ? -1 : this.child(picture, "blipFill")
		const source = fill < 0 ? -1 : this.child(fill, "srcRect")
		const crop = source < 0 ? "" : this.percentages(source, CROP_SIDES)
		const shape = picture < 0 ? -1 : this.child(picture, "spPr")
		const xfrm = shape < 0 ? -1 : this.child(shape, "xfrm")
		const turn = xfrm < 0 ? "" : this.percentages(xfrm, ["rot"])
		const flips =
			xfrm < 0 ? "" : ["flipH", "flipV"].map(name => (isTrue(document.attribute(xfrm, name)) ? ` ${name}="1"` : "")).join("")

		if (lost) this.lossy.add("drawing")
		if (crop !== "") this.ids.cropped.add(part)

		return `<a:blip r:embed="${this.ids.picture(part)}"${effects === "" ? "/>" : `>${effects}</a:blip>`}${crop === "" ? "" : `<a:srcRect${crop}/>`}${turn === "" && flips === "" ? "" : `<a:xfrm${turn}${flips}/>`}`
	}

	// A text box shape's insets (wps:bodyPr), fill and outline (its wps:spPr's, else its wps:style's) as the converter's
	// frame writer reads them: a:bodyPr insets, a:fill color (opacity, when not opaque), a:line value (an fo:border); and
	// the colour its style gives its text. A gradient's first colour stands for it, a dashed line is written solid, each
	// counted.
	private boxLook(holder: number, shape: number): { readonly look: string; readonly color: string | undefined } {
		const document = this.document
		const body = this.descendant(holder, "bodyPr")
		const properties = this.child(shape, "spPr")
		const style = this.child(shape, "style")
		let look = `<a:bodyPr${this.attributes(body, ["lIns", "tIns", "rIns", "bIns"])}/>`

		if (style < 0 && !["solidFill", "gradFill", "blipFill", "pattFill", "ln"].some(local => this.child(properties, local) >= 0))
			return { look, color: undefined }

		const writer = new ShapeWriter(document, drawingReader(document), this.drawingTheme(), new ShapeStyles())
		const graphic = new Map(writer.graphic(properties, style, false))
		const fill = graphic.get("draw:fill-color")
		const opacity = graphic.get("draw:opacity")
		const line = graphic.get("svg:stroke-color")

		this.lossy.add("drawing", writer.lost)

		if (fill !== undefined) look += `<a:fill color="${fill}"${opacity === undefined ? "" : ` opacity="${opacity}"`}/>`

		if (line !== undefined) {
			const width = writer.lineWidth(properties, style) / EMU_PER_PT

			look += `<a:line value="${String(Math.round(width * 100) / 100)}pt solid ${line}"/>`
		}

		const color = writer.fontColor(style)

		// Black is what text without a colour shows in.
		return { look, color: color === "#000000" ? undefined : color?.slice(1).toUpperCase() }
	}

	// VML: an image's data as a picture; a text box's text after the paragraph; anything else not drawn.
	private vml(node: number, runOpen: string, state: ParagraphOut): void {
		const document = this.document
		// A text box's own pictures and WordArt are lowered with its text.
		const image = ownDescendants(document, node, "imagedata")[0] ?? -1
		const id = image < 0 ? undefined : (document.attribute(image, "r:id") ?? document.attribute(image, "r:pict"))
		const relationship = id === undefined ? undefined : this.links.relationship(id)
		const boxes = this.descendants(node, "txbxContent")

		if (document.localName(node) === "object") this.lossy.add("embeddedObject")

		if (relationship !== undefined && !relationship.external) {
			const shape = document.parent(image)
			const style = document.attribute(shape, "style") ?? ""
			const size = (property: string): number => {
				const match = new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([0-9.]+)(pt|in|cm|mm|px)?`, "u").exec(style)
				const value = Number(match?.[1] ?? "0")
				const unit = match?.[2] ?? "px"
				const points =
					unit === "pt"
						? value
						: unit === "in"
							? value * 72
							: unit === "cm"
								? (value * 72) / 2.54
								: unit === "mm"
									? (value * 72) / 25.4
									: value * 0.75

				return Math.round(points * 12_700)
			}

			state.out += `${runOpen}<w:drawing><wp:inline><wp:extent cx="${size("width")}" cy="${size("height")}"/><a:blip r:embed="${this.ids.picture(relationship.target)}"/></wp:inline></w:drawing></w:r>`

			if (boxes.length > 0 || this.descendants(node, "shape").length > 1) this.lossy.add("drawing")
		} else if (document.textContent(node).trim() !== "" || boxes.length > 0 || this.descendants(node, "shape").length > 0)
			this.lossy.add("drawing")

		for (const box of boxes) appendAll(state.after, this.boxBlocks(box))

		// WordArt (v:textpath: a watermark's "DRAFT"...): its text in a text box where the shape is.
		for (const path of ownDescendants(document, node, "textpath")) {
			const text = document.attribute(path, "string") ?? ""

			if (text.trim() === "") continue

			this.lossy.add("drawing")
			state.out += `${runOpen}${this.textPathFrame(document.parent(path), text)}</w:r>`
		}
	}

	// A VML shape's place (CSS-like style: position, margins, mso-position-*) as the normalized anchor, holding `text`.
	private textPathFrame(shape: number, text: string): string {
		const style = this.document.attribute(shape, "style") ?? ""
		const property = (name: string): string | undefined =>
			new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]+)`, "u").exec(style)?.[1]?.trim()
		const emu = (name: string): number => {
			const match = /^(-?[0-9.]+)(pt|in|cm|mm|px)?$/u.exec(property(name) ?? "0")
			const value = Number(match?.[1] ?? "0")
			const unit = match?.[2] ?? "px"
			const points =
				unit === "pt"
					? value
					: unit === "in"
						? value * 72
						: unit === "cm"
							? (value * 72) / 2.54
							: unit === "mm"
								? (value * 72) / 25.4
								: value * 0.75

			return Number.isFinite(points) ? Math.round(points * 12_700) : 0
		}
		const relative = (name: string, fallback: string): string => {
			const value = property(name)

			return value === "page" || value === "margin" ? value : fallback
		}
		const axis = (tag: "positionH" | "positionV", align: string | undefined, offset: number, from: string): string =>
			`<wp:${tag} relativeFrom="${from}">${align === undefined || align === "absolute" ? `<wp:posOffset>${String(offset)}</wp:posOffset>` : `<wp:align>${escapeText(align)}</wp:align>`}</wp:${tag}>`
		const behind = /z-index:\s*-/u.test(style)

		return (
			`<w:drawing><wp:anchor${behind ? ' behindDoc="1"' : ""}><wp:extent cx="${String(emu("width"))}" cy="${String(emu("height"))}"/>` +
			axis(
				"positionH",
				property("mso-position-horizontal"),
				emu("margin-left"),
				relative("mso-position-horizontal-relative", "column")
			) +
			axis(
				"positionV",
				property("mso-position-vertical"),
				emu("margin-top"),
				relative("mso-position-vertical-relative", "paragraph")
			) +
			`<wp:wrapNone/><a:bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/><w:txbxContent><w:p><w:r><w:t xml:space="preserve">${escapeText(text)}</w:t></w:r></w:p></w:txbxContent></wp:anchor></w:drawing>`
		)
	}

	// `color`: what the box's style gives its text; `headings`: whether what it is written as holds them.
	private boxBlocks(content: number, color?: string, headings = this.headings): string[] {
		if (content < 0) return []

		const document = this.document
		const saved = this.fields
		const savedCode = this.codeFields
		const pending = this.pendingBreak
		const pendingComments = this.pendingComments
		const outerColor = this.boxColor
		const outerHeadings = this.headings
		// A text box's paragraphs are not the body's blocks: no table of contents is written around them.
		const tocs = this.tocEvents
		const blocks: string[] = []

		this.fields = []
		this.codeFields = 0
		this.pendingBreak = undefined
		this.pendingComments = new Map()
		this.boxColor = color
		this.headings = headings
		this.tocEvents = undefined

		try {
			for (let child = document.firstChildElement(content); child >= 0; child = document.nextSiblingElement(child))
				this.block(child, blocks, () => undefined)

			this.closeMarks(blocks)
			this.endComments(blocks)
		} finally {
			this.fields = saved
			this.codeFields = savedCode
			this.pendingBreak = pending
			this.pendingComments = pendingComments
			this.boxColor = outerColor
			this.headings = outerHeadings
			this.tocEvents = tocs
		}

		return blocks
	}

	// --- Tables ---

	private table(node: number): string {
		this.tableDepth++

		try {
			return this.lowerTable(node)
		} finally {
			this.tableDepth--
		}
	}

	private lowerTable(node: number): string {
		const outer = this.tableWidth
		const parts = this.tableParts(node)
		let out = parts.head

		for (const row of parts.rows) out += this.row(row)

		this.tableWidth = outer

		return `${out}</w:tbl>`
	}

	// A table's start (w:tbl, its properties, its grid when it has rows) and its rows (in content controls too); the
	// table's width set, its cells counted.
	private tableParts(node: number): { readonly head: string; readonly rows: readonly number[] } {
		const document = this.document
		const rows: number[] = []
		let properties = ""

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (document.prefix(child) !== "w") {
				if (local === "AlternateContent") this.lossy.add("unknownElement")

				continue
			}

			if (local === "tblPr") {
				properties += this.tableProperties(child)

				if (this.styles.conditionalTables.has(document.attribute(this.child(child, "tblStyle"), "w:val") ?? ""))
					this.lossy.add("tableStyle")
			} else if (local === "tr" || local === "sdt" || local === "customXml" || isMark(local))
				for (const item of this.wrapped(child, "tr", true)) {
					const row = rows.at(-1)

					if (document.localName(item) === "tr") rows.push(item)
					else if (row === undefined) this.mark(item, [])
					else {
						const marks = this.rowMarks.get(row)

						if (marks === undefined) this.rowMarks.set(row, [item])
						else marks.push(item)
					}
				}
		}

		this.tableWidth = 0

		if (rows.length === 0) return { head: `<w:tbl>${properties}`, rows }

		// The grid goes before the first row (CT_Tbl: tblPr, tblGrid, rows).
		const grid = this.grid(node, this.child(node, "tblGrid"), rows.length)

		// Every row at the grid's width, before any is lowered.
		this.addCells(rows.length * this.tableWidth)

		return { head: `<w:tbl>${properties}${grid}`, rows }
	}

	// A long top-level table, lowered a few rows at a time (`tableRows`): what goes before it (a page break's
	// paragraph), its start, its rows and width.
	tableStream(node: number): {
		readonly before: string
		readonly head: string
		readonly rows: readonly number[]
		readonly width: number
	} {
		this.made = 0

		const before = this.pendingBreak === undefined ? "" : `<w:p><w:pPr>${this.breakBefore("", this.pendingBreak)}</w:pPr></w:p>`

		this.pendingBreak = undefined
		this.tableDepth++

		try {
			const parts = this.tableParts(node)

			this.streamed = { table: node, lastRow: parts.rows.at(-1) ?? -1, before: this.paragraphs }

			return { before, head: parts.head, rows: parts.rows, width: this.tableWidth }
		} finally {
			this.tableDepth--
			this.tableWidth = 0
			// The index is closed before a streamed table, so an end inside it has nothing left to end.
			this.tocEndDeferred = false
		}
	}

	tableRows(rows: readonly number[], width: number): string {
		this.made = 0
		this.tableDepth++
		this.tableWidth = width

		try {
			const { table, lastRow, before } = this.streamed
			const out = rows.map(row => this.row(row))

			// The ends after the table of bookmarks that start in it: into its last row, while it can still take them.
			if (rows.at(-1) === lastRow)
				for (
					let at = this.document.nextSiblingElement(table);
					at >= 0 && isMark(this.document.localName(at));
					at = this.document.nextSiblingElement(at)
				)
					if (
						this.document.localName(at) === "bookmarkEnd" &&
						(this.openBookmarks.get(this.document.attribute(at, "w:id") ?? "") ?? 0) > before
					)
						this.blockMark(at, out)

			this.settleEnds(out)

			return out.join("")
		} finally {
			this.tableDepth--
			this.tableWidth = 0
			this.tocEndDeferred = false
		}
	}

	// The table's grid, with as many columns as its widest row spans: Word lays a table out from its
	// rows when its grid has fewer (the extra cells would be hidden in an ODF table of the grid's columns).
	private grid(table: number, grid: number, rows: number): string {
		const document = this.document
		const columns = grid < 0 ? [] : this.children(grid).filter(column => document.localName(column) === "gridCol")
		let widest: number[] = []
		// Refused as soon as the rows at the widest width known are past the cells a conversion holds.
		const check = (width: number): void => {
			if (this.cells + rows * width > MAX_TABLE_CELLS)
				throw new TextConversionError("tooLarge", `Tables past ${String(MAX_TABLE_CELLS)} cells.`)
		}

		for (const row of this.children(table)) {
			if (document.localName(row) !== "tr") continue

			check(Math.max(widest.length, this.columns(row)))

			const widths: number[] = []
			const trPr = this.child(row, "trPr")
			const skip = (local: string): number => Number(document.attribute(this.child(trPr, local), "w:val") ?? "0") || 0

			for (let k = 0; k < skip("gridBefore"); k++) widths.push(Number.NaN)

			for (const cell of this.children(row)) {
				if (document.localName(cell) !== "tc") continue

				const tcPr = this.child(cell, "tcPr")
				const span = Math.max(1, Number(document.attribute(this.child(tcPr, "gridSpan"), "w:val") ?? "1") || 1)
				const width = this.child(tcPr, "tcW")
				const twips = document.attribute(width, "w:type") === "dxa" ? Number(document.attribute(width, "w:w")) : Number.NaN

				for (let k = 0; k < span; k++) widths.push(twips / span)
			}

			for (let k = 0; k < skip("gridAfter"); k++) widths.push(Number.NaN)

			if (widths.length > widest.length) widest = widths
		}

		this.tableWidth = Math.max(widest.length, columns.length)

		if (widest.length <= columns.length) {
			// Grid columns past what any row reaches, past what a table holds: left out (they hold no cell).
			if (columns.length <= MAX_TABLE_COLUMNS || widest.length === 0) return grid < 0 ? "" : this.clean(grid)

			this.lossy.add("tableLayout")
			this.tableWidth = widest.length

			return `<w:tblGrid>${columns
				.slice(0, widest.length)
				.map(column => this.clean(column))
				.join("")}</w:tblGrid>`
		}

		this.lossy.add("tableLayout")

		const known = columns.reduce((sum, column) => sum + (Number(document.attribute(column, "w:w")) || 0), 0)
		const fallback = Math.max(240, Math.round((known > 0 ? known : 9000) / widest.length))

		return `<w:tblGrid>${widest.map(width => `<w:gridCol w:w="${String(Number.isFinite(width) && width > 0 ? Math.round(width) : fallback)}"/>`).join("")}</w:tblGrid>`
	}

	// The grid columns a row spans (skipped ones included), read as numbers only; refused past MAX_TABLE_COLUMNS.
	private columns(row: number): number {
		const document = this.document
		const count = (node: number, fallback: number): number => {
			const value = Number(document.attribute(node, "w:val") ?? String(fallback))

			return Number.isNaN(value) ? fallback : Math.max(fallback, value)
		}
		let total = 0

		for (let child = document.firstChildElement(row); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) === "trPr") {
				for (let item = document.firstChildElement(child); item >= 0; item = document.nextSiblingElement(item)) {
					const name = document.localName(item)

					if (name === "gridBefore" || name === "gridAfter") total += count(item, 0)
				}
			} else for (const cell of this.wrapped(child, "tc")) total += count(this.child(this.child(cell, "tcPr"), "gridSpan"), 1)

			if (total > MAX_TABLE_COLUMNS)
				throw new TextConversionError("tooLarge", `A table row spans more than ${String(MAX_TABLE_COLUMNS)} columns.`)
		}

		return total
	}

	// Rows (cells) a row-level (cell-level) content control or custom XML element holds, at any depth, and with `marks`
	// the marks (isMark) among them; the element itself when it is one.
	private wrapped(node: number, local: string, marks = false): number[] {
		const name = node < 0 ? "" : this.document.localName(node)

		if (name === local || (marks && isMark(name))) return [node]
		if (name === "permStart") this.lossy.add("documentProtection")
		if (name === "sdt") {
			this.lossy.add("contentControl")

			return this.wrapped(this.child(node, "sdtContent"), local, marks)
		}

		return name === "customXml" || name === "sdtContent" ? this.children(node).flatMap(child => this.wrapped(child, local, marks)) : []
	}

	private children(node: number): number[] {
		const out: number[] = []

		for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) out.push(child)

		return out
	}

	private tableProperties(node: number): string {
		const document = this.document
		let out = ""

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "tblPrChange") {
				this.lossy.add("trackedChange")

				continue
			}

			out += this.clean(child)
		}

		return `<w:tblPr>${out}</w:tblPr>`
	}

	private row(node: number): string {
		const document = this.document

		// A row wider than the grid (one a content control holds): its cells past it.
		this.addCells(Math.max(0, this.columns(node) - this.tableWidth))

		let properties = ""
		const cells: string[] = []
		let before = 0
		let after = 0

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "trPr") {
				for (let item = document.firstChildElement(child); item >= 0; item = document.nextSiblingElement(item)) {
					const name = document.localName(item)

					if (name === "gridBefore") before = Number(document.attribute(item, "w:val") ?? "0") || 0
					else if (name === "gridAfter") after = Number(document.attribute(item, "w:val") ?? "0") || 0
					else if (ROW_PROPERTIES.has(name)) properties += this.clean(item)
					else if (name === "ins" || name === "del" || name === "trPrChange") this.lossy.add("trackedChange")
					else if (name !== "wBefore" && name !== "wAfter" && name !== "cantSplit") this.lossy.add("tableLayout")
				}
			} else
				for (const item of this.wrapped(child, "tc", true)) {
					if (document.localName(item) !== "tc") {
						this.mark(item, cells)

						continue
					}

					this.settleEnds(cells)
					cells.push(this.cell(item))
				}
		}

		for (const mark of this.rowMarks.get(node) ?? []) this.mark(mark, cells)

		this.settleEnds(cells)

		// Grid columns a row skips (w:gridBefore, w:gridAfter): empty cells without borders spanning them.
		const empty = (span: number): string =>
			span <= 0
				? ""
				: `<w:tc><w:tcPr>${span > 1 ? `<w:gridSpan w:val="${span}"/>` : ""}<w:tcBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/></w:tcBorders></w:tcPr><w:p>${PARAGRAPH_END}</w:tc>`

		const markup = `<w:tr>${properties === "" ? "" : `<w:trPr>${properties}</w:trPr>`}${empty(before)}${cells.join("")}${empty(after)}</w:tr>`

		if (this.tableDepth === 1) this.spend(markup.length)

		return markup
	}

	private addCells(cells: number): void {
		this.cells += cells

		if (this.cells > MAX_TABLE_CELLS) throw new TextConversionError("tooLarge", `Tables past ${String(MAX_TABLE_CELLS)} cells.`)
	}

	private cell(node: number): string {
		const document = this.document
		let properties = ""
		const blocks: string[] = []
		const pending = this.pendingBreak
		const covered = this.covered
		const merge = this.child(this.child(node, "tcPr"), "vMerge")

		// A break ending a cell's last paragraph starts nothing outside the cell.
		this.pendingBreak = undefined
		this.covered ||= merge >= 0 && document.attribute(merge, "w:val") !== "restart"

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "tcPr") properties += this.memo("c", child, () => this.cellProperties(child))
			else this.block(child, blocks, () => this.lossy.add("sectionLayout"))
		}

		this.closeMarks(blocks)
		this.pendingBreak = pending
		this.covered = covered

		if (!blocks.some(block => block.startsWith("<w:p>") || block.startsWith("<w:p "))) blocks.push(`<w:p>${PARAGRAPH_END}`)

		return `<w:tc>${properties === "" ? "" : `<w:tcPr>${properties}</w:tcPr>`}${blocks.join("")}</w:tc>`
	}

	private cellProperties(tcPr: number): string {
		const document = this.document
		let properties = ""

		for (let item = document.firstChildElement(tcPr); item >= 0; item = document.nextSiblingElement(item)) {
			const name = document.localName(item)

			if (!CELL_PROPERTIES.has(name)) {
				if (name === "tcPrChange" || name === "cellIns" || name === "cellDel" || name === "cellMerge")
					this.lossy.add("trackedChange")
				else if (name !== "noWrap" && name !== "tcFitText" && name !== "headers") this.lossy.add("tableLayout")

				continue
			}

			if (name === "textDirection" && document.attribute(item, "w:val") !== "tbRl") {
				this.lossy.add("tableLayout")

				continue
			}

			if (name === "tcBorders") {
				properties += this.cellBorders(item)

				continue
			}

			if (name === "shd") {
				const value = document.attribute(item, "w:val")
				const fill = document.attribute(item, "w:fill")

				if (value !== undefined && value !== "clear" && value !== "solid" && value !== "nil") {
					this.lossy.add("tableLayout")

					if (fill !== undefined && fill !== "auto")
						properties += `<w:shd w:val="clear" w:color="auto" w:fill="${escapeAttribute(fill)}"/>`

					continue
				}
			}

			properties += this.clean(item)
		}

		return properties
	}

	private cellBorders(node: number): string {
		const document = this.document
		let out = ""

		for (let side = document.firstChildElement(node); side >= 0; side = document.nextSiblingElement(side)) {
			if (CELL_SIDES.has(document.localName(side))) out += this.clean(side)
			else this.lossy.add("tableLayout")
		}

		return out === "" ? "" : `<w:tcBorders>${out}</w:tcBorders>`
	}

	// --- Helpers ---

	private alternate(node: number): number {
		const document = this.document
		let fallback = -1

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			// The Office 2010 drawing branch (wps, wpg, wpc, wp14) is what the converter reads; others fall back.
			if (local === "Choice" && /^(?:wps|wpg|wpc|wp14|w14)(?:\s|$)/u.test(document.attribute(child, "Requires") ?? "")) return child
			if (local === "Fallback" && fallback < 0) fallback = child
		}

		return fallback
	}

	private child(node: number, local: string): number {
		const document = this.document

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			if (document.localName(child) === local) return child

		return -1
	}

	private descendant(node: number, local: string): number {
		return this.descendants(node, local, 1)[0] ?? -1
	}

	// Elements named `local` under `node`, in document order (not looking inside a match).
	private descendants(node: number, local: string, limit = Number.POSITIVE_INFINITY): number[] {
		const document = this.document
		const out: number[] = []
		const visit = (at: number): void => {
			for (let child = document.firstChildElement(at); child >= 0 && out.length < limit; child = document.nextSiblingElement(child)) {
				if (document.localName(child) === local) out.push(child)
				else visit(child)
			}
		}

		if (node >= 0) visit(node)

		return out
	}

	// The element's start tag attributes as markup, those with a kept prefix (or, with `only`, those named).
	private attributes(node: number, only?: readonly string[]): string {
		let out = ""

		for (const attribute of this.document.attributes(node)) {
			const name = attribute.name

			if (
				only !== undefined
					? !only.includes(name) && !only.includes(name.replace(/^w:/u, ""))
					: !KEPT_ATTRIBUTE_PREFIXES.has(prefixOf(name))
			)
				continue
			if (name.startsWith("xmlns")) continue

			const value = valueOf(this.document.localName(node), name, attribute.value)

			if (value === undefined) {
				this.lossy.add(this.document.localName(node) === "lang" ? "runFormat" : "unknownElement")

				continue
			}

			out += ` ${name}="${escapeAttribute(value)}"`
		}

		return out
	}

	// A border (a side of w:pBdr, w:tcBorders, w:tblBorders) the emitter draws: a style it has no form for (double,
	// thick, wave, art...) as a single line of its width, counted.
	private borderAttributes(node: number): string | undefined {
		const document = this.document

		if (!BORDER_CONTAINERS.has(document.localName(document.parent(node)))) return undefined

		const value = document.attribute(node, "w:val")

		if (value === undefined || BORDER_STYLES.has(value)) return undefined

		this.lossy.add("borderStyle")

		return this.attributes(node).replace(/ w:val="[^"]*"/u, ' w:val="single"')
	}

	// Spacing and indents with their East Asian forms (lines, characters) given way to the twips beside them
	// (or, without, left out and counted), and automatic spacing as `measured` writes a paragraph's (14 pt, counted;
	// "off" left out): the forms the emitter reads.
	private measuredAttributes(node: number): string | undefined {
		const document = this.document
		const local = document.localName(node)

		if ((local !== "ind" && local !== "spacing") || document.prefix(node) !== "w") return undefined

		const attributes = this.attributes(node)
		let changed = attributes
		let found = false

		changed = changed.replace(
			/ w:(beforeLines|afterLines|leftChars|rightChars|firstLineChars|hangingChars|startChars|endChars)="([^"]*)"/gu,
			(_match, name: string, value: string) => {
				found = true

				if (Number(value) !== 0 && document.attribute(node, `w:${name.replace(/Lines$|Chars$/u, "")}`) === undefined)
					this.lossy.add("paragraphFormat")

				return ""
			}
		)
		for (const [name, side] of [
			["beforeAutospacing", "before"],
			["afterAutospacing", "after"]
		] as const) {
			const value = document.attribute(node, `w:${name}`)

			if (value === undefined) continue

			found = true
			changed = changed.replace(new RegExp(` w:${name}="[^"]*"`, "u"), "")

			if (OFF.has(value)) continue

			// The twips beside it give way (` w:before="…"`, its value up to the closing quote).
			const at = changed.indexOf(` w:${side}="`)

			changed =
				at < 0
					? `${changed} w:${side}="280"`
					: `${changed.slice(0, at)} w:${side}="280"${changed.slice(changed.indexOf('"', at + side.length + 5) + 1)}`
			this.lossy.add("paragraphFormat")
		}

		return found ? changed : undefined
	}

	// An element re-serialized with the prefixes the lowered story declares.
	private clean(node: number): string {
		const document = this.document
		const name = document.name(node)

		if (!KEPT_PREFIXES.has(prefixOf(name))) return ""

		let out = `<${name}${this.measuredAttributes(node) ?? this.borderAttributes(node) ?? this.attributes(node)}`
		let inner = ""

		for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
			const kind = document.kind(child)

			if (kind === NodeKind.Element) {
				// A list level's number format within markup compatibility, as the level's own.
				const kept =
					name === "w:lvl" && document.localName(child) === "AlternateContent" ? levelNumberFormat(document, node) : child

				if (kept >= 0) inner += this.clean(kept)
			} else if (kind === NodeKind.Text || kind === NodeKind.CData) inner += escapeText(document.text(child))
		}

		out += inner === "" ? "/>" : `>${inner}</${name}>`

		return out
	}
}

// Border styles the emitter writes (inverse.ts BORDER_STYLES, nil and none); containers of border sides.
const BORDER_STYLES = new Set([
	"single",
	"dotted",
	"dashed",
	"threeDEngrave",
	"threeDEmboss",
	"inset",
	"outset",
	"dotDash",
	"dotDotDash",
	"nil",
	"none"
])
const BORDER_CONTAINERS = new Set(["pBdr", "tcBorders", "tblBorders"])

// Half-point measures (ST_HpsMeasure), the others in twips or EMU as their element has them.
const HALF_POINTS = new Set(["sz", "szCs", "kern", "position"])
// ISO/IEC 29500-1 Strict writes measures with units (ST_UniversalMeasure): as transitional numbers here.
const UNIT = /^(-?\d+(?:\.\d+)?)(mm|cm|in|pt|pc|pi)$/u
const POINTS_PER: Readonly<Record<string, number>> = { mm: 72 / 25.4, cm: 72 / 2.54, in: 72, pt: 1, pc: 12, pi: 12 }
const MEASURES = new Set([
	"w:val",
	"w:w",
	"w:h",
	"w:left",
	"w:right",
	"w:start",
	"w:end",
	"w:top",
	"w:bottom",
	"w:header",
	"w:footer",
	"w:gutter",
	"w:firstLine",
	"w:hanging",
	"w:before",
	"w:after",
	"w:line",
	"w:pos",
	"w:space"
])
// Elements whose w:val is an id, a name or text, never a measure.
const NAMING = new Set([
	"pStyle",
	"rStyle",
	"tblStyle",
	"basedOn",
	"next",
	"link",
	"name",
	"aliases",
	"styleLink",
	"numStyleLink",
	"lvlText"
])
// A language tag ST_Lang holds that BCP 47 does not (Word writes "es-ES_tradnl"): its language and region.
const LANGUAGE = /^([A-Za-z]{2,3})(?:-([A-Za-z]{2}|\d{3}))?/u

// An attribute value as the lowered story holds it; undefined to leave the attribute out.
function valueOf(element: string, name: string, value: string): string | undefined {
	if (element === "lang" && (name === "w:val" || name === "w:eastAsia" || name === "w:bidi")) {
		const match = LANGUAGE.exec(value)

		return match === null ? undefined : `${match[1] ?? ""}${match[2] === undefined ? "" : `-${match[2]}`}`
	}

	if (!MEASURES.has(name) || (name === "w:val" && NAMING.has(element))) return value

	const unit = UNIT.exec(value)

	if (unit !== null) {
		const points = Number(unit[1]) * (POINTS_PER[unit[2] ?? "pt"] ?? 1)

		return String(Math.round(HALF_POINTS.has(element) ? points * 2 : points * 20))
	}

	if (HALF_POINTS.has(element) && name === "w:val" && !/^-?\d+$/u.test(value)) return undefined
	// A font size is positive.
	if ((element === "sz" || element === "szCs") && name === "w:val" && Number(value) <= 0) return undefined

	return value
}

// A field instruction's code: its first word, upper case.
export function fieldCode(instruction: string): string {
	return (instruction.trim().split(/\s+/u)[0] ?? "").toUpperCase()
}

// HYPERLINK's target: its URL, its \l bookmark as the fragment, or both. Quoted text holds a backslash or quotation
// mark preceded by a backslash (ECMA-376 Part 1 §17.16.1).
export function hyperlinkTarget(instruction: string): string | undefined {
	const anchor = /\\l\s+"((?:[^"\\]|\\.)*)"|\\l\s+(\S+)/u.exec(instruction)
	const place = anchor === null ? undefined : `#${uriFragment(unescapeField(anchor[1]) ?? anchor[2] ?? "")}`
	const url = /HYPERLINK\s+"((?:[^"\\]|\\.)*)"|HYPERLINK\s+(\S+)/iu.exec(instruction)
	const found = unescapeField(url?.[1]) ?? url?.[2]
	const target = found === undefined || found === "" || found.startsWith("\\") ? undefined : found

	return target === undefined ? place : `${target}${place ?? ""}`
}

function unescapeField(text: string | undefined): string | undefined {
	return text?.replace(/\\([\\"])/gu, "$1")
}

// A link target as a URI (RFC 3986), encoded the way LibreOffice encodes one: a Windows path as a file URI, every other character
// percent-encoded as UTF-8 (RFC 3987 §3.1), a fragment's further "#" too; a relative reference whose first segment
// holds ":" behind "./" (RFC 3986 §4.2). Undefined for a target that names nothing: empty, or a scheme alone.
export function linkUri(target: string): string | undefined {
	let text = target.trim()

	if (/^[A-Za-z]:[\\/]/u.test(text)) text = `file:///${text.replaceAll("\\", "/")}`
	else if (text.startsWith("\\\\")) text = `file:${text.replaceAll("\\", "/")}`

	const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/u.exec(text)?.[0]

	if (text === "" || (scheme !== undefined && scheme.length === text.length)) return undefined

	// An IP literal's brackets (§3.2.2) stay in the authority only.
	const authority = scheme !== undefined && text.startsWith("//", scheme.length) ? scheme.length + 2 : -1
	const authorityLength = authority < 0 ? -1 : (/[/?#]|$/u.exec(text.slice(authority))?.index ?? 0)
	let out = ""
	let fragment = false

	for (let at = 0; at < text.length;) {
		const char = String.fromCodePoint(text.codePointAt(at) ?? 0)
		const kept =
			URI_CHARACTERS.includes(char) ||
			((char === "[" || char === "]") && at >= authority && at < authority + authorityLength) ||
			(char === "#" && !fragment) ||
			uriEscapeAt(text, at)

		if (char === "#") fragment = true

		out += kept ? char : percentEncoded(char)

		at += char.length
	}

	return scheme === undefined && /^[^/?#]*:/u.test(out) ? `./${out}` : out
}

// Run property children in schema order once rFonts was moved (sym).
function sortedRun(markup: string): string {
	const fonts = RUN_FONTS.exec(markup)?.[0]

	if (fonts === undefined) return markup

	const rest = markup.replace(fonts, "")
	const style = RUN_STYLE.exec(rest)?.[0] ?? ""

	return `${style}${fonts}${rest.slice(style.length)}`
}

function readAll(document: XmlDocument, container: number): Props {
	const props: Props = new Map()

	readProps(document, container, props)

	return props
}

// An xsd:boolean attribute that is on.
function isTrue(value: string | undefined): boolean {
	return value === "1" || value === "true"
}

// The outermost cell around `at` in `block` that another cell spans over, which is not written; -1 for none.
function continuedAround(block: string, at: number): number {
	let found = -1
	let closed = 0

	for (let end = at, cell = 0; end > 0 && cell >= 0; end = cell) {
		cell = block.lastIndexOf("<w:tc>", end - 1)

		if (cell < 0) break

		const within = block.slice(cell, end)

		closed += within.split("</w:tc>").length - 1

		if (closed > 0) closed--
		else if (CONTINUED_CELL.test(within)) found = cell
	}

	return found
}
