import type * as Mupdf from "mupdf"
import { matchTerm, searchForm, TermMatcher, type RedactionTerm } from "../../../core/pdfedit/redactVerify"
import { appearanceStreams } from "./content"
import { stripPageStructText, TEXT_ALTERNATIVES } from "./structure"

// What a redaction leaves of the structure tree: references to what a page no longer shows go, and the covered words
// that untouched elements spell out are told apart. The tree is read once, down from its root, into an index the
// redactions of many pages share: each looks up the elements of its own page only. The way up to an element's ancestors
// is the one the walk down took, not /P, by which the text alternatives were stripped (structure.ts): an element those
// missed is not taken for an untouched one.

// Elements an element holds inline, without an object of their own, count as part of it, nested this deep.
const MAX_INLINE_DEPTH = 256

// An element by object number; 0 is the root, which may be direct.
interface ContentElement {
	readonly element: number
	// The page it takes from the elements above it (an object number, 0 for none).
	readonly above: number
}

// The text alternatives of the elements with some, joined in search form. As read: a redaction strips some of them.
interface TagTexts {
	readonly matcher: TermMatcher
	// The elements in the order of their texts, and where each one's starts.
	readonly elements: readonly number[]
	readonly starts: readonly number[]
	// The elements seen to have none left.
	readonly stripped: Set<number>
}

export interface TagIndex {
	// The elements that own content, by the page it is on. Those under 0 name no page: they may own some of any.
	readonly content: ReadonlyMap<number, readonly ContentElement[]>
	// The elements that hold each element.
	readonly parents: ReadonlyMap<number, readonly number[]>
	// The elements that name an annotation, an XObject or an appearance, by its object number, and the page they name it on.
	readonly naming: ReadonlyMap<number, readonly { readonly at: ContentElement; readonly page: number }[]>
	readonly texts: TagTexts
}

const isElement = (kid: Mupdf.PDFObject): boolean => kid.get("Obj").isNull() && !kid.get("MCID").isNumber()

// The kids of an element, last first, so that one can be removed on the way.
function eachKid(element: Mupdf.PDFObject, visit: (kid: Mupdf.PDFObject, remove: () => void) => void): void {
	const kids = element.get("K")

	if (!kids.isArray()) {
		visit(kids, () => {
			element.delete("K")
		})

		return
	}

	for (let index = kids.length - 1; index >= 0; index--) {
		visit(kids.get(index), () => {
			kids.delete(index)
		})
	}
}

// The text alternatives of an element and of those inline in it.
function alternativesOf(element: Mupdf.PDFObject, depth = 0): string[] {
	const texts: string[] = []

	for (const key of TEXT_ALTERNATIVES) {
		const text = element.get(key)

		if (text.isString()) texts.push(text.asString())
	}

	if (depth < MAX_INLINE_DEPTH) {
		eachKid(element, kid => {
			if (kid.isDictionary() && !kid.isIndirect() && isElement(kid)) texts.push(...alternativesOf(kid, depth + 1))
		})
	}

	return texts
}

const treeRoot = (document: Mupdf.PDFDocument): Mupdf.PDFObject => document.getTrailer().get("Root", "StructTreeRoot")

