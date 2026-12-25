import { appendAll, spliceAll } from "../../arrays"
import type { Mark, MarkType, Node } from "prosemirror-model"
import { nodeHidden } from "../edit/hidden"
import { NO_SOURCE, docxSchema } from "../edit/schema"
import type { DocxEditorSession } from "../edit/session"
import type { PagedEditor } from "../paged/editor"
import type { PagedGeometry } from "../paged/geometry"
import { codedNumber, delimiters, numberFormatOf, numberText, styleRefKey } from "../layout/fields"
import { FieldCharType, Item, RevisionView, type Story, type StoryPart } from "../model/index"
import { sourceText } from "./sourceText"
import { Ns } from "../model/namespaces"
import { NumberingCounters, formatNumber, type Numbering } from "../numbering/index"
import { englishLanguage } from "../numbering/formats"
import { bookmarkIndex, type DocxBookmark } from "./bookmarks"
import {
	type FieldCode,
	caseFormat,
	datePicture,
	dateTimeResult,
	fieldTokens,
	generalSwitches,
	hasSwitch,
	parseFieldCode,
	separatorsOf,
	switchOf
} from "./code"
import { numericDatePicture, shortTimePicture } from "./datePictures"
import { indexResult } from "./indexes"
import {
	compareNumbers,
	evaluateFormula,
	formulaErrorText,
	formulaText,
	DEFAULT_SYMBOLS,
	textNumber,
	type CellRange,
	type FormulaScope,
	type FormulaSymbols
} from "./formula"
import type { DocumentProperties, PropertyValue } from "./properties"
import { bibliographyResult, citationResult, type BibliographySources } from "./bibliography"
import { mergeFieldResult } from "./merge"
import type { FieldUpdate } from "./result"
import type { XmlDocument } from "../../xml/index"
import { tableMap } from "../edit/tables/map"
import { markVanishes } from "../layout/content"
import { NoteNumbering } from "../layout/notes"
import { partReader } from "../model/reader"
import { EMPTY_PARAGRAPH } from "../props/parse"

// Field codes and what updating a field computes (ECMA-376 Part 1 §17.16): the instruction parsed into its
// type, arguments and switches (§17.16.1), the general formatting switches \* (§17.16.4.3), numeric pictures
// \# (§17.16.4.2) and date-time pictures \@ (§17.16.4.1), and the results of the fields an update recomputes
// from the document as laid out (UPDATABLE_FIELDS): page numbers and counts, dates, references to bookmarks,
// headings and notes, sequences, formulas, conditions, document properties and variables, and the statistics.
// Every other field keeps the result Word stored (Word itself cannot compute most of them without data outside
// the file). Updates are explicit (Word's F9, Update Field, Update Table), never per keystroke.

const nodes = docxSchema.nodes

export {
	DEFAULT_DATE_PICTURE,
	DEFAULT_TIME_PICTURE,
	datePicture,
	hasSwitch,
	mergeFormat,
	numericPicture,
	parseFieldCode,
	switchOf,
	type FieldCode,
	type FieldSwitch
} from "./code"

// ---- the document as laid out -----------------------------------------------------------------------------

export interface FieldPage {
	// The page number fields show (section restarts applied) and its text in the section's format.
	readonly number: number
	readonly numberText: string
	readonly section: number
}

// What an update reads from the laid-out pages (undefined where nothing is laid out: a headless session).
export interface FieldPages {
	readonly count: number
	page(index: number): FieldPage | undefined
	// The page holding position `pos` of `session`'s document.
	pageAt(session: DocxEditorSession, pos: number): number | undefined
	// The list number drawn before the paragraph holding `pos` ("1.2\t"), "" for none.
	markerAt(session: DocxEditorSession, pos: number): string
	sectionPages(section: number): number
	// Runs `fn`, which asks for many positions' pages or markers, reading the pages it needs a run at a time without
	// keeping them laid out (nothing may change the document while it runs).
	read?<T>(fn: () => T): T
}

// The body's statistics (Word's document statistics, as NUMWORDS and NUMCHARS show them).
export interface FieldCounts {
	readonly words: number
	// Characters with and without spaces.
	readonly characters: number
	readonly charactersNoSpaces: number
}

// Where fields are updated: the body's session, every session of the document and its pages; the document's
// properties and statistics where they were read (fields showing them keep their results without).
export interface FieldHost {
	readonly body: { readonly session: DocxEditorSession }
	readonly sessions: readonly DocxEditorSession[]
	readonly pages: FieldPages | undefined
	readonly properties?: DocumentProperties
	readonly counts?: FieldCounts
	// The bibliography sources, where read (CITATION and BIBLIOGRAPHY keep their results without).
	readonly sources?: BibliographySources
	// The mark the view shows for the note reference at `pos` of the body, undefined for none: what a NOTEREF being
	// inserted, which has no result to keep, shows of a note not numbered here (see noteReference).
	noteMark?(pos: number): string | undefined
}

// ---- headings --------------------------------------------------------------------------------------------

// A paragraph's outline level (0 for Heading 1, undefined for body text), its style's unless its own
// properties or a list may set one; most paragraphs are resolved by their style alone.
export function outlineLevels(session: DocxEditorSession): (node: Node) => number | undefined {
	const formats = session.formats
	const part = session.story.part
	const styleLevels = new Map<string | null, number | undefined>()

	return node => {
		if (node.type !== nodes.paragraph) return undefined

		const src = node.attrs["src"] as number
		const row = src === NO_SOURCE ? -1 : (part.aux[src] ?? -1)
		const pPr = row < 0 ? -1 : (part.paragraphs.pPr[row] ?? -1)

		if (node.attrs["numId"] !== null || (pPr >= 0 && part.reader.child(pPr, Ns.W, "outlineLvl") >= 0)) {
			const level = formats.paragraph(node).props.outlineLevel

			return level === undefined || level >= 9 ? undefined : level
		}

		const styleId = node.attrs["styleId"] as string | null

		if (!styleLevels.has(styleId)) {
			const style = formats.styleParagraph(styleId)

			styleLevels.set(styleId, style.props.numbering === undefined ? style.props.outlineLevel : -1)
		}

		const level = styleLevels.get(styleId)
		const resolved = level === -1 ? formats.paragraph(node).props.outlineLevel : level

		return resolved === undefined || resolved >= 9 ? undefined : resolved
	}
}

// ---- text of a range --------------------------------------------------------------------------------------

const DELETED: readonly MarkType[] = [docxSchema.marks.deletion, docxSchema.marks.move_from]

function deleted(marks: readonly Mark[]): boolean {
	return DELETED.some(type => type.isInSet(marks) !== undefined)
}

// A bookmark's start and end as source items (NO_SOURCE: not in a locked block's bytes) of `part`, for the text
// of locked blocks it starts, ends or runs through.
export interface RangeSource {
	readonly part: StoryPart
	readonly start: number
	readonly end: number
}

// What [from, to) of `doc` reads as in the final view: text, tabs, breaks and field results, paragraphs
// joined by line breaks (a field result is inline content); with `source`, locked blocks too, as their bytes
// read (from the bookmark's start to its end where they are inside); a field in `results` reads as its result
// there (by position), in place of the one it holds.
export function rangeText(doc: Node, from: number, to: number, source?: RangeSource, results?: ReadonlyMap<number, string>): string {
	let out = ""
	let paragraphs = 0

	doc.nodesBetween(Math.max(0, from), Math.min(to, doc.content.size), (node, pos) => {
		if (node.isTextblock || (source !== undefined && node.type === nodes.locked_block)) {
			if (paragraphs++ > 0 && pos >= from) out += "\n"

			if (node.isTextblock) return true

			const part = (source as RangeSource).part
			const first = node.attrs["src"] as number
			const last = first >= 0 && first < part.count ? part.end(first) : first
			const start = (source as RangeSource).start
			const end = (source as RangeSource).end

			if (first >= 0 && first < part.count)
				out += sourceText(part, start > first && start < last ? start : first, end > first && end < last ? end : last)

			return false
		}

		if (!node.isInline) return !node.isAtom

		if (deleted(node.marks)) return false

		const start = Math.max(from, pos)
		const end = Math.min(to, pos + node.nodeSize)

		if (node.isText) out += (node.text ?? "").slice(start - pos, end - pos)
		else if (node.type === nodes.field) out += results?.get(pos) ?? (node.attrs["result"] as string)
		else if (node.type === nodes.tab) out += "\t"
		else if (node.type === nodes.break) out += node.attrs["type"] === "textWrapping" ? "\n" : ""
		else if (node.type === nodes.symbol) {
			// From the file: missing (-1), 0 or past U+10FFFF stands for no character.
			const char = node.attrs["char"] as number

			if (char > 0 && char <= 0x10ffff) out += String.fromCodePoint(char)
		} else if (node.type === nodes.hyphen && node.attrs["soft"] !== true) out += "‑"
		else if (node.type === nodes.run_object || node.type === nodes.opaque_inline) out += node.attrs["text"] as string

		return false
	})

	return out.replace(/\n+$/, "")
}

// ---- source fields ---------------------------------------------------------------------------------------

// A source field's place in its part: its row in the part's field table and the items of its characters.
export interface SourceField {
	readonly field: number
	readonly simple: boolean
	// fldChar begin, separate (-1: none) and end items; a simple field's are its w:fldSimple.
	readonly begin: number
	readonly separate: number
	readonly end: number
}

