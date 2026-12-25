import { readDrawingColor } from "../../docx/theme/index"
import { MIN_LINE_END_BASE } from "../../drawingml/reader"
import { basicTriggerTarget } from "../../macros/basic/odf"
import { OdfNs, XML_EVENTS_NS } from "../../odf/namespaces"
import { odfPresetAttributes, type PresetGuide } from "../../odf/presetShapes"
import type { XmlDocument } from "../../xml/index"
import { CONTROL_BINDING, GROUP_BINDING, type PictureSize } from "../frames"
import { esc, escText } from "../wml"
import { OdtWriteRefusal } from "./emit"

// A new or changed w:drawing (a picture, a shape or a text box, inline or anchored) as ODF draws it: a draw:frame
// holding a draw:image (Part 3 §10.4.2, §10.4.4) or a draw:text-box (§10.4.3), or a draw:custom-shape (§10.6.1)
// of the DrawingML preset; its place, wrap, crop (fo:clip), mirror (style:mirror) and turn (draw:transform) on it
// and its graphic style. drawingLook is what the read-back proof compares of one: what it shows, in the terms the
// translation reads back.

const PICTURE_URI = "http://schemas.openxmlformats.org/drawingml/2006/picture"
const SHAPE_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
const EMU_PER_PT = 12_700
// A whole turn in a:xfrm rot units (60000ths of a degree).
const FULL_TURN = 21_600_000
// a:ln without w (ECMA-376 Part 1 §20.1.2.2.24), and the thinnest outline the translation reads (0.25 pt).
const DEFAULT_LINE = 9525
const MIN_LINE = 3175
// a:bodyPr insets without their attributes (§21.1.2.1.1).
const INSET_X = 91_440
const INSET_Y = 45_720
const SCRIPT_SCHEME = "vnd.sun.star.script:"
const SCRIPT_NS = OdfNs.script
const XLINK_NS = OdfNs.xlink
const OOO_NS = OdfNs.ooo
const COLOR_ELEMENTS: ReadonlySet<string> = new Set(["srgbClr", "sysClr", "schemeClr", "scrgbClr", "hslClr", "prstClr"])

export interface OdfDrawingHost {
	readonly declarations: string
	// A graphic style of these style:graphic-properties attributes: its name.
	graphicStyle(properties: string): string
	// A new name for a body element (a frame or a shape).
	name(prefix: string): string
	// The package entry a picture relationship's part is written as, and the picture's own size (frames.ts pictureSize).
	picture(relationship: string): { readonly href: string; readonly size: PictureSize | undefined }
	// Blocks (w:txbxContent's children) as ODF text.
	text(blocks: readonly number[]): string
	// The draw:marker of a line end type (ST_LineEndType): its name.
	marker(type: string): string
	// For a drawing anchored to the page (a child of office:text before the paragraph it shows in): the page's number
	// (text:anchor-page-number, Part 3 §19.753), "" for none stated.
	readonly page?: string | undefined
}

function childElement(document: XmlDocument, node: number, local: string): number {
	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local) return child
	}

	return -1
}

function descendantElement(document: XmlDocument, node: number, local: string): number {
	for (let child = node < 0 ? -1 : document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local) return child

		const found = descendantElement(document, child, local)

		if (found >= 0) return found
	}

	return -1
}

// What a picture's a:blip draws it with besides its picture: its alpha modulation (a:alphaModFix, ECMA-376 Part 1
// §20.1.8.6, thousandths of a percent; 100000 opaque) and the names of its other effects, in order; a:extLst draws
// nothing.
export function blipEffects(document: XmlDocument, blip: number): { readonly alpha: number; readonly others: readonly string[] } {
	let alpha = 100_000
	let modulated = false
	const others: string[] = []

	for (let child = blip < 0 ? -1 : document.firstChildElement(blip); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)
		const amt = local === "alphaModFix" && !modulated ? Number(document.attribute(child, "amt") ?? "100000") : Number.NaN

		if (local === "extLst") continue

		if (Number.isFinite(amt)) {
			alpha = Math.max(0, Math.min(100_000, amt))
			modulated = true
		} else others.push(local)
	}

	return { alpha, others }
}

function numberOf(document: XmlDocument, node: number, name: string, fallback: number): number {
	const value = node < 0 ? undefined : document.attribute(node, name)
	const parsed = value === undefined ? Number.NaN : Number(value)

	return Number.isFinite(parsed) ? parsed : fallback
}

