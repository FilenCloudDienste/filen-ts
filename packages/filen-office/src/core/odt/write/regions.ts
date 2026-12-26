import type { XmlDocument } from "../../xml/index"
import type { Relationships } from "./edited"
import { canonicalElement } from "./meaning"

// The headers and footers an edit's sections show, as the regions of the master pages they are written on.

export type RegionKind = "header" | "footer"
export const REGION_KINDS: readonly RegionKind[] = ["header", "footer"]

// The regions of a master page in their order (Part 3 §16.9).
export const REGIONS: readonly string[] = ["header", "header-left", "header-first", "footer", "footer-left", "footer-first"]

// What one shows: an element of the source's styles.xml (`part`: a copy of it the edit made, `raw` as the source has it
// whatever the edit wrote in it), another part the edit made, or nothing.
export type RegionStory =
	| { readonly region: number; readonly raw?: boolean; readonly part?: string }
	| { readonly region?: undefined; readonly part: string }
	| "blank"

// By their names in REGIONS.
export type PageRegions = ReadonlyMap<string, RegionStory>

function storyKey(story: RegionStory | undefined): string {
	if (story === undefined || story === "blank") return "none"

	return story.part ?? String(story.region)
}

// What a section shows (its stories by "header:default", "footer:first"...), as one text.
export function shownKey(shown: ReadonlyMap<string, RegionStory>, titled: boolean, evenAndOdd: boolean): string {
	const types = ["default", ...(evenAndOdd ? ["even"] : []), ...(titled ? ["first"] : [])]

	return `${titled} ${REGION_KINDS.flatMap(kind =>
		types.map(type => {
			const story = storyKey(shown.get(`${kind}:${type}`))

			// Even pages without one differ from the others only where those have one.
			return type === "even" && story === "none" && storyKey(shown.get(`${kind}:default`)) === "none" ? "" : `${type} ${story}`
		})
	).join("|")}`
}

// The regions of the master page of a section that shows `shown`, and those of its first page where that is a master page
// of its own (style:next-style-name): the source's is (`chained`), or style:header-first cannot say it. LibreOffice shows
// a first (left) page's region beside a regular one alone, and with one of the header's or footer's an empty other. `blank`:
// whether one is as none.
export function pageRegions(
	shown: ReadonlyMap<string, RegionStory>,
	titled: boolean,
	evenAndOdd: boolean,
	chained: boolean,
	firstElements: boolean,
	blank: (story: RegionStory) => boolean
): { readonly regions: PageRegions; readonly first: PageRegions | undefined } {
	const regions = new Map<string, RegionStory>()

	for (const kind of REGION_KINDS) {
		const main = shown.get(`${kind}:default`)
		const even = evenAndOdd ? shown.get(`${kind}:even`) : main

		if (main === undefined && (even === undefined || blank(even))) continue

		regions.set(kind, main ?? "blank")

		if (evenAndOdd && (main === undefined || storyKey(even) !== storyKey(main))) regions.set(`${kind}-left`, even ?? "blank")
	}

	if (!titled) return { regions, first: undefined }

	const opening = REGION_KINDS.map(kind => {
		const story = shown.get(`${kind}:first`)
		// An empty one the edit made is as none beside none; the source's takes its room.
		const none = story !== undefined && !regions.has(kind) && (story === "blank" || story.region === undefined) && blank(story)

		return [kind, none ? undefined : story] as const
	})

	if (chained || !firstElements || regions.size === 0 || opening.some(([kind, story]) => story !== undefined && !regions.has(kind)))
		return { regions, first: new Map(opening.flatMap(([kind, story]) => (story === undefined ? [] : [[kind, story] as const]))) }

	for (const [kind, story] of opening) if (regions.has(kind)) regions.set(`${kind}-first`, story ?? "blank")

	return { regions, first: undefined }
}

// `regions` with the regular header (else footer) for even pages too.
export function withEven(regions: PageRegions): PageRegions {
	const kind = regions.has("header") ? "header" : "footer"

	return new Map([...regions, [`${kind}-left`, regions.get(kind) ?? "blank"]])
}

// A header's or footer's blocks as texts alike wherever they mean the same: its relationships by what they lead to, the ids
// a copy takes anew left out.
export function blockForms(document: XmlDocument, blocks: readonly number[], relationships: Relationships): string[] {
	return blocks.map(block =>
		canonicalElement(document, block)
			.replace(/( (?:embed|link|id|pict|href)=)"(rId[^"]*)"/gu, (_match, name: string, id: string) => {
				const relationship = relationships.get(id)

				return `${name}"${relationship === undefined ? id : relationship.target}"`
			})
			.replace(/(<(?:docPr|cNvPr|ins|del|rPrChange|pPrChange|tblPrChange)(?: [^>]*?)?) id="[^"]*"/gu, "$1")
			.replace(/ (?:paraId|textId)="[^"]*"/gu, "")
	)
}

// Whether something of a copied header or footer of text `a` is left in it as edited, text `b`: half of the shorter or more
// is the same from their ends on, and no letter or two alone. One without text has what it holds besides.
export function keepsCopied(a: string, b: string): boolean {
	const shorter = Math.min(a.length, b.length)
	let start = 0
	let end = 0

	while (start < shorter && a[start] === b[start]) start++
	while (end < shorter - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++

	return a === "" || ((start + end) * 2 >= shorter && start + end >= Math.min(3, a.length))
}