export function readTags(document: Mupdf.PDFDocument): TagIndex {
	const content = new Map<number, ContentElement[]>()
	const parents = new Map<number, readonly number[]>()
	const naming = new Map<number, { readonly at: ContentElement; readonly page: number }[]>()
	const texts: string[] = []
	const elements: number[] = []
	const starts: number[] = []
	let length = 0
	const root = treeRoot(document)
	const open: ContentElement[] = root.isDictionary() ? [{ element: 0, above: 0 }] : []

	for (let next = open.pop(); next !== undefined; next = open.pop()) {
		const at = next
		// Shared by its kids.
		const parent = [at.element]
		const pages = new Set<number>()
		const spelled: string[] = []
		const visit = (element: Mupdf.PDFObject, above: number, depth: number): void => {
			const page = element.get("Pg").asIndirect() || above

			for (const key of TEXT_ALTERNATIVES) {
				const text = element.get(key)

				if (text.isString()) spelled.push(text.asString())
			}

			eachKid(element, kid => {
				if (kid.isNumber()) pages.add(page)
				else if (!kid.isDictionary()) return
				else if (!isElement(kid)) {
					const on = kid.get("Pg").asIndirect() || page
					const target = kid.get("Obj").asIndirect() || kid.get("Stm").asIndirect()

					pages.add(on)

					if (target !== 0) {
						const known = naming.get(target)

						if (known === undefined) naming.set(target, [{ at, page: on }])
						else known.push({ at, page: on })
					}
				} else if (kid.isIndirect()) {
					const number = kid.asIndirect()
					const known = parents.get(number)

					parents.set(number, known === undefined ? parent : [...known, at.element])

					if (known === undefined) open.push({ element: number, above: page })
				} else if (depth < MAX_INLINE_DEPTH) visit(kid, page, depth + 1)
				else pages.add(0)
			})
		}

		visit(at.element === 0 ? root : document.newIndirect(at.element), at.above, 0)

		for (const page of pages) {
			const known = content.get(page)

			if (known === undefined) content.set(page, [at])
			else known.push(at)
		}

		if (spelled.length > 0) {
			// Trimmed and joined by single spaces, the whole is in search form too.
			const text = searchForm(spelled.join("\n"), true).trim()

			texts.push(text)
			elements.push(at.element)
			starts.push(length)
			length += text.length + 1
		}
	}

	return { content, parents, naming, texts: { matcher: new TermMatcher(texts.join(" ")), elements, starts, stripped: new Set() } }
}

// What became of an XObject a redacted page drew, or of an appearance of an annotation taken off it.
export interface RedrawnObject {
	// Its redacted copy; null when the page draws none.
	readonly to: Mupdf.PDFObject | null
	// Whether it draws something else than before.
	readonly changed: boolean
	// The marked content of it that does.
	readonly mcids: ReadonlySet<number> | "all"
}

// Nothing of it is left on the page.
export const GONE: RedrawnObject = { to: null, changed: true, mcids: "all" }

export interface RedactedTags {
	// The page's object number.
	readonly page: number
	// Its own marked content whose drawing changed.
	readonly mcids: ReadonlySet<number> | "all"
	// The annotations taken off it, by object number.
	readonly removed: ReadonlySet<number>
	// The XObjects it drew that were replaced or are gone, by object number.
	readonly redrawn: ReadonlyMap<number, RedrawnObject>
}

const covers = (mcids: ReadonlySet<number> | "all", mcid: number): boolean => mcids === "all" || mcids.has(mcid)

function retag(document: Mupdf.PDFDocument, tags: TagIndex, redacted: RedactedTags, elements: Iterable<ContentElement>): Set<number> {
	const { page, mcids, removed, redrawn } = redacted
	// What a kid refers to: whether that was redacted, and whether the kid is to go. One that names no page is taken to
	// be on this one.
	const visitKid = (kid: Mupdf.PDFObject, above: number, depth: number): { readonly owns: boolean; readonly stale: boolean } => {
		if (kid.isNumber()) return { owns: (above === 0 || above === page) && covers(mcids, kid.asNumber()), stale: false }
		if (!kid.isDictionary()) return { owns: false, stale: false }
		// One with an object of its own is looked up itself.
		if (isElement(kid)) return { owns: !kid.isIndirect() && visitElement(kid, above, depth + 1), stale: false }

		const on = kid.get("Pg").asIndirect() || above

		if (on !== 0 && on !== page) return { owns: false, stale: false }

		const key = kid.get("Obj").isNull() ? "Stm" : "Obj"
		const number = kid.get(key).asIndirect()
		const mcid = kid.get("MCID").asNumber()

		if (key === "Stm" && number === 0) return { owns: covers(mcids, mcid), stale: false }
		if (removed.has(key === "Obj" ? number : kid.get("StmOwn").asIndirect())) return { owns: true, stale: true }

		const drawn = redrawn.get(number)

		if (drawn === undefined) return { owns: false, stale: false }
		if (drawn.to !== null) kid.put(key, drawn.to)

		return { owns: key === "Obj" ? drawn.changed : covers(drawn.mcids, mcid), stale: drawn.to === null }
	}
	const visitElement = (element: Mupdf.PDFObject, above: number, depth: number): boolean => {
		if (depth > MAX_INLINE_DEPTH) return true

		const on = element.get("Pg").asIndirect() || above
		let owner = false

		eachKid(element, (kid, remove) => {
			const { owns, stale } = visitKid(kid, on, depth)

			owner = owns || owner

			if (stale) remove()
		})

		return owner
	}
	const owners = new Set<number>()
	const open: number[] = []

	for (const { element, above } of elements)
		if (visitElement(element === 0 ? treeRoot(document) : document.newIndirect(element), above, 0)) open.push(element)

	for (let element = open.pop(); element !== undefined; element = open.pop()) {
		if (owners.has(element)) continue

		owners.add(element)
		open.push(...(tags.parents.get(element) ?? []))
	}

	return owners
}