function flag(document: XmlDocument, node: number, name: string): boolean {
	const value = node < 0 ? undefined : document.attribute(node, name)

	return value === "1" || value === "true" || value === "on"
}

function points(emu: number): string {
	return `${Math.round((emu / EMU_PER_PT) * 1_000_000) / 1_000_000}pt`
}

function refuse(message: string): never {
	throw new OdtWriteRefusal("drawing", message)
}

// ---- what a drawing shows -----------------------------------------------------------------------------------------

interface Paint {
	// RRGGBB.
	readonly color: string
	// 0 to 100000.
	readonly alpha: number
}

interface Outline extends Paint {
	readonly width: number
	readonly dash: string | undefined
	readonly head: string | undefined
	readonly tail: string | undefined
}

// The colour in a container (a:solidFill, a style reference) with its a:alpha; undefined when it has none or names
// one that does not resolve (a theme colour of a document without a theme).
function paintIn(document: XmlDocument, container: number): Paint | undefined {
	for (let child = container < 0 ? -1 : document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child)) {
		if (!COLOR_ELEMENTS.has(document.localName(child))) continue

		const color = readDrawingColor(document, child)
		const alpha = childElement(document, child, "alpha")

		return color === undefined
			? undefined
			: { color, alpha: Math.max(0, Math.min(100_000, Math.round(numberOf(document, alpha, "val", 100_000)))) }
	}

	return undefined
}

// A style matrix reference (wps:style a:fillRef/a:lnRef) that draws: its index above 0.
function reference(document: XmlDocument, style: number, local: string): number {
	const ref = childElement(document, style, local)

	return ref >= 0 && numberOf(document, ref, "idx", 0) > 0 ? ref : -1
}

// spPr's fill, else its style's: "none", a colour, or undefined for a fill ODF's graphic style holds no colour for.
function fillOf(document: XmlDocument, spPr: number, style: number): Paint | "none" | undefined {
	if (childElement(document, spPr, "noFill") >= 0) return "none"

	const solid = childElement(document, spPr, "solidFill")

	if (solid >= 0) return paintIn(document, solid)
	if (["gradFill", "pattFill", "blipFill", "grpFill"].some(local => childElement(document, spPr, local) >= 0)) return undefined

	const ref = reference(document, style, "fillRef")

	return ref < 0 ? "none" : paintIn(document, ref)
}

// spPr's outline, else its style's: "none", a stroke, or undefined for one ODF's graphic style holds no colour for.
function outlineOf(document: XmlDocument, spPr: number, style: number): Outline | "none" | undefined {
	const ln = childElement(document, spPr, "ln")

	if (childElement(document, ln, "noFill") >= 0) return "none"

	const solid = childElement(document, ln, "solidFill")
	let paint: Paint | undefined

	if (solid >= 0) paint = paintIn(document, solid)
	else if (childElement(document, ln, "gradFill") >= 0 || childElement(document, ln, "pattFill") >= 0) return undefined
	else {
		const ref = reference(document, style, "lnRef")

		if (ref < 0) return "none"

		paint = paintIn(document, ref)
	}

	if (paint === undefined) return undefined

	const end = (local: string): string | undefined => {
		const type = document.attribute(childElement(document, ln, local), "type")

		return type === undefined || type === "none" ? undefined : type
	}
	const dash = document.attribute(childElement(document, ln, "prstDash"), "val")

	return {
		...paint,
		width: Math.max(MIN_LINE, Math.round(numberOf(document, ln, "w", DEFAULT_LINE))),
		dash: dash === undefined || dash === "solid" ? undefined : dash,
		head: end("headEnd"),
		tail: end("tailEnd")
	}
}

// An outline as the read-back proof compares it.
function outlineLook(value: Outline | "none" | undefined): unknown {
	return value === "none" || value === undefined
		? (value ?? "?")
		: [value.color, value.alpha, value.width, value.dash ?? "", value.head ?? "", value.tail ?? ""]
}

// What a picture's outline shows; undefined for one of no plain colour.
export function pictureOutline(document: XmlDocument, spPr: number): string | undefined {
	const outline = outlineOf(document, spPr, -1)

	return outline === undefined ? undefined : JSON.stringify(outlineLook(outline))
}

interface Holder {
	readonly node: number
	readonly inline: boolean
	readonly cx: number
	readonly cy: number
	readonly descr: string
	readonly title: string
	// The drawing stands for a form control (its binding marked as the control's).
	readonly control: boolean
	// A click binding to a Basic procedure of the document the translation carried (docPr's a:hlinkClick action).
	readonly macro: string | undefined
}

