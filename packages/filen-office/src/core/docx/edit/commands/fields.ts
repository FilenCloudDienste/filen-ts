import {
	anchorArg,
	boolArg,
	choiceArg,
	field,
	hasControl,
	intArg,
	optional,
	stringArg,
	type DocxCommandInfo,
	type DocxCommandParser
} from "./base"

// Fields, bookmarks and tables of contents. Updates are explicit, as in Word (Update Field, F9, Update Table):
// they wait for layout (page numbers), so they run asynchronously.

export type FieldCommand =
	| { readonly type: "field.update" }
	| { readonly type: "field.updateAll" }
	// Unlink Fields: the fields of the selection (or the one at the caret) become their results as text.
	| { readonly type: "field.unlink" }
	| { readonly type: "toc.insert"; readonly levels: number; readonly hyperlinks: boolean }
	| { readonly type: "toc.update"; readonly pagesOnly: boolean }
	| { readonly type: "insert.pageNumber" }
	| { readonly type: "insert.pageCount" }
	// A Word date picture ("d MMMM yyyy"): a DATE field, or with `field` false the date as text (Word's Date and
	// Time without Update automatically).
	| { readonly type: "insert.date"; readonly format: string; readonly field?: boolean }
	// A field of FIELD_CATALOGUE by its code (` SEQ Figure \* ARABIC `, ` PAGEREF _Ref1 \h `). `caretLanguage`: a
	// DATE or TIME field's picture is the short date or time of the language at the caret instead (Word's Alt+Shift+D
	// and T), the code's own in English.
	| { readonly type: "insert.field"; readonly instruction: string; readonly caretLanguage?: boolean }
	| { readonly type: "bookmark.add"; readonly name: string }
	| { readonly type: "bookmark.delete"; readonly name: string }
	| { readonly type: "bookmark.rename"; readonly name: string; readonly to: string }
	// Insert Caption: a paragraph in the Caption style above or below the table, or the paragraph, at the caret:
	// the label (unless `excludeLabel`), a SEQ field numbering it and `text`; later captions of the label renumbered.
	| {
			readonly type: "caption.insert"
			readonly label: string
			readonly position: DocxCaptionPosition
			readonly format: DocxCaptionFormat
			readonly excludeLabel: boolean
			readonly text: string
	  }
	// Insert Table of Figures: a table of contents of the captions of a label (TOC \c).
	| { readonly type: "toc.insertFigures"; readonly label: string; readonly hyperlinks: boolean }
	// Insert Cross-reference: a REF, PAGEREF or NOTEREF field to a bookmark, or to a body paragraph (a heading, a
	// numbered item or a caption) or note reference through a hidden _Ref bookmark made around it.
	| {
			readonly type: "crossref.insert"
			readonly target: DocxCrossReferenceTarget
			readonly show: DocxCrossReferenceShow
			readonly hyperlink: boolean
			// "above" or "below" after the reference (\p).
			readonly position: boolean
	  }
	// Mark Entry: an XE field at the selection's end (`entry`, its `subentry`, page numbers bold or italic, or a
	// cross-reference `see` in place of the page number).
	| {
			readonly type: "index.mark"
			readonly entry: string
			readonly subentry?: string
			readonly see?: string
			readonly bold?: boolean
			readonly italic?: boolean
	  }
	// Insert Index: an INDEX field listing the document's XE entries with their pages.
	| { readonly type: "index.insert" }
	// Insert Citation: a CITATION field citing the source `tag` of the document's list, or `source` added to the list
	// first (its tag made as Word makes one); `pages` cited (\p).
	| { readonly type: "citation.insert"; readonly tag: string; readonly pages?: string }
	| { readonly type: "citation.insert"; readonly source: DocxNewSource; readonly pages?: string }
	// Insert Bibliography: a BIBLIOGRAPHY field listing the document's sources.
	| { readonly type: "bibliography.insert" }
	// Insert Merge Field: a MERGEFIELD showing «name» until a record is previewed.
	| { readonly type: "merge.insertField"; readonly name: string }
	// Select Recipients: a delimited text file's contents (its first row the field names) as the list records are
	// previewed from; "" lets go of the list.
	| { readonly type: "merge.recipients"; readonly text: string }
	// Preview Results: the merge fields show record `record` of the list (-1: their names again).
	| { readonly type: "merge.preview"; readonly record: number }

