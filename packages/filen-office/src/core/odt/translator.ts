import { appendAll } from "../arrays"
import { NodeKind, type Namespaces, type XmlDocument } from "../xml/index"
import {
	canonicalAttributes,
	elementName,
	parseLength,
	type OdfDataStyle,
	type OdfPackage,
	type OdfStyleResolver,
	type OdfStyleSheet,
	type StyleScope
} from "../odf/index"
import { blockXml, MarkupFlow, paragraph, type Block, type Flow, type ParagraphBlock, type RawBlock } from "./flow"
import { deletedParagraphs } from "./changes"
import { dropCapSize, withCapSize } from "./dropCap"
import { Frames } from "./frames"
import { indexInstruction } from "./indexes"
import { listIndent, levelGeometry, Lists } from "./lists"
import { NUMBER_SWITCHES, ofOtherPage, otherPageSwitch } from "./numberFormats"
import { Pages } from "./pages"
import { modeRtl, paragraphProperties, runProperties, type Attributes, type PropsSink } from "./props"
import { StyleMapper, textOver, type SpanLook } from "./styles"
import { translateTable } from "./tables"
import type { OdtLossyReason, OdtTableSpacing } from "./types"
import { OdtScanError } from "./scan"
import { esc, escText, PartWriter, REL, twips } from "./wml"

// Nested blocks and spans (each frame, table cell, note or list level adds about two).
const MAX_NESTING = 128
// What one translation does at most: nodes translated again as copies of repeated table rows and cells (every node a
// copy holds, a nested table's copies again within their own), and characters of text (spaces of text:s included).
// Content outside copies is bounded by content.xml itself; past either, a tiny file would expand into unbounded work:
// the document is refused as malformed. A row repeated 1,000 times across 63 cells of a few nodes each stays inside.
const MAX_COPIED_NODES = 1_000_000
const MAX_CHARACTERS = 64 * 1024 * 1024
// What a deleted paragraph writes around its own markup, author and date, about: charged each time a deletion is written
// again (its text is in content.xml once).
const DELETED_PARAGRAPH = 128
// A tracked change's author as read, at most: every run and paragraph mark of the change names it again.
const MAX_AUTHOR = 255
// The first pPr child w:spacing comes before (ECMA-376 Part 1 §17.3.1.26): w:ind ... w:cnfStyle.
const AFTER_SPACING =
	/<w:(?:ind|contextualSpacing|mirrorIndents|suppressOverlap|jc|textDirection|textAlignment|textboxTightWrap|outlineLvl|divId|cnfStyle)[\s/>]/u

// The ODT body and stories as WordprocessingML. Blocks come from the body scanner a batch at a time (or from
// styles.xml for headers and footers); the translator reads them through `document`/`namespaces`, which
// point at whichever tree holds the element being translated.

export interface TranslatorSettings {
	readonly tabsRelativeToIndent: boolean
	// What the style caches keep at most (StyleOptions.keepAtMost): a document read once, in order.
	readonly keepAtMost?: number
}

// Where a paragraph sits in a list.
export interface ListContext {
	readonly instance: ReturnType<Lists["open"]>
	// 1-based nesting level.
	readonly level: number
	// The list item's first paragraph gets the label; later ones (and list headers) are indented without.
	labelled: boolean
}

interface Revision {
	readonly author: string
	readonly date: string
}

interface ChangeRecord extends Revision {
	readonly kind: "insertion" | "deletion" | "format"
	// For a deletion: the paragraphs it holds, in order. Where it holds more than one, it took the paragraph marks
	// between them: the first paragraph's text ends the paragraph the change mark is in, the last's begins the one
	// after (Part 3 §5.5.8).
	readonly paragraphs: readonly DeletedParagraph[]
	// For a deletion: it holds paragraphs and lists of them only, which `paragraphs` shows whole.
	readonly whole: boolean
	// For a deletion: a change mark named it already.
	written: boolean
}

interface DeletedParagraph {
	// Its paragraph properties (pPr content before rPr): those before numbering (w:numPr) and after, and its paragraph
	// mark's run properties.
	readonly head: string
	readonly tail: string
	readonly markRPr: string
	// Its text as runs (w:delText).
	readonly runs: string
}

// Elements that carry nothing to show or are read elsewhere.
const IGNORED_BLOCKS: ReadonlySet<string> = new Set([
	"text:sequence-decls",
	"text:variable-decls",
	"text:user-field-decls",
	"text:dde-connection-decls",
	"text:soft-page-break",
	"table:calculation-settings",
	"table:content-validations",
	"table:label-ranges",
	"text:alphabetical-index-auto-mark-file",
	"office:event-listeners"
])

export const PASS_THROUGH_INLINE: ReadonlySet<string> = new Set([
	"text:meta",
	"text:ruby-base",
	"text:date",
	"text:time",
	"text:title",
	"text:subject",
	"text:author-name",
	"text:author-initials",
	"text:file-name",
	"text:template-name",
	"text:sheet-name",
	"text:chapter",
	"text:initial-creator",
	"text:creation-date",
	"text:creation-time",
	"text:description",
	"text:keywords",
	"text:editing-cycles",
	"text:editing-duration",
	"text:print-date",
	"text:print-time",
	"text:printed-by",
	"text:modification-date",
	"text:modification-time",
	"text:creator",
	"text:word-count",
	"text:paragraph-count",
	"text:character-count",
	"text:table-count",
	"text:image-count",
	"text:object-count",
	"text:drop-down",
	"text:text-input",
	"text:placeholder",
	"text:sender-firstname",
	"text:sender-lastname",
	"text:sender-company",
	"text:sender-email",
	"text:sender-street",
	"text:sender-city",
	"text:sender-postal-code",
	"text:sender-country",
	"text:sender-phone-work",
	"text:sender-fax",
	"text:sender-title",
	"text:sender-position",
	"text:sender-initials",
	"text:sender-phone-private",
	"text:sender-state-or-province",
	"text:measure",
	"text:script",
	"text:execute-macro",
	"text:dde-connection",
	"text:alphabetical-index-mark",
	"field:fieldmark"
])

// Fields whose shown result is kept as text with no WordprocessingML field behind it.
export const FIELDS_AS_TEXT: ReadonlySet<string> = new Set([
	"text:sequence",
	"text:variable-get",
	"text:variable-set",
	"text:variable-input",
	"text:user-field-get",
	"text:user-field-input",
	"text:expression",
	"text:conditional-text",
	"text:database-display",
	"text:database-name",
	"text:database-next",
	"text:database-row-number",
	"text:database-row-select",
	"text:user-defined",
	"text:table-formula"
])

const SKIPPED_INLINE: ReadonlySet<string> = new Set([
	"text:soft-page-break",
	"text:alphabetical-index-mark-start",
	"text:alphabetical-index-mark-end",
	"text:toc-mark",
	"text:toc-mark-start",
	"text:toc-mark-end",
	"text:user-index-mark",
	"text:user-index-mark-start",
	"text:user-index-mark-end",
	"field:fieldmark-start",
	"field:fieldmark-end",
	"text:hidden-paragraph",
	"draw:glue-point"
])

// The text base of a paragraph's runs: its style's key, own text properties and font size.
interface TextBase {
	readonly styleKey: string
	readonly text: Attributes
	readonly fontSize: number
}

// The spans and links around text: the path of their styles, the look they make together and the w:rsidR naming the
// source span.
interface SpanContext extends SpanLook {
	readonly key: string
	readonly origin?: string
}

// Whitespace and run state while a paragraph's content is walked (Part 3 §6.1.2).
interface InlineState {
	// No character written yet, or the last one written was a collapsible space.
	trimLeading: boolean
}

class Runs {
	private out = ""
	private text = ""
	private rPr = ""
	// The run's origin attribute (w:rsidR naming the text:span it came from), "" for none.
	private origin = ""
	private readonly translator: Translator

	constructor(translator: Translator) {
		this.translator = translator
	}

	// The paragraph's first characters taken apart as its drop cap, while it takes them: `remaining` characters (code
	// points), or up to the first white space for a word.
	private cap: { readonly runs: Runs; remaining: number; readonly word: boolean; readonly size: number; taken: boolean } | undefined

	startCap(length: number | "word", size: number): void {
		this.cap = {
			runs: new Runs(this.translator),
			remaining: length === "word" ? Infinity : length,
			word: length === "word",
			size,
			taken: false
		}
	}

	// The drop cap's runs, undefined where it took no text.
	takeCap(): string | undefined {
		const cap = this.cap

		if (cap === undefined) return undefined

		this.release()
		this.cap = undefined

		return cap.taken ? cap.runs.result() : undefined
	}

	// A drop cap that took no text is none: the markers it holds go back to the paragraph, in their place (nothing
	// else came to the paragraph while the drop cap took what came).
	private release(): void {
		const cap = this.cap

		if (cap === undefined || cap.taken) return

		this.flush()
		this.out += cap.runs.result()
		this.cap = undefined
	}

	private capture(text: string, rPr: string, origin: string): string {
		const cap = this.cap

		if (cap === undefined || cap.remaining === 0) return text

		let k = 0

		while (k < text.length && cap.remaining > 0) {
			const code = text.charCodeAt(k)

			if (cap.word && (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0xa0 || code === 0x3000)) {
				cap.remaining = 0

				break
			}

			k += code >= 0xd800 && code < 0xdc00 && k + 1 < text.length ? 2 : 1
			cap.remaining--
		}

		if (k === 0) {
			if (cap.remaining === 0) this.release()

			return text
		}

		// Flushed at once: a tracked insertion open now wraps them.
		cap.runs.addText(text.slice(0, k), withCapSize(rPr, cap.size), origin)
		cap.runs.flush()
		cap.taken = true

		return text.slice(k)
	}

	// Anything but text and markers ends the drop cap: before its first characters, the paragraph has none (they
	// would show before what comes first).
	private endCap(): void {
		if (this.cap === undefined) return

		this.cap.remaining = 0
		this.release()
	}

	addText(text: string, rPr: string, origin = ""): void {
		if (this.cap !== undefined) text = this.capture(text, rPr, origin)
		if (text === "") return

		this.translator.spendCharacters(text.length)

		if (rPr !== this.rPr || origin !== this.origin) this.flush()

		this.rPr = rPr
		this.origin = origin
		this.text += text
	}