function holderOf(document: XmlDocument, drawing: number): Holder | undefined {
	const inline = childElement(document, drawing, "inline")
	const node = inline >= 0 ? inline : childElement(document, drawing, "anchor")

	if (node < 0) return undefined

	const extent = childElement(document, node, "extent")
	const docPr = childElement(document, node, "docPr")

	return {
		node,
		inline: inline >= 0,
		cx: numberOf(document, extent, "cx", 0),
		cy: numberOf(document, extent, "cy", 0),
		descr: docPr < 0 ? "" : (document.attribute(docPr, "descr") ?? ""),
		title: docPr < 0 ? "" : (document.attribute(docPr, "title") ?? ""),
		control: controlOf(document, docPr),
		macro: macroOf(document, docPr)
	}
}

// The Basic binding docPr's a:hlinkClick carries as its action; undefined for none, anything else, and one an
// enclosing group gave the drawing (GROUP_BINDING: the group's, which the drawing written alone does not have).
function macroOf(document: XmlDocument, docPr: number): string | undefined {
	const link = childElement(document, docPr, "hlinkClick")
	const action = link < 0 ? undefined : document.attribute(link, "action")

	if (bindingMarker(document, docPr) === GROUP_BINDING) return undefined

	return action === undefined || basicTriggerTarget(action) === undefined ? undefined : action
}

// The marker docPr's a:hlinkClick carries (its a:ext uri), or undefined.
function bindingMarker(document: XmlDocument, docPr: number): string | undefined {
	const ext = descendantElement(document, childElement(document, docPr, "hlinkClick"), "ext")

	return ext < 0 ? undefined : document.attribute(ext, "uri")
}

// Whether docPr's a:hlinkClick is a form control's binding (CONTROL_BINDING).
function controlOf(document: XmlDocument, docPr: number): boolean {
	return bindingMarker(document, docPr) === CONTROL_BINDING
}

// A click binding as the office:event-listeners LibreOffice writes on a shape (ODF 1.3 Part 3 §10.3.18), its
// namespaces declared on it: a script URL as xlink:href, the older Lib.Module.Proc form as script:macro-name.
function listenersOf(macro: string | undefined): string {
	if (macro === undefined) return ""

	const url = macro.trim().slice(0, SCRIPT_SCHEME.length).toLowerCase() === SCRIPT_SCHEME
	const target = url
		? `script:language="ooo:script" xlink:href="${esc(macro)}" xlink:type="simple"`
		: `script:language="StarBasic" script:macro-name="${esc(macro)}"`

	return `<office:event-listeners xmlns:office="${OdfNs.office}" xmlns:script="${SCRIPT_NS}" xmlns:xlink="${XLINK_NS}" xmlns:dom="${XML_EVENTS_NS}" xmlns:ooo="${OOO_NS}"><script:event-listener script:event-name="dom:click" ${target}/></office:event-listeners>`
}

interface Axis {
	readonly relative: string
	readonly offset: number | undefined
	readonly align: string | undefined
}

function axisOf(document: XmlDocument, anchor: number, local: "positionH" | "positionV", fallback: string): Axis {
	const position = childElement(document, anchor, local)
	const offset = childElement(document, position, "posOffset")
	const align = childElement(document, position, "align")
	const value = offset < 0 ? undefined : Number(document.textContent(offset).trim())

	return {
		relative: document.attribute(position, "relativeFrom") ?? fallback,
		offset: align >= 0 ? undefined : value !== undefined && Number.isFinite(value) ? Math.round(value) : 0,
		align: align < 0 ? undefined : document.textContent(align).trim()
	}
}

const WRAPS = ["wrapNone", "wrapSquare", "wrapTight", "wrapThrough", "wrapTopAndBottom"] as const

interface Anchored {
	readonly behind: boolean
	// wrapThrough reads back as wrapTight (ODF has one contour wrap).
	readonly wrap: string
	readonly side: string
	readonly dist: readonly [number, number, number, number]
	readonly h: Axis
	readonly v: Axis
	readonly z: number
	readonly simple: boolean
}