// Item kinds a rewritten result may drop (the rest of a result, a note reference or a picture, would be lost):
// runs and their text, wrappers that hold nothing else, nested fields; range markers and comment references
// are written again next to the new result.
const RESULT_KINDS: ReadonlySet<number> = new Set<number>([
	Item.Run,
	Item.Text,
	Item.DeletedText,
	Item.InstrText,
	Item.DeletedInstrText,
	Item.Tab,
	Item.Break,
	Item.CarriageReturn,
	Item.LastRenderedPageBreak,
	Item.Symbol,
	Item.SoftHyphen,
	Item.NoBreakHyphen,
	Item.FieldChar,
	Item.FieldSimple,
	Item.Insertion,
	Item.Deletion,
	Item.SmartTag,
	Item.CustomXml,
	Item.Bidi,
	Item.Hyperlink,
	Item.CommentReference,
	Item.BookmarkStart,
	Item.BookmarkEnd,
	Item.CommentRangeStart,
	Item.CommentRangeEnd,
	Item.MoveFromRangeStart,
	Item.MoveFromRangeEnd,
	Item.MoveToRangeStart,
	Item.MoveToRangeEnd,
	Item.PermissionStart,
	Item.PermissionEnd,
	Item.CustomXmlRangeMarker
])

const NESTED = new WeakMap<StoryPart, ReadonlySet<number>>()

// Fields of `part` that hold others in their instruction or result.
function nestingFields(part: StoryPart): ReadonlySet<number> {
	let set = NESTED.get(part)

	if (set === undefined) {
		const out = new Set<number>()
		const parents = part.fields.parent

		for (let field = 0; field < part.fields.count; field++) {
			const parent = parents[field] ?? -1

			if (parent >= 0) out.add(parent)
		}

		set = out
		NESTED.set(part, set)
	}

	return set
}

// The source field a field atom stands for, when a new result can be written in place of its stored one: its
// characters are where the atom's runs are (the separate in a run directly in the paragraph or wrapper that
// holds the field), it is not locked (w:fldLock), holds no other field and its result holds only what a
// rewrite may drop.
export function rewritableSource(part: StoryPart, node: Node): SourceField | undefined {
	return rewritableSourceAt(part, node.attrs["src"] as number, node.attrs["end"] as number)
}

// Whether source w:fldSimple `first` holds only what a result written anew carries (RESULT_KINDS) and no field
// of its own, whatever its lock: it can be written as the complex field it stands for (a tracked change holds
// runs only). One that cannot stays out of tracked changes (review/track.ts).
export function simpleFieldRewritable(part: StoryPart, first: number): boolean {
	if (first < 0 || first >= part.count || part.kinds[first] !== Item.FieldSimple) return false
	if (nestingFields(part).has(part.aux[first] ?? -1)) return false

	for (let item = first + 1; item < part.end(first); item++) if (!RESULT_KINDS.has(part.kinds[item] ?? 0)) return false

	return true
}

// The same for the source field of items `first` to `last`.
export function rewritableSourceAt(part: StoryPart, first: number, last: number): SourceField | undefined {
	if (first === NO_SOURCE || first < 0 || first >= part.count) return undefined

	const simple = part.kinds[first] === Item.FieldSimple
	const field = simple ? (part.aux[first] ?? -1) : part.fieldOf(first + 1)

	if (field < 0 || nestingFields(part).has(field)) return undefined

	if (simple) {
		const locked = part.reader.attr(part.node(first), Ns.W, "fldLock")

		if (locked === "1" || locked === "true" || locked === "on") return undefined

		for (let item = first + 1; item < part.end(first); item++) if (!RESULT_KINDS.has(part.kinds[item] ?? 0)) return undefined

		return { field, simple, begin: first, separate: -1, end: first }
	}

	const begin = part.fields.begin[field] ?? -1
	const separate = part.fields.separate[field] ?? -1
	const end = part.fields.end[field] ?? -1

	if (begin !== first + 1 || end < 0 || part.parent(end) !== last || part.fieldCharLocked(begin)) return undefined
	if (part.fieldCharType(begin) !== FieldCharType.Begin) return undefined

	if (separate >= 0) {
		const run = part.parent(separate)

		if (part.kinds[run] !== Item.Run || part.parent(run) !== part.parent(first)) return undefined
	}

	for (let item = (separate >= 0 ? separate : begin) + 1; item < end; item++)
		if (!RESULT_KINDS.has(part.kinds[item] ?? 0)) return undefined

	return { field, simple, begin, separate, end }
}

// ---- evaluation ------------------------------------------------------------------------------------------

// Field types an update recomputes ("=" stands for every formula: "= SUM(ABOVE)", "=2*3").
export const UPDATABLE_FIELDS: ReadonlySet<string> = new Set([
	"PAGE",
	"NUMPAGES",
	"SECTIONPAGES",
	"SECTION",
	"DATE",
	"TIME",
	"REF",
	"PAGEREF",
	"SEQ",
	"STYLEREF",
	"NOTEREF",
	"=",
	"IF",
	"COMPARE",
	"DOCPROPERTY",
	"DOCVARIABLE",
	"AUTHOR",
	"TITLE",
	"SUBJECT",
	"KEYWORDS",
	"COMMENTS",
	"LASTSAVEDBY",
	"REVNUM",
	"TEMPLATE",
	"CREATEDATE",
	"SAVEDATE",
	"PRINTDATE",
	"FILENAME",
	"NUMWORDS",
	"NUMCHARS",
	"USERNAME",
	"USERINITIALS",
	"INDEX",
	"CITATION",
	"BIBLIOGRAPHY",
	"MERGEFIELD"
])

// A field type as UPDATABLE_FIELDS names it: a formula's ("=2*3") is "=".
export function updatableType(type: string): string {
	return type.startsWith("=") ? "=" : type
}

// Fields that show the document's properties (read before an update computes them).
const PROPERTY_FIELDS: ReadonlySet<string> = new Set([
	"DOCPROPERTY",
	"AUTHOR",
	"TITLE",
	"SUBJECT",
	"KEYWORDS",
	"COMMENTS",
	"LASTSAVEDBY",
	"REVNUM",
	"TEMPLATE",
	"CREATEDATE",
	"SAVEDATE",
	"PRINTDATE"
])
const COUNTED_PROPERTIES: ReadonlySet<string> = new Set(["words", "characters", "characterswithspaces"])

// The sources a CITATION or BIBLIOGRAPHY field is formatted with: one inserted in the editor (not in the file) in
// APA whatever style the list names, as it was inserted (Word reformats it in the list's style when it updates it).
function fieldSources(sources: BibliographySources | undefined, node: Node): BibliographySources | undefined {
	return sources === undefined || sources.apa || (node.attrs["src"] as number) !== NO_SOURCE ? sources : { ...sources, apa: true }
}

// What a field with `code` reads besides the story: the document's properties, the body's statistics, the
// bibliography's sources.
export function fieldNeeds(code: FieldCode): { readonly properties: boolean; readonly counts: boolean; readonly sources: boolean } {
	const counts =
		code.type === "NUMWORDS" ||
		code.type === "NUMCHARS" ||
		(code.type === "DOCPROPERTY" && COUNTED_PROPERTIES.has(code.args[0]?.trim().toLowerCase() ?? ""))

	return { properties: PROPERTY_FIELDS.has(code.type), counts, sources: code.type === "CITATION" || code.type === "BIBLIOGRAPHY" }
}

// The core properties these fields show (ECMA-376 Part 2 §11.1), by their elements' local names.
const CORE_FIELDS: Readonly<Record<string, string>> = {
	AUTHOR: "creator",
	TITLE: "title",
	SUBJECT: "subject",
	KEYWORDS: "keywords",
	COMMENTS: "description",
	LASTSAVEDBY: "lastmodifiedby",
	REVNUM: "revision",
	CREATEDATE: "created",
	SAVEDATE: "modified",
	PRINTDATE: "lastprinted"
}

// DOCPROPERTY's built-in names (lower case, Word's): where each is read. "live": computed now.
const BUILT_IN_PROPERTIES: Readonly<Record<string, readonly ["core" | "app" | "live", string]>> = {
	author: ["core", "creator"],
	title: ["core", "title"],
	subject: ["core", "subject"],
	keywords: ["core", "keywords"],
	comments: ["core", "description"],
	category: ["core", "category"],
	lastsavedby: ["core", "lastmodifiedby"],
	revisionnumber: ["core", "revision"],
	createtime: ["core", "created"],
	lastsavedtime: ["core", "modified"],
	lastprinted: ["core", "lastprinted"],
	company: ["app", "company"],
	manager: ["app", "manager"],
	template: ["app", "template"],
	hyperlinkbase: ["app", "hyperlinkbase"],
	lines: ["app", "lines"],
	paragraphs: ["app", "paragraphs"],
	totaleditingtime: ["app", "totaltime"],
	nameofapplication: ["app", "application"],
	security: ["app", "docsecurity"],
	pages: ["live", "pages"],
	words: ["live", "words"],
	characters: ["live", "charactersNoSpaces"],
	characterswithspaces: ["live", "characters"]
}

// The comparison operators of IF and COMPARE (§17.16.5.28, §17.16.5.11).
const COMPARISON = /^(.+?)(<=|>=|<>|=|<|>)(.+)$/su
const OPERATORS: ReadonlySet<string> = new Set(["=", "<", ">", "<=", ">=", "<>"])

