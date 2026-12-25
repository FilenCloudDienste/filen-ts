import { OpcError, ZipError } from "../../opc/errors"
import { escapeAttribute, escapeText, Namespaces, XmlError, type XmlDocument } from "../../xml/index"
import type { DocxEditContext } from "../edit/context"
import { DEFAULT_EDIT_STRINGS } from "../edit/strings"
import type { DocxSourcePerson } from "../edit/commands/fields"
import type { DocxPackage } from "../package"
import { fieldTokens } from "./code"

// Citations and bibliographies (ECMA-376 Part 1 §22.6 bibliography sources, §17.16.5.5 BIBLIOGRAPHY, §17.16.5.9
// CITATION): the sources of the document are the b:Sources custom XML item (Word's Current List), with the sources
// added in the editor after it. Results are formatted as Word's APA Sixth Edition style formats them (in-text
// "(Smith & Jones, 2020, p. 4)", reference list entries per source type), as single runs of text one entry per
// line; a document whose list names another style keeps the results it has (fields inserted in the editor are
// formatted and updated in APA, as Word reformats them in the list's style when it updates them). Strings are Word's
// en-US ones.

export const BIBLIOGRAPHY_NAMESPACE = "http://schemas.openxmlformats.org/officeDocument/2006/bibliography"

// Word's text for a bibliography without sources (en-US; a host's own is DocxEditStrings.noSources).
export const NO_SOURCES = DEFAULT_EDIT_STRINGS.noSources

