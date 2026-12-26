import { appendAll } from "../../arrays"
import { encodeUtf8, parseXml, type XmlDocument } from "../../xml/index"
import {
	OdfNs,
	OdfStyleResolver,
	oneBreak,
	parseLength,
	type OdfElement,
	type OdfListLevel,
	type OdfProperties,
	type OdfStyle,
	type OdfStyleSheet,
	type StyleScope
} from "../../odf/index"
import { borderReading, color, modeRtl, paragraphSide, runProperties, tabStopAt, type Attributes } from "../props"
import { NUMBER_SWITCHES, OTHER_PAGE_SWITCH } from "../numberFormats"
import { StyleMapper, textOver, type SpanLook } from "../styles"
import type { OdtTableSpacing } from "../types"
import { esc, escText, twips } from "../wml"
import {
	SIDES,
	borderAttributes,
	effectiveTabs,
	NO_STOPS,
	paragraphAttributes,
	paragraphSources,
	paragraphTextSources,
	runSources,
	statedBy,
	statedRun,
	tabStopsMarkup,
	twipsPoints,
	type FontFaces,
	type ParagraphAttributes,
	type StatedLine
} from "./inverse"
import {
	LackedMark,
	PARAGRAPH_SKIPPED,
	SUPERSCRIPT,
	StyleChains,
	canonicalElement,
	customMarkOf,
	descendant,
	mergeProperty,
	mergeRuns,
	noteLead,
	readProps,
	sameTabs,
	shownTabs,
	unwrittenCarrier,
	spacingOver,
	tabStops,
	withCapBreak,
	withoutLead,
	type NoteLead,
	type Props,
	type PropertyValue
} from "./meaning"
import { mapText, OBJECT, runChildText, SPAN_PATH, wmlText, type SourceText, type TextMapping } from "./sourceText"
import { ByteKeyMap } from "./byteKeys"
import type { CellSource } from "./cells"
import { effectiveTable, gridSpan, paddedCell, rowRtl, tableAlignment, turnedCell, type EffectiveTable } from "./tables"
import { withoutTableSpacing, type SpacingShift } from "./tableSpacing"
import { capBefore, isAttachedCap, isLoneCap, startsWithText, type DropCap } from "../dropCap"
import { levelGeometry, listIndent, type LevelGeometry } from "../lists"

// WordprocessingML blocks written as ODF text (Part 3 §5, §9, §6): paragraphs and headings with their runs as
// text:span, lists from their numbering, table rows and cells. What the source already says is reused rather than
// restated: a paragraph whose properties are those the source paragraph's style gave keeps that style (its start
// tag), a run whose properties a source span style gives takes that span style, and a new style is the source's
// patched where the properties changed. Pictures, notes and comments the edit left as they were are copied as the
// source has them (atoms).

export class OdtWriteRefusal extends Error {
	readonly reason: string
	// What a read-back refusal compared, for tests and local debugging. It holds document text, so it is never part
	// of `message` (which is logged) and not enumerable (not copied by a spread, a structured log or a worker reply).
	declare readonly detail?: string

	constructor(reason: string, message: string, detail?: string) {
		super(message)
		this.name = "OdtWriteRefusal"
		this.reason = reason

		if (detail !== undefined) Object.defineProperty(this, "detail", { value: detail, enumerable: false })
	}
}

const W_NAMESPACE = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
// Entries a cache of the emitter keeps before it starts again.
const CACHE_LIMIT = 4096
// A paragraph property holding elements, then those.
const HOLDER = /<w:(pBdr|tabs)\/>((?:<w:(?:tab|top|left|bottom|right|between|bar)(?=[ /])[^>]*\/>)*)/gu
const NO_BYTES = new Uint8Array(0)
// The style a link's start tag names (its text:style-name, whatever its prefix).
const LINK_STYLE = /\s[A-Za-z0-9_.-]+:style-name\s*=\s*(?:"([^"]*)"|'([^']*)')/u
// A field instruction's keyword, as a refusal may name it (letters only: anything else may be document text).
const FIELD_KEYWORD = /^[A-Z]{1,24}$/u

// New automatic styles of one stream, deduplicated by what they say, named past every name either stream uses. A
// style the stream already has with the same markup is that style (so saves do not pile up copies of it).
const ALIGNED = Uint8Array.of(1)

export class StyleRegistry {
	private readonly taken: Set<string>
	private readonly byKey = new Map<string, string>()
	// The stream's own automatic styles of a family by their written form (writtenForm), read when first asked.
	existing: ((family: string) => ReadonlyMap<string, string>) | undefined
	readonly markup: string[] = []
	// Whether `prefix` followed by `number` is taken in the stream's body (an id or a name a frame, table or change
	// region has there), asked for names given to body elements only (`name(prefix, true)`).
	inBody: ((prefix: string, number: number) => boolean) | undefined
	// The name each markup entry defines, and whether it is a paragraph or text style (others are always kept).
	readonly names: string[] = []
	// `names` as markup writes them (escaped).
	private readonly written = new Set<string>()
	private readonly collectable: boolean[] = []
	private readonly counters = new Map<string, number>()
	private readonly declarations: string

	constructor(taken: Set<string>, declarations: string) {
		this.taken = taken
		this.declarations = declarations
	}

	// A new name. `body`: one for a body element (a frame, a table, a list's or change region's id), checked against
	// the body's names too.
	name(prefix: string, body = false): string {
		let next = this.counters.get(prefix) ?? 1
		let name = `${prefix}${next}`

		while (this.taken.has(name) || (body && this.inBody?.(prefix, next) === true)) name = `${prefix}${++next}`

		this.counters.set(prefix, next + 1)
		this.taken.add(name)

		return name
	}

	// A style:style of `family` with its attributes (style:parent-style-name...) and properties markup.
	style(family: string, prefix: string, attributes: string, properties: string): string {
		const key = `${family}\u0000${attributes}\u0000${properties}`
		const known = this.byKey.get(key) ?? this.existing?.(family).get(`${attributes}\u0000${properties}`)

		if (known !== undefined) return known

		const name = this.name(prefix)

		this.names.push(name)
		this.written.add(esc(name))
		this.collectable.push(family === "text" || family === "paragraph")
		this.markup.push(
			`<style:style${this.declarations} style:name="${esc(name)}" style:family="${family}"${attributes}${properties === "" ? "/>" : `>${properties}</style:style>`}`
		)
		this.byKey.set(key, name)

		return name
	}

	// Whether an attribute value (as markup writes it) names one of the registry's styles.
	has(value: string): boolean {
		return this.written.has(value)
	}

	// The markup of the styles something written names (`written`, or `names`: attribute values as markup writes them,
	// or another such style): a style made for a rewrite that was then written another way names nothing.
	used(written: readonly string[], names: Iterable<string> = []): string {
		const referenced = new Set<string>(names)
		const collect = (text: string): void => {
			for (const match of text.matchAll(/="([^"]*)"/gu)) referenced.add(match[1] ?? "")
		}

		for (const text of written) collect(text)

		const kept = new Uint8Array(this.markup.length)

		this.collectable.forEach((collectable, k) => {
			if (!collectable) {
				kept[k] = 1
				collect(this.markup[k] ?? "")
			}
		})

		for (let changed = true; changed;) {
			changed = false

			this.names.forEach((name, k) => {
				if (kept[k] === 0 && referenced.has(esc(name))) {
					kept[k] = 1
					changed = true
					collect(this.markup[k] ?? "")
				}
			})
		}

		return this.markup.filter((_markup, k) => kept[k] === 1).join("")
	}

	// Any other automatic style element (a list style), named from `make`.
	element(key: string, prefix: string, make: (name: string) => string): string {
		const known = this.byKey.get(key)

		if (known !== undefined) return known

		const name = this.name(prefix)

		this.names.push(name)
		this.written.add(esc(name))
		this.collectable.push(false)
		this.markup.push(make(name))
		this.byKey.set(key, name)

		return name
	}
}

function attributeList(attributes: Iterable<readonly [string, string]>): string {
	let out = ""

	for (const [name, value] of attributes) out += ` ${name}="${esc(value)}"`

	return out
}

function sortedAttributes(attributes: ReadonlyMap<string, string>): string {
	return attributeList([...attributes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

const NO_SINK = { lossy: (): void => undefined }

export function propsOfMarkup(markup: string, cache: Map<string, Props>): Props {
	let props = cache.get(markup)

	if (props === undefined) {
		props = new Map()

		if (markup !== "") {
			const document = parseXml(encodeUtf8(`<w:rPr xmlns:w="${W_NAMESPACE}">${markup}</w:rPr>`))

			readProps(document, document.documentElement(), props)
		}

		cache.set(markup, props)
	}

	return props
}

export function propsKey(props: Props): string {
	const out: string[] = []

	for (const [local, value] of props) out.push(`<${local}${sortedAttributes(value.attributes)}>${value.children}`)

	return out.sort().join("")
}

function propsOf(document: XmlDocument, node: number, skip?: ReadonlySet<string>): Props {
	const props: Props = new Map()

	if (node >= 0) readProps(document, node, props, skip)

	return props
}

// A run's tracked formatting change (w:rPrChange) is written as change marks around it, not as a property.
const RUN_SKIPPED: ReadonlySet<string> = new Set(["rPrChange"])

// A tracked change's author and date (w:author, w:date).
interface Revision {
	readonly author: string
	readonly date: string | undefined
}

function revisionOf(document: XmlDocument, node: number): Revision {
	return { author: document.attribute(node, "w:author") ?? "", date: document.attribute(node, "w:date") }
}

function sameRevision(a: Revision, b: Revision): boolean {
	return a.author === b.author && a.date === b.date
}

// The deletion of a paragraph's mark (w:del in its pPr's rPr, ECMA-376 Part 1 §17.13.5.15), or -1.
function deletedMark(document: XmlDocument, paragraph: number): number {
	const pPr = child(document, paragraph, "pPr")
	const rPr = pPr < 0 ? -1 : child(document, pPr, "rPr")

	return rPr < 0 ? -1 : child(document, rPr, "del")
}

// The end of a bookmark that marks a point, right after its start `node`; -1 where `node` starts none.
function pointEnd(document: XmlDocument, node: number): number {
	const next = document.localName(node) === "bookmarkStart" ? document.nextSiblingElement(node) : -1

	return next >= 0 && document.localName(next) === "bookmarkEnd" && document.attribute(next, "w:id") === document.attribute(node, "w:id")
		? next
		: -1
}

export function hasDeletedMark(document: XmlDocument, block: number): boolean {
	return document.localName(block) === "p" && deletedMark(document, block) >= 0
}

// What a drop cap paragraph's properties hold for the drop cap alone: its paragraph's, its mark's.
const CAP_PARAGRAPH = ["framePr", "spacing"]
const CAP_RUN = ["sz", "szCs"]

function withoutCap(props: Props, names: readonly string[]): { readonly props: Props; readonly key: string } {
	const out: Props = new Map(props)

	for (const name of names) out.delete(name)

	return { props: out, key: propsKey(withoutNumbering(out)) }
}

// A drop cap written as none: one line (LibreOffice shows a drop cap over two lines or more), cancelling one a
// paragraph style gives.
export const NO_DROP_CAP = '<style:drop-cap style:lines="1"/>'

// The drop cap a cap paragraph makes: its frame's lines and distance (twips), its letters' count (code points), and
// whether they are the paragraph's first word.
interface WrittenDropCap {
	readonly lines: number
	readonly count: number
	readonly word: boolean
	readonly distance: number
}

function dropCapMarkup(dropCap: WrittenDropCap): string {
	return `<style:drop-cap style:lines="${dropCap.lines}" style:length="${dropCap.count}"${dropCap.distance > 0 ? ` style:distance="${twipsPoints(dropCap.distance)}"` : ""}/>`
}

// Whether a source drop cap shows as `written` does: a word's, where the letters are the first word.
function sameDropCap(source: DropCap | undefined, written: WrittenDropCap): boolean {
	return (
		source !== undefined &&
		source.lines === written.lines &&
		Math.round(source.distance * 20) === written.distance &&
		(source.length === "word" ? written.word : source.length === written.count)
	)
}

function child(document: XmlDocument, node: number, local: string): number {
	for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) === local) return at
	}

	return -1
}

// The xml:ids of lists written: each written list's start tag holds a mark, given an id (Part 3 §19.920 xml:id)
// only when a later list continues it (text:continue-list, §19.785); marks are resolved as the stream is written.
export class ListIds {
	private readonly ids: (string | undefined)[] = []
	private readonly fresh: () => string

	constructor(fresh: () => string) {
		this.fresh = fresh
	}

	mark(): number {
		this.ids.push(undefined)

		return this.ids.length - 1
	}

	static markup(mark: number): string {
		return `\u0002${mark}\u0003`
	}

	id(mark: number): string {
		let id = this.ids[mark]

		if (id === undefined) {
			id = this.fresh()
			this.ids[mark] = id
		}

		return id
	}

	resolve(text: string): string {
		let at = text.indexOf("\u0002")

		if (at < 0) return text

		let out = ""
		let from = 0

		for (; at >= 0; at = text.indexOf("\u0002", from)) {
			const end = text.indexOf("\u0003", at)
			const id = this.ids[Number(text.slice(at + 1, end))]

			out += `${text.slice(from, at)}${id === undefined ? "" : ` xml:id="${esc(id)}"`}`
			from = end + 1
		}

		return out + text.slice(from)
	}
}

// A copied source element (a picture, a note, a comment) keyed by what its translation means.
export interface Atom {
	readonly bytes: string
	// For a range comment: the name its office:annotation-end refers to.
	readonly name?: string
	// For a note: its custom mark (text:label).
	readonly label?: string
	// For a drawing with text: its markup where text around it runs right to left or not, keeping the direction it had.
	readonly facing?: (rtl: boolean) => string
	used: boolean
}

export class AtomPool {
	private readonly atoms = new Map<string, Atom[]>()

	add(key: string, atom: Atom): void {
		const list = this.atoms.get(key)

		if (list === undefined) this.atoms.set(key, [atom])
		else list.push(atom)
	}

	take(key: string): Atom | undefined {
		const atom = this.atoms.get(key)?.find(item => !item.used)

		if (atom !== undefined) atom.used = true

		return atom
	}

	// The bytes of an atom that may stand more than once (it holds no id): the next, else one used already.
	bytesOf(key: string): string | undefined {
		return (this.take(key) ?? this.atoms.get(key)?.[0])?.bytes
	}
}

// A source paragraph a written one may take after: its start tag, the style it names, and what its translation said.
export interface ParagraphSource {
	readonly element: "text:p" | "text:h"
	// Its start tag's attributes by qualified name as the file spells them, in order.
	readonly attributes: readonly (readonly [string, string])[]
	readonly styleName: string | undefined
	readonly pPr: string
	readonly mark: string
	// It sits in a list.
	readonly listed: boolean
	// Its translation's w:numPr, which pPr leaves out: a later paragraph of a list item has none, and its indents by its
	// place alone.
	readonly numPr: PropertyValue | undefined
}

// Numbering as the ODF writer sees it: the list style a w:num is an instance of.
export interface ListTarget {
	readonly style: string
	// The outline style numbers headings: those are text:h, not list items.
	readonly outline: boolean
}

// The notes written so far, by kind and id: each note's body is written once, a later reference to it is a
// text:note-ref showing its citation (ODF 1.2 Part 1 §7.7.7, text:ref-name naming the note's text:id, §19.809). A
// refused block's notes are rolled back with it.
export class WrittenNotes {
	// Citation text by kind and id: a custom mark, else the note's number among its kind's numbered ones.
	private readonly citations = new Map<string, string>()
	private readonly log: { readonly key: string; readonly kind: "footnote" | "endnote"; readonly numbered: boolean }[] = []
	private readonly numbered = { footnote: 0, endnote: 0 }

	// Notes (and comments) being written: a note referenced in one is its text there. The notes among them, by kind
	// and id (a flattened note leaves them out).
	depth = 0
	readonly open = new Set<string>()

	get size(): number {
		return this.log.length
	}

	citation(kind: "footnote" | "endnote", id: string): string | undefined {
		return this.citations.get(`${kind}:${id}`)
	}

	add(kind: "footnote" | "endnote", id: string, label: string | undefined): void {
		const key = `${kind}:${id}`
		const numbered = label === undefined || label === ""

		if (numbered) this.numbered[kind]++

		this.citations.set(key, numbered ? String(this.numbered[kind]) : label)
		this.log.push({ key, kind, numbered })
	}

	rollback(size: number): void {
		while (this.log.length > size) {
			const entry = this.log.pop()

			if (entry === undefined) break

			this.citations.delete(entry.key)

			if (entry.numbered) this.numbered[entry.kind]--
		}
	}
}

type NoteResolver = (kind: "footnote" | "endnote", id: string) => { readonly document: XmlDocument; readonly node: number } | undefined

// How many notes deep a flattened note's own notes are written; deeper ones are left out (counted).
const FLATTENED_DEPTH = 16

// A note referenced where ODF holds no note (in a note, a comment, a header or footer), as text: " (mark text)", its
// mark a custom one's, its paragraphs one after another, the notes it references flattened in turn (each once).
export function flattenedNote(
	resolve: NoteResolver,
	kind: "footnote" | "endnote",
	id: string,
	mark: string,
	lose: () => void,
	visited = new Set<string>(),
	depth = 0
): string {
	const note = resolve(kind, id)
	const key = `${kind}:${id}`

	if (note === undefined || visited.has(key)) return mark === "" ? "" : ` (${mark})`
	if (depth >= FLATTENED_DEPTH) {
		lose()

		return ""
	}

	visited.add(key)

	const { document } = note
	const parts: string[] = []
	const walk = (node: number): string => {
		let out = ""

		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "t" || local === "delText") out += document.textContent(at)
			else if (local === "tab") out += "\t"
			else if (local === "footnoteReference" || local === "endnoteReference") {
				const reference = at
				// A custom mark: the text after it in its run.
				let inner = ""

				if (document.attribute(reference, "w:customMarkFollows") === "1")
					for (
						let next = document.nextSiblingElement(at);
						next >= 0 && document.localName(next) === "t";
						next = document.nextSiblingElement(at)
					) {
						inner += document.textContent(next)
						at = next
					}

				out += flattenedNote(
					resolve,
					local === "footnoteReference" ? "footnote" : "endnote",
					document.attribute(reference, "w:id") ?? "",
					inner,
					lose,
					visited,
					depth + 1
				)
			} else out += walk(at)
		}

		return out
	}

	for (let at = document.firstChildElement(note.node); at >= 0; at = document.nextSiblingElement(at)) parts.push(walk(at))

	return ` (${mark === "" ? "" : `${mark} `}${parts.join(" ")})`
}

// A written note's text:id.
export function noteId(kind: "footnote" | "endnote", id: string): string {
	return `filen-${kind}-${id}`
}

// A reference to a note already written: its citation (`shown`, as the note's citation shows it; its readers update it).
export function noteReference(kind: "footnote" | "endnote", id: string, shown: string): string {
	return `<text:note-ref text:note-class="${kind}" text:reference-format="text" text:ref-name="${esc(noteId(kind, id))}">${escText(shown)}</text:note-ref>`
}

// A table written in pieces: how many rows it has, its columns, whether header rows are open (and body rows begun),
// the cells spanning down still open by column (their slot's id and rows so far), the closed spans by id.
export interface TableStream {
	readonly total: number
	readonly columns: number
	header: boolean
	body: boolean
	readonly merges: Map<number, { readonly id: number; readonly rows: number }>
	readonly spans: Map<number, number>
	next: number
}

// A row of a table written in pieces, and where its cells spanning down take their spans (offsets in it).
export interface StreamedRow {
	readonly markup: string
	readonly slots: readonly { readonly at: number; readonly id: number }[]
}