// Fields numbering by a list of their own (§17.16.5.37, §17.16.5.4-6), which an update does not count.
const LIST_NUMBERS: ReadonlySet<string> = new Set(["LISTNUM", "AUTONUM", "AUTONUMLGL", "AUTONUMOUT"])

// What Word writes for a page reference (PAGEREF, a table of contents' entry) to a bookmark the document lacks,
// and for a REF to one (en-US).
export const MISSING_BOOKMARK = "Error! Bookmark not defined."
export const MISSING_REFERENCE = "Error! Reference source not found."
// And for a REF showing the text of a bookmark the field is in (en-US).
export const SELF_REFERENCE = "Error! Not a valid bookmark self-reference."

// The tracked update of a field atom (its result before an update made while tracking changes, who made it
// and when: fields/result.ts), or null.
export function fieldUpdateOf(node: Node): FieldUpdate | null {
	return (node.attrs["update"] as FieldUpdate | null | undefined) ?? null
}

// What a field atom's attributes become when its tracked update is accepted (the result stays) or rejected
// (the result before comes back); with tracked changes in its code, the code after or before them.
export function resolvedFieldUpdate(node: Node, accept: boolean): Readonly<Record<string, unknown>> {
	const update = fieldUpdateOf(node)
	const result = accept || update === null ? (node.attrs["result"] as string) : update.result

	if (update?.code === undefined) return { result, update: null }

	const instruction = accept ? update.code.after : update.code.before

	return { result, update: null, instruction, type: fieldCodeType(instruction) }
}