export interface DocxSource {
	// Unique in the list (case-insensitive): what a CITATION names.
	readonly tag: string
	readonly type: string
	readonly authors: readonly DocxSourcePerson[]
	// A corporate author, in place of persons.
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

export interface BibliographySources {
	// Whether results can be formatted: the list names APA, or no style.
	readonly apa: boolean
	readonly list: readonly DocxSource[]
}

// The file's list: its part (undefined without one), its root's prefix for the bibliography namespace.
interface FileSources {
	readonly part: string | undefined
	readonly prefix: string
	readonly apa: boolean
	readonly list: readonly DocxSource[]
}

const NO_FILE_SOURCES: FileSources = { part: undefined, prefix: "b", apa: true, list: [] }

const loading = new WeakMap<DocxPackage, Promise<FileSources>>()
const loaded = new WeakMap<DocxPackage, FileSources>()
// Sources added in the editor, by edit context: written into the list by every save (each save writes from the
// package as opened).
const added = new WeakMap<DocxEditContext, DocxSource[]>()

function fileSources(pkg: DocxPackage): Promise<FileSources> {
	let promise = loading.get(pkg)

	if (promise === undefined) {
		promise = readFileSources(pkg).then(sources => {
			loaded.set(pkg, sources)

			return sources
		})
		loading.set(pkg, promise)
	}

	return promise
}

function merged(file: FileSources, context: DocxEditContext): BibliographySources {
	const own = added.get(context)

	return { apa: file.apa, list: own === undefined || own.length === 0 ? file.list : [...file.list, ...own] }
}

// The document's sources, the file's read at the first call.
export async function documentSources(context: DocxEditContext): Promise<BibliographySources> {
	return merged(await fileSources(context.model.package), context)
}

// The document's sources when documentSources has read the file's.
export function loadedSources(context: DocxEditContext): BibliographySources | undefined {
	const file = loaded.get(context.model.package)

	return file === undefined ? undefined : merged(file, context)
}

// Sources added in the editor, for the save.
export function addedSources(context: DocxEditContext): readonly DocxSource[] {
	return added.get(context) ?? []
}

// Where the save puts added sources: the file's list part (undefined: a new one) and its prefix.
export async function sourcesPart(pkg: DocxPackage): Promise<{ readonly part: string | undefined; readonly prefix: string }> {
	const file = await fileSources(pkg)

	return { part: file.part, prefix: file.prefix }
}

// Whether the editor can add sources: a Word file (the list is a part of the package).
export function canAddSources(context: DocxEditContext): boolean {
	return context.format === undefined
}

// Adds `source` (its tag one the list does not have) once the file's list is read; false when it cannot be.
export function addSource(context: DocxEditContext, source: DocxSource): boolean {
	const current = loadedSources(context)

	if (current === undefined || !canAddSources(context) || findSource(current.list, source.tag) !== undefined) return false

	let own = added.get(context)

	if (own === undefined) {
		own = []
		added.set(context, own)
	}

	own.push(source)

	return true
}

// Takes back a source addSource added (a citation to it could not be inserted).
export function removeSource(context: DocxEditContext, tag: string): void {
	const own = added.get(context)
	const index = own?.findIndex(source => source.tag === tag) ?? -1

	if (index >= 0) own?.splice(index, 1)
}

export function findSource(list: readonly DocxSource[], tag: string): DocxSource | undefined {
	const key = tag.toLowerCase()

	return list.find(source => source.tag.toLowerCase() === key)
}

// Word's tag for a new source: three letters of the first author (or title) and the year's last two digits, with
// a letter after it while the list has it ("Smi20", "Smi20a").
export function sourceTag(source: Omit<DocxSource, "tag">, list: readonly DocxSource[]): string {
	const name = source.authors[0]?.last ?? source.corporate ?? source.title ?? "Src"
	const letters = name.replace(/[^\p{L}\p{N}]/gu, "").slice(0, 3) || "Src"
	const year = (source.year ?? "").replace(/\D/g, "").slice(-2)
	const base = `${letters}${year}`

	if (findSource(list, base) === undefined) return base

	for (let k = 0; k < 26 * 27; k++) {
		const suffix =
			k < 26
				? String.fromCharCode(97 + k)
				: `${String.fromCharCode(97 + Math.floor(k / 26) - 1)}${String.fromCharCode(97 + (k % 26))}`
		const candidate = `${base}${suffix}`

		if (findSource(list, candidate) === undefined) return candidate
	}

	return `${base}${list.length + 1}`
}

// ---- reading ------------------------------------------------------------------------------------------------

async function readFileSources(pkg: DocxPackage): Promise<FileSources> {
	for (const part of pkg.parts("customXml")) {
		try {
			// Parsed on its own, not through the package's shared parses: only the values are kept.
			const document = await pkg.opc.xml(part)
			const root = document.documentElement()
			const namespaces = new Namespaces(document, { lenient: true })

			if (root < 0 || !namespaces.is(root, BIBLIOGRAPHY_NAMESPACE, "Sources")) continue

			return { part, prefix: document.prefix(root), apa: apaStyle(document, root), list: readSources(document, namespaces, root) }
		} catch (error) {
			if (!(error instanceof XmlError || error instanceof OpcError || error instanceof ZipError)) throw error
		}
	}

	return NO_FILE_SOURCES
}

// Word names the style in StyleName ("APA") and SelectedStyle ("\APASixthEditionOfficeOnline.xsl").
function apaStyle(document: XmlDocument, root: number): boolean {
	const name = document.attribute(root, "StyleName")
	const selected = document.attribute(root, "SelectedStyle")

	if ((name === undefined || name === "") && (selected === undefined || selected === "")) return true

	return /apa/i.test(name ?? "") || /apa/i.test(selected ?? "")
}

function childText(document: XmlDocument, namespaces: Namespaces, node: number, local: string): string | undefined {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (namespaces.is(child, BIBLIOGRAPHY_NAMESPACE, local)) {
			const text = document.textContent(child).trim()

			return text === "" ? undefined : text
		}

	return undefined
}

function childElement(document: XmlDocument, namespaces: Namespaces, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (namespaces.is(child, BIBLIOGRAPHY_NAMESPACE, local)) return child

	return -1
}

const CONTAINERS = ["JournalName", "PeriodicalTitle", "BookTitle", "ConferenceName", "InternetSiteTitle"] as const

function readSources(document: XmlDocument, namespaces: Namespaces, root: number): DocxSource[] {
	const out: DocxSource[] = []

	for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node)) {
		if (!namespaces.is(node, BIBLIOGRAPHY_NAMESPACE, "Source")) continue

		const tag = childText(document, namespaces, node, "Tag")

		if (tag === undefined || findSource(out, tag) !== undefined) continue

		const text = (local: string): string | undefined => childText(document, namespaces, node, local)
		// b:Author holds the roles; the author role b:Author a b:NameList of b:Person, or b:Corporate.
		const roles = childElement(document, namespaces, node, "Author")
		const role = roles < 0 ? -1 : childElement(document, namespaces, roles, "Author")
		const names = role < 0 ? -1 : childElement(document, namespaces, role, "NameList")
		const authors: DocxSourcePerson[] = []

		if (names >= 0)
			for (let person = document.firstChildElement(names); person >= 0; person = document.nextSiblingElement(person)) {
				if (!namespaces.is(person, BIBLIOGRAPHY_NAMESPACE, "Person")) continue

				const last = childText(document, namespaces, person, "Last")
				const first = childText(document, namespaces, person, "First")
				const middle = childText(document, namespaces, person, "Middle")

				if (last === undefined) continue

				authors.push({ last, ...(first === undefined ? {} : { first }), ...(middle === undefined ? {} : { middle }) })
			}

		const corporate = role < 0 ? undefined : childText(document, namespaces, role, "Corporate")
		const container = CONTAINERS.map(text).find(value => value !== undefined)

		out.push({
			tag,
			type: text("SourceType") ?? "Misc",
			authors,
			...optional("corporate", corporate),
			...optional("title", text("Title")),
			...optional("year", text("Year")),
			...optional("city", text("City")),
			...optional("publisher", text("Publisher")),
			...optional("container", container),
			...optional("volume", text("Volume")),
			...optional("issue", text("Issue")),
			...optional("pages", text("Pages")),
			...optional("url", text("URL"))
		})
	}

	return out
}

