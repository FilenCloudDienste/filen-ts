import { canonicalAttributes, elementName } from "../../odf/index"
import { decodeUtf8, Namespaces, type XmlDocument } from "../../xml/index"
import { placedBy, type PictureSize, type ShapeReader } from "../frames"
import { esc, escText } from "../wml"
import { attributeOf, canonicalAttribute } from "./plan"

// The source's own frame of a changed drawing, written again with only what the edit changed: its attributes, its
// automatic graphic style as a copy, its title or description. What the translation does not carry (an embedded
// object, a second picture, a link around it, borders, shadows, colour adjustments) stays as the source has it.

export interface SourceElement {
	readonly document: XmlDocument
	readonly namespaces: Namespaces
	readonly node: number
}

export interface DrawnElement {
	// A drawing's own element: its draw:frame or shape, or a draw:g read as one drawing.
	readonly element: SourceElement
	// The draw:a nearest around it.
	readonly link: SourceElement | undefined
}

export interface DrawingSource extends DrawnElement {
	// What it translated to.
	readonly document: XmlDocument
	readonly drawing: number
	// The page's setup changed: an optimal wrap (style:wrap "dynamic") may now show on another side.
	readonly pageChanged: boolean
	// The package entry a picture relationship of the translation stands for, and the picture's own size.
	picture(relationship: string): { readonly href: string; readonly size: PictureSize | undefined }
	// The automatic graphic style of this name where the element is.
	style(name: string): SourceElement | undefined
	// The graphic properties it has, those its style takes from others too.
	graphic(): ReadonlyMap<string, string>
	// An automatic graphic style written by `make` for the name it gets, one for each `key`: that name.
	styleElement(key: string, make: (name: string) => string): string
}

// Attributes by canonical name; undefined: none.
export type Changes = ReadonlyMap<string, string | undefined>

const OBJECTS: ReadonlySet<string> = new Set(["draw:object", "draw:object-ole", "draw:plugin", "draw:applet"])

const named = (element: SourceElement, node: number): string => elementName(element.document, element.namespaces, node)

function* children({ document, node }: SourceElement): Generator<number, void> {
	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) yield child
}

// Whether a group is read as one drawing (frames.ts drawsAsOne); `placed`: a group around it places it.
export type ReadAsOne = (group: SourceElement, placed: boolean) => boolean

// The drawings a source element translates to (frames.ts translate): itself, or those a link (draw:a, ODF 1.3 Part 3
// §10.4.12) or a group read as its members holds. `outer`: the attributes of the group that places it.
export function drawnElements(
	element: SourceElement,
	asOne: ReadAsOne,
	link?: SourceElement,
	outer?: ReadonlyMap<string, string>
): DrawnElement[] {
	const name = named(element, element.node)

	if (!name.startsWith("draw:") && !name.startsWith("dr3d:")) return []

	let around = outer

	if (name === "draw:g") {
		const own = shapeReader(element).attributes(element.node)
		const placed = placedBy(outer, own)

		if (asOne(element, placed)) return [{ element, link }]
		if (!placed) around = own
	} else if (name !== "draw:a") return [{ element, link }]

	return [...children(element)].flatMap(node => drawnElements({ ...element, node }, asOne, name === "draw:a" ? element : link, around))
}

// The group (a draw:g not anchored as a character) an element is, or a link holds alone; undefined for any other.
export function groupIn(element: SourceElement, link?: SourceElement): DrawnElement | undefined {
	const name = named(element, element.node)

	if (name === "draw:g") return sourceAttribute(element, "text:anchor-type") === "as-char" ? undefined : { element, link }

	const [only, second] = name === "draw:a" ? children(element) : []

	return only === undefined || second !== undefined ? undefined : groupIn({ ...element, node: only }, element)
}

// Whether an element is in a group, or in a link that is.
export function inGroup(element: SourceElement): boolean {
	const node = element.document.parent(element.node)
	const name = node < 0 ? "" : named(element, node)

	return name === "draw:g" || (name === "draw:a" && inGroup({ ...element, node }))
}

// Whether an element holds an embedded object, at any depth.
export function holdsObject(element: SourceElement): boolean {
	for (const node of children(element)) if (OBJECTS.has(named(element, node)) || holdsObject({ ...element, node })) return true

	return false
}

// Whether an element is a frame of anything but text: a picture, an object, or both.
export function framesPicture(element: SourceElement): boolean {
	return named(element, element.node) === "draw:frame" && textBoxOf(element) < 0
}

// The draw:text-box a frame holds its text in, or -1.
export function textBoxOf(element: SourceElement): number {
	return [...children(element)].find(node => named(element, node) === "draw:text-box") ?? -1
}

export function sourceAttribute({ document, namespaces, node }: SourceElement, name: string): string | undefined {
	return attributeOf(document, namespaces, node, name)
}

// A source element as the translation reads a shape.
export function shapeReader({ document, namespaces }: SourceElement): ShapeReader {
	return {
		document,
		name: node => elementName(document, namespaces, node),
		attributes: node => canonicalAttributes(document, namespaces, node)
	}
}

function attributes(changes: Changes): string {
	return [...changes].map(([name, value]) => (value === undefined ? "" : ` ${name}="${esc(value)}"`)).join("")
}

interface Splice {
	readonly from: number
	readonly to: number
	readonly text: string
}

function spliced(document: XmlDocument, from: number, to: number, splices: readonly Splice[]): string {
	let out = ""
	let at = from

	for (const splice of splices) {
		out += decodeUtf8(document.bytes, at, splice.from) + splice.text
		at = splice.to
	}

	return out + decodeUtf8(document.bytes, at, to)
}

