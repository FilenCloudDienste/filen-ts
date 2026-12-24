import type { Node } from "prosemirror-model"
import { parseFraction } from "../../../drawingml/reader"
import { NodeKind, decodeUtf8, escapeAttribute, type XmlDocument } from "../../../xml/index"
import type { DocxEditContext } from "../../edit/context"
import { NO_SOURCE, PICTURE_WATERMARK_ID, TEXT_WATERMARK_ID, docxSchema } from "../../edit/schema"
import { anchorAxis, type DrawingInfo } from "../../model/drawings"
import { Item, type StoryPart } from "../../model/index"
import { Ns } from "../../model/namespaces"
import { galleryPresetOf } from "../../../presentation/edit/commands/insert"
import { isDocxShapePreset, type DocxCrop, type DocxShapeColor } from "../../edit/commands/drawings"
import {
	NO_CROP,
	TEXT_BOX_INSET_X,
	TEXT_BOX_LINE,
	TEXT_BOX_INSET_Y,
	WORD_ART_SIZE,
	drawingEdit,
	drawingState,
	drawingZ,
	graphicProperties,
	graphicTop,
	graphicTransform,
	isLinePreset,
	isNewChart,
	isNewDiagram,
	isNewGroup,
	isNewMember,
	isNewPicture,
	isNewShape,
	isNewWatermark,
	memberSource,
	pictureFill,
	sameCrop,
	shapeProperties,
	sourceDrawing,
	sourceFactsOf,
	textBoxLines,
	type DrawingState
} from "../../objects/edit"
import { sniffImage } from "../../objects/images"
import { pendingMediaRelationship } from "../../pendingMedia"
import { OFFICE_THEME, applyColorTransforms } from "../../theme/index"
import { textElement, type Out } from "../markup"
import { chartRelationship } from "../parts/charts"
import { diagramRelationships } from "../parts/diagrams"
import { mediaRelationship } from "../parts/media"
import { src } from "../source"
import type { StoryWriting } from "../story"
import { DocxWriteError } from "../values"
import type { AtomWriter } from "./index"

// Drawings a command changed and pictures a command inserted. A changed drawing is its source bytes with
// exactly the markup the change touches rewritten in place (extents, the shape's transform, the alt text,
// the picture's crop, the anchor's position and wrapping, an inline frame turned into an anchor or back), so
// everything the editor does not model stays as it was. A drawing inside mc:AlternateContent also has its VML
// fallback (the copy Word keeps for older readers) brought in line: its style's size, rotation, position and
// wrapping, its picture's crop and its alt text. A new picture is a DrawingML inline (or anchored) picture as Word writes one, its bytes a
// media part of the save (parts/media.ts); a new chart a graphic frame naming its chart part (parts/charts.ts); a new
// SmartArt graphic one naming its diagram parts (parts/diagrams.ts).

const nodes = docxSchema.nodes
const WP_URI = "http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"
const A_URI = "http://schemas.openxmlformats.org/drawingml/2006/main"
const PIC_URI = "http://schemas.openxmlformats.org/drawingml/2006/picture"
const R_URI = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const W10_URI = "urn:schemas-microsoft-com:office:word"
const V_URI = "urn:schemas-microsoft-com:vml"
const O_URI = "urn:schemas-microsoft-com:office:office"
const SVG_URI = "http://schemas.microsoft.com/office/drawing/2016/SVG/main"
const WPS_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
const C_URI = "http://schemas.openxmlformats.org/drawingml/2006/chart"
const DGM_URI = "http://schemas.openxmlformats.org/drawingml/2006/diagram"
const WPG_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"
// The a:blip extension holding an SVG picture's own bytes ([MS-ODRAWXML] 2.3.10 svgBlip).
const SVG_EXTENSION = "{96DAC541-7B7A-43D3-8B79-37D633B846F1}"
const EMU_PER_POINT = 12700
// Word's distance from text of a floating picture: 0.125 in left and right.
const FLOAT_DISTANCE = 114300
// Children an inline frame may have (CT_Inline); an anchor's others go when it becomes inline.
const INLINE_CHILDREN = new Set(["extent", "effectExtent", "docPr", "cNvGraphicFramePr", "graphic"])
const WRAP_ELEMENTS = new Set(["wrapNone", "wrapSquare", "wrapTight", "wrapThrough", "wrapTopAndBottom"])
// ST_RelFromH / ST_RelFromV as VML's mso-position-*-relative names them.
const VML_RELATIVE_H: Readonly<Record<string, string>> = {
	column: "text",
	margin: "margin",
	page: "page",
	character: "char",
	leftMargin: "left-margin-area",
	rightMargin: "right-margin-area",
	insideMargin: "inner-margin-area",
	outsideMargin: "outer-margin-area"
}
const VML_RELATIVE_V: Readonly<Record<string, string>> = {
	paragraph: "text",
	margin: "margin",
	page: "page",
	line: "line",
	topMargin: "top-margin-area",
	bottomMargin: "bottom-margin-area",
	insideMargin: "inner-margin-area",
	outsideMargin: "outer-margin-area"
}

// A VML position in percent, which goes before margin-left / margin-top.
const VML_PERCENT_POSITION = ["mso-left-percent", "mso-top-percent"]

// ---- edits on source bytes -----------------------------------------------------------------------------

// Source bytes [from, to) written as `text`.
interface Edit {
	readonly from: number
	readonly to: number
	readonly text: string
}

// Source bytes [from, to) of the story's part with `edits` made, stories rewritten inside spliced in.
function writeEdited(w: StoryWriting, out: Out, from: number, to: number, edits: readonly Edit[]): void {
	const ordered = edits.map((edit, index) => ({ edit, index })).sort((a, b) => a.edit.from - b.edit.from || a.index - b.index)
	let at = from

	for (const { edit } of ordered) {
		if (edit.from < at || edit.to < edit.from || edit.to > to) throw new DocxWriteError("unsupported", "Overlapping drawing changes")

		w.copySource(out, at, edit.from, false)
		out.text(edit.text)
		at = edit.to
	}

	w.copySource(out, at, to, false)
}

function isSpace(b: number | undefined): boolean {
	return b === 32 || b === 9 || b === 10 || b === 13
}

// Sets unprefixed attribute `name` of `node` to `value` (null: removes it).
function setAttribute(document: XmlDocument, node: number, name: string, value: string | null, edits: Edit[]): void {
	const bytes = document.bytes
	const spans = document.attributeSpans(node)

	for (let k = 0; k < spans.length; k += 4) {
		const nameStart = spans[k] ?? 0

		if (decodeUtf8(bytes, nameStart, spans[k + 1] ?? 0) !== name) continue

		if (value === null) {
			let from = nameStart

			while (from > document.start(node) && isSpace(bytes[from - 1])) from--

			edits.push({ from, to: (spans[k + 3] ?? 0) + 1, text: "" })
		} else {
			edits.push({ from: spans[k + 2] ?? 0, to: spans[k + 3] ?? 0, text: escapeAttribute(value) })
		}

		return
	}

	if (value === null) return

	const at = document.openEnd(node) - (document.isSelfClosing(node) ? 2 : 1)

	edits.push({ from: at, to: at, text: ` ${name}="${escapeAttribute(value)}"` })
}

function attributeOf(document: XmlDocument, node: number, name: string): string | undefined {
	const spans = document.attributeSpans(node)

	for (let k = 0; k < spans.length; k += 4) {
		if (decodeUtf8(document.bytes, spans[k] ?? 0, spans[k + 1] ?? 0) === name)
			return decodeUtf8(document.bytes, spans[k + 2] ?? 0, spans[k + 3] ?? 0)
	}

	return undefined
}

// The raw attributes of a start tag other than those named in `drop`, as written (" name='value'"...).
function keptAttributes(document: XmlDocument, node: number, drop: ReadonlySet<string>): string {
	const bytes = document.bytes
	const spans = document.attributeSpans(node)
	let out = ""

	for (let k = 0; k < spans.length; k += 4) {
		const name = decodeUtf8(bytes, spans[k] ?? 0, spans[k + 1] ?? 0)

		if (!drop.has(name)) out += ` ${decodeUtf8(bytes, spans[k] ?? 0, (spans[k + 3] ?? 0) + 1)}`
	}

	return out
}

function children(document: XmlDocument, node: number): number[] {
	const out: number[] = []

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) out.push(child)

	return out
}

// ---- values ----------------------------------------------------------------------------------------------

function int(value: number): string {
	return String(Math.round(value))
}

// A blip fill's a:srcRect for `crop` (sides of 0 left out, their default), as Word writes it.
function srcRectMarkup(a: string, crop: DocxCrop): string {
	const sides: [string, number][] = [
		["l", crop.left],
		["t", crop.top],
		["r", crop.right],
		["b", crop.bottom]
	]
	const attributes = sides
		.filter(([, value]) => value !== 0)
		.map(([name, value]) => ` ${name}="${int(value)}"`)
		.join("")

	return `<${a === "" ? "" : `${a}:`}srcRect${attributes}/>`
}

// A VML crop side (v:imagedata cropleft...): a fraction in 1/65536ths, as Word writes it; null when none.
function vmlCrop(value: number): string | null {
	return value === 0 ? null : `${int((value / 100000) * 65536)}f`
}

function points(emu: number): string {
	return `${String(Math.round((emu / EMU_PER_POINT) * 100) / 100)}pt`
}

// The descr attribute of alternative text `descr`; "" for none.
function descrMarkup(descr: string): string {
	return descr === "" ? "" : ` descr="${escapeAttribute(descr)}"`
}

// How far a box of cx x cy rotated by `degrees` reaches past its own extent on each side (the effect extent a
// rotated inline drawing needs): [left and right, top and bottom].
function rotationReach(cx: number, cy: number, degrees: number): [number, number] {
	if (degrees % 360 === 0) return [0, 0]

	const radians = (degrees * Math.PI) / 180
	const cos = Math.abs(Math.cos(radians))
	const sin = Math.abs(Math.sin(radians))

	return [Math.round((cx * cos + cy * sin - cx) / 2), Math.round((cx * sin + cy * cos - cy) / 2)]
}

