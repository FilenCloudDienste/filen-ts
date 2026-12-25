import type { Fragment, Node } from "prosemirror-model"
import { NodeSelection, type EditorState, type Transaction } from "prosemirror-state"
import { AttrStep, ReplaceAroundStep, ReplaceStep, type Step } from "prosemirror-transform"
import {
	CROP_MAX_PAD,
	CROP_WHOLE,
	DOCX_SHAPE_GALLERY,
	sensibleCrop,
	type DocxCrop,
	type DocxDrawingOrder,
	type DocxRelativeH,
	type DocxRelativeV,
	type DocxShapeColor,
	type DocxShapePreset,
	type DocxWrapMode
} from "../edit/commands/drawings"
import { galleryLineEnds } from "../../presentation/edit/commands/insert"
import type { DocxEditContext } from "../edit/context"
import { markCommand } from "../edit/invariants/index"
import { listPictures } from "../edit/listLibrary"
import type { DocumentCommandContext } from "../edit/registry"
import { NO_SOURCE, docxSchema, type DrawingOverrides } from "../edit/schema"
import { tableCellMargins } from "../edit/tables/margins"
import { tableMap } from "../edit/tables/map"
import { columnWidths } from "../edit/tables/ops"
import { vmlAltText, type DrawingInfo } from "../model/drawings"
import { Ns } from "../model/namespaces"
import { drawingStory } from "../model/story"
import { bodySectionProps, sectionPropsAt, textColumnWidth } from "../stories/bodySection"
import { resolveSection } from "../styles/resolve"
import type { StoryPart } from "../model/index"
import { Z_ORDER_OFFSET } from "../../odt/frames"
import { drawingPageBoxes } from "./hits"
import { EMU_PER_INCH, naturalExtent, sniffImage, type DocxImageInfo, type DocxImageRefusal } from "./images"

// Pictures, shapes, charts and text boxes as objects: what each is as the source has it and as commands
// changed it (a drawing node's `overrides`), and the transactions drawing commands make. Everything is
// read from the drawing's own markup when asked, never by walking the document.

const nodes = docxSchema.nodes

// What drawing commands set on a drawing node (`overrides`), beyond the schema's: a quarter-turn rotation,
// a new picture's drawing id, the PNG Word shows in place of a new SVG picture and a picture's crop (its
// a:srcRect sides, DocxCrop units).
export interface DrawingEdit extends DrawingOverrides {
	readonly wrap?: DocxWrapMode
	readonly relH?: DocxRelativeH
	readonly relV?: DocxRelativeV
	readonly cropLeft?: number
	readonly cropTop?: number
	readonly cropRight?: number
	readonly cropBottom?: number
}

export type DrawingKind = "picture" | "shape" | "chart" | "diagram" | "group" | "textbox" | "object"

// A drawing as it is now (its source with the commands' overrides).
export interface DrawingState {
	readonly kind: DrawingKind
	readonly wrap: DocxWrapMode
	// EMUs.
	readonly cx: number
	readonly cy: number
	// The anchor's offsets (EMUs) from relH / relV; undefined while it is aligned (or inline).
	readonly posX: number | undefined
	readonly posY: number | undefined
	readonly relH: DocxRelativeH
	readonly relV: DocxRelativeV
	readonly descr: string
	readonly rot: number
	// What commands may change.
	readonly resizable: boolean
	readonly rotatable: boolean
	readonly placeable: boolean
	// Word locks the aspect ratio of pictures it inserts (a:picLocks / a:graphicFrameLocks noChangeAspect).
	readonly lockAspect: boolean
	// Rotated (0..359) as the source has it, which the inline extent effect accounts for.
	readonly sourceRot: number
	// A picture's crop (a:srcRect), and whether drawing.crop may change it: a picture whose blip fill the
	// editor reads (a crop it cannot read, or one leaving nothing, stays as it is).
	readonly crop: DocxCrop
	readonly croppable: boolean
	// An embedded object of an ODF document (a chart, a formula) shown by its picture, or a group holding one: ODF has no
	// turn or crop for it, and so no command either.
	readonly fixed: boolean
	// A group of an ODF document: the save writes its description, wrapping and place in the stacking order, and has no
	// form for one placed, sized or turned otherwise.
	readonly held?: true
	// Mirrored (a:xfrm flipH / flipV): which side of the page a crop's side shows on.
	readonly flipH: boolean
	readonly flipV: boolean
	// A floating drawing's z order (wp:anchor relativeHeight) as the source or a command set it; undefined while
	// it is inline or takes the next one up when written (made floating, new).
	readonly z: number | undefined
	// Whether drawing.fill and drawing.outline may change its shape properties (a shape's fill; a shape's or
	// picture's outline), and what they set (undefined: as the source has it).
	readonly fillable: boolean
	readonly outlinable: boolean
	readonly fill: DocxShapeColor | undefined
	readonly line: DocxShapeColor | undefined
	readonly lineWidth: number | undefined
	// A text box this editor inserted: its text, which drawing.text changes (others are edited as stories).
	readonly text: string | undefined
}

export const NO_CROP: DocxCrop = Object.freeze({ left: 0, top: 0, right: 0, bottom: 0 })
const INTEGER = /^-?\d+$/

// ST_PositiveCoordinate as commands bound it.
const MAX_EXTENT = 2147483647

const RELATIVE_H = new Set(["margin", "page", "column", "character", "leftMargin", "rightMargin", "insideMargin", "outsideMargin"])
const RELATIVE_V = new Set(["margin", "page", "paragraph", "line", "topMargin", "bottomMargin", "insideMargin", "outsideMargin"])

interface SourceFacts {
	readonly state: DrawingState
}

const facts = new WeakMap<DrawingInfo, SourceFacts>()

function kindOf(drawing: DrawingInfo): DrawingKind {
	switch (drawing.graphic) {
		case "picture":
			return "picture"
		case "shape":
			return drawing.textboxes > 0 ? "textbox" : "shape"
		case "group":
		case "canvas":
			return "group"
		case "chart":
		case "chartEx":
			return "chart"
		case "smartArt":
			return "diagram"
		default:
			return "object"
	}
}

// The elements of a source group's members taken out of it (memberDrawing's), by the drawing standing for each.
const MEMBER_TOPS = new WeakMap<DrawingInfo, number>()

// A drawing's graphic element: its a:graphicData's (wps:wsp, pic:pic, wpg:wgp...), a member's own; -1 for none.
export function graphicTop(part: StoryPart, drawing: DrawingInfo): number {
	const member = MEMBER_TOPS.get(drawing)

	if (member !== undefined) return member

	return drawing.graphicData < 0 ? -1 : part.document.firstChildElement(drawing.graphicData)
}

// What a source group holds that can be taken out of it (wps:wsp, pic:pic, wpg:grpSp), by its graphic kind.
const MEMBER_KINDS: ReadonlyMap<string, { readonly ns: Ns; readonly graphic: DrawingInfo["graphic"] }> = new Map([
	["wsp", { ns: Ns.Wps, graphic: "shape" }],
	["pic", { ns: Ns.Pic, graphic: "picture" }],
	["grpSp", { ns: Ns.Wpg, graphic: "group" }]
])

// The cNvPr of graphic element `element` itself (a wps:wsp's or wpg group's own, a pic:pic's in its pic:nvPicPr), never
// a member's inside it; -1 for none.
export function graphicProperties(part: StoryPart, element: number): number {
	const document = part.document
	const reader = part.reader

	for (let child = document.firstChildElement(element); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "cNvPr") return child
		if (!local.startsWith("nv") || !local.endsWith("Pr")) continue

		const inner = reader.child(child, reader.group(child), "cNvPr")

		if (inner >= 0) return inner
	}

	return -1
}