// A field atom's type for its code: the code's first word, upper case.
export function fieldCodeType(instruction: string): string {
	return (/^\s*([^\s\\"]+)/.exec(instruction)?.[1] ?? "").toUpperCase()
}

// Whether field atom `node` (of `session`'s story) is one an update recomputes.
export function updatableField(session: DocxEditorSession, node: Node): boolean {
	if (node.type !== nodes.field || !UPDATABLE_FIELDS.has(updatableType(parseFieldCode(node.attrs["instruction"] as string).type)))
		return false

	return (node.attrs["src"] as number) === NO_SOURCE || rewritableSource(session.story.part, node) !== undefined
}

// One update's view of a story: its bookmarks, sequence numbers and the clock, made once per update.
export class FieldEvaluation {
	readonly session: DocxEditorSession
	readonly host: FieldHost
	// The story's document the positions are in (the session's, or a transaction's about to apply).
	readonly doc: Node
	private readonly now: Date
	// New results of fields of `doc` evaluated so far in this update, by position: a field after them in the
	// update reads them (Word updates in document order).
	readonly results = new Map<number, string>()
	private sequences: Map<number, number> | undefined = undefined
	// Whether counting the sequences walked this story's document.
	private sequenceReached = false
	private readonly lists = new Map<DocxEditorSession, ListNumbers>()
	// Positions of `doc`'s paragraphs (outside locked blocks) by paragraph style id, in order: what STYLEREF
	// fields search, read once.
	private styled: Map<string, number[]> | undefined = undefined
	// The [from, to) of `doc` this update recomputes, when it recomputes a range of fields.
	private readonly scope: { readonly from: number; readonly to: number } | undefined
	// The marks of the body's note references by position, numbered once (null: numbering layout alone knows).
	private notes: ReadonlyMap<number, string> | null | undefined = undefined

	constructor(
		host: FieldHost,
		session: DocxEditorSession,
		now: number,
		doc: Node = session.state.doc,
		scope?: { readonly from: number; readonly to: number }
	) {
		this.host = host
		this.session = session
		this.doc = doc
		this.now = new Date(now)
		this.scope = scope
	}

	private docOf(session: DocxEditorSession): Node {
		return session === this.session ? this.doc : session.state.doc
	}

	private bookmark(name: string | undefined): DocxBookmark | undefined {
		if (name === undefined) return undefined

		const key = name.toLowerCase()
		const own = bookmarkIndex(this.doc, this.session.story.part).byName.get(key)

		if (own !== undefined) return own

		const body = this.host.body.session

		return body === this.session ? undefined : bookmarkIndex(body.state.doc, body.story.part).byName.get(key)
	}

	// The session whose document holds `bookmark` (this story's, else the body's).
	private holder(bookmark: DocxBookmark): DocxEditorSession {
		return bookmarkIndex(this.doc, this.session.story.part).list.includes(bookmark) ? this.session : this.host.body.session
	}

	private pageOf(session: DocxEditorSession, pos: number): FieldPage | undefined {
		const pages = this.host.pages
		const index = pages?.pageAt(session, pos)

		return index === undefined ? undefined : pages?.page(index)
	}

	// The new result of the field atom `node` at `pos`, or undefined when it keeps the one it has.
	result(node: Node, pos: number): string | undefined {
		const code = parseFieldCode(node.attrs["instruction"] as string)
		const pages = this.host.pages
		// The field's language, for a number written in words (\* CardText), as the page lays the page-number fields
		// out live (layout/content.ts computedField).
		const language = (): string | undefined => this.language(node, pos)?.latin

		switch (code.type) {
			case "PAGE": {
				const page = this.pageOf(this.session, pos)

				return page === undefined ? undefined : this.numberResult(page.number, code, page.numberText, language)
			}
			case "NUMPAGES":
				return pages === undefined || pages.count === 0 ? undefined : this.numberResult(pages.count, code, undefined, language)
			case "SECTIONPAGES": {
				const page = this.pageOf(this.session, pos)

				return page === undefined || pages === undefined
					? undefined
					: this.numberResult(pages.sectionPages(page.section), code, undefined, language)
			}
			case "SECTION": {
				const page = this.pageOf(this.session, pos)

				return page === undefined ? undefined : this.numberResult(page.section + 1, code, undefined, language)
			}
			case "DATE":
			case "TIME": {
				const lang = this.language(node, pos)

				return dateTimeResult(code, this.now, lang?.latin, lang?.eastAsia)
			}
			case "REF":
			case "PAGEREF":
				// \p writes Word's en-US words ("above", "on page"): a result stored in another language stays.
				if (hasSwitch(code, "p") && (node.attrs["result"] as string) !== "" && !englishLanguage(language())) return undefined

				return code.type === "REF" ? this.reference(code, pos) : this.pageReference(code, pos, language)
			case "SEQ":
				return this.sequence(code, pos, language)
			case "STYLEREF":
				return this.styleReference(code, pos)
			case "NOTEREF":
				return this.noteReference(code, pos)
			case "INDEX":
				return this.index(code, language)
			case "CITATION": {
				const sources = fieldSources(this.host.sources, node)

				return sources === undefined ? undefined : citationResult(node.attrs["instruction"] as string, sources)
			}
			case "BIBLIOGRAPHY": {
				const sources = fieldSources(this.host.sources, node)

				return sources === undefined ? undefined : bibliographyResult(sources, language(), this.session.context.strings.noSources)
			}
			case "MERGEFIELD":
				return mergeFieldResult(code, node.attrs["instruction"] as string, this.session.context)
			case "IF":
				return this.condition(node, pos)
			case "COMPARE":
				return this.comparison(node, pos)
			case "DOCPROPERTY":
				return this.documentProperty(code, node, pos)
			case "DOCVARIABLE":
				return this.variable(code)
			case "AUTHOR":
			case "TITLE":
			case "SUBJECT":
			case "KEYWORDS":
			case "COMMENTS":
			case "LASTSAVEDBY":
			case "REVNUM":
			case "CREATEDATE":
			case "SAVEDATE":
			case "PRINTDATE": {
				// With an argument (AUTHOR "name") Word sets the property: its result stays.
				const properties = this.host.properties

				if (properties === undefined || code.args.length > 0) return undefined

				return this.propertyResult(properties.core.get(CORE_FIELDS[code.type] ?? ""), code, node, pos)
			}
			case "TEMPLATE": {
				const properties = this.host.properties

				// \p: the template's full path, which the file does not hold.
				if (properties === undefined || hasSwitch(code, "p")) return undefined

				return this.propertyResult(properties.app.get("template"), code, node, pos)
			}
			case "FILENAME": {
				const name = this.session.context.fileName

				return name === undefined || hasSwitch(code, "p") ? undefined : caseFormat(name, code)
			}
			case "NUMWORDS":
			case "NUMCHARS": {
				const counts = this.host.counts

				if (counts === undefined) return undefined

				return this.numberResult(code.type === "NUMWORDS" ? counts.words : counts.charactersNoSpaces, code, undefined, language)
			}
			case "USERNAME":
			case "USERINITIALS": {
				const identity = this.session.context.identity
				const value = code.type === "USERNAME" ? identity.author : identity.initials

				return value === undefined || code.args.length > 0 ? undefined : caseFormat(value, code)
			}
			default:
				return code.type.startsWith("=") ? this.formula(node, pos) : undefined
		}
	}

	// A number result: a \# picture, else a \* number format (in the field's `language`, read only for one), else
	// `fallback` (the page's own format for pages); then its \* case switches, as layout shows page fields.
	private numberResult(value: number, code: FieldCode, fallback?: string, language?: () => string | undefined): string {
		const format = switchOf(code, "#")?.arg === undefined ? numberFormatOf(code) : undefined
		const text = format === undefined ? (fallback ?? String(value)) : numberText(value, format, language?.())

		return codedNumber(value, code, text, this.symbols().decimal)
	}

	// ---- formulas, conditions --------------------------------------------------------------------------

	private symbols(): FormulaSymbols {
		const settings = this.session.context.model.settings
		const decimal = settings.decimalSymbol === undefined || settings.decimalSymbol.length !== 1 ? "." : settings.decimalSymbol
		const list =
			settings.listSeparator !== undefined && settings.listSeparator.length === 1 && settings.listSeparator !== decimal
				? settings.listSeparator
				: decimal === ","
					? ";"
					: ","

		return { decimal, list }
	}

	// A formula (= expression, §17.16.3): its value under a \# picture or \* format, else with at most two decimal
	// places. An expression that cannot be read keeps the result it has (Word's syntax error for a field without
	// one); a division by zero or an undefined bookmark gives Word's error.
	private formula(node: Node, pos: number): string | undefined {
		const instruction = node.attrs["instruction"] as string
		const code = parseFieldCode(instruction)
		const symbols = this.symbols()
		const result = evaluateFormula(formulaExpression(instruction), this.formulaScope(pos, symbols), symbols)

		if (!result.ok) return result.error === "syntax" && (node.attrs["result"] as string) !== "" ? undefined : formulaErrorText(result)

		return this.numberResult(result.value, code, formulaText(result.value, symbols), () => this.language(node, pos)?.latin)
	}

	// What a formula at `pos` reads: the cells of the table holding it, and bookmarks.
	private formulaScope(pos: number, symbols: FormulaSymbols): FormulaScope {
		const doc = this.doc
		const $pos = doc.resolve(pos)
		let depth = $pos.depth

		while (depth > 0 && $pos.node(depth).type !== nodes.table_cell) depth--

		const bookmark = (name: string): number | undefined => {
			const found = this.bookmark(name)

			return found === undefined ? undefined : textNumber(this.bookmarkText(found), symbols)
		}

		if (depth < 2) return { direction: () => undefined, cells: () => undefined, bookmark }

		const table = $pos.node(depth - 2)
		const tablePos = $pos.before(depth - 2)
		const map = tableMap(table, this.session.story.part, this.session.context.store)
		const ownRow = $pos.index(depth - 2)
		const ownCell = $pos.index(depth - 1)
		const column = map.row(ownRow).starts[ownCell] ?? 0
		const number = (r: number, index: number): number => {
			const cell = map.cell(r, index)
			const at = map.cellPos(tablePos, r, index)

			return textNumber(rangeText(doc, at + 1, at + cell.nodeSize - 1, undefined, this.results), symbols)
		}

		return {
			bookmark,
			// Word adds the cells next to the field's up to the first that holds no number (a heading, a blank cell);
			// cells continuing a vertical merge are the merged cell's.
			direction: direction => {
				const out: number[] = []
				const vertical = direction === "ABOVE" || direction === "BELOW"
				const step = direction === "ABOVE" || direction === "LEFT" ? -1 : 1
				const end = vertical ? map.height : map.row(ownRow).starts.length

				for (let at = (vertical ? ownRow : ownCell) + step; at >= 0 && at < end; at += step) {
					const r = vertical ? at : ownRow
					const index = vertical ? map.cellAt(at, column) : at

					if (index < 0) break
					if (vertical && map.vMerge(r, index) === "continue") continue

					const value = number(r, index)

					if (Number.isNaN(value)) break

					out.push(value)
				}

				return out
			},
			cells: (range: CellRange) => {
				const out: number[] = []

				for (let r = range.top; r <= range.bottom && r < map.height; r++) {
					const count = map.row(r).starts.length

					for (let index = range.left; index <= range.right && index < count; index++) {
						if (r === ownRow && index === ownCell) continue

						const value = number(r, index)

						if (!Number.isNaN(value)) out.push(value)
					}
				}

				return out
			}
		}
	}

	// An IF or COMPARE operand: quoted text; a number; a bookmark's text; a formula; else a word. Its text (a bookmark's
	// own, a formula's value unless it may be a date or part number, else as written), and the number all of it is or
	// gives (never for quoted text).
	private operand(token: { readonly value: string; readonly quoted: boolean }, pos: number, symbols: FormulaSymbols): Operand {
		if (token.quoted) return { text: token.value, number: undefined }

		const plain = token.value.trim()
		// A number typed with a decimal point in a decimal comma document is still one; parentheses are a formula's.
		const literal = plain.startsWith("(") ? undefined : (wholeNumber(plain, symbols) ?? wholeNumber(plain, DEFAULT_SYMBOLS))

		if (literal !== undefined) return { text: token.value, number: literal }

		const bookmark = this.bookmark(plain)

		if (bookmark !== undefined) {
			const text = this.bookmarkText(bookmark)
			const number = wholeNumber(text, symbols)

			// A number's text is without the spaces beside it.
			return { text: number === undefined ? text : text.trim(), number }
		}

		const result = evaluateFormula(plain, this.formulaScope(pos, symbols), symbols)

		if (!result.ok) return { text: token.value, number: undefined }

		return { text: /^\d+(?:[-/.]\d+)+$/u.test(plain) ? token.value : String(result.value), number: result.value }
	}

	// The operands of an IF or COMPARE code: [left, operator, right, ...rest], an operator written without spaces
	// ("1>2") split off; undefined when there is no comparison.
	private comparisonOf(
		node: Node,
		pos: number
	): { readonly result: boolean; readonly rest: readonly { readonly value: string; readonly quoted: boolean }[] } | undefined {
		const tokens = fieldTokens(node.attrs["instruction"] as string).slice(1)
		let words: { value: string; quoted: boolean }[] = []

		for (const token of tokens) {
			if (token.switch) break

			words.push({ value: token.value, quoted: token.quoted })
		}

		const first = words[0]
		const second = words[1]

		if (first === undefined) return undefined

		if (second === undefined || second.quoted || !OPERATORS.has(second.value)) {
			const split = first.quoted ? null : COMPARISON.exec(first.value)

			if (split === null) return undefined

			words = [
				{ value: split[1] ?? "", quoted: false },
				{ value: split[2] ?? "", quoted: false },
				{ value: split[3] ?? "", quoted: false },
				...words.slice(1)
			]
		}

		const [left, operator, right] = words

		if (left === undefined || operator === undefined || right === undefined) return undefined

		const symbols = this.symbols()
		const a = this.operand(left, pos, symbols)
		const b = this.operand(right, pos, symbols)
		let result: boolean

		if (a.number !== undefined && b.number !== undefined) result = compareNumbers(a.number, operator.value, b.number)
		else {
			const x = a.text
			const y = b.text

			// = and <> match a quoted right operand's wildcards: ? one character, * any run.
			if ((operator.value === "=" || operator.value === "<>") && right.quoted && /[?*]/u.test(y)) {
				const matches = wildcardMatch(y, x)

				result = operator.value === "=" ? matches : !matches
			} else {
				result = compareNumbers(x < y ? -1 : x > y ? 1 : 0, operator.value, 0)
			}
		}

		return { result, rest: words.slice(3) }
	}

	// IF (§17.16.5.28): the text after the comparison it holds, else the text after that ("" when none).
	private condition(node: Node, pos: number): string | undefined {
		const compared = this.comparisonOf(node, pos)

		if (compared === undefined) return undefined

		const chosen = compared.rest[compared.result ? 0 : 1]?.value ?? ""

		return caseFormat(chosen, parseFieldCode(node.attrs["instruction"] as string))
	}

	// COMPARE (§17.16.5.11): 1 when the comparison holds, else 0.
	private comparison(node: Node, pos: number): string | undefined {
		const compared = this.comparisonOf(node, pos)

		return compared === undefined ? undefined : compared.result ? "1" : "0"
	}

	// ---- document properties ---------------------------------------------------------------------------

	// DOCPROPERTY (§17.16.5.18): a built-in property by Word's name, else a custom property; the statistics
	// (pages, words, characters) as they are now. An unknown name keeps the result it has.
	private documentProperty(code: FieldCode, node: Node, pos: number): string | undefined {
		const properties = this.host.properties
		const name = code.args[0]?.trim().toLowerCase()

		if (properties === undefined || name === undefined || name === "") return undefined

		const builtIn = BUILT_IN_PROPERTIES[name]

		if (builtIn !== undefined) {
			const [source, key] = builtIn

			if (source === "core") return this.propertyResult(properties.core.get(key), code, node, pos)
			if (source === "app") return this.propertyResult(properties.app.get(key), code, node, pos)

			if (key === "pages") {
				const count = this.host.pages?.count

				return count === undefined || count === 0
					? undefined
					: this.propertyResult({ kind: "number", value: count }, code, node, pos)
			}

			const counts = this.host.counts

			return counts === undefined
				? undefined
				: this.propertyResult({ kind: "number", value: counts[key as keyof FieldCounts] }, code, node, pos)
		}

		const custom = properties.custom.get(name)

		return custom === undefined ? undefined : this.propertyResult(custom, code, node, pos)
	}

	// A property's text: text as it is, numbers under \# or \*, dates under \@ (else the field language's short date
	// and time), yes or no as Word shows them ("Y", "N"). A property the file lacks shows as nothing, a date it
	// lacks keeps the result.
	private propertyResult(value: PropertyValue | undefined, code: FieldCode, node: Node, pos: number): string | undefined {
		const language = (): string | undefined => this.language(node, pos)?.latin

		if (value === undefined) return code.type === "CREATEDATE" || code.type === "SAVEDATE" || code.type === "PRINTDATE" ? undefined : ""

		switch (value.kind) {
			case "text": {
				const number = /^-?\d+$/u.test(value.text) ? Number(value.text) : Number.NaN

				return Number.isSafeInteger(number) && (switchOf(code, "#") !== undefined || numberFormatOf(code) !== undefined)
					? this.numberResult(number, code, undefined, language)
					: caseFormat(value.text, code)
			}
			case "number":
				return this.numberResult(value.value, code, undefined, language)
			case "bool":
				return caseFormat(value.value ? "Y" : "N", code)
			case "date": {
				const lang = this.language(node, pos)
				const picture =
					switchOf(code, "@")?.arg ??
					(lang?.latin === undefined || englishLanguage(lang.latin)
						? "M/d/yyyy h:mm:ss am/pm"
						: `${numericDatePicture(lang.latin)} ${shortTimePicture(lang.latin)}`)

				return caseFormat(datePicture(value.date, picture, lang?.latin, undefined, lang?.eastAsia), code)
			}
		}
	}

	// DOCVARIABLE (§17.16.5.19): a variable of the settings' w:docVars; one the document lacks keeps the result.
	private variable(code: FieldCode): string | undefined {
		const name = code.args[0]?.trim().toLowerCase()

		if (name === undefined || name === "") return undefined

		const value = documentVariables(this.session.context.model.settings.document).get(name)

		return value === undefined ? undefined : caseFormat(value, code)
	}

	// ---- note references -------------------------------------------------------------------------------

	// NOTEREF (§17.16.5.40): the mark of the footnote or endnote reference the bookmark holds, \p with "above" or
	// "below". Numbers that restart per section or page, or that a section formats its own way, are layout's:
	// those results stay, as does a reference with a custom mark (a host with noteMark gives the mark shown).
	private noteReference(code: FieldCode, pos: number): string | undefined {
		const bookmark = this.bookmark(code.args[0])

		if (bookmark === undefined) return MISSING_BOOKMARK

		const body = this.host.body.session

		if (this.holder(bookmark) !== body) return undefined

		const doc = this.docOf(body)
		let at = -1

		doc.nodesBetween(Math.max(0, bookmark.from), Math.min(bookmark.to, doc.content.size), (node, nodePos) => {
			if (at >= 0 || nodeHidden(node, RevisionView.Final)) return false
			if (node.type === nodes.note_ref) at = nodePos

			return !node.isLeaf
		})

		const mark = at < 0 ? undefined : (this.noteMarks()?.get(at) ?? this.host.noteMark?.(at))

		if (mark === undefined || mark === "") return undefined

		const text = hasSwitch(code, "p") ? `${mark} ${this.relative(bookmark, pos)}` : mark

		return caseFormat(text, code)
	}

	// The marks of the body's note references in order (deleted ones and hidden text left out, whatever the view),
	// numbered as the document's settings say; null when a section restarts or formats them otherwise.
	private noteMarks(): ReadonlyMap<number, string> | null {
		if (this.notes !== undefined) return this.notes

		const body = this.host.body.session
		const context = body.context
		const numbering = new NoteNumbering(context.model)
		const part = body.story.part
		const settings = [numbering.documentFootnotes, numbering.documentEndnotes]
		let numbered = settings.every(setting => setting.restart === "continuous")

		for (const section of context.model.sections) {
			if (!numbered || section.sectPr < 0) continue

			const props = context.store.section(part.document, section.sectPr)

			for (const notes of [props.footnotes, props.endnotes])
				if (notes?.numFormat !== undefined || notes?.numStart !== undefined || (notes?.numRestart ?? "continuous") !== "continuous")
					numbered = false
		}

		if (!numbered) {
			this.notes = null

			return null
		}

		const counts = [0, 0]
		const out = new Map<number, string>()
		const reader = part.reader
		const customMark = (item: number): boolean => {
			const value = item >= 0 && item < part.count ? reader.attr(part.node(item), Ns.W, "customMarkFollows") : undefined

			return value === "1" || value === "true" || value === "on"
		}
		const next = (endnote: boolean): string => {
			const kind = endnote ? 1 : 0
			const setting = settings[kind] ?? numbering.documentFootnotes

			return numberText(setting.start + (counts[kind] = (counts[kind] ?? 0) + 1) - 1, setting.format)
		}

		const { store, resolver } = context
		const formats = body.formats

		this.docOf(body).descendants((node, nodePos, parent) => {
			if (nodeHidden(node, RevisionView.Final)) return false

			if (node.type === nodes.note_ref) {
				if (parent !== null && markVanishes(formats.resolvedRun(formats.paragraph(parent), node.marks), false)) return false

				const src = node.attrs["src"] as number

				if (node.attrs["custom"] !== true && !(src !== NO_SOURCE && customMark(src)))
					out.set(nodePos, next(node.attrs["kind"] === "endnote"))

				return false
			}

			// References kept in a locked block's bytes count where they are.
			if (node.type === nodes.locked_block) {
				const first = node.attrs["src"] as number

				if (first >= 0 && first < part.count) {
					let format = resolver.paragraph(EMPTY_PARAGRAPH)

					for (let item = first; item < part.end(first); item++) {
						const kind = part.kinds[item]
						const row = part.aux[item] ?? -1

						if (kind === Item.Paragraph)
							format = resolver.paragraph(store.paragraphLook(part.document, part.paragraphs.pPr[row] ?? -1))

						if (
							part.hidden(item, RevisionView.Final) ||
							(kind === Item.Run &&
								markVanishes(resolver.run(format, store.runLook(part.document, part.runs.rPr[row] ?? -1)), false))
						) {
							item = part.end(item) - 1

							continue
						}

						if ((kind === Item.FootnoteReference || kind === Item.EndnoteReference) && !customMark(item))
							next(kind === Item.EndnoteReference)
					}
				}

				return false
			}

			return !node.isLeaf
		})
		this.notes = out

		return out
	}

	// The list number of the paragraph a bookmark starts in (see reference), "" when it has none.
	private paragraphNumber(code: FieldCode, context: "none" | "full" | "relative", bookmark: DocxBookmark, pos: number): string {
		const holder = this.holder(bookmark)
		const lists = this.listsOf(holder)
		const target = lists.at(paragraphAt(this.docOf(holder), bookmark.from))

		if (target === undefined || target.bullet) return ""

		const numbering = holder.context.numbering as Numbering
		const segments: NumberSegment[] = []
		const covered = new Set<number>([target.ilvl])
		const own = levelSegments(numbering, target, target.ilvl)

		for (const segment of own) covered.add(segment.level)

		// Higher levels the level's own text leaves out, nearest last: each with its own text.
		if (context !== "none")
			for (let level = target.ilvl - 1; level >= 0; level--) {
				if (covered.has(level)) continue

				const outer = levelSegments(numbering, target, level)

				for (const segment of outer) covered.add(segment.level)

				spliceAll(segments, 0, 0, outer)
			}

		appendAll(segments, own)

		// Relative: the leading levels the REF's own paragraph shares, when it is numbered in the same list.
		if (context === "relative") {
			const own = holder === this.session ? lists.at(paragraphAt(this.doc, pos)) : undefined
			const here = own?.abstractId === target.abstractId ? own : undefined

			while (
				here !== undefined &&
				segments.length > 1 &&
				(segments[0]?.level ?? 0) < target.ilvl &&
				here.values[segments[0]?.level ?? 0] === target.values[segments[0]?.level ?? 0]
			)
				segments.shift()
		}

		const separator = switchOf(code, "d")?.arg
		const plain = hasSwitch(code, "t")
		let out = ""

		for (const [index, segment] of segments.entries()) {
			const last = index === segments.length - 1
			const lead = plain ? delimiters(segment.lead) : segment.lead
			const after = separator !== undefined && !last ? separator : plain ? delimiters(segment.after) : segment.after

			out += (index === 0 ? lead : "") + segment.number + after
		}

		return out.replace(/[.\s]+$/u, "")
	}

	private listsOf(session: DocxEditorSession): ListNumbers {
		let lists = this.lists.get(session)

		if (lists === undefined) {
			lists = new ListNumbers(session, this.docOf(session))
			this.lists.set(session, lists)
		}

		return lists
	}

	private holdsListNumbers(bookmark: DocxBookmark): boolean {
		const doc = this.docOf(this.holder(bookmark))
		let found = false

		doc.nodesBetween(Math.max(0, bookmark.from), Math.min(bookmark.to, doc.content.size), node => {
			if (node.type === nodes.field && LIST_NUMBERS.has(node.attrs["type"] as string)) found = true

			return !found && !node.isLeaf
		})

		return found
	}

	// The bookmarked text, locked blocks it starts, ends or runs through read from their bytes.
	private bookmarkText(bookmark: DocxBookmark): string {
		const holder = this.holder(bookmark)
		const doc = this.docOf(holder)
		const locked = (place: string | undefined, pos: number): Node | null =>
			place === "kept" && pos >= 0 && pos < doc.content.size && doc.nodeAt(pos)?.type === nodes.locked_block ? doc.nodeAt(pos) : null
		const first = locked(bookmark.start, bookmark.startPos)
		const last = locked(bookmark.end, bookmark.endPos)
		const from = first === null ? bookmark.from : bookmark.startPos
		const to = last === null ? bookmark.to : bookmark.endPos + last.nodeSize

		if (holder === this.session) this.sequencesAhead(from, to)

		return rangeText(
			doc,
			from,
			to,
			{ part: holder.story.part, start: bookmark.startItem, end: bookmark.endItem },
			holder === this.session ? this.results : undefined
		)
	}

	// Records in `results` the SEQ fields of [from, to) this update recomputes but has yet to reach: a reference
	// before a caption reads the caption's new number (the numbers are counted once for the whole story).
	private sequencesAhead(from: number, to: number): void {
		const scope = this.scope

		if (scope === undefined) return

		this.doc.nodesBetween(Math.max(from, scope.from), Math.min(to, scope.to, this.doc.content.size), (node, pos) => {
			if (node.type !== nodes.field) return !node.isLeaf
			if (pos < scope.from || this.results.has(pos) || deleted(node.marks) || !updatableField(this.session, node)) return false

			const code = parseFieldCode(node.attrs["instruction"] as string)
			const result = code.type === "SEQ" ? this.sequence(code, pos, () => this.language(node, pos)?.latin) : undefined

			if (result !== undefined) this.results.set(pos, result)

			return false
		})
	}

	// The language of a field atom's runs (w:lang, its Latin script value; a field of the file's, its first run's),
	// if any.
	private language(node: Node, pos: number): { readonly latin: string | undefined; readonly eastAsia: string | undefined } | undefined {
		const $pos = this.doc.resolve(pos)

		if ($pos.parent.type !== nodes.paragraph) return undefined

		const session = this.session
		const part = session.story.part
		const own = node.attrs["src"] as number
		let props = session.formats.runProps(node.marks)

		if (own !== NO_SOURCE && own >= 0 && own < part.count) {
			let run = own

			while (run < part.end(own) && part.kinds[run] !== Item.Run) run++

			const rPr = run < part.end(own) ? (part.runs.rPr[part.aux[run] ?? -1] ?? -1) : -1

			if (rPr >= 0) props = session.context.store.run(part.document, rPr)
		}

		const lang = session.context.resolver.run(session.formats.paragraph($pos.parent), props).lang

		return { latin: lang.latin ?? undefined, eastAsia: lang.eastAsia ?? undefined }
	}

	// "above" or "below": where a bookmark is from `pos` (§17.16.5.51 \p).
	private relative(bookmark: DocxBookmark, pos: number): string {
		return this.holder(bookmark) !== this.session || bookmark.from <= pos ? "above" : "below"
	}

	// REF (§17.16.5.51, MS-OI29500 2.1.495): the bookmarked text, or the list number of its paragraph without
	// trailing periods: \n as drawn (its level's text), \w in full context (the higher levels its text leaves out
	// before it), \r relative to the REF's own place in the list (the higher levels both share left out); \t keeps
	// only numbers and delimiters, \d replaces the delimiters between numbers, \p adds "above"/"below".
	private reference(code: FieldCode, pos: number): string | undefined {
		const bookmark = this.bookmark(code.args[0])

		if (bookmark === undefined) return MISSING_REFERENCE

		const context = hasSwitch(code, "w") ? "full" : hasSwitch(code, "r") ? "relative" : hasSwitch(code, "n") ? "none" : undefined
		const numbered = context !== undefined
		let text: string

		if (context !== undefined) text = this.paragraphNumber(code, context, bookmark, pos)
		else {
			// A list number field there (LISTNUM, AUTONUM) is drawn by Word from its list, which this editor does not
			// count: the result Word stored stays.
			if (this.holdsListNumbers(bookmark)) return undefined
			// Its text would hold this field's own result (\p shows the position alone).
			if (!hasSwitch(code, "p") && this.holder(bookmark) === this.session && bookmark.from <= pos && pos < bookmark.to)
				return SELF_REFERENCE

			text = this.bookmarkText(bookmark)
		}

		if (hasSwitch(code, "p")) text = numbered ? `${text} ${this.relative(bookmark, pos)}` : this.relative(bookmark, pos)

		return caseFormat(text, code)
	}

	// STYLEREF in the body (§17.16.5.59): the text of the nearest paragraph in the paragraph style before the field,
	// else of the first after it. In a header or footer layout shows each page's own; list numbers (\n, \r, \w, and
	// \s, which captions with a chapter number use), positions (\p) and character styles keep the stored result, as
	// does a style the document lacks.
	private styleReference(code: FieldCode, pos: number): string | undefined {
		const name = code.args[0]?.trim()

		if (this.session !== this.host.body.session || name === undefined || name === "") return undefined
		if (["n", "r", "w", "s", "p"].some(name => hasSwitch(code, name))) return undefined

		const resolver = this.session.context.resolver
		const style = resolver.styles.byName(styleRefKey(name))

		if (style?.type !== "paragraph") return undefined

		const positions = this.styledParagraphs().get(style.id)

		if (positions === undefined) return undefined

		let low = 0
		let high = positions.length

		while (low < high) {
			const middle = (low + high) >>> 1

			if ((positions[middle] ?? 0) < pos) low = middle + 1
			else high = middle
		}

		const at = positions[low > 0 ? low - 1 : 0]
		const found = at === undefined ? null : this.doc.nodeAt(at)

		if (at === undefined || found === null) return undefined

		const text = rangeText(this.doc, at + 1, at + found.nodeSize - 1, undefined, this.results)

		return caseFormat(text.replace(/[\t\n]/g, " ").trim(), code)
	}

	private styledParagraphs(): ReadonlyMap<string, readonly number[]> {
		if (this.styled !== undefined) return this.styled

		const resolver = this.session.context.resolver
		const styled = new Map<string, number[]>()

		this.doc.descendants((node, at) => {
			if (node.type !== nodes.paragraph) return node.type !== nodes.locked_block

			const id = resolver.paragraphStyle((node.attrs["styleId"] as string | null) ?? undefined)?.id

			if (id !== undefined) {
				const positions = styled.get(id)

				if (positions === undefined) styled.set(id, [at])
				else positions.push(at)
			}

			return false
		})
		this.styled = styled

		return styled
	}

	// INDEX in the body (indexes.ts): its XE entries with the pages they are on.
	private index(code: FieldCode, language: () => string | undefined): string | undefined {
		const pages = this.host.pages

		if (this.session !== this.host.body.session || pages === undefined) return undefined

		return indexResult(
			code,
			this.doc,
			at => {
				const index = pages.pageAt(this.session, at)
				const page = index === undefined ? undefined : pages.page(index)

				return index === undefined || page === undefined ? undefined : { index, text: page.numberText }
			},
			language(),
			this.session.context.strings.noIndexEntries
		)
	}

	// PAGEREF (§17.16.5.43): the page number of the bookmark's start in its section's format (or a \* format);
	// \p "on page N", or "above"/"below" on the same page.
	private pageReference(code: FieldCode, pos: number, language: () => string | undefined): string | undefined {
		const bookmark = this.bookmark(code.args[0])

		if (bookmark === undefined) return MISSING_BOOKMARK

		const target = this.pageOf(this.holder(bookmark), bookmark.from)

		if (target === undefined) return undefined

		const text = this.numberResult(target.number, code, target.numberText, language)

		if (!hasSwitch(code, "p")) return text

		const here = this.host.pages?.pageAt(this.session, pos)
		const there = this.host.pages?.pageAt(this.holder(bookmark), bookmark.from)

		return here !== undefined && here === there ? this.relative(bookmark, pos) : `on page ${text}`
	}

	// SEQ (§17.16.5.56): the fields of the story in document order, each identifier counted on its own; \c
	// repeats the last number, \r n restarts at n, \s n restarts after each heading of level n or above,
	// \h hides the result. One naming a bookmark (SEQ Figure Chart) shows the number of the field nearest it
	// (MS-OI29500 2.1.500) and is not counted.
	private sequence(code: FieldCode, pos: number, language: () => string | undefined): string | undefined {
		const value = this.sequenceValues().get(pos)

		if (value === undefined) return undefined
		if (hasSwitch(code, "h") && generalSwitches(code).length === 0) return ""

		return this.numberResult(value, code, undefined, language)
	}

	// The document's text box stories under each story (by item) and the sessions editing them; undefined when
	// it has none.
	private textboxes(): TextboxIndex | undefined {
		const byParent = new Map<number, { item: number; story: Story }[]>()

		for (const story of this.session.context.model.stories) {
			if (story.kind !== "textbox" || story.parent < 0) continue

			let list = byParent.get(story.parent)

			if (list === undefined) {
				list = []
				byParent.set(story.parent, list)
			}

			list.push({ item: story.item, story })
		}

		if (byParent.size === 0) return undefined

		for (const list of byParent.values()) list.sort((a, b) => a.item - b.item)

		const sessions = new Map<number, DocxEditorSession>()

		for (const session of this.host.sessions)
			if (session.story.story.kind === "textbox") sessions.set(session.story.story.index, session)

		return { byParent, sessions }
	}

	// The body's session when this story is the body or a text box anchored in it (one sequence runs through
	// both), else this story's own.
	private sequenceRoot(): DocxEditorSession {
		const body = this.host.body.session
		const story = this.session.story.story

		if (this.session === body || story.kind !== "textbox") return this.session

		const stories = this.session.context.model.stories
		const bodyStory = body.story.story
		let at = story

		for (let depth = 0; at.kind === "textbox" && at.parent >= 0 && depth < stories.length; depth++) {
			const parent = stories[at.parent]

			if (parent === undefined || parent.part !== at.part) return this.session

			at = parent
		}

		return at.index === bodyStory.index && at.part === bodyStory.part ? body : this.session
	}

	// The SEQ fields of `session`'s document in order, the text boxes of its drawings at their anchors (`anchor`:
	// the root document's position they count at, -1 for the root itself); `own` is set for this story's fields.
	private collectSequences(
		session: DocxEditorSession,
		doc: Node,
		anchor: number,
		boxes: TextboxIndex | undefined,
		out: SequenceEntry[]
	): void {
		const part = session.story.part
		const kept = keptSequences(part)
		const own = session === this.session
		const children = boxes?.byParent.get(session.story.story.index)

		if (own) this.sequenceReached = true

		doc.descendants((node, pos) => {
			if (node.type === nodes.field) {
				const code = parseFieldCode(node.attrs["instruction"] as string)

				if (code.type === "SEQ" && !deleted(node.marks)) out.push({ pos: anchor < 0 ? pos : anchor, code, own: own ? pos : -1 })

				return false
			}

			// Fields kept in a locked block's bytes (its text boxes' too) count where the block is; their results stay.
			if (node.type === nodes.locked_block && kept.length > 0 && !deleted(node.marks)) {
				const first = node.attrs["src"] as number

				if (first >= 0 && first < part.count) pushKept(kept, first, part.end(first), anchor < 0 ? pos : anchor, out)

				return false
			}

			if (node.type === nodes.drawing && children !== undefined && boxes !== undefined && !deleted(node.marks)) {
				const first = node.attrs["src"] as number

				if (first < 0 || first >= part.count) return false

				const last = part.end(first)
				const at = anchor < 0 ? pos : anchor

				for (let k = lowerBound(children, first); k < children.length && (children[k]?.item ?? 0) < last; k++) {
					const story = (children[k] as { story: Story }).story
					const edited = boxes.sessions.get(story.index)

					if (edited !== undefined) this.collectSequences(edited, this.docOf(edited), at, boxes, out)
					else if (kept.length > 0) pushKept(kept, story.item, part.end(story.item), at, out)
				}

				return false
			}

			return !node.isLeaf
		})
	}

	private sequenceValues(): Map<number, number> {
		if (this.sequences !== undefined) return this.sequences

		const values = new Map<number, number>()
		const counters = new Map<string, number>()
		let root = this.sequenceRoot()
		const resets = new Map<string, number>()
		let fields: SequenceEntry[] = []

		this.sequenceReached = false
		this.collectSequences(root, this.docOf(root), -1, root === this.host.body.session ? this.textboxes() : undefined, fields)

		// A text box the body no longer reaches (its drawing gone) numbers on its own.
		if (!this.sequenceReached) {
			root = this.session
			fields = []
			this.collectSequences(root, this.doc, -1, undefined, fields)
		}

		const doc = this.docOf(root)

		for (const { code } of fields) {
			if (code.args.length > 1) continue

			const level = Number(switchOf(code, "s")?.arg)
			const id = (code.args[0] ?? "").toLowerCase()

			if (Number.isInteger(level) && level >= 1 && level <= 9) resets.set(id, Math.max(resets.get(id) ?? 0, level))
		}

		// Headings restarting a sequence, by position: only looked for when a \s asks.
		const headings: { pos: number; level: number }[] = []

		if (resets.size > 0) {
			const levelOf = outlineLevels(root)

			doc.descendants((node, pos) => {
				if (node.type !== nodes.paragraph) return node.type !== nodes.locked_block

				const level = levelOf(node)

				if (level !== undefined) headings.push({ pos, level })

				return false
			})
		}

		let heading = 0
		const lastHeading = new Map<string, number>()
		const counted = new Map<string, { readonly pos: number; readonly value: number }[]>()

		for (const { pos, code, own } of fields) {
			if (code.args.length > 1) continue

			const id = (code.args[0] ?? "").toLowerCase()

			while (heading < headings.length && (headings[heading]?.pos ?? 0) < pos) {
				const level = headings[heading]?.level ?? 9

				for (const [seq, reset] of resets) if (level <= reset - 1) lastHeading.set(seq, (lastHeading.get(seq) ?? 0) + 1)

				heading++
			}

			const resetAt = `${id}\u0000${String(lastHeading.get(id) ?? 0)}`
			let counter = counters.get(resetAt) ?? 0
			const restart = Number(switchOf(code, "r")?.arg)

			if (Number.isInteger(restart) && switchOf(code, "r") !== undefined) counter = restart
			else if (!hasSwitch(code, "c")) counter++

			counters.set(resetAt, counter)

			if (own >= 0) values.set(own, counter)

			const list = counted.get(id)

			if (list === undefined) counted.set(id, [{ pos, value: counter }])
			else list.push({ pos, value: counter })
		}

		// Then the ones naming a bookmark, which may be before the field it is at. One that cannot be told (no such
		// bookmark, or one in another story) keeps its result.
		for (const { code, own } of fields) {
			if (own < 0 || code.args.length < 2) continue

			const bookmark = this.bookmark(code.args[1])

			if (bookmark === undefined || this.holder(bookmark) !== root) continue

			const value = nearestValue(counted.get((code.args[0] ?? "").toLowerCase()) ?? [], bookmark)

			if (value !== undefined) values.set(own, value)
		}

		this.sequences = values

		return values
	}
}

// ---- formulas, conditions, variables ----------------------------------------------------------------------

// An operand of a comparison: its text, and its value when it is a number.
interface Operand {
	readonly text: string
	readonly number: number | undefined
}

// Longer text is no number anyone wrote.
const MAX_NUMBER_LENGTH = 64

// A number by decimal symbol: its sign, digits (grouped by three or not at all) and decimals. Many languages with a
// decimal comma group with a (no-break) space.
const NUMBERS = new Map<string, RegExp>()

function numberPattern(decimal: string): RegExp {
	let pattern = NUMBERS.get(decimal)

	if (pattern === undefined) {
		const [point, group] = [decimal, separatorsOf(decimal).group].map(char => char.replace(/[.*+?^${}()|[\]\\]/u, "\\$&"))
		const spaced = decimal === "," ? "|\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+" : ""

		pattern = new RegExp(`^([-+−]?)\\s*((?:\\d{1,3}(?:${group}\\d{3})+${spaced}|\\d+)(?:${point}\\d*)?|${point}\\d+)$`, "u")
		NUMBERS.set(decimal, pattern)
	}

	return pattern
}

// The number the whole of `text` is, with a currency symbol before or after it, or in parentheses for a negative
// amount; undefined for text that only holds one ("Item 5") or is something else (a date, a part number).
function wholeNumber(text: string, symbols: FormulaSymbols): number | undefined {
	const trimmed = text.trim()

	if (trimmed.length > MAX_NUMBER_LENGTH) return undefined

	const accounting = /^\((.*)\)$/su.exec(trimmed)?.[1]?.trim()
	const match = numberPattern(symbols.decimal).exec((accounting ?? trimmed).replace(/^([-+−]?)\s*\p{Sc}|\s*\p{Sc}$/u, "$1"))

	if (match === null || (accounting !== undefined && match[1] !== "")) return undefined

	const value = Number(
		(match[2] ?? "").split(separatorsOf(symbols.decimal).group).join("").replace(/\s/gu, "").replace(symbols.decimal, ".")
	)

	return accounting !== undefined || match[1] === "-" || match[1] === "−" ? -value : value
}

// A formula field's expression: its code after the "=", up to its first switch.
export function formulaExpression(instruction: string): string {
	const text = instruction.replace(/^\s*=/u, "")
	const end = text.indexOf("\\")

	return end < 0 ? text : text.slice(0, end)
}

// Whether text wholly matches a comparison's wildcard pattern (? one character, * any run), by code point.
// Linear two-pointer glob with star backtracking: O(n·m) worst case, unlike a backtracking RegExp.
function wildcardMatch(pattern: string, text: string): boolean {
	const p = Array.from(pattern)
	const t = Array.from(text)
	let i = 0
	let j = 0
	let star = -1
	let mark = 0

	while (i < t.length) {
		const char = p[j]

		if (char !== undefined && char !== "*" && (char === "?" || char === t[i])) {
			i++
			j++
		} else if (char === "*") {
			star = j
			mark = i
			j++
		} else if (star >= 0) {
			j = star + 1
			mark++
			i = mark
		} else {
			return false
		}
	}

	while (p[j] === "*") j++

	return j === p.length
}

const VARIABLES = new WeakMap<object, ReadonlyMap<string, string>>()
const NO_VARIABLES: ReadonlyMap<string, string> = new Map()

// The document variables of a settings part (w:docVars, §17.15.1.32), by lower-case name, read once.
function documentVariables(document: XmlDocument | undefined): ReadonlyMap<string, string> {
	if (document === undefined) return NO_VARIABLES

	let found = VARIABLES.get(document)

	if (found === undefined) {
		const reader = partReader(document)
		const out = new Map<string, string>()
		const root = document.documentElement()
		const variables = root < 0 ? -1 : reader.child(root, Ns.W, "docVars")

		if (variables >= 0)
			for (let child = document.firstChildElement(variables); child >= 0; child = document.nextSiblingElement(child)) {
				const name = reader.attr(child, Ns.W, "name")?.toLowerCase()
				const value = reader.attr(child, Ns.W, "val")

				if (name !== undefined && value !== undefined && !out.has(name)) out.set(name, value)
			}

		found = out
		VARIABLES.set(document, found)
	}

	return found
}

// ---- list numbers ----------------------------------------------------------------------------------------

interface ListEntry {
	readonly pos: number
	readonly numId: number
	readonly ilvl: number
	readonly abstractId: number
	// The counter of each level up to its own as its paragraph was numbered (a level not counted yet: its start).
	readonly values: readonly number[]
	readonly bullet: boolean
	// The language of its marker's run (NumberingCounters.next), which its numbers are written in.
	readonly language: string | undefined
}

// The numbered paragraphs of a story's document (outside locked blocks), counted once per update as layout
// counts them.
class ListNumbers {
	private readonly byPos = new Map<number, ListEntry>()

	constructor(session: DocxEditorSession, doc: Node) {
		const numbering = session.context.numbering

		if (numbering === undefined) return

		const counters = new NumberingCounters(numbering)
		const formats = session.formats
		const resolver = session.context.resolver
		// Per abstract definition, the last value of each level and whether it counted since a higher one did.
		const state = new Map<number, { values: number[]; active: boolean[] }>()

		doc.descendants((node, pos) => {
			if (!node.isTextblock) return node.type !== nodes.locked_block && !node.isInline
			if (node.type !== nodes.paragraph) return false

			const format = formats.paragraph(node)
			const ref = format.props.numbering

			if (ref === undefined || ref.numId <= 0) return false

			const language = resolver.listMarker(format)?.lang.latin
			const marker = counters.next(ref.numId, ref.ilvl, language)
			const effective = numbering.level(ref.numId, ref.ilvl)

			if (marker === undefined || effective === undefined) return false

			let levels = state.get(effective.abstractId)

			if (levels === undefined) {
				levels = { values: [], active: [] }
				state.set(effective.abstractId, levels)
			}

			levels.values[marker.ilvl] = marker.value
			levels.active[marker.ilvl] = true
			levels.active.fill(false, marker.ilvl + 1)

			const values: number[] = []

			for (let level = 0; level <= marker.ilvl; level++)
				values.push(levels.active[level] === true ? (levels.values[level] ?? 0) : (numbering.level(ref.numId, level)?.start ?? 0))

			const entry: ListEntry = {
				pos,
				numId: ref.numId,
				ilvl: marker.ilvl,
				abstractId: effective.abstractId,
				values,
				bullet: marker.bullet,
				language
			}

			this.byPos.set(pos, entry)

			return false
		})
	}

	at(pos: number): ListEntry | undefined {
		return this.byPos.get(pos)
	}
}

// The paragraph holding (or starting at) `pos` of `doc`: its position, or -1.
function paragraphAt(doc: Node, pos: number): number {
	const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)))

	if ($pos.parent.isTextblock) return $pos.before()

	return $pos.nodeAfter?.isTextblock === true ? $pos.pos : -1
}