function anchoredOf(document: XmlDocument, anchor: number): Anchored {
	const wrap = WRAPS.map(local => [local, childElement(document, anchor, local)] as const).find(([, node]) => node >= 0)
	const kind = wrap?.[0] ?? "wrapNone"

	return {
		behind: kind === "wrapNone" && flag(document, anchor, "behindDoc"),
		wrap: kind === "wrapThrough" ? "wrapTight" : kind,
		side: kind === "wrapNone" || kind === "wrapTopAndBottom" ? "" : (document.attribute(wrap?.[1] ?? -1, "wrapText") ?? "bothSides"),
		dist: [
			Math.round(numberOf(document, anchor, "distT", 0)),
			Math.round(numberOf(document, anchor, "distB", 0)),
			Math.round(numberOf(document, anchor, "distL", 0)),
			Math.round(numberOf(document, anchor, "distR", 0))
		],
		h: axisOf(document, anchor, "positionH", "column"),
		v: axisOf(document, anchor, "positionV", "paragraph"),
		z: numberOf(document, anchor, "relativeHeight", 0),
		simple: flag(document, anchor, "simplePos")
	}
}

interface Turn {
	// a:xfrm rot, in [0, FULL_TURN).
	readonly rot: number
	readonly flipH: boolean
	readonly flipV: boolean
}

function turnOf(document: XmlDocument, xfrm: number): Turn {
	const rot = Math.round(numberOf(document, xfrm, "rot", 0)) % FULL_TURN

	return { rot: rot < 0 ? rot + FULL_TURN : rot, flipH: flag(document, xfrm, "flipH"), flipV: flag(document, xfrm, "flipV") }
}

interface Crop {
	readonly l: number
	readonly t: number
	readonly r: number
	readonly b: number
}

function cropOf(document: XmlDocument, srcRect: number): Crop {
	return {
		l: Math.round(numberOf(document, srcRect, "l", 0)),
		t: Math.round(numberOf(document, srcRect, "t", 0)),
		r: Math.round(numberOf(document, srcRect, "r", 0)),
		b: Math.round(numberOf(document, srcRect, "b", 0))
	}
}

interface Body {
	readonly insets: readonly [number, number, number, number]
	readonly anchor: string
	readonly autoFit: boolean
}

function bodyOf(document: XmlDocument, bodyPr: number): Body {
	const anchor = document.attribute(bodyPr, "anchor") ?? "t"

	return {
		insets: [
			Math.round(numberOf(document, bodyPr, "lIns", INSET_X)),
			Math.round(numberOf(document, bodyPr, "tIns", INSET_Y)),
			Math.round(numberOf(document, bodyPr, "rIns", INSET_X)),
			Math.round(numberOf(document, bodyPr, "bIns", INSET_Y))
		],
		anchor: anchor === "ctr" || anchor === "b" ? anchor : "t",
		autoFit: childElement(document, bodyPr, "spAutoFit") >= 0
	}
}

function guidesOf(document: XmlDocument, geometry: number): PresetGuide[] {
	const out: PresetGuide[] = []

	for (let gd = document.firstChildElement(childElement(document, geometry, "avLst")); gd >= 0; gd = document.nextSiblingElement(gd)) {
		if (document.localName(gd) === "gd")
			out.push({ name: document.attribute(gd, "name") ?? "", formula: document.attribute(gd, "fmla") ?? "" })
	}

	return out
}

// What a drawing of a picture or a shape shows (the read-back proof's terms), with `story` the meaning of a text
// box's text and `target` a relationship's part; undefined for any other drawing.
export function drawingLook(
	document: XmlDocument,
	drawing: number,
	target: (id: string) => string,
	story: (content: number) => string
): string | undefined {
	const holder = holderOf(document, drawing)

	if (holder === undefined) return undefined

	const data = descendantElement(document, holder.node, "graphicData")
	const uri = data < 0 ? undefined : document.attribute(data, "uri")
	const place = holder.inline ? null : anchoredOf(document, holder.node)
	const placed =
		place === null
			? null
			: [
					place.behind,
					place.wrap,
					place.side,
					place.dist,
					place.h.relative,
					place.h.offset ?? place.h.align,
					place.v.relative,
					place.v.offset ?? place.v.align
				]
	let graphic: unknown

	if (uri === PICTURE_URI) {
		const pic = descendantElement(document, data, "pic")
		const blip = descendantElement(document, pic, "blip")
		const spPr = childElement(document, pic, "spPr")
		const turn = turnOf(document, childElement(document, spPr, "xfrm"))
		const crop = cropOf(document, descendantElement(document, pic, "srcRect"))
		const effects = blipEffects(document, blip)

		graphic = [
			"picture",
			blip < 0 ? null : target(document.attribute(blip, "r:embed") ?? ""),
			[effects.alpha, effects.others],
			[crop.l, crop.t, crop.r, crop.b],
			[turn.rot, turn.flipH, turn.flipV],
			outlineLook(outlineOf(document, spPr, -1))
		]
	} else if (uri === SHAPE_URI) {
		const wsp = descendantElement(document, data, "wsp")
		const spPr = childElement(document, wsp, "spPr")
		const style = childElement(document, wsp, "style")
		const geometry = childElement(document, spPr, "prstGeom")
		const turn = turnOf(document, childElement(document, spPr, "xfrm"))
		const fill = fillOf(document, spPr, style)
		const content = descendantElement(document, childElement(document, wsp, "txbx"), "txbxContent")
		const body = bodyOf(document, childElement(document, wsp, "bodyPr"))

		graphic = [
			"shape",
			flag(document, childElement(document, wsp, "cNvSpPr"), "txBox"),
			geometry < 0 ? null : (document.attribute(geometry, "prst") ?? ""),
			guidesOf(document, geometry).map(guide => `${guide.name}=${guide.formula}`),
			[turn.rot, turn.flipH, turn.flipV],
			fill === "none" || fill === undefined ? (fill ?? "?") : [fill.color, fill.alpha],
			outlineLook(outlineOf(document, spPr, style)),
			content < 0 ? null : [story(content), body.insets, body.anchor, body.autoFit]
		]
	} else return undefined

	return `drawing ${JSON.stringify([holder.cx, holder.cy, holder.descr, placed, graphic])}`
}