const memberDrawings = new WeakMap<StoryPart, Map<number, DrawingInfo | null>>()

// The drawing a source group's member `element` of story part `part` stands for once taken out of its group: its kind,
// its name (its cNvPr, wp:docPr's counterpart) and its text boxes; no frame of its own. Undefined for an element no
// group member can be taken out as.
export function memberDrawing(context: DocxEditContext, part: number, element: number): DrawingInfo | undefined {
	const story = context.model.parts[part]

	if (story === undefined) return undefined

	let known = memberDrawings.get(story)

	if (known === undefined) {
		known = new Map()
		memberDrawings.set(story, known)
	}

	const cached = known.get(element)

	if (cached !== undefined) return cached ?? undefined

	const document = story.document
	const reader = story.reader
	const kind = element >= 0 && element < document.count ? MEMBER_KINDS.get(document.localName(element)) : undefined
	let found: DrawingInfo | null = null

	if (kind !== undefined && reader.group(element) === kind.ns) {
		const name = graphicProperties(story, element)
		let textboxes = 0

		if (reader.descendant(element, Ns.W, "txbxContent") >= 0) textboxes = 1

		found = {
			index: -1,
			part,
			item: -1,
			node: element,
			frame: -1,
			placement: "anchor",
			graphic: kind.graphic,
			graphicUri: undefined,
			graphicData: document.parent(element),
			width: 0,
			height: 0,
			effectLeft: 0,
			effectTop: 0,
			effectRight: 0,
			effectBottom: 0,
			distTop: 0,
			distBottom: 0,
			distLeft: 0,
			distRight: 0,
			docPr: name,
			docPrId: name < 0 ? -1 : reader.int(name, Ns.None, "id", -1),
			hidden: name >= 0 && reader.flag(name, Ns.None, "hidden"),
			anchor: undefined,
			blip: kind.graphic === "picture" ? reader.descendant(element, Ns.A, "blip") : -1,
			embedId: undefined,
			linkId: undefined,
			chartId: undefined,
			diagram: undefined,
			textboxes
		}
		MEMBER_TOPS.set(found, element)
	}

	known.set(element, found)

	return found ?? undefined
}

// The a:xfrm of a drawing's graphic (its picture's, shape's or group's own), or -1 (charts and diagrams
// have none).
export function graphicTransform(part: StoryPart, drawing: DrawingInfo): number {
	if (drawing.graphicData < 0) return -1

	const document = part.document
	const reader = part.reader
	const top = graphicTop(part, drawing)

	if (top < 0) return -1

	for (let child = document.firstChildElement(top); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "spPr" || local === "grpSpPr") return reader.child(child, Ns.A, "xfrm")
	}

	return -1
}

// A picture's own blip fill (pic:pic/pic:blipFill holding an a:blip), or -1.
export function pictureFill(part: StoryPart, drawing: DrawingInfo): number {
	if (drawing.graphic !== "picture" || drawing.graphicData < 0) return -1

	const reader = part.reader
	const picture = MEMBER_TOPS.get(drawing) ?? reader.child(drawing.graphicData, Ns.Pic, "pic")
	const fill = picture < 0 ? -1 : reader.child(picture, Ns.Pic, "blipFill")

	return fill >= 0 && reader.child(fill, Ns.A, "blip") >= 0 ? fill : -1
}

// The a:spPr of a drawing's shape or picture (wps:spPr, pic:spPr), or -1.
export function shapeProperties(part: StoryPart, drawing: DrawingInfo): number {
	if (drawing.graphicData < 0 || (drawing.graphic !== "shape" && drawing.graphic !== "picture")) return -1

	const document = part.document
	const top = graphicTop(part, drawing)

	if (top < 0) return -1

	for (let child = document.firstChildElement(top); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === "spPr") return child
	}

	return -1
}

// Whether a shape is a connector (wps:cNvCnPr): a line, which has no fill.
function isConnector(part: StoryPart, drawing: DrawingInfo): boolean {
	const top = graphicTop(part, drawing)

	return top >= 0 && part.reader.child(top, Ns.Wps, "cNvCnPr") >= 0
}

// The crop of blip fill `fill` (undefined: one the editor does not read, a side not a whole number).
function cropOf(part: StoryPart, fill: number): DocxCrop | undefined {
	const reader = part.reader
	const rect = reader.child(fill, Ns.A, "srcRect")

	if (rect < 0) return NO_CROP

	const side = (name: string): number | undefined => {
		const value = reader.attr(rect, Ns.None, name)

		if (value === undefined) return 0

		const number = INTEGER.test(value.trim()) ? Number(value.trim()) : Number.NaN

		return number >= -CROP_MAX_PAD && number <= CROP_WHOLE ? number + 0 : undefined
	}
	const [left, top, right, bottom] = [side("l"), side("t"), side("r"), side("b")]

	if (left === undefined || top === undefined || right === undefined || bottom === undefined) return undefined

	return left === 0 && top === 0 && right === 0 && bottom === 0 ? NO_CROP : Object.freeze({ left, top, right, bottom })
}

function locksAspect(part: StoryPart, drawing: DrawingInfo): boolean {
	const reader = part.reader
	const frameLocks =
		drawing.frame < 0 ? -1 : reader.descendant(reader.child(drawing.frame, Ns.WP, "cNvGraphicFramePr"), Ns.A, "graphicFrameLocks")

	// xsd:boolean: "1" or "true" (some producers write words).
	if (frameLocks >= 0 && reader.flag(frameLocks, Ns.None, "noChangeAspect")) return true

	// Only a picture has these of its own: those further down are of pictures in a shape's text or in a group.
	const picture = drawing.graphic === "picture" ? graphicTop(part, drawing) : -1
	const picLocks = picture < 0 ? -1 : reader.descendant(picture, Ns.A, "picLocks")

	return picLocks >= 0 && reader.flag(picLocks, Ns.None, "noChangeAspect")
}

// Whether a drawing of an ODF document's translation, or a member of it, is locked from turning: an embedded object's
// picture (frames.ts).
function objectFixed(context: DocxEditContext, part: StoryPart, drawing: DrawingInfo): boolean {
	if (context.format !== "odt") return false

	const { document, reader } = part
	const locked = (node: number): boolean => {
		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			if (document.localName(child) === "picLocks" ? reader.flag(child, Ns.None, "noRot") : locked(child)) return true
		}

		return false
	}
	const top = graphicTop(part, drawing)

	return top >= 0 && locked(top)
}

function wrapOf(drawing: DrawingInfo): DocxWrapMode {
	const anchor = drawing.anchor

	if (drawing.placement !== "anchor" || anchor === undefined) return "inline"
	if (anchor.wrap === "none" || anchor.wrap === "unknown") return anchor.behindDoc ? "behind" : "inFront"

	return anchor.wrap
}

function normalizeDegrees(value: number): number {
	const turned = Math.round(value) % 360

	return turned < 0 ? turned + 360 : turned
}

// Whether a drawing is an mc:Fallback's (its mc:Choice, which readers that understand it show, is markup the
// editor does not read: changing only the fallback would leave the two apart).
function inFallback(part: StoryPart, node: number): boolean {
	const document = part.document

	for (let at = document.parent(node); at >= 0; at = document.parent(at)) {
		if (part.reader.group(at) === Ns.MC && document.localName(at) === "Fallback") return true
	}

	return false
}