// A wrap element for `mode` (behind and in front of text: wrapNone), keeping the source's polygon of a tight or
// through wrapping where the mode still has one, and its wrapText side.
function wrapMarkup(part: StoryPart, wp: string, mode: string, source: number): string {
	const qualify = (local: string): string => (wp === "" ? local : `${wp}:${local}`)
	const document = part.document

	if (mode === "behind" || mode === "inFront") return `<${qualify("wrapNone")}/>`
	if (mode === "topAndBottom") return `<${qualify("wrapTopAndBottom")}/>`

	const side = source >= 0 ? (attributeOf(document, source, "wrapText") ?? "bothSides") : "bothSides"
	const local = mode === "tight" ? "wrapTight" : mode === "through" ? "wrapThrough" : "wrapSquare"

	if (local === "wrapSquare") return `<${qualify(local)} wrapText="${escapeAttribute(side)}"/>`

	const polygon = source < 0 ? -1 : part.reader.child(source, Ns.WP, "wrapPolygon")
	const shape =
		polygon >= 0
			? decodeUtf8(document.bytes, document.start(polygon), document.end(polygon))
			: `<${qualify("wrapPolygon")} edited="0"><${qualify("start")} x="0" y="0"/><${qualify("lineTo")} x="0" y="21600"/><${qualify("lineTo")} x="21600" y="21600"/><${qualify("lineTo")} x="21600" y="0"/><${qualify("lineTo")} x="0" y="0"/></${qualify("wrapPolygon")}>`

	return `<${qualify(local)} wrapText="${escapeAttribute(side)}">${shape}</${qualify(local)}>`
}

function positionMarkup(wp: string, axis: "H" | "V", relative: string, offset: number): string {
	const qualify = (local: string): string => (wp === "" ? local : `${wp}:${local}`)

	return `<${qualify(`position${axis}`)} relativeFrom="${escapeAttribute(relative)}"><${qualify("posOffset")}>${int(offset)}</${qualify("posOffset")}></${qualify(`position${axis}`)}>`
}

// A size relative to the page or margins (wp14:sizeRelH / sizeRelV holding a positive percentage, MS-ODRAWXML
// 2.18.1.3-4) is what Word lays that axis out by, not the extent: an axis a resize set turns absolute, written
// as Word writes an absolute size there (0: Word reads only positive values as relative, MS-ODRAWXML note <125>).
function absoluteSize(document: XmlDocument, frame: number, container: string, local: string, edits: Edit[]): void {
	for (const relative of children(document, frame)) {
		if (document.localName(relative) !== container) continue

		for (const percent of children(document, relative)) {
			if (document.localName(percent) !== local || document.isSelfClosing(percent)) continue

			// ST_Percentage: thousandths of a percent, or "NN%" (Strict).
			const value = parseFraction(decodeUtf8(document.bytes, document.openEnd(percent), document.contentEnd(percent)), Number.NaN)

			if (value > 0) edits.push({ from: document.openEnd(percent), to: document.contentEnd(percent), text: "0" })
		}
	}
}

// Sets the alternative text (null: none) of a wp:docPr or cNvPr. A drawing marked decorative has none (Word disables it
// while marked): described, it is not.
function describe(document: XmlDocument, properties: number, value: string | null, edits: Edit[]): void {
	setAttribute(document, properties, "descr", value, edits)

	if (value === null) return

	const end = document.end(properties)

	for (let at = properties + 1; at < document.count && document.start(at) < end; at++) {
		if (
			document.kinds[at] === NodeKind.Element &&
			document.localName(at) === "decorative" &&
			/^(1|true|on)$/.test(attributeOf(document, at, "val") ?? "")
		)
			setAttribute(document, at, "val", "0", edits)
	}
}

// Sets the alternative text a drawing's element repeats on its own cNvPr as describe does: a picture's always, another's
// only where it has one (left by a group it was in), which would come back once grouped again.
function describeOwn(part: StoryPart, drawing: DrawingInfo, value: string | null, edits: Edit[]): void {
	const element = graphicTop(part, drawing)
	const own = element < 0 ? -1 : graphicProperties(part, element)

	if (own >= 0 && (drawing.graphic === "picture" || attributeOf(part.document, own, "descr") !== undefined))
		describe(part.document, own, value, edits)
}

// ---- a changed source drawing ------------------------------------------------------------------------------

// The edits a drawing's DrawingML frame needs to be `state` (as its source `drawing` is `base`).
function frameEdits(
	w: StoryWriting,
	part: StoryPart,
	node: Node,
	drawing: DrawingInfo,
	base: DrawingState,
	state: DrawingState,
	edits: Edit[]
): void {
	const document = part.document
	const reader = part.reader
	const frame = drawing.frame

	if (frame < 0) throw new DocxWriteError("unsupported", "A changed drawing without a frame")

	const wp = document.prefix(frame)
	const qualify = (local: string): string => (wp === "" ? local : `${wp}:${local}`)
	const extent = reader.child(frame, Ns.WP, "extent")
	const effect = reader.child(frame, Ns.WP, "effectExtent")
	const resized = state.cx !== base.cx || state.cy !== base.cy
	const turned = state.rot !== base.rot

	if (resized) {
		if (extent < 0) throw new DocxWriteError("unsupported", "A resized drawing without an extent")

		setAttribute(document, extent, "cx", int(state.cx), edits)
		setAttribute(document, extent, "cy", int(state.cy), edits)

		// Set inline, an anchor loses its relative sizes whole (placementEdits).
		if (state.wrap !== "inline" || base.wrap === "inline") {
			if (state.cx !== base.cx) absoluteSize(document, frame, "sizeRelH", "pctWidth", edits)
			if (state.cy !== base.cy) absoluteSize(document, frame, "sizeRelV", "pctHeight", edits)
		}
	}

	const xfrm = graphicTransform(part, drawing)

	if (resized && xfrm >= 0) {
		const ext = reader.child(xfrm, Ns.A, "ext")

		if (ext >= 0) {
			setAttribute(document, ext, "cx", int(state.cx), edits)
			setAttribute(document, ext, "cy", int(state.cy), edits)
		}
	}

	if (turned) {
		if (xfrm < 0) throw new DocxWriteError("unsupported", "A rotated drawing without a transform")

		setAttribute(document, xfrm, "rot", state.rot === 0 ? null : int(state.rot * 60000), edits)
	}

	// The effect extent covers what a rotation reaches past the extent (Word lays inline drawings out by it).
	if ((resized || turned) && (state.rot !== 0 || base.sourceRot !== 0)) {
		const [oldH, oldV] = rotationReach(base.cx, base.cy, base.sourceRot)
		const [newH, newV] = rotationReach(state.cx, state.cy, state.rot)
		const values = [
			drawing.effectLeft - oldH + newH,
			drawing.effectTop - oldV + newV,
			drawing.effectRight - oldH + newH,
			drawing.effectBottom - oldV + newV
		]

		if (effect >= 0) {
			;["l", "t", "r", "b"].forEach((name, k) => setAttribute(document, effect, name, int(values[k] ?? 0), edits))
		} else if (extent >= 0) {
			edits.push({
				from: document.end(extent),
				to: document.end(extent),
				text: `<${qualify("effectExtent")} l="${int(values[0] ?? 0)}" t="${int(values[1] ?? 0)}" r="${int(values[2] ?? 0)}" b="${int(values[3] ?? 0)}"/>`
			})
		}
	}

	if (state.descr !== base.descr) {
		const value = state.descr === "" ? null : state.descr

		if (drawing.docPr < 0) throw new DocxWriteError("unsupported", "A described drawing without wp:docPr")

		describe(document, drawing.docPr, value, edits)
		describeOwn(part, drawing, value, edits)
	}

	// A picture swapped in place has its crop written with its blip (pictureEdits).
	if (!sameCrop(state.crop, base.crop) && typeof drawingEdit(node)?.media !== "number") {
		const fill = pictureFill(part, drawing)
		const blip = fill < 0 ? -1 : reader.child(fill, Ns.A, "blip")

		if (blip < 0) throw new DocxWriteError("unsupported", "A cropped drawing without a picture fill")

		const rect = reader.child(fill, Ns.A, "srcRect")
		const markup = srcRectMarkup(document.prefix(blip), state.crop)

		// CT_BlipFillProperties: blip, srcRect, then the fill mode.
		if (rect >= 0) edits.push({ from: document.start(rect), to: document.end(rect), text: markup })
		else edits.push({ from: document.end(blip), to: document.end(blip), text: markup })
	}

	placementEdits(w, part, node, drawing, base, state, edits)
	shapePropertyEdits(part, drawing, base, state, edits)
}