// The source types Create Source offers (a file's list may hold others).
export const DOCX_SOURCE_TYPES = [
	"Book",
	"BookSection",
	"JournalArticle",
	"ArticleInAPeriodical",
	"ConferenceProceedings",
	"Report",
	"InternetSite",
	"DocumentFromInternetSite",
	"Misc"
] as const

export type DocxSourceType = (typeof DOCX_SOURCE_TYPES)[number]

export interface DocxSourcePerson {
	readonly last: string
	readonly first?: string
	readonly middle?: string
}

// A source as Create Source makes one: persons or a corporate author, and the details its type lists.
export interface DocxNewSource {
	readonly type: DocxSourceType
	readonly authors: readonly DocxSourcePerson[]
	readonly corporate?: string
	readonly title?: string
	readonly year?: string
	readonly city?: string
	readonly publisher?: string
	// The journal, periodical, book, conference or web site the source is in.
	readonly container?: string
	readonly volume?: string
	readonly issue?: string
	readonly pages?: string
	readonly url?: string
}

export const SOURCE_TEXT_FIELDS = [
	"corporate",
	"title",
	"year",
	"city",
	"publisher",
	"container",
	"volume",
	"issue",
	"pages",
	"url"
] as const
export const MAX_SOURCE_AUTHORS = 64
// A source detail; a URL may be longer.
const SOURCE_TEXT_MAX = 255
const SOURCE_URL_MAX = 2048
// Characters a recipient list may hold.
export const MERGE_TEXT_MAX = 16 * 1024 * 1024
// A merge field name: Word's field names (letters and their marks, digits, underscores; spaces become underscores),
// 40 at most. A field of the recipient list may be named otherwise (its heading), up to MERGE_FIELD_NAME_MAX.
export const MERGE_FIELD_NAME = /^\p{L}[\p{L}\p{M}\p{N}_ ]{0,39}$/u
export const MERGE_FIELD_NAME_MAX = 255

export type DocxCaptionPosition = "above" | "below"
// The SEQ number formats Word's Caption Numbering offers (\* ARABIC, alphabetic, ALPHABETIC, roman, ROMAN).
export type DocxCaptionFormat = "ARABIC" | "alphabetic" | "ALPHABETIC" | "roman" | "ROMAN"

// What a cross-reference points to: a bookmark by name; a body paragraph by position (a caption's whole text,
// its label and number alone, or its text after them); a note reference by position.
export type DocxCrossReferenceTarget =
	| { readonly kind: "bookmark"; readonly name: string }
	| { readonly kind: "paragraph"; readonly pos: number }
	| { readonly kind: "caption"; readonly pos: number; readonly part: DocxCaptionPart }
	| { readonly kind: "note"; readonly pos: number }

export type DocxCaptionPart = "whole" | "label" | "text"

// Word's Insert reference to: the text, the paragraph number (relative, no context, full context), the page
// number, "above"/"below", a note's number (formatted as the note mark with `noteFormatted`).
export type DocxCrossReferenceShow =
	| "text"
	| "number"
	| "numberNoContext"
	| "numberFullContext"
	| "page"
	| "position"
	| "note"
	| "noteFormatted"

const document = { write: true, scope: "document", group: "field" } as const