// What a source drawing is (read once per drawing).
function sourceFacts(context: DocxEditContext, drawing: DrawingInfo): SourceFacts {
	let found = facts.get(drawing)

	if (found !== undefined) return found

	const part = drawingPart(context, drawing)
	const kind = kindOf(drawing)
	const xfrm = part === undefined ? -1 : graphicTransform(part, drawing)
	const sourceRot = part === undefined || xfrm < 0 ? 0 : normalizeDegrees(part.reader.int(xfrm, Ns.None, "rot", 0) / 60000)
	const anchor = drawing.anchor
	// wp:simplePos places it from the page's corner, whatever its other position says.
	const simple = anchor?.simplePos === true
	const horizontal = simple ? { relativeFrom: "page", align: undefined, offset: anchor.simpleX } : anchor?.horizontal
	const vertical = simple ? { relativeFrom: "page", align: undefined, offset: anchor.simpleY } : anchor?.vertical
	const fill = part === undefined ? -1 : pictureFill(part, drawing)
	const crop = fill < 0 || part === undefined ? undefined : cropOf(part, fill)
	const flipped = (name: string): boolean => part !== undefined && xfrm >= 0 && part.reader.flag(xfrm, Ns.None, name)
	const spPr = part === undefined ? -1 : shapeProperties(part, drawing)
	// Charts and diagrams have no shape of their own: only their frame's size changes.
	const known =
		drawing.graphic !== "ink" &&
		drawing.graphic !== "lockedCanvas" &&
		drawing.graphic !== "unknown" &&
		part !== undefined &&
		!inFallback(part, drawing.node)
	const held = context.format === "odt" && kind === "group"

	found = {
		state: {
			kind,
			wrap: wrapOf(drawing),
			cx: drawing.width,
			cy: drawing.height,
			posX: horizontal?.align === undefined ? (horizontal?.offset ?? (anchor === undefined ? undefined : 0)) : undefined,
			posY: vertical?.align === undefined ? (vertical?.offset ?? (anchor === undefined ? undefined : 0)) : undefined,
			relH: RELATIVE_H.has(horizontal?.relativeFrom ?? "") ? (horizontal?.relativeFrom as DocxRelativeH) : "column",
			relV: RELATIVE_V.has(vertical?.relativeFrom ?? "") ? (vertical?.relativeFrom as DocxRelativeV) : "paragraph",
			descr: part === undefined || drawing.docPr < 0 ? "" : (part.reader.attr(drawing.docPr, Ns.None, "descr") ?? ""),
			rot: sourceRot,
			resizable: known && !held && drawing.frame >= 0 && drawing.width > 0 && drawing.height > 0,
			rotatable: known && !held && xfrm >= 0 && kind !== "chart" && kind !== "diagram" && kind !== "object",
			placeable: known && drawing.frame >= 0 && drawing.docPr >= 0,
			lockAspect: part !== undefined && locksAspect(part, drawing),
			sourceRot,
			crop: crop ?? NO_CROP,
			croppable: known && drawing.frame >= 0 && drawing.width > 0 && drawing.height > 0 && crop !== undefined && sensibleCrop(crop),
			fixed: part !== undefined && objectFixed(context, part, drawing),
			...(held ? { held } : {}),
			flipH: flipped("flipH"),
			flipV: flipped("flipV"),
			z: drawing.placement === "anchor" ? anchor?.relativeHeight : undefined,
			fillable: known && spPr >= 0 && drawing.graphic === "shape" && part !== undefined && !isConnector(part, drawing),
			outlinable: known && spPr >= 0,
			fill: undefined,
			line: undefined,
			lineWidth: undefined,
			text: undefined
		}
	}
	facts.set(drawing, found)

	return found
}

// What a source drawing (or a member taken out of a group, memberDrawing's) is as its markup has it.
export function sourceFactsOf(context: DocxEditContext, drawing: DrawingInfo): DrawingState {
	return sourceFacts(context, drawing).state
}

const NONE: DrawingState = {
	kind: "object",
	wrap: "inline",
	cx: 0,
	cy: 0,
	posX: undefined,
	posY: undefined,
	relH: "column",
	relV: "paragraph",
	descr: "",
	rot: 0,
	resizable: false,
	rotatable: false,
	placeable: false,
	lockAspect: false,
	sourceRot: 0,
	crop: NO_CROP,
	croppable: false,
	fixed: false,
	flipH: false,
	flipV: false,
	z: undefined,
	fillable: false,
	outlinable: false,
	fill: undefined,
	line: undefined,
	lineWidth: undefined,
	text: undefined
}

// What a drawing is to a reader, for comparing a written drawing read back with the editor's (gate 2): the
// same for a source drawing with no overrides and for the drawing its changed markup reads back as.
export function drawingSignature(context: DocxEditContext, node: Node): string {
	const state = drawingState(context, node)

	return JSON.stringify([
		node.attrs["kind"],
		state.kind,
		state.wrap,
		state.cx,
		state.cy,
		state.posX ?? null,
		state.posY ?? null,
		state.wrap === "inline" ? null : state.relH,
		state.wrap === "inline" ? null : state.relV,
		state.descr,
		// As precise as a reader has it (sourceFacts).
		normalizeDegrees(state.rot),
		state.crop.left,
		state.crop.top,
		state.crop.right,
		state.crop.bottom
	])
}

export function drawingEdit(node: Node): DrawingEdit | null {
	return (node.attrs["overrides"] as DrawingEdit | null) ?? null
}

// The source drawing a node stands for (DrawingML only; VML and OLE objects have none here).
export function sourceDrawing(context: DocxEditContext, node: Node): DrawingInfo | undefined {
	if (node.type !== nodes.drawing || node.attrs["kind"] !== "drawing" || node.attrs["src"] === NO_SOURCE) return undefined

	const index = node.attrs["index"] as number

	if (index < 0) return undefined

	return index < context.model.drawings.length ? context.model.drawings[index] : ADDED_DRAWINGS.get(context)?.drawings()[index]
}

// Drawings of parts an editor added after the document was read (a header copied from another part, see
// paged/edits.ts) and those parts: the editor's lists (the model's own at the same indices, then those).
const ADDED_DRAWINGS = new WeakMap<
	DocxEditContext,
	{ readonly drawings: () => readonly (DrawingInfo | undefined)[]; readonly parts?: () => readonly (StoryPart | undefined)[] }
>()

export function bindAddedDrawings(
	context: DocxEditContext,
	drawings: () => readonly (DrawingInfo | undefined)[],
	parts?: () => readonly (StoryPart | undefined)[]
): void {
	ADDED_DRAWINGS.set(context, parts === undefined ? { drawings } : { drawings, parts })
}

// The part a source drawing is in: the document's, or one an editor added.
function drawingPart(context: DocxEditContext, drawing: DrawingInfo): StoryPart | undefined {
	return context.model.parts[drawing.part] ?? ADDED_DRAWINGS.get(context)?.parts?.()[drawing.part]
}

// What assistive technology calls a drawing: its alternative text as it is now, else its source's title
// (wp:docPr, ECMA-376 Part 1 §20.4.2.5), or a VML shape's alt or title; "" for none.
export function drawingName(context: DocxEditContext, node: Node): string {
	if (node.type !== nodes.drawing) return ""

	const descr = drawingState(context, node).descr.trim()

	if (descr !== "") return descr

	const drawing = sourceDrawing(context, node)

	if (drawing !== undefined) {
		const part = drawingPart(context, drawing)

		return part === undefined || drawing.docPr < 0 ? "" : (part.reader.attr(drawing.docPr, Ns.None, "title")?.trim() ?? "")
	}

	const vml =
		node.attrs["kind"] === "drawing" || node.attrs["src"] === NO_SOURCE ? undefined : context.model.vml[node.attrs["index"] as number]
	const reader = vml === undefined ? undefined : context.model.parts[vml.part]?.reader

	return vml === undefined || reader === undefined ? "" : vmlAltText(reader, vml.shape)
}