function placementEdits(
	w: StoryWriting,
	part: StoryPart,
	node: Node,
	drawing: DrawingInfo,
	base: DrawingState,
	state: DrawingState,
	edits: Edit[]
): void {
	const document = part.document
	const reader = part.reader
	const frame = drawing.frame
	const wasInline = base.wrap === "inline"
	const inline = state.wrap === "inline"
	const moved = state.posX !== base.posX || state.posY !== base.posY || state.relH !== base.relH || state.relV !== base.relV
	const rewrapped = state.wrap !== base.wrap
	const kids = children(document, frame)
	const named = (local: string): number => kids.find(child => reader.group(child) === Ns.WP && document.localName(child) === local) ?? -1
	const wrapNode = kids.find(child => reader.group(child) === Ns.WP && WRAP_ELEMENTS.has(document.localName(child))) ?? -1
	const extent = named("extent")
	const docPr = named("docPr")
	const effect = named("effectExtent")
	const prefix = document.prefix(frame)
	const local = (name: string): string => (prefix === "" ? name : `${prefix}:${name}`)
	const position = (axis: "H" | "V"): string =>
		axis === "H" ? positionMarkup(prefix, "H", state.relH, state.posX ?? 0) : positionMarkup(prefix, "V", state.relV, state.posY ?? 0)

	if (wasInline && inline) return

	if (!wasInline && !inline) {
		if (rewrapped) {
			const markup = wrapMarkup(part, prefix, state.wrap, wrapNode)

			if (wrapNode >= 0) edits.push({ from: document.start(wrapNode), to: document.end(wrapNode), text: markup })
			else if (docPr >= 0) edits.push({ from: document.start(docPr), to: document.start(docPr), text: markup })
			else throw new DocxWriteError("unsupported", "An anchor without wp:docPr")

			const behind = state.wrap === "behind"

			if (behind !== (drawing.anchor?.behindDoc ?? false)) setAttribute(document, frame, "behindDoc", behind ? "1" : "0", edits)
		}

		if (moved) {
			// All that states the position goes for the new one, an mc:AlternateContent of a percentage whole.
			const holders = new Set([
				...anchorAxis(document, frame, "positionH").holders,
				...anchorAxis(document, frame, "positionV").holders
			])
			const first = Math.min(...holders)
			const text = position("H") + position("V")

			if (holders.size === 0 && extent >= 0) edits.push({ from: document.start(extent), to: document.start(extent), text })

			for (const holder of holders)
				edits.push({ from: document.start(holder), to: document.end(holder), text: holder === first ? text : "" })

			// Offsets count only while the anchor is not placed by simplePos.
			if (drawing.anchor?.simplePos === true) setAttribute(document, frame, "simplePos", "0", edits)
		}

		if (state.z !== undefined && state.z !== base.z) setAttribute(document, frame, "relativeHeight", String(state.z), edits)

		return
	}

	if (wasInline) {
		// Inline to floating: an anchor with Word's defaults, the inline's other attributes (wp14 ids) kept.
		const kept = keptAttributes(document, frame, new Set(["distT", "distB", "distL", "distR"]))
		const behind = state.wrap === "behind" ? "1" : "0"
		const z = drawingZ(w.env.context, node, state)

		edits.push({
			from: document.start(frame),
			to: document.openEnd(frame),
			text: `<${local("anchor")} distT="0" distB="0" distL="${String(FLOAT_DISTANCE)}" distR="${String(FLOAT_DISTANCE)}" simplePos="0" relativeHeight="${String(z)}" behindDoc="${behind}" locked="0" layoutInCell="1" allowOverlap="1"${kept}>`
		})

		if (extent < 0 || docPr < 0) throw new DocxWriteError("unsupported", "An inline drawing without wp:extent or wp:docPr")

		edits.push({
			from: document.start(extent),
			to: document.start(extent),
			text: `<${local("simplePos")} x="0" y="0"/>${position("H")}${position("V")}`
		})

		const after = effect >= 0 ? effect : extent

		edits.push({ from: document.end(after), to: document.end(after), text: wrapMarkup(part, prefix, state.wrap, -1) })
		edits.push({ from: document.contentEnd(frame), to: document.end(frame), text: `</${local("anchor")}>` })

		return
	}

	// Floating to inline: what CT_Inline has, nothing of the anchor's placement.
	const kept = keptAttributes(
		document,
		frame,
		new Set([
			"distT",
			"distB",
			"distL",
			"distR",
			"simplePos",
			"relativeHeight",
			"behindDoc",
			"locked",
			"layoutInCell",
			"allowOverlap",
			"hidden"
		])
	)

	edits.push({
		from: document.start(frame),
		to: document.openEnd(frame),
		text: `<${local("inline")} distT="0" distB="0" distL="0" distR="0"${kept}>`
	})

	for (const child of kids) {
		if (reader.group(child) === Ns.WP && INLINE_CHILDREN.has(document.localName(child))) continue
		if (reader.group(child) === Ns.A && document.localName(child) === "graphic") continue

		edits.push({ from: document.start(child), to: document.end(child), text: "" })
	}

	edits.push({ from: document.contentEnd(frame), to: document.end(frame), text: `</${local("inline")}>` })
}

// ---- the VML fallback of a drawing inside mc:AlternateContent ------------------------------------------------

// A VML style ("name:value;...") with properties set (null: removed), the others as they were.
export function editStyle(style: string, changes: ReadonlyMap<string, string | null>): string {
	const done = new Set<string>()
	const out: string[] = []

	for (const piece of style.split(";")) {
		const colon = piece.indexOf(":")
		const key = (colon < 0 ? piece : piece.slice(0, colon)).trim().toLowerCase()
		const change = changes.get(key)

		if (change === undefined) {
			if (piece.trim() !== "") out.push(piece)

			continue
		}

		// A property written twice: the first one carries the change, the rest go.
		if (done.has(key)) continue

		done.add(key)

		if (change !== null) out.push(`${key}:${change}`)
	}

	for (const [key, change] of changes) if (!done.has(key) && change !== null) out.push(`${key}:${change}`)

	return out.join(";")
}

// The value of property `key` of a VML style (the first, as editStyle changes it), or undefined.
function styleValue(style: string, key: string): string | undefined {
	for (const piece of style.split(";")) {
		const colon = piece.indexOf(":")

		if (colon >= 0 && piece.slice(0, colon).trim().toLowerCase() === key) return piece.slice(colon + 1).trim()
	}

	return undefined
}

// The VML shape of the mc:Fallback of AlternateContent `alternate`: the first v:* drawing element of its
// w:pict (not a shape type), or -1.
function fallbackShape(part: StoryPart, alternate: number): number {
	const document = part.document
	const reader = part.reader
	const fallback = reader.child(alternate, Ns.MC, "Fallback")
	const pict = fallback < 0 ? -1 : reader.child(fallback, Ns.W, "pict")

	if (pict < 0) return -1

	for (const child of children(document, pict)) {
		if (reader.group(child) === Ns.V && document.localName(child) !== "shapetype") return child
	}

	return -1
}

function fallbackEdits(
	part: StoryPart,
	alternate: number,
	base: DrawingState,
	state: DrawingState,
	edits: Edit[],
	swapped: string | undefined
): void {
	const shape = fallbackShape(part, alternate)

	// No VML copy to keep in line: the fallback is something else (a picture of a chart, say), kept as it is.
	if (shape < 0) return

	const document = part.document
	const reader = part.reader
	const changes = new Map<string, string | null>()

	if (state.cx !== base.cx || state.cy !== base.cy) {
		const style = attributeOf(document, shape, "style") ?? ""

		changes.set("width", points(state.cx))
		changes.set("height", points(state.cy))

		// Relative sizes (tenths of a percent) turn absolute as the DrawingML's do.
		for (const [key, changed] of [
			["mso-width-percent", state.cx !== base.cx],
			["mso-height-percent", state.cy !== base.cy]
		] as const) {
			if (changed && parseFraction(styleValue(style, key) ?? "", Number.NaN) > 0) changes.set(key, "0")
		}
	}

	if (state.rot !== base.rot) changes.set("rotation", state.rot === 0 ? null : String(state.rot))

	// A z order of its own, behind the text below zero (as Word writes VML z-index).
	const restacked = state.z !== undefined && state.z !== base.z

	const moved = state.posX !== base.posX || state.posY !== base.posY || state.relH !== base.relH || state.relV !== base.relV

	if (state.wrap === "inline" && base.wrap !== "inline") {
		for (const key of [
			"position",
			"margin-left",
			"margin-top",
			"z-index",
			"mso-position-horizontal",
			"mso-position-vertical",
			...VML_PERCENT_POSITION
		])
			changes.set(key, null)
		changes.set("mso-position-horizontal-relative", "char")
		changes.set("mso-position-vertical-relative", "line")
	} else if (state.wrap !== "inline" && (moved || base.wrap === "inline")) {
		changes.set("position", "absolute")
		changes.set("margin-left", points(state.posX ?? 0))
		changes.set("margin-top", points(state.posY ?? 0))
		changes.set("mso-position-horizontal", "absolute")
		changes.set("mso-position-horizontal-relative", VML_RELATIVE_H[state.relH] ?? "text")
		changes.set("mso-position-vertical", "absolute")
		changes.set("mso-position-vertical-relative", VML_RELATIVE_V[state.relV] ?? "text")

		for (const key of VML_PERCENT_POSITION) changes.set(key, null)
	}

	if (state.wrap !== "inline") {
		if (restacked) changes.set("z-index", String(state.wrap === "behind" ? -(state.z ?? 0) : (state.z ?? 0)))
		else if (state.wrap !== base.wrap) changes.set("z-index", state.wrap === "behind" ? "-251658240" : "251659264")
	}

	if (changes.size > 0) setAttribute(document, shape, "style", editStyle(attributeOf(document, shape, "style") ?? "", changes), edits)

	if (!sameCrop(state.crop, base.crop) || swapped !== undefined) {
		const imageData =
			children(document, shape).find(child => reader.group(child) === Ns.V && document.localName(child) === "imagedata") ?? -1
		const r = imageData < 0 ? undefined : reader.namespaces.prefixFor(imageData, R_URI)

		if (imageData >= 0 && swapped !== undefined && r !== undefined && r !== "")
			setAttribute(document, imageData, `${r}:id`, swapped, edits)

		if (imageData >= 0) {
			setAttribute(document, imageData, "cropleft", vmlCrop(state.crop.left), edits)
			setAttribute(document, imageData, "croptop", vmlCrop(state.crop.top), edits)
			setAttribute(document, imageData, "cropright", vmlCrop(state.crop.right), edits)
			setAttribute(document, imageData, "cropbottom", vmlCrop(state.crop.bottom), edits)
		}
	}

	if (state.descr !== base.descr) setAttribute(document, shape, "alt", state.descr === "" ? null : state.descr, edits)

	// Its fill and stroke (VML fillcolor / stroke attributes, ECMA-376 Part 4 §19.1.2.19).
	if (state.fill !== undefined) {
		setAttribute(document, shape, "filled", state.fill === "none" ? "f" : "t", edits)
		if (state.fill !== "none") setAttribute(document, shape, "fillcolor", `#${state.fill}`, edits)
	}

	if (state.line !== undefined) {
		setAttribute(document, shape, "stroked", state.line === "none" ? "f" : "t", edits)
		if (state.line !== "none") setAttribute(document, shape, "strokecolor", `#${state.line}`, edits)
	}

	if (state.lineWidth !== undefined) setAttribute(document, shape, "strokeweight", points(state.lineWidth), edits)

	// Its wrapping: w10:wrap for text that flows around it, none for inline, behind and in front.
	if (state.wrap !== base.wrap) {
		const wrap = children(document, shape).find(child => reader.group(child) === Ns.W10 && document.localName(child) === "wrap") ?? -1
		const type =
			state.wrap === "square" || state.wrap === "tight" || state.wrap === "through"
				? state.wrap
				: state.wrap === "topAndBottom"
					? "topAndBottom"
					: null

		if (type === null) {
			if (wrap >= 0) edits.push({ from: document.start(wrap), to: document.end(wrap), text: "" })
		} else if (wrap >= 0) {
			setAttribute(document, wrap, "type", type, edits)
		} else {
			const bound = reader.namespaces.prefixFor(shape, W10_URI)
			const element = bound === undefined || bound === "" ? `w10:wrap xmlns:w10="${W10_URI}"` : `${bound}:wrap`

			if (document.isSelfClosing(shape)) {
				const at = document.openEnd(shape) - 2

				edits.push({ from: at, to: document.openEnd(shape), text: `><${element} type="${type}"/></${document.name(shape)}>` })
			} else {
				edits.push({ from: document.contentEnd(shape), to: document.contentEnd(shape), text: `<${element} type="${type}"/>` })
			}
		}
	}
}