function optional<K extends string>(key: K, value: string | undefined): Partial<Record<K, string>> {
	return value === undefined ? {} : ({ [key]: value } as Record<K, string>)
}

// ---- writing ------------------------------------------------------------------------------------------------

// The element of the source container a source type keeps it in.
function containerElement(type: string): (typeof CONTAINERS)[number] {
	switch (type) {
		case "JournalArticle":
			return "JournalName"
		case "ArticleInAPeriodical":
			return "PeriodicalTitle"
		case "ConferenceProceedings":
			return "ConferenceName"
		case "InternetSite":
		case "DocumentFromInternetSite":
			return "InternetSiteTitle"
		default:
			return "BookTitle"
	}
}

// A b:Source element for `source`, its elements prefixed with `prefix` ("" for the default namespace), in the
// order CT_SourceType's choice allows any.
export function sourceMarkup(source: DocxSource, prefix: string): string {
	const name = (local: string): string => (prefix === "" ? local : `${prefix}:${local}`)
	const element = (local: string, value: string | undefined): string =>
		value === undefined || value === "" ? "" : `<${name(local)}>${escapeText(value)}</${name(local)}>`
	let author = ""

	if (source.corporate !== undefined && source.corporate !== "")
		author = `<${name("Author")}><${name("Author")}>${element("Corporate", source.corporate)}</${name("Author")}></${name("Author")}>`
	else if (source.authors.length > 0) {
		const people = source.authors
			.map(
				person =>
					`<${name("Person")}>${element("Last", person.last)}${element("First", person.first)}${element("Middle", person.middle)}</${name("Person")}>`
			)
			.join("")

		author = `<${name("Author")}><${name("Author")}><${name("NameList")}>${people}</${name("NameList")}></${name("Author")}></${name("Author")}>`
	}

	return (
		`<${name("Source")}>` +
		element("Tag", source.tag) +
		element("SourceType", source.type) +
		author +
		element("Title", source.title) +
		element(containerElement(source.type), source.container) +
		element("Year", source.year) +
		element("City", source.city) +
		element("Publisher", source.publisher) +
		element("Volume", source.volume) +
		element("Issue", source.issue) +
		element("Pages", source.pages) +
		element("URL", source.url) +
		`</${name("Source")}>`
	)
}

// A new sources part holding `sources`, as Word writes one (APA Sixth Edition selected).
export function sourcesPartMarkup(sources: readonly DocxSource[]): string {
	return (
		'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
		`<b:Sources xmlns:b="${escapeAttribute(BIBLIOGRAPHY_NAMESPACE)}" xmlns="${escapeAttribute(BIBLIOGRAPHY_NAMESPACE)}" SelectedStyle="\\APASixthEditionOfficeOnline.xsl" StyleName="APA" Version="6">` +
		sources.map(source => sourceMarkup(source, "b")).join("") +
		"</b:Sources>"
	)
}

// The properties part of a new list item: its id ("{GUID}") and the bibliography schema.
export function sourcesPropertiesMarkup(id: string): string {
	return (
		'<?xml version="1.0" encoding="UTF-8" standalone="no"?>' +
		`<ds:datastoreItem ds:itemID="{${escapeAttribute(id)}}" xmlns:ds="http://schemas.openxmlformats.org/officeDocument/2006/customXml">` +
		`<ds:schemaRefs><ds:schemaRef ds:uri="${BIBLIOGRAPHY_NAMESPACE}"/></ds:schemaRefs></ds:datastoreItem>`
	)
}

