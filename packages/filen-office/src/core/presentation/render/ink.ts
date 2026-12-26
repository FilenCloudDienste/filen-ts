import { D, type DrawingReader } from "../../drawingml/reader"
import { quarterTurned } from "../../drawingml/unturnedBox"
import { readXfrm } from "../../pptx/read/drawing"
import { G, partReader } from "../../pptx/read/xml"
import type { XmlDocument } from "../../xml/index"
import { DEFAULT_PRESENTATION_BUDGETS } from "../budget"
import { parseInkml, strokesInBox, type InkDrawing } from "../inkml"
import type { ShapeNode, Xfrm } from "../model"
import type { ScratchWriter } from "./markup"
import { drawableElement, writeXfrm, type LevelSource } from "./resolve"
import type { RenderServices } from "./services"

// An ink content part (p:contentPart, p14:contentPart) drawn from its InkML strokes: a group in the part's box holding
// one round-capped, unfilled freeform per trace. Ink whose part does not read (missing, no traces, over the point or
// shape budgets) or whose strokes do not fit the slide's ink, path-command and shape room is drawn from the
// mc:Fallback picture PowerPoint writes beside it.

// A highlighter's (InkML rasterOp maskPen) ink, drawn at half opacity: no blend of the raster op is drawn.
const HIGHLIGHTER_OPACITY = 0.5

// Parsed ink per part document; null when it does not read.
const parsed = new WeakMap<XmlDocument, InkDrawing | null>()

function contentPartOf(reader: DrawingReader, node: number): number {
	const element = drawableElement(reader, node)
	const local = reader.local(element)

	return local === "contentPart" ? element : -1
}

// The strokes of an ink shape's part, or undefined (drawn from its fallback).
function inkDrawing(services: RenderServices, shape: ShapeNode, reader: DrawingReader | undefined): InkDrawing | undefined {
	const src = shape.src

	if (shape.kind !== "ink" || src?.format !== "pptx" || reader === undefined) return undefined

	const contentPart = contentPartOf(reader, src.node)

	if (contentPart < 0) return undefined

	const id = reader.attrNs(contentPart, D.R, "id")
	const relationship = id === undefined ? undefined : services.relationship(src.part, id)

	if (relationship === undefined || relationship.external) return undefined

	const document = services.xml(relationship.target)

	if (document === undefined) return undefined

	const held = parsed.get(document)

	if (held !== undefined) return held ?? undefined

	const budgets = services.budgets ?? DEFAULT_PRESENTATION_BUDGETS
	// Each trace is drawn as a shape of its own: a part of more traces than a slide may hold shapes is not read.
	let drawing = parseInkml(document, budgets.inkPointsPerSlide, budgets.shapesPerSlide)

	if (drawing !== undefined && drawing.traces.some(trace => trace.points.length / 2 > budgets.pathCommandsPerShape)) drawing = undefined

	parsed.set(document, drawing ?? null)

	return drawing
}

// The custom-geometry path commands writeInk writes for a drawing: one per point, two for a one-point trace.
export function inkCommands(drawing: InkDrawing): number {
	let commands = drawing.points

	for (const trace of drawing.traces) if (trace.points.length === 2) commands++

	return commands
}

// The ink one scratch document draws from its strokes, in document order while it fits `points`, `commands` and
// `traces` (each trace written as a shape); each ink shape decided once, so its placement and its markup agree.
export class InkRoom {
	points = 0
	commands = 0
	traces = 0
	private readonly chosen = new Map<ShapeNode, InkDrawing | null>()
	private readonly pointRoom: number
	private readonly commandRoom: number
	private readonly traceRoom: number

	constructor(pointRoom: number, commandRoom: number, traceRoom: number) {
		this.pointRoom = pointRoom
		this.commandRoom = commandRoom
		this.traceRoom = traceRoom
	}

	drawing(services: RenderServices, shape: ShapeNode, reader: DrawingReader | undefined): InkDrawing | undefined {
		if (shape.kind !== "ink") return undefined

		const held = this.chosen.get(shape)

		if (held !== undefined) return held ?? undefined

		let drawing = inkDrawing(services, shape, reader)

		if (drawing !== undefined) {
			const commands = inkCommands(drawing)

			if (
				this.points + drawing.points > this.pointRoom ||
				this.commands + commands > this.commandRoom ||
				this.traces + drawing.traces.length > this.traceRoom
			)
				drawing = undefined
			else {
				this.points += drawing.points
				this.commands += commands
				this.traces += drawing.traces.length
			}
		}

		this.chosen.set(shape, drawing ?? null)

		return drawing
	}
}