// ---- writing one ----------------------------------------------------------------------------------------------------

// ODF's frame reference areas (style:horizontal-rel, style:vertical-rel; Part 3 §20.290, §20.387) for DrawingML's
// (ST_RelFromH, ST_RelFromV), as the translation reads them back.
const RELATIVE_H: Readonly<Record<string, string>> = {
	page: "page",
	margin: "page-content",
	leftMargin: "page-start-margin",
	rightMargin: "page-end-margin",
	character: "char",
	column: "paragraph"
}
const RELATIVE_V: Readonly<Record<string, string>> = {
	page: "page",
	margin: "page-content",
	paragraph: "paragraph",
	line: "line"
}
const PAGE_AREAS: ReadonlySet<string> = new Set(["page", "page-content", "page-start-margin", "page-end-margin"])
const ALIGN_H: ReadonlySet<string> = new Set(["left", "right", "center", "inside", "outside"])
const ALIGN_V: Readonly<Record<string, string>> = { top: "top", center: "middle", bottom: "bottom" }
const WRAP_SIDES: Readonly<Record<string, string>> = { bothSides: "parallel", left: "left", right: "right" }

function attributes(pairs: readonly (readonly [string, string | undefined])[]): string {
	return pairs.map(([name, value]) => (value === undefined ? "" : ` ${name}="${esc(value)}"`)).join("")
}

interface Frame {
	// text:anchor-type and svg:x, svg:y (unturned), written before svg:width.
	readonly place: string
	// draw:transform (turned), written after svg:height.
	readonly turn: string
	readonly z: number
	// Graphic properties of its place and wrap.
	readonly properties: (readonly [string, string | undefined])[]
}

// Whether a drawing is placed from its page alone: one ODF may anchor to it (text:anchor-type "page").
export function placedOnPage(document: XmlDocument, drawing: number): boolean {
	const holder = holderOf(document, drawing)

	if (holder === undefined || holder.inline) return false

	const { h, v, simple } = anchoredOf(document, holder.node)

	return !simple && PAGE_AREAS.has(RELATIVE_H[h.relative] ?? "") && PAGE_AREAS.has(RELATIVE_V[v.relative] ?? "")
}