	addRun(inner: string, rPr: string, origin = ""): void {
		this.endCap()
		this.flush()
		this.out += this.wrap(`<w:r${origin}>${this.properties(rPr)}${inner}</w:r>`)
	}

	addRaw(markup: string): void {
		this.endCap()
		this.flush()
		this.out += markup

		if (markup.startsWith("<w:hyperlink") || (markup.startsWith("<w:fldSimple") && !markup.endsWith("/>"))) this.wrappers++
		else if (markup === "</w:hyperlink>" || markup === "</w:fldSimple>") this.wrappers--
	}

	// The runs a frame or shape in a paragraph is read as: in a tracked insertion, inserted with its text (as LibreOffice
	// records a picture put in).
	addFrame(markup: string): void {
		this.addRaw(markup === "" ? "" : this.wrap(markup))
	}

	// Wrappers open where the walk is (a hyperlink, a simple field around text): no paragraph ends inside one.
	private wrappers = 0

	get wrapped(): boolean {
		return this.wrappers > 0
	}

	// The paragraphs a deletion across paragraph marks ended before the last (ECMA-376 Part 1 §17.13.5.15): each its
	// content, its mark's revision (w:del) and the properties of the paragraph after it.
	readonly ended: { readonly content: string; readonly mark: string; readonly next: DeletedParagraph }[] = []

	endParagraph(mark: string, next: DeletedParagraph): void {
		this.endCap()
		this.flush()
		this.ended.push({ content: this.out, mark, next })
		this.out = ""
	}

	// A run's properties. Inside a tracked formatting change (Part 3 §5.5.6 text:format-change), which records no
	// formatting it replaced, the change's w:rPrChange (ECMA-376 Part 1 §17.13.5.31) holds the formatting the run has.
	private properties(rPr: string): string {
		const format = this.translator.deleting ? undefined : this.translator.formatChange
		const all =
			format === undefined ? rPr : `${rPr}<w:rPrChange ${this.translator.revision(format)}><w:rPr>${rPr}</w:rPr></w:rPrChange>`

		return all === "" ? "" : `<w:rPr>${all}</w:rPr>`
	}

	// A bookmark or comment range boundary: one at a drop cap's letters stays with them, in its place.
	addMarker(markup: string): void {
		const cap = this.cap

		if (cap !== undefined && cap.remaining > 0) {
			cap.runs.addRaw(markup)

			return
		}

		this.flush()
		this.out += markup
	}

	flush(): void {
		if (this.text === "") return

		let inner = ""
		let from = 0
		const text = this.text
		const tag = this.translator.deleting ? "w:delText" : "w:t"

		for (let k = 0; k < text.length; k++) {
			const code = text.charCodeAt(k)

			if (code !== 0xad && code !== 0x2011) continue
			if (k > from) inner += `<${tag} xml:space="preserve">${escText(text.slice(from, k))}</${tag}>`

			inner += code === 0xad ? "<w:softHyphen/>" : "<w:noBreakHyphen/>"
			from = k + 1
		}

		if (from < text.length) inner += `<${tag} xml:space="preserve">${escText(text.slice(from))}</${tag}>`

		this.out += this.wrap(`<w:r${this.origin}>${this.properties(this.rPr)}${inner}</w:r>`)
		this.text = ""
	}

	result(): string {
		this.flush()

		return this.out
	}

	private wrap(run: string): string {
		const insertion = this.translator.insertion

		return insertion === undefined ? run : `<w:ins ${this.translator.revision(insertion)}>${run}</w:ins>`
	}
}

export class Translator implements PropsSink {
	readonly sheet: OdfStyleSheet
	readonly resolver: OdfStyleResolver
	readonly odf: OdfPackage
	readonly styles: StyleMapper
	readonly lists: Lists
	readonly pages: Pages
	readonly frames: Frames
	readonly settings: TranslatorSettings
	document!: XmlDocument
	namespaces!: Namespaces
	scope: StyleScope = "content"

	// Relationships beyond the document's fixed ones: every part's, which word/document.xml names, and those of each
	// story part by its name in word/. An id is the same in both.
	readonly relationships: string[] = []
	readonly storyRelationships = new Map<string, string[]>()
	// The story part being translated; undefined: the body.
	private storyPart: string | undefined = undefined
	// The story parts.
	readonly footnotes = new PartWriter()
	readonly endnotes = new PartWriter()
	readonly comments = new PartWriter()
	commentCount = 0
	// Each office:annotation by comment id: its office:name, the name LibreOffice's loext:parent-name gives of the
	// comment it answers, and its loext:resolved.
	readonly annotations: { readonly name: string | undefined; readonly parent: string | undefined; readonly resolved: boolean }[] = []
	noteCount = 0
	endnoteCount = 0
	// The text:id of each note that has one, by kind and id (OdtTranslation.noteIds).
	readonly noteIds = new Map<string, string>()
	private nextRelationship = 100
	private nextId = 1
	// Blocks and spans open (see enter).
	private depth = 0
	// What the translation has done so far, against MAX_COPIED_NODES and MAX_CHARACTERS.
	private copiedNodes = 0
	private characters = 0
	private readonly bookmarkIds = new Map<string, number>()
	private readonly changes = new Map<string, ChangeRecord>()
	// Comment ranges open where the walk is (office:annotation name to comment id), of the story being translated.
	private openAnnotations = new Map<string, number>()
	// The tracked insertion open where the walk is: each run and paragraph mark it covers gets a w:ins of its own id.
	insertion: Revision | undefined = undefined
	// The tracked formatting change open where the walk is: each run it covers gets a w:rPrChange of its own id.
	formatChange: Revision | undefined = undefined
	deleting = false

	// Lossy reasons of the top-level block being translated, and across the document.
	readonly blockLossy = new Set<OdtLossyReason>()
	readonly lossyCounts = new Map<OdtLossyReason, number>()
	readonly objectKinds = new Map<string, number>()
	// Frames anchored to the page, waiting for the next paragraph to carry them.
	readonly pendingAnchors: string[] = []
	// A page break the last block asked for after itself (fo:break-after).
	breakAfter = false
	// Tables of the body with space above or below, by block index (OdtTranslation.tableSpacing); the body's last
	// paragraph (its style name), and a table's space below waiting for the paragraph after it.
	readonly tableSpacing = new Map<number, OdtTableSpacing>()
	private lastParagraph: ParagraphBlock | undefined = undefined
	private lastParagraphStyle: string | undefined = undefined
	private spaceBelow: { readonly table: Block; readonly twips: number } | undefined = undefined
	// The available width of the story being translated (points), for relative table widths.
	readonly widths: number[] = []
	// The direction a paragraph's "page" writing mode takes when a header or footer, table cell or frame sets it
	// (true right to left); undefined: the current section's page.
	direction: boolean | undefined = undefined

	constructor(odf: OdfPackage, sheet: OdfStyleSheet, resolver: OdfStyleResolver, settings: TranslatorSettings) {
		this.odf = odf
		this.sheet = sheet
		this.resolver = resolver
		this.settings = settings
		this.styles = new StyleMapper(sheet, resolver, {
			tabsRelativeToIndent: settings.tabsRelativeToIndent,
			...(settings.keepAtMost === undefined ? {} : { keepAtMost: settings.keepAtMost })
		})
		this.lists = new Lists(sheet, resolver, href => this.frames.mediaPart(href))
		this.pages = new Pages(this)
		this.frames = new Frames(this)
	}

	lossy(reason: OdtLossyReason): void {
		this.blockLossy.add(reason)
	}

	// Ends a top-level block's bookkeeping: its lossy reasons, counted for the document.
	takeLossy(): OdtLossyReason[] {
		const reasons = [...this.blockLossy]

		for (const reason of reasons) this.lossyCounts.set(reason, (this.lossyCounts.get(reason) ?? 0) + 1)

		this.blockLossy.clear()

		return reasons
	}

	// Reasons outside any block (styles.xml's defaults and common styles, note settings): each counts once
	// where no block had it.
	takeDocumentLossy(): void {
		for (const reason of this.blockLossy) if (!this.lossyCounts.has(reason)) this.lossyCounts.set(reason, 1)

		this.blockLossy.clear()
	}

	id(): number {
		return this.nextId++
	}

	// The state a top-level block of the body starts in, as a key: the master page it is on; undefined when it
	// carries more than that (a page break, a table's space below or frames waiting for the next paragraph, an
	// annotation or tracked change open, columns).
	blockState(): string | undefined {
		if (
			this.breakAfter ||
			this.spaceBelow !== undefined ||
			this.pendingAnchors.length > 0 ||
			this.openAnnotations.size > 0 ||
			this.insertion !== undefined ||
			this.formatChange !== undefined ||
			this.deleting ||
			this.depth !== 0
		)
			return undefined

		return this.pages.plainMaster()
	}

	// Whether what was translated left nothing a later block reads (lists, notes, comments, relationships, ids,
	// bookmarks, tracked changes, pictures, sections, header and footer parts, a table's space that its neighbours
	// carry) and ends in state `state`.
	leftAsIn(state: string): boolean {
		return (
			this.lists.empty &&
			this.tableSpacing.size === 0 &&
			this.noteCount === 0 &&
			this.endnoteCount === 0 &&
			this.commentCount === 0 &&
			this.relationships.length === 0 &&
			this.nextRelationship === 100 &&
			this.nextId === 1 &&
			this.bookmarkIds.size === 0 &&
			this.changes.size === 0 &&
			this.objectKinds.size === 0 &&
			this.frames.media.length === 0 &&
			this.pages.sections.length === 0 &&
			this.pages.parts.size === 0 &&
			this.blockState() === state
		)
	}

	relationship(type: string, target: string, external: boolean): string {
		const id = `rId${this.nextRelationship++}`
		const markup = `<Relationship Id="${id}" Type="${REL}${type}" Target="${esc(target)}"${external ? ' TargetMode="External"' : ""}/>`

		this.relationships.push(markup)

		if (this.storyPart !== undefined) {
			const own = this.storyRelationships.get(this.storyPart)

			if (own === undefined) this.storyRelationships.set(this.storyPart, [markup])
			else own.push(markup)
		}

		return id
	}