// An element with `changes` to its attributes and `splices` (in order) to its content.
function changed(element: SourceElement, changes: Changes, splices: readonly Splice[], declarations = ""): string {
	const { document, namespaces, node } = element
	const left = new Map(changes)
	const name = document.name(node)
	let out = `<${name}${declarations}`

	for (const attribute of document.attributes(node)) {
		if (attribute.name.startsWith("xmlns") && declarations.includes(` ${attribute.name}=`)) continue

		const canonical = canonicalAttribute(namespaces, node, attribute.name)
		const value = left.has(canonical) ? left.get(canonical) : attribute.value

		left.delete(canonical)

		if (value !== undefined) out += ` ${attribute.name}="${esc(value)}"`
	}

	const content = spliced(document, document.contentStart(node), document.contentEnd(node), splices)

	return `${out}${attributes(left)}${content === "" ? "/>" : `>${content}</${name}>`}`
}

// The title or description that shows changed to `description`: the one the translation read (the first with text), else
// a new svg:desc in its place: last in a frame but for its contour (§10.4.2), first in a shape, line or connector (§10.3).
// An empty one leaves neither.
function described(frame: SourceElement, description: string): Splice[] {
	const { document } = frame
	const splices: Splice[] = []
	const last = named(frame, frame.node) === "draw:frame"
	let place = last ? document.contentEnd(frame.node) : document.contentStart(frame.node)
	let written = description === ""

	for (const child of children(frame)) {
		const name = named(frame, child)
		const span = { from: document.start(child), to: document.end(child) }

		if (name === "draw:contour-polygon" || name === "draw:contour-path") place = Math.min(place, span.from)
		if (name !== "svg:title" && name !== "svg:desc") continue
		if (!last) place = span.to

		const read = document.textContent(child) !== ""

		if (read && !written) {
			splices.push({ ...span, text: `<${document.name(child)}>${escText(description)}</${document.name(child)}>` })
			written = true
		} else if (!read || description === "") splices.push({ ...span, text: "" })
	}

	if (!written) splices.push({ from: place, to: place, text: `<svg:desc>${escText(description)}</svg:desc>` })

	return splices.sort((a, b) => a.from - b.from)
}

// The source's frame with `changes`, and `description` and its text box's `text` where the edit changed them. `inner`: an
// element in it with changes of its own.
export function changedFrame(
	frame: SourceElement,
	changes: Changes,
	description: string | undefined,
	declarations: string,
	text?: string,
	inner?: { readonly node: number; readonly changes: Changes }
): string {
	const { document } = frame
	const splices = description === undefined ? [] : described(frame, description)
	const box = text === undefined ? -1 : textBoxOf(frame)

	if (text !== undefined && box >= 0) {
		const content = { from: document.contentStart(box), to: document.contentEnd(box), text }

		splices.push({ from: document.start(box), to: document.end(box), text: changed({ ...frame, node: box }, new Map(), [content]) })
	}

	if (inner !== undefined) {
		const { node } = inner

		splices.push({ from: document.start(node), to: document.end(node), text: changed({ ...frame, node }, inner.changes, []) })
	}

	splices.sort((a, b) => a.from - b.from)

	return changed(frame, changes, splices, declarations)
}

// The source's group with `changes`, each element in it as `member` writes it.
export function changedGroup(
	group: SourceElement,
	changes: Changes,
	member: (element: SourceElement) => string,
	declarations: string
): string {
	const { document } = group
	const splices = [...children(group)].map(node => ({
		from: document.start(node),
		to: document.end(node),
		text: member({ ...group, node })
	}))

	return changed(group, changes, splices, declarations)
}

function graphicProperties(style: SourceElement): SourceElement | undefined {
	const node = [...children(style)].find(child => named(style, child) === "style:graphic-properties")

	return node === undefined ? undefined : { ...style, node }
}

// Those of `changes` a graphic style does not hold already.
export function styleChanges(style: SourceElement, changes: Changes): Changes {
	const own = graphicProperties(style)

	return new Map([...changes].filter(([name, value]) => value !== (own === undefined ? undefined : sourceAttribute(own, name))))
}

// A copy of a graphic style named `name`, its graphic properties with `changes`.
export function changedStyle(style: SourceElement, name: string, changes: Changes, declarations: string): string {
	const { document } = style
	const own = graphicProperties(style)
	const start = document.contentStart(style.node)
	const splice =
		own === undefined
			? { from: start, to: start, text: `<style:graphic-properties${attributes(changes)}/>` }
			: {
					from: document.start(own.node),
					to: document.end(own.node),
					text: changed(own, changes, [])
				}

	return changed(style, new Map([["style:name", name]]), [splice], declarations)
}

// `markup` alone in the link that was around its source, if any.
export function relinked(link: SourceElement | undefined, markup: string): string {
	if (link === undefined) return markup

	const { document, node } = link

	return spliced(document, document.start(node), document.end(node), [
		{ from: document.contentStart(node), to: document.contentEnd(node), text: markup }
	])
}

// An element's child elements of this name.
export function childrenNamed(element: SourceElement, name: string): SourceElement[] {
	return [...children(element)].filter(node => named(element, node) === name).map(node => ({ ...element, node }))
}

// The automatic styles of `family` a stream's own automatic styles hold, by name.
export function automaticStyles(document: XmlDocument, family: string): Map<string, SourceElement> {
	const namespaces = new Namespaces(document)
	const styles = new Map<string, SourceElement>()

	for (const container of children({ document, namespaces, node: document.documentElement() })) {
		if (elementName(document, namespaces, container) !== "office:automatic-styles") continue

		for (const node of children({ document, namespaces, node: container })) {
			const style = { document, namespaces, node }

			if (named(style, node) === "style:style" && sourceAttribute(style, "style:family") === family)
				styles.set(sourceAttribute(style, "style:name") ?? "", style)
		}
	}

	return styles
}
