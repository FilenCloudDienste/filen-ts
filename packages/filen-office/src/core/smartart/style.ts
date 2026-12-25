import { D, drawingReader, type DrawingReader } from "../drawingml/reader"
import { escapeAttribute, escapeText } from "../xml/entities"
import { NodeKind, type XmlDocument } from "../xml/index"

// How a diagram's shapes are styled (ECMA-376 §21.4.4 colour definitions, §21.4.5 style definitions): each shape's
// style label (the layout node's styleLbl, else its presentation point's presStyleLbl) picks one styleLbl of each.
// The colour definition gives the shape's fill, line, effect and text colours as lists, of which the shape takes the
// one for its place among the shapes of its label (§21.4.7.16 ST_ClrAppMethod: span, cycle, repeat; pickColor);
// the style definition gives its theme references (lnRef, fillRef, effectRef, fontRef), 3-D scene and text
// properties. As PowerPoint's caches do, spPr says what the references mean: noFill for a reference to index 0, the
// solid colour for the first fill entry and for any line entry. The theme's stronger fills (fillRef 2 and up, often
// gradients) are left to the reference, so fillRef in dsp:style carries the fill colour, and fontRef the text colour.
// The text colour of a cached drawing is read the same way (render/smartartText.ts) so cached and relaid
// diagrams agree.

// A colour of a colour list, or a style reference, as DrawingML markup (prefix a:).
export type Markup = string

export interface ShapeStyle {
	// a:solidFill (a:noFill for a list written empty and for fillRef 0) for spPr, from fillClrLst; undefined when the
	// definition has no list for the label, or fillRef names one of the theme's stronger fills.
	readonly fill: Markup | undefined
	// The line's paint inside a:ln, from linClrLst: a:noFill for an empty list and for lnRef 0, undefined for no list.
	readonly line: Markup | undefined
	// The fill list's colour, for the fill reference; undefined when the list is empty or not there.
	readonly fillColor: Markup | undefined
	// The text colour (a colour element), from txFillClrLst.
	readonly text: Markup | undefined
	// a:lnRef, a:fillRef, a:effectRef, a:fontRef with their idx; the fontRef carries the text colour.
	readonly lnRef: string
	readonly fillRef: string
	readonly effectRef: string
	readonly fontRef: "major" | "minor" | "none"
	// The style label's 3-D scene and shape (a:scene3d, a:sp3d), copied.
	readonly scene3d: Markup | undefined
	readonly sp3d: Markup | undefined
}

// The references Office uses where a definition gives none (the default style definition's node label).
const DEFAULT_REFS = { lnRef: "2", fillRef: "1", effectRef: "0", fontRef: "minor" as const }

// Which of `count` listed colours the `index`th of `total` styled shapes takes (§21.4.7.16 ST_ClrAppMethod): "repeat"
// runs through the list and starts over, "cycle" runs there and back, "span" (the default) spreads the list over the
// shapes; its interpolation between listed colours is drawn as the nearest one.
export function pickColor(method: string | undefined, index: number, total: number, count: number): number {
	const at = Math.max(0, Math.floor(index))

	if (count <= 1) return 0
	if (method === "repeat") return at % count

	if (method === "cycle") {
		const turn = at % (2 * (count - 1))

		return turn < count ? turn : 2 * (count - 1) - turn
	}

	return total <= 1 ? 0 : Math.min(count - 1, Math.round((Math.min(at, total - 1) / (total - 1)) * (count - 1)))
}

const MAX_MARKUP_DEPTH = 32

// A relationship id as the written markup names it; undefined leaves the attribute out.
export type RelationshipMap = (id: string) => string | undefined

