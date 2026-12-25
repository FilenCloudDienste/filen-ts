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
