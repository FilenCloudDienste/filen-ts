import type { XmlDocument } from "../../xml/index"
import { childNamed } from "./meaning"

// How the lists of a translated or edited body go on from each other: what a text:list's start tag states with
// text:continue-numbering and text:continue-list (Part 3 §19.785, §19.786).

// The w:num a paragraph's own numbering names, and its level there.
export function numIdOf(document: XmlDocument, paragraph: number): string | undefined {
	const numPr = numPrOf(document, paragraph)

	return numPr < 0 ? undefined : document.attribute(childNamed(document, numPr, "numId"), "w:val")
}

function levelOf(document: XmlDocument, paragraph: number): number {
	const numPr = numPrOf(document, paragraph)

	return numPr < 0 ? 0 : Number(document.attribute(childNamed(document, numPr, "ilvl"), "w:val") ?? "0") || 0
}

function numPrOf(document: XmlDocument, paragraph: number): number {
	const pPr = childNamed(document, paragraph, "pPr")

	return pPr < 0 ? -1 : childNamed(document, pPr, "numPr")
}

// A w:num's definition, and the values it restarts levels at (w:startOverride), by ilvl.
export interface ListRestarts {
	readonly abstract: string
	readonly starts: ReadonlyMap<number, number>
}

export function listRestarts(numbering: XmlDocument | undefined): Map<string, ListRestarts> {
	const out = new Map<string, ListRestarts>()

	if (numbering === undefined) return out

	const root = numbering.documentElement()

	for (let num = numbering.firstChildElement(root); num >= 0; num = numbering.nextSiblingElement(num)) {
		if (numbering.localName(num) !== "num") continue

		const starts = new Map<number, number>()

		for (let override = numbering.firstChildElement(num); override >= 0; override = numbering.nextSiblingElement(override)) {
			const start = numbering.localName(override) === "lvlOverride" ? childNamed(numbering, override, "startOverride") : -1
			const value = start < 0 ? Number.NaN : Number(numbering.attribute(start, "w:val"))

			if (Number.isInteger(value)) starts.set(Number(numbering.attribute(override, "w:ilvl") ?? "0"), value)
		}

		out.set(numbering.attribute(num, "w:numId") ?? "", {
			abstract: numbering.attribute(childNamed(numbering, num, "abstractNumId"), "w:val") ?? "",
			starts
		})
	}

	return out
}

export interface ListFlow {
	// By paragraph (in tables too), the w:num numbering the last list paragraph before it.
	readonly before: ReadonlyMap<number, string | undefined>
	// Each w:num's first paragraph.
	readonly first: ReadonlyMap<string, number>
	// Where a w:num takes over the count of another of its definition: its first paragraph, that other w:num, and the
	// levels, down to the paragraph's, that go on.
	readonly over: ReadonlyMap<number, { readonly from: string; readonly levels: readonly number[] }>
	// Paragraphs that begin their level again below one of a higher level, under a w:num that restarts the level and numbered
	// it before: they count from that value again (ECMA-376 Part 1 §17.9.27).
	readonly again: ReadonlySet<number>
}

// `outline`: whether a w:num is the outline's, which no list continues.
export function listFlow(
	document: XmlDocument,
	blocks: readonly number[],
	restarts: ReadonlyMap<string, ListRestarts>,
	outline: (numId: string) => boolean
): ListFlow {
	const before = new Map<number, string | undefined>()
	const first = new Map<string, number>()
	const over = new Map<number, { from: string; levels: number[] }>()
	const again = new Set<number>()
	// Per definition, the levels numbered since the last paragraph of a higher one (a bit each); and per w:num those it
	// numbered.
	const open = new Map<string, number>()
	const numbered = new Map<string, number>()
	// The w:num each definition last counted with.
	const counted = new Map<string, string>()
	let last: string | undefined
	const visit = (node: number): void => {
		if (document.localName(node) === "p") {
			before.set(node, last)

			const numId = numIdOf(document, node)

			if (numId === undefined) return

			const list = restarts.get(numId)

			if (list !== undefined) {
				const ilvl = levelOf(document, node)
				const bit = 1 << ilvl
				const [levels, by] = [open.get(list.abstract) ?? 0, numbered.get(numId) ?? 0]

				if ((levels & bit) === 0 && (by & bit) !== 0 && list.starts.has(ilvl)) again.add(node)

				open.set(list.abstract, (levels & (bit - 1)) | bit)
				numbered.set(numId, by | bit)
			}

			if (!first.has(numId)) {
				first.set(numId, node)

				const from = list === undefined ? undefined : counted.get(list.abstract)
				const levels: number[] = []

				// Deeper levels start again under the paragraph's own.
				for (let ilvl = levelOf(document, node); ilvl >= 0; ilvl--) if (list?.starts.has(ilvl) !== true) levels.push(ilvl)

				if (from !== undefined && levels.length > 0) over.set(node, { from, levels })
			}

			if (list !== undefined) counted.set(list.abstract, numId)
			if (numId !== "0" && !outline(numId)) last = numId

			return
		}

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) visit(child)
	}

	for (const block of blocks) visit(block)

	return { before, first, over, again }
}

// Whether a list goes on from the lists before its first paragraph alike in two bodies.
export function sameFlow(
	a: { readonly flow: ListFlow; readonly document: XmlDocument; readonly paragraph: number },
	b: { readonly flow: ListFlow; readonly document: XmlDocument; readonly paragraph: number }
): boolean {
	const key = ({ flow, document, paragraph }: typeof a): string => {
		const numId = numIdOf(document, paragraph) ?? ""
		const over = flow.over.get(paragraph)

		return `${numId}|${flow.before.get(paragraph) ?? ""}|${flow.first.get(numId) === paragraph}|${over?.from ?? ""}|${over?.levels.join(" ") ?? ""}`
	}

	return key(a) === key(b)
}
