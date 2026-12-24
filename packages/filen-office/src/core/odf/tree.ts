import { NodeKind, type Namespaces, type XmlDocument } from "../xml/index"
import { canonicalName, XML_EVENTS_NS } from "./namespaces"

// A small element as read: canonical names (see canonicalName), attributes in document order, child elements
// and character data. Used for the style parts only, which are small; document bodies are never built as trees.
export interface OdfElement {
	readonly name: string
	readonly attributes: ReadonlyMap<string, string>
	readonly children: readonly OdfElement[]
	// Character data directly inside the element, concatenated (number:text, text:bullet-char content).
	readonly text: string
	// The character data and child elements in document order, only for an element holding both; without it `text` and
	// `children` say all there is. A copy given other children leaves it out.
	readonly content?: readonly (string | OdfElement)[] | undefined
}

// Elements nested deeper are refused: style parts are shallow, and recursion depth stays bounded.
const MAX_DEPTH = 64

export class OdfTreeError extends Error {
	constructor(message: string) {
		super(message)

		this.name = "OdfTreeError"
	}
}

export function elementName(document: XmlDocument, namespaces: Namespaces, node: number): string {
	return canonicalName(namespaces.elementUri(node), document.localName(node))
}

// A script:event-name value (a qualified name, ODF 1.3 Part 3 §19.509) with its prefix resolved in `node`'s scope:
// "dom:click" for a click whatever prefix the file binds to the DOM events namespace, canonicalName's form for any other,
// and "{}name" for a prefix bound to nothing, which names no known event.
export function canonicalEventName(namespaces: Namespaces, node: number, value: string): string {
	const colon = value.indexOf(":")

	if (colon <= 0) return `{}${value}`

	const uri = namespaces.uri(node, value.slice(0, colon))
	const local = value.slice(colon + 1)

	if (uri === undefined) return `{}${value}`

	return uri === XML_EVENTS_NS ? `dom:${local}` : canonicalName(uri, local)
}

// The element's attributes by canonical name; namespace declarations are left out. `eventNames`: a script:event-name
// value is read with its prefix resolved (canonicalEventName), for trees that are read and never written back.
export function canonicalAttributes(document: XmlDocument, namespaces: Namespaces, node: number, eventNames = false): Map<string, string> {
	const out = new Map<string, string>()

	for (const { name, value } of document.attributes(node)) {
		if (name === "xmlns" || name.startsWith("xmlns:")) continue

		const colon = name.indexOf(":")

		if (colon < 0) {
			out.set(name, value)

			continue
		}

		const prefix = name.slice(0, colon)
		const local = name.slice(colon + 1)
		const uri = prefix === "xml" ? "http://www.w3.org/XML/1998/namespace" : namespaces.uri(node, prefix)

		const canonical = uri === "http://www.w3.org/XML/1998/namespace" ? `xml:${local}` : canonicalName(uri, local)

		out.set(canonical, eventNames && canonical === "script:event-name" ? canonicalEventName(namespaces, node, value) : value)
	}

	return out
}

export function readElement(
	document: XmlDocument,
	namespaces: Namespaces,
	node: number,
	depth: number = 0,
	eventNames = false
): OdfElement {
	if (depth > MAX_DEPTH) throw new OdfTreeError("Style markup nested too deeply")

	const children: OdfElement[] = []
	let text = ""

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		const kind = document.kind(child)

		if (kind === NodeKind.Element) children.push(readElement(document, namespaces, child, depth + 1, eventNames))
		else if (kind === NodeKind.Text || kind === NodeKind.CData) text += document.text(child)
	}

	const name = elementName(document, namespaces, node)
	const attributes = canonicalAttributes(document, namespaces, node, eventNames)
	// White space between the elements of markup laid out over lines is no text, but in a paragraph it is.
	const mixed = children.length > 0 && text !== "" && (name.startsWith("text:") || text.trim() !== "")

	return mixed
		? { name, attributes, children, text, content: mixedContent(document, node, children) }
		: { name, attributes, children, text }
}

function mixedContent(document: XmlDocument, node: number, children: readonly OdfElement[]): (string | OdfElement)[] {
	const out: (string | OdfElement)[] = []
	let index = 0

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		const kind = document.kind(child)

		if (kind === NodeKind.Text || kind === NodeKind.CData) out.push(document.text(child))
		else if (kind === NodeKind.Element) {
			const element = children[index++]

			if (element !== undefined) out.push(element)
		}
	}

	return out
}

export function childNamed(element: OdfElement, name: string): OdfElement | undefined {
	return element.children.find(child => child.name === name)
}