// ---- a shape's fill and outline --------------------------------------------------------------------------------

// EG_FillProperties, and those a:ln takes (EG_LineFillProperties).
const FILLS = new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"])
const LINE_FILLS = new Set(["noFill", "solidFill", "gradFill", "pattFill"])
// What comes before a fill in CT_ShapeProperties.
const BEFORE_FILL = new Set(["xfrm", "custGeom", "prstGeom"])

// A DrawingML fill of `color` (a:noFill, or a:solidFill of an a:srgbClr), qualified by `q`.
function colorFill(q: (local: string) => string, color: DocxShapeColor, declare = ""): string {
	return color === "none"
		? `<${q("noFill")}${declare}/>`
		: `<${q("solidFill")}${declare}><${q("srgbClr")} val="${color}"/></${q("solidFill")}>`
}

// The a:spPr of a changed shape with its fill and outline as commands set them, everything else in it kept.
function shapePropertyEdits(part: StoryPart, drawing: DrawingInfo, base: DrawingState, state: DrawingState, edits: Edit[]): void {
	const filled = state.fill !== base.fill && state.fill !== undefined
	const lined = state.line !== base.line && state.line !== undefined
	const widened = state.lineWidth !== base.lineWidth && state.lineWidth !== undefined

	if (!filled && !lined && !widened) return

	const spPr = shapeProperties(part, drawing)

	if (spPr < 0 || (filled && !base.fillable) || ((lined || widened) && !base.outlinable))
		throw new DocxWriteError("unsupported", "A changed fill or outline of a drawing without shape properties")

	const document = part.document
	const reader = part.reader
	const bound = reader.namespaces.prefixFor(spPr, A_URI)
	const prefix = bound ?? "a"
	// Elements written into a part that binds no prefix to DrawingML declare it.
	const declare = bound === undefined ? ` xmlns:a="${A_URI}"` : ""
	const q = (local: string): string => (prefix === "" ? local : `${prefix}:${local}`)
	const kids = children(document, spPr).filter(child => reader.group(child) === Ns.A)
	const fill = kids.find(child => FILLS.has(document.localName(child))) ?? -1
	const ln = kids.find(child => document.localName(child) === "ln") ?? -1
	let before = -1

	for (const child of kids) if (BEFORE_FILL.has(document.localName(child))) before = child

	// Where new children go: after the fill (or what comes before one), else first.
	const at = fill >= 0 ? document.end(fill) : before >= 0 ? document.end(before) : document.openEnd(spPr)
	let inserted = ""

	if (filled) {
		const markup = colorFill(q, state.fill as DocxShapeColor, declare)

		if (fill >= 0) edits.push({ from: document.start(fill), to: document.end(fill), text: markup })
		else inserted += markup
	}

	if (ln >= 0) {
		if (widened) setAttribute(document, ln, "w", int(state.lineWidth ?? 0), edits)

		if (lined) {
			const markup = colorFill(q, state.line as DocxShapeColor, declare)
			const lineFill =
				children(document, ln).find(child => reader.group(child) === Ns.A && LINE_FILLS.has(document.localName(child))) ?? -1

			if (lineFill >= 0) edits.push({ from: document.start(lineFill), to: document.end(lineFill), text: markup })
			else if (document.isSelfClosing(ln))
				edits.push({ from: document.openEnd(ln) - 2, to: document.openEnd(ln), text: `>${markup}</${document.name(ln)}>` })
			else edits.push({ from: document.openEnd(ln), to: document.openEnd(ln), text: markup })
		}
	} else {
		const width = widened ? ` w="${int(state.lineWidth ?? 0)}"` : ""

		inserted += `<${q("ln")}${width}${declare}>${lined ? colorFill(q, state.line as DocxShapeColor) : ""}</${q("ln")}>`
	}

	if (inserted === "") return

	if (document.isSelfClosing(spPr))
		edits.push({ from: document.openEnd(spPr) - 2, to: document.openEnd(spPr), text: `>${inserted}</${document.name(spPr)}>` })
	else edits.push({ from: at, to: at, text: inserted })
}

function writeChangedDrawing(w: StoryWriting, out: Out, node: Node): void {
	const context = w.env.context
	const part = w.part
	const drawing = sourceDrawing(context, node)
	const own = src(node)

	if (drawing === undefined || drawing.part !== part.index)
		throw new DocxWriteError("missingSource", "A changed drawing without its DrawingML")

	const base = drawingState(context, node.type.create({ ...node.attrs, overrides: null }))
	const state = drawingState(context, node)

	if (!base.placeable && (state.wrap !== base.wrap || state.posX !== base.posX || state.posY !== base.posY || state.descr !== base.descr))
		throw new DocxWriteError("unsupported", "A change to the placement of a drawing that has none to change")
	if (!base.resizable && (state.cx !== base.cx || state.cy !== base.cy))
		throw new DocxWriteError("unsupported", "A resized drawing that cannot be resized")
	if (!base.rotatable && state.rot !== base.rot) throw new DocxWriteError("unsupported", "A rotated drawing that cannot be rotated")
	if (!base.croppable && !sameCrop(state.crop, base.crop))
		throw new DocxWriteError("unsupported", "A cropped drawing that cannot be cropped")

	const document = part.document
	const element = part.node(own)
	const edits: Edit[] = []

	frameEdits(w, part, node, drawing, base, state, edits)

	const swapped = pictureEdits(w, part, node, drawing, state, edits)

	if (part.kinds[own] === Item.AlternateContent) fallbackEdits(part, element, base, state, edits, swapped)

	writeEdited(w, out, document.start(element), document.end(element), edits)
}

// The relationship id of the picture of media `handle` from the part being written (a placeholder the layout
// resolves while laying out edits, when there is no save to add parts to).
function pictureRelationship(w: StoryWriting, handle: number): string {
	const parts = w.env.parts

	return parts === undefined ? pendingMediaRelationship(handle) : mediaRelationship(parts, w.part.name, handle)
}

// Extensions of a blip about its picture, gone with it: the SVG it stands for, artistic effects of it.
const PICTURE_EXTENSIONS = new Set([SVG_EXTENSION, "{BEBA8EAE-BF5A-486C-A8C5-ECC9F3942E4B}"])

// A source picture whose picture Change Picture swapped (its overrides' media): its a:blip anew (the new
// picture's relationship, an SVG's PNG with the SVG as Word writes it; the blip's own attributes, effects and
// other extensions kept) and the a:srcRect of the new picture's own crop, none when it has none. The relationship the
// VML copy shows, or undefined.
function pictureEdits(
	w: StoryWriting,
	part: StoryPart,
	node: Node,
	drawing: DrawingInfo,
	state: DrawingState,
	edits: Edit[]
): string | undefined {
	const edit = drawingEdit(node)
	const media = edit?.media

	if (typeof media !== "number") return undefined

	const document = part.document
	const reader = part.reader
	const fill = pictureFill(part, drawing)
	const blip = fill < 0 ? -1 : reader.child(fill, Ns.A, "blip")
	const bytes = w.env.context.media.bytes(media)
	const image = bytes === undefined ? undefined : sniffImage(bytes)

	if (blip < 0) throw new DocxWriteError("unsupported", "A swapped picture without a picture fill")
	if (image === undefined || typeof image === "string") throw new DocxWriteError("missingSource", `The picture of media ${String(media)}`)
	if (image.format === "svg" && typeof edit?.fallback !== "number")
		throw new DocxWriteError("missingSource", "An SVG picture without its PNG")

	const bound = reader.namespaces.prefixFor(blip, R_URI)
	const r = bound === undefined || bound === "" ? "r" : bound
	const declare = bound === undefined || bound === "" ? ` xmlns:r="${R_URI}"` : ""
	const a = document.prefix(blip)
	const qa = (local: string): string => (a === "" ? local : `${a}:${local}`)
	const shown = pictureRelationship(w, image.format === "svg" ? (edit?.fallback as number) : media)
	let inner = ""
	let extensions = ""

	for (const child of children(document, blip)) {
		if (document.localName(child) !== "extLst") {
			inner += decodeUtf8(document.bytes, document.start(child), document.end(child))

			continue
		}

		for (const ext of children(document, child)) {
			if (!PICTURE_EXTENSIONS.has(attributeOf(document, ext, "uri") ?? ""))
				extensions += decodeUtf8(document.bytes, document.start(ext), document.end(ext))
		}
	}

	if (image.format === "svg")
		extensions += `<${qa("ext")} uri="${SVG_EXTENSION}"><asvg:svgBlip xmlns:asvg="${SVG_URI}" ${r}:embed="${pictureRelationship(w, media)}"/></${qa("ext")}>`

	const kept = keptAttributes(document, blip, new Set(["r:embed", "r:link", `${r}:embed`, `${r}:link`]))
	const content = inner + (extensions === "" ? "" : `<${qa("extLst")}>${extensions}</${qa("extLst")}>`)

	const rect = reader.child(fill, Ns.A, "srcRect")
	const crop = sameCrop(state.crop, NO_CROP) ? "" : srcRectMarkup(a, state.crop)

	edits.push({
		from: document.start(blip),
		to: document.end(blip),
		text: `<${qa("blip")} ${r}:embed="${shown}"${declare}${kept}${content === "" ? "/>" : `>${content}</${qa("blip")}>`}${rect < 0 ? crop : ""}`
	})

	if (rect >= 0) edits.push({ from: document.start(rect), to: document.end(rect), text: crop })

	return shown
}

// ---- a new picture ------------------------------------------------------------------------------------------

// The prefix the part's root binds `uri` to, or `fallback` declared on the element written (`declare`).
function prefixOf(part: StoryPart, uri: string, fallback: string): { prefix: string; declare: string } {
	const root = part.document.documentElement()
	const bound = part.reader.namespaces.prefixFor(root, uri)

	return bound === undefined || bound === ""
		? { prefix: fallback, declare: ` xmlns:${fallback}="${uri}"` }
		: { prefix: bound, declare: "" }
}

