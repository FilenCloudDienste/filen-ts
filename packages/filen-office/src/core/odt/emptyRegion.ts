import { decodeUtf8, type XmlDocument } from "../xml/index"
import { blockXml, paragraph, type Block } from "./flow"
import { twips } from "./wml"

// A paragraph exactly `points` tall: the spacing between a header (footer) and the body.
export function spacerParagraph(points: number): Block {
	return paragraph(
		`<w:spacing w:before="0" w:after="0" w:line="${Math.max(1, twips(points))}" w:lineRule="exact"/>`,
		'<w:sz w:val="2"/>',
		""
	)
}

// The twips a paragraph stands for as such a one (spacerParagraph); 0 for any other.
export function spacerGap(document: XmlDocument, paragraph: number): number {
	const only = (node: number, local: string): number => {
		const child = node < 0 ? -1 : document.firstChildElement(node)

		return child >= 0 && document.localName(child) === local && document.nextSiblingElement(child) < 0 ? child : -1
	}
	const pPr = paragraph < 0 || document.localName(paragraph) !== "p" ? -1 : only(paragraph, "pPr")
	const first = pPr < 0 ? -1 : document.firstChildElement(pPr)
	// One a save wrote names the default paragraph style.
	const spacing = first >= 0 && document.localName(first) === "pStyle" ? document.nextSiblingElement(first) : first
	const mark = spacing < 0 ? -1 : document.nextSiblingElement(spacing)

	if (mark < 0 || document.localName(spacing) !== "spacing" || document.localName(mark) !== "rPr") return 0
	if (document.nextSiblingElement(mark) >= 0 || document.attribute(only(mark, "sz"), "w:val") !== "2") return 0

	const [before, after, rule, line] = ["before", "after", "lineRule", "line"].map(name => document.attribute(spacing, `w:${name}`))

	return before === "0" && after === "0" && rule === "exact" ? Math.max(0, Number(line) || 0) : 0
}

// The header or footer standing for one a page style does not have (Pages.emptyRegion): it shows nothing and takes no
// room, and has no element in the document a save could write its text to.
export const EMPTY_REGION = blockXml(spacerParagraph(0))

// What one reads as in the proof of a save: the same as none.
export const NO_REGION = "none"

// Whether a header or footer part is one.
export function isEmptyRegion(document: XmlDocument): boolean {
	const root = document.documentElement()
	const start = document.contentStart(root)
	const end = document.contentEnd(root)

	// ASCII: as many bytes as characters.
	return end - start === EMPTY_REGION.length && decodeUtf8(document.bytes.subarray(start, end)) === EMPTY_REGION
}