// Whether the node is a picture a command inserted.
export function isNewPicture(node: Node): boolean {
	const edit = node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE ? drawingEdit(node) : null

	return typeof edit?.media === "number" && edit.watermark === undefined
}

// Whether the node is a watermark a command inserted.
export function isNewWatermark(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && drawingEdit(node)?.watermark !== undefined
}

// Whether the node is a shape, text box or WordArt a command inserted.
export function isNewShape(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && typeof drawingEdit(node)?.shape === "string"
}

// Whether the node is a chart a command inserted.
export function isNewChart(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && typeof drawingEdit(node)?.chart === "number"
}

// Whether the node is a SmartArt graphic a command inserted.
export function isNewDiagram(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && typeof drawingEdit(node)?.diagram === "string"
}

// Whether the node is a group this editor made.
export function isNewGroup(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && Array.isArray(drawingEdit(node)?.group)
}

// Whether the node is a member of a source group a command took out of it.
export function isNewMember(node: Node): boolean {
	return node.type === nodes.drawing && node.attrs["src"] === NO_SOURCE && typeof drawingEdit(node)?.member === "number"
}

// The drawing a member taken out of its group stands for (memberDrawing), undefined for any other node.
export function memberSource(context: DocxEditContext, node: Node): DrawingInfo | undefined {
	const edit = isNewMember(node) ? drawingEdit(node) : null

	return typeof edit?.member === "number" && typeof edit.part === "number" ? memberDrawing(context, edit.part, edit.member) : undefined
}

function isNewDrawing(node: Node): boolean {
	return (
		isNewPicture(node) ||
		isNewShape(node) ||
		isNewChart(node) ||
		isNewDiagram(node) ||
		isNewGroup(node) ||
		isNewWatermark(node) ||
		isNewMember(node)
	)
}

// The gallery entries drawn as lines (wps:cNvCnPr): no fill, the outline their look.
const LINE_PRESETS: ReadonlySet<string> = new Set(DOCX_SHAPE_GALLERY.lines)

export function isLinePreset(preset: string): boolean {
	return LINE_PRESETS.has(preset)
}

// A new text box's outline width (EMUs): Word's 0.5 pt. Its style's lnRef idx="0" gives none, so the a:ln states it.
export const TEXT_BOX_LINE = 6350

// The drawing as it is now: what its source says with the commands' overrides on top.
export function drawingState(context: DocxEditContext, node: Node): DrawingState {
	const edit = drawingEdit(node)
	let base: DrawingState

	if (isNewPicture(node)) {
		base = {
			...NONE,
			kind: "picture",
			resizable: true,
			rotatable: true,
			placeable: true,
			lockAspect: true,
			croppable: true,
			outlinable: true
		}
	} else if (isNewShape(node)) {
		base = {
			...NONE,
			kind: edit?.text === undefined ? "shape" : "textbox",
			resizable: true,
			rotatable: true,
			placeable: true,
			fillable: !isLinePreset(edit?.shape ?? ""),
			outlinable: true,
			// WordArt has no outline.
			lineWidth: edit?.text !== undefined && edit.wordArt !== true ? TEXT_BOX_LINE : undefined
		}
	} else if (isNewChart(node)) {
		// A chart has no shape of its own: only its frame's size and place change.
		base = { ...NONE, kind: "chart", resizable: true, placeable: true }
	} else if (isNewGroup(node)) {
		// Resized, its members scale with it; turned, they turn about its middle.
		base = {
			...NONE,
			kind: "group",
			resizable: true,
			rotatable: true,
			placeable: true,
			fixed: edit?.group?.some(member => drawingState(context, member).fixed) === true
		}
	} else if (isNewWatermark(node)) {
		// A VML shape, as one read from a file: nothing for drawing commands to change (setting the watermark again
		// replaces it).
		return NONE
	} else if (isNewDiagram(node)) {
		// Its outline is its text (drawing.text lays it out again, as a resize does).
		base = { ...NONE, kind: "diagram", resizable: true, placeable: true, text: "" }
	} else if (isNewMember(node)) {
		// Its own markup as its group held it, placed, sized and turned anew.
		const member = memberSource(context, node)

		if (member === undefined) return NONE

		const own = sourceFacts(context, member).state
		// One whose markup the editor reads (not in a fallback) and that has a transform of its own.
		const known = own.rotatable
		const part = context.model.parts[member.part]
		const fill = part === undefined ? -1 : pictureFill(part, member)
		const crop = fill < 0 || part === undefined ? undefined : cropOf(part, fill)

		base = {
			...own,
			resizable: known,
			placeable: known,
			croppable: known && crop !== undefined && sensibleCrop(crop),
			z: undefined
		}
	} else {
		const drawing = sourceDrawing(context, node)

		if (drawing === undefined) return NONE

		base = sourceFacts(context, drawing).state
	}

	if (edit === null) return base

	const wrap = edit.wrap ?? base.wrap
	const floating = wrap !== "inline"
	const cropped =
		edit.cropLeft === undefined && edit.cropTop === undefined && edit.cropRight === undefined && edit.cropBottom === undefined
			? base.crop
			: Object.freeze({
					left: edit.cropLeft ?? base.crop.left,
					top: edit.cropTop ?? base.crop.top,
					right: edit.cropRight ?? base.crop.right,
					bottom: edit.cropBottom ?? base.crop.bottom
				})

	return {
		...base,
		wrap,
		cx: edit.cx ?? base.cx,
		cy: edit.cy ?? base.cy,
		// A floating drawing aligned stays aligned (no offsets) until moved; one floating anew starts at 0.
		posX: floating ? (edit.posX ?? base.posX ?? (base.wrap === "inline" ? 0 : undefined)) : undefined,
		posY: floating ? (edit.posY ?? base.posY ?? (base.wrap === "inline" ? 0 : undefined)) : undefined,
		relH: edit.relH ?? base.relH,
		relV: edit.relV ?? base.relV,
		descr: edit.descr ?? base.descr,
		rot: edit.rot ?? base.rot,
		flipH: edit.flipH ?? base.flipH,
		flipV: edit.flipV ?? base.flipV,
		crop: cropped,
		z: floating ? (edit.z ?? (base.wrap === "inline" ? undefined : base.z)) : undefined,
		fill: edit.fill ?? base.fill,
		line: edit.line ?? base.line,
		lineWidth: edit.lineWidth ?? base.lineWidth,
		text: edit.text ?? base.text
	}
}

// The drawing the selection is (a node selection of one), or undefined.
export function selectedDrawing(state: EditorState): { readonly pos: number; readonly node: Node } | undefined {
	const selection = state.selection

	if (!(selection instanceof NodeSelection) || selection.node.type !== nodes.drawing) return undefined

	return { pos: selection.from, node: selection.node }
}

// Overrides to set (undefined: back to the source's).
export type DrawingChanges = { readonly [K in keyof DrawingEdit]?: DrawingEdit[K] | undefined }

// Drawing `node` at `pos` with `changes` made to its overrides (one undo step; null when nothing changes).
// Values equal to the source's are dropped, so undoing by hand leaves the drawing as its source again.
export function changeDrawing(
	state: EditorState,
	context: DocxEditContext,
	pos: number,
	node: Node,
	changes: DrawingChanges
): Transaction | null {
	const value = changedEdit(context, node, changes)

	if (sameEdit(drawingEdit(node), value)) return null

	return markCommand(state.tr.setNodeAttribute(pos, "overrides", value))
}

