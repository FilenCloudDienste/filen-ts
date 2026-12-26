import { elementName } from "../../odf/index"
import type { XmlDocument } from "../../xml/index"
import { capBefore, isAttachedCap, isLoneCap } from "../dropCap"
import { hasDeletedMark } from "./emit"
import { TOC_INDEXES, tocSpans } from "./indexSpans"
import { matchBlocks } from "./match"
import type { OdtPlan, Unit } from "./plan"

// Where a paragraph mark an edit deleted has no paragraph to join in the source: a text:section, an index and a block the
// writer keeps as it is take none in and give none away, a page-anchored frame between two paragraphs stays there, and drop
// cap letters start a paragraph. The translation tells neither of the first two nor the frame's place, so each edited
// paragraph is found in the source.

const NO_BLOCKS: ReadonlySet<string> = new Set(["sectPr", "bookmarkStart", "bookmarkEnd", "proofErr"])
const INSERTIONS: ReadonlySet<string> = new Set(["w:ins", "w:moveTo"])
const TEXT: ReadonlySet<string> = new Set(["w:t", "w:delText"])

// The top-level blocks of a body with their insertions left out, as tracking leaves the source's: what each shows then, and
// where among the body's blocks it ends (paragraphs that inserted marks part are one).
interface KeptBlocks {
	readonly keys: string[]
	readonly ends: number[]
}

// Whether a paragraph of `edited`, the body of the edit, is one whose mark cannot be deleted in the source.
export function apartMarks(plan: OdtPlan, edited: XmlDocument, source: XmlDocument): (paragraph: number) => boolean {
	const blocks = blocksOf(edited)
	const places = new Map(blocks.map((block, place) => [block, place]))
	const was = blocksOf(source)
	const found = sourcePlaces(keptBlocks(source, was), keptBlocks(edited, blocks), blocks.length)
	const units = plan.units.filter(({ origin }) => origin.count > 0)
	const unitOf = (place: number): Unit | undefined => {
		let low = 0
		let high = units.length

		while (low < high) {
			const middle = (low + high) >> 1

			if ((units[middle]?.origin.first ?? 0) <= place) low = middle + 1
			else high = middle
		}

		return place < 0 ? undefined : units[low - 1]
	}
	let spans: readonly (readonly [number, number])[] | undefined
	// Whether the paragraph at `place` cannot leave the unit it is in, nor one come into it. An index whose field the edit took
	// away is none any more.
	const closed = (unit: Unit, place: number): boolean => {
		const { document, namespaces, node, opaque, structural } = plan.tree(unit)

		if (opaque !== undefined || plan.lossy(unit) !== undefined) return true
		if (!structural || !TOC_INDEXES.has(elementName(document, namespaces, node))) return structural

		return (spans ??= tocSpans(edited, blocks, true)).some(([first, last]) => place >= first && place <= last)
	}

	return paragraph => {
		const place = places.get(paragraph)

		if (place === undefined) return false
		if (startsLetters(edited, blocks[place + 1] ?? -1)) return true

		const at = found[place] ?? -1
		const next = found[place + 1] ?? -1

		// One the source has deleted already, in one element with the paragraph after it.
		if (hasDeletedMark(source, was[at] ?? -1) || hasDeletedMark(source, was[next - 1] ?? -1)) return false

		const unit = unitOf(at)
		const after = unitOf(next)

		return (
			(unit !== undefined && closed(unit, place)) ||
			(after !== undefined &&
				after !== unit &&
				(closed(after, place + 1) || (after.origin.first === next && followsFrame(plan, after))))
		)
	}
}

// Whether a paragraph starts with drop cap letters that no deletion took: a paragraph joined to the one before it has none.
function startsLetters(document: XmlDocument, block: number): boolean {
	if (block < 0) return false
	if (isLoneCap(document, block)) return true

	const cap = capBefore(document, block)

	for (let child = cap < 0 ? -1 : document.firstChildElement(cap); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === "r") return true

	return false
}

// Whether a page-anchored frame, which has no block, is right before a unit.
function followsFrame(plan: OdtPlan, unit: Unit): boolean {
	for (let index = unit.index - 1; index >= 0; index--) {
		const before = plan.units[index]

		if (before === undefined || before.origin.count > 0) return false

		const { document, namespaces, node } = plan.tree(before)

		if (node >= 0 && /^(?:draw|dr3d):/u.test(elementName(document, namespaces, node))) return true
	}

	return false
}

function blocksOf(document: XmlDocument): number[] {
	const root = document.documentElement()
	const blocks: number[] = []

	for (let body = document.firstChildElement(root); body >= 0; body = document.nextSiblingElement(body)) {
		if (document.localName(body) !== "body") continue

		for (let block = document.firstChildElement(body); block >= 0; block = document.nextSiblingElement(block))
			if (!NO_BLOCKS.has(document.localName(block)) && !isAttachedCap(document, block)) blocks.push(block)
	}

	return blocks
}

// The place among the source's blocks each of the edited ones (`count`) had (-1: none known): that of the one that shows the
// same without what was inserted, or, where as many blocks are left between two of those on both sides, of the one in its
// place.
function sourcePlaces(was: KeptBlocks, now: KeptBlocks, count: number): Int32Array {
	const out = new Int32Array(count).fill(-1)
	const match = matchBlocks(was.keys, now.keys)
	const pair = (k: number, at: number): void => {
		out.fill(was.ends[k] ?? -1, (now.ends[at - 1] ?? -1) + 1, (now.ends[at] ?? -1) + 1)
	}
	let lastWas = -1
	let lastNow = -1

	for (let k = 0; k <= match.length; k++) {
		const at = k < match.length ? (match[k] ?? -1) : now.keys.length

		if (at < 0) continue
		if (k - lastWas === at - lastNow) for (let past = 1; lastWas + past < k; past++) pair(lastWas + past, lastNow + past)
		if (k < match.length) pair(k, at)

		lastWas = k
		lastNow = at
	}

	return out
}

function keptBlocks(document: XmlDocument, blocks: readonly number[]): KeptBlocks {
	const keys: string[] = []
	const ends: number[] = []
	let text = ""

	blocks.forEach((block, place) => {
		if (document.localName(block) !== "p") text = `<${document.localName(block)}>`
		else {
			const kept = keptText(document, block)

			text += kept.text

			if (kept.inserted) return
		}

		keys.push(text)
		ends.push(place)
		text = ""
	})

	return { keys, ends }
}

// A paragraph's text but what was inserted, and whether its mark was.
function keptText(document: XmlDocument, paragraph: number): { readonly text: string; readonly inserted: boolean } {
	const end = document.end(paragraph)
	let text = ""
	let inserted = false

	for (let node = paragraph + 1; node < document.count && document.start(node) < end; node++) {
		const name = document.name(node)

		if (TEXT.has(name)) text += document.textContent(node)
		else if (INSERTIONS.has(name)) {
			const holder = document.parent(node)

			if (document.isSelfClosing(node))
				inserted ||= document.name(holder) === "w:rPr" && document.parent(document.parent(holder)) === paragraph

			const past = document.end(node)

			while (node + 1 < document.count && document.start(node + 1) < past) node++
		}
	}

	return { text, inserted }
}