export interface EmitContext {
	readonly scope: StyleScope
	readonly sheet: OdfStyleSheet
	readonly mapper: StyleMapper
	readonly chains: StyleChains
	// The styles before the edit, where it changed them.
	readonly sourceChains?: StyleChains | undefined
	readonly registry: StyleRegistry
	readonly listIds: ListIds
	readonly fonts: FontFaces
	readonly tabsRelativeToIndent: boolean
	readonly atoms: AtomPool
	// Namespace declarations a written top-level element needs (empty where the root binds the prefixes).
	readonly declarations: string
	// The ODF paragraph (character) style a style id names; undefined when the document has none by that id.
	paragraphStyle(id: string): string | undefined
	characterStyle(id: string): string | undefined
	// A hyperlink's URL, by its relationship id in the part `document` is.
	hyperlink(id: string, document: XmlDocument): string | undefined
	// A tracked change recorded in text:tracked-changes (Part 3 §5.5): its id.
	change(kind: "insertion" | "deletion" | "format-change", author: string, date: string | undefined, deleted: string): string
	// A new or changed drawing (a picture, a shape, a text box) as a frame or a custom shape (drawings.ts), `text`
	// writing a text box's blocks; refuses what ODF cannot show as it does.
	picture(document: XmlDocument, drawing: number, text: (blocks: readonly number[]) => string): string
	// The source's group of drawings that begins at `drawing`, where the edit changed nothing of it but its place in the
	// stacking order, and the drawings it shows. `rtl`: the direction the text around it runs in; `inText`: whether it is
	// written in its paragraph, not before it.
	group?:
		| ((
				document: XmlDocument,
				drawing: number,
				rtl: boolean,
				inText: boolean
		  ) => { readonly markup: string; readonly drawings: readonly number[] } | undefined)
		| undefined
	// The source cell of a table cell written anew, the style of a cell of text for its style, and a table's name in the
	// source.
	cellSource?(document: XmlDocument, cell: number): CellSource | undefined
	// The double line nearest to a cell's side in its source table that reads as `reading` (borderReading).
	lineNear?(document: XmlDocument, cell: number, side: string, reading: string): StatedLine | undefined
	textCellStyle?(style: string | undefined): string | undefined
	tableName?(document: XmlDocument, table: number): string | undefined
	// For a drawing a frame anchored to the page shows, which stands before the paragraph's element and not in it:
	// whether it stays as the source has it, and what takes its markup where not (undefined: any other drawing).
	pageAnchor?(document: XmlDocument, drawing: number): { readonly kept: boolean; take(markup: string): void } | undefined
	list(numId: string): ListTarget | undefined
	// The master page a paragraph starts (a section break before it): its name, "" for none; undefined when the
	// paragraph's own says.
	masterOf(document: XmlDocument, paragraph: number): string | undefined
	// The master page a paragraph style, or one it comes from, names ("" for none).
	readonly masterNamed?: (style: string | undefined) => string
	// Whether a common paragraph style is written with other tab stops than the edit gives it.
	readonly moreTabs?: (style: string | undefined) => boolean
	// The page number a paragraph style, or one it comes from, restarts the numbering at ("auto" for none).
	readonly pageNumberNamed?: (style: string | undefined) => string
	// Whether a block of the body shows no page starting at it.
	readonly goesOn?: (document: XmlDocument, paragraph: number) => boolean
	// The page number it restarts the numbering at with it, "auto" for none; undefined when its own says.
	pageNumberOf?: (document: XmlDocument, paragraph: number) => string | undefined
	// The indents a w:num's level gives (its definition's w:lvl pPr), and the value it restarts the level at
	// (w:lvlOverride w:startOverride), which a new text:list may start at by itself; one that goes on (`continued`)
	// does not.
	levelIndent(numId: string, ilvl: number): PropertyValue | undefined
	levelStart(numId: string, ilvl: number, continued: boolean): number | undefined
	// Whether a list paragraph begins its level again under a w:num that restarts it (ListFlow.again).
	readonly countsAgain?: (document: XmlDocument, paragraph: number) => boolean
	// The style of the source span at a w:rsidR the translation gave a run (its offset in content.xml), and whether a
	// span style is one the translation names so.
	originStyle?: (rsid: string) => string | undefined
	tracksOrigin?: (style: string) => boolean
	// Whether a paragraph is an index's entry, where a link that names no style has the text's own look. Undefined where
	// what is written does not count on a link's look (a conversion).
	inIndex?: (document: XmlDocument, paragraph: number) => boolean
	// The xml:id of the source list a written list of `numId` continues (one the writer keeps), given one if need be.
	sourceListId(numId: string): string | undefined
	// The document's ODF version has text:continue-list: new in ODF 1.2 (Part 1 §19.780, Appendix G.1); ODF 1.0 (second
	// edition) and 1.1 give text:list only text:style-name and text:continue-numbering (§4.3.1 List Block).
	readonly continuesLists: boolean
	// The document's ODF version (office:version; none: 1.1, ODF 1.2 Part 1 Appendix G.1); undefined: 1.3, a document
	// written anew.
	readonly version?: number
	// The w:num of the list before a paragraph of the body in the edit's order (undefined: none, or not the body's).
	precedingList?: (document: XmlDocument, paragraph: number) => string | undefined
	// The w:num whose count a list starting at a paragraph of the body goes on with (undefined: none, or not the body's).
	continuedList?: (document: XmlDocument, paragraph: number) => string | undefined
	// Whether lists of other styles continue a w:num (text:continue-numbering may not then: lists.ts).
	readonly sharedList?: (numId: string) => boolean
	// Whether a list starting at a paragraph of the body says text:continue-numbering though it starts anew, as its source.
	restatesList?: (document: XmlDocument, paragraph: number) => boolean
	note(kind: "footnote" | "endnote", id: string): { readonly document: XmlDocument; readonly node: number } | undefined
	comment(id: string): { readonly document: XmlDocument; readonly node: number } | undefined
	// The atom key of a drawing, footnote or comment as the edited part has it.
	drawingKey(document: XmlDocument, drawing: number): string
	// The key of a text box's drawing without its text: the source frame a changed text box is written into.
	shellKey(document: XmlDocument, drawing: number): string
	noteKey(kind: "footnote" | "endnote", id: string): string
	// The custom mark a note has in the source (undefined: none, or a new note).
	noteMark?: (kind: "footnote" | "endnote", id: string) => string | undefined
	// The text:id the note a reference is of has in the source, which text:note-ref names; undefined at a further
	// reference to it (an id names one element).
	noteName?: (document: XmlDocument, reference: number) => string | undefined
	// The notes a conversion has written (each written once); undefined where every reference writes its note.
	readonly notes?: WrittenNotes
	// A conversion's byte budget, charged as text is written and with the rest of each top-level block (a table: each
	// row); `held`: the markup the block being written holds so far.
	spend?(bytes: number, held: number): void
	// What a conversion leaves out, counted.
	lose?(kind: "nestedNote"): void
	commentKey(id: string): string
	// A comment's thread and state: the w:id of the comment it answers, whether it is resolved, and whether replies
	// answer it (they name it). Undefined: none of these.
	commentThread?(id: string): { readonly parent: string | undefined; readonly resolved: boolean; readonly answered: boolean } | undefined
	// The office:name comment `id` has where it is written: its source's, else one `registry` gives (once).
	commentName?(id: string, registry: StyleRegistry): string
	fieldKey(document: XmlDocument, field: number): string
	// A source field of this key written elsewhere than in its place (moved, or a copy): its bytes.
	strayField?(key: string): string | undefined
	// Names of the source's reference marks and bookmarks.
	readonly referenceMarks: Set<string>
	readonly sourceBookmarks: Set<string>
	// Source paragraphs whose start tag a written paragraph with the same properties takes.
	paragraphSources: Map<string, ParagraphSource>
	// Source link start tags by target.
	readonly links: Map<string, string>
	// The name of the bookmark a w:id starts anywhere in the story.
	bookmarkName(document: XmlDocument, id: string): string | undefined
	// A table the source has (as it was, or with rows changed), by the edited w:tbl.
	table?: ((document: XmlDocument, table: number) => string | undefined) | undefined
	// The double line that reads as `reading` on a side of a source paragraph where the body is written.
	paragraphLineNear?: ((side: string, reading: string) => StatedLine | undefined) | undefined
	// The space tables beside a paragraph of the body add to its own when read (tableSpacing.ts).
	tableSpacing?: ((document: XmlDocument, paragraph: number) => SpacingShift | undefined) | undefined
	// The space above and below (twips) a table of the source written anew keeps.
	spaceOf?: ((document: XmlDocument, table: number) => OdtTableSpacing | undefined) | undefined
	// The page breaks a paragraph's style states itself (fo:break-before, fo:break-after): the block beside it no longer
	// gives the one, or shows none of the other. `last`: the last paragraph one with it; `style`: what it takes, or
	// (`made`) what the style made for it comes from, keeping what the automatic style `source` has of its own.
	pageBreaks?:
		| ((
				document: XmlDocument,
				paragraph: number,
				last: number,
				style: string | undefined,
				source: string | undefined,
				made: boolean
		  ) => ReadonlyMap<string, string> | undefined)
		| undefined
	// Whether a table written anew has to ask for the page break after it (fo:break-after).
	breaksAfter?: ((document: XmlDocument, table: number) => boolean) | undefined
	// The direction a cell's style in the source gives its paragraphs, where the cell keeps that style.
	cellRtl?: ((document: XmlDocument, cell: number) => boolean | undefined) | undefined
	// Whether the document's styles set a right-to-left direction anywhere, which a table then says it does not have.
	rightToLeft?: (() => boolean) | undefined
}

// A paragraph's inline content as written: a trailing raw space as text:s, which consumers keep (Part 3 §6.1.2 step 5).
function paragraphEnd(state: InlineState): string {
	const at = state.space

	if (!state.trimLeading || at === undefined) return state.out

	return `${state.out.slice(0, at)}<text:s/>${state.out.slice(at + 1)}`
}

interface InlineState {
	trimLeading: boolean
	out: string
	// The span style open ("" for none).
	open: string
	// Characters of the paragraph walked (wmlText's count), and their source span styles where known.
	offset: number
	readonly mapping: TextMapping | undefined
	// A run written already as a note's custom mark (-1: none).
	skip?: number
	// Drawings a group written already shows.
	grouped?: readonly number[]
	// Notes met where ODF holds none (a ruby's base), written after it.
	deferred?: string[]
	// Index in out of the last raw single space; trailing while trimLeading holds (only that space sets it).
	space?: number
	// Complex fields (ECMA-376 Part 1 §17.16.18) open in the paragraph, innermost last.
	fields?: ComplexField[]
	// Deleted text, written as a deletion's record.
	readonly record?: boolean
	// The tracked formatting change open: its change id, author and date.
	format?: (Revision & { readonly id: string }) | undefined
}

// A deletion across paragraph marks being written: its record's paragraphs so far, and the one being written (its
// style, styling and text).
interface JoinedDeletion {
	readonly revision: Revision
	paragraphs: string
	style: string | undefined
	styling: ParagraphStyling
	state: InlineState
}

// A complex field: its code until its separate, then its result. A table of contents' result is its entries,
// written as they are (its code and end stay with the index element); a page reference's result is collected and
// written as a text:bookmark-ref.
interface ComplexField {
	code: boolean
	instruction: string
	page: boolean
	result: string
	// The characters of the result the text mapping counts.
	units: number
	run: number
}

// A PAGEREF instruction's bookmark when it shows the page number alone (with \h a link, which ODF's has anyway),
// undefined for any other.
export function pageReference(instruction: string): string | undefined {
	const match = /^\s*PAGEREF\s+(?:"((?:[^"\\]|\\.)*)"|([^\s"\\]+))((?:\s+\\h)?)\s*$/u.exec(instruction)

	if (match === null) return undefined

	const name = match[1] === undefined ? match[2] : match[1].replace(/\\(.)/gu, "$1")

	return name === undefined || name === "" ? undefined : name
}

// What span styles give text over one paragraph text base (its properties, size and scope), learned as asked and
// shared by every paragraph style with that base: each span style is learned once per base, not once per paragraph
// style (a document's paragraph and span styles would make that quadratic).
interface SpanLearning {
	// Run properties key -> the first span style giving them.
	readonly spans: Map<string, string>
	readonly learned: Set<string>
	// Span style -> the run properties it gives (their key).
	readonly keys: Map<string, string>
}

// What one emitter learns of run properties: rPr markup read as properties, and span styles by text base.
interface RunLearning {
	readonly props: Map<string, Props>
	readonly bases: Map<string, SpanLearning>
}

function runLearning(): RunLearning {
	return { props: new Map(), bases: new Map() }
}

// Run properties a paragraph of ODF style `name` gives its text, and the span styles it knows, as the translator
// writes them.
class ParagraphStyling {
	readonly baseKey: string
	readonly baseText: Attributes
	readonly fontSize: number
	// The common style its text starts from.
	readonly styleId: string | undefined
	private readonly context: EmitContext
	private readonly learning: RunLearning
	private readonly shared: SpanLearning
	private readonly baseProps: Props
	// What the link around the text gives it, for a link's text, and that as a key ("" for none).
	private readonly link: SpanLook | undefined
	readonly linkKey: string
	// The paragraph's own styling, for a link's text.
	readonly around: ParagraphStyling | undefined

	constructor(
		context: EmitContext,
		learning: RunLearning,
		name: string | undefined,
		styleId: string | undefined,
		text?: Attributes,
		fontSize?: number,
		link?: SpanLook,
		around?: ParagraphStyling
	) {
		this.around = around
		this.context = context
		this.learning = learning
		this.styleId = styleId
		this.link = link
		this.linkKey = link === undefined ? "" : `\u0000${link.styleId ?? ""}\u0000${sortedAttributes(link.own)}`

		const style = context.mapper.paragraph(name, context.scope)

		this.baseText = text ?? style.text
		this.fontSize = fontSize ?? style.fontSize

		const markup =
			text === undefined
				? context.mapper.runProperties(
						`${context.scope}\u0000${name ?? ""}\u0000`,
						undefined,
						this.baseText,
						this.fontSize,
						NO_SINK
					)
				: runProperties(context.sheet, this.baseText, NO_SINK, this.fontSize)

		this.baseProps = link === undefined ? propsOfMarkup(markup, learning.props) : this.lookProps(link)
		this.baseKey = propsKey(this.baseProps)

		const base = `${context.scope}\u0000${this.fontSize}\u0000${sortedAttributes(this.baseText)}${this.linkKey}`
		let shared = learning.bases.get(base)

		if (shared === undefined) {
			shared = { spans: new Map(), learned: new Set(), keys: new Map() }
			learning.bases.set(base, shared)
		}

		this.shared = shared
	}

	get base(): Props {
		return this.baseProps
	}

	private readonly links = new Map<string | undefined, ParagraphStyling>()

	// This styling for the text of a link of style `name` (undefined: one that names none), which what the link gives
	// needs no span for.
	linked(name: string | undefined): ParagraphStyling {
		let styling = this.links.get(name)

		if (styling === undefined) {
			const { mapper, scope } = this.context

			styling = new ParagraphStyling(
				this.context,
				this.learning,
				undefined,
				this.styleId,
				this.baseText,
				this.fontSize,
				name === undefined ? mapper.linked(undefined) : mapper.text(name, scope),
				this.around ?? this
			)
			this.links.set(name, styling)
		}

		return styling
	}

	// What a span of character style `styleId` that says nothing else gives text.
	named(styleId: string | undefined): Props {
		return styleId === undefined || this.link === undefined
			? this.baseProps
			: this.lookProps(this.context.mapper.nested(this.link, { styleId, own: new Map() }))
	}

	// What text of run properties `props` shows: those over its character style's and the paragraph's common style's.
	shown(props: Props): Props {
		const { chains } = this.context
		const below = mergeRuns(chains.paragraph(this.styleId).rPr, chains.character(props.get("rStyle")?.attributes.get("val")))

		return mergeRuns(below, props)
	}

	// Run properties `props` with the faces and languages of the scripts they leave out, where the paragraph gives text of
	// character style `styleId` another than it shows.
	whole(props: Props, styleId: string | undefined, shown: Props): Props {
		const named = this.named(styleId)
		let out = props

		for (const local of ["rFonts", "lang"]) {
			const own = props.get(local)
			const given = named.get(local)

			if (own === undefined || given === undefined) continue

			const left = [...(shown.get(local)?.attributes ?? [])].filter(
				([name, value]) => !own.attributes.has(name) && (given.attributes.get(name) ?? value) !== value
			)

			if (left.length > 0) out = new Map(out).set(local, { ...own, attributes: new Map([...own.attributes, ...left]) })
		}

		return out
	}

	// The span style giving text of this paragraph style the rPr `key`, among `candidates` (learned as asked).
	span(key: string, candidates: Iterable<string>): string | undefined {
		const { spans, learned } = this.shared
		const known = spans.get(key)

		if (known !== undefined) return known

		for (const spanName of candidates) {
			if (learned.has(spanName)) continue

			learned.add(spanName)

			const found = this.keyOf(spanName)

			if (!spans.has(found)) spans.set(found, spanName)
			if (found === key) return spanName
		}

		return undefined
	}

	// The run properties (their key) a span of style `spanName` gives text of this paragraph style.
	keyOf(spanName: string): string {
		const keys = this.shared.keys
		let key = keys.get(spanName)

		if (key === undefined) {
			key = propsKey(this.propsOf(spanName))
			keys.set(spanName, key)
		}

		return key
	}

	// `spanName`: a span's style, or those of spans in spans (SPAN_PATH).
	propsOf(spanName: string): Props {
		const { mapper, scope } = this.context
		let look = this.link

		for (const name of spanName.split(SPAN_PATH)) look = mapper.nested(look, mapper.text(name, scope))

		return look === undefined ? this.baseProps : this.lookProps(look)
	}

	private lookProps(text: SpanLook): Props {
		const merged = text.own.size === 0 ? this.baseText : textOver(this.baseText, StyleMapper.relativeSize(text.own, this.fontSize))
		// Uncached: learned once per base, as the mapper's run cache would hold it once per paragraph style.
		const markup = `${text.styleId === undefined ? "" : `<w:rStyle w:val="${esc(text.styleId)}"/>`}${runProperties(this.context.sheet, merged, NO_SINK, this.fontSize)}`

		return propsOfMarkup(markup, this.learning.props)
	}
}

function textProperties(attributes: ReadonlyMap<string, string>): string {
	return attributes.size === 0 ? "" : `<style:text-properties${sortedAttributes(attributes)}/>`
}

// A paragraph style's properties as the writer writes them: paragraph properties (tab stops, then other children
// as markup) and text properties.
// `tabs`: its style:tab-stop elements; undefined without a style:tab-stops, "" for an empty one (none of its style's).
function paragraphMarkup(
	paragraph: ReadonlyMap<string, string>,
	tabs: string | undefined,
	others: string,
	text: ReadonlyMap<string, string>
): string {
	const inner = `${tabStopsMarkup(tabs)}${others}`

	return `${paragraph.size === 0 && inner === "" ? "" : `<style:paragraph-properties${sortedAttributes(paragraph)}${inner === "" ? "/>" : `>${inner}</style:paragraph-properties>`}`}${textProperties(text)}`
}

// A style element read from the source as markup; undefined when a name is in no namespace the writer declares.
export function elementMarkup(element: OdfElement): string | undefined {
	if (element.name.startsWith("{")) return undefined

	let out = `<${element.name}`

	for (const [name, value] of [...element.attributes].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (name.startsWith("{")) return undefined

		out += ` ${name}="${esc(value)}"`
	}

	let inner = escText(element.text)

	for (const item of element.children) {
		const markup = elementMarkup(item)

		if (markup === undefined) return undefined

		inner += markup
	}

	return inner === "" ? `${out}/>` : `${out}>${inner}</${element.name}>`
}

// The stops a w:tabs sets, in order.
function stopSet(value: PropertyValue | undefined): string {
	return tabStops(value)
		.filter(stop => !stop.clear)
		.sort((a, b) => a.position - b.position)
		.map(stop => stop.text)
		.join("")
}

// The style:tab-stop elements of a source style:tab-stops.
function tabStopElements(stops: OdfElement): string {
	return stops.children
		.filter(stop => stop.name === "style:tab-stop")
		.map(stop => `<style:tab-stop${sortedAttributes(stop.attributes)}/>`)
		.join("")
}

// The markup the writer would give an existing automatic style (StyleRegistry's key): its attributes and properties;
// undefined for one whose properties it writes in no such form. `restated`: the tab stops it has now instead of its own.
export function writtenForm(
	style: OdfStyle,
	restated?: { readonly written: string | undefined }
): { readonly attributes: string; readonly properties: string } | undefined {
	const attributes = new Map<string, string>()

	for (const [name, value] of style.attributes) {
		if (name === "style:name" || name === "style:family" || name === "style:display-name") continue

		attributes.set(name, value)
	}

	const text = style.properties.get("text")

	if (text !== undefined && text.children.length > 0) return undefined

	if (style.family === "text") {
		if (style.properties.size > (text === undefined ? 0 : 1)) return undefined

		return { attributes: sortedAttributes(attributes), properties: textProperties(text?.attributes ?? new Map()) }
	}

	if (style.family !== "paragraph") return undefined

	const paragraph = style.properties.get("paragraph")

	if (style.properties.size > (text === undefined ? 0 : 1) + (paragraph === undefined ? 0 : 1)) return undefined

	let tabs: string | undefined
	let others = ""

	for (const item of paragraph?.children ?? []) {
		if (item.name === "style:tab-stops") {
			tabs = tabStopElements(item)

			continue
		}

		const markup = elementMarkup(item)

		if (markup === undefined) return undefined

		others += markup
	}

	if (restated !== undefined) tabs = restated.written

	return {
		attributes: sortedAttributes(attributes),
		properties: paragraphMarkup(oneBreak(paragraph?.attributes ?? new Map()), tabs, others, text?.attributes ?? new Map())
	}
}

export class OdfEmitter {
	private readonly context: EmitContext
	private readonly resolver: OdfStyleResolver
	// The span styles a written run may take: those the region's source paragraphs use.
	readonly spanNames = new Set<string>()
	private readonly styling = new Map<string, ParagraphStyling>()
	private readonly learning = runLearning()

	constructor(context: EmitContext) {
		this.context = context
		this.resolver = new OdfStyleResolver(context.sheet)
	}

	// A property with no ODF form. A tracked formatting change is one: text:format-change records that formatting
	// changed, not the formatting it replaced (ODF 1.3 Part 3 §5.5.6 text:format-change), which the edit's w:rPrChange holds.
	private refuseProperty(kind: "run" | "paragraph", local: string): never {
		if (local === "rPrChange" || local === "pPrChange")
			this.refuse("tracked", "a tracked formatting change (ODF records no formatting a change replaced)")

		return this.refuse(kind, `the ${kind} property ${local}`)
	}

	private refuse(reason: string, message: string): never {
		throw new OdtWriteRefusal(reason, message)
	}

	// --- Blocks ---

	// Whether paragraphs written now get an xml:id of their own (the halves a split adds to a paragraph with one).
	freshIds = false

	// A run of body (or note, cell, header) blocks, lists formed from their numbering. `texts`: the source text a
	// paragraph takes after (its characters' span styles).
	blocks(document: XmlDocument, nodes: readonly number[], texts?: (node: number) => SourceText | undefined): string {
		this.nesting++

		try {
			return this.blockList(document, nodes, texts)
		} finally {
			this.nesting--
		}
	}

	// How deep in blocks() the emitter is: a top-level block is charged at 1, a top-level table's rows inside it.
	private nesting = 0

	// Text charged as it was written (`text`), so a block is charged only for the rest of its markup.
	private textCharged = 0

	private charge(build: () => string): string {
		const before = this.textCharged
		const markup = build()

		if (this.nesting === 1) this.context.spend?.(Math.max(0, markup.length - (this.textCharged - before)), markup.length)

		return markup
	}