// One number of a list number: the text before it (the level text's own, for the first), the number and the
// text up to the next number (or the end).
interface NumberSegment {
	readonly level: number
	readonly lead: string
	readonly number: string
	readonly after: string
}

// Level `level`'s text (w:lvlText) of the list `entry` is in, as segments with `entry`'s counters.
function levelSegments(numbering: Numbering, entry: ListEntry, level: number): NumberSegment[] {
	const definition = numbering.level(entry.numId, level)?.level
	const template = definition?.text ?? ""
	const out: { level: number; lead: string; number: string; after: string }[] = []
	let from = 0
	let lead = ""

	for (let at = template.indexOf("%"); at >= 0; at = template.indexOf("%", at + 1)) {
		const target = template.charCodeAt(at + 1) - 49

		if (target < 0 || target > 8) continue

		const text = template.slice(from, at)
		const previous = out[out.length - 1]

		if (previous === undefined) lead = text
		else previous.after = text

		from = at + 2

		if (target > level) continue

		const own = numbering.level(entry.numId, target)?.level
		let format = own?.format ?? "decimal"
		let customFormat = own?.customFormat

		if (definition?.legal === true && format !== "none" && format !== "bullet") {
			format = "decimal"
			customFormat = undefined
		}

		out.push({
			level: target,
			lead: out.length === 0 ? lead : "",
			number: formatNumber(entry.values[target] ?? 0, format, customFormat, entry.language ?? definition?.run.lang?.latin),
			after: ""
		})
		at = from - 1
	}

	const previous = out[out.length - 1]

	if (previous !== undefined) previous.after = template.slice(from)

	return out
}

