import type { XmlDocument } from "../xml/index"

// The non-visual properties of a drawing's objects (ECMA-376 Part 1 §20.1.2.2.8 cNvPr): a shape's, connector's,
// picture's or group's are under its nv*Pr, a Word shape's (wps:cNvPr) and a Word drawing's (wp:docPr, §20.4.2.5) in it
// directly.

// The cNvPr (or docPr) of an object element, -1 for none.
export function cNvPrOf(document: XmlDocument, element: number): number {
	for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "cNvPr" || local === "docPr") return child
		if (!local.startsWith("nv") || !local.endsWith("Pr")) continue

		for (let inner = document.firstChildElement(child); inner >= 0; inner = document.nextSiblingElement(inner))
			if (document.localName(inner) === "cNvPr") return inner
	}

	return -1
}

// Whether an object element is hidden: not drawn.
export function isHidden(document: XmlDocument, element: number): boolean {
	const named = cNvPrOf(document, element)

	return named >= 0 && /^(1|true)$/.test(document.attribute(named, "hidden") ?? "")
}