// The drawings written in a save that need an id of their own (new ones by their wp:docPr id, grouped source elements
// by theirs; how often each), and the ids given (per key and occurrence, the same at every save of a session).
const DOCPR_STATE = {}
const copyIds = new WeakMap<DocxEditContext, Map<string, number>>()

// The id a new picture is written with: its own, or for a copy of one written already in this save (pasted,
// copied by a drag), one of its own (wp:docPr ids are unique in a document, ECMA-376 Part 1 20.4.2.5).
function uniqueDocPr(w: StoryWriting, docPr: number): number {
	return occurrenceId(w, String(docPr), docPr)
}

// The id for this occurrence of `key` in the save: the first takes `own` when it has one, any other a new id, the same at
// every save of the session. While laying out edits (no save) no id is given out.
function occurrenceId(w: StoryWriting, key: string, own: number | undefined): number {
	const parts = w.env.parts

	if (parts === undefined) return own ?? 0

	const written = parts.state(DOCPR_STATE, () => new Map<string, number>())
	const copy = written.get(key) ?? 0

	written.set(key, copy + 1)

	if (copy === 0 && own !== undefined) return own

	const context = w.env.context
	const occurrence = `${key}#${String(copy)}`
	let given = copyIds.get(context)

	if (given === undefined) {
		given = new Map()
		copyIds.set(context, given)
	}

	let id = given.get(occurrence)

	if (id === undefined) {
		id = context.ids.next("docPr")
		given.set(occurrence, id)
	}

	return id
}