// The overrides of drawing `node` with `changes` made to them, values equal to the source's dropped.
export function changedEdit(context: DocxEditContext, node: Node, changes: DrawingChanges): DrawingEdit | null {
	const current = drawingEdit(node) ?? {}
	const next: Record<string, unknown> = { ...current }

	for (const [key, value] of Object.entries(changes)) {
		if (value === undefined) delete next[key]
		else next[key] = value
	}

	if (!isNewDrawing(node)) {
		const drawing = sourceDrawing(context, node)
		const base = drawing === undefined ? undefined : sourceFacts(context, drawing).state

		if (base !== undefined) {
			const same: Record<string, unknown> = {
				cx: base.cx,
				cy: base.cy,
				descr: base.descr,
				rot: base.rot,
				wrap: base.wrap,
				relH: base.relH,
				relV: base.relV,
				posX: base.posX,
				posY: base.posY,
				cropLeft: base.crop.left,
				cropTop: base.crop.top,
				cropRight: base.crop.right,
				cropBottom: base.crop.bottom,
				z: base.z
			}

			for (const key of Object.keys(next)) if (next[key] === same[key]) delete next[key]

			// A position is the anchor's as a whole: kept while any part of it changed.
			if (["posX", "posY", "relH", "relV"].some(key => key in next) && (next["wrap"] ?? base.wrap) !== "inline") {
				next["posX"] = changes.posX ?? current.posX ?? base.posX ?? 0
				next["posY"] = changes.posY ?? current.posY ?? base.posY ?? 0
				next["relH"] = changes.relH ?? current.relH ?? base.relH
				next["relV"] = changes.relV ?? current.relV ?? base.relV
			}
		}
	}

	return Object.keys(next).length === 0 ? null : (Object.freeze(next) as DrawingEdit)
}

function sameEdit(a: DrawingEdit | null, b: DrawingEdit | null): boolean {
	if (a === b) return true
	if (a === null || b === null) return false

	const keys = Object.keys(a)

	return (
		keys.length === Object.keys(b).length &&
		keys.every(key => (a as Record<string, unknown>)[key] === (b as Record<string, unknown>)[key])
	)
}

// The extent a resize to (cx, cy) gives: with `keepRatio`, the drawing's proportions at the larger scale
// asked for (as a corner handle drags).
export function resizedExtent(state: DrawingState, cx: number, cy: number, keepRatio: boolean): { cx: number; cy: number } {
	if (!keepRatio || state.cx <= 0 || state.cy <= 0) return { cx, cy }

	const scale = Math.max(cx / state.cx, cy / state.cy)

	return { cx: Math.max(1, Math.round(state.cx * scale)), cy: Math.max(1, Math.round(state.cy * scale)) }
}

// The extent cropping a picture as `state` is to `crop` gives, its scale kept (the part of the picture shown
// grows or shrinks, as Word's crop does), or undefined when it would be out of range. An extent back within
// rounding of the source's at the source's crop is the source's (so cropping back undoes exactly).
export function croppedExtent(
	state: DrawingState,
	source: DrawingState | undefined,
	crop: DocxCrop
): { readonly cx: number; readonly cy: number } | undefined {
	const was = state.crop
	const fromX = CROP_WHOLE - was.left - was.right
	const fromY = CROP_WHOLE - was.top - was.bottom

	if (fromX <= 0 || fromY <= 0 || !sensibleCrop(crop)) return undefined

	let cx = Math.round((state.cx * (CROP_WHOLE - crop.left - crop.right)) / fromX)
	let cy = Math.round((state.cy * (CROP_WHOLE - crop.top - crop.bottom)) / fromY)
	const near = (value: number, to: number): boolean => Math.abs(value - to) <= Math.max(2, to * 1e-4)

	if (source !== undefined && sameCrop(crop, source.crop) && near(cx, source.cx) && near(cy, source.cy)) {
		cx = source.cx
		cy = source.cy
	}

	return cx >= 1 && cy >= 1 && cx <= MAX_EXTENT && cy <= MAX_EXTENT ? { cx, cy } : undefined
}

export function sameCrop(a: DocxCrop, b: DocxCrop): boolean {
	return a.left === b.left && a.top === b.top && a.right === b.right && a.bottom === b.bottom
}

// The source state of a drawing node (its overrides aside), or undefined for a new picture.
export function sourceState(context: DocxEditContext, node: Node): DrawingState | undefined {
	if (isNewDrawing(node)) return undefined

	const drawing = sourceDrawing(context, node)

	return drawing === undefined ? undefined : sourceFacts(context, drawing).state
}

// ---- media in use --------------------------------------------------------------------------------------

function addFromNode(node: Node, out: Set<number>): void {
	const visit = (child: Node): boolean => {
		if (child.type === nodes.drawing) {
			addFromValue(drawingEdit(child), out)

			return false
		}

		return !child.isLeaf
	}

	if (visit(node)) node.descendants(visit)
}

function addFromValue(value: unknown, out: Set<number>): void {
	if (value === null || typeof value !== "object") return

	const edit = value as DrawingEdit

	if (Array.isArray(edit.group)) for (const member of edit.group) addFromValue(drawingEdit(member), out)

	for (const handle of [
		edit.media,
		edit.fallback,
		edit.chart,
		edit.workbook,
		edit.diagramData,
		edit.diagramLayout,
		edit.diagramStyle,
		edit.diagramColors,
		edit.diagramDrawing
	])
		if (typeof handle === "number") out.add(handle)
}

const MEDIA_KEY = /"(?:media|fallback|chart|workbook|diagramData|diagramLayout|diagramStyle|diagramColors|diagramDrawing)":(\d+)/g

function addFromStep(step: Step, out: Set<number>): void {
	if (step instanceof ReplaceStep || step instanceof ReplaceAroundStep) {
		step.slice.content.forEach(child => addFromNode(child, out))
	} else if (step instanceof AttrStep) {
		addFromValue(step.value, out)
	} else {
		// Other steps (marks, attributes of blocks) carry no drawings; an unknown kind is read whole.
		const json = JSON.stringify(step.toJSON())

		for (const match of json.matchAll(MEDIA_KEY)) out.add(Number(match[1]))
	}
}

interface HistoryBranch {
	readonly items: { forEach(f: (item: { readonly step?: Step }) => void): void }
}

// The undo and redo branches of a state's history (prosemirror-history's plugin state), when it has one.
function historyBranches(state: EditorState): readonly HistoryBranch[] {
	for (const plugin of state.plugins) {
		if ((plugin as unknown as { key: string }).key !== "history$") continue

		const value = plugin.getState(state) as { done?: HistoryBranch; undone?: HistoryBranch } | undefined

		return [value?.done, value?.undone].filter((branch): branch is HistoryBranch => branch !== undefined)
	}

	return []
}

// Every media handle the states can still bring back: in their documents and in their undo and redo
// histories (an undo restores a deleted picture), and the picture bullets of the lists commands made (kept for
// the session: an undo brings back a paragraph in such a list). What a DocxMediaStore may release is everything
// else.
export function mediaInUse(states: readonly EditorState[], context?: DocxEditContext): Set<number> {
	const out = new Set<number>()

	if (context !== undefined) listPictures(context.newLists.values(), out)

	for (const state of states) {
		addFromNode(state.doc, out)

		for (const branch of historyBranches(state)) {
			branch.items.forEach(item => {
				if (item.step !== undefined) addFromStep(item.step, out)
			})
		}
	}

	return out
}

// Handles a picture insertion named (it ran, whatever came of it) or a host gave up. Until then a handle is on
// its way into a command (a host registers a picture, then asks for its alt text, say): no save releases it.
const settledMedia = new WeakMap<DocxEditContext["media"], Set<number>>()