	name(node: number): string {
		return elementName(this.document, this.namespaces, node)
	}

	attributes(node: number): Map<string, string> {
		return canonicalAttributes(this.document, this.namespaces, node)
	}

	get width(): number {
		return this.widths[this.widths.length - 1] ?? this.pages.textWidth
	}

	// --- Blocks ---

	// The block-level children of `container` (a list item, cell, note body, text box, section, region).
	blocks(container: number, flow: Flow, list?: ListContext): void {
		for (let child = this.document.firstChildElement(container); child >= 0; child = this.document.nextSiblingElement(child)) {
			this.block(child, flow, list)
		}
	}

	// The blocks of a story of its own (a cell, note body, text box, header or footer): comment ranges it opens end in
	// it, as ranges of the body end in the body.
	storyBlocks(container: number, flow: Flow): void {
		const outer = this.openAnnotations
		const inIndex = this.inIndex

		this.openAnnotations = new Map()
		this.inIndex = false
		this.blocks(container, flow)
		this.closeOpenAnnotations(flow)
		this.openAnnotations = outer
		this.inIndex = inIndex
	}

	// A header or footer, translated where a page style first takes it, which can be in the middle of a body block: what
	// that block has open (frames waiting for its paragraph, its offsets in content.xml, a tracked change, a page break
	// or a table's space below) stays the body's. `part`: the part it is, by its name in word/.
	regionBlocks(container: number, flow: Flow, part: string): void {
		const saved = {
			story: this.storyPart,
			blockBase: this.blockBase,
			insertion: this.insertion,
			formatChange: this.formatChange,
			deleting: this.deleting,
			breakAfter: this.breakAfter,
			spaceBelow: this.spaceBelow
		}
		const anchors = this.pendingAnchors.splice(0)

		this.storyPart = part
		this.blockBase = undefined
		this.insertion = undefined
		this.formatChange = undefined
		this.deleting = false
		this.breakAfter = false
		this.spaceBelow = undefined
		this.storyBlocks(container, flow)

		// Frames of the region anchored to the page with no paragraph after them.
		if (this.pendingAnchors.length > 0) {
			flow.add(paragraph("", "", this.pendingAnchors.join("")))
			this.pendingAnchors.length = 0
		}

		appendAll(this.pendingAnchors, anchors)
		this.storyPart = saved.story
		this.blockBase = saved.blockBase
		this.insertion = saved.insertion
		this.formatChange = saved.formatChange
		this.deleting = saved.deleting
		this.breakAfter = saved.breakAfter
		this.spaceBelow = saved.spaceBelow
	}

	// Comment ranges no office:annotation-end closed: ended after the content of the story's last paragraph.
	closeOpenAnnotations(flow: Flow): void {
		if (this.openAnnotations.size === 0) return

		const runs = new Runs(this)

		for (const id of this.openAnnotations.values()) this.closeAnnotation(id, runs)

		this.openAnnotations.clear()
		flow.appendToLast(runs.result())
	}

	// The index being translated as a TOC field: its code goes before its first entry's content, its end after its
	// last entry's (entries are siblings, as a table of contents built as paragraphs has them).
	private indexEntries:
		| { readonly document: XmlDocument; readonly first: number; readonly last: number; readonly instruction: string }
		| undefined = undefined
	// Whether the document holds table-of-contents marks anywhere (text:toc-mark, text:toc-mark-start): settled for the
	// whole of content.xml before an index of it is translated (translate.ts), as batches each hold only part of it.
	// Unsettled, an index is kept as the entries it shows, which loses none.
	tocMarks: boolean | undefined = undefined
	// The names of the office:annotation-ends of content.xml, settled as tocMarks is before a batch with a named
	// annotation is translated; those of styles.xml.
	annotationEnds: ReadonlySet<string> | undefined = undefined
	private regionEnds: ReadonlySet<string> | undefined = undefined

	// An index as a TOC field: its entries paragraphs only, at least one; undefined for one kept as the entries it shows.
	private indexField(node: number): { readonly first: number; readonly last: number; readonly instruction: string } | undefined {
		const document = this.document
		const children = function* (parent: number): Generator<number> {
			for (let child = document.firstChildElement(parent); child >= 0; child = document.nextSiblingElement(child)) yield child
		}
		const instruction = indexInstruction(
			{
				name: child => this.name(child),
				attributes: child => this.attributes(child),
				children,
				styleName: name => {
					const style = this.sheet.commonStyle("paragraph", name)

					if (style === undefined) return undefined

					return name === this.styles.defaultParagraphStyle ? "Normal" : (style.displayName ?? style.name)
				},
				hasTocMarks: () => this.tocMarks ?? true
			},
			node
		)

		if (instruction === undefined) return undefined

		let first = -1
		let last = -1
		// Entries are paragraphs, in lists or not (their translations are sibling paragraphs either way). Lists nest no
		// deeper than the translator nests blocks.
		const entries = (parent: number, list: boolean, depth: number): boolean => {
			if (depth > MAX_NESTING) throw new OdtScanError("Content is nested too deeply")

			for (const child of children(parent)) {
				const name = this.name(child)

				if (name === "text:soft-page-break" || (!list && name === "text:index-title")) continue

				if (name === "text:p" || name === "text:h") {
					if (first < 0) first = child

					last = child
				} else if (name === "text:list" || (list && (name === "text:list-item" || name === "text:list-header"))) {
					if (!entries(child, true, depth + 1)) return false
				} else return false
			}

			return true
		}

		for (const body of children(node))
			if (this.name(body) === "text:index-body" && !entries(body, false, this.depth + 1)) return undefined

		return first < 0 ? undefined : { first, last, instruction }
	}

	// Whether the current document holds a table of contents and table-of-contents marks.
	tocNames(): { readonly index: boolean; readonly marks: boolean } {
		const document = this.document
		let index = false
		let marks = false

		for (let node = 0; node < document.count && !marks; node++) {
			if (document.kind(node) !== NodeKind.Element) continue

			const local = document.localName(node)

			if (local !== "table-of-content" && local !== "toc-mark" && local !== "toc-mark-start") continue

			const name = this.name(node)

			if (name === "text:table-of-content") index = true
			else if (name === "text:toc-mark" || name === "text:toc-mark-start") marks = true
		}

		return { index, marks }
	}

	// The names annotations and office:annotation-ends have in the document held now.
	annotationsHeld(): { readonly named: ReadonlySet<string>; readonly ended: ReadonlySet<string> } {
		const document = this.document
		const named = new Set<string>()
		const ended = new Set<string>()

		for (let node = 0; node < document.count; node++) {
			if (document.kind(node) !== NodeKind.Element) continue

			const local = document.localName(node)

			if (local !== "annotation" && local !== "annotation-end") continue

			const name = this.name(node)
			const own = this.attributes(node).get("office:name")

			if (own !== undefined && name === "office:annotation") named.add(own)
			else if (own !== undefined && name === "office:annotation-end") ended.add(own)
		}

		return { named, ended }
	}

	// Whether a named annotation marks a range: with no office:annotation-end of its name it marks a point, as LibreOffice
	// writes and reads one.
	private marksRange(name: string): boolean {
		if (this.scope !== "styles") return this.annotationEnds?.has(name) ?? true

		return (this.regionEnds ??= this.annotationsHeld().ended).has(name)
	}

	// One block element, its translation added to `flow`.
	block(node: number, flow: Flow, list?: ListContext): void {
		this.enter()
		this.blockAt(node, flow, list)
		this.leave()
	}

	// Blocks and spans nest through frames, tables, notes and lists; past MAX_NESTING the document is refused as
	// malformed rather than overflowing the stack (a worker's is smaller than Node's).
	enter(): void {
		if (++this.depth > MAX_NESTING) throw new OdtScanError("Content is nested too deeply")
	}

	leave(): void {
		this.depth--
	}

	// A copy of a repeated table row or cell about to be translated anew: charged every node it holds (elements, text,
	// comments alike; nodes are numbered in document order, so its subtree is the run up to the node after it).
	spendCopy(node: number): void {
		const document = this.document
		let after = document.count

		for (let n = node; n >= 0; n = document.parent(n)) {
			const next = document.nextSibling(n)

			if (next >= 0) {
				after = next
				break
			}
		}

		if ((this.copiedNodes += after - node) > MAX_COPIED_NODES)
			throw new OdtScanError("Repeated table rows expand past what can be translated")
	}

	spendCharacters(count: number): void {
		if ((this.characters += count) > MAX_CHARACTERS) throw new OdtScanError("Text expands past what can be translated")
	}

	// The attributes of a revision (w:ins, w:del, w:rPrChange), charged each time: a change names its author and date at
	// every run and paragraph mark it covers.
	revision(change: Revision): string {
		const named = `w:author="${esc(change.author)}" w:date="${esc(change.date)}"`

		this.spendCharacters(named.length)

		return `w:id="${this.id()}" ${named}`
	}

	// A deletion about to be written at a change mark. Its first mark in the text writes what content.xml holds; each
	// further one writes that markup again, as does any in a deletion's own text, which is written with that deletion:
	// charged before any of it is built.
	private spendDeletion(record: ChangeRecord): void {
		if (record.written || this.deleting)
			for (const item of record.paragraphs)
				this.spendCharacters(DELETED_PARAGRAPH + item.head.length + item.tail.length + item.markRPr.length + item.runs.length)

		record.written = true
	}