	private blockList(document: XmlDocument, nodes: readonly number[], texts?: (node: number) => SourceText | undefined): string {
		let out = ""
		let list: { numId: string; target: ListTarget; depth: number } | undefined

		const close = (): void => {
			if (list === undefined) return

			out += "</text:list-item></text:list>".repeat(list.depth)
			list = undefined
		}

		for (let k = 0; k < nodes.length; k++) {
			const node = nodes[k] ?? -1
			const local = document.localName(node)

			if (local === "tbl") {
				close()
				out += this.context.table?.(document, node) ?? this.table(document, node)

				continue
			}

			if (local !== "p") {
				if (local === "bookmarkStart" || local === "bookmarkEnd" || local === "proofErr") continue

				this.refuse("unsupported", `a ${local} block`)
			}

			// A drop cap's paragraph is written with the paragraph after it.
			if (isAttachedCap(document, node)) continue

			// Paragraphs whose marks a deletion took are one ODF paragraph with the paragraph after them.
			const joined: number[] = []

			for (let last = node; deletedMark(document, last) >= 0;) {
				const next = nodes[k + joined.length + 1] ?? -1

				if (next < 0 || document.localName(next) !== "p" || isAttachedCap(document, next))
					this.refuse("tracked", "a deleted paragraph mark with no paragraph after it")

				joined.push(next)
				last = next
			}

			k += joined.length

			const numbering = this.numbering(document, node)

			if (numbering === undefined || numbering.target.outline) {
				close()
				out += this.charge(() =>
					this.paragraph(
						document,
						node,
						undefined,
						numbering?.target.outline === true ? numbering.ilvl : undefined,
						texts?.(node),
						joined
					)
				)

				continue
			}

			const depth = numbering.ilvl + 1

			if (list !== undefined && list.numId === numbering.numId) {
				if (depth > list.depth) {
					out += "<text:list><text:list-item>".repeat(depth - list.depth - 1)
					out += `<text:list>${this.item(numbering.numId, numbering.ilvl, document, node)}`
				} else {
					out += "</text:list-item></text:list>".repeat(list.depth - depth)
					out += `</text:list-item>${this.item(numbering.numId, numbering.ilvl, document, node)}`
				}

				list.depth = depth
			} else {
				close()

				const used = this.used.has(numbering.numId)
				const from = used ? numbering.numId : this.context.continuedList?.(document, node)
				const continued =
					from === undefined ? undefined : this.continuation(from, this.context.precedingList?.(document, node) ?? this.last)
				const mark = this.context.listIds.mark()

				if (used && continued === undefined)
					this.refuse(
						"list",
						this.context.continuesLists
							? "a list continuing one that another list interrupts"
							: "a list continuing one another list interrupts, in an ODF 1.0 or 1.1 document: text:list has only text:style-name and text:continue-numbering there (ODF 1.1 and 1.0 second edition §4.3.1); text:continue-list is new in ODF 1.2 (Part 1 §19.780, Appendix G.1)"
					)

				// One taking over another list's count without a form for it here is written as a list of its own: the proof tells
				// what shows.
				if (continued === undefined || from !== numbering.numId) this.put(this.fresh, numbering.numId, continued !== undefined)

				out += `<text:list${this.context.declarations} text:style-name="${esc(numbering.target.style)}"${ListIds.markup(mark)}${continued ?? (this.context.restatesList?.(document, node) === true ? ' text:continue-numbering="true"' : "")}>`
				out += "<text:list-item><text:list>".repeat(depth - 1)
				out += this.item(numbering.numId, numbering.ilvl, document, node)
				list = { numId: numbering.numId, target: numbering.target, depth }
				this.put(this.marks, numbering.numId, mark)
			}

			this.put(this.lastList, numbering.target.style, numbering.numId)
			this.last = numbering.numId
			this.include(this.used, numbering.numId)
			out += this.charge(() => this.paragraph(document, node, undefined, undefined, texts?.(node), joined))
		}

		close()

		return out
	}

	// The last w:num each list style was written with, every w:num written, and the last list's: a list of a w:num met
	// before continues it.
	readonly lastList = new Map<string, string>()
	readonly used = new Set<string>()
	last: string | undefined
	// The mark of the last list this emitter wrote of each w:num.
	private readonly marks = new Map<string, number>()
	// W:nums first numbered by a list this emitter wrote (whether that list goes on from another), and their levels
	// numbered so far.
	private readonly fresh = new Map<string, boolean>()
	private readonly levels = new Set<string>()
	// What takes back each change of these since the attempt being written began; undefined outside one.
	private undo: (() => void)[] | undefined

	// Blocks that may be refused: when they are, the lists written so far are as they were before them.
	attempt<T>(write: () => T): T {
		const outer = this.undo
		const last = this.last
		const undo: (() => void)[] = []

		this.undo = undo

		try {
			const written = write()

			for (const step of undo) outer?.push(step)

			return written
		} catch (error) {
			for (let step = undo.pop(); step !== undefined; step = undo.pop()) step()

			this.last = last

			throw error
		} finally {
			this.undo = outer
		}
	}

	private put<V>(map: Map<string, V>, key: string, value: V): void {
		const before = map.get(key)

		if (before === value) return

		map.set(key, value)
		this.undo?.push(() => {
			if (before === undefined) map.delete(key)
			else map.set(key, before)
		})
	}

	private include(set: Set<string>, key: string): void {
		if (set.has(key)) return

		set.add(key)
		this.undo?.push(() => {
			set.delete(key)
		})
	}

	// A list item's start tag: the first item of a level a w:num restarts (w:startOverride) starts at that value
	// (text:start-value, Part 3 §19.874), where the w:num is first numbered here, or the level again below a higher one.
	private item(numId: string, ilvl: number, document: XmlDocument, paragraph: number): string {
		const level = `${numId}\u0000${ilvl}`
		const known = this.levels.has(level)

		if (!known) this.include(this.levels, level)

		const continued = known ? undefined : this.fresh.get(numId)
		const start =
			this.context.countsAgain?.(document, paragraph) === true
				? this.context.levelStart(numId, ilvl, false)
				: continued === undefined
					? undefined
					: this.context.levelStart(numId, ilvl, continued)

		return start === undefined ? "<text:list-item>" : `<text:list-item text:start-value="${start}">`
	}

	// The xml:id of the last list of `numId` before what is written now: one this emitter wrote, or a kept source list.
	listIdOf(numId: string): string | undefined {
		const mark = this.marks.get(numId)

		return mark === undefined ? this.context.sourceListId(numId) : this.context.listIds.id(mark)
	}

	// text:continue-numbering continues the preceding list (Part 3 §19.786): it says so where that is the list
	// continued; otherwise text:continue-list names the list continued (§19.785), one this emitter wrote. Undefined where
	// neither can.
	private continuation(numId: string, preceding: string | undefined): string | undefined {
		const near = preceding === numId

		if (near && this.context.sharedList?.(numId) !== true) return ' text:continue-numbering="true"'

		const id = this.context.continuesLists ? this.listIdOf(numId) : undefined

		if (id !== undefined) return ` text:continue-list="${esc(id)}"`

		return near ? ' text:continue-numbering="true"' : undefined
	}

	private numbering(document: XmlDocument, paragraph: number): { numId: string; ilvl: number; target: ListTarget } | undefined {
		const pPr = child(document, paragraph, "pPr")
		const numPr = pPr < 0 ? -1 : child(document, pPr, "numPr")
		const styleId = pPr < 0 ? undefined : attributeOf(document, child(document, pPr, "pStyle"), "w:val")
		let numId: string | undefined
		let ilvl = 0

		if (numPr >= 0) {
			numId = attributeOf(document, child(document, numPr, "numId"), "w:val")
			ilvl = Number(attributeOf(document, child(document, numPr, "ilvl"), "w:val") ?? "0") || 0
		} else {
			const inherited = this.context.chains.paragraph(styleId).pPr.get("numPr")

			if (inherited !== undefined) this.refuse("list", "numbering a paragraph style gives")
		}

		if (numId === undefined || numId === "0") return undefined

		const target = this.context.list(numId)

		if (target === undefined) return this.refuse("list", `numbering ${numId}`)
		if (ilvl > 8 || ilvl < 0) return this.refuse("list", "a list level past nine")

		return { numId, ilvl, target }
	}

	// --- Paragraphs ---

	// A paragraph. `source`: the source paragraph it takes the place of. `heading`: the outline level (0-based) of
	// a heading numbered by the outline style. `text`: the source text its characters take their span styles from.
	// `joined`: the paragraphs after it that are one ODF paragraph with it, a deletion having taken the paragraph
	// marks before them (Part 3 §5.5.8).
	paragraph(
		document: XmlDocument,
		node: number,
		source: ParagraphSource | undefined,
		heading: number | undefined,
		text?: SourceText,
		joined: readonly number[] = []
	): string {
		const context = this.context
		const pPr = child(document, node, "pPr")
		const markNode = pPr < 0 ? -1 : child(document, pPr, "rPr")

		if (joined.length === 0 && deletedMark(document, node) >= 0)
			this.refuse("tracked", "a deleted paragraph mark with no paragraph after it")

		// A drop cap paragraph apart from any text is a plain paragraph: its frame, line spacing and letters' size
		// are the drop cap's.
		const lone = isLoneCap(document, node)
		const ownMark = this.markProps(document, markNode)
		const { props: mark, key: markKey } = lone ? withoutCap(ownMark.props, CAP_RUN) : this.heldMark(document, node, ownMark)

		if (pPr >= 0 && child(document, pPr, "pPrChange") >= 0) this.refuseProperty("paragraph", "pPrChange")

		const ownProps = this.paragraphProps(document, pPr)
		const shift = context.tableSpacing?.(document, node)
		const own = this.shifted(lone ? withoutCap(ownProps.props, CAP_PARAGRAPH) : ownProps, shift)
		const capNode = capBefore(document, node)
		const indented = this.listIndents(own.props)
		const direct = capNode < 0 ? indented : withCapBreak(document, capNode, indented, context.chains)
		// Numbering is where the paragraph sits (its list), not how it looks: a source paragraph matches without it.
		const pPrKey = direct === own.props ? own.key : propsKey(withoutNumbering(direct))
		const outline = direct.get("outlineLvl")
		const level = heading ?? (outline === undefined ? undefined : Number(outline.attributes.get("val") ?? "9"))
		// A source paragraph in a list owes its indents to the list: its start tag reads the same in one only.
		const listed = direct.has("numPr")
		// Put in a list, a plain paragraph's own indents combine with the list's: its start tag fits only without them.
		const fits = (candidate: ParagraphSource | undefined): boolean =>
			candidate !== undefined &&
			candidate.pPr === pPrKey &&
			candidate.mark === markKey &&
			(listed ? candidate.numPr !== undefined || !pPrKey.includes("<ind") : !candidate.listed) &&
			!this.tabsMoved(direct, candidate) &&
			!this.indentsMoved(direct, candidate)
		// A paragraph starting a page style (its source style names a master page, Part 3 §19.501) keeps starting it.
		const sourceStyle = source?.styleName === undefined ? undefined : context.sheet.style("paragraph", source.styleName, context.scope)
		const styleId = direct.get("pStyle")?.attributes.get("val")
		const sourceMaster = sourceStyle?.attributes.get("style:master-page-name")
		// One its source had from a common style, or none, stays so whatever its common style now names.
		const kept = source === undefined ? "" : (context.masterNamed?.(source.styleName) ?? "")
		const named = context.masterNamed?.(this.commonStyle(styleId)) ?? ""
		const master =
			(capNode >= 0 ? context.masterOf(document, capNode) : undefined) ??
			context.masterOf(document, node) ??
			(sourceMaster || undefined) ??
			// (A style made from its source's says what an automatic one does.)
			((sourceMaster === undefined || sourceStyle?.automatic !== true) && named !== kept ? kept : undefined)
		const pageNumber =
			(capNode >= 0 ? context.pageNumberOf?.(document, capNode) : undefined) ??
			context.pageNumberOf?.(document, node) ??
			((master ?? named) === ""
				? undefined
				: // One its source states without a page style counts for nothing.
					kept === "" && source !== undefined && (context.pageNumberNamed?.(source.styleName) ?? "auto") !== "auto"
					? "auto"
					: this.keptPageNumber(source, styleId))
		// A paragraph whose style's tab stops would show elsewhere (they count from another indent) takes a style of
		// its own that keeps them in place. With tab stops of its own, a source paragraph with the same ones, counted
		// from the same indent (tabsMoved), shows them there already.
		const moves =
			(listed && !direct.has("tabs") && this.tabsMove(direct)) ||
			this.restyledTabs(direct) ||
			this.restyledPart("pBdr", direct) ||
			this.restyledPart("widowControl", direct)
		const like = fits(source) ? source : context.paragraphSources.get(`${pPrKey}|${markKey}|${listed ? "listed" : "plain"}`)
		const found = master !== undefined || moves || !fits(like) ? undefined : like
		const cap = capNode
		const dropCap = cap >= 0 ? this.dropCapOf(document, cap, node) : undefined
		const common = this.commonStyle(styleId)
		// A style made for it keeps the drop cap its source's automatic style holds itself, not one that inherits.
		const holds =
			sourceStyle?.automatic === true &&
			sourceStyle.properties.get("paragraph")?.children.some(item => item.name === "style:drop-cap") === true
		// Its drop cap (style:drop-cap, Part 3 §17.9): the paragraph before it that is one with it, stated where the start
		// tag it takes (undefined: a style made for it) shows another. Where it has none, a drop cap that one gives is
		// cancelled where the translator would show one (on text, out of lists).
		const dropCapWith = (taken: ParagraphSource | undefined): string | undefined => {
			const { dropCap: shown } = context.mapper.paragraph(
				taken === undefined ? (holds ? source?.styleName : common) : taken.styleName,
				context.scope
			)

			if (dropCap !== undefined) return sameDropCap(shown, dropCap) ? undefined : dropCapMarkup(dropCap)

			return !listed && shown !== undefined && startsWithText(document, node) ? NO_DROP_CAP : undefined
		}
		const sourceParagraph = sourceStyle?.automatic === true ? sourceStyle.properties.get("paragraph") : undefined
		const wasBidi = source === undefined ? undefined : this.sourceProps(source.pPr).get("bidi")
		const isBidi = direct.get("bidi")
		// Whether its direction is its source's, in an automatic style.
		const sourceBidi =
			sourceStyle?.automatic === true &&
			(isBidi === undefined || wasBidi === undefined ? isBidi === wasBidi : sameValue(isBidi, wasBidi))

		// Indents and space its place would not give it: a later paragraph of a list item has the item's indents unless it
		// states its own, one beside a table the space of its style as it was (SpacingShift.restyled).
		const placedSpace: (readonly [string, string])[] = []

		if (source?.listed === true && source.numPr === undefined && !listed && !direct.has("ind"))
			placedSpace.push(
				...(paragraphAttributes(
					"ind",
					context.chains.paragraph(styleId).pPr.get("ind") ?? { attributes: new Map(), children: "" },
					{
						tabsRelativeToIndent: false,
						marginLeft: 0
					}
				)?.attributes ?? [])
			)

		if (shift?.restyled === true)
			for (const [side, name] of [
				["before", "fo:margin-top"],
				["after", "fo:margin-bottom"]
			] as const)
				placedSpace.push([name, `${(Number(direct.get("spacing")?.attributes.get(side) ?? "0") || 0) / 20}pt`])

		// The page breaks, direction, indents and space it has to state with either.
		const statedWith = (taken: ParagraphSource | undefined): ReadonlyMap<string, string> => {
			const from = taken === undefined ? common : taken.styleName
			const own = taken === undefined ? source?.styleName : undefined
			// Its own source's start tag reads as it did there, unless its common style gives another direction; a style made for
			// it states a direction the edit gave it, and has one its source had by its automatic style, or by its table alone.
			const placed = taken === undefined ? direct.has("bidi") && !sourceBidi : taken === source && !this.remoded(styleId)
			const mode = placed
				? undefined
				: this.pageMode(
						document,
						node,
						direct,
						(taken === undefined && sourceBidi ? sourceParagraph?.attributes.get("style:writing-mode") : undefined) ??
							this.writtenMode(from, styleId)
					)

			return new Map([
				...(context.pageBreaks?.(document, node, joined.at(-1) ?? node, from, own, taken === undefined) ?? []),
				...(mode === undefined ? [] : [["style:writing-mode", mode] as const]),
				...placedSpace
			])
		}
		let known = found
		let override = dropCapWith(known)
		let stated = statedWith(known)

		// Stating any takes a style made for it.
		if (known !== undefined && (override !== undefined || stated.size > 0)) {
			known = undefined
			override ??= dropCapWith(known)
			stated = statedWith(known)
		}

		let element: "text:p" | "text:h"
		let attributes: [string, string][]
		let styleName: string | undefined
		let styling: ParagraphStyling

		if (known !== undefined) {
			element = known.element
			// Its own start tag keeps its ids (xml:id, Part 3 §19.920, and text:id): metadata naming the paragraph
			// still names it; another paragraph's start tag names that one.
			attributes = known.attributes
				.filter(([name]) => known === source || !/(^|:)id$/u.test(name))
				.map(([name, value]) => [name, value])
			styleName = known.styleName
			styling = this.stylingOf(styleName, styleId)
		} else {
			// A new paragraph's style follows from its properties alone: made once for each set of them.
			// Tab stops written count from the paragraph's indent: one style per indent they count from.
			const tabsFrom =
				listed && (this.tabsMove(direct) || (context.tabsRelativeToIndent && direct.has("tabs")))
					? `\u0000${String(this.tabMargin(direct, styleId))}`
					: ""
			// Indents of its own are written with the list level's they are over.
			const under = direct.has("ind") ? this.levelOf(direct) : undefined
			const indentsFrom = under === undefined ? "" : `\u0000${sortedAttributes(under.attributes)}`
			// Those its list level gives are left out of the style.
			const fromLevel = this.levelGives(direct) ? "\u0000level" : ""
			const cacheKey =
				source === undefined && master === undefined
					? `${pPrKey}\u0000${markKey}\u0000${override ?? ""}${tabsFrom}${indentsFrom}${fromLevel}\u0000${[...stated].join()}`
					: undefined
			let made = cacheKey === undefined ? undefined : this.paragraphStyles.get(cacheKey)

			if (made === undefined) {
				made = this.paragraphStyle(direct, mark, source, master, override, pageNumber, stated)

				if (cacheKey !== undefined) {
					if (this.paragraphStyles.size >= CACHE_LIMIT) this.paragraphStyles.clear()

					this.paragraphStyles.set(cacheKey, made)
				}
			}

			styleName = made.name
			styling = made.styling
			element = level !== undefined && level >= 0 && level < 9 ? "text:h" : "text:p"
			attributes = made.name === context.mapper.defaultParagraphStyle ? [] : [["text:style-name", made.name]]

			if (element === "text:h") attributes.push(["text:outline-level", String((level ?? 0) + 1)])
		}

		// A note's or a comment's paragraphs are written amid the paragraph its reference is in.
		const around = this.currentStyle
		const aroundIndexed = this.indexed

		this.currentStyle = styleName
		this.indexed = context.inIndex?.(document, node)

		const starts = this.startsBefore(document, node)
		const outer = this.capRun

		this.capRun = lone ? { base: styling.base } : undefined

		let content: string

		try {
			content =
				joined.length > 0
					? this.joinedInline(document, [node, ...joined], styling, cap)
					: this.inline(document, node, styling, text === undefined ? undefined : mapText(text, wmlText(document, node)), cap)
		} finally {
			this.capRun = outer
			this.currentStyle = around
			this.indexed = aroundIndexed
		}

		const inner = `${starts}${content}`

		// A split's second half of a paragraph that had an id: an id of its own.
		if (this.freshIds && !attributes.some(([name]) => name === "xml:id"))
			attributes.push(["xml:id", context.registry.name("para", true)])

		return `<${element}${context.declarations}${attributeList(attributes)}${inner === "" ? "/>" : `>${inner}</${element}>`}`
	}

	// The writing mode a paragraph of the source's style `name`, based on `styleId`, takes from the written styles: its own,
	// else its common style's, that of the ones the edit bases it on.
	private writtenMode(name: string | undefined, styleId: string | undefined): string | undefined {
		const { chains, mapper, scope, sheet, sourceChains } = this.context

		if (sourceChains === undefined) return mapper.paragraph(name, scope).resolvedParagraph.get("style:writing-mode")

		const modeOf = (style: OdfStyle | undefined): string | undefined =>
			style?.properties.get("paragraph")?.attributes.get("style:writing-mode")
		const style = name === undefined ? undefined : sheet.style("paragraph", name, scope)
		const seen = new Set<string>()
		let mode = style?.automatic === true ? modeOf(style) : undefined

		for (
			let at = styleId ?? chains.defaultParagraphStyle;
			mode === undefined && at !== undefined && !seen.has(at);
			at = chains.basedOn(at)
		) {
			seen.add(at)
			mode = modeOf(sheet.commonStyle("paragraph", at))
		}

		return mode ?? sheet.defaults.get("paragraph")?.properties.get("paragraph")?.attributes.get("style:writing-mode")
	}

	// Whether the edit has a paragraph's common style take its direction from another writing mode.
	private remoded(styleId: string | undefined): boolean {
		const { mapper, scope, sourceChains } = this.context

		if (sourceChains === undefined) return false

		const common = this.commonStyle(styleId)

		return this.writtenMode(undefined, styleId) !== mapper.paragraph(common, scope).resolvedParagraph.get("style:writing-mode")
	}

	// Whether the edit changed what a paragraph's common style gives of a property that ODF has in parts, the paragraph
	// stating some of them (its borders, its widows and orphans).
	private restyledPart(local: string, direct: Props): boolean {
		const { chains, sourceChains } = this.context

		if (sourceChains === undefined || !direct.has(local) || (local !== "pBdr" && local !== "widowControl")) return false

		const styleId = direct.get("pStyle")?.attributes.get("val")
		const was = sourceChains.paragraph(styleId).pPr.get(local)
		const now = chains.paragraph(styleId).pPr.get(local)

		return was === undefined || now === undefined ? was !== now : !sameValue(was, now)
	}

	// The writing mode a paragraph states: that of the direction it shows, where it would take another from its style's
	// (`mode`), or with none there from the cell, table or page it is in (undefined: the same).
	private pageMode(document: XmlDocument, paragraph: number, direct: Props, mode: string | undefined): string | undefined {
		const { pageRtl } = this.context.mapper
		const bidi = direct.get("bidi")
		const given = modeRtl(mode)

		// Its style's.
		if (bidi === undefined && given !== undefined) return undefined

		const rtl = bidi === undefined ? pageRtl : bidi.attributes.get("val") !== "off"

		if (rtl === (given ?? this.cellRtl(document, paragraph) ?? pageRtl)) return undefined

		return rtl ? "rl-tb" : "lr-tb"
	}

	// The direction the cell a paragraph or drawing is in gives it: its own, else the table's; undefined outside of tables.
	private cellRtl(document: XmlDocument, node: number): boolean | undefined {
		let cell = -1
		let row = document.parent(node)

		while (row > 0 && document.localName(row) !== "tr") {
			if (document.localName(row) === "tc") cell = row

			row = document.parent(row)
		}

		if (row <= 0) return undefined

		const tcPr = child(document, cell, "tcPr")

		// Lines running down the page (tb-rl).
		if (tcPr >= 0 && child(document, tcPr, "textDirection") >= 0) return false

		const own = this.context.cellRtl?.(document, cell)

		if (own !== undefined) return own

		return this.tableRtl(document, row)
	}