export const FIELD_COMMANDS: readonly DocxCommandInfo<FieldCommand["type"]>[] = [
	{ type: "field.update", labelKey: "docx.field.update", icon: "field-update", shortcut: "F9", async: true, ...document },
	{ type: "field.updateAll", labelKey: "docx.field.updateAll", icon: "field-update-all", async: true, ...document },
	{ type: "field.unlink", labelKey: "docx.field.unlink", icon: "field-unlink", shortcut: "mod+shift+F9", ...document },
	{ type: "toc.insert", labelKey: "docx.toc.insert", icon: "toc", async: true, ...document },
	{ type: "toc.update", labelKey: "docx.toc.update", icon: "toc-update", async: true, ...document },
	// Alt+Shift+P; Word for Mac's Control+Shift+P (Option+Shift types a character there).
	{
		type: "insert.pageNumber",
		labelKey: "docx.insert.pageNumber",
		icon: "page-number",
		shortcut: "alt+shift+p",
		appleShortcut: "ctrl+shift+p",
		...document
	},
	{ type: "insert.pageCount", labelKey: "docx.insert.pageCount", icon: "page-count", ...document },
	{ type: "insert.date", labelKey: "docx.insert.date", icon: "date", input: "date", ...document },
	{ type: "insert.field", labelKey: "docx.insert.field", icon: "field", input: "text", ...document },
	{ type: "bookmark.add", labelKey: "docx.bookmark.add", icon: "bookmark", input: "text", ...document },
	{ type: "bookmark.delete", labelKey: "docx.bookmark.delete", icon: "bookmark-delete", input: "choice", ...document },
	{ type: "bookmark.rename", labelKey: "docx.bookmark.rename", icon: "bookmark-rename", input: "text", ...document },
	{ type: "caption.insert", labelKey: "docx.caption.insert", icon: "caption", input: "text", ...document },
	{ type: "toc.insertFigures", labelKey: "docx.toc.insertFigures", icon: "table-of-figures", input: "choice", async: true, ...document },
	{ type: "crossref.insert", labelKey: "docx.crossref.insert", icon: "cross-reference", input: "choice", ...document },
	{ type: "index.mark", labelKey: "docx.index.mark", icon: "index-mark", input: "text", ...document },
	{ type: "index.insert", labelKey: "docx.index.insert", icon: "index", async: true, ...document },
	{ type: "citation.insert", labelKey: "docx.citation.insert", icon: "citation", input: "choice", async: true, ...document },
	{ type: "bibliography.insert", labelKey: "docx.bibliography.insert", icon: "bibliography", async: true, ...document },
	{ type: "merge.insertField", labelKey: "docx.merge.insertField", icon: "merge-field", input: "choice", ...document },
	{ type: "merge.recipients", labelKey: "docx.merge.recipients", icon: "merge-recipients", input: "choice", ...document },
	{ type: "merge.preview", labelKey: "docx.merge.preview", icon: "merge-preview", input: "choice", ...document }
]

// The codes en-US Word's Alt+Shift+D and Alt+Shift+T insert (Control+Shift+D and T on a Mac); in another language
// the date is its short date and the time 24-hour (TIME_24_FIELD_CODE).
export const DATE_FIELD_CODE = ' DATE \\@ "M/d/yyyy" '
export const TIME_FIELD_CODE = ' TIME \\@ "h:mm am/pm" '
export const TIME_24_FIELD_CODE = ' TIME \\@ "HH:mm" '

// The fields insert.field makes (those an update computes), with an example code each for a picker.
export const FIELD_CATALOGUE: readonly { readonly type: string; readonly example: string }[] = [
	{ type: "PAGE", example: " PAGE \\* MERGEFORMAT " },
	{ type: "NUMPAGES", example: " NUMPAGES \\* MERGEFORMAT " },
	{ type: "SECTIONPAGES", example: " SECTIONPAGES \\* MERGEFORMAT " },
	{ type: "SECTION", example: " SECTION " },
	{ type: "DATE", example: DATE_FIELD_CODE },
	{ type: "TIME", example: TIME_FIELD_CODE },
	{ type: "REF", example: " REF _Ref1 \\h " },
	{ type: "PAGEREF", example: " PAGEREF _Ref1 \\h " },
	{ type: "SEQ", example: " SEQ Figure \\* ARABIC " },
	{ type: "STYLEREF", example: ' STYLEREF "Heading 1" ' },
	{ type: "NOTEREF", example: " NOTEREF _Ref1 \\h " },
	{ type: "=", example: ' = SUM(ABOVE) \\# "#,##0.00" ' },
	{ type: "IF", example: ' IF 1 = 1 "Yes" "No" ' },
	{ type: "COMPARE", example: " COMPARE 1 = 1 " },
	{ type: "DOCPROPERTY", example: " DOCPROPERTY Company " },
	{ type: "DOCVARIABLE", example: " DOCVARIABLE Name " },
	{ type: "AUTHOR", example: " AUTHOR " },
	{ type: "TITLE", example: " TITLE " },
	{ type: "SUBJECT", example: " SUBJECT " },
	{ type: "KEYWORDS", example: " KEYWORDS " },
	{ type: "COMMENTS", example: " COMMENTS " },
	{ type: "LASTSAVEDBY", example: " LASTSAVEDBY " },
	{ type: "REVNUM", example: " REVNUM " },
	{ type: "TEMPLATE", example: " TEMPLATE " },
	{ type: "CREATEDATE", example: ' CREATEDATE \\@ "M/d/yyyy" ' },
	{ type: "SAVEDATE", example: ' SAVEDATE \\@ "M/d/yyyy" ' },
	{ type: "PRINTDATE", example: ' PRINTDATE \\@ "M/d/yyyy" ' },
	{ type: "FILENAME", example: " FILENAME " },
	{ type: "NUMWORDS", example: " NUMWORDS " },
	{ type: "NUMCHARS", example: " NUMCHARS " },
	{ type: "USERNAME", example: " USERNAME " },
	{ type: "USERINITIALS", example: " USERINITIALS " },
	{ type: "INDEX", example: ' INDEX \\e ", " ' }
]

