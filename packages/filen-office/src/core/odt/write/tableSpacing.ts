import type { XmlDocument } from "../../xml/index"
import { isLoneCap } from "../dropCap"
import type { OdtTableSpacing } from "../types"
import { equalBytes } from "./edited"
import { childNamed, sectionCarrier, type PropertyValue, type Props, type StyleChains } from "./meaning"

// A table's space above and below (fo:margin-top/bottom) as a save writes it. The translation adds it to the
// paragraph beside the table in the body (Translator.spaceTable); a paragraph written from the edit has that space
// taken out again, so reading the file again adds it once. Where the edit leaves less space beside a table than the
// table's own (a paragraph moved or deleted, its space lowered), the table is written with what the edit shows.

// Twips a paragraph's space above (`before`, the table before it) and below (`after`, the table after it) owe tables.
export interface SpacingShift {
	readonly before: number
	readonly after: number
	// The edit gave its style another space above or below: what it shows, beside a table, is its own.
	readonly restyled?: boolean
}

function isParagraph(document: XmlDocument, node: number | undefined): node is number {
	return node !== undefined && node >= 0 && document.localName(node) === "p"
}

// A paragraph ending a section takes no space above a table (the table starts a page of its own).
function endsSection(document: XmlDocument, paragraph: number): boolean {
	const pPr = childNamed(document, paragraph, "pPr")

	return pPr >= 0 && childNamed(document, pPr, "sectPr") >= 0
}

function add(shifts: Map<number, SpacingShift>, paragraph: number, before: number, after: number): void {
	const known = shifts.get(paragraph)

	shifts.set(paragraph, { before: (known?.before ?? 0) + before, after: (known?.after ?? 0) + after })
}

export interface SpacingBody {
	readonly tBody: XmlDocument
	readonly eBody: XmlDocument
	readonly tBlocks: readonly number[]
	readonly eBlocks: readonly number[]
}

export class TableSpacing {
	// What each paragraph of the translation and of the edit owes the tables beside it.
	private readonly tShifts = new Map<number, SpacingShift>()
	private readonly eShifts = new Map<number, SpacingShift>()
	// Translated tables (w:tbl) written with less space than their source's, and the space they keep.
	readonly reduced = new Map<number, OdtTableSpacing>()
	// The space above and below the edit leaves each table (w:tbl) of the source's, by where it now stands.
	readonly tables = new Map<number, OdtTableSpacing>()
	// Edited paragraphs that owe tables another space than the source's they are, or may (one split off, moved, or another
	// table, now beside them): as they show they are to be written anew.
	readonly respaced = new Set<number>()
	// Whether some of them are only for the space their style shows, which the edit changed.
	restyled = false
	private readonly body: SpacingBody
	private readonly pair: (was: readonly number[], now: readonly number[]) => readonly number[]
	// The edited tables those between two matched blocks became (by index), by where they start.
	private readonly between = new Map<number, ReadonlyMap<number, number>>()
	// The tables of the source and of the edit, by index, matched with none of the other's.
	private unmatched: { readonly source: readonly number[]; readonly edited: readonly number[] } | undefined

	// `match`: each translated block's edited block (-1: none), in order; `pair`: which of the edit's tables each of the
	// translation's became, by what they show, as the writer pairs them (-1: none); `was`: the translation's styles, where
	// the edit changed any.
	constructor(
		body: SpacingBody,
		spacing: ReadonlyMap<number, OdtTableSpacing>,
		match: Int32Array,
		chains: StyleChains,
		pair: (was: readonly number[], now: readonly number[]) => readonly number[],
		was?: StyleChains
	) {
		this.body = body
		this.pair = pair

		const { tBody, eBody, tBlocks, eBlocks } = body

		for (const [index, space] of spacing) {
			const before = tBlocks[index - 1]
			const after = tBlocks[index + 1]

			if (space.top > 0 && isParagraph(tBody, before) && !endsSection(tBody, before)) add(this.tShifts, before, 0, space.top)
			if (space.bottom > 0 && isParagraph(tBody, after) && !sectionCarrier(tBody, after)) add(this.tShifts, after, space.bottom, 0)

			const edited = this.editedTable(index, match)
			const table = tBlocks[index] ?? -1

			// Each of the edit's is one of the source's.
			if (edited < 0 || this.tables.has(eBlocks[edited] ?? -1)) continue

			const above = eBlocks[edited - 1]
			const below = eBlocks[edited + 1]
			let top = space.top
			let bottom = space.bottom

			if (top > 0 && isParagraph(eBody, above) && !endsSection(eBody, above)) {
				top = Math.min(top, shown(eBody, above, "after", chains))
				add(this.eShifts, above, 0, top)
			}

			if (bottom > 0 && isParagraph(eBody, below) && !sectionCarrier(eBody, below)) {
				bottom = Math.min(bottom, shown(eBody, below, "before", chains))
				add(this.eShifts, below, bottom, 0)
			}

			this.tables.set(eBlocks[edited] ?? -1, { top, bottom })

			if (top !== space.top || bottom !== space.bottom) this.reduced.set(table, { top, bottom })
		}

		if (was !== undefined)
			for (const [paragraph, shift] of this.eShifts)
				if (["before", "after"].some(side => styled(eBody, paragraph, side, was) !== styled(eBody, paragraph, side, chains))) {
					this.eShifts.set(paragraph, { ...shift, restyled: true })
					this.restyled = true
				}

		tBlocks.forEach((block, index) => {
			const edited = eBlocks[match[index] ?? -1]

			if (edited !== undefined && !this.owesAsMuch(block, edited)) this.respaced.add(edited)
		})

		// One moved beside a table, or away from one, is matched with none and may stand for the source's it was.
		if (tBlocks.some((block, index) => (match[index] ?? -1) < 0 && this.tShifts.has(block)) || this.eShifts.size > 0) {
			const matched = new Set(match)

			eBlocks.forEach((block, index) => {
				if (!matched.has(index) && isParagraph(eBody, block)) this.respaced.add(block)
			})
		}
	}

