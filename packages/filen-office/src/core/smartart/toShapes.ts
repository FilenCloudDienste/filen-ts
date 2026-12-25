import { evaluateGuides, presetProgram, textRect } from "../drawingml/geometry/evaluate"
import { D, EMU_PER_PX, drawingReader, type DrawingReader } from "../drawingml/reader"
import { escapeAttribute } from "../xml/entities"
import type { XmlDocument } from "../xml/index"
import { diagramBackdropNodes, drawingMarkup, markupAttributes } from "./style"

// Convert to Shapes: a diagram's drawing (MS-ODRAWXML §2.4 dsp:drawing, in the graphic frame's own space) as one
// PresentationML group of ordinary shapes (ECMA-376 §19.3.1.22 p:grpSp) in the frame's place, its child space the
// frame's extent, so every shape keeps the box it is drawn in. A shape whose text sits in its own box (dsp:txXfrm) keeps
// the text when that box lies within the shape's text rectangle (the difference taken into its insets), else the text
// becomes a text box of its own in that box, turned as it is drawn; a body without text always stays on its shape.
// Relationship ids (a picture fill's blip) are mapped to the ones the group's markup is pasted with; one that maps to
// nothing is left out.

const NS_P = "http://schemas.openxmlformats.org/presentationml/2006/main"
const NS_A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const NS_R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"

const MAX_DEPTH = 32
// ECMA-376 §21.1.2.1.1 bodyPr defaults (EMU).
const DEFAULT_INSET_X = 91_440
const DEFAULT_INSET_Y = 45_720
// Text boxes this far past the shape's text rectangle still count as inside it (EMU; 1 pt).
const TOLERANCE = 12_700

export interface DiagramShapesOptions {
	// The graphic frame's box on the slide (EMU; rot in 60,000ths of a degree).
	readonly frame: { readonly x: number; readonly y: number; readonly cx: number; readonly cy: number; readonly rot?: number }
	readonly groupName: string
	// The name of the n-th shape made (from 1).
	readonly shapeName: (n: number) => string
	// The relationship id the pasted markup names for the drawing's `id`; undefined leaves the attribute out.
	readonly relationship: (id: string) => string | undefined
	// The diagram's data model (ECMA-376 §21.4.3.1 bg, §21.4.3.10 whole): its fill and line over the whole frame become
	// the group's first shape, the ids its fill names mapped by `relationship` (they are the data part's).
	readonly backdrop?: { readonly data: XmlDocument; readonly relationship: (id: string) => string | undefined }
}

interface Box {
	readonly x: number
	readonly y: number
	readonly cx: number
	readonly cy: number
	readonly rot: number
}

class Writer {
	private count: number
	private readonly reader: DrawingReader
	private readonly options: DiagramShapesOptions

	// `made` shapes already written before this writer's first.
	constructor(reader: DrawingReader, options: DiagramShapesOptions, made = 0) {
		this.reader = reader
		this.options = options
		this.count = made
	}

	nextShape(): { readonly id: number; readonly name: string } {
		this.count++

		// Id 1 is the group's; the paste gives each shape an id of the slide's own.
		return { id: this.count + 1, name: this.options.shapeName(this.count) }
	}

	get made(): number {
		return this.count
	}

	// A DrawingML element as markup (drawingMarkup), its relationship ids mapped.
	markup(node: number, overrides?: ReadonlyMap<string, string | undefined>): string {
		return drawingMarkup(this.reader, node, 0, this.options.relationship, overrides)
	}

	// The a: children of `node` as markup, but those named in `skip`.
	childrenMarkup(node: number, skip?: ReadonlySet<string>): string {
		const document = this.reader.document
		let out = ""

		if (node < 0) return out

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child))
			if (skip === undefined || !skip.has(document.localName(child))) out += this.markup(child)

		return out
	}
}