// A SEQ field counted in an update: where it counts in the root document, its code, and its position in the
// story being updated (-1: another story's, or kept in a locked block).
interface SequenceEntry {
	readonly pos: number
	readonly code: FieldCode
	readonly own: number
}

// The value counted in `bookmark` (its first), else nearest it; undefined when there is none, or several where the
// nearest is (in one locked block, or in text boxes anchored together).
function nearestValue(counted: readonly { readonly pos: number; readonly value: number }[], bookmark: DocxBookmark): number | undefined {
	let nearest: { readonly pos: number; readonly value: number } | undefined
	let distance = Number.POSITIVE_INFINITY
	let several = false

	for (const entry of counted) {
		const away = Math.max(bookmark.from - entry.pos, entry.pos - bookmark.to, 0)

		if (away < distance) {
			nearest = entry
			distance = away
			several = false
		} else if (nearest?.pos === entry.pos && nearest.value !== entry.value) {
			several = true
		}
	}

	return several ? undefined : nearest?.value
}

// Text box stories by the story holding them (sorted by item), and the sessions editing them by story.
interface TextboxIndex {
	readonly byParent: ReadonlyMap<number, readonly { readonly item: number; readonly story: Story }[]>
	readonly sessions: ReadonlyMap<number, DocxEditorSession>
}