// Where a drawing of `cx` × `cy` EMU turned `rot` sits: as a character, or anchored as its wp:anchor says (`page`: to
// the page, OdfDrawingHost.page).
function frameOf(document: XmlDocument, holder: Holder, cx: number, cy: number, rot: number, page: string | undefined): Frame {
	const place = holder.inline ? undefined : anchoredOf(document, holder.node)
	const properties: (readonly [string, string | undefined])[] = []
	let anchorType = "as-char"
	let x = 0
	let y = 0

	if (place !== undefined) {
		if (place.simple) refuse("a drawing placed by its simple position")

		const h = RELATIVE_H[place.h.relative]
		const v = RELATIVE_V[place.v.relative]

		if (h === undefined) refuse(`a drawing placed from the ${place.h.relative} area`)
		if (v === undefined) refuse(`a drawing placed from the ${place.v.relative} area`)
		if (place.h.align !== undefined && !ALIGN_H.has(place.h.align)) refuse("a drawing of that horizontal alignment")
		if (place.v.align !== undefined && ALIGN_V[place.v.align] === undefined) refuse("a drawing of that vertical alignment")
		if (place.wrap !== "wrapNone" && place.wrap !== "wrapTopAndBottom" && WRAP_SIDES[place.side] === undefined)
			refuse("a drawing wrapped on its wider side")

		anchorType = page !== undefined ? "page" : h === "char" || v === "line" ? "char" : "paragraph"
		x = place.h.offset ?? 0
		y = place.v.offset ?? 0

		const [top, bottom, left, right] = place.dist

		properties.push(
			["style:wrap", place.wrap === "wrapNone" ? "run-through" : place.wrap === "wrapTopAndBottom" ? "none" : WRAP_SIDES[place.side]],
			["style:run-through", place.wrap === "wrapNone" ? (place.behind ? "background" : "foreground") : undefined],
			["style:wrap-contour", place.wrap === "wrapTight" ? "true" : undefined],
			["style:wrap-contour-mode", place.wrap === "wrapTight" ? "outside" : undefined],
			["fo:margin-top", points(top)],
			["fo:margin-bottom", points(bottom)],
			["fo:margin-left", points(left)],
			["fo:margin-right", points(right)],
			["style:horizontal-pos", place.h.align ?? "from-left"],
			["style:horizontal-rel", h],
			["style:vertical-pos", place.v.align === undefined ? "from-top" : ALIGN_V[place.v.align]],
			["style:vertical-rel", v]
		)
	}

	const z = place === undefined ? 0 : Math.max(0, Math.round(place.z) - 2)
	const anchored: readonly (readonly [string, string | undefined])[] = [
		["text:anchor-type", anchorType],
		["text:anchor-page-number", anchorType === "page" && page !== "" ? page : undefined]
	]

	if (rot === 0) {
		const at: (readonly [string, string | undefined])[] =
			place === undefined
				? []
				: [
						["svg:x", points(x)],
						["svg:y", points(y)]
					]

		return { place: attributes([...anchored, ...at]), turn: "", z, properties }
	}

	// Turned about its centre (§19.228 draw:transform): the unturned box's corner where the turn takes it.
	const theta = ((rot / 60_000) * Math.PI) / 180
	const tx = x + cx / 2 - ((cx / 2) * Math.cos(theta) - (cy / 2) * Math.sin(theta))
	const ty = y + cy / 2 - ((cx / 2) * Math.sin(theta) + (cy / 2) * Math.cos(theta))

	return {
		place: attributes(anchored),
		turn: attributes([["draw:transform", `rotate (${String(-theta)}) translate (${points(tx)} ${points(ty)})`]]),
		z,
		properties
	}
}

function color(paint: Paint): string {
	return `#${paint.color.toLowerCase()}`
}

function opacity(paint: Paint): string | undefined {
	return paint.alpha >= 100_000 ? undefined : `${Math.round(paint.alpha / 10) / 100}%`
}

function strokeProperties(outline: Outline | "none", host: OdfDrawingHost): (readonly [string, string | undefined])[] {
	if (outline === "none") return [["draw:stroke", "none"]]
	if (outline.dash !== undefined) refuse("a dashed outline")
	if (outline.alpha < 100_000) refuse("a transparent outline")

	const endWidth = Math.max(outline.width, MIN_LINE_END_BASE) * 3

	return [
		["draw:stroke", "solid"],
		["svg:stroke-color", color(outline)],
		["svg:stroke-width", points(outline.width)],
		["draw:marker-start", outline.head === undefined ? undefined : host.marker(outline.head)],
		["draw:marker-start-width", outline.head === undefined ? undefined : points(endWidth)],
		["draw:marker-start-center", outline.head === undefined ? undefined : String(centred(outline.head))],
		["draw:marker-end", outline.tail === undefined ? undefined : host.marker(outline.tail)],
		["draw:marker-end-width", outline.tail === undefined ? undefined : points(endWidth)],
		["draw:marker-end-center", outline.tail === undefined ? undefined : String(centred(outline.tail))]
	]
}

function borderOf(outline: Outline): string {
	return `${points(outline.width)} solid ${color(outline)}`
}

// Whether a line end's marker sits centred on the line's end (a diamond, an oval) rather than ending there.
function centred(type: string): boolean {
	return type === "diamond" || type === "oval"
}