function number(reader: DrawingReader, node: number, name: string): number {
	const value = Number(reader.attr(node, name) ?? "0")

	return Number.isFinite(value) ? value : 0
}

// An a:xfrm-like element's box (off and ext children, rot), or undefined without both.
function boxOf(reader: DrawingReader, node: number): Box | undefined {
	const off = reader.child(node, D.A, "off")
	const ext = reader.child(node, D.A, "ext")

	if (off < 0 || ext < 0) return undefined

	return {
		x: number(reader, off, "x"),
		y: number(reader, off, "y"),
		cx: Math.max(0, number(reader, ext, "cx")),
		cy: Math.max(0, number(reader, ext, "cy")),
		rot: number(reader, node, "rot")
	}
}

function xfrmMarkup(box: Box, child?: { readonly cx: number; readonly cy: number }): string {
	const rot = Math.round(box.rot) === 0 ? "" : ` rot="${String(Math.round(box.rot))}"`
	const space = child === undefined ? "" : `<a:chOff x="0" y="0"/><a:chExt cx="${String(child.cx)}" cy="${String(child.cy)}"/>`

	return `<a:xfrm${rot}><a:off x="${String(Math.round(box.x))}" y="${String(Math.round(box.y))}"/><a:ext cx="${String(Math.round(box.cx))}" cy="${String(Math.round(box.cy))}"/>${space}</a:xfrm>`
}

// The shape's geometry's text rectangle in its box (EMU: left, top, right, bottom); the whole box for a custom
// geometry or an unknown preset.
function geometryTextRect(reader: DrawingReader, spPr: number, box: Box): readonly [number, number, number, number] {
	const prstGeom = reader.child(spPr, D.A, "prstGeom")
	const program = prstGeom < 0 ? undefined : presetProgram(reader.attr(prstGeom, "prst") ?? "")

	if (program === undefined) return [0, 0, box.cx, box.cy]

	const values = new Map<string, number>()

	for (const gd of reader.children(reader.child(prstGeom, D.A, "avLst"), D.A, "gd")) {
		const value = Number((reader.attr(gd, "fmla") ?? "").replace(/^val /u, ""))
		const name = reader.attr(gd, "name")

		if (name !== undefined && Number.isFinite(value)) values.set(name, value)
	}

	const slots = evaluateGuides(program, box.cx, box.cy, name => values.get(name))

	// textRect answers px.
	const [left, top, right, bottom] = textRect(program, slots, box.cx, box.cy)

	return [left * EMU_PER_PX, top * EMU_PER_PX, right * EMU_PER_PX, bottom * EMU_PER_PX]
}

// The insets that make the shape's text rectangle the text box (`text`, as the drawing places it), or undefined when
// it does not lie within the shape's (turned text, or a box reaching past the shape's text rectangle).
function insetsWithin(reader: DrawingReader, spPr: number, bodyPr: number, text: Box, shape: Box): Map<string, string> | undefined {
	const xfrm = reader.child(spPr, D.A, "xfrm")

	if (text.rot !== 0 || shape.rot !== 0 || reader.attr(xfrm, "flipH") === "1" || reader.attr(xfrm, "flipV") === "1") return undefined
	if (reader.attr(bodyPr, "rot") !== undefined && number(reader, bodyPr, "rot") !== 0) return undefined

	const [left, top, right, bottom] = geometryTextRect(reader, spPr, shape)
	const inset = (name: string, fallback: number): number => {
		const value = reader.attr(bodyPr, name)

		return value === undefined ? fallback : number(reader, bodyPr, name)
	}
	const deltas = {
		lIns: text.x - (shape.x + left),
		tIns: text.y - (shape.y + top),
		rIns: shape.x + right - (text.x + text.cx),
		bIns: shape.y + bottom - (text.y + text.cy)
	}

	if (Object.values(deltas).some(delta => delta < -TOLERANCE)) return undefined

	return new Map([
		["lIns", String(Math.max(0, Math.round(inset("lIns", DEFAULT_INSET_X) + deltas.lIns)))],
		["tIns", String(Math.max(0, Math.round(inset("tIns", DEFAULT_INSET_Y) + deltas.tIns)))],
		["rIns", String(Math.max(0, Math.round(inset("rIns", DEFAULT_INSET_X) + deltas.rIns)))],
		["bIns", String(Math.max(0, Math.round(inset("bIns", DEFAULT_INSET_Y) + deltas.bIns)))]
	])
}