	private blockAt(node: number, flow: Flow, list?: ListContext): void {
		const name = this.name(node)

		switch (name) {
			case "text:p":
				this.paragraph(node, false, flow, list)
				break
			case "text:h":
				this.paragraph(node, true, flow, list)
				break
			case "text:list":
				this.list(node, flow, list)
				break
			case "text:numbered-paragraph":
				this.lossy("listLevel")
				this.blocks(node, flow)
				break
			case "table:table":
				translateTable(this, node, flow)
				break
			case "text:section":
				this.section(node, flow, list)
				break
			case "text:table-of-content":
			case "text:alphabetical-index":
			case "text:illustration-index":
			case "text:table-index":
			case "text:object-index":
			case "text:user-index":
			case "text:bibliography": {
				const field = this.indexField(node)

				if (field === undefined) this.lossy("index")
				else this.indexEntries = { document: this.document, ...field }

				this.inIndex = this.scope === "content"

				for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) {
					if (this.name(child) === "text:index-body") this.blocks(child, flow, list)
				}

				this.indexEntries = undefined
				this.inIndex = false
				break
			}
			case "text:index-title": {
				const inIndex = this.inIndex

				this.inIndex = false
				this.blocks(node, flow, list)
				this.inIndex = inIndex
				break
			}
			case "text:index-body":
				this.blocks(node, flow, list)
				break
			case "text:tracked-changes":
				this.trackedChanges(node)
				break
			case "draw:frame":
			case "draw:custom-shape":
			case "draw:rect":
			case "draw:ellipse":
			case "draw:circle":
			case "draw:line":
			case "draw:polyline":
			case "draw:polygon":
			case "draw:path":
			case "draw:connector":
			case "draw:g":
			case "draw:a":
			case "draw:caption":
			case "draw:measure":
			case "dr3d:scene":
				// Frames anchored to the page sit in the body: the next paragraph carries them.
				this.pageFrame(node)
				break
			case "draw:control":
				// A push button bound to a Basic procedure is drawn; another control is not.
				if (this.frames.drawsControl(node)) this.pageFrame(node)
				else this.lossy("unknownElement")
				break
			case "text:change": {
				// A deletion between blocks (Part 3 §5.5.8.4): each deleted paragraph shown deleted, its mark too
				// (ECMA-376 Part 1 §17.13.5.15), so rejecting it brings the paragraphs back.
				const record = this.changes.get(this.attributes(node).get("text:change-id") ?? "")

				// What a paragraph cannot show (a table) is left out.
				if (record?.kind === "deletion" && !record.whole) this.lossy("trackedChange")

				if (record?.kind === "deletion" && record.paragraphs.some(item => item.runs !== "")) {
					this.spendDeletion(record)

					for (const item of record.paragraphs)
						flow.add(
							paragraph(
								`${item.head}${item.tail}`,
								`<w:del ${this.revision(record)}/>${item.markRPr}`,
								item.runs === "" ? "" : `<w:del ${this.revision(record)}>${item.runs}</w:del>`
							)
						)
				}

				break
			}
			case "text:change-start":
			case "text:change-end":
				this.inlineChange(name, this.attributes(node))
				break
			case "text:bookmark":
			case "text:bookmark-start":
			case "text:bookmark-end":
				this.lossy("bookmark")
				break
			case "office:forms":
				// Read for the push buttons that controls draw (in any later content batch); shows nothing itself.
				this.frames.readForms(node)
				break
			default:
				if (!IGNORED_BLOCKS.has(name)) {
					this.lossy("unknownElement")
					this.blocks(node, flow, list)
				}
		}
	}

	// Whether what is translated is an entry of an index of the body, not its title, nor a text box or a note in an
	// entry: what the writer finds between the ends of a TOC field (tocSpans; an index read as none is locked).
	private inIndex = false

	// Those waiting before it are the next paragraph's, not those of a text box's own.
	private pageFrame(node: number): void {
		const waiting = this.pendingAnchors.splice(0)
		const markup = this.frames.translate(node, "page")

		this.pendingAnchors.unshift(...waiting, markup)
	}

	private list(node: number, flow: Flow, outer: ListContext | undefined): void {
		const attributes = this.attributes(node)
		const styleName = attributes.get("text:style-name")
		let instance = outer?.instance

		if (outer === undefined || (styleName !== undefined && styleName !== outer.instance?.style)) {
			const name = styleName ?? outer?.instance?.style

			instance =
				name === undefined
					? undefined
					: this.lists.open(
							name,
							this.scope,
							attributes.get("text:continue-numbering") === "true",
							attributes.get("text:continue-list"),
							attributes.get("xml:id"),
							this
						)
		}

		const level = (outer?.level ?? 0) + 1

		if (level > 9) this.lossy("listLevel")

		for (let item = this.document.firstChildElement(node); item >= 0; item = this.document.nextSiblingElement(item)) {
			const itemName = this.name(item)

			if (itemName !== "text:list-item" && itemName !== "text:list-header") {
				if (itemName !== "text:soft-page-break") this.lossy("unknownElement")

				continue
			}

			const start = Number(this.attributes(item).get("text:start-value") ?? "NaN")

			if (instance !== undefined && Number.isInteger(start)) this.lists.restart(instance, Math.min(level, 9) - 1, start)

			this.blocks(item, flow, { instance, level, labelled: itemName === "text:list-header" })
		}
	}

	private section(node: number, flow: Flow, list: ListContext | undefined): void {
		const steps = this.sectionSteps(node, flow, list)

		while (steps.next().done !== true) continue
	}

	// As block, a step given between the blocks of a section (one can hold most of a document).
	// The offset in content.xml of the parsed document's byte 0 for the block being translated (undefined: no
	// offsets are known, as in styles.xml or a run read on its own).
	blockBase: number | undefined

	private readonly untranslatedSpans = new Map<string, boolean>()

	// Whether a span style says what its WordprocessingML does not (props.ts: untranslatedText).
	private untranslatedSpan(name: string): boolean {
		// Automatic styles of content.xml and styles.xml are apart and reuse names.
		const key = `${this.scope}\u0000${name}`
		let found = this.untranslatedSpans.get(key)

		if (found === undefined) {
			let lossy = false

			runProperties(this.sheet, this.styles.text(name, this.scope).own, {
				lossy: reason => (lossy ||= reason === "untranslatedText")
			})
			found = lossy
			this.untranslatedSpans.set(key, found)
		}

		return found
	}

	*blockSteps(node: number, flow: Flow): Generator<void> {
		if (this.name(node) !== "text:section") {
			this.block(node, flow)

			return
		}

		this.enter()
		yield* this.sectionSteps(node, flow, undefined)
		this.leave()
	}

	private *sectionSteps(node: number, flow: Flow, list: ListContext | undefined): Generator<void> {
		const attributes = this.attributes(node)

		const display = attributes.get("text:display")

		if (display === "none") return

		if (display === "condition") {
			// Hidden while its condition is true (Part 3 §5.4): only a constant one is known; one that is not stays hidden,
			// flagged.
			const hidden = constantCondition(attributes.get("text:condition"))

			if (hidden === undefined) this.lossy("sectionProperties")
			if (hidden !== false) return
		}

		if (attributes.get("text:protected") === "true") this.lossy("sectionProperties")

		const style = this.sheet.style("section", attributes.get("text:style-name") ?? "", this.scope)
		const properties = style?.properties.get("section")
		const columns = properties?.children.find(child => child.name === "style:columns")
		const count = Number(columns?.attributes.get("fo:column-count") ?? "1") || 1

		if (
			properties?.attributes.get("text:dont-balance-text-columns") === "true" ||
			properties?.attributes.has("fo:margin-left") === true
		) {
			this.lossy("sectionProperties")
		}

		const columned = flow.body && count > 1

		if (columned) this.pages.openColumns(columns)

		for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) {
			if (list === undefined) yield* this.blockSteps(child, flow)
			else this.block(child, flow, list)

			yield
		}

		if (columned) this.pages.closeColumns()
	}

	// --- Paragraphs ---

	paragraph(node: number, heading: boolean, flow: Flow, list: ListContext | undefined): void {
		const attributes = this.attributes(node)
		const styleName = attributes.get("text:style-name")
		const style = this.styles.paragraph(styleName, this.scope)
		for (const reason of style.reasons) this.lossy(reason)
		let pageBreak = false

		// The break the block before asked for, and this one's own for the block after it: the body's alone (no note, text
		// box or cell takes or leaves one).
		if (flow.body) {
			pageBreak = this.breakAfter
			this.breakAfter = style.resolvedParagraph.get("fo:break-after") === "page"

			const master = this.resolver.inherited("paragraph", styleName, this.scope, "style:master-page-name")
			const pageNumber = style.resolvedParagraph.get("style:page-number")

			if (master !== undefined && master !== "" && this.sheet.masterPages.has(master)) {
				if (this.pages.pageStyle(master, pageNumber)) pageBreak = false
				else pageBreak = true
			} else {
				this.pages.begin()
			}
		}

		if (style.paragraph.get("fo:break-before") === "column") this.lossy("sectionProperties")

		// Numbering: the list around the paragraph, else a heading's outline numbering, else its style's list.
		let numPr = ""
		let indent: { left: number; firstLine: number } | undefined
		// Where tab stops count from (TabsRelativeToIndent): a label-alignment list level's indent where it applies
		// (SwTextNode::GetLeftMarginForTabCalculation), else the paragraph's own left margin.
		let tabLeft = parseLength((style.ownIndent ? style.paragraph : style.resolvedParagraph).get("fo:margin-left")) ?? 0
		const listStyleName = this.resolver.inherited("paragraph", styleName, this.scope, "style:list-style-name")

		const listed = list !== undefined && list.instance !== undefined

		if (list !== undefined && list.instance !== undefined) {
			const ilvl = Math.min(list.level, 9) - 1
			const levelStyle = this.lists.level(list.instance, Math.min(list.level, 10))
			const geometry = levelGeometry(levelStyle)
			const paragraphLeft = parseLength(style.resolvedParagraph.get("fo:margin-left")) ?? 0

			if (geometry.mode === "label-alignment" && !style.ownIndent) tabLeft = geometry.marginLeft

			if (!list.labelled) {
				numPr = this.lists.numPr(list.instance, ilvl)
				list.labelled = true

				if (geometry.mode === "label-width-and-position") indent = listIndent(geometry, paragraphLeft)
			} else {
				// A list header or an item's later paragraph: at the text position, without a label.
				indent = { left: listIndent(geometry, paragraphLeft).left, firstLine: 0 }
			}
		} else if (heading && attributes.get("text:is-list-header") !== "true" && (listStyleName === undefined || listStyleName === "")) {
			// Measured: LibreOffice numbers every heading by the outline style, whatever its paragraph style.
			const level = Number(attributes.get("text:outline-level") ?? "0")
			const instance = level >= 1 ? this.lists.outline(Math.min(level, 10), this) : undefined

			if (instance !== undefined) {
				const start = Number(attributes.get("text:start-value") ?? "NaN")

				if (attributes.get("text:restart-numbering") === "true" || Number.isInteger(start)) {
					this.lists.restart(instance, Math.min(level, 9) - 1, Number.isInteger(start) ? start : 1)
				}

				numPr = this.lists.numPr(instance, Math.min(level, 9) - 1)

				const geometry = levelGeometry(this.lists.level(instance, Math.min(level, 10)))

				if (geometry.mode === "label-alignment" && !style.ownIndent) tabLeft = geometry.marginLeft
			}
		}

		const pageRtl = this.direction ?? this.pages.rtl
		const inheritedMode = style.resolvedParagraph.get("style:writing-mode")
		// A paragraph taking its page's direction where its styles were translated with the first page style's.
		const bidi =
			!style.paragraph.has("style:writing-mode") &&
			(inheritedMode === undefined || modeRtl(inheritedMode) === undefined) &&
			pageRtl !== this.styles.pageRtl
				? pageRtl
				: undefined
		const props = paragraphProperties(
			style.paragraph,
			style.children,
			style.resolvedParagraph,
			{
				tabsRelativeToIndent: this.settings.tabsRelativeToIndent,
				marginLeft: tabLeft,
				inheritedTabs: style.inheritedTabs,
				indents: style.ownIndent,
				ownIndents: true,
				fontSize: style.fontSize,
				hyphenate: style.text.get("fo:hyphenate"),
				pageRtl,
				bidi,
				...(indent === undefined ? {} : { listIndent: indent })
			},
			this
		)
		let head = props.head

		// text:line-number: the count restarts at the paragraph, which no paragraph property holds.
		if (this.pages.lineNumbers !== "" && Number(style.resolvedParagraph.get("text:line-number") ?? "0") > 0) this.lossy("lineNumbering")

		const breaking = (mark: string): string =>
			head.replace(/<w:pageBreakBefore[^>]*\/>/, "").replace(/(<w:widowControl[^>]*\/>)?$/, `${mark}$1`)

		if (pageBreak) head = breaking("<w:pageBreakBefore/>")

		const outline = heading ? Number(attributes.get("text:outline-level") ?? "0") : 0
		const pPrOf = (from: string): string =>
			`${style.styleId === undefined ? "" : `<w:pStyle w:val="${esc(style.styleId)}"/>`}${from}${numPr}${props.tail}${outline >= 1 && outline <= 9 ? `<w:outlineLvl w:val="${outline - 1}"/>` : ""}`
		const pPr = pPrOf(head)

		const runs = new Runs(this)

		if (this.pendingAnchors.length > 0) {
			for (const anchor of this.pendingAnchors) runs.addRaw(anchor)

			this.pendingAnchors.length = 0
		}

		const base = { styleKey: `${this.scope}\u0000${styleName ?? ""}`, text: style.text, fontSize: style.fontSize }
		// A drop cap of a numbered paragraph would sit before its label: left out.
		const dropCap = style.dropCap !== undefined && numPr !== "" ? undefined : style.dropCap
		const capSize = dropCap === undefined ? undefined : dropCapSize(style.fontSize, dropCap.lines)

		if (style.dropCap !== undefined && dropCap === undefined) this.lossy("textEffect")

		// (Not a paragraph of a header or footer read for the page style an entry starts.)
		const index = this.indexEntries?.document === this.document ? this.indexEntries : undefined

		if (index?.first === node) runs.addRaw(tocCode(index.instruction))
		if (dropCap !== undefined && capSize !== undefined) runs.startCap(dropCap.length, capSize.size)

		this.inline(node, runs, base, undefined, { trimLeading: true })

		if (index?.last === node) runs.addRaw(TOC_END)

		const cap = runs.takeCap()

		// Comment ranges still open run on to their office:annotation-end (or the end of the story, storyBlocks).
		const markRPr = this.styles.runProperties(`mark\u0000${base.styleKey}`, undefined, style.text, style.fontSize, this)
		const insertion = this.insertion

		const content = runs.result()
		const listNumPr = listed ? numPr : ""
		// Paragraphs a deletion across paragraph marks ended first: the first has this paragraph's properties, each
		// later one those of the deleted paragraph it begins with.
		const ended: ParagraphBlock[] = []
		// The page a drop cap's paragraph starts is its letters' to start, whatever the style both name says.
		let ownPPr =
			cap === undefined
				? pPr
				: pPrOf(
						breaking(
							style.resolvedParagraph.has("fo:break-before") || head.includes("<w:pageBreakBefore")
								? '<w:pageBreakBefore w:val="0"/>'
								: ""
						)
					)
		let ownMark = markRPr

		for (const item of runs.ended) {
			ended.push(paragraph(ownPPr, `${item.mark}${ownMark}`, item.content))
			// The paragraphs of a list item a deletion took the marks of were the list's, at its level.
			ownPPr = `${item.next.head}${listNumPr}${item.next.tail}`
			ownMark = item.next.markRPr
		}

		// A paragraph ending inside a tracked insertion has its mark inserted too (ECMA-376 Part 1 §17.13.5.16): rejecting
		// the insertion joins it with the next.
		const block = paragraph(ownPPr, insertion === undefined ? ownMark : `<w:ins ${this.revision(insertion)}/>${ownMark}`, content)
		const first = ended[0] ?? block

		if (flow.body) {
			const below = this.spaceBelow

			if (below !== undefined) {
				this.spaceBelow = undefined

				if (flow.last === below.table) this.addSpacing(first, styleName, below.twips, 0)
				else this.lossy("tableSpacing")
			}

			this.lastParagraph = block
			this.lastParagraphStyle = styleName
		}

		// The drop cap's letters as a paragraph of their own before it (a page break before goes with them).
		if (cap !== undefined && dropCap !== undefined && capSize !== undefined) {
			// Its space above is the text's (a table's before it included).
			const before = /<w:spacing\b[^>]*\bw:before="(-?\d+)"/u.exec(first.pPr)?.[1]

			first.cap = blockXml(
				paragraph(
					`${style.styleId === undefined ? "" : `<w:pStyle w:val="${esc(style.styleId)}"/>`}${/<w:pageBreakBefore[^>]*\/>/u.exec(head)?.[0] ?? ""}<w:framePr w:dropCap="drop" w:lines="${dropCap.lines}" w:hSpace="${twips(dropCap.distance)}" w:wrap="around" w:vAnchor="text" w:hAnchor="text"/><w:spacing${before === undefined ? "" : ` w:before="${before}"`} w:after="0" w:line="${capSize.line}" w:lineRule="exact"/>`,
					withCapSize("", capSize.size),
					cap
				)
			)
		}

		for (const item of ended) flow.add(item)

		flow.add(block)
	}

	// A table: its space above and below (twips, fo:margin-top/bottom) go to the paragraphs beside it in the body, as
	// LibreOffice adds them to those paragraphs' own (measured). WordprocessingML has no space around a table.
	spaceTable(flow: Flow, table: RawBlock, top: number, bottom: number): void {
		if (!flow.body || this.pages.body === undefined) {
			if (top > 0 || bottom > 0) this.lossy("tableSpacing")

			flow.add(table)

			return
		}

		// The space below an earlier table that no paragraph took.
		if (this.spaceBelow !== undefined) {
			this.spaceBelow = undefined
			this.lossy("tableSpacing")
		}

		if (top > 0) {
			const last = flow.last

			// A paragraph ending a section stays as it is: the table starts on a page of its own.
			if (last !== undefined && last === this.lastParagraph && last.sectPr === "")
				this.addSpacing(last, this.lastParagraphStyle, 0, top)
			else this.lossy("tableSpacing")
		}

		flow.add(table)

		if (top > 0 || bottom > 0) this.tableSpacing.set(this.pages.body.count - 1, { top, bottom })
		if (bottom > 0) this.spaceBelow = { table, twips: bottom }
	}

	// The end of the body: a table's space below with no paragraph after it.
	endBody(): void {
		if (this.spaceBelow === undefined) return

		this.spaceBelow = undefined
		this.lossy("tableSpacing")
	}

	// Adds to a paragraph's space above and below (twips), both then its own.
	private addSpacing(block: ParagraphBlock, styleName: string | undefined, before: number, after: number): void {
		const spacing = /<w:spacing\b[^>]*\/>/u.exec(block.pPr)
		const own = (name: string): number | undefined => {
			const value = spacing === null ? undefined : new RegExp(`\\sw:${name}="(-?\\d+)"`, "u").exec(spacing[0])?.[1]

			return value === undefined ? undefined : Number(value)
		}
		let ownBefore = own("before")
		let ownAfter = own("after")

		if (ownBefore === undefined || ownAfter === undefined) {
			const inherited = this.inheritedSpacing(styleName)

			ownBefore ??= inherited.before
			ownAfter ??= inherited.after
		}

		const attributes = ` w:before="${ownBefore + before}" w:after="${ownAfter + after}"`

		if (spacing === null) {
			const at = AFTER_SPACING.exec(block.pPr)?.index

			block.pPr =
				at === undefined
					? `${block.pPr}<w:spacing${attributes}/>`
					: `${block.pPr.slice(0, at)}<w:spacing${attributes}/>${block.pPr.slice(at)}`

			return
		}

		const rest = spacing[0].replace(/\sw:(?:before|after)="[^"]*"/gu, "").replace(/^<w:spacing/u, "")

		block.pPr = `${block.pPr.slice(0, spacing.index)}<w:spacing${attributes}${rest}${block.pPr.slice(spacing.index + spacing[0].length)}`
	}

	// A paragraph style's space above and below as its translation gives them (twips): the nearest style of its chain
	// setting either sets both (props.ts paragraphProperties), the other 0.
	private inheritedSpacing(styleName: string | undefined): { readonly before: number; readonly after: number } {
		const odf = styleName === undefined ? undefined : this.sheet.style("paragraph", styleName, this.scope)
		const name = odf === undefined ? this.styles.defaultParagraphStyle : styleName
		const chain = this.resolver.resolve("paragraph", name, this.scope).chain

		for (let k = chain.length - 1; k >= 0; k--) {
			const style = chain[k]
			const own = style?.properties.get("paragraph")?.attributes

			if (style === undefined || own === undefined || (!own.has("fo:margin-top") && !own.has("fo:margin-bottom"))) continue

			const resolved =
				style.isDefault || style.name === undefined
					? own
					: this.resolver.resolve("paragraph", style.name, this.scope).properties("paragraph").attributes
			const side = (attribute: string): number =>
				own.has(attribute) ? twips(Math.max(0, parseLength(resolved.get(attribute)) ?? parseLength(own.get(attribute)) ?? 0)) : 0

			return { before: side("fo:margin-top"), after: side("fo:margin-bottom") }
		}

		return { before: 0, after: 0 }
	}

	// --- Inline content ---

	private inline(node: number, runs: Runs, base: TextBase, span: SpanContext | undefined, state: InlineState): void {
		this.enter()
		this.inlineAt(node, runs, base, span, state)
		this.leave()
	}

	private inlineAt(node: number, runs: Runs, base: TextBase, span: SpanContext | undefined, state: InlineState): void {
		const document = this.document
		// Built once per span level: every text node, space, tab and break under it has the same properties.
		let cached: string | undefined
		const rPr = (): string => {
			if (cached !== undefined) return cached

			const merged =
				span === undefined || span.own.size === 0
					? base.text
					: textOver(base.text, StyleMapper.relativeSize(span.own, base.fontSize))

			cached = this.styles.runProperties(`${base.styleKey}\u0000${span?.key ?? ""}`, span?.styleId, merged, base.fontSize, this)

			return cached
		}

		for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
			const kind = document.kind(child)

			if (kind === NodeKind.Text || kind === NodeKind.CData) {
				let text = document.text(child).replace(/[\t\n\r ]+/g, " ")

				if (state.trimLeading) text = text.replace(/^ /, "")
				if (text === "") continue

				state.trimLeading = text.endsWith(" ")
				runs.addText(text, rPr(), span?.origin)

				continue
			}

			if (kind !== NodeKind.Element) continue

			const name = this.name(child)

			switch (name) {
				case "text:span": {
					const styleName = this.attributes(child).get("text:style-name")
					const text = this.styles.text(styleName, this.scope)

					for (const reason of text.reasons) this.lossy(reason)

					// A span whose style says what its WordprocessingML does not names itself on its runs (w:rsidR, its
					// offset in content.xml), so a rewrite of the paragraph finds it again whatever the edit did around it.
					const origin =
						span === undefined && styleName !== undefined && this.blockBase !== undefined && this.untranslatedSpan(styleName)
							? ` w:rsidR="${(this.blockBase + this.document.start(child)).toString(16).toUpperCase().padStart(8, "0")}"`
							: undefined

					this.inline(
						child,
						runs,
						base,
						{
							...this.styles.nested(span, text),
							key: `${span?.key ?? ""}/${styleName ?? ""}`,
							...(origin === undefined ? {} : { origin })
						},
						state
					)
					break
				}
				case "text:s": {
					const count = Math.max(1, Math.min(10_000, Number(this.attributes(child).get("text:c") ?? "1") || 1))

					runs.addText(" ".repeat(count), rPr(), span?.origin)
					state.trimLeading = false
					break
				}
				case "text:tab":
					runs.addRun("<w:tab/>", rPr(), span?.origin)
					state.trimLeading = false
					break
				case "text:line-break":
					runs.addRun("<w:br/>", rPr(), span?.origin)
					state.trimLeading = false
					break
				case "text:a":
					this.hyperlink(child, runs, base, span, state)
					break
				case "text:page-number":
				case "text:page-count": {
					const attributes = this.attributes(child)
					const saved = document.textContent(child).trim()
					// The number of another page, which no field shows.
					const select = attributes.get("text:select-page")
					const adjust = attributes.get("text:page-adjust")
					const other = ofOtherPage(select, adjust)

					state.trimLeading = false

					if (other) this.lossy("fieldAsText")

					// A header's or footer's one saved number would stand on every page: the current page's, marked.
					if (other && this.scope === "content") {
						runs.addText(saved, rPr(), span?.origin)
						break
					}

					// Without a format of its own a page number has its page style's, as PAGE has its section's.
					const format = NUMBER_SWITCHES.get(attributes.get("style:num-format") ?? "")
					const instruction = `${name === "text:page-number" ? "PAGE" : "NUMPAGES"}${format === undefined ? "" : ` \\* ${format}`}${other ? ` ${otherPageSwitch(select, adjust)}` : ""}`

					runs.addRaw(`<w:fldSimple w:instr=" ${instruction} ">`)
					runs.addRun(
						this.deleting ? `<w:delText>${escText(saved || "1")}</w:delText>` : `<w:t>${escText(saved || "1")}</w:t>`,
						rPr()
					)
					runs.addRaw("</w:fldSimple>")
					break
				}
				case "text:note":
					this.note(child, runs, rPr())
					// Its citation is a character: a space after it shows (Part 3 §6.1.2).
					state.trimLeading = false
					break
				case "office:annotation":
					this.annotation(child, runs)
					break
				case "text:bookmark":
				case "text:bookmark-start":
				case "text:bookmark-end":
				case "text:reference-mark":
				case "text:reference-mark-start":
				case "text:reference-mark-end":
					this.bookmark(name, this.attributes(child).get("text:name") ?? "", runs)
					break
				case "text:bibliography-mark": {
					// A citation: its shown text as a field's result (§8.1.11), kept whole for the writer to copy.
					const identifier = this.attributes(child).get("text:identifier") ?? ""

					runs.addRaw(`<w:fldSimple w:instr=" CITATION ${esc(identifier.replace(/[\s"\\]/gu, "_"))} ">`)
					this.inline(child, runs, base, span, state)
					runs.addRaw("</w:fldSimple>")
					break
				}
				case "text:change":
				case "text:change-start":
				case "text:change-end":
					runs.flush()
					this.inlineChange(name, this.attributes(child), runs)
					break
				case "text:hidden-text":
					if (this.attributes(child).get("text:is-hidden") !== "true") this.inline(child, runs, base, span, state)
					break
				case "text:ruby":
					this.lossy("textEffect")
					this.inline(child, runs, base, span, state)
					break
				case "text:ruby-text":
					break
				case "office:annotation-end": {
					const name = this.attributes(child).get("office:name") ?? ""
					const id = this.openAnnotations.get(name)

					if (id !== undefined) {
						this.openAnnotations.delete(name)
						this.closeAnnotation(id, runs)
					}

					break
				}
				case "draw:a":
				case "draw:frame":
				case "draw:custom-shape":
				case "draw:rect":
				case "draw:ellipse":
				case "draw:circle":
				case "draw:line":
				case "draw:polyline":
				case "draw:polygon":
				case "draw:path":
				case "draw:connector":
				case "draw:g":
				case "draw:caption":
				case "draw:measure":
				case "dr3d:scene":
					runs.addFrame(this.frames.translate(child, "paragraph"))

					// A frame anchored as a character is one: a space after it shows (Part 3 §6.1.2).
					if (this.attributes(child).get("text:anchor-type") === "as-char") state.trimLeading = false

					break
				case "draw:control":
					// A push button bound to a Basic procedure is drawn; another control is not.
					if (!this.frames.drawsControl(child)) {
						this.lossy("unknownElement")
						break
					}

					runs.addFrame(this.frames.translate(child, "paragraph"))

					if (this.attributes(child).get("text:anchor-type") === "as-char") state.trimLeading = false

					break
				case "text:reference-ref":
				case "text:bookmark-ref":
				case "text:sequence-ref":
				case "text:note-ref": {
					// A cross-reference: its shown text as the result of a field (§7.7.5 to §7.7.8), which keeps it whole
					// for the writer to copy; what it refers to is the source's.
					const attributes = this.attributes(child)
					const reference = referenceField(name, attributes.get("text:ref-name") ?? "", attributes.get("text:reference-format"))

					// What an update could not find (a sequence or note names no bookmark) or not compute keeps its result.
					if (reference.locked) this.lossy("fieldAsText")

					runs.addRaw(`<w:fldSimple w:instr="${esc(reference.instruction)}"${reference.locked ? ' w:fldLock="1"' : ""}>`)
					this.inline(child, runs, base, span, state)
					runs.addRaw("</w:fldSimple>")
					break
				}
				default:
					if (SKIPPED_INLINE.has(name)) break

					if (FIELDS_AS_TEXT.has(name)) {
						// Its shown result as a field's, kept whole for the writer to copy (a sequence is SEQ, §7.4.13; the
						// others name the variable or field they show).
						const attributes = this.attributes(child)
						const target = (attributes.get("text:name") ?? attributes.get("text:ref-name") ?? "").replace(/[\s"\\]/gu, "_")

						this.lossy("fieldAsText")
						runs.addRaw(
							`<w:fldSimple w:instr=" ${name === "text:sequence" ? "SEQ" : "DOCVARIABLE"} ${esc(target === "" ? name.slice(5) : target)} ">`
						)
						this.inline(child, runs, base, span, state)
						runs.addRaw("</w:fldSimple>")

						break
					}

					if (name === "text:date" || name === "text:time") {
						const attributes = this.attributes(child)
						const code = dateCode(name, attributes.get("text:fixed"), attributes.has(`${name}-adjust`))

						if (code !== undefined) {
							// A date or time that is not fixed shows the current one (Part 3 §19.817), as DATE and TIME do
							// (§17.16.5.14, §17.16.5.70), in the data style's form; the result is the one saved.
							const picture = datePicture(this.sheet.dataStyle(attributes.get("style:data-style-name") ?? "", this.scope))

							runs.addRaw(`<w:fldSimple w:instr="${esc(` ${code} ${picture === undefined ? "" : `\\@ "${picture}" `}`)}">`)
							this.inline(child, runs, base, span, state)
							runs.addRaw("</w:fldSimple>")

							break
						}
					}

					if (PASS_THROUGH_INLINE.has(name) && name !== "text:meta" && name !== "text:ruby-base") {
						// A field (metadata, dates, chapters, form fields...): its shown text as a field's result, kept whole
						// for the writer to copy.
						runs.addRaw(`<w:fldSimple w:instr=" DOCPROPERTY ${name.replace(":", "_")} ">`)
						this.inline(child, runs, base, span, state)
						runs.addRaw("</w:fldSimple>")

						break
					}

					if (!PASS_THROUGH_INLINE.has(name)) this.lossy("unknownElement")

					this.inline(child, runs, base, span, state)
			}
		}
	}

	private hyperlink(node: number, runs: Runs, base: TextBase, span: SpanContext | undefined, state: InlineState): void {
		const attributes = this.attributes(node)
		const href = attributes.get("xlink:href") ?? ""
		const styleName = attributes.get("text:style-name")
		const text = this.styles.text(styleName, this.scope)

		for (const reason of text.reasons) this.lossy(reason)

		// An index's links look as its entries do: Word writes a table of contents' leaders and page numbers in links
		// that name no style.
		const unstyled = styleName === undefined && href !== "" && !this.inIndex
		const inner: SpanContext = {
			...(unstyled ? this.styles.linked(span) : this.styles.nested(span, text)),
			key: `${span?.key ?? ""}/a${unstyled ? "+" : ""}:${styleName ?? ""}`
		}
		let open: string

		if (href.startsWith("#")) {
			open = `<w:hyperlink w:anchor="${esc(decodeAnchor(href.slice(1)))}">`
		} else if (href !== "") {
			open = `<w:hyperlink r:id="${this.relationship("hyperlink", href, true)}">`
		} else {
			this.inline(node, runs, base, inner, state)

			return
		}

		runs.addRaw(open)
		this.inline(node, runs, base, inner, state)
		runs.addRaw("</w:hyperlink>")
	}

	// Bookmarks and reference marks (§6.2.1, §6.2.2) as WordprocessingML bookmarks: both name a span to refer to. Their
	// names are kept apart as ODF keeps them.
	private bookmark(kind: string, name: string, runs: Runs): void {
		const key = kind.startsWith("text:reference-mark") ? `\u0000${name}` : name

		if (kind === "text:bookmark-end" || kind === "text:reference-mark-end") {
			const id = this.bookmarkIds.get(key)

			if (id !== undefined) runs.addMarker(`<w:bookmarkEnd w:id="${id}"/>`)

			return
		}

		const id = this.id()

		if (kind === "text:bookmark-start" || kind === "text:reference-mark-start") this.bookmarkIds.set(key, id)

		runs.addMarker(`<w:bookmarkStart w:id="${id}" w:name="${esc(name)}"/>`)

		if (kind === "text:bookmark" || kind === "text:reference-mark") runs.addMarker(`<w:bookmarkEnd w:id="${id}"/>`)
	}

	private note(node: number, runs: Runs, rPr: string): void {
		const attributes = this.attributes(node)
		const endnote = attributes.get("text:note-class") === "endnote"
		let citation = -1
		let body = -1

		for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) {
			const name = this.name(child)

			if (name === "text:note-citation") citation = child
			else if (name === "text:note-body") body = child
		}

		const label = citation < 0 ? undefined : this.attributes(citation).get("text:label")
		const id = endnote ? ++this.endnoteCount : ++this.noteCount
		const tag = endnote ? "endnote" : "footnote"
		const name = attributes.get("text:id")

		if (name !== undefined) this.noteIds.set(`${tag}:${id}`, name)

		const custom = label !== undefined && label !== ""
		const style = '<w:vertAlign w:val="superscript"/>'
		const text = this.deleting ? "w:delText" : "w:t"

		runs.addRun(
			`<w:${tag}Reference${custom ? ' w:customMarkFollows="1"' : ""} w:id="${id}"/>${custom ? `<${text} xml:space="preserve">${escText(label)}</${text}>` : ""}`,
			rPr.includes("<w:vertAlign ") ? rPr.replace(/<w:vertAlign [^>]*>/u, style) : `${rPr}${style}`
		)

		const flow = new MarkupFlow()

		if (body >= 0) this.apart(`${tag}s.xml`, () => this.storyBlocks(body, flow))

		const first = flow.blocks.find((block): block is ParagraphBlock => block.kind === "p")
		const reference = `<w:r><w:rPr>${style}</w:rPr>${custom ? `<w:t xml:space="preserve">${escText(label)}</w:t>` : `<w:${tag}Ref/>`}</w:r><w:r><w:t xml:space="preserve"> </w:t></w:r>`

		if (first === undefined) flow.add(paragraph("", "", reference))
		else first.content = reference + first.content

		;(endnote ? this.endnotes : this.footnotes).add(`<w:${tag} w:id="${id}">${flow.xml()}</w:${tag}>`)
	}

	private annotation(node: number, runs: Runs): void {
		const attributes = this.attributes(node)
		const id = this.commentCount++
		let author = ""
		let date = ""
		let initials = ""
		const flow = new MarkupFlow()
		const outer = this.openAnnotations

		this.openAnnotations = new Map()

		this.apart("comments.xml", () => {
			for (let child = this.document.firstChildElement(node); child >= 0; child = this.document.nextSiblingElement(child)) {
				const name = this.name(child)

				if (name === "dc:creator") author = this.document.textContent(child)
				else if (name === "dc:date") date = this.document.textContent(child)
				else if (name === "meta:creator-initials" || name === "loext:sender-initials") initials = this.document.textContent(child)
				else this.block(child, flow)
			}
		})

		if (flow.blocks.length === 0) flow.add(paragraph("", "", ""))

		this.closeOpenAnnotations(flow)
		this.openAnnotations = outer

		const name = attributes.get("office:name")
		const parent = attributes.get("loext:parent-name")

		this.annotations[id] = { name, parent: parent === "" ? undefined : parent, resolved: attributes.get("loext:resolved") === "true" }
		this.comments.add(
			`<w:comment w:id="${id}" w:author="${esc(author)}"${date === "" ? "" : ` w:date="${esc(wmlDate(date))}"`}${initials === "" ? "" : ` w:initials="${esc(initials)}"`}>${commentXml(flow, id)}</w:comment>`
		)

		// A point comment, or the start of a range office:annotation-end closes (or the end of the story).
		runs.addMarker(`<w:commentRangeStart w:id="${id}"/>`)

		if (name !== undefined && this.marksRange(name)) this.openAnnotations.set(name, id)
		else this.closeAnnotation(id, runs)
	}

	// A note's or a comment's own text, translated where its anchor is: a tracked change around the anchor holds the
	// anchor, not that text (a deletion's text is w:delText, a w:del's alone), and one in that text ends there. Its
	// direction is the page's, not that of the cell or frame its anchor is in. `part`: the part it goes into, by its name
	// in word/.
	private apart(part: string, translate: () => void): void {
		const story = this.storyPart
		const deleting = this.deleting
		const insertion = this.insertion
		const format = this.formatChange
		const direction = this.direction

		this.storyPart = part
		this.deleting = false
		this.insertion = undefined
		this.formatChange = undefined
		this.direction = undefined

		try {
			translate()
		} finally {
			this.storyPart = story
			this.deleting = deleting
			this.insertion = insertion
			this.formatChange = format
			this.direction = direction
		}
	}

	private closeAnnotation(id: number, runs: Runs): void {
		runs.addMarker(`<w:commentRangeEnd w:id="${id}"/>`)
		runs.addRun(`<w:commentReference w:id="${id}"/>`, "")
	}

	// --- Tracked changes ---

	private trackedChanges(node: number): void {
		for (let region = this.document.firstChildElement(node); region >= 0; region = this.document.nextSiblingElement(region)) {
			if (this.name(region) !== "text:changed-region") continue

			const attributes = this.attributes(region)
			const id = attributes.get("text:id") ?? attributes.get("xml:id")

			if (id === undefined) continue

			let deleted = false

			for (let change = this.document.firstChildElement(region); change >= 0; change = this.document.nextSiblingElement(change)) {
				const kind = this.name(change)

				if (kind !== "text:insertion" && kind !== "text:deletion" && kind !== "text:format-change") continue

				// Deleted text another author had inserted (LibreOffice's text:deletion, then text:insertion): its one mark
				// is the deletion's, which holds the text.
				if (deleted) continue

				deleted = kind === "text:deletion"

				let author = ""
				let date = ""
				const held = kind === "text:deletion" ? deletedParagraphs(this.document, child => this.name(child), change) : undefined

				if (held?.whole === false) this.lossy("trackedChange")

				for (let child = this.document.firstChildElement(change); child >= 0; child = this.document.nextSiblingElement(child)) {
					const name = this.name(child)

					if (name === "office:change-info") {
						for (let info = this.document.firstChildElement(child); info >= 0; info = this.document.nextSiblingElement(info)) {
							const infoName = this.name(info)

							if (infoName === "dc:creator") author = this.document.textContent(info).slice(0, MAX_AUTHOR)
							else if (infoName === "dc:date") date = wmlDate(this.document.textContent(info))
						}
					} else if (held === undefined && name !== "text:p" && name !== "text:h") this.lossy("trackedChange")
				}

				this.changes.set(id, {
					kind: kind === "text:insertion" ? "insertion" : kind === "text:deletion" ? "deletion" : "format",
					author,
					date,
					paragraphs: held?.paragraphs.map(paragraph => this.deletedParagraph(paragraph)) ?? [],
					whole: held?.whole !== false,
					written: false
				})
			}
		}
	}

	// A paragraph a deletion holds: its style's paragraph properties and its text. One of a list is taken out of it: it
	// takes the numbering of the paragraph the change mark is in (paragraph()), which the deletion joined it with.
	private deletedParagraph(node: number): DeletedParagraph {
		const styleName = this.attributes(node).get("text:style-name")
		const style = this.styles.paragraph(styleName, this.scope)
		const pageRtl = this.direction ?? this.pages.rtl
		const inheritedMode = style.resolvedParagraph.get("style:writing-mode")
		const props = paragraphProperties(
			style.paragraph,
			style.children,
			style.resolvedParagraph,
			{
				tabsRelativeToIndent: this.settings.tabsRelativeToIndent,
				marginLeft: parseLength((style.ownIndent ? style.paragraph : style.resolvedParagraph).get("fo:margin-left")) ?? 0,
				inheritedTabs: style.inheritedTabs,
				indents: style.ownIndent,
				ownIndents: true,
				fontSize: style.fontSize,
				hyphenate: style.text.get("fo:hyphenate"),
				pageRtl,
				bidi:
					!style.paragraph.has("style:writing-mode") &&
					(inheritedMode === undefined || modeRtl(inheritedMode) === undefined) &&
					pageRtl !== this.styles.pageRtl
						? pageRtl
						: undefined
			},
			this
		)

		return {
			head: `${style.styleId === undefined ? "" : `<w:pStyle w:val="${esc(style.styleId)}"/>`}${props.head}`,
			tail: props.tail,
			markRPr: this.styles.runProperties(
				`mark\u0000${this.scope}\u0000${styleName ?? ""}`,
				undefined,
				style.text,
				style.fontSize,
				this
			),
			runs: this.deletedRuns(node)
		}
	}

	private deletedRuns(node: number): string {
		const runs = new Runs(this)
		const style = this.styles.paragraph(this.attributes(node).get("text:style-name"), this.scope)
		const saved = this.insertion
		const format = this.formatChange
		const deleting = this.deleting

		for (const reason of style.reasons) this.lossy(reason)

		this.insertion = undefined
		this.formatChange = undefined
		this.deleting = true
		this.inline(
			node,
			runs,
			{
				styleKey: `${this.scope}\u0000${this.attributes(node).get("text:style-name") ?? ""}`,
				text: style.text,
				fontSize: style.fontSize
			},
			undefined,
			{ trimLeading: true }
		)

		const deleted = runs.result()

		this.deleting = deleting
		this.insertion = saved
		this.formatChange = format

		return deleted
	}

	private inlineChange(name: string, attributes: Attributes, runs?: Runs): void {
		const id = attributes.get("text:change-id") ?? ""
		const record = this.changes.get(id)

		if (record === undefined) return

		if (name === "text:change") {
			if (record.kind !== "deletion" || runs === undefined) return

			this.spendDeletion(record)

			const deleted = (item: DeletedParagraph | undefined): void => {
				if (item !== undefined && item.runs !== "") runs.addRaw(`<w:del ${this.revision(record)}>${item.runs}</w:del>`)
			}
			const [first, ...rest] = record.paragraphs

			// A deletion across paragraph marks: the paragraph ends after the first paragraph's text, its mark deleted, and
			// each later one begins a paragraph of its own (the last goes on with what follows the change mark).
			// Inside a hyperlink or a field, or in a deletion's own text, the paragraph cannot end: its text alone shows.
			if (rest.length > 0 && (runs.wrapped || this.deleting)) {
				this.lossy("trackedChange")

				for (const item of record.paragraphs) deleted(item)

				return
			}

			deleted(first)

			for (const item of rest) {
				runs.endParagraph(`<w:del ${this.revision(record)}/>`, item)
				deleted(item)
			}
		} else if (name === "text:change-start") {
			if (record.kind === "insertion") this.insertion = { author: record.author, date: record.date }
			else if (record.kind === "format") this.formatChange = { author: record.author, date: record.date }
		} else if (record.kind === "insertion") {
			this.insertion = undefined
		} else if (record.kind === "format") {
			this.formatChange = undefined
		}
	}

	// A story translated on its own (a text box, a cell): its blocks' markup, ending with a paragraph.
	// `mode`: the container's style:writing-mode, which its paragraphs' "page" mode takes when it sets a direction.
	story(container: number, width: number, mode?: string): string {
		const flow = new MarkupFlow()
		const direction = this.direction

		this.direction = modeRtl(mode) ?? direction
		this.widths.push(width)
		this.storyBlocks(container, flow)
		this.widths.pop()
		this.direction = direction

		if (!flow.endsWithParagraph) flow.add(paragraph("", "", ""))

		return flow.xml()
	}
}