function fillProperties(fill: Paint | "none"): (readonly [string, string | undefined])[] {
	return fill === "none"
		? [["draw:fill", "none"]]
		: [
				["draw:fill", "solid"],
				["draw:fill-color", color(fill)],
				["draw:opacity", opacity(fill)]
			]
}

function textProperties(body: Body): (readonly [string, string | undefined])[] {
	const [left, top, right, bottom] = body.insets

	return [
		["fo:padding-top", points(top)],
		["fo:padding-bottom", points(bottom)],
		["fo:padding-left", points(left)],
		["fo:padding-right", points(right)],
		["draw:textarea-vertical-align", body.anchor === "ctr" ? "middle" : body.anchor === "b" ? "bottom" : "top"]
	]
}

// A new or changed drawing; refuses what ODF's frames and shapes cannot show as it does.
export function odfDrawing(document: XmlDocument, drawing: number, host: OdfDrawingHost): string {
	const holder = holderOf(document, drawing)

	if (holder === undefined) refuse("a drawing that is neither inline nor anchored")
	if (holder.title !== "" && holder.title !== holder.descr) refuse("a picture's title beside its description")
	if (!(holder.cx >= 0 && holder.cy >= 0)) refuse("a drawing of no size")

	if (holder.control) refuse("a form control, which has no form as a drawing")

	const data = descendantElement(document, holder.node, "graphicData")
	const uri = data < 0 ? undefined : document.attribute(data, "uri")
	const listeners = listenersOf(holder.macro)
	const description = holder.descr === "" ? "" : `<svg:desc>${escText(holder.descr)}</svg:desc>`
	// A frame takes its event listeners before svg:desc, a shape after it (ODF 1.3 Part 3, draw:frame and draw:custom-shape).
	const desc: Described = { frame: listeners + description, shape: description + listeners }

	if (uri === PICTURE_URI) return picture(document, holder, data, desc, host)
	if (uri === SHAPE_URI) return shape(document, holder, data, desc, host)

	return refuse("a new or changed chart, group or diagram")
}

// A drawing's description and event listeners, in the order a frame and a shape take them.
interface Described {
	readonly frame: string
	readonly shape: string
}

function picture(document: XmlDocument, holder: Holder, data: number, desc: Described, host: OdfDrawingHost): string {
	const pic = descendantElement(document, data, "pic")
	const blip = descendantElement(document, pic, "blip")
	const spPr = childElement(document, pic, "spPr")
	const turn = turnOf(document, childElement(document, spPr, "xfrm"))
	const crop = cropOf(document, descendantElement(document, pic, "srcRect"))
	const outline = outlineOf(document, spPr, -1)
	const effects = blipEffects(document, blip)
	const { href, size } = host.picture(blip < 0 ? "" : (document.attribute(blip, "r:embed") ?? ""))
	const properties: (readonly [string, string | undefined])[] = []

	if (outline === undefined) refuse("a picture's outline of no plain colour")
	if (effects.others.length > 0) refuse("a picture's colour effects")

	// Both the stroke and the border: LibreOffice draws the stroke round a picture whose style has no parent, as this
	// one, and the border round any other.
	properties.push(...strokeProperties(outline, host), ["draw:fill", "none"])

	if (outline !== "none") properties.push(["fo:border", borderOf(outline)])

	// draw:image-opacity (ODF 1.3 Part 3): the picture's alpha modulation, as a percentage.
	if (effects.alpha < 100_000) properties.push(["draw:image-opacity", `${effects.alpha / 1000}%`])

	if (turn.flipH || turn.flipV)
		properties.push(["style:mirror", turn.flipH && turn.flipV ? "horizontal vertical" : turn.flipH ? "horizontal" : "vertical"])

	if (crop.l !== 0 || crop.t !== 0 || crop.r !== 0 || crop.b !== 0) {
		if (size === undefined) refuse("a cropped picture whose own size the file does not say")

		// fo:clip (§20.179): rect(top, right, bottom, left), each a length cut off the picture's own size.
		const side = (fraction: number, length: number): string => `${Math.round((fraction / 100_000) * length * 1_000_000) / 1_000_000}pt`

		properties.push([
			"fo:clip",
			`rect(${side(crop.t, size.height)}, ${side(crop.r, size.width)}, ${side(crop.b, size.height)}, ${side(crop.l, size.width)})`
		])
	}

	const frame = frameOf(document, holder, holder.cx, holder.cy, turn.rot, host.page)
	const style = host.graphicStyle(attributes([...properties, ...frame.properties]))

	return `<draw:frame${host.declarations} draw:style-name="${esc(style)}" draw:name="${esc(host.name("Image"))}"${frame.place} svg:width="${points(holder.cx)}" svg:height="${points(holder.cy)}"${frame.turn} draw:z-index="${String(frame.z)}"><draw:image xlink:href="${esc(href)}" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>${desc.frame}</draw:frame>`
}