function bodyMarkup(writer: Writer, reader: DrawingReader, txBody: number, overrides?: ReadonlyMap<string, string | undefined>): string {
	const bodyPr = reader.child(txBody, D.A, "bodyPr")
	const head = bodyPr < 0 ? `<a:bodyPr${overrides === undefined ? "" : markupAttributes(overrides)}/>` : writer.markup(bodyPr, overrides)
	const rest = writer.childrenMarkup(txBody, new Set(["bodyPr"]))

	return `<p:txBody>${head}${rest.includes("<a:p") ? rest : `${rest}<a:p/>`}</p:txBody>`
}

// Whether no paragraph holds anything but its properties. Any other child counts as content: a run, break or field, but
// also an equation or alternate content.
function isEmptyBody(reader: DrawingReader, txBody: number): boolean {
	const document = reader.document

	for (const paragraph of reader.children(txBody, D.A, "p"))
		for (let child = document.firstChildElement(paragraph); child >= 0; child = document.nextSiblingElement(child))
			if (!reader.is(child, D.A, "pPr") && !reader.is(child, D.A, "endParaRPr")) return false

	return true
}

function spMarkup(writer: Writer, reader: DrawingReader, sp: number): string {
	const spPr = reader.child(sp, D.Dsp, "spPr")
	const style = reader.child(sp, D.Dsp, "style")
	const txBody = reader.child(sp, D.Dsp, "txBody")
	const styleXml = style < 0 ? "" : `<p:style>${writer.childrenMarkup(style)}</p:style>`
	const shapeBox = boxOf(reader, reader.child(spPr, D.A, "xfrm"))
	const textBox = boxOf(reader, reader.child(sp, D.Dsp, "txXfrm"))
	const bodyPr = reader.child(txBody, D.A, "bodyPr")
	const own = writer.nextShape()
	const nv = (made: { readonly id: number; readonly name: string }, txBox: boolean): string =>
		`<p:nvSpPr><p:cNvPr id="${String(made.id)}" name="${escapeAttribute(made.name)}"/><p:cNvSpPr${txBox ? ' txBox="1"' : ""}/><p:nvPr/></p:nvSpPr>`
	const spPrXml = `<p:spPr>${writer.childrenMarkup(spPr)}</p:spPr>`

	if (txBody < 0) return `<p:sp>${nv(own, false)}${spPrXml}${styleXml}</p:sp>`

	if (textBox === undefined || shapeBox === undefined)
		return `<p:sp>${nv(own, false)}${spPrXml}${styleXml}${bodyMarkup(writer, reader, txBody)}</p:sp>`

	const insets = insetsWithin(reader, spPr, bodyPr, textBox, shapeBox)

	if (insets !== undefined) return `<p:sp>${nv(own, false)}${spPrXml}${styleXml}${bodyMarkup(writer, reader, txBody, insets)}</p:sp>`

	// A box of its own for no text would only cover the shape.
	if (isEmptyBody(reader, txBody)) return `<p:sp>${nv(own, false)}${spPrXml}${styleXml}${bodyMarkup(writer, reader, txBody)}</p:sp>`

	// The text drawn in a box of its own: the shape without it, then a text box turned as the text is drawn (the
	// drawing's txXfrm turns relative to the shape). The shape style's font reference still colours the text; its
	// fill, line and effects are taken off.
	const box: Box = { ...textBox, rot: shapeBox.rot + textBox.rot }
	const text = writer.nextShape()
	const textShape =
		`<p:sp>${nv(text, true)}<p:spPr>${xfrmMarkup(box)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln><a:effectLst/></p:spPr>` +
		`${styleXml}${bodyMarkup(writer, reader, txBody)}</p:sp>`

	return `<p:sp>${nv(own, false)}${spPrXml}${styleXml}</p:sp>${textShape}`
}