const KEPT_SEQUENCES = new WeakMap<StoryPart, readonly { readonly item: number; readonly code: FieldCode }[]>()

// The SEQ fields of a part (their first items, in order, deleted ones left out), read once per part.
function keptSequences(part: StoryPart): readonly { readonly item: number; readonly code: FieldCode }[] {
	let list = KEPT_SEQUENCES.get(part)

	if (list === undefined) {
		const out: { item: number; code: FieldCode }[] = []

		for (let field = 0; field < part.fields.count; field++) {
			const item = part.fields.begin[field] ?? -1

			if (item < 0 || part.fieldType(field) !== "SEQ" || part.hidden(item, RevisionView.Final)) continue

			out.push({ item, code: parseFieldCode(part.fieldInstruction(field)) })
		}

		list = out.sort((a, b) => a.item - b.item)
		KEPT_SEQUENCES.set(part, list)
	}

	return list
}

// Kept SEQ fields of items [first, last), counted at `pos` (their results stay).
function pushKept(
	kept: readonly { readonly item: number; readonly code: FieldCode }[],
	first: number,
	last: number,
	pos: number,
	out: SequenceEntry[]
): void {
	for (let k = lowerBound(kept, first); k < kept.length && (kept[k]?.item ?? 0) < last; k++)
		out.push({ pos, code: (kept[k] as { code: FieldCode }).code, own: -1 })
}