export function settleMedia(context: DocxEditContext, handles: readonly (number | undefined)[]): void {
	let settled = settledMedia.get(context.media)

	if (settled === undefined) {
		settled = new Set()
		settledMedia.set(context.media, settled)
	}

	for (const handle of handles) if (handle !== undefined) settled.add(handle)
}

// The content last copied or cut: a paste brings back its pictures, whatever became of the originals.
const copiedContent = new WeakMap<DocxEditContext["media"], Fragment>()

export function keepCopiedMedia(context: DocxEditContext, content: Fragment | undefined): void {
	if (content === undefined) copiedContent.delete(context.media)
	else copiedContent.set(context.media, content)
}

// Releases the media no state and no paste can bring back (after a save, say), of the settled handles given out up
// to `through`.
export function releaseUnusedMedia(context: DocxEditContext, states: readonly EditorState[], through = Infinity): void {
	const keep = mediaInUse(states, context)

	copiedContent.get(context.media)?.forEach(node => addFromNode(node, keep))

	const settled = settledMedia.get(context.media)
	const last = Math.min(through, context.media.lastHandle)

	for (let handle = 1; handle <= last; handle++) {
		if (settled?.has(handle) !== true) keep.add(handle)
		else if (!keep.has(handle)) settled.delete(handle)
	}

	context.media.releaseUnused(keep, through)
}

// ---- inserting pictures ---------------------------------------------------------------------------------

export const EMU_PER_TWIP = EMU_PER_INCH / 1440
// Layout px are 1/96 inch.
export const EMU_PER_PX = EMU_PER_INCH / 96

// Why the picture of handle `media` (and `fallback`, the PNG an SVG needs) cannot be inserted, or undefined.
export function pictureRefusal(context: DocxEditContext, media: number, fallback: number | undefined): DocxImageRefusal | undefined {
	const found = pictureOf(context, media)

	if (typeof found === "string") return found
	if (found.format !== "svg") return fallback === undefined ? undefined : "fallback"
	if (fallback === undefined) return "fallback"

	const png = pictureOf(context, fallback)

	return typeof png === "string" || png.format === "svg" || png.format === "emf" || png.format === "wmf" ? "fallback" : undefined
}

function pictureOf(context: DocxEditContext, media: number): DocxImageInfo | DocxImageRefusal {
	const bytes = context.media.bytes(media)

	return bytes === undefined ? "corrupt" : sniffImage(bytes)
}

// Whether a picture can go where the selection is: in a paragraph (replacing what is selected).
export function canInsertPicture(state: EditorState): boolean {
	const $from = state.selection.$from
	const $to = state.selection.$to

	return $from.parent.type === nodes.paragraph && $to.parent.type === nodes.paragraph
}

// The box (EMUs) a new picture may take, as Word fits one: its section's text column, as wide as its table cell
// in a table, and as high as the page's text.
function availableBox(context: DocumentCommandContext, state: EditorState): { readonly width: number; readonly height: number } {
	const session = context.session
	const $from = state.selection.$from
	const editor = context.editor
	const body = editor.body.session
	const bodyPart = body.story.part
	const bodyDoc = body.state.doc
	const kind = session.story.story.kind
	const caret = body === session ? undefined : editor.geometry.locate(state.selection.head)
	// In another story, the section of the page the caret is on.
	const props =
		body === session
			? sectionPropsAt(context.context, bodyPart, bodyDoc, state.selection.head)
			: bodySectionProps(context.context, bodyPart, bodyDoc, caret === undefined ? undefined : editor.pageInfo(caret.page)?.section)
	// As layout lays the page out: Word's defaults, the file's size held to Word's limits.
	const setup = resolveSection(props)
	const margins = setup.margins
	// A negative top or bottom margin is a fixed one: its size all the same.
	const textHeight = setup.pageHeight - Math.abs(margins.top) - Math.abs(margins.bottom)
	const height = Math.max(1, Math.round(Math.max(textHeight, 288) * EMU_PER_TWIP))

	for (let d = $from.depth - 1; d >= 2; d--) {
		if ($from.node(d).type !== nodes.table_cell) continue

		const map = tableMap($from.node(d - 2), session.story.part, context.context.store)
		const row = map.row($from.index(d - 2))
		const index = $from.index(d - 1)
		const start = row.starts[index] ?? 0
		const span = row.spans[index] ?? 1
		const grid = columnWidths(state.doc, context.context, session.story.part, { map, pos: $from.before(d - 2) })
		let width = 0

		for (let c = start; c < start + span; c++) width += grid[c] ?? 0

		// Less the table's cell margins.
		const margins = tableCellMargins(session.story.part, context.context, $from.node(d - 2))

		return { width: Math.max(1, Math.round(Math.max(width - margins, 288) * EMU_PER_TWIP)), height }
	}

	return {
		width: Math.max(1, Math.round(Math.max(textColumnWidth(setup, kind === "header" || kind === "footer"), 288) * EMU_PER_TWIP)),
		height
	}
}

// Whether drawing `node` (selected) is a picture whose picture Change Picture can swap in place: one a command
// inserted, or a source picture with a blip fill and a crop the editor reads.
function swappable(context: DocxEditContext, node: Node): boolean {
	if (isNewPicture(node)) return true

	const drawing = sourceDrawing(context, node)
	const part = drawing === undefined ? undefined : drawingPart(context, drawing)
	const state = drawingState(context, node)

	return drawing !== undefined && part !== undefined && state.kind === "picture" && state.croppable && pictureFill(part, drawing) >= 0
}

// The transaction inserting the picture of `command` where the selection is, sized as Word sizes it (its
// own size at its resolution, at most the box it goes into), or null when it cannot go there (or is
// refused: see pictureRefusal). A selected picture takes the new one in place (Word's Change Picture): placed,
// turned, formatted and described as it was, its crop reset and the new picture fitted into its box with its own
// proportions. While changes are tracked, or for what is no picture, the selection is replaced as by typing.
export function insertPicture(
	context: DocumentCommandContext,
	command: { readonly media: number; readonly fallback?: number; readonly altText?: string }
): Transaction | null {
	const state = context.session.state
	const edit = context.context

	if (!canInsertPicture(state) || pictureRefusal(edit, command.media, command.fallback) !== undefined) return null
	const image = pictureOf(edit, command.media) as DocxImageInfo
	let { cx, cy } = naturalExtent(image)
	const replaced = selectedDrawing(state)
	const old = replaced === undefined ? undefined : drawingState(edit, replaced.node)

	if (
		replaced !== undefined &&
		old !== undefined &&
		old.cx > 0 &&
		old.cy > 0 &&
		!edit.review.tracking &&
		swappable(edit, replaced.node)
	) {
		const scale = Math.min(old.cx / cx, old.cy / cy)
		const current: Record<string, unknown> = { ...(drawingEdit(replaced.node) ?? {}) }

		delete current["fallback"]

		const overrides: DrawingEdit = Object.freeze({
			...current,
			media: command.media,
			cx: Math.max(1, Math.round(cx * scale)),
			cy: Math.max(1, Math.round(cy * scale)),
			cropLeft: 0,
			cropTop: 0,
			cropRight: 0,
			cropBottom: 0,
			...(command.fallback === undefined ? {} : { fallback: command.fallback }),
			...(command.altText === undefined || command.altText === "" ? {} : { descr: command.altText })
		})
		const tr = state.tr.setNodeAttribute(replaced.pos, "overrides", overrides)

		return markCommand(tr.setSelection(NodeSelection.create(tr.doc, replaced.pos)).scrollIntoView())
	}

	// What is no picture is replaced by the new one where it was, sized as a new picture.
	const picture = old?.kind === "picture"
	const box = picture && old.cx > 0 && old.cy > 0 ? { width: old.cx, height: old.cy } : availableBox(context, state)
	const scale = Math.min(1, box.width / cx, box.height / cy)

	cx = Math.max(1, Math.round(cx * scale))
	cy = Math.max(1, Math.round(cy * scale))

	const placed: DrawingEdit =
		!picture || old.wrap === "inline" || !old.placeable
			? {}
			: { wrap: old.wrap, posX: old.posX ?? 0, posY: old.posY ?? 0, relH: old.relH, relV: old.relV }
	const overrides: DrawingEdit = Object.freeze({
		media: command.media,
		cx,
		cy,
		docPr: edit.ids.next("docPr"),
		...placed,
		...(command.fallback === undefined ? {} : { fallback: command.fallback }),
		...(command.altText === undefined || command.altText === "" ? {} : { descr: command.altText })
	})
	const node = nodes.drawing.create(
		{ src: NO_SOURCE, kind: "drawing", index: -1, anchored: false, overrides },
		null,
		replaced?.node.marks
	)

	// An ordinary insertion (not a command's): while changes are tracked it is recorded as one, and what it
	// replaces is marked deleted.
	return context.session.formats
		.besideLink(state.tr)
		.replaceSelectionWith(node, replaced === undefined)
		.scrollIntoView()
}