// What a cross-reference's text:reference-format (Part 3 §19.866) shows, as REF switches (ECMA-376 Part 1
// §17.16.5.51): the referenced text, above or below, the list number in context, without context and in full. A page
// number is PAGEREF (§17.16.5.43); a chapter, caption, category or value has no field.
const REFERENCE_SWITCHES: ReadonlyMap<string, string> = new Map([
	["text", ""],
	["page", ""],
	["direction", " \\p"],
	["number", " \\r"],
	["number-no-superior", " \\n"],
	["number-all-superior", " \\w"]
])

// A comment's w14:paraId, on its last paragraph: what commentsExtended keys its thread and state on (MS-DOCX
// 2.5.3.1). Derived from the comment id, so unique among the translation's (no other paragraph has one), nonzero and
// below 0x80000000.
export function commentParaId(id: number): string {
	return (id + 1).toString(16).toUpperCase().padStart(8, "0")
}

function commentXml(flow: MarkupFlow, id: number): string {
	const blocks = flow.blocks
	let last = blocks.length - 1

	while (last >= 0 && blocks[last]?.kind !== "p") last--

	let out = ""

	blocks.forEach((block, k) => {
		const xml = blockXml(block)
		// After a drop cap paragraph written before it.
		const at = block.kind === "p" ? (block.cap?.length ?? 0) : 0

		out += k === last ? `${xml.slice(0, at)}<w:p w14:paraId="${commentParaId(id)}"${xml.slice(at + 4)}` : xml
	})

	return out
}