// The first index of `list` whose item is at or after `item`.
function lowerBound(list: readonly { readonly item: number }[], item: number): number {
	let low = 0
	let high = list.length

	while (low < high) {
		const middle = (low + high) >> 1

		if ((list[middle]?.item ?? 0) < item) low = middle + 1
		else high = middle
	}

	return low
}

// ---- the paged editor as a host ----------------------------------------------------------------------------

// What an update reads from a paged editor: the pages shown (call once layout settled), positions of the body
// and of the story being edited located on them, and the document's properties and statistics when read.
export function pagedFieldHost(
	editor: PagedEditor,
	extras: {
		readonly properties?: DocumentProperties | undefined
		readonly counts?: FieldCounts | undefined
		readonly sources?: BibliographySources | undefined
	} = {}
): FieldHost {
	let sections: Map<number, number> | undefined
	const geometryOf = (session: DocxEditorSession): PagedGeometry | undefined =>
		session === editor.body.session ? editor.body.geometry : session === editor.session ? editor.geometry : undefined

	return {
		body: editor.body,
		sessions: editor.sessions,
		...(extras.properties === undefined ? {} : { properties: extras.properties }),
		...(extras.counts === undefined ? {} : { counts: extras.counts }),
		...(extras.sources === undefined ? {} : { sources: extras.sources }),
		pages: {
			get count() {
				return editor.pageCount
			},
			page: index => editor.pageInfo(index),
			pageAt: (session, pos) => geometryOf(session)?.pageOf(pos),
			markerAt: (session, pos) => geometryOf(session)?.markerText(pos) ?? "",
			read: fn => editor.body.geometry.read(() => editor.geometry.read(fn)),
			sectionPages(section) {
				if (sections === undefined) {
					const counts = new Map<number, number>()

					for (let index = 0; index < editor.pageCount; index++) {
						const page = editor.pageInfo(index)

						if (page !== undefined) counts.set(page.section, (counts.get(page.section) ?? 0) + 1)
					}

					sections = counts
				}

				return sections.get(section) ?? 0
			}
		}
	}
}