// A DrawingML subtree written again with the a: prefix (definitions may bind the namespace to any prefix); foreign
// elements and extension lists are left out, and so are prefixed attributes; with `relationships`, the
// relationship references (r:embed, r:link, r:id) are kept with the r: prefix (mapped, when it is a function), for
// markup that binds it. `overrides` replaces (or, undefined, drops) unprefixed attributes of `node` itself.
export function drawingMarkup(
	reader: DrawingReader,
	node: number,
	depth = 0,
	relationships: boolean | RelationshipMap = false,
	overrides?: ReadonlyMap<string, string | undefined>
): Markup {
	const document = reader.document
	const name = document.localName(node)

	if (depth > MAX_MARKUP_DEPTH || reader.group(node) !== D.A || name === "extLst") return ""

	let out = `<a:${name}`

	for (const attribute of document.attributes(node)) {
		if (attribute.name === "xmlns") continue

		const colon = attribute.name.indexOf(":")

		if (colon < 0) {
			if (overrides?.has(attribute.name) !== true) out += ` ${attribute.name}="${escapeAttribute(attribute.value)}"`
		} else if (relationships !== false) {
			const local = attribute.name.slice(colon + 1)

			if (reader.attrNs(node, D.R, local) !== attribute.value) continue

			const mapped = relationships === true ? attribute.value : relationships(attribute.value)

			if (mapped !== undefined) out += ` r:${local}="${escapeAttribute(mapped)}"`
		}
	}

	if (overrides !== undefined) out += markupAttributes(overrides)

	let inner = ""

	for (let child = document.firstChild(node); child >= 0; child = document.nextSibling(child)) {
		if (document.kind(child) === NodeKind.Element) inner += drawingMarkup(reader, child, depth + 1, relationships)
		else if (name === "t") inner += escapeText(document.text(child))
	}

	return inner === "" ? `${out}/>` : `${out}>${inner}</a:${name}>`
}

// Attributes as markup, those whose value is undefined left out.
export function markupAttributes(values: ReadonlyMap<string, string | undefined>): string {
	let out = ""

	for (const [key, value] of values) if (value !== undefined) out += ` ${key}="${escapeAttribute(value)}"`

	return out
}

// The unprefixed attributes of `node` as markup, its namespace declarations left out.
export function ownAttributes(reader: DrawingReader, node: number): Markup {
	let out = ""

	for (const attribute of reader.document.attributes(node))
		if (attribute.name !== "xmlns" && !attribute.name.includes(":")) out += ` ${attribute.name}="${escapeAttribute(attribute.value)}"`

	return out
}

// The DrawingML fill choices (ECMA-376 §20.1.8 EG_FillProperties).
export const FILL_ELEMENTS: ReadonlySet<string> = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"])

// A diagram's background and outline (ECMA-376 §21.4.3.1 bg, §21.4.3.10 whole) in its data model: the bg fill (the
// last fill it lists; -1 for none) and the whole's a:ln (-1 for none), or undefined when neither draws anything.
export function diagramBackdropNodes(reader: DrawingReader): { readonly fill: number; readonly line: number } | undefined {
	const document = reader.document
	const root = document.documentElement()
	const bg = reader.child(root, D.Dgm, "bg")
	const whole = reader.child(root, D.Dgm, "whole")
	let fill = -1

	for (let child = bg < 0 ? -1 : document.firstChildElement(bg); child >= 0; child = document.nextSiblingElement(child))
		if (reader.group(child) === D.A && FILL_ELEMENTS.has(document.localName(child))) fill = child

	const line = whole < 0 ? -1 : reader.child(whole, D.A, "ln")

	if ((fill < 0 || document.localName(fill) === "noFill") && line < 0) return undefined

	return { fill, line }
}

const COLOR_ELEMENTS: ReadonlySet<string> = new Set(["scrgbClr", "srgbClr", "hslClr", "sysClr", "schemeClr", "prstClr"])

function colors(reader: DrawingReader, list: number): number[] {
	const out: number[] = []

	if (list < 0) return out

	for (let child = reader.document.firstChildElement(list); child >= 0; child = reader.document.nextSiblingElement(child)) {
		if (reader.group(child) === D.A && COLOR_ELEMENTS.has(reader.document.localName(child))) out.push(child)
	}

	return out
}

interface LabelSet {
	readonly reader: DrawingReader
	readonly byName: Map<string, number>
}

function labels(document: XmlDocument | undefined, root: string): LabelSet | undefined {
	if (document === undefined) return undefined

	const reader = drawingReader(document)
	const element = document.documentElement()

	if (!reader.is(element, D.Dgm, root)) return undefined

	const byName = new Map<string, number>()

	for (const label of reader.children(element, D.Dgm, "styleLbl")) {
		const name = reader.attr(label, "name")

		if (name !== undefined && !byName.has(name)) byName.set(name, label)
	}

	return { reader, byName }
}

// The style and colour definitions of one diagram, read once and asked per shape.
export class DiagramStyles {
	private readonly colorsDef: LabelSet | undefined
	private readonly styleDef: LabelSet | undefined
	private readonly cache = new Map<string, ShapeStyle>()