// The drawable element of an mc:Fallback beside the mc:Choice holding `element`, or -1.
function inkFallback(reader: DrawingReader, element: number): number {
	const document = reader.document
	const choice = document.parent(element)

	if (choice < 0 || !reader.is(choice, D.MC, "Choice")) return -1

	const alternate = document.parent(choice)

	for (let branch = document.firstChildElement(alternate); branch >= 0; branch = document.nextSiblingElement(branch))
		if (reader.is(branch, D.MC, "Fallback")) return document.firstChildElement(branch)

	return -1
}

// The picture of the mc:Fallback beside an ink's content part, in its group's space (the slide's for a top-level ink):
// where its source places it, moved, sized and turned as the ink's box is from the source's to `xfrm`.
export function writeInkFallback(writer: ScratchWriter, source: LevelSource, xfrm: Xfrm | undefined): void {
	const { reader, part, element } = source
	const drawn = inkFallback(reader, element)

	if (drawn < 0) return

	const r = partReader(reader.document)
	const p14 = r.child(element, G.P14, "xfrm")
	const from = readXfrm(r, p14 >= 0 ? p14 : r.child(element, G.P, "xfrm"))
	const space = from === undefined || xfrm === undefined ? undefined : spaceBetween(from, xfrm)

	if (space === undefined) {
		writer.copy(reader, part, drawn)

		return
	}

	writer.push("<p:grpSp><p:grpSpPr>")
	writeXfrm(writer, space, false)
	writer.push("</p:grpSpPr>")
	writer.copy(reader, part, drawn)
	writer.push("</p:grpSp>")
}

// The group that shows a member with the box `from` in the box `to` (groupSpace.ts childInParent); undefined for the box
// it has.
function spaceBetween(from: Xfrm, to: Xfrm): Xfrm | undefined {
	const flipH = from.flipH !== to.flipH
	const flipV = from.flipV !== to.flipV
	const rot = to.rot - (flipH === flipV ? from.rot : -from.rot)

	if (from.x === to.x && from.y === to.y && from.cx === to.cx && from.cy === to.cy && rot === 0 && !flipH && !flipV) return undefined

	// A member on its side has its width scaled as its group's height is.
	const side = quarterTurned(from.rot / 60_000)
	const [cx, cy] = side ? [to.cy, to.cx] : [to.cx, to.cy]
	const [chCx, chCy] = side ? [from.cy, from.cx] : [from.cx, from.cy]

	return {
		x: to.x + (to.cx - cx) / 2,
		y: to.y + (to.cy - cy) / 2,
		cx,
		cy,
		rot,
		flipH,
		flipV,
		chX: from.x + (from.cx - chCx) / 2,
		chY: from.y + (from.cy - chCy) / 2,
		chCx,
		chCy
	}
}

function emu(value: number): string {
	return String(Math.round(value))
}

export function writeInk(writer: ScratchWriter, drawing: InkDrawing, xfrm: Xfrm, local: boolean): void {
	const cx = Math.max(0, Math.round(xfrm.cx))
	const cy = Math.max(0, Math.round(xfrm.cy))
	const w = Math.max(1, cx)
	const h = Math.max(1, cy)

	writer.push("<p:grpSp><p:grpSpPr>")
	writeXfrm(writer, { ...xfrm, chX: 0, chY: 0, chCx: w, chCy: h }, local)
	writer.push("</p:grpSpPr>")

	for (const trace of strokesInBox(drawing, cx, cy)) {
		const points = trace.points
		const brush = trace.brush
		const opacity = brush.opacity * (brush.highlighter ? HIGHLIGHTER_OPACITY : 1)
		const alpha = opacity >= 1 ? "" : `<a:alpha val="${String(Math.round(opacity * 100_000))}"/>`

		writer.push(
			`<p:sp><p:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(w)}" cy="${String(h)}"/></a:xfrm>` +
				'<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="0" b="0"/><a:pathLst>' +
				`<a:path w="${String(w)}" h="${String(h)}" fill="none" extrusionOk="0">` +
				`<a:moveTo><a:pt x="${emu(points[0] ?? 0)}" y="${emu(points[1] ?? 0)}"/></a:moveTo>`
		)

		// A stroke that never left its point is a dot: a segment its round caps draw as a disc.
		if (points.length === 2) writer.push(`<a:lnTo><a:pt x="${emu((points[0] ?? 0) + 1)}" y="${emu(points[1] ?? 0)}"/></a:lnTo>`)

		for (let index = 2; index < points.length; index += 2)
			writer.push(`<a:lnTo><a:pt x="${emu(points[index] ?? 0)}" y="${emu(points[index + 1] ?? 0)}"/></a:lnTo>`)

		writer.push(
			`</a:path></a:pathLst></a:custGeom><a:noFill/><a:ln w="${String(Math.max(1, Math.round(brush.width)))}" cap="rnd">` +
				`<a:solidFill><a:srgbClr val="${brush.color}">${alpha}</a:srgbClr></a:solidFill><a:round/></a:ln></p:spPr></p:sp>`
		)
	}

	writer.push("</p:grpSp>")
}