// A new picture's pic:pic (`r` the relationships prefix in scope); `at`: its place in a group's space.
function newPictureElement(w: StoryWriting, node: Node, state: DrawingState, name: string, r: string, at?: Offset): string {
	const context = w.env.context
	const edit = drawingEdit(node)
	const media = edit?.media

	if (edit === null || typeof media !== "number") throw new DocxWriteError("missingSource", "A new drawing")

	const bytes = context.media.bytes(media)
	const image = bytes === undefined ? undefined : sniffImage(bytes)

	if (image === undefined || typeof image === "string") throw new DocxWriteError("missingSource", `The picture of media ${String(media)}`)

	const svg = image.format === "svg"
	const fallback = edit.fallback

	if (svg && typeof fallback !== "number") throw new DocxWriteError("missingSource", "An SVG picture without its PNG")

	const part = w.part
	const parts = w.env.parts
	// While laying out edits there is no save to add parts to: the picture is drawn as its frame.
	const relationship = (handle: number): string =>
		parts === undefined ? pendingMediaRelationship(handle) : mediaRelationship(parts, part.name, handle)
	const descr = descrMarkup(state.descr)
	const blip = svg
		? `<a:blip ${r}:embed="${relationship(fallback as number)}"><a:extLst><a:ext uri="${SVG_EXTENSION}"><asvg:svgBlip xmlns:asvg="${SVG_URI}" ${r}:embed="${relationship(media)}"/></a:ext></a:extLst></a:blip>`
		: `<a:blip ${r}:embed="${relationship(media)}"/>`

	return (
		`<pic:pic xmlns:pic="${PIC_URI}">` +
		`<pic:nvPicPr><pic:cNvPr id="0" name="${escapeAttribute(name)}"${descr}/><pic:cNvPicPr><a:picLocks noChangeAspect="1" noChangeArrowheads="1"/></pic:cNvPicPr></pic:nvPicPr>` +
		`<pic:blipFill>${blip}${state.crop.left === 0 && state.crop.top === 0 && state.crop.right === 0 && state.crop.bottom === 0 ? "" : srcRectMarkup("a", state.crop)}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
		`<pic:spPr bwMode="auto">${xfrmMarkup(state, at)}<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${lineMarkup(state.line, state.lineWidth, "")}</pic:spPr>` +
		"</pic:pic>"
	)
}

function writeNewPicture(w: StoryWriting, out: Out, node: Node): void {
	const docPr = drawingEdit(node)?.docPr

	if (typeof docPr !== "number") throw new DocxWriteError("missingSource", "A new drawing")

	const state = drawingState(w.env.context, node)
	const r = prefixOf(w.part, R_URI, "r")
	// Copies keep the original's z order (layout writes, which see no save, give them its id).
	const id = uniqueDocPr(w, docPr)
	const name = `Picture ${String(id)}`
	const graphic = `<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${PIC_URI}">${newPictureElement(w, node, state, name, r.prefix)}</a:graphicData></a:graphic>`

	out.text(newFrame(w, node, state, id, name, `<a:graphicFrameLocks xmlns:a="${A_URI}" noChangeAspect="1"/>`, graphic, r.declare))
}

// Where a member of a group stands in its space (EMUs), and the size of a group's space.
interface Offset {
	readonly x: number
	readonly y: number
}

// The a:xfrm of a new drawing (its own box, turned; at `at` in a group's space); a group's with its own space
// (`space`: chOff 0 0, chExt).
function xfrmMarkup(state: DrawingState, at: Offset = { x: 0, y: 0 }, space?: Offset): string {
	const child = space === undefined ? "" : `<a:chOff x="0" y="0"/><a:chExt cx="${int(space.x)}" cy="${int(space.y)}"/>`

	return `<a:xfrm${state.rot === 0 ? "" : ` rot="${int(state.rot * 60000)}"`}><a:off x="${int(at.x)}" y="${int(at.y)}"/><a:ext cx="${int(state.cx)}" cy="${int(state.cy)}"/>${child}</a:xfrm>`
}

// An a:ln of `color` (undefined: the style's) and `width` (EMUs), with `ends` (arrowheads); "" when it says nothing.
function lineMarkup(color: DocxShapeColor | undefined, width: number | undefined, ends: string): string {
	const fill = color === undefined ? "" : colorFill(local => `a:${local}`, color)

	if (fill === "" && width === undefined && ends === "") return ""

	return `<a:ln${width === undefined ? "" : ` w="${int(width)}"`}>${fill}${ends}</a:ln>`
}

// A new drawing's w:drawing: its inline or anchor frame (wp:docPr `id`, `name`, `docPr`'s further attributes and
// children; `locks` in its wp:cNvGraphicFramePr) around a:graphic `graphic`, `declare` on the w:drawing.
function newFrame(
	w: StoryWriting,
	node: Node,
	state: DrawingState,
	id: number,
	name: string,
	locks: string,
	graphic: string,
	declare: string,
	docPr: { readonly attributes: string; readonly children: string } = NO_DOC_PR
): string {
	const context = w.env.context
	const part = w.part
	const wp = prefixOf(part, WP_URI, "wp")
	const q = (local: string): string => `${wp.prefix}:${local}`
	const descr = descrMarkup(state.descr)
	const [reachH, reachV] = rotationReach(state.cx, state.cy, state.rot)
	const inner =
		`<${q("extent")} cx="${int(state.cx)}" cy="${int(state.cy)}"/><${q("effectExtent")} l="${int(reachH)}" t="${int(reachV)}" r="${int(reachH)}" b="${int(reachV)}"/>` +
		`${state.wrap === "inline" ? "" : wrapMarkup(part, wp.prefix, state.wrap, -1)}` +
		(docPr.children === ""
			? `<${q("docPr")} id="${String(id)}" name="${escapeAttribute(name)}"${descr}${docPr.attributes}/>`
			: `<${q("docPr")} id="${String(id)}" name="${escapeAttribute(name)}"${descr}${docPr.attributes}>${docPr.children}</${q("docPr")}>`) +
		(locks === "" ? `<${q("cNvGraphicFramePr")}/>` : `<${q("cNvGraphicFramePr")}>${locks}</${q("cNvGraphicFramePr")}>`) +
		graphic
	const frame =
		state.wrap === "inline"
			? `<${q("inline")} distT="0" distB="0" distL="0" distR="0"${wp.declare}>${inner}</${q("inline")}>`
			: `<${q("anchor")} distT="0" distB="0" distL="${String(FLOAT_DISTANCE)}" distR="${String(FLOAT_DISTANCE)}" simplePos="0" relativeHeight="${String(drawingZ(context, node, state))}" behindDoc="${state.wrap === "behind" ? "1" : "0"}" locked="0" layoutInCell="1" allowOverlap="1"${wp.declare}>` +
				`<${q("simplePos")} x="0" y="0"/>${positionMarkup(wp.prefix, "H", state.relH, state.posX ?? 0)}${positionMarkup(wp.prefix, "V", state.relV, state.posY ?? 0)}` +
				// The wrap element goes after the effect extent (CT_Anchor), which the inner markup starts with.
				inner +
				`</${q("anchor")}>`

	return `<${w.names.el("drawing")}${declare}>${frame}</${w.names.el("drawing")}>`
}

const NO_DOC_PR = { attributes: "", children: "" }

// ---- a new shape, text box or WordArt --------------------------------------------------------------------------

// The look Word gives a new shape (its wps:style: the theme's accent 1, a darker outline, white text), a new line
// (accent 1, its outline only) and a new text box (white with a thin black outline, dark text; ECMA-376 Part 1
// §20.1.4.2.19-.20 style matrix references).
const SHAPE_STYLE =
	'<a:lnRef idx="2"><a:schemeClr val="accent1"><a:shade val="50000"/></a:schemeClr></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef>'
const LINE_STYLE =
	'<a:lnRef idx="1"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="tx1"/></a:fontRef>'
const TEXT_BOX_STYLE =
	'<a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="dk1"/></a:fontRef>'
const ARROW_HEAD = 'type="triangle"'
// The default Office theme's accent 1, its 50% shade (SHAPE_STYLE's outline), and its first two line widths (lnRef
// idx 1 and 2).
const OFFICE_ACCENT1 = OFFICE_THEME.schemeColor("accent1") ?? "4472C4"
const OFFICE_ACCENT1_SHADE = applyColorTransforms(OFFICE_ACCENT1, [{ kind: "shade", value: 0.5 }])
const THEME_LINE_THIN = 6350
const THEME_LINE = 12700

// A new text box's paragraphs (WordArt: centred, bold, large, in accent 1), as w:txbxContent holds them.
function textBoxContent(w: StoryWriting, text: string, wordArt: boolean): string {
	const names = w.names
	const pPr = wordArt ? `<${names.el("pPr")}>${names.val("jc", "center")}</${names.el("pPr")}>` : ""
	const rPr = wordArt
		? `<${names.el("rPr")}>${names.empty("b")}${names.empty("color", [
				["val", "4472C4"],
				["themeColor", "accent1"]
			])}${names.val("sz", String(WORD_ART_SIZE))}${names.val("szCs", String(WORD_ART_SIZE))}</${names.el("rPr")}>`
		: ""
	let out = ""

	for (const line of textBoxLines(text)) {
		let runs = ""

		line.split("\t").forEach((piece, k) => {
			if (k > 0) runs += `<${names.el("r")}>${rPr}${names.empty("tab")}</${names.el("r")}>`
			if (piece !== "") runs += `<${names.el("r")}>${rPr}${textElement(names, piece, false)}</${names.el("r")}>`
		})

		out += `<${names.el("p")}>${pPr}${runs}</${names.el("p")}>`
	}

	return `<${names.el("txbxContent")}>${out}</${names.el("txbxContent")}>`
}

// A new shape's wps:wsp; `member`: its wps:cNvPr id and name and its place in a group's space.
function newShapeElement(
	w: StoryWriting,
	node: Node,
	state: DrawingState,
	member?: { readonly id: number; readonly name: string; readonly at: Offset }
): string {
	const edit = drawingEdit(node)
	const preset = edit?.shape

	if (edit === null || typeof preset !== "string" || !isDocxShapePreset(preset)) throw new DocxWriteError("missingSource", "A new shape")

	const line = isLinePreset(preset)
	const text = edit.text
	const wordArt = text !== undefined && edit.wordArt === true
	const ends =
		(edit.arrows === "both" ? `<a:headEnd ${ARROW_HEAD}/>` : "") + (edit.arrows === undefined ? "" : `<a:tailEnd ${ARROW_HEAD}/>`)
	// A document without a theme part resolves no style reference (and the theme colours in it): the shape states the
	// colours and widths the default Office theme's references give.
	const themeless = w.env.context.resolver.theme === undefined
	const plain = themeless && text === undefined
	// A fill and outline a command set, else Word's for a text box and WordArt (none from the style).
	const fill =
		state.fill !== undefined
			? colorFill(local => `a:${local}`, state.fill)
			: wordArt
				? "<a:noFill/>"
				: text !== undefined
					? themeless
						? colorFill(local => `a:${local}`, "FFFFFF")
						: '<a:solidFill><a:schemeClr val="lt1"/></a:solidFill>'
					: plain && !line
						? colorFill(local => `a:${local}`, OFFICE_ACCENT1)
						: ""
	// A text box's style draws no outline (lnRef idx="0"), so its a:ln always states the width.
	const width =
		text !== undefined && !wordArt
			? (state.lineWidth ?? TEXT_BOX_LINE)
			: (state.lineWidth ?? (plain ? (line ? THEME_LINE_THIN : THEME_LINE) : undefined))
	const outline =
		state.line === undefined && text !== undefined
			? wordArt
				? lineMarkup("none", width, "")
				: `<a:ln w="${int(width ?? TEXT_BOX_LINE)}"><a:solidFill><a:prstClr val="black"/></a:solidFill></a:ln>`
			: lineMarkup(state.line ?? (plain ? (line ? OFFICE_ACCENT1 : OFFICE_ACCENT1_SHADE) : undefined), width, ends)
	const style = wordArt ? "" : `<wps:style>${line ? LINE_STYLE : text !== undefined ? TEXT_BOX_STYLE : SHAPE_STYLE}</wps:style>`
	const insets = `lIns="${String(TEXT_BOX_INSET_X)}" tIns="${String(TEXT_BOX_INSET_Y)}" rIns="${String(TEXT_BOX_INSET_X)}" bIns="${String(TEXT_BOX_INSET_Y)}"`
	const body = line
		? "<wps:bodyPr/>"
		: text !== undefined
			? `<wps:bodyPr rot="0" vert="horz" wrap="${wordArt ? "none" : "square"}" ${insets} anchor="t" anchorCtr="0"><a:spAutoFit/></wps:bodyPr>`
			: `<wps:bodyPr rot="0" vert="horz" wrap="square" ${insets} anchor="ctr" anchorCtr="0"><a:noAutofit/></wps:bodyPr>`

	return (
		`<wps:wsp xmlns:wps="${WPS_URI}">` +
		(member === undefined
			? ""
			: `<wps:cNvPr id="${String(member.id)}" name="${escapeAttribute(member.name)}"${descrMarkup(state.descr)}/>`) +
		(line ? "<wps:cNvCnPr/>" : text !== undefined ? '<wps:cNvSpPr txBox="1"/>' : "<wps:cNvSpPr/>") +
		`<wps:spPr>${xfrmMarkup(state, member?.at)}<a:prstGeom prst="${escapeAttribute(galleryPresetOf(preset, "pptx"))}"><a:avLst/></a:prstGeom>${line ? "" : fill}${outline}</wps:spPr>` +
		style +
		(text === undefined ? "" : `<wps:txbx>${textBoxContent(w, text, wordArt)}</wps:txbx>`) +
		body +
		"</wps:wsp>"
	)
}

// The name Word gives a new shape.
function shapeName(node: Node, id: number): string {
	const edit = drawingEdit(node)

	return `${edit?.text !== undefined ? "Text Box" : isLinePreset(edit?.shape ?? "") ? "Straight Connector" : "Shape"} ${String(id)}`
}

function writeNewShape(w: StoryWriting, out: Out, node: Node): void {
	const docPr = drawingEdit(node)?.docPr

	if (typeof docPr !== "number") throw new DocxWriteError("missingSource", "A new shape")

	const state = drawingState(w.env.context, node)
	const id = uniqueDocPr(w, docPr)
	const graphic = `<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${WPS_URI}">${newShapeElement(w, node, state)}</a:graphicData></a:graphic>`

	out.text(newFrame(w, node, state, id, shapeName(node, id), "", graphic, ""))
}

// ---- a new chart ------------------------------------------------------------------------------------------------

// A new chart as Word writes one: a graphic frame naming its chart part (parts/charts.ts), which names its workbook.
function writeNewChart(w: StoryWriting, out: Out, node: Node): void {
	const context = w.env.context
	const edit = drawingEdit(node)
	const chart = edit?.chart
	const workbook = edit?.workbook
	const docPr = edit?.docPr

	if (typeof chart !== "number" || typeof workbook !== "number" || typeof docPr !== "number")
		throw new DocxWriteError("missingSource", "A new chart")

	const parts = w.env.parts
	// While laying out edits there is no save to add parts to: the layout reads the chart from the media store.
	const relationship = parts === undefined ? pendingMediaRelationship(chart) : chartRelationship(parts, w.part.name, chart, workbook)
	const r = prefixOf(w.part, R_URI, "r")
	const state = drawingState(context, node)
	const id = uniqueDocPr(w, docPr)
	const graphic =
		`<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${C_URI}">` +
		`<c:chart xmlns:c="${C_URI}"${r.declare} ${r.prefix}:id="${relationship}"/>` +
		"</a:graphicData></a:graphic>"

	out.text(newFrame(w, node, state, id, `Chart ${String(id)}`, "", graphic, ""))
}

// ---- a new SmartArt graphic --------------------------------------------------------------------------------------

// A new SmartArt graphic as Word writes one: a graphic frame naming its data, layout, quick style and colours parts
// (dgm:relIds, ECMA-376 Part 1 §21.4.2.4); its data names its drawing.
function writeNewDiagram(w: StoryWriting, out: Out, node: Node): void {
	const context = w.env.context
	const edit = drawingEdit(node)
	const docPr = edit?.docPr
	const handles =
		edit === null
			? undefined
			: {
					data: edit.diagramData,
					layout: edit.diagramLayout,
					style: edit.diagramStyle,
					colors: edit.diagramColors,
					drawing: edit.diagramDrawing
				}

	if (
		handles === undefined ||
		typeof docPr !== "number" ||
		typeof handles.data !== "number" ||
		typeof handles.layout !== "number" ||
		typeof handles.style !== "number" ||
		typeof handles.colors !== "number" ||
		typeof handles.drawing !== "number"
	)
		throw new DocxWriteError("missingSource", "A new SmartArt graphic")

	const parts = w.env.parts
	// While laying out edits there is no save to add parts to: the layout reads the parts from the media store.
	const ids =
		parts === undefined
			? {
					data: pendingMediaRelationship(handles.data),
					layout: pendingMediaRelationship(handles.layout),
					style: pendingMediaRelationship(handles.style),
					colors: pendingMediaRelationship(handles.colors)
				}
			: diagramRelationships(parts, w.part.name, {
					data: handles.data,
					layout: handles.layout,
					style: handles.style,
					colors: handles.colors,
					drawing: handles.drawing
				})
	const r = prefixOf(w.part, R_URI, "r")
	const state = drawingState(context, node)
	const id = uniqueDocPr(w, docPr)
	const graphic =
		`<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${DGM_URI}">` +
		`<dgm:relIds xmlns:dgm="${DGM_URI}"${r.declare} ${r.prefix}:dm="${ids.data}" ${r.prefix}:lo="${ids.layout}" ${r.prefix}:qs="${ids.style}" ${r.prefix}:cs="${ids.colors}"/>` +
		"</a:graphicData></a:graphic>"

	out.text(newFrame(w, node, state, id, `Diagram ${String(id)}`, "", graphic, ""))
}

// ---- a new group ---------------------------------------------------------------------------------------------------

// The xmlns declarations in scope at `element` from its ancestors below the part's root (a copy of it elsewhere in
// the part keeps them), less those it declares itself.
function inheritedDeclarations(document: XmlDocument, element: number): string {
	const bytes = document.bytes
	const declared = new Set<string>()
	const root = document.documentElement()
	let out = ""

	for (let node = element; node >= 0 && node !== root; node = document.parent(node)) {
		const spans = document.attributeSpans(node)

		for (let k = 0; k < spans.length; k += 4) {
			const name = decodeUtf8(bytes, spans[k] ?? 0, spans[k + 1] ?? 0)

			if (name !== "xmlns" && !name.startsWith("xmlns:")) continue
			if (declared.has(name)) continue

			declared.add(name)

			if (node !== element) out += ` ${decodeUtf8(bytes, spans[k] ?? 0, (spans[k + 3] ?? 0) + 1)}`
		}
	}

	return out
}

// A graphic element kept as markup (a source drawing's own wps:wsp, pic:pic or wpg:wgp, or a member taken out of its
// group, `drawing`) written for `node`: at `at` in a group's space, or (`top`) as a drawing's own graphic. Its transform
// anew (size, turn and mirroring as the node has them, a group's own space kept), its fill, outline, crop, picture and
// alternative text as commands set them; the rest, text box stories included, as the source has it. A group is a
// wpg:grpSp inside a group and a wpg:wgp as a drawing's own.
function markupElement(w: StoryWriting, out: Out, node: Node, drawing: DrawingInfo | undefined, at: Offset, top: boolean): void {
	const context = w.env.context
	const part = w.part

	if (drawing === undefined || drawing.part !== part.index || drawing.graphicData < 0)
		throw new DocxWriteError("missingSource", "A drawing kept as markup without its DrawingML")

	const document = part.document
	const reader = part.reader
	const element = graphicTop(part, drawing)
	const xfrm = graphicTransform(part, drawing)

	if (element < 0 || xfrm < 0) throw new DocxWriteError("unsupported", "A grouped drawing without a transform")

	const base = sourceFactsOf(context, drawing)
	const state = drawingState(context, node)
	const edits: Edit[] = []
	const a = document.prefix(xfrm)
	const q = (local: string): string => (a === "" ? local : `${a}:${local}`)
	const local = document.localName(element)
	const group = local === "wgp" || local === "grpSp"
	let space = children(document, xfrm)
		.filter(child => reader.group(child) === Ns.A && (document.localName(child) === "chOff" || document.localName(child) === "chExt"))
		.map(child => decodeUtf8(document.bytes, document.start(child), document.end(child)))
		.join("")

	// A group without a child space placed its members in its own box, which it no longer is.
	if (group && space === "") {
		const off = reader.child(xfrm, Ns.A, "off")
		const ext = reader.child(xfrm, Ns.A, "ext")

		space =
			`<${q("chOff")} x="${int(reader.int(off, Ns.None, "x", 0))}" y="${int(reader.int(off, Ns.None, "y", 0))}"/>` +
			`<${q("chExt")} cx="${int(reader.int(ext, Ns.None, "cx", 0))}" cy="${int(reader.int(ext, Ns.None, "cy", 0))}"/>`
	}

	const kept = keptAttributes(document, xfrm, new Set(["rot", "flipH", "flipV"]))
	const turn = state.rot === 0 ? "" : ` rot="${int(state.rot * 60000)}"`
	const mirror = `${state.flipH ? ' flipH="1"' : ""}${state.flipV ? ' flipV="1"' : ""}`

	edits.push({
		from: document.start(xfrm),
		to: document.end(xfrm),
		text: `<${q("xfrm")}${turn}${mirror}${kept}><${q("off")} x="${int(at.x)}" y="${int(at.y)}"/><${q("ext")} cx="${int(state.cx)}" cy="${int(state.cy)}"/>${space}</${q("xfrm")}>`
	})

	// The element's start tag takes the declarations its ancestors made; a group is named for where it goes.
	const qname = document.name(element)
	const nameEnd = document.start(element) + 1 + qname.length
	const declarations = inheritedDeclarations(document, element)
	const prefix = document.prefix(element)
	const wanted = top ? "wgp" : "grpSp"
	const renamed = group && local !== wanted ? (prefix === "" ? wanted : `${prefix}:${wanted}`) : qname

	edits.push({ from: document.start(element) + 1, to: nameEnd, text: `${renamed}${declarations}` })

	if (renamed !== qname && !document.isSelfClosing(element)) {
		const close = `</${qname}>`
		const end = document.end(element)

		if (decodeUtf8(document.bytes, end - close.length, end) !== close)
			throw new DocxWriteError("unsupported", "A grouped group whose end tag cannot be renamed")

		edits.push({ from: end - close.length, to: end, text: `</${renamed}>` })
	}

	if (!sameCrop(state.crop, base.crop) && typeof drawingEdit(node)?.media !== "number") {
		const fill = pictureFill(part, drawing)
		const blip = fill < 0 ? -1 : reader.child(fill, Ns.A, "blip")

		if (blip < 0) throw new DocxWriteError("unsupported", "A cropped drawing without a picture fill")

		const rect = reader.child(fill, Ns.A, "srcRect")
		const markup = srcRectMarkup(document.prefix(blip), state.crop)

		if (rect >= 0) edits.push({ from: document.start(rect), to: document.end(rect), text: markup })
		else edits.push({ from: document.end(blip), to: document.end(blip), text: markup })
	}

	if (!top) memberProperties(w, part, drawing, element, base, state, edits)
	else if (state.descr !== base.descr) describeOwn(part, drawing, state.descr === "" ? null : state.descr, edits)

	pictureEdits(w, part, node, drawing, state, edits)
	shapePropertyEdits(part, drawing, base, state, edits)
	writeEdited(w, out, document.start(element), document.end(element), edits)
}

// What the wp:docPr a grouped drawing leaves behind said of it, on its element's own cNvPr: its alternative text, taken
// off only when a command cleared it (a picture's may be on its pic:cNvPr alone), and its title. An element without a
// cNvPr (optional in a wps:wsp and a wpg group, first in both) gets one, named as the drawing was, when there is a text.
function memberProperties(
	w: StoryWriting,
	part: StoryPart,
	drawing: DrawingInfo,
	element: number,
	base: DrawingState,
	state: DrawingState,
	edits: Edit[]
): void {
	const document = part.document
	const own = graphicProperties(part, element)
	const said = (node: number, name: string): string => (node < 0 ? "" : (part.reader.attr(node, Ns.None, name) ?? ""))
	const title = said(drawing.docPr, "title")

	if (own >= 0) {
		const changed = state.descr !== base.descr

		if (changed || (state.descr !== "" && state.descr !== said(own, "descr")))
			describe(document, own, state.descr === "" ? null : state.descr, edits)
		if (title !== "" && title !== said(own, "title")) setAttribute(document, own, "title", title, edits)

		return
	}

	if (state.descr === "" && title === "") return

	const prefix = document.prefix(element)
	const id = occurrenceId(w, `${String(part.index)}:${String(element)}`, undefined)

	edits.push({
		from: document.openEnd(element),
		to: document.openEnd(element),
		text: `<${prefix === "" ? "" : `${prefix}:`}cNvPr id="${String(id)}" name="${escapeAttribute(sourceName(part, drawing, id))}"${descrMarkup(state.descr)}${title === "" ? "" : ` title="${escapeAttribute(title)}"`}/>`
	})
}

// The name the source gave a drawing (its wp:docPr's, or a group member's cNvPr's), else the one Word gives its kind.
function sourceName(part: StoryPart, drawing: DrawingInfo, id: number): string {
	const own = drawing.docPr < 0 ? undefined : part.document.attribute(drawing.docPr, "name")

	return own === undefined || own === ""
		? `${drawing.graphic === "group" ? "Group" : drawing.graphic === "picture" ? "Picture" : "Shape"} ${String(id)}`
		: own
}

// The members of a group this editor made, each in its place in the group's space.
function groupMembers(w: StoryWriting, out: Out, node: Node, r: string): void {
	const context = w.env.context

	for (const member of drawingEdit(node)?.group ?? []) {
		const state = drawingState(context, member)
		const at = { x: state.posX ?? 0, y: state.posY ?? 0 }
		const docPr = drawingEdit(member)?.docPr

		if (member.attrs["src"] !== NO_SOURCE) markupElement(w, out, member, sourceDrawing(context, member), at, false)
		else if (isNewMember(member)) markupElement(w, out, member, memberSource(context, member), at, false)
		else if (typeof docPr !== "number") throw new DocxWriteError("missingSource", "A grouped drawing")
		else if (isNewPicture(member)) out.text(newPictureElement(w, member, state, `Picture ${String(uniqueDocPr(w, docPr))}`, r, at))
		else if (isNewShape(member)) {
			const id = uniqueDocPr(w, docPr)

			out.text(newShapeElement(w, member, state, { id, name: shapeName(member, id), at }))
		} else if (isNewGroup(member)) {
			const id = uniqueDocPr(w, docPr)

			out.text(
				`<wpg:grpSp><wpg:cNvPr id="${String(id)}" name="Group ${String(id)}"${descrMarkup(state.descr)}/><wpg:cNvGrpSpPr/><wpg:grpSpPr>${groupTransform(member, state, at)}</wpg:grpSpPr>`
			)
			groupMembers(w, out, member, r)
			out.text("</wpg:grpSp>")
		} else throw new DocxWriteError("unsupported", "A grouped drawing of a kind a group cannot hold")
	}
}

function groupTransform(node: Node, state: DrawingState, at?: Offset): string {
	const edit = drawingEdit(node)

	return xfrmMarkup(state, at, { x: edit?.chCx ?? state.cx, y: edit?.chCy ?? state.cy })
}

// Where newFrame puts the graphic, for a group's written as its members go (no character XML text can hold).
const GRAPHIC_SLOT = "\u0000"

// A group this editor made as Word writes one: a wp:anchor of a wpg:wgp ([MS-DOCX] 2.6.3) holding its members.
function writeNewGroup(w: StoryWriting, out: Out, node: Node): void {
	const docPr = drawingEdit(node)?.docPr

	if (typeof docPr !== "number") throw new DocxWriteError("missingSource", "A new group")

	const state = drawingState(w.env.context, node)
	const r = prefixOf(w.part, R_URI, "r")
	const id = uniqueDocPr(w, docPr)
	const name = `Group ${String(id)}`
	// Its members are written as they go (a source member's text box stories with them), into the frame's graphic.
	const frame = newFrame(w, node, state, id, name, "", GRAPHIC_SLOT, r.declare)
	const slot = frame.indexOf(GRAPHIC_SLOT)
	const head = frame.slice(0, slot)
	const tail = frame.slice(slot + GRAPHIC_SLOT.length)

	out.text(
		`${head}<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${WPG_URI}"><wpg:wgp xmlns:wpg="${WPG_URI}" xmlns:wps="${WPS_URI}">` +
			`<wpg:cNvGrpSpPr/><wpg:grpSpPr>${groupTransform(node, state)}</wpg:grpSpPr>`
	)
	groupMembers(w, out, node, r.prefix)
	out.text(`</wpg:wgp></a:graphicData></a:graphic>${tail}`)
}

// A member of a source group taken out of it: a wp:anchor around its own markup (markupElement), named as its group
// named it.
function writeNewMember(w: StoryWriting, out: Out, node: Node): void {
	const docPr = drawingEdit(node)?.docPr
	const context = w.env.context
	const drawing = memberSource(context, node)

	if (typeof docPr !== "number" || drawing === undefined) throw new DocxWriteError("missingSource", "A drawing taken out of its group")

	const state = drawingState(context, node)
	const id = uniqueDocPr(w, docPr)
	const name = sourceName(w.part, drawing, id)
	const uri = drawing.graphic === "group" ? WPG_URI : drawing.graphic === "picture" ? PIC_URI : WPS_URI
	const locks = state.lockAspect ? `<a:graphicFrameLocks xmlns:a="${A_URI}" noChangeAspect="1"/>` : ""
	// Its markup is written as it goes (its text box stories with it), into the frame's graphic.
	const frame = newFrame(w, node, state, id, name, locks, GRAPHIC_SLOT, "", memberDocPr(w.part, drawing, state.descr))
	const slot = frame.indexOf(GRAPHIC_SLOT)

	out.text(`${frame.slice(0, slot)}<a:graphic xmlns:a="${A_URI}"><a:graphicData uri="${uri}">`)
	markupElement(w, out, node, drawing, { x: 0, y: 0 }, true)
	out.text(`</a:graphicData></a:graphic>${frame.slice(slot + GRAPHIC_SLOT.length)}`)
}

// What a member's cNvPr says that a drawing's own wp:docPr says for it (ECMA-376 Part 1 §20.4.2.5): its title, its
// hidden flag, its hyperlinks and its extensions (the decorative flag among them) but its a16:creationId, which stays
// with the member's own cNvPr; its descr (`descr`) is the drawing's.
function memberDocPr(part: StoryPart, drawing: DrawingInfo, descr: string): { readonly attributes: string; readonly children: string } {
	const own = drawing.docPr

	if (own < 0) return NO_DOC_PR

	const document = part.document
	const reader = part.reader
	const bytes = document.bytes
	const spans = document.attributeSpans(own)
	let attributes = drawing.hidden ? ' hidden="1"' : ""
	let children = ""
	const redescribed = descr !== "" && descr !== (reader.attr(own, Ns.None, "descr") ?? "")

	for (let k = 0; k < spans.length; k += 4) {
		if (decodeUtf8(bytes, spans[k] ?? 0, spans[k + 1] ?? 0) === "title")
			attributes += ` ${decodeUtf8(bytes, spans[k] ?? 0, (spans[k + 3] ?? 0) + 1)}`
	}

	for (let child = document.firstChildElement(own); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (reader.group(child) !== Ns.A || (local !== "hlinkClick" && local !== "hlinkHover" && local !== "extLst")) continue

		// Its start tag takes the declarations its ancestors made (its a: prefix is declared on the source's a:graphic).
		const nameEnd = document.start(child) + 1 + document.name(child).length
		const head = decodeUtf8(bytes, document.start(child), nameEnd) + inheritedDeclarations(document, child)

		if (local !== "extLst") {
			children += head + decodeUtf8(bytes, nameEnd, document.end(child))
			continue
		}

		let extensions = ""

		for (let ext = document.firstChildElement(child); ext >= 0; ext = document.nextSiblingElement(ext)) {
			const content = document.firstChildElement(ext)
			const kind = content < 0 ? "" : document.localName(content)

			// A picture marked decorative has no alt text: described anew, it is not.
			if (kind === "creationId" || (kind === "decorative" && redescribed)) continue

			extensions += decodeUtf8(bytes, document.start(ext), document.end(ext))
		}

		if (extensions !== "")
			children +=
				head +
				decodeUtf8(bytes, nameEnd, document.openEnd(child)) +
				extensions +
				decodeUtf8(bytes, document.contentEnd(child), document.end(child))
	}

	return { attributes, children }
}

// ---- a new watermark ----------------------------------------------------------------------------------------------

// The shapetypes Word's watermarks refer to: WordArt along a straight path, its text fitted to the shape (o:spt 136),
// and a picture frame (o:spt 75), as Word writes them.
function wordArtShapetype(v: string, o: string): string {
	const formulas = [
		"sum #0 0 10800",
		"prod #0 2 1",
		"sum 21600 0 @1",
		"sum 0 0 @2",
		"sum 21600 0 @3",
		"if @0 @3 0",
		"if @0 21600 @1",
		"if @0 0 @2",
		"if @0 @4 21600",
		"mid @5 @6",
		"mid @8 @5",
		"mid @7 @8",
		"mid @6 @7",
		"sum @6 0 @5"
	]

	return (
		`<${v}:shapetype id="_x0000_t136" coordsize="21600,21600" ${o}:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e">` +
		`<${v}:formulas>${formulas.map(eqn => `<${v}:f eqn="${eqn}"/>`).join("")}</${v}:formulas>` +
		`<${v}:path textpathok="t" ${o}:connecttype="custom" ${o}:connectlocs="@9,0;@10,10800;@11,21600;@12,10800" ${o}:connectangles="270,180,90,0"/>` +
		`<${v}:textpath on="t" fitshape="t"/><${v}:handles><${v}:h position="#0,bottomRight" xrange="6629,14971"/></${v}:handles>` +
		`<${o}:lock ${v}:ext="edit" text="t" shapetype="t"/></${v}:shapetype>`
	)
}

function pictureFrameShapetype(v: string, o: string): string {
	const formulas = [
		"if lineDrawn pixelLineWidth 0",
		"sum @0 1 0",
		"sum 0 0 @1",
		"prod @2 1 2",
		"prod @3 21600 pixelWidth",
		"prod @3 21600 pixelHeight",
		"sum @0 0 1",
		"prod @6 1 2",
		"prod @7 21600 pixelWidth",
		"sum @8 21600 0",
		"prod @7 21600 pixelHeight",
		"sum @10 21600 0"
	]

	return (
		`<${v}:shapetype id="_x0000_t75" coordsize="21600,21600" ${o}:spt="75" ${o}:preferrelative="t" path="m@4@5l@4@11@9@11@9@5xe" filled="f" stroked="f">` +
		`<${v}:stroke joinstyle="miter"/><${v}:formulas>${formulas.map(eqn => `<${v}:f eqn="${eqn}"/>`).join("")}</${v}:formulas>` +
		`<${v}:path ${o}:extrusionok="f" gradientshapeok="t" ${o}:connecttype="rect"/><${o}:lock ${v}:ext="edit" aspectratio="t"/></${v}:shapetype>`
	)
}

// Word's washout: contrast and brightness of v:imagedata in 1/65536ths.
const WASHOUT = ' gain="19661f" blacklevel="22938f"'

// A watermark as Word writes one: a w:pict of a VML shape behind the text (a negative z-index), centred on the
// margins, without wrapping.
function writeNewWatermark(w: StoryWriting, out: Out, node: Node): void {
	const edit = drawingEdit(node)
	const watermark = edit?.watermark
	const docPr = edit?.docPr
	const cx = edit?.cx
	const cy = edit?.cy

	if (watermark === undefined || typeof docPr !== "number" || typeof cx !== "number" || typeof cy !== "number")
		throw new DocxWriteError("missingSource", "A new watermark")

	const part = w.part
	const v = prefixOf(part, V_URI, "v")
	const o = prefixOf(part, O_URI, "o")
	const w10 = prefixOf(part, W10_URI, "w10")
	const position =
		`position:absolute;margin-left:0;margin-top:0;width:${points(cx)};height:${points(cy)}` +
		`${watermark.kind === "text" && watermark.diagonal ? ";rotation:315" : ""};z-index:-251654144;` +
		"mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin"
	const wrap = `<${w10.prefix}:wrap anchorx="margin" anchory="margin"/>`
	let declare = v.declare + o.declare + w10.declare
	let shape: string

	if (watermark.kind === "text") {
		const font = escapeAttribute(`font-family:"${watermark.font}";font-size:1pt`)

		shape =
			wordArtShapetype(v.prefix, o.prefix) +
			`<${v.prefix}:shape id="${TEXT_WATERMARK_ID}${String(docPr)}" type="#_x0000_t136" style="${position}" ${o.prefix}:allowincell="f" fillcolor="#${watermark.color}" stroked="f">` +
			(watermark.semitransparent ? `<${v.prefix}:fill opacity=".5"/>` : "") +
			`<${v.prefix}:textpath on="t" fitshape="t" style="${font}" string="${escapeAttribute(watermark.text)}"/>${wrap}</${v.prefix}:shape>`
	} else {
		const media = edit?.media

		if (typeof media !== "number") throw new DocxWriteError("missingSource", "A new watermark's picture")

		const r = prefixOf(part, R_URI, "r")

		declare += r.declare
		shape =
			pictureFrameShapetype(v.prefix, o.prefix) +
			`<${v.prefix}:shape id="${PICTURE_WATERMARK_ID}${String(docPr)}" type="#_x0000_t75" style="${position}" ${o.prefix}:allowincell="f">` +
			`<${v.prefix}:imagedata ${r.prefix}:id="${pictureRelationship(w, media)}" ${o.prefix}:title=""${watermark.washout ? WASHOUT : ""}/>${wrap}</${v.prefix}:shape>`
	}

	out.text(`<${w.names.el("pict")}${declare}>${shape}</${w.names.el("pict")}>`)
}

export const drawingAtoms: readonly AtomWriter[] = [
	{
		type: nodes.drawing,
		edited: (node: Node) => (node.attrs["overrides"] ?? null) !== null,
		write(w, out, node) {
			if (src(node) === NO_SOURCE) {
				if (isNewWatermark(node)) writeNewWatermark(w, out, node)
				else if (isNewShape(node)) writeNewShape(w, out, node)
				else if (isNewChart(node)) writeNewChart(w, out, node)
				else if (isNewDiagram(node)) writeNewDiagram(w, out, node)
				else if (isNewGroup(node)) writeNewGroup(w, out, node)
				else if (isNewMember(node)) writeNewMember(w, out, node)
				else writeNewPicture(w, out, node)
			} else writeChangedDrawing(w, out, node)
		}
	}
]
