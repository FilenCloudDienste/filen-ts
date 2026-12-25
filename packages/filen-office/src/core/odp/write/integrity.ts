import type { CustomShow, Deck, Refused, SlideRef } from "../../presentation/model"
import type { OdpParts } from "../read/document"
import { XmlEditor, decodeUtf8, escapeAttribute, type XmlDocument } from "../../xml/index"
import { newSettingsAttributes, type SettingsAttribute } from "./emit/presentation"

// The references between pages an ODP save keeps whole (ODF 1.3 Part 3 §9.7 presentation:show, §19.416
// presentation:pages; §10.4.3 and §6.1.8 page links "#name"; §19.914 xml:id, §19.135 draw:id):
//   - every page has a draw:name unique in the document: a duplicated page gets a free one (the source's name with a
//     number), so links and custom shows naming the original still name it;
//   - custom shows list the names of the pages they hold, as the deck now has them (a deleted page leaves them);
//   - the show's start page, when it is gone, is no longer named;
//   - a copied page's xml:id and draw:id values are renamed (an ID is unique in the document) and the references
//     inside the copy to them follow (animation targets and timing, connector ends, caption ids, form controls).

// The pages' names a save onto the file `parts` read writes: a page of that file keeps the name it has there, and no
// other page takes a name the file gave a page deleted since (a link the file holds would name it).
export function savedPageNames(deck: Deck, parts: OdpParts): Map<SlideRef, string> {
	return pageNames(
		deck,
		ref => parts.pageName(ref) ?? deck.nodes.get(ref)?.name,
		ref => parts.pageName(ref) !== undefined,
		parts.pageRefs().map(ref => parts.pageName(ref) ?? "")
	)
}

// The pages' names after the save: each page's own, a duplicate's made unique. `held`: names only the pages owning
// them take.
export function pageNames(
	deck: Deck,
	nameOf: (ref: SlideRef) => string | undefined,
	owns: (ref: SlideRef) => boolean = () => false,
	held: readonly string[] = []
): Map<SlideRef, string> {
	const out = new Map<SlideRef, string>()
	const used = new Set<string>()
	const later: SlideRef[] = []

	// A page the file already names so keeps its name first (the jumps to it name it); then the rest keep theirs in
	// order; a name already taken (a duplicate's) is given anew after.
	for (const ref of deck.slides) {
		const name = nameOf(ref)

		if (name === undefined || name === "" || used.has(name) || !owns(ref)) continue

		used.add(name)
		out.set(ref, name)
	}

	for (const name of held) used.add(name)

	for (const ref of deck.slides) {
		if (out.has(ref)) continue

		const name = nameOf(ref)

		if (name === undefined || name === "" || used.has(name)) {
			later.push(ref)

			continue
		}

		used.add(name)
		out.set(ref, name)
	}

	// Where each base's numbering goes on (a number already tried is taken for good: names are only ever added), so
	// many pages sharing a name are numbered in one pass, not each from 2 again; an unnamed page's number starts at its
	// place, found by index.
	const next = new Map<string, number>()
	const place = later.length === 0 ? undefined : new Map(deck.slides.map((ref, at) => [ref, at]))

	for (const ref of later) {
		const base = (nameOf(ref) ?? "").replace(/ \(\d+\)$/u, "")
		const stem = base === "" ? "page" : base
		let count = base === "" ? (place?.get(ref) ?? 0) + 1 : (next.get(base) ?? 2)
		let name = base === "" ? `${stem}${String(count)}` : `${stem} (${String(count)})`

		while (used.has(name)) {
			count++
			name = base === "" ? `${stem}${String(count)}` : `${stem} (${String(count)})`
		}

		if (base !== "") next.set(base, count + 1)

		used.add(name)
		out.set(ref, name)
	}

	return out
}

const ID_ATTRIBUTES: ReadonlySet<string> = new Set(["xml:id", "draw:id", "text:id", "form:id"])
// Elements whose draw:id is a number local to its shape (§19.135: a glue point's), not a document ID.
const LOCAL_IDS: ReadonlySet<string> = new Set(["draw:glue-point"])
// Attributes holding an ID of the same page (IDREF), by their local names in the namespaces ODF defines them in.
const IDREF_ATTRIBUTES: ReadonlySet<string> = new Set([
	"smil:targetElement",
	"anim:sub-item",
	"draw:start-shape",
	"draw:end-shape",
	"draw:caption-id",
	"presentation:master-element",
	"text:continue-list",
	"draw:chain-next-name",
	"draw:control"
])
// A label's list of the controls it is for (ODF 1.3 Part 3 §19.264), as LibreOffice writes it: comma-separated.
const LABEL_FOR = "form:for"
// SMIL begin/end lists, whose syncbase and event values name an ID ("id2.click", "pid1.begin+0.5s").
const TIMING_ATTRIBUTES: ReadonlySet<string> = new Set(["smil:begin", "smil:end"])

