import type { OdfElement } from "../odf/tree"
import { parseLength } from "../odf/units"
import type { XmlDocument } from "../xml/index"

// A drop cap (style:drop-cap, ODF 1.3 Part 3 §17.9): the paragraph's first characters, or its first word, enlarged
// over its first lines. WordprocessingML has it as a paragraph of its own before the text, framed (w:framePr
// w:dropCap, ECMA-376 Part 1 §17.3.1.11), with letters sized to those lines.
export interface DropCap {
	readonly lines: number
	readonly length: number | "word"
	// Points between the letters and the text.
	readonly distance: number
}

// Word offers a drop cap over at most ten lines.
const MAX_LINES = 10
// LibreOffice counts at most 255 characters.
const MAX_LENGTH = 255
// A line's height for its font size, and capital letters' height: LibreOffice sizes the letters from the first
// line's top to the last line's baseline.
const LINE_HEIGHT = 1.15
const CAP_HEIGHT = 0.7

// The drop cap a paragraph's properties (their children, resolved) give; undefined for none, or one of fewer than
// two lines or no characters (LibreOffice shows neither).
export function dropCapOf(children: readonly OdfElement[]): DropCap | undefined {
	const element = children.find(child => child.name === "style:drop-cap")

	if (element === undefined) return undefined

	const lines = Number(element.attributes.get("style:lines") ?? "1")
	const rawLength = element.attributes.get("style:length") ?? "1"
	const length = rawLength === "word" ? "word" : Number(rawLength)

	if (!Number.isInteger(lines) || lines < 2) return undefined
	if (length !== "word" && (!Number.isInteger(length) || length < 1)) return undefined

	return {
		lines: Math.min(lines, MAX_LINES),
		length: length === "word" ? length : Math.min(length, MAX_LENGTH),
		distance: Math.max(0, parseLength(element.attributes.get("style:distance")) ?? 0)
	}
}

// The letters' size (half-points) and their paragraph's exact line height (twips) for `lines` lines of text in
// `fontSize` points.
export function dropCapSize(fontSize: number, lines: number): { readonly size: number; readonly line: number } {
	const line = fontSize * LINE_HEIGHT
	const size = ((lines - 1) * line + CAP_HEIGHT * fontSize) / CAP_HEIGHT

	return { size: Math.min(3276, Math.max(2, Math.round(size * 2))), line: Math.round(lines * line * 20) }
}

// Run properties (w:rPr content) with the letters' size in place of any of their own: w:sz and w:szCs where
// CT_RPr has them (before w:highlight and what follows it).
export function withCapSize(rPr: string, size: number): string {
	const stripped = rPr.replace(/<w:szCs?\b[^>]*\/>/gu, "")
	const sizes = `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/>`
	const after = /<w:(?:highlight|u|effect|bdr|shd|fitText|vertAlign|rtl|cs|em|lang|eastAsianLayout|specVanish|oMath)\b/u.exec(stripped)

	return after === null ? stripped + sizes : stripped.slice(0, after.index) + sizes + stripped.slice(after.index)
}

// The paragraph a drop cap paragraph is written before carries this w:rsidR (a revision session, ECMA-376 Part 1
// §17.3.1.22, which carries no meaning): edits keep a paragraph's start tag, copies keep this mark with the drop
// cap paragraph's frame, and other new paragraphs have none, so a drop cap paragraph is one with the paragraph after
// it only while that is still the text it was written for (or a copy of it): joined into the drop cap paragraph,
// the text leaves the next paragraph unmarked, whatever its letters' formatting.
export const CAP_TEXT_RSID = "00D0CA90"

// Drop cap paragraphs of a WordprocessingML document (a w:p whose w:framePr has w:dropCap drop or margin) that
// their text paragraph follows, by that paragraph: the two are one ODF paragraph. Found once per document.
const ATTACHED = new WeakMap<XmlDocument, ReadonlyMap<number, number>>()
const NONE: ReadonlyMap<number, number> = new Map()

export function attachedCaps(document: XmlDocument): ReadonlyMap<number, number> {
	let out = ATTACHED.get(document)

	if (out !== undefined) return out

	const frame = document.nameIdOf("w:framePr")
	const found = new Map<number, number>()

	if (frame >= 0) {
		for (let node = 0; node < document.count; node++) {
			if (document.nameId(node) !== frame) continue

			const dropCap = document.attribute(node, "w:dropCap")
			const pPr = document.parent(node)
			const cap = pPr < 0 ? -1 : document.parent(pPr)

			if (
				(dropCap !== "drop" && dropCap !== "margin") ||
				cap < 0 ||
				document.localName(pPr) !== "pPr" ||
				document.localName(cap) !== "p"
			)
				continue

			const next = document.nextSiblingElement(cap)

			if (next >= 0 && document.localName(next) === "p" && document.attribute(next, "w:rsidR") === CAP_TEXT_RSID) found.set(next, cap)
		}
	}

	out = found.size === 0 ? NONE : found
	ATTACHED.set(document, out)

	return out
}

// The drop cap paragraph before `paragraph` that is one with it, -1 for none.
export function capBefore(document: XmlDocument, paragraph: number): number {
	return attachedCaps(document).get(paragraph) ?? -1
}

// Whether `node` is a drop cap paragraph a paragraph after it is one with.
export function isAttachedCap(document: XmlDocument, node: number): boolean {
	const caps = attachedCaps(document)

	if (caps.size === 0) return false

	const next = document.nextSiblingElement(node)

	return next >= 0 && caps.get(next) === node
}

// Whether `node` is a drop cap paragraph no paragraph is one with (a split left it apart, or its text was removed):
// an ODF paragraph has no such thing, so it is written and read as a plain paragraph, its frame, line spacing and
// letters' size the drop cap's.
export function isLoneCap(document: XmlDocument, node: number): boolean {
	if (document.localName(node) !== "p") return false

	const pPr = document.firstChildElement(node)

	if (pPr < 0 || document.localName(pPr) !== "pPr") return false

	for (let at = document.firstChildElement(pPr); at >= 0; at = document.nextSiblingElement(at)) {
		if (document.localName(at) !== "framePr") continue

		const dropCap = document.attribute(at, "w:dropCap")

		return (dropCap === "drop" || dropCap === "margin") && !isAttachedCap(document, node)
	}

	return false
}

// Markers a drop cap's letters keep in their place (the translator's Runs.addMarker).
const MARKERS: ReadonlySet<string> = new Set(["bookmarkStart", "bookmarkEnd", "commentRangeStart", "commentRangeEnd", "proofErr"])

// Whether a paragraph's content starts with text, past markers: where the translator takes a drop cap's letters.
export function startsWithText(document: XmlDocument, paragraph: number): boolean {
	return firstIsText(document, paragraph) === true
}

// true: text first; false: something else first; undefined: neither (only markers).
function firstIsText(document: XmlDocument, container: number): boolean | undefined {
	for (let at = document.firstChildElement(container); at >= 0; at = document.nextSiblingElement(at)) {
		const local = document.localName(at)

		if (local === "pPr" || local === "rPr" || MARKERS.has(local)) continue

		if (local === "r" || local === "ins" || local === "del") {
			const found = firstIsText(document, at)

			if (found !== undefined) return found

			continue
		}

		if (local === "t" || local === "delText") {
			if (document.firstChild(at) < 0) continue

			return true
		}

		return local === "softHyphen" || local === "noBreakHyphen"
	}

	return undefined
}