	// Whether the table a row is in runs right to left.
	private tableRtl(document: XmlDocument, row: number): boolean {
		const table = document.parent(row)
		let tables = this.rtlTables.get(document)

		if (tables === undefined) {
			tables = new Map()
			this.rtlTables.set(document, tables)
		}

		let rtl = tables.get(table)

		if (rtl === undefined) {
			rtl = rowRtl(document, row, this.context.chains)
			tables.set(table, rtl)
		}

		return rtl
	}

	// Whether each table asked about runs right to left.
	private readonly rtlTables = new WeakMap<XmlDocument, Map<number, boolean>>()

	private readonly paragraphStyles = new Map<string, { name: string; styling: ParagraphStyling }>()

	// The drop cap a cap paragraph gives the paragraph after it.
	// Undefined where it holds no letters (they were deleted).
	private dropCapOf(document: XmlDocument, cap: number, paragraph: number): WrittenDropCap | undefined {
		const frame = child(document, child(document, cap, "pPr"), "framePr")
		const all = wmlText(document, cap)
		// A comment's start among them is no letter.
		const letters = all.replace(/\ufffc/gu, "")
		const count = [...letters].length
		const rest = wmlText(document, paragraph).slice(all.length)

		if (count === 0) return undefined

		return {
			lines: Math.max(1, Number(attributeOf(document, frame, "w:lines") ?? "1") || 1),
			count,
			word: !/\s/u.test(letters) && (rest === "" || /^\s/u.test(rest)),
			distance: Math.max(0, Number(attributeOf(document, frame, "w:hSpace") ?? "0") || 0)
		}
	}

	// Bookmarks started between blocks before a paragraph (the paragraph holding the start was deleted, Part 3
	// §6.2.1.3: a bookmark marks text): started at its start, the first paragraph after them.
	private readonly pendingStarts = new WeakMap<XmlDocument, Map<number, string[]>>()

	private startsBefore(document: XmlDocument, paragraph: number): string {
		let byParagraph = this.pendingStarts.get(document)

		if (byParagraph === undefined) {
			byParagraph = new Map()
			this.pendingStarts.set(document, byParagraph)

			const names: string[] = []
			const visit = (container: number): void => {
				for (let at = document.firstChildElement(container); at >= 0; at = document.nextSiblingElement(at)) {
					const local = document.localName(at)

					if (local === "bookmarkStart" && container !== paragraph) {
						const parentLocal = document.localName(container)

						if (parentLocal !== "p") {
							names.push(document.attribute(at, "w:name") ?? "")
							this.bookmarks.set(document.attribute(at, "w:id") ?? "", document.attribute(at, "w:name") ?? "")

							continue
						}
					}

					if (local === "p") {
						if (names.length > 0 && !unwrittenCarrier(document, at)) byParagraph?.set(at, names.splice(0))
					} else if (local !== "r" && local !== "pPr" && local !== "rPr") visit(at)
				}
			}

			visit(document.documentElement())
		}

		const names = byParagraph.get(paragraph)

		return names === undefined ? "" : names.map(name => `<${this.markOf(name)}-start text:name="${esc(name)}"/>`).join("")
	}

	// A list paragraph without indents of its own, in a level that places its label from the paragraph's margin
	// (label-width-and-position, Part 3 §20.431): LibreOffice adds the style's margin to the level's, where
	// WordprocessingML takes the level's over the style's. Its indents as they show are written as its own.
	private listIndents(direct: Props): Props {
		if (direct.has("ind") || !this.labelFromMargin(direct)) return direct

		const styleId = direct.get("pStyle")?.attributes.get("val")
		const fromStyle = this.context.chains.paragraph(styleId).pPr.get("ind")

		// A level the list style leaves out adds nothing of its own.
		if (fromStyle === undefined && this.sheetLevel(direct)?.level === undefined) return direct

		const fromLevel = this.levelOf(direct)
		const attributes = new Map([...(fromStyle?.attributes ?? []), ...(fromLevel?.attributes ?? [])])

		return attributes.size > 0 ? new Map([...direct, ["ind", { attributes, children: "" }]]) : direct
	}

	// Whether a paragraph is in a list level that places its label from the paragraph's margin (label-width-and-position).
	private labelFromMargin(direct: Props): boolean {
		return this.marginLevel(direct) !== undefined
	}

	// The geometry of that level; undefined where the paragraph is in no such one.
	private marginLevel(direct: Props): LevelGeometry | undefined {
		const at = this.sheetLevel(direct)

		if (at === undefined) return undefined

		// A level the list style leaves out is one of these, at 0.
		const geometry = levelGeometry(at.level)

		return geometry.mode === "label-width-and-position" ? geometry : undefined
	}