// A begin/end list with each value naming a renamed ID renamed; undefined when none does. An ID is an NCName and may
// hold '.', so the longest renamed prefix followed by '.' is the ID; other values (clock, next, indefinite) stay.
function renamedTiming(value: string, renamed: ReadonlyMap<string, string>): string | undefined {
	if (!value.includes(".")) return undefined

	const tokens = value.split(";")
	let changed = false

	for (const [index, token] of tokens.entries()) {
		const start = token.length - token.trimStart().length

		for (let dot = token.lastIndexOf("."); dot > start; dot = token.lastIndexOf(".", dot - 1)) {
			const next = renamed.get(token.slice(start, dot))

			if (next === undefined) continue

			tokens[index] = token.slice(0, start) + next + token.slice(dot)
			changed = true

			break
		}
	}

	return changed ? tokens.join(";") : undefined
}

// A copied page's IDs renamed (`taken`: the IDs in use in the document, grown by the new ones) and its references
// to them following. `canonical(document, node, attribute)` gives an attribute's canonical name.
export function renameIds(
	document: XmlDocument,
	root: number,
	taken: Set<string>,
	canonical: (node: number, name: string) => string,
	elementName: (node: number) => string
): XmlEditor | undefined {
	const renamed = new Map<string, string>()

	for (const old of idsIn(document, root, canonical, elementName)) {
		let k = 2
		let name = `${old}_${String(k)}`

		while (taken.has(name)) name = `${old}_${String(++k)}`

		taken.add(name)
		renamed.set(old, name)
	}

	return withRenamedIds(document, root, renamed, canonical, elementName)
}

// The elements under `root` whose ids are the document's.
function visitIdElements(document: XmlDocument, root: number, elementName: (node: number) => string, act: (node: number) => void): void {
	const visit = (node: number, depth: number): void => {
		if (depth > 256) return
		if (!LOCAL_IDS.has(elementName(node))) act(node)

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) visit(child, depth + 1)
	}

	visit(root, 0)
}

// The ids a page's elements have.
export function idsIn(
	document: XmlDocument,
	root: number,
	canonical: (node: number, name: string) => string,
	elementName: (node: number) => string
): ReadonlySet<string> {
	const defined = new Set<string>()

	visitIdElements(document, root, elementName, node => {
		for (const attribute of document.attributes(node)) {
			if (ID_ATTRIBUTES.has(canonical(node, attribute.name))) defined.add(attribute.value)
		}
	})

	return defined
}