// ---- results ------------------------------------------------------------------------------------------------

interface Citation {
	readonly tag: string
	readonly prefix?: string
	readonly suffix?: string
	readonly pages?: string
	readonly volume?: string
	readonly noAuthor: boolean
	readonly noYear: boolean
	readonly noTitle: boolean
}

const ARGUMENT_SWITCHES = new Set(["f", "s", "p", "v", "l", "m"])

// A CITATION's citations: its tag and switches, and one more for each \m tag with the switches after it.
function citations(instruction: string): Citation[] {
	const tokens = fieldTokens(instruction)
	const out: Citation[] = []
	let current: { -readonly [K in keyof Citation]: Citation[K] } | undefined

	for (let k = 1; k < tokens.length; k++) {
		const token = tokens[k]

		if (token === undefined) break

		if (!token.switch) {
			if (current === undefined) current = { tag: token.value, noAuthor: false, noYear: false, noTitle: false }

			continue
		}

		const name = token.value.toLowerCase()
		const next = tokens[k + 1]
		const arg = ARGUMENT_SWITCHES.has(name) && next !== undefined && !next.switch ? next.value : undefined

		if (arg !== undefined) k++
		if (name === "m") {
			if (current !== undefined) out.push(current)

			current = arg === undefined ? undefined : { tag: arg, noAuthor: false, noYear: false, noTitle: false }

			continue
		}

		if (current === undefined) continue

		switch (name) {
			case "f":
				if (arg !== undefined) current.prefix = arg
				break
			case "s":
				if (arg !== undefined) current.suffix = arg
				break
			case "p":
				if (arg !== undefined) current.pages = arg
				break
			case "v":
				if (arg !== undefined) current.volume = arg
				break
			case "n":
				current.noAuthor = true
				break
			case "y":
				current.noYear = true
				break
			case "t":
				current.noTitle = true
				break
		}
	}

	if (current !== undefined) out.push(current)

	return out
}

const NO_DATE = "n.d."

// In-text authors (APA 6): one, two joined by "&", up to five listed, six or more as the first "et al.".
function citedAuthors(source: DocxSource): string | undefined {
	if (source.corporate !== undefined) return source.corporate

	const names = source.authors.map(person => person.last)

	if (names.length === 0) return undefined
	if (names.length === 1) return names[0]
	if (names.length === 2) return `${names[0] ?? ""} & ${names[1] ?? ""}`
	if (names.length >= 6) return `${names[0] ?? ""} et al.`

	return `${names.slice(0, -1).join(", ")}, & ${names[names.length - 1] ?? ""}`
}

function pageReference(pages: string): string {
	return /[-–,]/.test(pages) ? `pp. ${pages}` : `p. ${pages}`
}

// The result of a CITATION field with `instruction` (APA in-text); undefined while a tag is not in the list or
// the list names another style.
export function citationResult(instruction: string, sources: BibliographySources): string | undefined {
	if (!sources.apa) return undefined

	const cited = citations(instruction)

	if (cited.length === 0) return undefined

	const parts: string[] = []

	for (const citation of cited) {
		const source = findSource(sources.list, citation.tag)

		if (source === undefined) return undefined

		const items: string[] = []
		const author = citedAuthors(source)

		if (!citation.noAuthor) {
			if (author !== undefined) items.push(author)
			else if (!citation.noTitle && source.title !== undefined) items.push(source.title)
		}

		if (!citation.noYear) items.push(source.year ?? NO_DATE)
		if (citation.volume !== undefined) items.push(`Vol. ${citation.volume}`)
		if (citation.pages !== undefined) items.push(pageReference(citation.pages))

		let text = items.join(", ")

		if (text === "") text = source.tag
		if (citation.prefix !== undefined && citation.prefix.trim() !== "") text = `${citation.prefix.trim()} ${text}`
		if (citation.suffix !== undefined && citation.suffix.trim() !== "") text = `${text} ${citation.suffix.trim()}`

		parts.push(text)
	}

	return `(${parts.join("; ")})`
}