	// The edited block a translated table became: the one matched with it, else the one most like it among the
	// unmatched tables between the matched blocks around it (as a rewrite pairs them).
	private editedTable(index: number, match: Int32Array): number {
		const { tBody, eBody, tBlocks, eBlocks } = this.body
		const matched = match[index] ?? -1

		if (matched >= 0) return eDocTable(eBody, eBlocks, matched)

		let from = index - 1

		while (from >= 0 && (match[from] ?? -1) < 0) from--

		let to = index + 1

		while (to < tBlocks.length && (match[to] ?? -1) < 0) to++

		let paired = this.between.get(from)

		if (paired === undefined) {
			const tables = (document: XmlDocument, blocks: readonly number[], start: number, end: number): number[] =>
				Array.from({ length: Math.max(0, end - start) }, (_unused, k) => start + k).filter(
					k => document.localName(blocks[k] ?? -1) === "tbl"
				)
			const was = tables(tBody, tBlocks, from + 1, to)
			const now = tables(
				eBody,
				eBlocks,
				from < 0 ? 0 : (match[from] ?? -1) + 1,
				to < tBlocks.length ? (match[to] ?? eBlocks.length) : eBlocks.length
			)
			const became = new Map<number, number>()

			this.pair(
				was.map(k => tBlocks[k] ?? -1),
				now.map(k => eBlocks[k] ?? -1)
			).forEach((at, k) => {
				if (at >= 0) became.set(was[k] ?? -1, now[at] ?? -1)
			})

			paired = became
			this.between.set(from, paired)
		}

		const between = paired.get(index)

		if (between !== undefined) return between

		// One a paragraph moved past: as it was, else in its order among those matched with none.
		if (this.unmatched === undefined) {
			const matches = new Set(match)

			this.unmatched = {
				source: [...tBlocks.keys()].filter(k => tBody.localName(tBlocks[k] ?? -1) === "tbl" && (match[k] ?? -1) < 0),
				edited: [...eBlocks.keys()].filter(k => eBody.localName(eBlocks[k] ?? -1) === "tbl" && !matches.has(k))
			}
		}

		const { source, edited } = this.unmatched
		const raw = tBody.raw(tBlocks[index] ?? -1)
		const same = edited.find(k => equalBytes(eBody.raw(eBlocks[k] ?? -1), raw))

		return same ?? (source.length === edited.length ? (edited[source.indexOf(index)] ?? -1) : -1)
	}

	// Whether edited paragraph `e` owes the tables beside it what the source's it is written from, `t`, did.
	owesAsMuch(t: number, e: number): boolean {
		const was = this.tShifts.get(t)
		const now = this.eShifts.get(e)

		return now?.restyled !== true && (was?.before ?? 0) === (now?.before ?? 0) && (was?.after ?? 0) === (now?.after ?? 0)
	}

	// What a paragraph of the translation (tBody) or the edit (eBody) owes the tables beside it; undefined: nothing.
	shift(document: XmlDocument, paragraph: number): SpacingShift | undefined {
		if (document === this.body.eBody) return this.eShifts.get(paragraph)
		if (document === this.body.tBody) return this.tShifts.get(paragraph)

		return undefined
	}
}

function eDocTable(eBody: XmlDocument, eBlocks: readonly number[], index: number): number {
	return eBody.localName(eBlocks[index] ?? -1) === "tbl" ? index : -1
}

// A paragraph's space above or below as the edit shows it (twips); a drop cap apart from any text has its style's.
function shown(document: XmlDocument, paragraph: number, side: "before" | "after", chains: StyleChains): number {
	const pPr = childNamed(document, paragraph, "pPr")
	const own = pPr < 0 || isLoneCap(document, paragraph) ? -1 : childNamed(document, pPr, "spacing")
	const value = own < 0 ? undefined : document.attribute(own, `w:${side}`)

	return Math.max(0, value === undefined ? styled(document, paragraph, side, chains) : Number(value) || 0)
}

// The space above or below a paragraph's style gives (twips).
function styled(document: XmlDocument, paragraph: number, side: string, chains: StyleChains): number {
	const pPr = childNamed(document, paragraph, "pPr")
	const style = pPr < 0 ? -1 : childNamed(document, pPr, "pStyle")
	const spacing = chains.paragraph(style < 0 ? undefined : document.attribute(style, "w:val")).pPr.get("spacing")

	return Number(spacing?.attributes.get(side) ?? "0") || 0
}

// Paragraph properties less what tables beside it add, both sides then its own (`inherited`: its style's spacing).
export function withoutTableSpacing(props: Props, shift: SpacingShift, inherited: PropertyValue | undefined): Props {
	const own = props.get("spacing")
	const attributes = new Map(own?.attributes ?? [])

	for (const [side, by] of [
		["before", shift.before],
		["after", shift.after]
	] as const) {
		const value = Number(attributes.get(side) ?? inherited?.attributes.get(side) ?? "0") || 0

		attributes.set(side, String(Math.max(0, value - by)))
	}

	const out: Props = new Map(props)

	out.set("spacing", { attributes, children: own?.children ?? "" })

	return out
}