// An object's path as its frames' links name it.
export function objectPath(href: string): string {
	return href.replace(/^\.\//u, "").replace(/\/$/u, "")
}

// The ids in the markup of pages, by a byte scan of `…:id="` attributes (an over-count is harmless).
export function contentIds(bytes: Uint8Array): Set<string> {
	const out = new Set<string>()
	const text = decodeUtf8(bytes, 0, bytes.length)

	for (const match of text.matchAll(/:id="([^"]*)"/gu)) out.add(match[1] ?? "")

	return out
}

// The ids and linked objects in a page's markup, by a scan (an over-count is harmless).
export interface MarkupNames {
	readonly ids: ReadonlySet<string>
	readonly objects: ReadonlySet<string>
}

export function markupNames(bytes: Uint8Array): MarkupNames {
	return {
		ids: contentIds(bytes),
		objects: new Set([...decodeUtf8(bytes).matchAll(/:href="([^"]*)"/gu)].map(match => objectPath(match[1] ?? "")))
	}
}

// A name made from another in use: the other, a number after it.
const COPY = /^(.+)_\d+$/u

// The names the ids of a page written from held markup take where another page has them (`shared`): the one the page's own
// copy of the element has in the file (`own`; "id" there is "id_2" on a copied page), else a new one (`fresh`).
export function heldIdRenames(
	defined: ReadonlySet<string>,
	own: MarkupNames | undefined,
	shared: (id: string) => boolean,
	fresh: (id: string) => string
): Map<string, string> {
	const out = new Map<string, string>()
	const taken = new Set(defined)
	const copies = new Map<string, string[]>()

	for (const id of own?.ids ?? []) {
		const base = COPY.exec(id)?.[1]
		const known = base === undefined ? undefined : copies.get(base)

		if (known !== undefined) known.push(id)
		else if (base !== undefined) copies.set(base, [id])
	}

	for (const id of defined) {
		if (!shared(id)) continue

		const name = copies.get(id)?.find(each => !taken.has(each)) ?? fresh(id)

		taken.add(name)
		out.set(id, name)
	}

	return out
}

// The ids under `root` that `renamed` names again, their references with them.
export function withRenamedIds(
	document: XmlDocument,
	root: number,
	renamed: ReadonlyMap<string, string>,
	canonical: (node: number, name: string) => string,
	elementName: (node: number) => string
): XmlEditor | undefined {
	if (renamed.size === 0) return undefined

	const editor = new XmlEditor(document)

	visitIdElements(document, root, elementName, node => {
		for (const attribute of document.attributes(node)) {
			const name = canonical(node, attribute.name)

			if (ID_ATTRIBUTES.has(name) || IDREF_ATTRIBUTES.has(name)) {
				const next = name === "anim:sub-item" ? undefined : renamed.get(attribute.value)

				if (next !== undefined) editor.setAttribute(node, attribute.name, next)
			} else if (name === LABEL_FOR) {
				const next = attribute.value
					.split(",")
					.map(id => renamed.get(id.trim()) ?? id)
					.join(",")

				if (next !== attribute.value) editor.setAttribute(node, attribute.name, next)
			} else if (TIMING_ATTRIBUTES.has(name)) {
				const next = renamedTiming(attribute.value, renamed)

				if (next !== undefined) editor.setAttribute(node, attribute.name, next)
			}
		}
	})

	return editor
}

// presentation:settings rewritten for the deck: each custom show's page list by the pages' names now (a show the deck
// no longer has taken out, a new or renamed one added after the rest), the start page dropped when its page is gone,
// and with `show` (an edited Set Up Slide Show) its attributes saying it, written in the presentation namespace's
// `prefix`. `settings` is the element parsed on its own (with its scope's declarations).
export function settingsMarkup(
	document: XmlDocument,
	node: number,
	deck: Deck,
	names: ReadonlyMap<SlideRef, string>,
	canonical: (node: number, name: string) => string,
	nameOf: (node: number) => string,
	show?: { readonly attributes: readonly SettingsAttribute[]; readonly prefix: string }
): Uint8Array | Refused {
	const editor = new XmlEditor(document)
	const shows = new Map(deck.customShows.map(show => [show.name, show]))
	const present = new Set(names.values())
	const written = new Set<string>()
	let changed = false

	for (const attribute of document.attributes(node)) {
		if (canonical(node, attribute.name) === "presentation:start-page" && !present.has(attribute.value)) {
			editor.removeAttribute(node, attribute.name)
			changed = true
		}
	}

	for (const wanted of show?.attributes ?? []) {
		const qualified = `presentation:${wanted.local}`
		const current = document.attributes(node).find(attribute => canonical(node, attribute.name) === qualified)

		if (wanted.holds(current?.value)) continue

		if (wanted.value === undefined) {
			if (current !== undefined) editor.removeAttribute(node, current.name)
		} else {
			editor.setAttribute(node, current?.name ?? `${show?.prefix ?? "presentation"}:${wanted.local}`, wanted.value)
		}

		changed = true
	}

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (nameOf(child) !== "presentation:show") continue

		let showName: string | undefined
		let pagesAttribute: { name: string; value: string } | undefined

		for (const attribute of document.attributes(child)) {
			const name = canonical(child, attribute.name)

			if (name === "presentation:name") showName = attribute.value
			else if (name === "presentation:pages") pagesAttribute = attribute
		}

		const show = showName === undefined || written.has(showName) ? undefined : shows.get(showName)

		if (show === undefined) {
			// A show the deck no longer has (removed or renamed), or a second one by the same name (read as one).
			editor.remove(child)
			changed = true

			continue
		}

		written.add(show.name)

		const pages = show.slides
			.map(ref => names.get(ref))
			.filter(name => name !== undefined)
			.join(",")

		if (pagesAttribute?.value === pages) continue

		if (pagesAttribute === undefined) editor.setAttribute(child, "presentation:pages", pages)
		else editor.setAttribute(child, pagesAttribute.name, pages)

		changed = true
	}

	const added = deck.customShows.filter(show => !written.has(show.name))

	if (added.length > 0) {
		const qualified = document.name(node)
		const colon = qualified.indexOf(":")
		const prefix = colon < 0 ? (show?.prefix ?? "presentation") : qualified.slice(0, colon)

		editor.append(node, customShowsMarkup(added, names, prefix))
		changed = true
	}

	if (!changed) return document.raw(node)

	const out = editor.serialize()

	return out.subarray(document.start(node), out.length - (document.bytes.length - document.end(node)))
}

// A custom show list and the edited show's attributes as new markup (a deck whose content.xml has no
// presentation:settings), in the presentation namespace's `prefix`.
export function newSettingsMarkup(
	deck: Deck,
	names: ReadonlyMap<SlideRef, string>,
	prefix = "presentation",
	show?: readonly SettingsAttribute[]
): string {
	const attributes = show === undefined ? "" : newSettingsAttributes(show, prefix)

	if (deck.customShows.length === 0 && attributes === "") return ""

	return `<${prefix}:settings${attributes}>${customShowsMarkup(deck.customShows, names, prefix)}</${prefix}:settings>`
}

// presentation:show elements (§9.6.2) for `shows`, their pages by name.
function customShowsMarkup(shows: readonly CustomShow[], names: ReadonlyMap<SlideRef, string>, prefix: string): string {
	return shows
		.map(
			show =>
				`<${prefix}:show ${prefix}:name="${escapeAttribute(show.name)}" ${prefix}:pages="${escapeAttribute(
					show.slides
						.map(ref => names.get(ref))
						.filter(name => name !== undefined)
						.join(",")
				)}"/>`
		)
		.join("")
}