// A new bookmark's name, as Word takes one: a letter, then letters, their combining marks (the vowel signs and
// tone marks of Thai or Hindi), digits and underscores, 40 at most (hidden ones, starting with "_", are Word's
// own). Here, not with the bookmarks, so the command parsers stay free of the engine.
export const BOOKMARK_NAME = /^\p{L}[\p{L}\p{M}\p{N}_]{0,39}$/u
// A bookmark name the editor writes: Word's hidden ones included. One the file holds may be anything (anchorArg).
export const ANY_BOOKMARK_NAME = /^[\p{L}_][\p{L}\p{M}\p{N}_]{0,39}$/u
// An existing bookmark a cross-reference can name: its field code holds the name as one word, unquoted.
const REFERENCE_NAME = /^[^\s"\\]+$/
// A date picture: no quotes or backslashes (it is written inside a quoted switch argument).
const DATE_PICTURE = /^[\p{L}\p{N} .,:/\-']{1,64}$/u
// A field code: printable, at most what Word's field dialog takes.
const INSTRUCTION = /^\P{Cc}{1,255}$/u
const CATALOGUE_TYPES: ReadonlySet<string> = new Set(FIELD_CATALOGUE.map(entry => entry.type))
// A caption label: Word's built-in ones and those a user adds (letters and their marks, digits and spaces; its SEQ
// identifier has "_" for each space).
export const CAPTION_LABEL = /^\p{L}[\p{L}\p{M}\p{N} ]{0,38}[\p{L}\p{M}\p{N}]$|^\p{L}$/u
// Text of a caption or an index entry: printable, without the field code's quote and switch characters in entries.
const CAPTION_TEXT_MAX = 255
const INDEX_TEXT = /^[^"\\:]{1,255}$/u
const CAPTION_POSITIONS: ReadonlySet<string> = new Set(["above", "below"])
const CAPTION_FORMATS: ReadonlySet<string> = new Set(["ARABIC", "alphabetic", "ALPHABETIC", "roman", "ROMAN"])
const CAPTION_PARTS: ReadonlySet<string> = new Set(["whole", "label", "text"])
const PARAGRAPH_SHOWS: ReadonlySet<string> = new Set(["text", "number", "numberNoContext", "numberFullContext", "page", "position"])
const CAPTION_SHOWS: ReadonlySet<string> = new Set(["text", "page", "position"])
const NOTE_SHOWS: ReadonlySet<string> = new Set(["note", "noteFormatted", "page", "position"])

// The type of a field code (its first word, upper case).
export function fieldCodeType(instruction: string): string {
	return (/^\s*([^\s\\"]+)/.exec(instruction)?.[1] ?? "").toUpperCase()
}

// A code type as the catalogue names it: a formula's ("=2*3") is "=".
function catalogueType(type: string): string {
	return type.startsWith("=") ? "=" : type
}

export const parseFieldCommand: DocxCommandParser<FieldCommand> = (type, value): FieldCommand | undefined => {
	switch (type) {
		case "toc.insert": {
			const levels = intArg(value, "levels", 1, 9)
			const hyperlinks = boolArg(value, "hyperlinks")

			return levels === undefined || hyperlinks === undefined ? undefined : { type, levels, hyperlinks }
		}
		case "toc.update": {
			const pagesOnly = boolArg(value, "pagesOnly")

			return pagesOnly === undefined ? undefined : { type, pagesOnly }
		}
		case "insert.date": {
			const format = stringArg(value, "format", 64, 1)
			const field = optional(value, "field", boolArg)

			if (format === undefined || !DATE_PICTURE.test(format) || !field.ok) return undefined

			return field.value === undefined ? { type, format } : { type, format, field: field.value }
		}
		case "insert.field": {
			const instruction = stringArg(value, "instruction", 255, 1)
			const caretLanguage = optional(value, "caretLanguage", boolArg)

			if (
				instruction === undefined ||
				!caretLanguage.ok ||
				!INSTRUCTION.test(instruction) ||
				hasControl(instruction) ||
				!CATALOGUE_TYPES.has(catalogueType(fieldCodeType(instruction)))
			)
				return undefined

			return caretLanguage.value === undefined ? { type, instruction } : { type, instruction, caretLanguage: caretLanguage.value }
		}
		case "bookmark.add": {
			const name = stringArg(value, "name", 40, 1)

			return name === undefined || !BOOKMARK_NAME.test(name) ? undefined : { type, name }
		}
		case "bookmark.delete": {
			const name = anchorArg(value, "name")

			return name === undefined ? undefined : { type, name }
		}
		case "bookmark.rename": {
			const name = anchorArg(value, "name")
			const to = stringArg(value, "to", 40, 1)

			return name === undefined || to === undefined || !BOOKMARK_NAME.test(to) ? undefined : { type, name, to }
		}
		case "caption.insert": {
			const label = stringArg(value, "label", 40, 1)
			const position = choiceArg<DocxCaptionPosition>(value, "position", CAPTION_POSITIONS)
			const format = choiceArg<DocxCaptionFormat>(value, "format", CAPTION_FORMATS)
			const excludeLabel = boolArg(value, "excludeLabel")
			const text = stringArg(value, "text", CAPTION_TEXT_MAX)

			if (
				label === undefined ||
				!CAPTION_LABEL.test(label) ||
				position === undefined ||
				format === undefined ||
				excludeLabel === undefined ||
				text === undefined ||
				hasControl(text)
			)
				return undefined

			return { type, label, position, format, excludeLabel, text }
		}
		case "toc.insertFigures": {
			const label = stringArg(value, "label", 40, 1)
			const hyperlinks = boolArg(value, "hyperlinks")

			return label === undefined || !CAPTION_LABEL.test(label) || hyperlinks === undefined ? undefined : { type, label, hyperlinks }
		}
		case "crossref.insert": {
			const target = crossReferenceTarget(field(value, "target"))
			const show = stringArg(value, "show", 32)
			const hyperlink = boolArg(value, "hyperlink")
			const position = boolArg(value, "position")

			if (target === undefined || show === undefined || hyperlink === undefined || position === undefined) return undefined

			const shows = target.kind === "note" ? NOTE_SHOWS : target.kind === "caption" ? CAPTION_SHOWS : PARAGRAPH_SHOWS

			return shows.has(show) ? { type, target, show: show as DocxCrossReferenceShow, hyperlink, position } : undefined
		}
		case "index.mark": {
			const entry = stringArg(value, "entry", 255, 1)
			const subentry = optional(value, "subentry", (input, key) => stringArg(input, key, 255, 1))
			const see = optional(value, "see", (input, key) => stringArg(input, key, 255, 1))
			const bold = optional(value, "bold", boolArg)
			const italic = optional(value, "italic", boolArg)
			const texts = [entry, subentry.value, see.value].filter(text => text !== undefined)

			if (entry === undefined || !subentry.ok || !see.ok || !bold.ok || !italic.ok) return undefined
			if (texts.some(text => !INDEX_TEXT.test(text) || hasControl(text) || text.trim() === "")) return undefined

			return {
				type,
				entry,
				...(subentry.value === undefined ? {} : { subentry: subentry.value }),
				...(see.value === undefined ? {} : { see: see.value }),
				...(bold.value === undefined ? {} : { bold: bold.value }),
				...(italic.value === undefined ? {} : { italic: italic.value })
			}
		}
		case "citation.insert": {
			const pages = optional(value, "pages", (input, key) => stringArg(input, key, 32, 1))

			if (!pages.ok || (pages.value !== undefined && !sourceText(pages.value))) return undefined

			const extra = pages.value === undefined ? {} : { pages: pages.value }

			if (field(value, "source") !== undefined) {
				if (field(value, "tag") !== undefined) return undefined

				const source = newSource(field(value, "source"))

				return source === undefined ? undefined : { type, source, ...extra }
			}

			const tag = stringArg(value, "tag", SOURCE_TEXT_MAX, 1)

			return tag === undefined || !sourceText(tag) ? undefined : { type, tag, ...extra }
		}
		case "merge.insertField": {
			const name = stringArg(value, "name", MERGE_FIELD_NAME_MAX, 1)

			return name === undefined || !sourceText(name) ? undefined : { type, name }
		}
		case "merge.recipients": {
			const text = stringArg(value, "text", MERGE_TEXT_MAX)

			return text === undefined ? undefined : { type, text }
		}
		case "merge.preview": {
			const record = intArg(value, "record", -1, Number.MAX_SAFE_INTEGER)

			return record === undefined ? undefined : { type, record }
		}
		default:
			return { type }
	}
}

// Printable text with something in it.
function sourceText(text: string): boolean {
	return text.trim() !== "" && !hasControl(text)
}

const SOURCE_TYPE_SET: ReadonlySet<string> = new Set(DOCX_SOURCE_TYPES)

function sourcePerson(value: unknown): DocxSourcePerson | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined

	const last = stringArg(value, "last", SOURCE_TEXT_MAX, 1)
	const first = optional(value, "first", (input, key) => stringArg(input, key, SOURCE_TEXT_MAX, 1))
	const middle = optional(value, "middle", (input, key) => stringArg(input, key, SOURCE_TEXT_MAX, 1))

	if (last === undefined || !first.ok || !middle.ok) return undefined
	if ([last, first.value, middle.value].some(text => text !== undefined && !sourceText(text))) return undefined

	return {
		last,
		...(first.value === undefined ? {} : { first: first.value }),
		...(middle.value === undefined ? {} : { middle: middle.value })
	}
}

function newSource(value: unknown): DocxNewSource | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined

	const type = choiceArg<DocxSourceType>(value, "type", SOURCE_TYPE_SET)
	const people = field(value, "authors")

	if (type === undefined || !Array.isArray(people) || people.length > MAX_SOURCE_AUTHORS) return undefined

	const authors: DocxSourcePerson[] = []

	for (const item of people) {
		const person = sourcePerson(item)

		if (person === undefined) return undefined

		authors.push(person)
	}

	const texts: Partial<Record<(typeof SOURCE_TEXT_FIELDS)[number], string>> = {}

	for (const key of SOURCE_TEXT_FIELDS) {
		const text = optional(value, key, (input, name) => stringArg(input, name, key === "url" ? SOURCE_URL_MAX : SOURCE_TEXT_MAX, 1))

		if (!text.ok || (text.value !== undefined && !sourceText(text.value))) return undefined
		if (text.value !== undefined) texts[key] = text.value
	}

	// Something to cite it by.
	if (authors.length === 0 && texts.corporate === undefined && texts.title === undefined) return undefined
	if (authors.length > 0 && texts.corporate !== undefined) return undefined

	return { type, authors, ...texts }
}

function crossReferenceTarget(value: unknown): DocxCrossReferenceTarget | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined

	const kind = stringArg(value, "kind", 16)

	switch (kind) {
		case "bookmark": {
			const name = anchorArg(value, "name")

			return name === undefined || !REFERENCE_NAME.test(name) ? undefined : { kind, name }
		}
		case "paragraph":
		case "note": {
			const pos = intArg(value, "pos", 0, Number.MAX_SAFE_INTEGER)

			return pos === undefined ? undefined : { kind, pos }
		}
		case "caption": {
			const pos = intArg(value, "pos", 0, Number.MAX_SAFE_INTEGER)
			const part = choiceArg<DocxCaptionPart>(value, "part", CAPTION_PARTS)

			return pos === undefined || part === undefined ? undefined : { kind, pos, part }
		}
		default:
			return undefined
	}
}
