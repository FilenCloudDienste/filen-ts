import type { SlideRef } from "../../presentation/model"
import { decodeUtf8 } from "../../xml/index"
import type { PageSpan } from "../read/scan"

// Markup an undo held may come back on a page whose own ids a save made (a copied page: "id" there is "id_2" on the
// copy), or beside a copy of the page it was taken from. This finds what such markup must be named instead: xml:id
// values are unique in the document (ODF 1.3 Part 1 §19.914), and two pages never share a chart object.

// An object's path as its frames' links name it.
export function objectPath(href: string): string {
	return href.replace(/^\.\//u, "").replace(/\/$/u, "")
}

// The ids and links in a page's markup, by a scan (an over-count is harmless).
interface Names {
	readonly text: string
	readonly ids: ReadonlySet<string>
	readonly links: ReadonlySet<string>
}

// A name made from another in use: the other, a number after it.
const COPY = /^(.+)_\d+$/u

const NONE: Names = { text: "", ids: new Set(), links: new Set() }

function namesOf(bytes: Uint8Array, start = 0, end = bytes.length): Names {
	const text = decodeUtf8(bytes, start, end)

	return {
		text,
		ids: new Set([...text.matchAll(/:id="([^"]*)"/gu)].map(match => match[1] ?? "")),
		links: new Set([...text.matchAll(/:href="([^"]*)"/gu)].map(match => objectPath(match[1] ?? "")))
	}
}

// What the pages of the deck name while a save writes them: a page written so far as written, any other as the source
// has it. Scanned when first asked for.
export class NamesInUse {
	private readonly content: Uint8Array
	private readonly spans: ReadonlyMap<SlideRef, PageSpan>
	private readonly written = new Map<SlideRef, Uint8Array>()
	// On how many pages each id ("#" before it) and link is.
	private pages: Map<string, number> | undefined

	// `spans`: the source pages the deck still has, by slide.
	constructor(content: Uint8Array, spans: ReadonlyMap<SlideRef, PageSpan>) {
		this.content = content
		this.spans = spans
	}

	wrote(ref: SlideRef, bytes: Uint8Array): void {
		if (this.pages !== undefined) {
			this.count(this.source(ref), -1)
			this.count(namesOf(bytes), 1)
		}

		this.written.set(ref, bytes)
	}

	private source(ref: SlideRef): Names {
		const span = this.spans.get(ref)

		return span === undefined ? NONE : namesOf(this.content, span.start, span.end)
	}

	private count(names: Names, by: number): void {
		const pages = this.pages as Map<string, number>

		for (const id of names.ids) pages.set(`#${id}`, (pages.get(`#${id}`) ?? 0) + by)
		for (const link of names.links) pages.set(link, (pages.get(link) ?? 0) + by)
	}

	// The page of `ref`, about to be written from markup held of it.
	page(ref: SlideRef): HeldNames {
		if (this.pages === undefined) {
			this.pages = new Map()

			for (const slide of this.spans.keys()) if (!this.written.has(slide)) this.count(this.source(slide), 1)
			for (const bytes of this.written.values()) this.count(namesOf(bytes), 1)
		}

		return new HeldNames(this.source(ref), this.pages)
	}
}

export class HeldNames {
	private readonly own: Names
	private readonly pages: ReadonlyMap<string, number>

	constructor(own: Names, pages: ReadonlyMap<string, number>) {
		this.own = own
		this.pages = pages
	}

	private elsewhere(name: string, own: boolean): boolean {
		return (this.pages.get(name) ?? 0) > (own ? 1 : 0)
	}

	// Whether the held markup names an object another page has and this one did not.
	sharesObject(path: string): boolean {
		return !this.own.links.has(path) && this.elsewhere(path, false)
	}

	// The names the ids of the page's new markup take: `defined` on its elements, `referenced` by them. One held markup
	// brought takes the name this page's copy of it has or is named by, else, where another page has it, a new one
	// (`fresh`).
	renames(defined: ReadonlySet<string>, referenced: ReadonlySet<string>, fresh: (id: string) => string): Map<string, string> {
		const out = new Map<string, string>()
		const taken = new Set(defined)
		const copies = new Map<string, string[]>()

		for (const id of this.own.ids) {
			const base = COPY.exec(id)?.[1]

			if (base === undefined) continue

			const held = copies.get(base)

			if (held === undefined) copies.set(base, [id])
			else held.push(id)
		}

		for (const id of defined) {
			if (this.own.ids.has(id)) continue

			const shared = this.elsewhere(`#${id}`, false)
			const copy = copies.get(id)?.find(name => !taken.has(name) && (shared || referenced.has(name)))

			if (copy === undefined && !shared) continue

			const name = copy ?? fresh(id)

			taken.add(name)
			out.set(id, name)
		}

		for (const id of referenced) {
			if (defined.has(id)) continue

			// The name an earlier save gave a shape whose held markup has none: given again, not another.
			if (this.own.ids.has(id)) {
				const given = [...defined].find(name => !this.own.ids.has(name) && !out.has(name) && COPY.exec(name)?.[1] === id)

				if (given !== undefined) out.set(given, id)

				continue
			}

			if (this.own.text.includes(`"${id}"`) || this.own.text.includes(`${id}.`)) continue

			const copy = copies.get(id)?.find(name => defined.has(name))

			if (copy !== undefined) out.set(id, copy)
		}

		return out
	}
}