// Takes what a page no longer shows out of the structure tree: references to removed annotations go, and those to an
// XObject it drew name its redacted copy, so the original is left without a reference. Returns the elements that own
// redacted content or stand above some.
export function retagRedacted(document: Mupdf.PDFDocument, tags: TagIndex, redacted: RedactedTags): Set<number> {
	const { page, mcids, removed, redrawn } = redacted

	if (mcids !== "all" && mcids.size === 0 && removed.size === 0 && redrawn.size === 0) return new Set()

	return retag(document, tags, redacted, [...(tags.content.get(page) ?? []), ...(tags.content.get(0) ?? [])])
}

const NO_NUMBERS: ReadonlySet<number> = new Set()

// The same for widgets that lost their appearance with their field's value, whatever page they are on, given the object
// numbers of both. An appearance that a page's annotations still show keeps its tags there.
export function retagUndrawn(
	document: Mupdf.PDFDocument,
	tags: TagIndex,
	widgets: ReadonlySet<number>,
	appearances: ReadonlySet<number>
): ReadonlySet<number> {
	const pages = new Map<number, { readonly elements: Set<ContentElement>; readonly redrawn: Map<number, RedrawnObject> }>()
	const add = (number: number, page: number, at: ContentElement, redrawn: RedrawnObject): void => {
		const known = pages.get(page) ?? { elements: new Set(), redrawn: new Map() }

		known.elements.add(at)
		known.redrawn.set(number, redrawn)
		pages.set(page, known)
	}
	const shows = (page: number, appearance: number): boolean => {
		let shown = false

		document
			.newIndirect(page)
			.get("Annots")
			.forEach(annotation => {
				if (!shown && annotation.isDictionary())
					shown = appearanceStreams(annotation).some(stream => stream.asIndirect() === appearance)
			})

		return shown
	}

	for (const number of widgets) {
		const widget = { to: document.newIndirect(number), changed: true, mcids: NO_NUMBERS }

		for (const { at, page } of tags.naming.get(number) ?? []) add(number, page, at, widget)
	}
	for (const number of appearances) {
		const named = (tags.naming.get(number) ?? []).filter(({ page }) => page === 0 || !shows(page, number))

		if (named.length > 0) stripPageStructText(document, document.newIndirect(number), "all")

		for (const { at, page } of named) add(number, page, at, GONE)
	}

	const owners = new Set<number>()

	for (const [page, { elements, redrawn }] of pages)
		for (const owner of retag(document, tags, { page, mcids: NO_NUMBERS, removed: NO_NUMBERS, redrawn }, elements)) owners.add(owner)

	return owners
}

// The terms but those a text alternative holds of an element that is none of `owners`.
export function termsNotSpelled(
	document: Mupdf.PDFDocument,
	{ texts: { matcher, elements, starts, stripped } }: TagIndex,
	owners: ReadonlySet<number>,
	terms: readonly RedactionTerm[]
): RedactionTerm[] {
	// The texts of elements as they stand now: an earlier page's redaction may have stripped them.
	const read = new Map<number, string>()
	const textNow = (element: number): string => {
		let text = read.get(element)

		if (text === undefined) {
			text = alternativesOf(element === 0 ? treeRoot(document) : document.newIndirect(element)).join("\n")
			read.set(element, text)

			if (text.length === 0) stripped.add(element)
		}

		return text
	}

	return terms.filter(term => {
		// Matches come in the order of the elements.
		let at = 0

		return !matcher.match(term).some(({ start }) => {
			if (start < (starts[at] ?? 0)) return false

			let past = elements.length

			while (past - at > 1) {
				const middle = (at + past) >> 1

				if ((starts[middle] ?? 0) <= start) at = middle
				else past = middle
			}

			const element = elements[at]

			// Its other matches need no look.
			at++

			return element !== undefined && !owners.has(element) && !stripped.has(element) && matchTerm(textNow(element), term).length > 0
		})
	})
}