	// The level a paragraph is at of a list style the source has: `level` undefined where that leaves it out.
	private sheetLevel(direct: Props): { readonly level: OdfListLevel | undefined } | undefined {
		const numPr = direct.get("numPr")
		const numId = numPr === undefined ? undefined : /<numId val="([^"]*)">/u.exec(numPr.children)?.[1]
		const target = numId === undefined ? undefined : this.context.list(numId)

		if (numPr === undefined || target === undefined || target.outline) return undefined

		const list = this.context.sheet.listStyle(target.style, this.context.scope)
		const ilvl = Number(/<ilvl val="([^"]*)">/u.exec(numPr.children)?.[1] ?? "0")

		return list === undefined ? undefined : { level: list.levels.get(ilvl + 1) }
	}

	// The left indent a paragraph style gives, in points.
	private styleLeft(styleId: string | undefined, chains: StyleChains = this.context.chains): number {
		return Number(chains.paragraph(styleId).pPr.get("ind")?.attributes.get("left") ?? "0") / 20 || 0
	}

	// Whether indents the source paragraph has of its list, beside its style's margin, are not what the paragraph's list
	// and style give it now: the edit changed its style, its list or its level. They are its own then.
	private indentsMoved(direct: Props, source: ParagraphSource): boolean {
		const { chains, mapper, scope, sourceChains } = this.context
		const ind = direct.get("ind")

		if (ind === undefined || !source.pPr.includes("<ind") || mapper.paragraph(source.styleName, scope).ownIndent) return false

		const style = direct.get("pStyle")?.attributes.get("val")

		// A list header, an item's later paragraph.
		if (!direct.has("numPr")) {
			const was = this.sourceProps(source.pPr).get("pStyle")?.attributes.get("val")

			return this.styleLeft(style) !== this.styleLeft(was, sourceChains ?? chains)
		}

		const geometry = this.marginLevel(direct)

		if (geometry === undefined) return true

		const given = listIndent(geometry, this.styleLeft(style))
		const differs = (name: string, points: number): boolean => Math.abs(Number(ind.attributes.get(name) ?? "0") - points * 20) > 1

		return differs("left", given.left) || differs("firstLine", given.firstLine)
	}

	private readonly tabLefts = new Map<StyleChains, Map<string | undefined, number>>()

	// The left margin a paragraph style's tab stops count from (TabsRelativeToIndent), in points: that of the style in its
	// chain that states them, as the translator places them (0 for the default style's).
	private tabsLeft(styleId: string | undefined, chains: StyleChains = this.context.chains): number {
		let known = this.tabLefts.get(chains)

		if (known === undefined) {
			known = new Map()
			this.tabLefts.set(chains, known)
		}

		let left = known.get(styleId)

		if (left !== undefined) return left

		const seen = new Set<string>()
		let at = styleId !== undefined && chains.has(styleId) ? styleId : chains.defaultParagraphStyle

		while (at !== undefined && !seen.has(at) && !this.statesTabs(at, chains)) {
			seen.add(at)
			at = chains.basedOn(at)
		}

		left = at === undefined || seen.has(at) ? 0 : this.styleLeft(at, chains)
		known.set(styleId, left)

		return left
	}

	// Whether a common style states tab stops of its own: in the source, by the edit, or as the save writes one whose
	// inherited stops the edit moved (OdtWrite.movesTabs).
	private statesTabs(id: string, chains: StyleChains): boolean {
		const { sheet, sourceChains } = this.context
		const style = sheet.commonStyle("paragraph", id)

		if (style?.properties.get("paragraph")?.children.some(item => item.name === "style:tab-stops") === true) return true

		const now = chains.paragraph(id).pPr
		const base = chains.basedOn(id)

		if (base === undefined ? style === undefined : shownTabs(now) !== shownTabs(chains.paragraph(base).pPr)) return true

		return (
			style !== undefined &&
			sourceChains !== undefined &&
			chains !== sourceChains &&
			shownTabs(now) !== "" &&
			!sameTabs(sourceChains.paragraph(id).pPr, now, true) &&
			this.styleLeft(id, chains) !== this.styleLeft(base, chains)
		)
	}

	// Whether a list paragraph's own indents are those its label-width-and-position level gives it (the level's offsets
	// from its style's margin), as the translator writes them. Left out of its style: LibreOffice adds a paragraph's own
	// margin to the level's.
	private levelGives(direct: Props, chains: StyleChains = this.context.chains): boolean {
		const ind = direct.get("ind")
		const geometry = ind === undefined ? undefined : this.marginLevel(direct)

		if (ind === undefined || geometry === undefined) return false

		const { left, firstLine } = listIndent(geometry, this.styleLeft(direct.get("pStyle")?.attributes.get("val"), chains))
		const side = (name: string): number => Number(ind.attributes.get(name) ?? "0")

		return (
			side("left") === twips(left) &&
			side("firstLine") === (twips(firstLine) || 0) &&
			[...ind.attributes.keys()].every(name => name === "left" || name === "firstLine")
		)
	}

	// Whether the style's tab stops would show elsewhere for the paragraph: they count from its indent
	// (TabsRelativeToIndent), and it counts from another than the style stating them.
	private tabsMove(direct: Props): boolean {
		if (!this.context.tabsRelativeToIndent) return false

		const styleId = direct.get("pStyle")?.attributes.get("val")
		const chain = this.context.chains.paragraph(styleId).pPr

		return shownTabs(chain) !== "" && this.tabMargin(direct, styleId) !== this.tabsLeft(styleId)
	}

	// Where tab stops count from (TabsRelativeToIndent), in points: the left indent written with any indent of the
	// paragraph's own (indentOf; `indented`: whether one is, not one its list level gives), else a label-alignment list
	// level's, else its style's (as the translator reads them back).
	private tabMargin(
		direct: Props,
		styleId: string | undefined,
		chains: StyleChains = this.context.chains,
		indented = !this.levelGives(direct, chains)
	): number {
		const own = direct.get("ind")

		if (own !== undefined && indented)
			return Number(this.indentOf(styleId, direct, own, chains).attributes.get("left") ?? "0") / 20 || 0

		const chain = chains.paragraph(styleId).pPr
		const numPr = direct.get("numPr") ?? chain.get("numPr")
		const numId = numPr === undefined ? undefined : /<numId val="([^"]*)">/u.exec(numPr.children)?.[1]

		if (numPr !== undefined && numId !== undefined) {
			const ilvl = Number(/<ilvl val="([^"]*)">/u.exec(numPr.children)?.[1] ?? "0")
			const target = this.context.list(numId)
			// A list the save writes anew has label-alignment levels.
			const style =
				target === undefined || target.outline ? undefined : this.context.sheet.listStyle(target.style, this.context.scope)
			const level = style?.levels.get(ilvl + 1)
			const mode =
				style === undefined
					? target === undefined || target.outline
						? undefined
						: "label-alignment"
					: level === undefined
						? undefined
						: levelGeometry(level).mode
			const left = mode === "label-alignment" ? this.context.levelIndent(numId, ilvl)?.attributes.get("left") : undefined

			if (left !== undefined) return Number(left) / 20 || 0
		}

		return this.styleLeft(styleId, chains)
	}

	// Whether tab stops of a paragraph's own count from another indent (TabsRelativeToIndent) than those of `source`: a
	// list's or level's it was not in.
	private tabsMoved(direct: Props, source: ParagraphSource): boolean {
		const { chains, sourceChains, tabsRelativeToIndent } = this.context

		if (!tabsRelativeToIndent || !direct.has("tabs")) return false

		const was = this.sourceProps(source.pPr)
		const from = source.numPr === undefined ? was : new Map([...was, ["numPr", source.numPr]])
		const style = (props: Props): string | undefined => props.get("pStyle")?.attributes.get("val")

		return this.tabMargin(direct, style(direct)) !== this.tabMargin(from, style(was), sourceChains ?? chains)
	}

	// Whether the edit moved the tab stops of a paragraph's common style where they count from the paragraph's indent
	// (TabsRelativeToIndent): its own, a list level's; or the margin a list places it from; or gave that style another
	// direction, or others of the borders the paragraph states some of.
	restyled(document: XmlDocument, paragraph: number): boolean {
		const { sourceChains } = this.context

		if (sourceChains === undefined) return false

		const direct = this.paragraphProps(document, child(document, paragraph, "pPr")).props
		const styleId = direct.get("pStyle")?.attributes.get("val")

		return (
			this.restyledTabs(direct) ||
			(direct.has("ind") && this.styleLeft(styleId) !== this.styleLeft(styleId, sourceChains)) ||
			this.remoded(styleId) ||
			this.restyledPart("pBdr", direct) ||
			this.restyledPart("widowControl", direct)
		)
	}

	private restyledTabs(direct: Props): boolean {
		const { chains, sourceChains, tabsRelativeToIndent } = this.context

		if (sourceChains === undefined || !tabsRelativeToIndent) return false

		const styleId = direct.get("pStyle")?.attributes.get("val")
		const now = chains.paragraph(styleId).pPr

		return (
			!sameTabs(sourceChains.paragraph(styleId).pPr, now, true) ||
			// Where they show, but counted from another margin: the style stating them has another, or another states them.
			(shownTabs(now) !== "" && this.tabsLeft(styleId, sourceChains) !== this.tabsLeft(styleId))
		)
	}

	private stylingOf(name: string | undefined, styleId: string | undefined): ParagraphStyling {
		const key = `${styleId ?? ""}\u0000${name ?? ""}`
		let styling = this.styling.get(key)

		if (styling === undefined) {
			styling = new ParagraphStyling(this.context, this.learning, name, styleId)
			this.styling.set(key, styling)
		}

		return styling
	}

	// The page number a paragraph starting a page style says itself: its source's, where its common style gives another.
	private keptPageNumber(source: ParagraphSource | undefined, styleId: string | undefined): string | undefined {
		const numberOf = this.context.pageNumberNamed

		if (numberOf === undefined) return undefined

		const kept = source === undefined ? "auto" : numberOf(source.styleName)

		return numberOf(this.commonStyle(styleId)) === kept ? undefined : kept
	}

	// The common style of a paragraph with w:pStyle `styleId`.
	private commonStyle(styleId: string | undefined): string | undefined {
		return styleId === undefined ? this.context.mapper.defaultParagraphStyle : this.context.paragraphStyle(styleId)
	}

	// A new automatic paragraph style for these properties: the source paragraph's style patched where its
	// properties changed, else written out from them.
	private paragraphStyle(
		direct: Props,
		mark: Props,
		source: ParagraphSource | undefined,
		master?: string,
		dropCap?: string,
		pageNumber?: string,
		stated?: ReadonlyMap<string, string>
	): { name: string; styling: ParagraphStyling } {
		const context = this.context
		const styleId = direct.get("pStyle")?.attributes.get("val")
		const parent = this.commonStyle(styleId)

		if (styleId !== undefined && parent === undefined) this.refuse("styles", `the paragraph style ${styleId}`)

		const base = source?.styleName === undefined ? undefined : context.sheet.style("paragraph", source.styleName, context.scope)
		const automatic = base?.automatic === true ? base : undefined
		const paragraph = new Map<string, string>(oneBreak(automatic?.properties.get("paragraph")?.attributes ?? new Map()))
		let tabs: string | undefined
		const chain = context.chains.paragraph(styleId).pPr
		const sourceDirect = source === undefined ? new Map<string, PropertyValue>() : this.sourceProps(source.pPr)
		const ind = direct.get("ind")
		const wasInd = sourceDirect.get("ind")
		const indentsMoved = source !== undefined && this.indentsMoved(direct, source)
		// Indents its list gives the paragraph, not its style, are not written: its tab stops count from what is.
		const fromLevel =
			automatic !== undefined && !indentsMoved && ind !== undefined && wasInd !== undefined && sameValue(ind, wasInd)
				? this.labelFromMargin(direct) && !context.mapper.paragraph(source?.styleName, context.scope).ownIndent
				: this.levelGives(direct)
		const marginLeft = this.tabMargin(direct, styleId, context.chains, !fromLevel)
		const sourceChildren = automatic?.properties.get("paragraph")?.children ?? []
		const sourceTabs = this.ownTabs(source?.styleName)
		const sourceStops = this.sourceStops(source?.styleName, sourceTabs, sourceDirect)
		const sameStyle = sourceDirect.get("pStyle")?.attributes.get("val") === styleId
		const { sourceChains, tabsRelativeToIndent } = context
		// The source's tab stops still show where they did: they count from the same indent (TabsRelativeToIndent), and are
		// its style's as that was or take the place of those.
		const stopsStay =
			sameStyle &&
			source !== undefined &&
			!this.tabsMoved(direct, source) &&
			!this.restyledTabs(direct) &&
			(sourceChains === undefined || sameTabs(sourceChains.paragraph(styleId).pPr, chain, tabsRelativeToIndent)) &&
			this.stopsStay(sourceDirect.get("tabs"), sourceStops, marginLeft)
		let tabsKept = false
		const changed = new Set<string>()
		// Paragraph properties that are the style's text properties in ODF (hyphenation): undefined to remove.
		const paragraphText = new Map<string, string | undefined>()
		const write = (local: string, now: PropertyValue): void => {
			const value = this.inEffect(styleId, local, now, direct)

			if (local === "tabs") {
				tabs = this.tabStopMarkup(value, marginLeft, styleId, parent, sourceStops) ?? this.refuseProperty("paragraph", local)

				return
			}

			const written =
				local === "pBdr"
					? this.borders(value, now, source === undefined ? [parent] : [source.styleName, parent], paragraph)
					: paragraphAttributes(local, value, { tabsRelativeToIndent: context.tabsRelativeToIndent, marginLeft })

			if (written === undefined) this.refuseProperty("paragraph", local)

			for (const [name, item] of written.attributes) paragraph.set(name, item)
			for (const [name, item] of written.text ?? []) paragraphText.set(name, item)
		}

		for (const local of new Set([...direct.keys(), ...sourceDirect.keys()])) {
			if (local === "pStyle" || local === "numPr" || local === "outlineLvl") continue

			const now = direct.get(local)
			const was = sourceDirect.get(local)

			// A list paragraph's indents come from its list: out of it, or with a label it had none of, they are the paragraph's own.
			const fromList = local === "ind" && source?.listed === true && !(source.numPr !== undefined && direct.has("numPr"))
			// Borders the source leaves out are its style's, and so is the space above and below: one it has beside a table
			// alone (tableSpacing.ts) is not stated yet.
			const stays =
				local === "tabs"
					? stopsStay
					: local === "pBdr"
						? sameStyle
						: local === "spacing"
							? sameStyle || paragraph.has("fo:margin-top") || paragraph.has("fo:margin-bottom")
							: !fromList && !(local === "ind" && indentsMoved)

			if (
				automatic !== undefined &&
				now !== undefined &&
				was !== undefined &&
				sameValue(now, was) &&
				stays &&
				!this.restyledPart(local, direct)
			) {
				if (local === "tabs") tabsKept = true

				continue
			}

			changed.add(local)

			for (const name of paragraphSources(local)) paragraph.delete(name)
			for (const name of paragraphTextSources(local)) paragraphText.set(name, undefined)

			if (local === "tabs") tabs = ""
			if (now !== undefined) {
				if (local !== "ind" || !fromLevel) write(local, now)
			} else if (local === "pBdr") for (const name of ["style:join-border", "style:shadow"]) paragraph.delete(name)
		}

		if (automatic === undefined) {
			// A new style: every property written out.
			for (const [local, now] of direct) {
				if (changed.has(local) || local === "pStyle" || local === "numPr" || local === "outlineLvl") continue
				if (local === "ind" && fromLevel) continue

				write(local, now)
			}
		}

		if (tabsKept && sourceTabs !== undefined) tabs = tabStopElements(sourceTabs)
		// None to write: its style's, unless the paragraph clears those.
		else if (tabs === "" && (!direct.has("tabs") || shownTabs(chain) === "")) tabs = undefined

		// Tab stops count from the indent (TabsRelativeToIndent): a paragraph counting from another indent than the style
		// stating them (its own, a list level's, that of a style based on it) keeps the style's stops where they show, as
		// its own. So does one whose style is written with others than the edit gives it, none included.
		const more = context.moreTabs?.(parent) === true

		if (tabs === undefined && !tabsKept && (more || this.tabsMove(direct))) {
			const shown = this.tabStopMarkup(effectiveTabs(chain.get("tabs"), NO_STOPS), marginLeft, styleId, parent, sourceStops)

			tabs = more ? (shown ?? this.refuseProperty("paragraph", "tabs")) : shown || undefined
		}

		// What else the source's paragraph properties hold (a drop cap, a background image: Part 3 §17.9, §17.3),
		// which no edit reaches, in schema order after the tab stops; a background image goes with a changed
		// background colour.
		let others = ""

		for (const item of sourceChildren) {
			if (item.name === "style:tab-stops") continue
			if (item.name === "style:background-image" && changed.has("shd")) continue
			if (item.name === "style:drop-cap" && dropCap !== undefined) continue

			const markup = elementMarkup(item)

			if (markup === undefined) this.refuse("paragraph", `the paragraph property ${item.name}`)

			others += markup
		}

		// A drop cap comes after the tab stops, before the rest (Part 3 §17.6).
		if (dropCap !== undefined) others = dropCap + others

		// Text properties: the paragraph mark's.
		const sourceMark = source === undefined ? new Map<string, PropertyValue>() : this.sourceProps(source.mark)
		const text = new Map<string, string>(automatic?.properties.get("text")?.attributes ?? [])
		const fontSize = this.fontSizeOf(styleId, mark)
		const shown = mergeRuns(context.chains.paragraph(styleId).rPr, mark)

		for (const local of new Set([...mark.keys(), ...sourceMark.keys()])) {
			const now = mark.get(local)
			const was = sourceMark.get(local)

			if (automatic !== undefined && now !== undefined && was !== undefined && sameValue(now, was)) continue

			for (const name of runSources(local)) text.delete(name)

			if (!mark.has(statedBy(local, mark))) continue

			const written = statedRun(local, mark, shown, context.fonts, fontSize)

			if (written === undefined) this.refuseProperty("run", local)

			for (const [name, value] of written) text.set(name, value)
		}

		if (automatic === undefined) {
			for (const local of mark.keys()) {
				const written = statedRun(local, mark, shown, context.fonts, fontSize)

				if (written === undefined) this.refuseProperty("run", local)

				for (const [name, value] of written) text.set(name, value)
			}
		}

		const attributes = new Map<string, string>()

		for (const [name, value] of automatic?.attributes ?? []) {
			if (name === "style:name" || name === "style:family" || name === "style:parent-style-name" || name === "style:display-name")
				continue

			attributes.set(name, value)
		}

		if (parent !== undefined) attributes.set("style:parent-style-name", parent)

		// None: said so where a style it comes from names one.
		if (master === "" && (context.masterNamed?.(parent) ?? "") === "") attributes.delete("style:master-page-name")
		else if (master !== undefined) attributes.set("style:master-page-name", master)

		if (pageNumber !== undefined) paragraph.set("style:page-number", pageNumber)

		for (const [name, value] of stated ?? []) paragraph.set(name, value)

		// One break alone: a page break before it, its own or the one it shows from its style, else the "no" after it, which
		// takes back either its style gives. A "no" before it leaves its style's after it, which the block after goes by.
		const before = paragraph.get("fo:break-before")
		const given = context.mapper.paragraph(parent, context.scope).resolvedParagraph
		const starts = context.chains.paragraph(styleId).pPr.get("pageBreakBefore")?.attributes.has("val") === false

		if (before === "auto") {
			// Nothing to take back where the paragraph's own was the block before's. The edit may have the style start a page.
			if (
				paragraph.has("fo:break-after") ||
				(!starts &&
					(given.get("fo:break-after") === "page" ||
						(stated?.has("fo:break-before") === true && given.get("fo:break-before") !== "page")))
			)
				paragraph.delete("fo:break-before")
		} else if (before !== undefined || (!direct.has("pageBreakBefore") && given.get("fo:break-before") === "page"))
			paragraph.delete("fo:break-after")

		for (const [name, value] of paragraphText) {
			if (value === undefined) text.delete(name)
			else text.set(name, value)
		}

		const properties = paragraphMarkup(paragraph, tabs, others, text)

		// Nothing of its own: the common style itself.
		if (properties === "" && attributes.size <= 1 && parent !== undefined && master === undefined)
			return { name: parent, styling: this.stylingOf(parent, styleId) }

		const name = context.registry.style("paragraph", "P", sortedAttributes(attributes), properties)
		const resolvedText = new Map<string, string>()

		for (const [key, value] of text) resolvedText.set(key, value)

		return { name, styling: new ParagraphStyling(context, this.learning, name, styleId, resolvedText, fontSize) }
	}

	// A paragraph's own property as it takes effect: an ODF automatic style's indents, borders, tab stops and space
	// above and below are one item each (what it leaves out is none), WordprocessingML's parts each fall back to the
	// style's. `props`: all of the paragraph's own.
	private inEffect(styleId: string | undefined, local: string, own: PropertyValue, props: Props): PropertyValue {
		if (local === "ind") return this.indentOf(styleId, props, own)

		const inherited = this.context.chains.paragraph(styleId).pPr.get(local)

		if (inherited === undefined) return own
		if (local === "spacing") return spacingOver(inherited, own)
		if (local === "tabs") return effectiveTabs(inherited, own)
		if (local !== "pBdr") return own

		const merged: Props = new Map([[local, inherited]])

		mergeProperty(merged, local, own)

		return merged.get(local) ?? own
	}

	// A paragraph's indents as they take effect: WordprocessingML's sides each fall back to the list level's, then the
	// style's.
	private indentOf(
		styleId: string | undefined,
		direct: Props,
		own: PropertyValue,
		chains: StyleChains = this.context.chains
	): PropertyValue {
		const inherited = chains.paragraph(styleId).pPr.get("ind")
		const level = this.levelOf(direct)

		return inherited === undefined && level === undefined
			? own
			: { attributes: new Map([...(inherited?.attributes ?? []), ...(level?.attributes ?? []), ...own.attributes]), children: "" }
	}

	// The indents of the list level a paragraph of properties `direct` is at.
	private levelOf(direct: Props): PropertyValue | undefined {
		const numPr = direct.get("numPr")?.children ?? ""
		const numId = /<numId val="([^"]*)">/u.exec(numPr)?.[1]

		return numId === undefined ? undefined : this.context.levelIndent(numId, Number(/<ilvl val="([^"]*)">/u.exec(numPr)?.[1] ?? "0"))
	}

	// Border attributes for the sides in effect (`value`; `own`: those the paragraph itself gives). w:pBdr does not say all
	// of a line (a double one's widths, a hairline's): it is copied from the one of the paragraph `styles`, else from the
	// nearest double line or the source paragraph, that draws it. Undefined: the paragraph's own is one only a source can
	// give; a style's such stays the style's. `kept`: what else the new style says, over its parent, the last of `styles`.
	private borders(
		value: PropertyValue,
		own: PropertyValue,
		styles: readonly (string | undefined)[],
		kept: ReadonlyMap<string, string>
	): ParagraphAttributes | undefined {
		const { mapper, paragraphLineNear: near, scope, sheet, version } = this.context
		const resolvedOf = (name: string | undefined): Attributes => mapper.paragraph(name, scope).resolvedParagraph
		const resolved = styles.map(resolvedOf)
		const sideOf = (children: string, side: string): string | undefined => new RegExp(`<${side}(?=[ >])[^>]*>`, "u").exec(children)?.[0]
		const out: [string, string][] = []

		for (const side of SIDES) {
			const drawn = sideOf(value.children, side)

			if (drawn === undefined) continue

			const draws = (attributes: Attributes): boolean =>
				propsOfMarkup(`<w:pBdr>${paragraphSide(side, attributes)}</w:pBdr>`, this.sideCache).get("pBdr")?.children === drawn
			const given = resolved.find(draws)
			const nearest =
				given === undefined && near !== undefined && drawn.includes(' val="double"')
					? borderAttributes(drawn, true, { sheet: undefined, own: resolved[0], near })
					: undefined
			const from = given ?? (nearest === undefined ? this.sourceSide(drawn, draws) : undefined)

			if (from !== undefined) {
				const widths = from.get(`style:border-line-width-${side}`)

				out.push(
					[`fo:border-${side}`, from.get(`fo:border-${side}`) ?? "none"],
					[`fo:padding-${side}`, `${/ space="([^"]*)"/u.exec(drawn)?.[1] ?? "0"}pt`]
				)

				if (widths !== undefined) out.push([`style:border-line-width-${side}`, widths])

				continue
			}

			const written = nearest ?? borderAttributes(drawn, true, { sheet, own: resolved[0] })

			if (written !== undefined) out.push(...written)
			else if (sideOf(own.children, side) !== undefined) return undefined
		}

		// Word's w:frame and w:shadow are looks of the line.
		if (version === undefined) return { attributes: out }

		// The bottom side says whether neighbours' borders stay apart, sides without a line that a shadow shows (paragraphSide).
		const says = (name: string): string | undefined => kept.get(name) ?? resolved.at(-1)?.get(name)
		const apart = sideOf(value.children, "bottom")?.includes(' frame="1"') === true

		if (apart !== (says("style:join-border") === "false")) out.push(["style:join-border", String(!apart)])

		if (
			(says("style:shadow") ?? "none") !== "none" &&
			SIDES.every(side => /^<[a-z]+(?=.* val="(?:nil|none)")(?!.* shadow="1")/u.test(sideOf(value.children, side) ?? ""))
		)
			out.push(["style:shadow", "none"])

		return { attributes: out }
	}

	private readonly sideCache = new Map<string, Props>()
	private readonly sourceSides = new Map<string, { from: Attributes | undefined; seen: number }>()

	// The properties of a source paragraph that draws a side as `drawn` (`draws`), found once.
	private sourceSide(drawn: string, draws: (attributes: Attributes) => boolean): Attributes | undefined {
		const { mapper, scope } = this.context
		const sources = this.sources()
		const found = this.sourceSides.get(drawn) ?? { from: undefined, seen: 0 }

		for (; found.from === undefined && found.seen < sources.length; found.seen++) {
			const source = sources[found.seen]

			if (source?.pPr.includes(drawn) !== true) continue

			const attributes = mapper.paragraph(source.styleName, scope).resolvedParagraph

			if (draws(attributes)) found.from = attributes
		}

		this.sourceSides.set(drawn, found)

		return found.from
	}

	private readonly knownSources: ParagraphSource[] = []

	// The source paragraphs so far, in order (more come as regions are written).
	private sources(): readonly ParagraphSource[] {
		const { paragraphSources } = this.context
		const known = this.knownSources.length

		if (paragraphSources.size > known) appendAll(this.knownSources, [...paragraphSources.values()].slice(known))

		return this.knownSources
	}

	// The tab stops of the source paragraphs so far: by w:tab, and by those of the paragraph (stopSet) and w:tab.
	private readonly stopIndex = {
		seen: 0,
		stops: new Map<string, Attributes>(),
		inSet: new Map<string, Attributes>()
	}

	private sourceStopIndex(): OdfEmitter["stopIndex"] {
		const index = this.stopIndex
		const sources = this.sources()

		for (; index.seen < sources.length; index.seen++) {
			const { styleName = undefined, pPr = "" } = sources[index.seen] ?? {}

			if (!pPr.includes("<tabs")) continue

			const direct = this.sourceProps(pPr)
			const set = stopSet(direct.get("tabs"))

			for (const [text, attributes] of this.sourceStops(styleName, this.ownTabs(styleName), direct)) {
				if (!index.stops.has(text)) index.stops.set(text, attributes)
				if (!index.inSet.has(set + text)) index.inSet.set(set + text, attributes)
			}
		}

		return index
	}

	// The style:tab-stops an automatic paragraph style itself has.
	private ownTabs(styleName: string | undefined): OdfElement | undefined {
		const style = styleName === undefined ? undefined : this.context.sheet.style("paragraph", styleName, this.context.scope)

		return style?.automatic === true
			? style.properties.get("paragraph")?.children.find(item => item.name === "style:tab-stops")
			: undefined
	}

	// Where a style:tab-stop shows (twips), its position counting from `marginLeft` (points) where positions do.
	private stopAt(stop: Attributes | undefined, marginLeft: number): number {
		return tabStopAt(stop?.get("style:position"), this.context.tabsRelativeToIndent, marginLeft)
	}

	// Whether tab stops (w:tabs) show where the elements they were read from (`stops`) put them, counting from `marginLeft`.
	private stopsStay(tabs: PropertyValue | undefined, stops: ReadonlyMap<string, Attributes>, marginLeft: number): boolean {
		return tabStops(tabs).every(({ clear, text, position }) => {
			const attributes = stops.get(text)

			return clear || (attributes !== undefined && this.stopAt(attributes, marginLeft) === position)
		})
	}

	// The tab stops of a source paragraph's style (`own`: its own, else its common style's) by the w:tab each was read as.
	private sourceStops(styleName: string | undefined, own: OdfElement | undefined, direct: Props): Map<string, Attributes> {
		return this.pairedStops(
			direct.get("tabs"),
			own ?? this.context.mapper.paragraph(styleName, this.context.scope).inheritedTabs?.stops
		)
	}

	// The elements of a style:tab-stops (`stops`) by the w:tab of `tabs` each was read as.
	pairedStops(tabs: PropertyValue | undefined, stops: OdfElement | undefined): Map<string, Attributes> {
		const read = tabStops(tabs).filter(stop => !stop.clear)
		const placed = new Map<number, Attributes>()

		if (read.length === 0) return new Map()

		// The last of two at one place shows.
		for (const stop of stops?.children ?? [])
			if (stop.name === "style:tab-stop") placed.set(this.stopAt(stop.attributes, 0), stop.attributes)

		const elements = [...placed].sort(([a], [b]) => a - b)

		return elements.length === read.length ? new Map(elements.map(([, stop], k) => [read[k]?.text ?? "", stop])) : new Map()
	}

	// Tab stops (w:tabs) as style:tab-stop elements counting from `marginLeft`. One of `source` or of the common style
	// `parent` keeps what else its element says (the character it aligns on, its leader's look). Undefined: ODF has
	// none such.
	tabStopMarkup(
		value: PropertyValue,
		marginLeft: number,
		styleId: string | undefined,
		parent: string | undefined,
		source: ReadonlyMap<string, Attributes>
	): string | undefined {
		const { chains, mapper, scope, sourceChains, tabsRelativeToIndent } = this.context
		const given = mapper.paragraph(parent, scope).inheritedTabs
		// The style's as the source has them, one the edit added as it is.
		const from = sourceChains !== undefined && (styleId === undefined || sourceChains.has(styleId)) ? sourceChains : chains
		const inherited = given === undefined ? [] : tabStops(from.paragraph(styleId).pPr.get("tabs"))
		const known = new Map(source)
		const wanted = tabStops(value).filter(stop => !stop.clear)
		let out = ""

		for (const stop of given?.stops.children ?? []) {
			const at = this.stopAt(stop.attributes, given?.marginLeft ?? 0)
			const read = stop.name === "style:tab-stop" ? inherited.find(item => item.position === at) : undefined

			// The last of two at one place shows.
			if (read !== undefined && !source.has(read.text)) known.set(read.text, stop.attributes)
		}

		// Those of a paragraph split off or put in a list are its source's.
		if (wanted.some(({ text }) => !known.has(text))) {
			const { stops, inSet } = this.sourceStopIndex()
			const set = stopSet(value)

			for (const { text } of wanted) {
				// First one with the same stops.
				const attributes = known.has(text) ? undefined : (inSet.get(set + text) ?? stops.get(text))

				if (attributes !== undefined) known.set(text, attributes)
			}
		}

		for (const { text, position } of wanted) {
			const attributes = known.get(text)
			const written =
				attributes === undefined
					? paragraphAttributes("tabs", { attributes: new Map(), children: text }, { tabsRelativeToIndent, marginLeft })?.tabs
					: `<style:tab-stop${sortedAttributes(this.stopAt(attributes, marginLeft) === position ? attributes : new Map([...attributes, ["style:position", twipsPoints(position - marginLeft * 20)]]))}/>`

			if (written === undefined) return undefined

			out += written
		}

		return out
	}

	private readonly sourceCache = new Map<string, Props>()

	// A props key back as props (keys are canonical: element names without prefix or end tags; only borders and tab stops
	// hold elements, named as no property is).
	private sourceProps(key: string): Props {
		let props = this.sourceCache.get(key)

		if (props === undefined) {
			props = new Map()

			const markup = key
				.replace(/<([a-zA-Z]+)((?: [a-zA-Z:]+="[^"]*")*)>/gu, (_match, local: string, attributes: string) => {
					return `<w:${local}${attributes.replace(/ ([a-zA-Z]+)=/gu, " w:$1=")}/>`
				})
				.replace(HOLDER, "<w:$1>$2</w:$1>")

			try {
				const document = parseXml(encodeUtf8(`<w:pPr xmlns:w="${W_NAMESPACE}">${markup}</w:pPr>`))

				readProps(document, document.documentElement(), props)
			} catch {
				props = new Map()
			}

			this.sourceCache.set(key, props)
		}

		return props
	}

	private fontSizeOf(styleId: string | undefined, rPr: Props): number {
		const size = rPr.get("sz") ?? this.context.chains.paragraph(styleId).rPr.get("sz")
		const value = Number(size?.attributes.get("val") ?? "24")

		return Number.isFinite(value) && value > 0 ? value / 2 : 12
	}

	// --- Inline content ---

	// `cap`: a drop cap paragraph one with it, whose letters come first at the paragraph's own size.
	private inline(
		document: XmlDocument,
		paragraph: number,
		styling: ParagraphStyling,
		mapping: TextMapping | undefined,
		cap = -1
	): string {
		const state: InlineState = { trimLeading: true, out: "", open: "", offset: 0, mapping }

		if (cap >= 0) {
			this.capRun = { base: styling.base }

			try {
				this.content(document, cap, styling, state)
			} finally {
				this.capRun = undefined
			}
		}

		this.content(document, paragraph, styling, state)
		this.closeSpan(state)

		return paragraphEnd(state)
	}

	private closeSpan(state: InlineState): void {
		if (state.open !== "") state.out += "</text:span>".repeat(state.open.split(SPAN_PATH).length)

		state.open = ""
	}

	private content(document: XmlDocument, node: number, styling: ParagraphStyling, state: InlineState): void {
		this.contentOf(document, document.firstChildElement(node), -1, styling, state)
	}

	// The inline elements from `first` up to `stop` (-1: to the last).
	private contentOf(document: XmlDocument, first: number, stop: number, styling: ParagraphStyling, state: InlineState): void {
		for (let at = first; at >= 0 && at !== stop; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			// A tracked formatting change goes on over runs and simple fields only.
			if (local !== "r" && local !== "fldSimple" && local !== "pPr" && local !== "proofErr" && local !== "lastRenderedPageBreak")
				this.closeFormat(state)

			switch (local) {
				case "pPr":
				case "proofErr":
				case "lastRenderedPageBreak":
					break
				case "r":
					if (at === state.skip) {
						state.offset += document.textContent(at).length
						state.skip = -1
					} else this.run(document, at, styling, state)
					break
				case "oMath": {
					// An equation: the formula object the source shows it by, unchanged; ODF holds a new or changed one
					// only as an object of its own (Part 3 §16).
					const atom = this.context.atoms.take(this.context.drawingKey(document, at))

					if (atom === undefined) this.refuse("drawing", "a new or changed equation")

					// In the span the source frame sits in, where the edit left its place: its text properties place it
					// (Part 3 §6.1.7), and the translation's m:oMath carries none of them.
					const place = state.offset++
					const mapped = state.mapping?.aligned[place] === 1 ? state.mapping.styles[place] : undefined

					this.toSpan(typeof mapped === "string" ? mapped : "", state)
					state.out += atom.bytes
					state.trimLeading = false
					break
				}
				case "hyperlink": {
					this.closeSpan(state)

					const id = document.attribute(at, "r:id")
					const anchor = document.attribute(at, "w:anchor")
					const href = id !== undefined ? this.context.hyperlink(id, document) : anchor !== undefined ? `#${anchor}` : undefined

					if (href === undefined) this.refuse("link", "a link without a target")

					const known = this.linkTag(document, at, this.context.links.get(href))

					state.out += known ?? `<text:a xlink:type="simple" xlink:href="${esc(href)}">`
					this.content(document, at, this.linkStyling(styling, known), state)
					this.closeSpan(state)
					state.out += "</text:a>"
					break
				}
				case "fldSimple": {
					this.formatChange(document, child(document, at, "r"), state)

					const instruction = (document.attribute(at, "w:instr") ?? "").trim().split(/\s+/u)[0]?.toUpperCase()
					const tag = instruction === "PAGE" ? "text:page-number" : instruction === "NUMPAGES" ? "text:page-count" : undefined

					if (tag === undefined) {
						// A cross-reference as the source has it, while its code and result stay; a current date or time
						// (DATE, TIME) whatever result an update gave it, shown as that.
						const key = this.context.fieldKey(document, at)
						const atom = this.context.atoms.take(key)
						const live =
							atom === undefined && (instruction === "DATE" || instruction === "TIME")
								? this.context.atoms.take(`live:${(document.attribute(at, "w:instr") ?? "").trim().replace(/\s+/gu, " ")}`)
								: undefined
						const bytes =
							atom?.bytes ??
							(live === undefined
								? this.context.strayField?.(key)
								: withContent(live.bytes, escText(document.textContent(at))))

						if (
							bytes === undefined &&
							instruction === "PAGEREF" &&
							pageReference(document.attribute(at, "w:instr") ?? "") !== undefined
						) {
							this.pageRef(
								document,
								child(document, at, "r"),
								document.attribute(at, "w:instr") ?? "",
								document.textContent(at),
								styling,
								state,
								1
							)
							break
						}

						// Named by its keyword only, and only when it reads as one: a malformed instruction may begin with text.
						if (bytes === undefined)
							this.refuse(
								"field",
								instruction !== undefined && FIELD_KEYWORD.test(instruction) ? `the field ${instruction}` : "a field"
							)

						// In the style of its result's first run, as the span around it gave.
						this.openSpan(document, child(document, at, "r"), styling, state, state.offset++)
						state.out += bytes
						state.trimLeading = false
						break
					}

					// The field's shown text, in the style of its first run, in its own number format where it has one; the number
					// of another page as the source has it.
					const run = child(document, at, "r")
					const code = document.attribute(at, "w:instr") ?? ""
					const other = OTHER_PAGE_SWITCH.test(code) ? this.context.atoms.bytesOf(this.context.fieldKey(document, at)) : undefined
					const own = /\\\*\s*([A-Za-z]+)/u.exec(code)?.[1]
					const format = [...NUMBER_SWITCHES].find(([, name]) => name === own)?.[0]

					this.openSpan(document, run, styling, state, state.offset++)
					state.out +=
						other ??
						`<${tag}${tag === "text:page-number" ? ' text:select-page="current"' : ""}${format === undefined ? "" : ` style:num-format="${format}"`}>${escText(document.textContent(at))}</${tag}>`
					state.trimLeading = false
					break
				}
				case "bookmarkStart": {
					this.closeSpan(state)

					const name = document.attribute(at, "w:name") ?? ""
					const end = pointEnd(document, at)

					if (end >= 0) {
						state.out += `<${this.markOf(name)} text:name="${esc(name)}"/>`
						at = end
					} else {
						this.bookmarks.set(document.attribute(at, "w:id") ?? "", name)
						state.out += `<${this.markOf(name)}-start text:name="${esc(name)}"/>`
					}

					break
				}
				case "bookmarkEnd": {
					this.closeSpan(state)

					const id = document.attribute(at, "w:id") ?? ""
					// A range started in another paragraph ends here: its name is the start's.
					const name = this.bookmarks.get(id) ?? this.context.bookmarkName(document, id)

					if (name !== undefined) state.out += `<${this.markOf(name)}-end text:name="${esc(name)}"/>`

					break
				}
				case "commentRangeStart": {
					this.closeSpan(state)
					state.offset++

					const id = document.attribute(at, "w:id") ?? ""
					const atom = this.context.atoms.take(this.context.commentKey(id))

					if (atom !== undefined) {
						state.out += atom.bytes

						if (atom.name !== undefined) this.annotationEnds.set(id, atom.name)
						else this.pointComments.add(id)
					} else {
						const next = document.nextSiblingElement(at)
						const point = next >= 0 && document.localName(next) === "commentRangeEnd" && document.attribute(next, "w:id") === id
						const range = this.newAnnotation(id, point)

						state.out += range.markup

						if (range.name !== undefined) this.annotationEnds.set(id, range.name)
						else {
							// No end of an earlier range of the comment.
							this.annotationEnds.delete(id)
							this.pointComments.add(id)
						}
					}

					break
				}
				case "commentRangeEnd": {
					this.closeSpan(state)

					const id = document.attribute(at, "w:id") ?? ""
					const name = this.annotationEnds.get(id)

					if (name !== undefined) state.out += `<office:annotation-end office:name="${esc(name)}"/>`
					else if (!this.pointComments.has(id)) this.refuse("comment", "a comment's end before its start")

					break
				}
				case "ins": {
					// What begins a note, inserted with it: ODF keeps it with the note.
					if (this.leadAlone(document, at)) break

					// A tracked insertion (Part 3 §5.5.4): its text between change marks, the change recorded in
					// text:tracked-changes.
					this.closeSpan(state)

					const id = this.context.change(
						"insertion",
						document.attribute(at, "w:author") ?? "",
						document.attribute(at, "w:date"),
						""
					)

					state.out += `<text:change-start text:change-id="${esc(id)}"/>`
					this.content(document, at, styling, state)
					this.closeSpan(state)
					state.out += `<text:change-end text:change-id="${esc(id)}"/>`
					break
				}
				case "del": {
					if (this.leadAlone(document, at)) break

					// A tracked deletion (§5.5.5): a change mark where the text was, the text in the change's record.
					this.closeSpan(state)

					const deleted: InlineState = { trimLeading: true, out: "", open: "", offset: 0, mapping: undefined, record: true }

					// The record has no link around it.
					this.content(document, at, styling.around ?? styling, deleted)
					this.closeSpan(deleted)
					deleted.out = paragraphEnd(deleted)

					const style = this.currentStyle === undefined ? "" : ` text:style-name="${esc(this.currentStyle)}"`
					const id = this.context.change(
						"deletion",
						document.attribute(at, "w:author") ?? "",
						document.attribute(at, "w:date"),
						`<text:p${style}>${deleted.out}</text:p>`
					)

					state.out += `<text:change text:change-id="${esc(id)}"/>`
					break
				}
				case "moveFrom":
				case "moveTo":
					throw new OdtWriteRefusal("trackedChange", "a tracked move (ODF records insertions, deletions and format changes)")
				default:
					this.refuse("unsupported", `${local} in a paragraph`)
			}
		}

		this.closeFormat(state)
	}

	// A source link's start tag, without the style it names where some of its text lost that: the tag would give it all
	// the character style. The rest names it on its spans.
	private linkTag(document: XmlDocument, link: number, tag: string | undefined): string | undefined {
		const name = tag === undefined ? null : LINK_STYLE.exec(tag)

		if (tag === undefined || name === null) return tag

		const { mapper, scope } = this.context

		if (mapper.text(name[1] ?? name[2] ?? "", scope).styleId === undefined) return tag

		for (let run = document.firstChildElement(link); run >= 0; run = document.nextSiblingElement(run))
			if (document.localName(run) === "r" && child(document, run, "t") >= 0) {
				const rPr = child(document, run, "rPr")

				if (rPr < 0 || child(document, rPr, "rStyle") < 0) return tag.replace(LINK_STYLE, "")
			}

		return tag
	}

	// The styling of a link's text: its tag (`tag`, the source's) gives it a look already.
	private linkStyling(styling: ParagraphStyling, tag: string | undefined): ParagraphStyling {
		if (this.indexed === undefined) return styling

		const name = tag === undefined ? null : LINK_STYLE.exec(tag)

		if (name !== null) return styling.linked(name[1] ?? name[2])

		return this.indexed ? styling : styling.linked(undefined)
	}

	// A run's tracked formatting change (w:rPrChange, ECMA-376 Part 1 §17.13.5.31) as a text:format-change (Part 3
	// §5.5.6): change marks around the runs it covers, its record an author and a date. ODF records no formatting the
	// change replaced, as LibreOffice keeps none.
	private formatChange(document: XmlDocument, run: number, state: InlineState): void {
		const rPr = run < 0 ? -1 : child(document, run, "rPr")
		const change = rPr < 0 ? -1 : child(document, rPr, "rPrChange")

		if (change < 0) {
			this.closeFormat(state)

			return
		}

		if (state.record === true || (state.fields?.length ?? 0) > 0)
			this.refuse("tracked", "a tracked formatting change in deleted text or a field")

		// The formatting before the change (its w:rPr) has no place in ODF: the run is written with the formatting it
		// has, which a rejection in LibreOffice keeps.
		const revision = revisionOf(document, change)

		if (state.format !== undefined && sameRevision(state.format, revision)) return

		this.closeFormat(state)
		this.closeSpan(state)

		const id = this.context.change("format-change", revision.author, revision.date, "")

		state.out += `<text:change-start text:change-id="${esc(id)}"/>`
		state.format = { ...revision, id }
	}

	private closeFormat(state: InlineState): void {
		const format = state.format

		if (format === undefined) return

		this.closeSpan(state)
		state.out += `<text:change-end text:change-id="${esc(format.id)}"/>`
		state.format = undefined
	}

	// A paragraph mark's properties, but its deletion (the paragraph joins the next, see joinedInline).
	private markProps(document: XmlDocument, rPr: number): { readonly props: Props; readonly key: string } {
		if (rPr >= 0 && child(document, rPr, "rPrChange") >= 0) this.refuseProperty("run", "rPrChange")

		const known = this.runProps(document, rPr)

		if (!known.props.has("del")) return known

		const props = new Map(known.props)

		props.delete("del")

		return { props, key: propsKey(props) }
	}

	// A paragraph mark's properties as a paragraph style can give them: without a face, size or language that some of its text
	// has none of (LackedMark). The text that has it states it.
	private heldMark(
		document: XmlDocument,
		paragraph: number,
		mark: { readonly props: Props; readonly key: string }
	): { readonly props: Props; readonly key: string } {
		const lacked = LackedMark.of(mark.props)

		if (lacked === undefined) return mark

		const { chains } = this.context
		const style = child(document, child(document, paragraph, "pPr"), "pStyle")
		const base = chains.paragraph(style < 0 ? undefined : document.attribute(style, "w:val")).rPr
		const lead = this.leadIn(document)
		const shows = (run: number): boolean => {
			for (let at = document.firstChildElement(run); at >= 0; at = document.nextSiblingElement(at)) {
				const text = runChildText(document, at)

				if (text !== OBJECT && (lead === undefined ? text : withoutLead(lead, at, text)) !== "") return true
			}

			return false
		}
		const visit = (node: number): void => {
			for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
				if (document.localName(at) !== "r") {
					if (document.localName(at) !== "pPr") visit(at)

					continue
				}

				if (!shows(at)) continue

				const { props } = this.runProps(document, child(document, at, "rPr"))

				lacked.note(mergeRuns(mergeRuns(base, chains.character(props.get("rStyle")?.attributes.get("val"))), props))
			}
		}

		visit(paragraph)

		const props = lacked.held

		return props === mark.props ? mark : { props, key: propsKey(props) }
	}

	// Paragraphs whose marks a tracked deletion took (ECMA-376 Part 1 §17.13.5.15), and the paragraph after them, as
	// one ODF paragraph (Part 3 §5.5.8): what stays of each in it, in order, and a change mark where each deletion was,
	// its record the paragraphs it took. A deletion goes on from a paragraph's last deleted text, by its mark's
	// author and date, through the mark to the next paragraph's first deleted text of the same; each paragraph it holds
	// has the style of the paragraph it was (the first, this paragraph's).
	private joinedInline(document: XmlDocument, nodes: readonly number[], styling: ParagraphStyling, cap: number): string {
		const state: InlineState = { trimLeading: true, out: "", open: "", offset: 0, mapping: undefined }
		const hostStyle = this.currentStyle
		let open: JoinedDeletion | undefined
		const fresh = (): InlineState => ({ trimLeading: true, out: "", open: "", offset: 0, mapping: undefined, record: true })
		const endParagraph = (deletion: JoinedDeletion): void => {
			this.closeSpan(deletion.state)

			const style = deletion.style === undefined ? "" : ` text:style-name="${esc(deletion.style)}"`

			deletion.paragraphs += `<text:p${style}>${paragraphEnd(deletion.state)}</text:p>`
			deletion.state = fresh()
		}
		const close = (): void => {
			if (open === undefined) return

			endParagraph(open)
			this.closeFormat(state)
			this.closeSpan(state)

			const id = this.context.change("deletion", open.revision.author, open.revision.date, open.paragraphs)

			state.out += `<text:change text:change-id="${esc(id)}"/>`
			open = undefined
		}

		if (cap >= 0) {
			this.capRun = { base: styling.base }

			try {
				this.content(document, cap, styling, state)
			} finally {
				this.capRun = undefined
			}
		}

		for (let k = 0; k < nodes.length; k++) {
			const node = nodes[k] ?? -1
			const markDeletion = k < nodes.length - 1 ? deletedMark(document, node) : -1
			const mark = markDeletion < 0 ? undefined : revisionOf(document, markDeletion)
			const own = (): { name: string | undefined; styling: ParagraphStyling } =>
				k === 0 ? { name: hostStyle, styling } : this.recordStyle(document, node)
			const children: number[] = []
			// A later paragraph's drop cap: its letters, deleted with the mark before them, are the deletion's text.
			const letters = k === 0 ? -1 : capBefore(document, node)

			for (const paragraph of letters < 0 ? [node] : [letters, node])
				for (let at = document.firstChildElement(paragraph); at >= 0; at = document.nextSiblingElement(at))
					if (document.localName(at) !== "pPr") children.push(at)

			// The deletions at its end the mark's deletion goes on from.
			let tail = children.length

			while (
				mark !== undefined &&
				tail > 0 &&
				document.localName(children[tail - 1] ?? -1) === "del" &&
				sameRevision(revisionOf(document, children[tail - 1] ?? -1), mark)
			)
				tail--

			for (let c = 0; c < children.length; c++) {
				const at = children[c] ?? -1
				const deletion = document.localName(at) === "del"

				if (c >= tail && mark !== undefined) {
					if (open !== undefined && !sameRevision(open.revision, mark)) close()
					if (open === undefined) {
						const style = own()

						open = { revision: mark, paragraphs: "", style: style.name, styling: style.styling, state: fresh() }
					}
				} else if (!(open !== undefined && deletion && sameRevision(open.revision, revisionOf(document, at)))) {
					close()

					const end = pointEnd(document, at)

					this.contentOf(document, at, document.nextSiblingElement(end < 0 ? at : end), styling, state)

					if (end >= 0) c++

					continue
				}

				const outer = this.capRun

				if (letters >= 0 && document.parent(at) === letters) this.capRun = { base: open.styling.base }

				try {
					this.content(document, at, open.styling, open.state)
				} finally {
					this.capRun = outer
				}
			}

			if (mark === undefined) continue

			if (open !== undefined && !sameRevision(open.revision, mark)) close()
			if (open === undefined) {
				const style = own()

				open = { revision: mark, paragraphs: "", style: style.name, styling: style.styling, state: fresh() }
			}

			endParagraph(open)

			const next = this.recordStyle(document, nodes[k + 1] ?? -1)

			open.style = next.name
			open.styling = next.styling
		}

		close()
		this.closeSpan(state)

		return paragraphEnd(state)
	}

	// The ODF style of a paragraph a deletion holds whole or in part: the one its properties make.
	private recordStyle(document: XmlDocument, paragraph: number): { name: string | undefined; styling: ParagraphStyling } {
		const pPr = child(document, paragraph, "pPr")
		const own = withoutNumbering(this.paragraphProps(document, pPr).props)
		const cap = capBefore(document, paragraph)
		const direct = cap < 0 ? own : withCapBreak(document, cap, own, this.context.chains)
		const mark = this.markProps(document, pPr < 0 ? -1 : child(document, pPr, "rPr")).props
		const fallback = this.context.mapper.defaultParagraphStyle

		// Nothing of its own: the default paragraph style, which a paragraph naming none has.
		if (direct.size === 0 && mark.size === 0) return { name: undefined, styling: this.stylingOf(fallback, fallback) }

		const made = this.paragraphStyle(direct, mark, undefined)

		return { name: made.name === fallback ? undefined : made.name, styling: made.styling }
	}

	private readonly bookmarks = new Map<string, string>()
	// The ODF style of the paragraph being written, and whether it is an index's entry (EmitContext.inIndex).
	private currentStyle: string | undefined
	private indexed: boolean | undefined

	// A WordprocessingML bookmark as the ODF mark it was read from: a reference mark (§6.2.2) where the source has one by
	// that name and no bookmark, else a bookmark.
	private markOf(name: string): string {
		return this.context.referenceMarks.has(name) && !this.context.sourceBookmarks.has(name) ? "text:reference-mark" : "text:bookmark"
	}
	private readonly annotationEnds = new Map<string, string>()
	private readonly pointComments = new Set<string>()

	// The span a run's content at character `at` (-1: none counted) is written in, opened unless it is open.
	private openSpan(document: XmlDocument, run: number, styling: ParagraphStyling, state: InlineState, at: number): void {
		const rPr = run < 0 ? -1 : child(document, run, "rPr")
		const { props, key } = this.runProps(document, rPr)
		const origin = this.originOf(document, run)

		this.toSpan(
			origin === undefined ? this.spanOf(props, key, styling, state.mapping, at) : this.spanOf(props, key, styling, origin, 0),
			state
		)
	}

	// Opens the span a note goes in: the source's where the note is as it was, else one giving its reference's properties
	// but for what ODF keeps in text:notes-configuration (Meaning.citation).
	private noteSpan(document: XmlDocument, run: number, styling: ParagraphStyling, state: InlineState): void {
		const { props, key } = this.runProps(document, child(document, run, "rPr"))
		const source = state.mapping?.aligned[state.offset] === 1 ? state.mapping.styles[state.offset] : undefined

		if (typeof source === "string") {
			const given: Props = new Map(styling.propsOf(source))

			if (propsKey(given.set("vertAlign", SUPERSCRIPT)) === key) {
				this.toSpan(source, state)

				return
			}
		}

		const own: Props = new Map(props)

		if (!own.has("vertAlign") && this.context.chains.notesReference(own.get("rStyle")?.attributes.get("val"))) own.delete("rStyle")

		own.delete("vertAlign")
		this.toSpan(this.spanOf(own, propsKey(own), styling, undefined, -1), state)
	}

	// A paragraph's own properties and the key of them without numbering, by the pPr's bytes. Read only.
	private readonly paragraphPropsCache = new ByteKeyMap<{ readonly props: Props; readonly key: string }>(CACHE_LIMIT)

	private paragraphProps(document: XmlDocument, pPr: number): { readonly props: Props; readonly key: string } {
		const raw = pPr < 0 ? NO_BYTES : document.raw(pPr)
		let known = this.paragraphPropsCache.get(raw)

		if (known === undefined) {
			const props = propsOf(document, pPr, PARAGRAPH_SKIPPED)

			known = { props, key: propsKey(withoutNumbering(props)) }

			this.paragraphPropsCache.set(raw, known)
		}

		return known
	}

	// Paragraph properties less the space tables beside the paragraph add when read (tableSpacing.ts).
	private shifted(
		own: { readonly props: Props; readonly key: string },
		shift: SpacingShift | undefined
	): { readonly props: Props; readonly key: string } {
		if (shift === undefined) return own

		const inherited = this.context.chains.paragraph(own.props.get("pStyle")?.attributes.get("val")).pPr.get("spacing")
		const props = withoutTableSpacing(own.props, shift, inherited)

		return { props, key: propsKey(withoutNumbering(props)) }
	}

	// A run's properties and their key, by the rPr's bytes (documents repeat a few run property sets). Read only.
	private readonly runPropsCache = new ByteKeyMap<{ readonly props: Props; readonly key: string }>(CACHE_LIMIT)

	// The letters of a drop cap being written: the paragraph's text base, whose size they have in ODF (the drop cap
	// sizes them).
	private capRun: { readonly base: Props } | undefined = undefined

	private runProps(document: XmlDocument, rPr: number): { readonly props: Props; readonly key: string } {
		const cap = this.capRun

		if (cap !== undefined) {
			const props: Props = new Map(propsOf(document, rPr, RUN_SKIPPED))

			for (const name of ["sz", "szCs"]) {
				const base = cap.base.get(name)

				if (base === undefined) props.delete(name)
				else props.set(name, base)
			}

			return { props, key: propsKey(props) }
		}

		const raw = rPr < 0 ? NO_BYTES : document.raw(rPr)
		let known = this.runPropsCache.get(raw)

		if (known === undefined) {
			const props = propsOf(document, rPr, RUN_SKIPPED)

			known = { props, key: propsKey(props) }

			this.runPropsCache.set(raw, known)
		}

		return known
	}

	// The source span a run came from, where the translation named it on the run (w:rsidR, see Translator): its
	// characters are that span's whatever was edited around them.
	private originOf(document: XmlDocument, run: number): TextMapping | undefined {
		const value = run < 0 ? undefined : document.attribute(run, "w:rsidR")
		const style = value === undefined ? undefined : this.context.originStyle?.(value)

		return style === undefined ? undefined : { styles: [style], aligned: ALIGNED }
	}

	private toSpan(name: string, state: InlineState): void {
		if (name === state.open) return

		this.closeSpan(state)

		if (name === "") return

		state.open = name

		for (const style of name.split(SPAN_PATH)) state.out += `<text:span text:style-name="${esc(style)}">`
	}

	// The span style ("" for none) giving text the run properties `props` (`key`): the source span style of the
	// character at `at` where it gives them, or patched where they changed; else one giving them.
	private spanOf(props: Props, key: string, styling: ParagraphStyling, mapping: TextMapping | undefined, at: number): string {
		const mapped = mapping === undefined || at < 0 ? null : mapping.styles[at]
		// A span the translation names on its runs (originOf): a character of a run not naming it is none of its, unless it
		// is known to be.
		const style = mapping !== undefined && this.tracked(mapping, at) && mapping.known?.(at) !== true ? null : mapped

		if (style !== null && style !== undefined && mapping !== undefined) {
			if (styling.keyOf(style) === key) return style
			if (mapping.aligned[at] === 1) {
				const patched = this.patchedSpan(style, props, key, styling)

				if (patched !== undefined) return patched
			}
		}

		if (key === styling.baseKey) return ""

		return styling.span(key, this.spanNames) ?? this.spanStyle(props, styling, key)
	}

	// Whether the character at `at` maps to a span the translation names on its runs.
	private tracked(mapping: TextMapping, at: number): boolean {
		const mapped = mapping.styles[at]

		return mapping.origins === true && typeof mapped === "string" && this.context.tracksOrigin?.(mapped) === true
	}

	private readonly patched = new Map<string, string | undefined>()

	// A source automatic span style patched where the run properties differ from what it gave: what it says beyond
	// them (properties WordprocessingML has no form for) stays. Undefined when it is no automatic style, or its
	// character style changed.
	private patchedSpan(style: string, props: Props, key: string, styling: ParagraphStyling): string | undefined {
		const cacheKey = `${styling.styleId ?? ""}\u0000${styling.baseKey}\u0000${styling.fontSize}\u0000${style}\u0000${key}${styling.linkKey}`

		if (this.patched.has(cacheKey)) return this.patched.get(cacheKey)

		const context = this.context
		const source = context.sheet.style("text", style, context.scope)
		let name: string | undefined

		if (source?.automatic === true) {
			const was = styling.propsOf(style)
			const styleId = props.get("rStyle")?.attributes.get("val")

			if (styleId === was.get("rStyle")?.attributes.get("val")) {
				const attributes = new Map<string, string>(source.properties.get("text")?.attributes ?? [])
				const fontSize = Number(props.get("sz")?.attributes.get("val") ?? "NaN") / 2 || styling.fontSize
				const shown = styling.shown(props)
				const whole = styling.whole(props, styleId, shown)

				for (const local of new Set([...props.keys(), ...was.keys()])) {
					if (local === "rStyle") continue

					const now = props.get(local)
					const before = was.get(local)

					if (now !== undefined && before !== undefined && sameValue(now, before)) continue

					for (const item of runSources(local)) attributes.delete(item)

					// Neither the span's nor the paragraph's own: what the styles below give shows.
					if (!props.has(statedBy(local, props)) && !styling.named(styleId).has(local)) continue

					const written = statedRun(local, whole, shown, context.fonts, fontSize)

					if (written === undefined) this.refuseProperty("run", local)

					for (const [item, value] of written) attributes.set(item, value)
				}

				const own = new Map<string, string>()

				for (const [item, value] of source.attributes) {
					if (item === "style:name" || item === "style:family" || item === "style:display-name") continue

					own.set(item, value)
				}

				name =
					attributes.size === 0 && own.size === 0
						? key === styling.baseKey
							? ""
							: undefined
						: context.registry.style("text", "T", sortedAttributes(own), textProperties(attributes))
			}
		}

		this.patched.set(cacheKey, name)

		return name
	}

	// A new automatic text style giving `props` over the paragraph's own text properties.
	private readonly spanStyles = new Map<string, string>()

	private spanStyle(props: Props, styling: ParagraphStyling, key: string): string {
		const cacheKey = `${styling.styleId ?? ""}\u0000${styling.baseKey}\u0000${String(styling.fontSize)}\u0000${key}${styling.linkKey}`
		let name = this.spanStyles.get(cacheKey)

		if (name === undefined) {
			name = this.newSpanStyle(props, styling)

			if (this.spanStyles.size >= CACHE_LIMIT) this.spanStyles.clear()

			this.spanStyles.set(cacheKey, name)
		}

		return name
	}

	private newSpanStyle(props: Props, styling: ParagraphStyling): string {
		const context = this.context
		const attributes = new Map<string, string>()
		const styleId = props.get("rStyle")?.attributes.get("val")
		const parent = styleId === undefined ? undefined : context.characterStyle(styleId)

		if (styleId !== undefined && parent === undefined) this.refuse("styles", `the character style ${styleId}`)

		const fontSize = Number(props.get("sz")?.attributes.get("val") ?? "NaN") / 2 || styling.fontSize
		const base = styling.named(styleId)
		const shown = styling.shown(props)

		const whole = styling.whole(props, styleId, shown)

		for (const [local, value] of whole) {
			const known = base.get(local)

			if (known !== undefined && sameValue(known, value)) continue

			const written = statedRun(local, whole, shown, context.fonts, fontSize)

			if (written === undefined) this.refuseProperty("run", local)

			for (const [name, item] of written) attributes.set(name, item)
		}

		for (const [local] of base) {
			if (props.has(local) || local === "rStyle") continue

			const written = statedRun(local, props, shown, context.fonts, fontSize)

			if (written === undefined) this.refuse("run", `turning off the run property ${local}`)

			for (const [name, item] of written) attributes.set(name, item)
		}

		return context.registry.style(
			"text",
			"T",
			parent === undefined ? "" : ` style:parent-style-name="${esc(parent)}"`,
			textProperties(attributes)
		)
	}

	private run(document: XmlDocument, run: number, styling: ParagraphStyling, state: InlineState): void {
		this.formatChange(document, run, state)

		for (let at = document.firstChildElement(run); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "fldChar") {
				this.fieldChar(document, run, document.attribute(at, "w:fldCharType"), styling, state)

				continue
			}

			const field = state.fields?.[state.fields.length - 1]

			if (local === "instrText" || local === "delInstrText") {
				if (field?.code === true) field.instruction += document.textContent(at)

				continue
			}

			if (field !== undefined && (field.code || field.page)) {
				// A code shows nothing; a page reference's result is written at its end, as its text (a tab or break
				// in it dropped). Either still takes the characters the text mapping counts for it.
				const text = runChildText(document, at)

				if (field.code) state.offset += text.length
				else if (local === "t" || local === "delText") {
					field.result += text

					if (field.run < 0) field.run = run
				} else if (text === OBJECT) this.refuse("field", "the field PAGEREF")

				if (!field.code) field.units += text.length

				continue
			}

			switch (local) {
				case "rPr":
				case "lastRenderedPageBreak":
					break
				case "t":
				case "delText": {
					const lead = this.leadIn(document)
					const text = document.textContent(at)
					const own = lead === undefined ? text : withoutLead(lead, at, text)

					if (own !== "" || text === "") this.runText(document, run, own, styling, state)

					break
				}
				case "tab":
					this.openSpan(document, run, styling, state, state.offset++)
					state.out += "<text:tab/>"
					state.trimLeading = false
					break
				case "br": {
					const type = document.attribute(at, "w:type")

					if (type !== undefined && type !== "textWrapping") this.refuse("break", `a ${type} break in a paragraph`)

					this.openSpan(document, run, styling, state, state.offset++)
					state.out += "<text:line-break/>"
					state.trimLeading = false
					break
				}
				case "cr":
					this.openSpan(document, run, styling, state, state.offset++)
					state.out += "<text:line-break/>"
					state.trimLeading = false
					break
				case "softHyphen":
					this.openSpan(document, run, styling, state, state.offset++)
					state.out += "­"
					state.trimLeading = false
					break
				case "noBreakHyphen":
					this.openSpan(document, run, styling, state, state.offset++)
					state.out += "‑"
					state.trimLeading = false
					break
				case "drawing": {
					if (state.grouped?.includes(at) === true) {
						state.offset++
						break
					}

					const anchor = this.context.pageAnchor?.(document, at)
					const rtl = this.cellRtl(document, at) ?? this.context.mapper.pageRtl
					const group = anchor?.kept === true ? undefined : this.context.group?.(document, at, rtl, anchor === undefined)

					if (group !== undefined) state.grouped = group.drawings

					if (anchor !== undefined) {
						state.offset++

						if (!anchor.kept)
							anchor.take(
								group?.markup ??
									this.textBox(document, at) ??
									this.context.picture(document, at, blocks => this.blocks(document, blocks))
							)

						break
					}

					const atom = group === undefined ? this.context.atoms.take(this.context.drawingKey(document, at)) : undefined

					// Inside the run's span: a frame in a span takes its text properties (Part 3 §6.1.7).
					this.openSpan(document, run, styling, state, state.offset++)

					// A text box the edit wrote into: its frame as the source has it, its text written anew; a picture
					// the edit made or changed: a frame of its own.
					const box = atom === undefined && group === undefined ? this.textBox(document, at) : undefined

					state.out +=
						group?.markup ??
						atom?.facing?.(rtl) ??
						atom?.bytes ??
						box ??
						this.context.picture(document, at, blocks => this.blocks(document, blocks))

					// Only one in the line is a character to the spaces beside it (translator.ts).
					if (child(document, at, "inline") >= 0) state.trimLeading = false

					break
				}
				case "ruby": {
					// Text with its guide text above (Part 3 §6.4): the base's runs as spans, the guide its text; a note in
					// the base after the ruby.
					const base = child(document, at, "rubyBase")
					const guide = child(document, at, "rt")
					const inner: InlineState = { trimLeading: false, out: "", open: "", offset: 0, mapping: undefined, deferred: [] }

					this.closeSpan(state)

					if (base >= 0) this.content(document, base, styling, inner)

					this.closeSpan(inner)
					state.out += `<text:ruby><text:ruby-base>${inner.out}</text:ruby-base><text:ruby-text>${escText(guide < 0 ? "" : document.textContent(guide))}</text:ruby-text></text:ruby>${(inner.deferred ?? []).join("")}`
					state.trimLeading = false
					break
				}
				case "footnoteReference":
				case "endnoteReference": {
					const kind = local === "footnoteReference" ? "footnote" : "endnote"
					const id = document.attribute(at, "w:id") ?? ""
					const atom = this.context.atoms.take(this.context.noteKey(kind, id))

					if (state.deferred === undefined) this.noteSpan(document, run, styling, state)
					else this.closeSpan(state)

					// A custom mark (w:customMarkFollows) is the text after the reference in its run, else the next run's:
					// the note citation's text:label (Part 3 §6.3.4), consumed.
					const mark =
						document.attribute(at, "w:customMarkFollows") === "1"
							? this.customMark(document, run, at, state)
							: { text: "", own: false }
					const label = mark.text === "" ? undefined : mark.text

					state.offset++

					const notes = this.context.notes
					const shown = notes?.citation(kind, id)
					const markup =
						// The source's, unless the edit gave it another mark.
						atom !== undefined && atom.label === label
							? atom.bytes
							: notes !== undefined && (notes.depth > 0 || this.context.scope === "styles")
								? escText(
										flattenedNote(
											(noteKind, noteId) => this.context.note(noteKind, noteId),
											kind,
											id,
											label ?? "",
											() => this.context.lose?.("nestedNote"),
											new Set(notes.open)
										)
									)
								: shown !== undefined
									? noteReference(kind, id, shown)
									: this.newNote(kind, id, label, this.context.noteName?.(document, at))

					if (state.deferred !== undefined) state.deferred.push(markup)
					else state.out += markup

					state.trimLeading = false

					if (mark.own) return

					break
				}
				case "commentReference":
					break
				case "footnoteRef":
				case "endnoteRef":
				case "annotationRef":
					// A note's own number at the start of its text (the translator writes it), a comment's mark in its text.
					break
				default:
					this.refuse("unsupported", `${local} in a run`)
			}
		}
	}

	private fieldChar(document: XmlDocument, run: number, type: string | undefined, styling: ParagraphStyling, state: InlineState): void {
		const fields = (state.fields ??= [])

		if (type === "begin") {
			fields.push({ code: true, instruction: "", page: false, result: "", units: 0, run: -1 })

			return
		}

		// The end of a table of contents begun in an earlier paragraph.
		const field = fields[fields.length - 1]

		if (field === undefined) return

		if (field.code) {
			const code = field.instruction.trim().split(/\s+/u)[0]?.toUpperCase() ?? ""

			field.code = false

			if (code === "PAGEREF") field.page = true
			else if (code !== "TOC") this.refuse("field", FIELD_KEYWORD.test(code) ? `the field ${code}` : "a field")
		}

		if (type !== "end") return

		fields.pop()

		if (field.page)
			this.pageRef(document, field.run < 0 ? run : field.run, field.instruction, field.result, styling, state, field.units)
	}

	// A page reference (PAGEREF) as ODF's (Part 3 §7.7.6 text:bookmark-ref, text:reference-format "page").
	private pageRef(
		document: XmlDocument,
		run: number,
		instruction: string,
		result: string,
		styling: ParagraphStyling,
		state: InlineState,
		units: number
	): void {
		const name = pageReference(instruction)

		if (name === undefined) this.refuse("field", "the field PAGEREF")

		this.openSpan(document, run, styling, state, -1)
		state.out += `<text:bookmark-ref text:reference-format="page" text:ref-name="${esc(name)}">${escText(result)}</text:bookmark-ref>`
		state.offset += units
		state.trimLeading = false
	}

	// A run's text, each stretch in the span its characters take.
	private runText(document: XmlDocument, run: number, text: string, styling: ParagraphStyling, state: InlineState): void {
		const mapping = state.mapping

		if (mapping === undefined || this.originOf(document, run) !== undefined) {
			state.offset += mapping === undefined ? 0 : text.length
			this.openSpan(document, run, styling, state, -1)
			this.text(text, state)

			return
		}

		const rPr = run < 0 ? -1 : child(document, run, "rPr")
		const { props, key } = this.runProps(document, rPr)
		const from = state.offset
		let start = 0
		let name = ""

		state.offset += text.length

		for (let k = 0; k < text.length; k++) {
			const at = from + k
			const next =
				k > 0 &&
				mapping.styles[at] === mapping.styles[at - 1] &&
				mapping.aligned[at] === mapping.aligned[at - 1] &&
				!this.tracked(mapping, at)
					? name
					: this.spanOf(props, key, styling, mapping, at)

			if (k > 0 && next !== name) {
				this.toSpan(name, state)
				this.text(text.slice(start, k), state)
				start = k
			}

			name = next
		}

		if (start < text.length) {
			this.toSpan(name, state)
			this.text(text.slice(start), state)
		}
	}

	// A custom mark's text, consumed ("" for none: numbered as LibreOffice numbers it). `own`: the mark is the rest of
	// the reference's run.
	private customMark(document: XmlDocument, run: number, reference: number, state: InlineState): { text: string; own: boolean } {
		const mark = customMarkOf(document, run, reference)

		if (mark === undefined) return { text: "", own: false }

		const own = mark.run === run

		if (own) state.offset += mark.text.length
		else state.skip = mark.run

		return { text: mark.text, own }
	}

	// Text with ODF's whitespace rule (Part 3 §6.1.2): runs of spaces as text:s past the first, a leading one too.
	private text(text: string, state: InlineState): void {
		let out = ""
		let spaces = 0
		const flush = (): void => {
			if (spaces === 0) return

			if (state.trimLeading) {
				out += spaces === 1 ? "<text:s/>" : `<text:s text:c="${spaces}"/>`
				state.trimLeading = false
			} else {
				state.space = state.out.length + out.length
				out += " "

				if (spaces > 1) {
					out += spaces === 2 ? "<text:s/>" : `<text:s text:c="${spaces - 1}"/>`
					state.trimLeading = false
				} else state.trimLeading = true
			}

			spaces = 0
		}

		for (let at = 0; at < text.length;) {
			const code = text.charCodeAt(at)

			if (code === 0x20) {
				spaces++
				at++

				continue
			}

			flush()

			// Charged as it grows: a block of text never outgrows the budget before it is refused.
			if (out.length > 65_536) {
				state.out += out
				this.textCharged += out.length
				this.context.spend?.(out.length, state.out.length)
				out = ""
			}

			state.trimLeading = false

			if (code === 0x09) {
				out += "<text:tab/>"
				at++
			} else if (code === 0x0a || code === 0x0d) {
				out += "<text:line-break/>"
				at++
			} else {
				// A stretch without spaces, tabs or line ends, escaped at once (at most 64 Ki units, a surrogate pair whole).
				let end = at + 1

				while (end < text.length && end - at < 65_536) {
					const next = text.charCodeAt(end)

					if (next === 0x20 || next === 0x09 || next === 0x0a || next === 0x0d) break

					end++
				}

				if (end < text.length && end - at >= 65_536 && (text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--

				out += escText(text.slice(at, end))
				at = end
			}
		}

		flush()
		state.out += out
		this.textCharged += out.length
		this.context.spend?.(out.length, state.out.length)
	}

	// --- Notes and comments ---

	// `source`: the text:id it had.
	private newNote(kind: "footnote" | "endnote", id: string, label: string | undefined, source: string | undefined): string {
		const note = this.context.note(kind, id)

		if (note === undefined) return this.refuse("note", "a note without content")

		const blocks: number[] = []

		for (let at = note.document.firstChildElement(note.node); at >= 0; at = note.document.nextSiblingElement(at)) blocks.push(at)

		const notes = this.context.notes
		const written = notes?.size ?? 0

		// Counted written before its body: a reference to it inside its own body is a text:note-ref.
		notes?.add(kind, id, label)

		let body: string

		if (notes !== undefined) {
			notes.depth++
			notes.open.add(`${kind}:${id}`)
		}

		try {
			body = this.noteBlocks(note.document, blocks, label, label === undefined ? undefined : this.context.noteMark?.(kind, id))
		} catch (error) {
			notes?.rollback(written)

			throw error
		} finally {
			if (notes !== undefined) {
				notes.depth--
				notes.open.delete(`${kind}:${id}`)
			}
		}

		const name = notes === undefined ? source : noteId(kind, id)

		return `<text:note text:note-class="${kind}"${name === undefined ? "" : ` text:id="${esc(name)}"`}><text:note-citation${label === undefined ? "" : ` text:label="${esc(label)}"`}>${escText(label ?? "")}</text:note-citation><text:note-body>${body}</text:note-body></text:note>`
	}

	// A changed text box: the source frame its shell matches, its draw:text-box holding the edit's blocks (Part 3
	// §10.4.3); undefined when no source frame matches.
	private textBox(document: XmlDocument, drawing: number): string | undefined {
		const content = descendant(document, drawing, "txbxContent")

		if (content < 0) return undefined

		const shell = this.context.atoms.take(this.context.shellKey(document, drawing))

		if (shell === undefined) return undefined

		const open = /<([A-Za-z0-9_.-]+:)?text-box\b[^>]*?(\/?)>/u.exec(shell.bytes)

		if (open === null) this.refuse("drawing", "a text box the source does not hold as one")

		const prefix = open[1] ?? ""
		const blocks: number[] = []

		for (let child = document.firstChildElement(content); child >= 0; child = document.nextSiblingElement(child)) blocks.push(child)

		const markup = this.blocks(document, blocks)
		const start = open.index + open[0].length

		if (open[2] === "/")
			return `${shell.bytes.slice(0, open.index)}${open[0].slice(0, -2)}>${markup}</${prefix}text-box>${shell.bytes.slice(start)}`

		const end = shell.bytes.lastIndexOf(`</${prefix}text-box>`)

		if (end < start) this.refuse("drawing", "a text box the source does not hold as one")

		return `${shell.bytes.slice(0, start)}${markup}${shell.bytes.slice(end)}`
	}

	// A new comment as office:annotation (Part 3 §14.1), named when it marks a range: office:name and
	// office:annotation-end (§14.2) are new in ODF 1.2, so an ODF 1.0 or 1.1 annotation marks a point. Its author's
	// initials are meta:creator-initials, new in ODF 1.3; before it, LibreOffice's own loext:sender-initials, which
	// LibreOffice and the translator read: a foreign element (ODF 1.2 Part 1 §3.17, ODF 1.1 §1.5) whose content
	// office:process-content false keeps out of the annotation's text for any other reader.
	// A reply names the comment it answers with LibreOffice's loext:parent-name, a resolved comment has its
	// loext:resolved: foreign attributes (Part 1 §3.17) LibreOffice and the translator read. A comment replies answer
	// is named; at a point, its office:annotation-end follows it (an empty range).
	private newAnnotation(id: string, point: boolean): { markup: string; name: string | undefined } {
		const comment = this.context.comment(id)

		if (comment === undefined) return this.refuse("comment", "a comment without content")

		const thread = this.context.commentThread?.(id)
		const registry = this.context.registry

		if ((this.context.version ?? 1.3) < 1.2) {
			if (thread !== undefined && (thread.answered || thread.parent !== undefined))
				return this.refuse("comment", "a reply (ODF 1.0 and 1.1 annotations have no names to answer)")
			if (!point) return this.refuse("comment", "a comment over a range (ODF 1.0 and 1.1 annotations mark a point)")
		}

		const named = (answering: string): string =>
			this.context.commentName?.(answering, registry) ?? registry.name("__Annotation__", true)
		const parent = thread?.parent === undefined ? undefined : named(thread.parent)
		const loext = `${thread?.resolved === true ? ' loext:resolved="true"' : ""}${parent === undefined ? "" : ` loext:parent-name="${esc(parent)}"`}`

		const { document, node } = comment
		const author = document.attribute(node, "w:author") ?? ""
		const date = document.attribute(node, "w:date")
		const initials = document.attribute(node, "w:initials")
		const blocks: number[] = []

		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) blocks.push(at)

		// Its source's name where it had one: an office:annotation-end the save keeps, or a reply, still names it.
		const name = thread?.answered === true || !point ? named(id) : undefined
		const notes = this.context.notes
		let body: string

		if (notes !== undefined) notes.depth++

		try {
			body = this.blocks(document, blocks)
		} finally {
			if (notes !== undefined) notes.depth--
		}

		return {
			markup: `<office:annotation${name === undefined ? "" : ` office:name="${esc(name)}"`}${loext === "" ? "" : `${loext} xmlns:loext="${OdfNs.loext}"`}><dc:creator>${escText(author)}</dc:creator>${date === undefined ? "" : `<dc:date>${escText(date.replace(/Z$/u, ""))}</dc:date>`}${initials === undefined ? "" : (this.context.version ?? 1.3) >= 1.3 ? `<meta:creator-initials>${escText(initials)}</meta:creator-initials>` : `<loext:sender-initials office:process-content="false" xmlns:loext="${OdfNs.loext}">${escText(initials)}</loext:sender-initials>`}${body}</office:annotation>${point && name !== undefined ? `<office:annotation-end office:name="${esc(name)}"/>` : ""}`,
			name: point ? undefined : name
		}
	}

	// What the note being written begins with that is not its text (undefined: none is, or it begins otherwise).
	private lead: NoteLead | undefined = undefined

	private leadIn(document: XmlDocument): NoteLead | undefined {
		return this.lead?.document === document ? this.lead : undefined
	}

	// Whether an element holds only what begins the note being written.
	private leadAlone(document: XmlDocument, node: number): boolean {
		const lead = this.leadIn(document)

		if (lead === undefined) return false

		for (let at = document.firstChildElement(node); at >= 0; at = document.nextSiblingElement(at)) {
			const local = document.localName(at)

			if (local === "rPr" || local === "footnoteRef" || local === "endnoteRef") continue
			if (lead.marks.includes(at) || at === lead.space) {
				if (withoutLead(lead, at, document.textContent(at)) !== "") return false
			} else if (local !== "r" || !this.leadAlone(document, at)) return false
		}

		return true
	}

	// A note's blocks, without the number or custom mark (`label`, or the source's) and the space its text begins with.
	private noteBlocks(document: XmlDocument, blocks: readonly number[], label: string | undefined, former: string | undefined): string {
		const outer = this.lead

		this.lead = noteLead(document, blocks[0] ?? -1, label, former, this.context.chains)

		try {
			return this.blocks(document, blocks)
		} finally {
			this.lead = outer
		}
	}

	// --- Tables ---

	// A new table (Part 3 §9.1): its width and columns from its grid (ODF columns have fixed widths), its alignment,
	// each cell's borders, padding, shading and alignment as they show (tables.ts), header rows first.
	private table(document: XmlDocument, table: number): string {
		const effective = effectiveTable(document, table, this.context.chains)
		let out = this.tableOpening(document, table, effective)
		const header = effective.rows.findIndex(
			row => row.trPr.get("tblHeader") === undefined || row.trPr.get("tblHeader")?.attributes.get("val") === "off"
		)
		const headers = header < 0 ? effective.rows.length : header

		effective.rows.forEach((_row, index) => {
			if (index === 0 && headers > 0) out += "<table:table-header-rows>"

			out += this.charge(() => this.newRow(document, effective, index))

			if (index === headers - 1) out += "</table:table-header-rows>"
		})

		return `${out}</table:table>`
	}

	// A new table's start (Part 3 §9.1): its width and columns from its grid (ODF columns have fixed widths), its
	// alignment.
	private tableOpening(document: XmlDocument, table: number, effective: EffectiveTable): string {
		const context = this.context

		// ODF's form for a table style, table:table-template, has first and last rows and columns, odd and even rows and
		// columns, body and background only: no corner cells (w:tblStylePr nwCell...) and no band sizes.
		if (context.chains.conditional(effective.tblPr.get("tblStyle")?.attributes.get("val")))
			this.refuse("table", "a table style's conditional formatting (ODF table templates have no corner cells or band sizes)")
		if (effective.grid.length === 0 || effective.grid.length > 63) this.refuse("table", "a table without columns or past 63 of them")

		const shown = tableAlignment(effective)
		const align = shown === "center" || shown === "right" ? shown : "left"
		const indent = effective.tblPr.get("tblInd")
		const width = effective.grid.reduce((sum, column) => sum + column, 0)
		const shd = effective.tblPr.get("shd")?.attributes.get("fill")
		let properties = ` style:width="${round(width / 20)}pt" table:align="${align}"`

		if (align === "left" && indent !== undefined && (indent.attributes.get("type") ?? "dxa") === "dxa")
			properties += ` fo:margin-left="${round(Number(indent.attributes.get("w") ?? "0") / 20)}pt"`
		if (effective.rtl) properties += ' style:writing-mode="rl-tb"'
		else if (this.inRtlTable(document, table) || context.rightToLeft?.() === true) properties += ' style:writing-mode="lr-tb"'
		if (context.breaksAfter?.(document, table) === true) properties += ' fo:break-after="page"'

		const space = context.spaceOf?.(document, table)

		if (space !== undefined) properties += ` fo:margin-top="${space.top / 20}pt" fo:margin-bottom="${space.bottom / 20}pt"`

		if (shd !== undefined && shd !== "auto" && /^[0-9a-fA-F]{6}$/u.test(shd))
			properties += ` fo:background-color="#${shd.toLowerCase()}"`

		// A table that starts a page style (a section break before it).
		const master = context.masterOf(document, table)
		const pageNumber = context.pageNumberOf?.(document, table)

		if (pageNumber !== undefined) properties += ` style:page-number="${esc(pageNumber)}"`

		const tableStyle = context.registry.style(
			"table",
			"Table",
			master === undefined || master === "" ? "" : ` style:master-page-name="${esc(master)}"`,
			`<style:table-properties${properties}/>`
		)
		let out = `<table:table${context.declarations} table:name="${esc(context.tableName?.(document, table) ?? context.registry.name("Table", true))}" table:style-name="${esc(tableStyle)}">`

		for (const column of effective.grid) {
			const columnStyle = context.registry.style(
				"table-column",
				"TableColumn",
				"",
				`<style:table-column-properties style:column-width="${round(column / 20)}pt"/>`
			)

			out += `<table:table-column table:style-name="${esc(columnStyle)}"/>`
		}

		return out
	}

	// Whether a table stands in a right-to-left one, whose direction it would take.
	private inRtlTable(document: XmlDocument, table: number): boolean {
		for (let at = document.parent(table); at > 0; at = document.parent(at))
			if (document.localName(at) === "tr" && rowRtl(document, at, this.context.chains)) return true

		return false
	}

	// --- A table written in pieces (a long one: its rows lowered and written a few at a time) ---

	// The table's start: its style and columns (refused as `table` is), and the state its rows are written with.
	tableStart(document: XmlDocument, table: number, total: number): { readonly markup: string; readonly state: TableStream } {
		const effective = effectiveTable(document, table, this.context.chains, { offset: 0, total })
		const markup = this.tableOpening(document, table, effective)

		return {
			markup,
			state: { total, columns: effective.grid.length, header: false, body: false, merges: new Map(), spans: new Map(), next: 0 }
		}
	}

	// The rows `table` holds (rows `offset`... of the whole), each written by `row` (a refused one written otherwise).
	tableRows(
		document: XmlDocument,
		table: number,
		offset: number,
		state: TableStream,
		row: (write: () => StreamedRow, node: number) => void
	): void {
		const effective = effectiveTable(document, table, this.context.chains, { offset, total: state.total })

		// Each row charged as a top-level block's is.
		this.nesting++

		try {
			effective.rows.forEach((item, index) =>
				row(() => {
					let written: StreamedRow = { markup: "", slots: [] }

					this.charge(() => {
						written = this.streamedRow(document, effective, index, state)

						return written.markup
					})

					return written
				}, item.node)
			)
		} finally {
			this.nesting--
		}
	}

	private streamedRow(document: XmlDocument, table: EffectiveTable, index: number, state: TableStream): StreamedRow {
		const row = table.rows[index]

		if (row === undefined) return { markup: "", slots: [] }

		const slots: { at: number; id: number }[] = []

		// The spans down as this row leaves them, and those it closes: the state takes them once it is written.
		const merges = new Map(state.merges)
		const closed: [number, number][] = []
		let next = state.next
		let out = `<table:table-row${this.rowStyleAttribute(row.trPr)}>`

		for (const cell of row.cells) {
			const merge = cell.props.get("vMerge")
			const open = merges.get(cell.column)

			if (merge !== undefined && merge.attributes.get("val") !== "restart") {
				out += "<table:covered-table-cell/>".repeat(cell.span)

				if (open !== undefined) merges.set(cell.column, { id: open.id, rows: open.rows + 1 })

				continue
			}

			if (open !== undefined) {
				closed.push([open.id, open.rows])
				merges.delete(cell.column)
			}

			// A cell spanning down: its start tag's slot for the span, filled in once the span is known.
			const slot = merge === undefined ? undefined : next

			if (slot !== undefined) {
				merges.set(cell.column, { id: slot, rows: 1 })
				next++
			}

			out += this.cellMarkup(
				document,
				cell.node,
				this.cellStyle(document, cell.node, cell.props, this.context.cellSource?.(document, cell.node)),
				cell.span,
				1,
				at => {
					if (slot !== undefined) slots.push({ at: out.length + at, id: slot })
				}
			)
		}

		out += "</table:table-row>"

		const header = row.trPr.get("tblHeader") !== undefined && row.trPr.get("tblHeader")?.attributes.get("val") !== "off" && !state.body
		const prefix = header && !state.header ? "<table:table-header-rows>" : !header && state.header ? "</table:table-header-rows>" : ""

		state.header = header
		state.body ||= !header
		state.next = next
		state.merges.clear()

		for (const [column, item] of merges) state.merges.set(column, item)
		for (const [id, rows] of closed) state.spans.set(id, rows)

		return { markup: prefix + out, slots: slots.map(slot => ({ at: slot.at + prefix.length, id: slot.id })) }
	}

	// Before a row written otherwise: the header rows end, and the cells spanning down stop spanning.
	tableInterrupt(state: TableStream): string {
		const out = state.header ? "</table:table-header-rows>" : ""

		state.header = false
		state.body = true

		for (const open of state.merges.values()) state.spans.set(open.id, open.rows)

		state.merges.clear()

		return out
	}

	// Whether the rows written so far hold no span still open: their markup is final (`tableResolve`).
	tableSettled(state: TableStream): boolean {
		return state.merges.size === 0
	}

	// Written rows with each cell's span down written into its slot (by offset in `markup`, in order; none for one row).
	tableResolve(markup: string, slots: readonly { readonly at: number; readonly id: number }[], state: TableStream): string {
		let out = ""
		let from = 0

		for (const { at, id } of slots) {
			const rows = state.spans.get(id) ?? 1

			state.spans.delete(id)
			out += markup.slice(from, at)

			if (rows > 1) out += ` table:number-rows-spanned="${String(rows)}"`

			from = at
		}

		return out + markup.slice(from)
	}

	tableEnd(state: TableStream): string {
		return `${this.tableInterrupt(state)}</table:table>`
	}

	// A row of a new table, each cell's style from the properties it shows.
	private newRow(document: XmlDocument, table: ReturnType<typeof effectiveTable>, index: number): string {
		const row = table.rows[index]

		if (row === undefined) return ""

		let out = `<table:table-row${this.rowStyleAttribute(row.trPr)}>`

		for (const cell of row.cells) {
			const merge = cell.props.get("vMerge")

			if (merge !== undefined && merge.attributes.get("val") !== "restart") {
				out += "<table:covered-table-cell/>".repeat(cell.span)

				continue
			}

			let rows = 1

			if (merge !== undefined) {
				for (let next = index + 1; next < table.rows.length; next++) {
					const below = table.rows[next]?.cells.find(item => item.column === cell.column)
					const continued = below?.props.get("vMerge")

					if (continued === undefined || continued.attributes.get("val") === "restart") break

					rows++
				}
			}

			const style = this.cellStyle(document, cell.node, cell.props, this.context.cellSource?.(document, cell.node))

			out += this.cellMarkup(document, cell.node, style, cell.span, rows)
		}

		return `${out}</table:table-row>`
	}

	private rowStyleAttribute(trPr: Props): string {
		const attributes: string[] = []

		for (const [local, value] of trPr) {
			if (local === "trHeight") {
				const rule = value.attributes.get("hRule") ?? "atLeast"
				const points = round(Number(value.attributes.get("val") ?? "0") / 20)

				attributes.push(rule === "exact" ? ` style:row-height="${points}pt"` : ` style:min-row-height="${points}pt"`)
			} else if (local === "cantSplit") {
				if (value.attributes.get("val") !== "off") attributes.push(' fo:keep-together="always"')
			} else if (local !== "tblHeader" && local !== "cnfStyle" && local !== "jc") {
				this.refuse("table", `the row property ${local}`)
			}
		}

		if (attributes.length === 0) return ""

		const name = this.context.registry.style("table-row", "TableRow", "", `<style:table-row-properties${attributes.sort().join("")}/>`)

		return ` table:style-name="${esc(name)}"`
	}

	// Cell styles by the effective cell properties (effectiveTable shares one Props among the cells that show alike) and
	// what they take from the source cell.
	private readonly cellStyles = new WeakMap<Props, Map<string, string>>()

	// A cell style giving what a cell shows (`props`: with its margins from the table's start edge): its borders, padding,
	// shading, vertical alignment and writing direction, and what else its source cell's style has.
	private cellStyle(document: XmlDocument, cell: number, props: Props, source: CellSource | undefined): string {
		// (A double line may be as those near the cell are.)
		const place = props.get("tcBorders")?.children.includes('val="double"') === true ? String(cell) : ""
		const key =
			source === undefined
				? place
				: `${place}\u0000${source.style ?? ""}\u0000${source.dataStyle ?? ""}\u0000${source.attributes === undefined ? "" : "v"}\u0000${this.filled(props, source) ? "f" : ""}`
		let styles = this.cellStyles.get(props)

		if (styles === undefined) this.cellStyles.set(props, (styles = new Map()))

		let name = styles.get(key)

		if (name === undefined) {
			name = this.newCellStyle(document, cell, props, source)
			styles.set(key, name)
		}

		return name
	}

	// The source style of a cell that stays as it looked.
	private keptCellStyle(source: CellSource): string {
		return (source.attributes === undefined ? this.context.textCellStyle?.(source.style) : source.style) ?? ""
	}

	private sourceCell(source: CellSource): OdfProperties | undefined {
		return source.style === undefined
			? undefined
			: this.resolver.resolve("table-cell", source.style, this.context.scope).properties("table-cell")
	}

	// Whether a cell with a background image has another fill now, which the image would cover.
	private filled(props: Props, source: CellSource): boolean {
		return (
			this.sourceCell(source)?.children.some(item => item.name === "style:background-image") === true &&
			props.get("shd")?.attributes.get("fill") !==
				propsOf(source.document, child(source.document, source.cell, "tcPr"))
					.get("shd")
					?.attributes.get("fill")
		)
	}

	private newCellStyle(document: XmlDocument, cell: number, props: Props, source: CellSource | undefined): string {
		const attributes = new Map<string, string>()
		const own = source === undefined ? undefined : this.sourceCell(source)
		const table = this.tableRtl(document, document.parent(cell))
		const mode = own?.attributes.get("style:writing-mode")
		// The direction its style gives it: lines running down the page, its source's, else the table's.
		const rtl = props.has("textDirection") ? false : ((mode === "tb-rl" ? undefined : modeRtl(mode)) ?? table)

		for (const [local, value] of rtl === table ? props : turnedCell(props)) {
			switch (local) {
				case "gridSpan":
				case "vMerge":
				case "tcW":
				case "cnfStyle":
				case "hideMark":
					break
				case "tcBorders": {
					const borders = borderAttributes(value.children, false, {
						sheet: this.context.sheet,
						own: own?.attributes,
						near: (side, reading) => this.context.lineNear?.(document, cell, side, reading)
					})

					if (borders === undefined) this.refuse("table", "a cell border ODF has no form for")

					for (const [name, item] of borders) attributes.set(name, item)

					break
				}
				case "tcMar":
					for (const match of value.children.matchAll(
						/<(top|left|bottom|right|start|end)(?: [a-zA-Z:]+="[^"]*")*? w="(-?\d+)"/gu
					)) {
						const side = match[1] === "start" ? "left" : match[1] === "end" ? "right" : (match[1] ?? "")

						attributes.set(`fo:padding-${side}`, `${round(Number(match[2] ?? "0") / 20)}pt`)
					}

					break
				case "shd": {
					const fill = value.attributes.get("fill")

					if ((value.attributes.get("val") ?? "clear") !== "clear" && value.attributes.get("val") !== "nil")
						this.refuse("table", "a patterned cell shading")
					if (fill !== undefined && fill !== "auto") attributes.set("fo:background-color", `#${fill.toLowerCase()}`)

					break
				}
				case "vAlign": {
					const align = value.attributes.get("val")

					attributes.set("style:vertical-align", align === "center" ? "middle" : align === "bottom" ? "bottom" : "top")

					break
				}
				case "textDirection":
					if (value.attributes.get("val") !== "tbRl") this.refuse("table", "a cell's text direction")

					attributes.set("style:writing-mode", "tb-rl")

					break
				default:
					this.refuse("table", `the cell property ${local}`)
			}
		}

		const dataStyle = source?.dataStyle === undefined ? "" : ` style:data-style-name="${esc(source.dataStyle)}"`

		if (source === undefined || own === undefined)
			return this.context.registry.style(
				"table-cell",
				"TableCell",
				dataStyle,
				propertiesMarkup("table-cell", { attributes, children: [] })
			)

		const filled = this.filled(props, source)
		const now = patchedCell(own.attributes, attributes)

		if (!filled && now.size === own.attributes.size && [...now].every(([name, value]) => own.attributes.get(name) === value))
			return this.keptCellStyle(source)

		const resolved = this.resolver.resolve("table-cell", source.style, this.context.scope)

		return this.context.registry.style(
			"table-cell",
			"TableCell",
			dataStyle,
			[
				propertiesMarkup("table-cell", {
					attributes: now,
					children: own.children.filter(item => !filled || item.name !== "style:background-image")
				}),
				...["paragraph", "text"].map(kind => propertiesMarkup(kind, resolved.properties(kind)))
			].join("")
		)
	}

	// `slot`: given where in the markup a span down not yet known goes (a table written in pieces).
	private cellMarkup(
		document: XmlDocument,
		cell: number,
		style: string,
		span: number,
		rows: number,
		slot?: (at: number) => void
	): string {
		const blocks: number[] = []

		for (let at = document.firstChildElement(cell); at >= 0; at = document.nextSiblingElement(at)) {
			if (document.localName(at) !== "tcPr") blocks.push(at)
		}

		const start = `<table:table-cell${style === "" ? "" : ` table:style-name="${esc(style)}"`}${span > 1 ? ` table:number-columns-spanned="${span}"` : ""}${rows > 1 ? ` table:number-rows-spanned="${rows}"` : ""}`

		slot?.(start.length)

		return `${start}${this.cellValue(document, cell)}>${this.blocks(document, blocks)}</table:table-cell>${"<table:covered-table-cell/>".repeat(span - 1)}`
	}

	// A cell's value attributes: its source cell's, else those of text.
	private cellValue(document: XmlDocument, cell: number): string {
		return this.context.cellSource?.(document, cell)?.attributes ?? ' office:value-type="string"'
	}

	private allFilled(document: XmlDocument, row: number): boolean {
		for (let cell = document.firstChildElement(row); cell >= 0; cell = document.nextSiblingElement(cell)) {
			if (document.localName(cell) !== "tc") continue

			const props = propsOf(document, child(document, cell, "tcPr"))
			const merge = props.get("vMerge")

			if ((merge === undefined || merge.attributes.get("val") === "restart") && fillOf(props) === undefined) return false
		}

		return true
	}

	// The background a row's style gives it, which its cells without one of their own show.
	rowBackground(style: string | undefined): string | undefined {
		return style === undefined || style === ""
			? undefined
			: color(
					this.resolver
						.resolve("table-row", style, this.context.scope)
						.properties("table-row")
						.attributes.get("fo:background-color")
				)
	}

	// A table row written anew: cells by their properties (`cellStyle`), spans as covered cells. `styles`: the source's, a
	// cell's by its look (`cellLook`), its row's background and its column.
	row(
		document: XmlDocument,
		row: number,
		styles: {
			row: (trPr: string) => string | undefined
			cell: (look: string, background: string | undefined, column: number) => string | undefined
		},
		below: (column: number) => number
	): string {
		const trPr = child(document, row, "trPr")
		const trKey = trPr < 0 ? "" : canonicalElement(document, trPr)
		const found = styles.row(trKey)
		const behind = this.rowBackground(found)
		// A row's background shows in each cell without one: not in a row of which one shows none.
		const rowStyle = behind !== undefined && !this.allFilled(document, row) ? undefined : found
		const background = rowStyle === undefined ? undefined : behind
		const rowAttribute =
			rowStyle !== undefined
				? rowStyle === ""
					? ""
					: ` table:style-name="${esc(rowStyle)}"`
				: this.rowStyleAttribute(propsOf(document, trPr))

		const rtl = this.tableRtl(document, row)
		let out = `<table:table-row${this.context.declarations}${rowAttribute}>`
		let column = 0

		for (let cell = document.firstChildElement(row); cell >= 0; cell = document.nextSiblingElement(cell)) {
			const local = document.localName(cell)

			if (local === "trPr" || local === "tblPrEx") continue
			if (local !== "tc") this.refuse("table", `${local} in a row`)

			const tcPr = child(document, cell, "tcPr")
			const props = propsOf(document, tcPr)
			const span = gridSpan(props)
			const merge = props.get("vMerge")

			props.delete("gridSpan")
			props.delete("vMerge")
			props.delete("tcW")

			if (merge !== undefined && merge.attributes.get("val") !== "restart") {
				out += "<table:covered-table-cell/>".repeat(span)
				column += span

				continue
			}

			const look = propsKey(props)
			const shown = rtl ? paddedCell(props) : props
			const source = this.context.cellSource?.(document, cell)
			const style =
				source === undefined
					? (styles.cell(look, background, column) ?? this.cellStyle(document, cell, shown, undefined))
					: cellLook(source.document, source.cell) === look &&
						  (color(this.sourceCell(source)?.attributes.get("fo:background-color")) ?? background) === fillOf(props)
						? this.keptCellStyle(source)
						: this.cellStyle(document, cell, shown, source)

			const rows = merge === undefined ? 1 : below(column)
			const blocks: number[] = []

			for (let at = document.firstChildElement(cell); at >= 0; at = document.nextSiblingElement(at)) {
				if (document.localName(at) !== "tcPr") blocks.push(at)
			}

			out += `<table:table-cell table:style-name="${esc(style)}"${span > 1 ? ` table:number-columns-spanned="${span}"` : ""}${rows > 1 ? ` table:number-rows-spanned="${rows}"` : ""}${this.cellValue(document, cell)}>${this.blocks(document, blocks)}</table:table-cell>`
			out += "<table:covered-table-cell/>".repeat(span - 1)
			column += span
		}

		return `${out}</table:table-row>`
	}
}