// ---- inserting charts and SmartArt graphics -------------------------------------------------------------------

// Word's size for a new chart or SmartArt graphic (6 in by 3.5 in), fitted into the box it goes into keeping its
// proportions.
const FRAME_WIDTH = 5486400
const FRAME_HEIGHT = 3200400

// Whether a chart or SmartArt graphic can go where the selection is: in a paragraph of a story that holds them.
export function canInsertFrame(context: DocumentCommandContext): boolean {
	return drawingStory(context.session.story.story.kind) && canInsertPicture(context.session.state)
}

// The extent (EMUs) a new chart or SmartArt graphic takes where the selection is.
export function frameExtent(context: DocumentCommandContext): { readonly cx: number; readonly cy: number } {
	const box = availableBox(context, context.session.state)
	const scale = Math.min(1, box.width / FRAME_WIDTH, box.height / FRAME_HEIGHT)

	return { cx: Math.max(1, Math.round(FRAME_WIDTH * scale)), cy: Math.max(1, Math.round(FRAME_HEIGHT * scale)) }
}

// The transaction inserting a new graphic frame of `overrides` (a chart's or a SmartArt graphic's parts, as media
// handles) inline where the selection is, selected, `extent` its size (frameExtent's); null when it cannot go there.
// An ordinary insertion: recorded as one while changes are tracked, and what it replaces is marked deleted.
export function insertFrame(
	context: DocumentCommandContext,
	overrides: DrawingEdit,
	extent: { readonly cx: number; readonly cy: number } = frameExtent(context)
): Transaction | null {
	const state = context.session.state

	if (!canInsertFrame(context)) return null

	const node = nodes.drawing.create({
		src: NO_SOURCE,
		kind: "drawing",
		index: -1,
		anchored: false,
		overrides: Object.freeze({ ...overrides, cx: extent.cx, cy: extent.cy, docPr: context.context.ids.next("docPr") })
	})
	const tr = state.tr.replaceSelectionWith(node, false)
	const at = tr.selection.from - 1

	return (tr.doc.nodeAt(at) === node ? tr.setSelection(NodeSelection.create(tr.doc, at)) : tr).scrollIntoView()
}

// Where an inline drawing at `pos` stands, as the offsets of a floating one from its column and paragraph
// (what Word keeps when the wrapping changes); empty when it is not laid out.
export function floatingPosition(context: DocumentCommandContext, pos: number): DrawingChanges {
	const editor = context.editor
	const geometry = editor.geometry
	const box = geometry.locate(pos, 1)
	const page = box === undefined ? undefined : editor.page(box.page)

	if (box === undefined || page === undefined) return {}

	const column = geometry.columnBox(page, box.line)
	const $pos = context.session.state.doc.resolve(pos)
	const first = geometry.locate($pos.start(), 1)
	const top = first !== undefined && first.page === box.page ? first.top : box.top

	return {
		relH: "column",
		relV: "paragraph",
		posX: Math.round((box.x - column.left) * EMU_PER_PX),
		posY: Math.round((box.top - top) * EMU_PER_PX)
	}
}

// Where the floating drawing at `pos`, as `state`, is placed once it moves by (dx, dy) on the page it is edited on and
// grows by (dw, dh) (EMUs): offsets from what it is placed against, so it still follows its margin, cell or paragraph.
// One placed against the page on an axis where the frame is a section's sideways one goes to its page.
// Undefined for an aligned one not laid out, or whose place no offsets give.
export function movedPlace(
	context: DocumentCommandContext,
	pos: number,
	state: DrawingState,
	dx: number,
	dy: number,
	dw = 0,
	dh = 0
): DrawingChanges | undefined {
	if (dx === 0 && dy === 0 && dw === 0 && dh === 0 && state.posX !== undefined && state.posY !== undefined)
		return { posX: state.posX, posY: state.posY }

	const editor = context.editor
	// A header's or footer's drawing is on every page showing it, placed for each.
	const edited = editor.geometry.locate(pos)?.page
	const found =
		(edited === undefined ? undefined : drawingPageBoxes(editor, [pos], edited).get(pos)) ?? drawingPageBoxes(editor, [pos]).get(pos)
	const place = found === undefined ? undefined : editor.page(found.page)?.floatPlaces?.get(found.id)

	if (found !== undefined && place?.onPage === true)
		return {
			posX: Math.round(found.placed.x * EMU_PER_PX) + dx,
			posY: Math.round(found.placed.y * EMU_PER_PX) + dy,
			relH: "page",
			relV: "page"
		}

	const x = state.posX ?? (place === undefined ? undefined : Math.round(place.x * EMU_PER_PX))
	const y = state.posY ?? (place === undefined ? undefined : Math.round(place.y * EMU_PER_PX))

	if (x === undefined || y === undefined) return undefined
	if (place === undefined || place.turn === 0) return { posX: x + dx, posY: y + dy }

	// The lines run down the page (90) or up it, and follow each other leftwards, or rightwards.
	const down = place.turn === 90
	const rightwards = down === place.mirrored

	return { posX: x + (down ? dy : -dy - dh), posY: y + (rightwards ? dx : -dx - dw) }
}

// ---- stacking order ------------------------------------------------------------------------------------------

// The largest relativeHeight a z order takes (ST_UnsignedInt as Word keeps it, a signed 32-bit value).
const MAX_Z = 0x7fffffff

// The z orders (wp:anchor relativeHeight) given to drawings made floating or inserted, by drawing (`key`), and the
// largest of the document's, read once: a drawing gets one above every other once, the same at every write after.
const zOrders = new WeakMap<DocxEditContext, { highest: number; readonly given: Map<string, number> }>()

export function floatingZ(context: DocxEditContext, key: string): number {
	let orders = zOrders.get(context)

	if (orders === undefined) {
		let highest = 251658240

		for (const drawing of context.model.drawings) highest = Math.max(highest, drawing?.anchor?.relativeHeight ?? 0)

		orders = { highest, given: new Map() }
		zOrders.set(context, orders)
	}

	let z = orders.given.get(key)

	if (z === undefined) {
		z = Math.min(orders.highest + 1024, MAX_Z)
		orders.highest = z
		orders.given.set(key, z)
	}

	return z
}

// The key floatingZ knows a drawing by: a new one by its wp:docPr id (copies share it), a source one by its index.
export function zKey(context: DocxEditContext, node: Node): string | undefined {
	const docPr = drawingEdit(node)?.docPr

	if (node.attrs["src"] === NO_SOURCE) return typeof docPr === "number" ? `new:${String(docPr)}` : undefined

	const drawing = sourceDrawing(context, node)

	return drawing === undefined ? undefined : `source:${String(drawing.index)}`
}

