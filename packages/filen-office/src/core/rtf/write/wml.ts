import type { XmlDocument } from "../../xml/index"

// WordprocessingML reading the writer (emit.ts) and the proof (digest.ts) must agree on: one copy for both.

// A toggle's w:val that turns it off.
export const OFF = new Set(["0", "false", "off"])
// Elements holding a run's text.
export const TEXT = new Set(["t", "delText", "instrText", "delInstrText"])

// Whether a text element keeps its edge whitespace (xml:space="preserve" on it or the nearest ancestor setting it).
export function preserves(document: XmlDocument, node: number): boolean {
	for (let at = node; at > 0; at = document.parent(at)) {
		const space = document.attribute(at, "xml:space")

		if (space !== undefined) return space === "preserve"
	}

	return false
}

export function childNamed(document: XmlDocument, node: number, local: string): number {
	if (node < 0) return -1

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
		if (document.localName(child) === local) return child

	return -1
}

// Whether text that states no w:rtl is right-to-left by its w:rStyle and its paragraph's w:pStyle (undefined: none).
export type StyleDirection = (character: string | undefined, paragraph: string | undefined) => boolean

// What a w:rPr without a w:rtl of its own takes from the styles of its run and paragraph; false outside a paragraph.
export function inheritedRtl(document: XmlDocument, rPr: number, styles: StyleDirection | undefined): boolean {
	if (styles === undefined) return false

	let paragraph = rPr

	while (paragraph >= 0 && document.localName(paragraph) !== "p") paragraph = document.parent(paragraph)

	return paragraph >= 0 && styles(styleOf(document, rPr, "rStyle"), paragraphStyle(document, paragraph))
}

export function paragraphStyle(document: XmlDocument, paragraph: number): string | undefined {
	return styleOf(document, childNamed(document, paragraph, "pPr"), "pStyle")
}

function styleOf(document: XmlDocument, properties: number, local: string): string | undefined {
	const style = childNamed(document, properties, local)

	return style < 0 ? undefined : document.attribute(style, "w:val")
}

// The first element named `local` below `node`, depth first.
export function descendant(document: XmlDocument, node: number, local: string): number {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local) return child

		const found = descendant(document, child, local)

		if (found >= 0) return found
	}

	return -1
}