// The colour a cell is filled with (undefined: none).
function fillOf(props: Props): string | undefined {
	const fill = props.get("shd")?.attributes.get("fill")

	return fill === "auto" ? undefined : fill?.toUpperCase()
}

// How a cell looks, as a source's cell styles are found by: its properties but for its spans and width.
export function cellLook(document: XmlDocument, tc: number): string {
	const props = propsOf(document, child(document, tc, "tcPr"))

	props.delete("gridSpan")
	props.delete("vMerge")
	props.delete("tcW")

	return propsKey(props)
}

// A source cell's properties (`own`, shorthands by side) with what the translation reads otherwise than `shown`, a
// cell's properties written out, as `shown` has it: the rest stays as stated.
function patchedCell(own: ReadonlyMap<string, string>, shown: ReadonlyMap<string, string>): Map<string, string> {
	const out = new Map(own)
	const set = (name: string, value: string | undefined): void => {
		if (value === undefined) out.delete(name)
		else out.set(name, value)
	}

	for (const side of ["top", "left", "bottom", "right"]) {
		const [line, widths, padding] = [`fo:border-${side}`, `style:border-line-width-${side}`, `fo:padding-${side}`]
		const was = own.get(line)
		const now = shown.get(line) ?? "none"

		if (now !== "none" || (was !== undefined && borderReading(was, own.get(widths)) !== undefined)) {
			set(line, now)
			set(widths, shown.get(widths))
		}

		if (twips(parseLength(own.get(padding)) ?? 0) !== twips(parseLength(shown.get(padding)) ?? 0))
			set(padding, shown.get(padding) ?? "0pt")
	}

	const background = shown.get("fo:background-color")
	const align = (value: string | undefined): string => (value === "middle" || value === "bottom" ? value : "top")
	const vertical = align(shown.get("style:vertical-align"))
	const turned = shown.get("style:writing-mode")

	if (color(own.get("fo:background-color")) !== color(background)) set("fo:background-color", background)
	if (align(own.get("style:vertical-align")) !== vertical) set("style:vertical-align", vertical)
	if ((own.get("style:writing-mode") === "tb-rl") !== (turned === "tb-rl")) set("style:writing-mode", turned)

	return out
}