// A TOC field's begin, code and separate, and its end (§17.16.18): an index's entries are its result.
function tocCode(instruction: string): string {
	return `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${escText(instruction)}</w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r>`
}

const TOC_END = '<w:r><w:fldChar w:fldCharType="end"/></w:r>'

// The field type a cross-reference element becomes (the ODT writer pairs fields with their sources by it).
export function referenceCode(name: string, format: string | undefined): string {
	if (format === "page") return "PAGEREF"

	return name === "text:note-ref" ? "NOTEREF" : "REF"
}

// A cross-reference (§7.7.5 to §7.7.8) as a field naming the bookmark or reference mark by its own name. Locked
// where an update would not show what LibreOffice does: a sequence or note is no bookmark, and some formats have no
// field.
export function referenceField(
	name: string,
	target: string,
	format: string | undefined
): { readonly instruction: string; readonly locked: boolean } {
	const switches = REFERENCE_SWITCHES.get(format ?? "text")
	const locked = name === "text:sequence-ref" || name === "text:note-ref" || switches === undefined

	return { instruction: ` ${referenceCode(name, format)} ${fieldArgument(target)}${switches ?? ""} \\h `, locked }
}

// A field argument as written in an instruction: quoted, a quote or backslash escaped, where it has white space or
// those (§17.16.1).
function fieldArgument(value: string): string {
	return value !== "" && !/[\s"\\]/u.test(value) ? value : `"${value.replace(/["\\]/gu, "\\$&")}"`
}

// A text:condition that is a constant (after its formula namespace prefix, "ooow:"): true, false, or a number (true
// unless 0); undefined for anything else.
function constantCondition(condition: string | undefined): boolean | undefined {
	if (condition === undefined) return undefined

	const formula = condition
		.replace(/^[A-Za-z][\w.-]*:(?!=)/u, "")
		.trim()
		.toLowerCase()

	if (formula === "true") return true
	if (formula === "false") return false

	const value = formula === "" ? Number.NaN : Number(formula)

	return Number.isFinite(value) ? value !== 0 : undefined
}

// The field a text:date or text:time becomes: DATE or TIME when it is not fixed (text:fixed, Part 3 §19.817) and not
// moved off the current date or time (text:date-adjust, text:time-adjust: no field says that); undefined: its saved
// result (DOCPROPERTY). The ODT writer pairs fields with their sources by it.
export function dateCode(name: string, fixed: string | undefined, adjusted: boolean): "DATE" | "TIME" | undefined {
	if (fixed === "true" || adjusted) return undefined

	return name === "text:time" ? "TIME" : "DATE"
}

// A number:date-style or number:time-style (Part 3 §16.29.11, §16.29.19) as a date-time picture (ECMA-376 Part 1
// §17.16.4.1); undefined for no style, the language's own format or a part no picture has (eras, quarters, weeks).
function datePicture(style: OdfDataStyle | undefined): string | undefined {
	if (style === undefined || (style.kind !== "date" && style.kind !== "time")) return undefined
	if (style.attributes.get("number:format-source") === "language") return undefined

	const twelveHour = style.parts.some(part => part.name === "number:am-pm")
	let picture = ""

	for (const part of style.parts) {
		const long = part.attributes.get("number:style") === "long"

		switch (part.name) {
			case "number:day":
				picture += long ? "dd" : "d"
				break
			case "number:day-of-week":
				picture += long ? "dddd" : "ddd"
				break
			case "number:month":
				picture += part.attributes.get("number:textual") === "true" ? (long ? "MMMM" : "MMM") : long ? "MM" : "M"
				break
			case "number:year":
				picture += long ? "yyyy" : "yy"
				break
			case "number:hours":
				picture += twelveHour ? (long ? "hh" : "h") : long ? "HH" : "H"
				break
			case "number:minutes":
				picture += long ? "mm" : "m"
				break
			case "number:seconds":
				picture += long ? "ss" : "s"
				break
			case "number:am-pm":
				picture += "AM/PM"
				break
			case "number:text":
				// Literal text, quoted where a picture would read it (letters); a quote has no form inside one.
				if (/['"]/u.test(part.text)) return undefined

				picture += /\p{L}/u.test(part.text) ? `'${part.text}'` : part.text
				break
			default:
				return undefined
		}
	}

	return picture === "" ? undefined : picture
}

// A link target after "#": percent-decoded, without LibreOffice's "|outline" style suffixes.
export function decodeAnchor(target: string): string {
	let decoded: string

	try {
		decoded = decodeURIComponent(target)
	} catch {
		decoded = target
	}

	const bar = decoded.lastIndexOf("|")

	return bar > 0 ? decoded.slice(0, bar) : decoded
}

// A dc:date as WordprocessingML's date and time (ECMA-376 Part 1 ST_DateTime, an xsd:dateTime): without fractions of a
// second, a date alone at its midnight.
function wmlDate(value: string): string {
	const trimmed = value.trim().replace(/\.\d+$/u, "")

	return /^\d{4}-\d{2}-\d{2}$/u.test(trimmed) ? `${trimmed}T00:00:00` : trimmed
}