// The z order a floating drawing is written with: its own, or the one it gets above the others.
export function drawingZ(context: DocxEditContext, node: Node, state: DrawingState = drawingState(context, node)): number {
	if (state.z !== undefined) return state.z

	const key = zKey(context, node)

	return key === undefined ? 0 : floatingZ(context, key)
}

interface Stacked {
	readonly pos: number
	readonly node: Node
	readonly z: number
	readonly placeable: boolean
}

// The transaction moving drawing `node` at `pos` (floating) `to` in the stacking order of the floating drawings of
// its layer (behind the text, or in front of it) in the story, as Word's Arrange commands do; null when it is
// there already or cannot move. Paint order is ascending z, ties in document order. The drawing takes a z between
// its new neighbours; only where there is none are the drawings above it raised as far as they must be.
export function orderDrawing(
	state: EditorState,
	context: DocxEditContext,
	pos: number,
	node: Node,
	to: DocxDrawingOrder
): Transaction | null {
	const own = drawingState(context, node)

	if (own.wrap === "inline" || !own.placeable) return null

	const behind = own.wrap === "behind"
	const stack: Stacked[] = []

	state.doc.descendants((child, at) => {
		if (child.type !== nodes.drawing) return !child.isLeaf

		const other = at === pos ? own : drawingState(context, child)

		if (other.wrap !== "inline" && (other.wrap === "behind") === behind)
			stack.push({ pos: at, node: child, z: drawingZ(context, child, other), placeable: other.placeable })

		return false
	})

	stack.sort((a, b) => a.z - b.z || a.pos - b.pos)

	const from = stack.findIndex(item => item.pos === pos)
	const last = stack.length - 1
	const target = to === "front" ? last : to === "back" ? 0 : to === "forward" ? Math.min(from + 1, last) : Math.max(from - 1, 0)

	if (from < 0 || target === from) return null

	const [self] = stack.splice(from, 1)

	if (self === undefined) return null

	stack.splice(target, 0, self)

	const below = stack[target - 1]
	const above = stack[target + 1]
	const changes = new Map<number, number>()
	// An ODF document's lowest drawing has draw:z-index 0: one below it takes that z order and raises the others, but where
	// document order puts it below them already.
	const odf = context.format === "odt"
	const lowest = odf ? Z_ORDER_OFFSET : 0
	const lower = below === undefined ? lowest - 1 : below.z
	const upper = above === undefined ? MAX_Z + 1 : above.z

	if (upper - lower >= 2) {
		// Just past the drawing it moved over.
		changes.set(target, to === "backward" || to === "back" ? upper - 1 : lower + 1)
	} else {
		let previous = lower

		for (let k = target; k < stack.length; k++) {
			const item = stack[k] as Stacked

			if (k > target && item.z > previous) break
			if (odf && target === 0 && k === 1 && item.z === previous && item.pos > self.pos) break

			previous = previous + 1
			changes.set(k, previous)
		}
	}

	let tr = state.tr

	for (const [k, z] of changes) {
		const item = stack[k] as Stacked

		if (z > MAX_Z || !item.placeable) return null

		const next = changedEdit(context, item.node, { z })

		if (!sameEdit(drawingEdit(item.node), next)) tr = tr.setNodeAttribute(item.pos, "overrides", next)
	}

	return tr.docChanged ? markCommand(tr.setSelection(NodeSelection.create(tr.doc, pos))) : null
}

// ---- inserting shapes and text boxes ---------------------------------------------------------------------------

// Word's size for a shape inserted with a click (no drag): 1 in square (a line runs across it).
const DEFAULT_SHAPE = EMU_PER_INCH
// A text box's insets (wps:bodyPr lIns/rIns, tIns/bIns: Word's 0.1 in and 0.05 in).
export const TEXT_BOX_INSET_X = 91440
export const TEXT_BOX_INSET_Y = 45720
// Text box and WordArt text, in half-points, and the line pitch a new box's height is estimated by (EMUs per
// half-point of text at single spacing).
export const TEXT_BOX_SIZE = 22
export const WORD_ART_SIZE = 72
const LINE_PITCH = 7700
// The average advance of a character, as a share of the font size (EMUs per half-point).
const CHARACTER_WIDTH = 3500

export interface NewShape {
	readonly preset: DocxShapePreset
	readonly text?: string
	readonly wordArt?: boolean
}

// Whether a shape can go where the selection is: anchored to the paragraph the selection starts in, in a story
// that holds floating shapes.
export function canInsertShape(context: DocumentCommandContext): boolean {
	return drawingStory(context.session.story.story.kind) && context.session.state.selection.$from.parent.type === nodes.paragraph
}

// The lines of a text box's text: paragraphs split at line feeds.
export function textBoxLines(text: string): string[] {
	return text.split(/\r\n|\r|\n/)
}

// The extent of a new text box holding `text` (EMUs): as wide as its longest line, at least Word's 2 in (WordArt:
// 1 in), at most `width`; as high as its lines.
function textBoxExtent(text: string, wordArt: boolean, width: number): { readonly cx: number; readonly cy: number } {
	const lines = textBoxLines(text)
	const size = wordArt ? WORD_ART_SIZE : TEXT_BOX_SIZE
	const longest = lines.reduce((max, line) => Math.max(max, line.length), 0)
	const wide = longest * size * CHARACTER_WIDTH + 2 * TEXT_BOX_INSET_X
	const cx = Math.max(1, Math.min(width, Math.max(wordArt ? EMU_PER_INCH : 2 * EMU_PER_INCH, Math.round(wide))))
	const cy = Math.round(lines.length * size * LINE_PITCH + 2 * TEXT_BOX_INSET_Y)

	return { cx, cy }
}

// The transaction inserting a new shape (a text box or WordArt with `text`) where the selection starts: in front of
// the text, at the caret's place from its column and paragraph, and selected; null when it cannot go there. An
// ordinary insertion: recorded as one while changes are tracked; nothing selected is replaced.
export function insertShape(context: DocumentCommandContext, shape: NewShape): Transaction | null {
	const state = context.session.state

	if (!canInsertShape(context)) return null

	const edit = context.context
	const from = state.selection.from
	const place = floatingPosition(context, from)
	const extent =
		shape.text === undefined
			? { cx: DEFAULT_SHAPE, cy: DEFAULT_SHAPE }
			: textBoxExtent(shape.text, shape.wordArt === true, availableBox(context, state).width)
	const overrides: DrawingEdit = Object.freeze({
		shape: shape.preset,
		...(isLinePreset(shape.preset) ? arrowsOf(shape.preset) : {}),
		...(shape.text === undefined ? {} : { text: shape.text }),
		...(shape.wordArt === true ? { wordArt: true } : {}),
		cx: extent.cx,
		cy: extent.cy,
		docPr: edit.ids.next("docPr"),
		wrap: "inFront" as const,
		relH: "column" as const,
		relV: "paragraph" as const,
		posX: place.posX ?? 0,
		posY: place.posY ?? 0
	})
	const node = nodes.drawing.create({ src: NO_SOURCE, kind: "drawing", index: -1, anchored: true, overrides })
	const tr = state.tr.insert(from, node)

	return tr.setSelection(NodeSelection.create(tr.doc, from)).scrollIntoView()
}

// The arrowheads of a gallery line.
function arrowsOf(preset: DocxShapePreset): { readonly arrows?: "end" | "both" } {
	const ends = galleryLineEnds(preset)

	return !ends.tail ? {} : { arrows: ends.head ? "both" : "end" }
}