function treeMarkup(writer: Writer, reader: DrawingReader, tree: number, depth: number): string {
	const document = reader.document
	let out = ""

	if (depth > MAX_DEPTH) return out

	for (let child = document.firstChildElement(tree); child >= 0; child = document.nextSiblingElement(child)) {
		if (reader.is(child, D.Dsp, "sp")) out += spMarkup(writer, reader, child)
		else if (reader.is(child, D.Dsp, "grpSp")) {
			const inner = treeMarkup(writer, reader, child, depth + 1)

			if (inner === "") continue

			const made = writer.nextShape()

			out +=
				`<p:grpSp><p:nvGrpSpPr><p:cNvPr id="${String(made.id)}" name="${escapeAttribute(made.name)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
				`<p:grpSpPr>${writer.childrenMarkup(reader.child(child, D.Dsp, "grpSpPr"))}</p:grpSpPr>${inner}</p:grpSp>`
		}
	}

	return out
}

// The data model's background fill and outline as a rectangle over the frame (as the renderer draws it, under the
// diagram's shapes), or "" without either.
function backdropMarkup(writer: Writer, reader: DrawingReader, cx: number, cy: number): string {
	const backdrop = diagramBackdropNodes(reader)

	if (backdrop === undefined) return ""

	const fillXml = backdrop.fill < 0 ? "" : writer.markup(backdrop.fill)
	const made = writer.nextShape()

	return (
		`<p:sp><p:nvSpPr><p:cNvPr id="${String(made.id)}" name="${escapeAttribute(made.name)}"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
		`<p:spPr>${xfrmMarkup({ x: 0, y: 0, cx, cy, rot: 0 })}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
		`${fillXml === "" ? "<a:noFill/>" : fillXml}${backdrop.line < 0 ? "<a:ln><a:noFill/></a:ln>" : writer.markup(backdrop.line)}</p:spPr></p:sp>`
	)
}

// The group's markup (its namespaces declared on it), or undefined when the drawing has no shape.
export function diagramShapesMarkup(drawing: XmlDocument, options: DiagramShapesOptions): string | undefined {
	const reader = drawingReader(drawing)
	const root = drawing.documentElement()

	if (!reader.is(root, D.Dsp, "drawing")) return undefined

	const frame = options.frame
	const cx = Math.max(1, Math.round(frame.cx))
	const cy = Math.max(1, Math.round(frame.cy))
	const backdrop = options.backdrop
	let backdropXml = ""
	let made = 0

	if (backdrop !== undefined) {
		const data = drawingReader(backdrop.data)
		const under = new Writer(data, { ...options, relationship: backdrop.relationship })

		backdropXml = backdropMarkup(under, data, cx, cy)
		made = under.made
	}

	const tree = reader.child(root, D.Dsp, "spTree")
	const writer = new Writer(reader, options, made)
	const inner = backdropXml + (tree < 0 ? "" : treeMarkup(writer, reader, tree, 0))

	if (writer.made === 0) return undefined

	return (
		`<p:grpSp xmlns:p="${NS_P}" xmlns:a="${NS_A}" xmlns:r="${NS_R}">` +
		`<p:nvGrpSpPr><p:cNvPr id="1" name="${escapeAttribute(options.groupName)}"/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>` +
		`<p:grpSpPr>${xfrmMarkup({ x: frame.x, y: frame.y, cx, cy, rot: frame.rot ?? 0 }, { cx, cy })}</p:grpSpPr>${inner}</p:grpSp>`
	)
}