// The style:*-properties element of a style ("" where it says nothing), without what is in no namespace the writer
// declares.
export function propertiesMarkup(kind: string, { attributes, children }: OdfProperties): string {
	const stated = new Map([...attributes].filter(([name]) => !name.startsWith("{")))
	const inner = children.map(item => elementMarkup(item) ?? "").join("")

	return stated.size === 0 && inner === ""
		? ""
		: `<style:${kind}-properties${sortedAttributes(stated)}${inner === "" ? "/>" : `>${inner}</style:${kind}-properties>`}`
}

export function withoutNumbering(props: Props): Props {
	if (!props.has("numPr")) return props

	const out = new Map(props)

	out.delete("numPr")

	return out
}

function round(value: number): string {
	return String(Math.round(value * 10_000) / 10_000)
}

function attributeOf(document: XmlDocument, node: number, name: string): string | undefined {
	return node < 0 ? undefined : document.attribute(node, name)
}

// A source element's markup (its start tag as written) holding `content` in place of what it held.
function withContent(bytes: string, content: string): string {
	const close = bytes.indexOf(">")
	const name = /^<([^\s/>]+)/u.exec(bytes)?.[1]

	if (close < 0 || name === undefined) return bytes

	const start = bytes[close - 1] === "/" ? `${bytes.slice(0, close - 1).trimEnd()}>` : bytes.slice(0, close + 1)

	return `${start}${content}</${name}>`
}

function sameValue(a: PropertyValue, b: PropertyValue): boolean {
	return a.children === b.children && sortedAttributes(a.attributes) === sortedAttributes(b.attributes)
}