	constructor(styleDef: XmlDocument | undefined, colorsDef: XmlDocument | undefined) {
		this.styleDef = labels(styleDef, "styleDef")
		this.colorsDef = labels(colorsDef, "colorsDef")
	}

	// A colour of the label's list; null when the list is written empty (nothing of that kind is drawn).
	private pick(label: number, list: string, index: number, total: number): Markup | null | undefined {
		const set = this.colorsDef

		if (set === undefined) return undefined

		const node = set.reader.child(label, D.Dgm, list)
		const entries = colors(set.reader, node)

		if (entries.length === 0) return node < 0 ? undefined : null

		return drawingMarkup(set.reader, entries[pickColor(set.reader.attr(node, "meth"), index, total, entries.length)] as number)
	}

	// The style of the `index`th of `total` shapes labelled `label` (undefined: the definitions' defaults).
	shape(label: string | undefined, index: number, total: number): ShapeStyle {
		const key = `${label ?? ""}\u0000${index}\u0000${total}`
		const known = this.cache.get(key)

		if (known !== undefined) return known

		const colorsLabel = label === undefined ? undefined : this.colorsDef?.byName.get(label)
		const fill = colorsLabel === undefined ? undefined : this.pick(colorsLabel, "fillClrLst", index, total)
		const line = colorsLabel === undefined ? undefined : this.pick(colorsLabel, "linClrLst", index, total)
		const text = colorsLabel === undefined ? undefined : this.pick(colorsLabel, "txFillClrLst", index, total)
		const set = this.styleDef
		const styleLabel = label === undefined ? undefined : set?.byName.get(label)
		const style = styleLabel === undefined || set === undefined ? -1 : set.reader.child(styleLabel, D.Dgm, "style")
		const ref = (name: string, fallback: string): string => {
			const node = style < 0 || set === undefined ? -1 : set.reader.child(style, D.A, name)

			return (node < 0 || set === undefined ? undefined : set.reader.attr(node, "idx")) ?? fallback
		}
		const font = ref("fontRef", DEFAULT_REFS.fontRef)
		const copy = (name: string): Markup | undefined => {
			const node = styleLabel === undefined || set === undefined ? -1 : set.reader.child(styleLabel, D.Dgm, name)

			if (node < 0 || set === undefined) return undefined

			// dgm:scene3d / dgm:sp3d are of the DrawingML types of a:scene3d / a:sp3d: their attributes and content.
			const attributes = ownAttributes(set.reader, node)
			let inner = ""

			for (let child = set.reader.document.firstChildElement(node); child >= 0; child = set.reader.document.nextSiblingElement(child))
				inner += drawingMarkup(set.reader, child)

			if (inner === "") return attributes === "" ? undefined : `<a:${name}${attributes}/>`

			return `<a:${name}${attributes}>${inner}</a:${name}>`
		}
		// Without a text colour from the colour definition, the style definition's fontRef colour (§21.4.4.13: the
		// colour definition overrides the style's references; an empty list leaves the style's).
		const fontNode = style < 0 || set === undefined ? -1 : set.reader.child(style, D.A, "fontRef")
		const fontColor = fontNode < 0 || set === undefined ? [] : colors(set.reader, fontNode)
		const styleText = fontColor.length === 0 || set === undefined ? undefined : drawingMarkup(set.reader, fontColor[0] as number)
		const lnRef = ref("lnRef", DEFAULT_REFS.lnRef)
		const fillRef = ref("fillRef", DEFAULT_REFS.fillRef)
		const solid = (color: Markup | undefined): Markup | undefined =>
			color === undefined ? undefined : `<a:solidFill>${color}</a:solidFill>`
		const fillIndex = Number(fillRef)
		const out: ShapeStyle = {
			// Index 1000 is no fill either (§20.1.4.2.10).
			fill: fill === null || fillIndex === 0 || fillIndex === 1000 ? "<a:noFill/>" : fillIndex >= 2 ? undefined : solid(fill),
			line: line === null || Number(lnRef) === 0 ? "<a:noFill/>" : solid(line),
			fillColor: fill ?? undefined,
			text: text ?? styleText,
			lnRef,
			fillRef,
			effectRef: ref("effectRef", DEFAULT_REFS.effectRef),
			fontRef: font === "major" || font === "none" ? font : "minor",
			scene3d: copy("scene3d"),
			sp3d: copy("sp3d")
		}

		this.cache.set(key, out)

		return out
	}
}