function shape(document: XmlDocument, holder: Holder, data: number, desc: Described, host: OdfDrawingHost): string {
	const wsp = descendantElement(document, data, "wsp")
	const spPr = childElement(document, wsp, "spPr")
	const style = childElement(document, wsp, "style")
	const geometry = childElement(document, spPr, "prstGeom")
	const preset = geometry < 0 ? undefined : document.attribute(geometry, "prst")
	const turn = turnOf(document, childElement(document, spPr, "xfrm"))
	const fill = fillOf(document, spPr, style)
	const outline = outlineOf(document, spPr, style)
	const content = descendantElement(document, childElement(document, wsp, "txbx"), "txbxContent")
	const body = bodyOf(document, childElement(document, wsp, "bodyPr"))
	const blocks: number[] = []

	if (preset === undefined) refuse("a shape of an outline of its own")
	if (fill === undefined) refuse("a shape's fill of no plain colour")
	if (outline === undefined) refuse("a shape's outline of no plain colour")

	for (let block = content < 0 ? -1 : document.firstChildElement(content); block >= 0; block = document.nextSiblingElement(block))
		blocks.push(block)

	if (flag(document, childElement(document, wsp, "cNvSpPr"), "txBox") && preset === "rect" && guidesOf(document, geometry).length === 0) {
		// A text box: a frame holding its text (§10.4.3), its outline a border; growing with its text, its height the
		// least the text box has.
		if (turn.flipH || turn.flipV) refuse("a mirrored text box")
		if (
			outline !== "none" &&
			(outline.dash !== undefined || outline.head !== undefined || outline.tail !== undefined || outline.alpha < 100_000)
		)
			refuse("a text box's outline ODF's frames do not draw")

		const frame = frameOf(document, holder, holder.cx, holder.cy, turn.rot, host.page)
		const properties: (readonly [string, string | undefined])[] = [
			...fillProperties(fill),
			["fo:border", outline === "none" ? "none" : borderOf(outline)],
			...textProperties(body),
			...frame.properties
		]
		const name = host.graphicStyle(attributes(properties))
		const height = body.autoFit ? "" : ` svg:height="${points(holder.cy)}"`
		const minHeight = body.autoFit ? ` fo:min-height="${points(holder.cy)}"` : ""

		return `<draw:frame${host.declarations} draw:style-name="${esc(name)}" draw:name="${esc(host.name("Frame"))}"${frame.place} svg:width="${points(holder.cx)}"${height}${frame.turn} draw:z-index="${String(frame.z)}"><draw:text-box${minHeight}>${host.text(blocks)}</draw:text-box>${desc.frame}</draw:frame>`
	}

	if (blocks.some(block => document.localName(block) !== "p")) refuse("a table in a shape's text")

	const outlineAttributes = odfPresetAttributes(preset, guidesOf(document, geometry), {
		cx: holder.cx,
		cy: holder.cy,
		flipH: turn.flipH,
		flipV: turn.flipV
	})

	if (outlineAttributes === undefined) refuse(`the shape ${preset}`)

	// ODF mirrors a custom shape after its turn, DrawingML before: under one mirror the turn reads the other way.
	const rot = turn.flipH !== turn.flipV && turn.rot !== 0 ? FULL_TURN - turn.rot : turn.rot
	const frame = frameOf(document, holder, holder.cx, holder.cy, rot, host.page)
	const properties: (readonly [string, string | undefined])[] = [
		...fillProperties(fill),
		...strokeProperties(outline, host),
		...(blocks.length === 0 ? [] : textProperties(body)),
		...frame.properties
	]
	const name = host.graphicStyle(attributes(properties))
	const enhanced = `<draw:enhanced-geometry${outlineAttributes.map(([key, value]) => ` ${key}="${esc(value)}"`).join("")}/>`

	return `<draw:custom-shape${host.declarations} draw:style-name="${esc(name)}" draw:name="${esc(host.name("Shape"))}"${frame.place} svg:width="${points(holder.cx)}" svg:height="${points(holder.cy)}"${frame.turn} draw:z-index="${String(frame.z)}">${desc.shape}${blocks.length === 0 ? "" : host.text(blocks)}${enhanced}</draw:custom-shape>`
}