function initials(person: DocxSourcePerson): string {
	return [person.first, person.middle]
		.filter((name): name is string => name !== undefined)
		.flatMap(name => name.split(/[\s.]+/u))
		.filter(name => name !== "")
		.map(name => `${name.slice(0, 1).toUpperCase()}.`)
		.join(" ")
}

// Reference list authors (APA 6): "Last, F. M.", the last after "&", more than seven as six, ". . ." and the last.
function listedAuthors(source: DocxSource): string | undefined {
	if (source.corporate !== undefined) return source.corporate
	if (source.authors.length === 0) return undefined

	const names = source.authors.map(person => {
		const shortened = initials(person)

		return shortened === "" ? person.last : `${person.last}, ${shortened}`
	})

	if (names.length === 1) return names[0]
	if (names.length > 7) return `${names.slice(0, 6).join(", ")}, . . . ${names[names.length - 1] ?? ""}`

	return `${names.slice(0, -1).join(", ")}, & ${names[names.length - 1] ?? ""}`
}

// `text` ending a sentence.
function sentence(text: string): string {
	return /[.!?]$/.test(text) ? text : `${text}.`
}

function publication(source: DocxSource): string | undefined {
	if (source.city !== undefined && source.publisher !== undefined) return sentence(`${source.city}: ${source.publisher}`)

	return source.publisher === undefined ? (source.city === undefined ? undefined : sentence(source.city)) : sentence(source.publisher)
}

// One reference list entry (APA 6).
function referenceEntry(source: DocxSource): string {
	const author = listedAuthors(source)
	const date = `(${source.year ?? NO_DATE}).`
	const pieces: string[] = []

	if (author !== undefined) pieces.push(sentence(author), date)
	else if (source.title !== undefined) pieces.push(sentence(source.title), date)
	else pieces.push(date)

	if (author !== undefined && source.title !== undefined) pieces.push(sentence(source.title))

	switch (source.type) {
		case "JournalArticle":
		case "ArticleInAPeriodical": {
			let journal = source.container ?? ""

			if (source.volume !== undefined) journal += `${journal === "" ? "" : ", "}${source.volume}`
			if (source.issue !== undefined) journal += `(${source.issue})`
			if (source.pages !== undefined) journal += `${journal === "" ? "" : ", "}${source.pages}`
			if (journal !== "") pieces.push(sentence(journal))

			break
		}
		case "BookSection":
		case "ConferenceProceedings": {
			if (source.container !== undefined)
				pieces.push(sentence(`In ${source.container}${source.pages === undefined ? "" : ` (${pageReference(source.pages)})`}`))

			const published = publication(source)

			if (published !== undefined) pieces.push(published)

			break
		}
		case "InternetSite":
		case "DocumentFromInternetSite":
			if (source.container !== undefined) pieces.push(sentence(source.container))

			break
		default: {
			const published = publication(source)

			if (published !== undefined) pieces.push(published)
		}
	}

	if (source.url !== undefined) pieces.push(`Retrieved from ${source.url}`)

	return pieces.join(" ")
}

// The result of a BIBLIOGRAPHY field: every source of the list (Word's Current List), sorted by author (or title)
// and year, one per line, `noSources` without any; undefined when the list names another style.
export function bibliographyResult(
	sources: BibliographySources,
	language: string | undefined,
	noSources: string = NO_SOURCES
): string | undefined {
	if (!sources.apa) return undefined
	if (sources.list.length === 0) return noSources

	const collator = new Intl.Collator(language, { sensitivity: "base", numeric: true })
	const key = (source: DocxSource): string => source.authors[0]?.last ?? source.corporate ?? source.title ?? source.tag

	return [...sources.list]
		.sort((a, b) => collator.compare(key(a), key(b)) || collator.compare(a.year ?? "", b.year ?? ""))
		.map(referenceEntry)
		.join("\n")
}

// A CITATION field's code for `tag` (Word writes the language as \l).
export function citationCode(tag: string, options: { readonly pages?: string } = {}): string {
	const pages = options.pages === undefined || options.pages === "" ? "" : ` \\p ${quoted(options.pages)}`

	return ` CITATION ${quoted(tag)}${pages} \\l 1033 `
}

export const BIBLIOGRAPHY_FIELD_CODE = " BIBLIOGRAPHY \\l 1033 "

function quoted(value: string): string {
	return /^[^\s"\\]+$/.test(value) ? value : `"${value.replace(/["\\]/g, "\\$&")}"`
}
