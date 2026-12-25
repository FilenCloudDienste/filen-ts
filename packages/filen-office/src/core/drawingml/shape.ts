import type { XmlDocument } from "../xml/index"
import { BEVEL_DEFAULT, CAMERAS, MIN_DEPTH, presetTurns } from "./camera3d"
import { readColor, colorChild } from "./color"
import {
	DrawingList,
	IDENTITY,
	ItemFlag,
	ItemKind,
	PathCommand,
	boxMatrix,
	multiply,
	type ElementBounds,
	type Rgba,
	type TextBodyProps
} from "./displayList"
import {
	GROUP_PAINT,
	NO_PAINT,
	fillChild,
	readFillElement,
	shapeEffects,
	shapeFill,
	shapeLine,
	shapeShadow,
	styleRef,
	type LineEnd,
	type LineStyle,
	type PaintContext,
	type ShapeEffect,
	type ShapePlacement,
	type StyleRef
} from "./fill"
import { compileCustomGeometry } from "./geometry/custom"
import { emitPaths, evaluateGuides, formulaAdjust, presetProgram, textRect, type GeometryPath } from "./geometry/evaluate"
import type { GeometryProgram } from "./geometry/program"
import { readBlip } from "./picture"
import { D, EMU_PER_PX, MIN_LINE_END_BASE, drawingReader, type DrawingReader } from "./reader"
import { DEFAULT_TEXT, readBodyProps, readTextBody, resolveTypeface, type TextDefaults } from "./text"
import { verticalRotation } from "./paintShared"
import { quarterTurned, scaledMember } from "./unturnedBox"
import { readWarp, warpApproximated } from "./warp"

// DrawingML shape trees (§20.1.2.2, §20.5 wps/wpg, §20.4 pictures, the dsp: SmartArt drawing) to the display
// list. Shapes, pictures, connectors and groups (nested, with child coordinate systems) are converted; graphic
// frames (at the top of a shape tree, or inside groups) are drawn by the host's frame hook, else counted as
// unsupported.

export interface ShapeContext extends PaintContext {
	// Maps a w:txbxContent node to the host's story reference (WordprocessingML text boxes).
	readonly story?: (txbxContent: number) => number
	// Maps an a:txBody node to the host's story reference when the host lays the text out itself (presentation
	// text): the body then becomes a story item over the same text rectangle, never laid out here. Undefined
	// keeps the body as DrawingML text.
	readonly body?: (txBody: number) => number | undefined
	// Only the text box stories are converted, for a host that asks where they lie: nothing drawn is read.
	readonly storiesOnly?: boolean
	// Run properties DrawingML text falls back to before the shape's font reference applies.
	readonly text?: TextDefaults
	// Draws a graphic frame inside a group (a chart) into `list`, placed by `matrix` (the frame's px to the list's), at
	// `width` x `height` EMU; false when it drew nothing (the frame then counts as unsupported).
	readonly frame?: (
		reader: DrawingReader,
		node: number,
		list: DrawingList,
		matrix: readonly number[],
		width: number,
		height: number
	) => boolean
}

export interface ShapeConversion {
	readonly list: DrawingList
	// w:txbxContent nodes of text boxes, in drawing order.
	readonly textboxes: number[]
	// Elements that were skipped because they are not supported (graphic frames inside groups, ink).
	readonly unsupported: number
	// Effects of nested elements (group children, and with ShapeTreeOptions.ownEffects a tree's elements) beyond the
	// first outer shadow each one's items draw, effect DAGs included: the list carries them as element effects, which
	// only some painters draw.
	readonly childEffects: number
	// Of those, the effect DAGs, which no painter draws (each counted as one).
	readonly childDags: number
	// With ShapeTreeOptions.own3D, the elements (nested ones included) whose own 3D shows (shows3D), all drawn flat.
	readonly flat3D: number
	// The presets of the WordArt warps (a:prstTxWarp) of the text bodies the painters draw that are drawn only
	// approximately: one affine map fitted to curved or non-parallel paths, or straight text (an unknown preset, sideways
	// text, an empty text rectangle). The host reports them; a story's warp is its host's.
	readonly approximateWarps: string[]
}

// Nesting of groups (and alternate content) drawn; Office itself nests far less.
export const MAX_DEPTH = 128

const SHAPES: ReadonlySet<string> = new Set(["wsp", "sp", "cxnSp"])
const GROUPS: ReadonlySet<string> = new Set(["wgp", "grpSp", "lockedCanvas", "wpc"])
// xdr: a sheet's drawing part (§20.5), whose pictures, shapes and groups are its own elements.
// p: a slide's shape tree (§19.3.1), the same elements in PresentationML.
const SHAPE_GROUPS: ReadonlySet<D> = new Set([D.Wps, D.Wpg, D.Wpc, D.Pic, D.Dsp, D.A, D.Lc, D.Xdr, D.P])

// Placement of child coordinates: a child at EMU (x, y) lands at (offsetX + x * scaleX, ...) EMU in the
// parent's local frame; `matrix` maps that frame (in px) into the drawing.
interface Frame {
	readonly matrix: readonly number[]
	readonly scaleX: number
	readonly scaleY: number
	readonly offsetX: number
	readonly offsetY: number
	// A group's child space, whose scale a turned member takes along the group's axes (memberFactors); the host's fit of a
	// graphic onto its extent scales the graphic's box before its turn.
	readonly grouped: boolean
	// The parent's local extent (EMU), which an element without an xfrm fills.
	readonly width: number
	readonly height: number
	readonly groupFill: number
	// The enclosing group's fill element when it keeps the page's orientation (rotWithShape="0"): a child filled with
	// a:grpFill reads it again with its own placement.
	readonly uprightGroupFill: { readonly reader: DrawingReader; readonly node: number } | undefined
	// The enclosing groups' flips, composed: a child's own flips toggle them to give the flips it shows.
	readonly flipH: boolean
	readonly flipV: boolean
}

interface Xfrm {
	readonly x: number
	readonly y: number
	readonly w: number
	readonly h: number
	readonly rotation: number
	readonly flipH: boolean
	readonly flipV: boolean
	readonly childX: number
	readonly childY: number
	readonly childW: number
	readonly childH: number
}

function readXfrm(reader: DrawingReader, xfrm: number): Xfrm | undefined {
	if (xfrm < 0) return undefined

	const off = reader.child(xfrm, D.A, "off")
	const ext = reader.child(xfrm, D.A, "ext")
	const childOff = reader.child(xfrm, D.A, "chOff")
	const childExt = reader.child(xfrm, D.A, "chExt")
	const w = reader.emu(ext, "cx", 0)
	const h = reader.emu(ext, "cy", 0)

	return {
		x: reader.emu(off, "x", 0),
		y: reader.emu(off, "y", 0),
		w,
		h,
		rotation: reader.angle(xfrm, "rot", 0),
		flipH: reader.bool(xfrm, "flipH", false),
		flipV: reader.bool(xfrm, "flipV", false),
		childX: reader.emu(childOff, "x", 0),
		childY: reader.emu(childOff, "y", 0),
		childW: childExt < 0 ? w : reader.emu(childExt, "cx", w),
		childH: childExt < 0 ? h : reader.emu(childExt, "cy", h)
	}
}

// The properties child (spPr, grpSpPr, style, blipFill, cNvPr...) of an element in whichever DrawingML namespace it
// uses, or -1.
export function propertiesOf(reader: DrawingReader, node: number, local: string): number {
	const document = reader.document

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		if (document.localName(child) === local && SHAPE_GROUPS.has(reader.group(child))) return child
	}

	return -1
}

// The effects of an element's properties (§20.1.8) its items do not draw: all but the first outer shadow when an item
// carries it (`carried`); `dag` for an effect DAG, which is not drawn.
export function ownEffects(
	context: PaintContext,
	reader: DrawingReader,
	properties: number,
	effectRef: StyleRef | undefined,
	carried: boolean
): { readonly effects: ShapeEffect[] | undefined; readonly dag: boolean } {
	const read = shapeEffects(context, reader, properties, effectRef)
	let skip = carried
	let out: ShapeEffect[] | undefined

	read.effects.forEach((effect, k) => {
		if (skip && read.sources[k] === "outerShdw") {
			skip = false

			return
		}

		out ??= []
		out.push(effect)
	})

	return { effects: out, dag: read.approximated.includes("effectDag") }
}

// Whether an element's own 3D shows (§20.1.5): its properties' (spPr, grpSpPr) a:scene3d and a:sp3d, else its style's
// effect reference's, and its text's a:bodyPr's. A camera shows when it turns the plane (a text camera's revolution
// too: text has no turn of its own); a shape's extrusion when its camera turns, slants or foreshortens the depth; a
// contour, a bevel or a material other than the default matte always (a shape's top bevel only with a size).
// An edited top bevel (`bevelEdit`) stands for the shape's a:sp3d: its own a:sp3d is read without its top bevel and
// its style's not at all; a sized edit is written with its own a:scene3d, so its style's is not read either.
export function shows3D(
	reader: DrawingReader,
	element: number,
	properties: number,
	effectRef: StyleRef | undefined,
	bevelEdit?: "none" | "sized"
): boolean {
	const own = (name: string, styled: boolean): { reader: DrawingReader; node: number } | undefined => {
		const node = properties < 0 ? -1 : reader.child(properties, D.A, name)

		if (node >= 0) return { reader, node }
		if (!styled || effectRef === undefined || effectRef.node < 0) return undefined

		const styledNode = effectRef.reader.child(effectRef.node, D.A, name)

		return styledNode < 0 ? undefined : { reader: effectRef.reader, node: styledNode }
	}
	const scene = own("scene3d", bevelEdit !== "sized")
	const solid = own("sp3d", bevelEdit === undefined)
	const view = scene === undefined ? FACE_ON : cameraView(scene.reader, scene.node, false)

	if (view.turns) return true

	if (solid !== undefined) {
		const material = solid.reader.attr(solid.node, "prstMaterial")

		if ((material !== undefined && material !== "warmMatte") || solidShows(solid.reader, solid.node, bevelEdit === undefined, view))
			return true
	}

	const bodyPr = bodyPrOf(reader, element)

	if (bodyPr < 0) return false

	const textScene = reader.child(bodyPr, D.A, "scene3d")
	const textSolid = reader.child(bodyPr, D.A, "sp3d")

	return (
		(textScene >= 0 && cameraView(reader, textScene, true).turns) || (textSolid >= 0 && solidShows(reader, textSolid, true, undefined))
	)
}

// What a camera does to a face-on plane: turns it, slants its depth (the oblique presets' share of it, percent) or
// foreshortens it (the perspective presets). An unknown preset shows it face on.
interface CameraView {
	readonly turns: boolean
	readonly slant: number
	readonly perspective: boolean
}

const FACE_ON: CameraView = { turns: false, slant: 0, perspective: false }

function cameraView(reader: DrawingReader, scene: number, text: boolean): CameraView {
	const camera = reader.child(scene, D.A, "camera")

	if (camera < 0) return FACE_ON

	const preset = CAMERAS.get(reader.attr(camera, "prst") ?? "")
	const rot = reader.child(camera, D.A, "rot")
	const turned = (name: string): boolean => reader.angle(rot, name, 0) % 360 !== 0
	const turns = rot >= 0 ? turned("lat") || turned("lon") || (text && turned("rev")) : preset !== undefined && presetTurns(preset)
	const slant = preset?.slant

	return {
		turns,
		slant: turns || slant === undefined || Math.hypot(slant[0], slant[1]) === 0 ? 0 : slant[2],
		perspective: preset?.perspective === true
	}
}

// A solid's extrusion shows only through a shape's camera (`view`); a text's solid shows whatever its camera.
function solidShows(reader: DrawingReader, sp3d: number, topBevel: boolean, view: CameraView | undefined): boolean {
	const bevel = (name: string, sized: boolean): boolean => {
		const node = reader.child(sp3d, D.A, name)

		return (
			node >= 0 &&
			reader.attr(node, "prst") !== "none" &&
			(!sized || (reader.emu(node, "w", BEVEL_DEFAULT) > 0 && reader.emu(node, "h", BEVEL_DEFAULT) > 0))
		)
	}
	const extrusion = Math.max(0, reader.emu(sp3d, "extrusionH", 0)) / EMU_PER_PX
	const extruded = extrusion > 0 && (view === undefined || view.perspective || (extrusion * view.slant) / 100 > MIN_DEPTH)

	return extruded || reader.emu(sp3d, "contourW", 0) > 0 || (topBevel && bevel("bevelT", view !== undefined)) || bevel("bevelB", false)
}

// A shape's text body properties: its own a:bodyPr (wps), else its txBody's.
function bodyPrOf(reader: DrawingReader, node: number): number {
	const document = reader.document

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "bodyPr") return child
		if (local === "txBody") return reader.child(child, D.A, "bodyPr")
	}

	return -1
}

// The axis-aligned bounds in drawing space of a `width` x `height` px box placed by `matrix`.
function placedBounds(matrix: readonly number[], width: number, height: number): ElementBounds {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
	const xs = [e, a * width + e, c * height + e, a * width + c * height + e]
	const ys = [f, b * width + f, d * height + f, b * width + d * height + f]
	const x = Math.min(...xs)
	const y = Math.min(...ys)

	return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
}

// Non-visual properties (cNvPr) under nvSpPr/nvPicPr/nvGrpSpPr, or directly (wps:cNvPr).
export function hidden(reader: DrawingReader, node: number): boolean {
	const document = reader.document

	for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "cNvPr") return reader.bool(child, "hidden", false)
		if (local.startsWith("nv") && local.endsWith("Pr")) {
			const cNvPr = propertiesOf(reader, child, "cNvPr")

			if (cNvPr >= 0) return reader.bool(cNvPr, "hidden", false)
		}
	}

	return false
}

// The shape's a:avLst overrides as an adjust function.
function adjustOverride(
	reader: DrawingReader,
	avLst: number,
	program: GeometryProgram
): ((name: string, slots: Float64Array) => number | undefined) | undefined {
	const overrides = reader.children(avLst, D.A, "gd")

	if (overrides.length === 0) return undefined

	const formulas = new Map<string, string>()

	for (const gd of overrides) formulas.set(reader.attr(gd, "name") ?? "", reader.attr(gd, "fmla") ?? "")

	return formulaAdjust(formulas, program)
}

// The geometry of a shape's properties: a:prstGeom (unknown presets draw as rectangles) or a:custGeom.
export function shapeGeometry(
	reader: DrawingReader,
	spPr: number
): { readonly program: GeometryProgram; readonly adjust: ((name: string, slots: Float64Array) => number | undefined) | undefined } {
	const custom = reader.child(spPr, D.A, "custGeom")

	if (custom >= 0) return { program: compileCustomGeometry(reader, custom), adjust: undefined }

	const preset = reader.child(spPr, D.A, "prstGeom")
	const program = presetProgram(reader.attr(preset, "prst") ?? "rect") ?? presetProgram("rect")

	if (program === undefined) throw new Error("The rect preset is missing")

	return { program, adjust: adjustOverride(reader, reader.child(preset, D.A, "avLst"), program) }
}

const FILL_FLAGS: readonly number[] = [0, 0, ItemFlag.LIGHTEN, ItemFlag.LIGHTEN_LESS, ItemFlag.DARKEN, ItemFlag.DARKEN_LESS]

// The tangent at either end of a path: [x, y, dx, dy] at the start (direction pointing away from the
// path) and at the end, or undefined for paths without two distinct points.
export function pathEnds(
	list: DrawingList,
	path: GeometryPath
): [number, number, number, number, number, number, number, number] | undefined {
	const { commands, coords } = list
	const points: number[] = []
	let at = path.firstCoord

	for (let k = path.firstCommand; k < path.firstCommand + path.commandCount; k++) {
		const command = commands[k]
		const count = command === PathCommand.CUBIC ? 6 : command === PathCommand.QUAD ? 4 : command === PathCommand.CLOSE ? 0 : 2

		for (let c = 0; c < count; c++) points.push(coords[at + c] ?? 0)

		at += count
	}

	if (points.length < 4) return undefined

	const sx = points[0] ?? 0
	const sy = points[1] ?? 0
	let nx = sx
	let ny = sy

	for (let k = 2; k < points.length && nx === sx && ny === sy; k += 2) {
		nx = points[k] ?? 0
		ny = points[k + 1] ?? 0
	}

	const ex = points[points.length - 2] ?? 0
	const ey = points[points.length - 1] ?? 0
	let px = ex
	let py = ey

	for (let k = points.length - 4; k >= 0 && px === ex && py === ey; k -= 2) {
		px = points[k] ?? 0
		py = points[k + 1] ?? 0
	}

	if (nx === sx && ny === sy) return undefined

	return [sx, sy, sx - nx, sy - ny, ex, ey, ex - px, ey - py]
}

// The px an end's size steps multiply for a line `width` px wide.
function lineEndBase(width: number): number {
	return Math.max(width, MIN_LINE_END_BASE / EMU_PER_PX)
}

// Appends an arrowhead at (x, y) pointing along (dx, dy) as decoration items in the line's colour.
export function addArrowhead(
	list: DrawingList,
	matrix: ArrayLike<number>,
	end: LineEnd,
	x: number,
	y: number,
	dx: number,
	dy: number,
	strokeIndex: number,
	source: number
): void {
	const stroke = list.strokes[strokeIndex]

	if (stroke === undefined) return

	const length = Math.hypot(dx, dy)

	if (length === 0) return

	const ux = dx / length
	const uy = dy / length
	const base = lineEndBase(stroke.width)
	const halfWidth = (end.width * base) / 2
	const depth = end.length * base
	// Back corners and the point `depth` behind the tip.
	const bx = x - ux * depth
	const by = y - uy * depth
	const lx = bx - uy * halfWidth
	const ly = by + ux * halfWidth
	const rx = bx + uy * halfWidth
	const ry = by - ux * halfWidth
	const firstCommand = list.commandCount
	const firstCoord = list.coordCount
	let fill = stroke.paint
	let outline = -1

	switch (end.type) {
		case "triangle":
			list.moveTo(x, y)
			list.lineTo(lx, ly)
			list.lineTo(rx, ry)
			list.close()
			break
		case "stealth":
			list.moveTo(x, y)
			list.lineTo(lx, ly)
			list.lineTo(x - ux * depth * 0.6, y - uy * depth * 0.6)
			list.lineTo(rx, ry)
			list.close()
			break
		case "diamond": {
			// Centred on the end point, like the oval.
			const ax = (ux * depth) / 2
			const ay = (uy * depth) / 2

			list.moveTo(x + ax, y + ay)
			list.lineTo(x - uy * halfWidth, y + ux * halfWidth)
			list.lineTo(x - ax, y - ay)
			list.lineTo(x + uy * halfWidth, y - ux * halfWidth)
			list.close()

			break
		}
		case "oval": {
			// An ellipse centred on the end point, drawn as four quarter arcs.
			const k = 0.5522847498
			const ax = ux * (depth / 2)
			const ay = uy * (depth / 2)
			const wx = -uy * halfWidth
			const wy = ux * halfWidth

			list.moveTo(x + ax, y + ay)
			list.cubicTo(x + ax + wx * k, y + ay + wy * k, x + wx + ax * k, y + wy + ay * k, x + wx, y + wy)
			list.cubicTo(x + wx - ax * k, y + wy - ay * k, x - ax + wx * k, y - ay + wy * k, x - ax, y - ay)
			list.cubicTo(x - ax - wx * k, y - ay - wy * k, x - wx - ax * k, y - wy - ay * k, x - wx, y - wy)
			list.cubicTo(x - wx + ax * k, y - wy + ay * k, x + ax - wx * k, y + ay - wy * k, x + ax, y + ay)
			list.close()

			break
		}
		case "arrow":
			list.moveTo(lx, ly)
			list.lineTo(x, y)
			list.lineTo(rx, ry)
			fill = -1
			outline = list.stroke({ ...stroke, dash: "solid", customDash: null, compound: "sng" })
			break
	}

	list.addItem(ItemKind.PATH, matrix, 0, 0, 0, 0, firstCommand, firstCoord, fill, outline, -1, -1, ItemFlag.DECORATION, source)
}

// How far the stroke ends before the tip of a head: at the base of a triangle, at the notch of a stealth. Open, oval
// and diamond heads sit over the full line.
function headTrim(end: LineEnd, width: number): number {
	const depth = end.length * lineEndBase(width)

	return end.type === "triangle" ? depth : end.type === "stealth" ? depth * 0.6 : 0
}

// Moves the point at `at` (and the cubic control point at `control`, unless -1) by (-x, -y).
function shiftBack(coords: Float32Array, at: number, control: number, x: number, y: number): void {
	coords[at] = (coords[at] ?? 0) - x
	coords[at + 1] = (coords[at + 1] ?? 0) - y

	if (control < 0) return

	coords[control] = (coords[control] ?? 0) - x
	coords[control + 1] = (coords[control + 1] ?? 0) - y
}

// Arrowheads at the ends of an open stroked path (the item just added for it). With `trim` (an unfilled path,
// whose shape the trim cannot change) the stroke is pulled back under triangle and stealth heads, as Office does,
// so a thick line's flat end does not stick out of the head's tip.
export function addLineEnds(
	list: DrawingList,
	matrix: ArrayLike<number>,
	head: LineEnd | undefined,
	tail: LineEnd | undefined,
	path: GeometryPath,
	strokeIndex: number,
	source: number,
	trim: boolean
): void {
	const ends = pathEnds(list, path)

	if (ends === undefined) return

	const [sx, sy, sdx, sdy, ex, ey, edx, edy] = ends

	if (head !== undefined) addArrowhead(list, matrix, head, sx, sy, sdx, sdy, strokeIndex, source)
	if (tail !== undefined) addArrowhead(list, matrix, tail, ex, ey, edx, edy, strokeIndex, source)

	if (!trim) return

	const width = list.strokes[strokeIndex]?.width ?? 0
	const startLength = Math.hypot(sdx, sdy)
	const endLength = Math.hypot(edx, edy)
	// Never past the neighbouring point the end's direction comes from.
	let startCut = head === undefined ? 0 : Math.min(headTrim(head, width), startLength)
	let endCut = tail === undefined ? 0 : Math.min(headTrim(tail, width), endLength)

	if (startCut === 0 && endCut === 0) return

	// The coordinate slots of either end point and of the cubic control point beside it.
	const commands = list.commands
	const last = path.firstCommand + path.commandCount
	let at = path.firstCoord
	let pairs = 0
	let startControl = -1
	let endPoint = -1
	let endControl = -1

	for (let k = path.firstCommand; k < last; k++) {
		const command = commands[k]
		const count = command === PathCommand.CUBIC ? 6 : command === PathCommand.QUAD ? 4 : command === PathCommand.CLOSE ? 0 : 2

		if (count === 0) continue
		if (k === path.firstCommand + 1 && command === PathCommand.CUBIC) startControl = at

		endPoint = at + count - 2
		endControl = command === PathCommand.CUBIC ? at + 2 : -1
		pairs += count / 2
		at += count
	}

	// One straight segment gives both ends no more than its length: the line collapses instead of crossing over.
	if (pairs === 2 && startCut + endCut > startLength) {
		const scale = startLength / (startCut + endCut)

		startCut *= scale
		endCut *= scale
	}

	const coords = list.coords

	if (startCut > 0) shiftBack(coords, path.firstCoord, startControl, (sdx / startLength) * startCut, (sdy / startLength) * startCut)
	if (endCut > 0) shiftBack(coords, endPoint, endControl, (edx / endLength) * endCut, (edy / endLength) * endCut)
}

class ShapeWalker {
	readonly context: ShapeContext
	readonly list: DrawingList
	readonly textboxes: number[] = []
	// Elements this deep and deeper carry their own effects; the host draws those of shallower ones.
	readonly ownDepth: number
	// Counts the elements whose own 3D shows, which no host draws.
	readonly own3D: boolean
	unsupported = 0
	childEffects = 0
	childDags = 0
	flat3D = 0
	readonly approximateWarps: string[] = []

	constructor(context: ShapeContext, ownDepth: number, own3D: boolean = false) {
		this.context = context
		this.list = context.list
		this.ownDepth = ownDepth
		this.own3D = own3D
	}

	// The effects a nested element carries beyond the first outer shadow its items draw (`carried`), counted. Only
	// with effects on, as nothing is drawn or counted otherwise.
	private nestedEffects(
		reader: DrawingReader,
		properties: number,
		effectRef: StyleRef | undefined,
		carried: boolean
	): ShapeEffect[] | undefined {
		if (!this.context.effects) return undefined

		const own = ownEffects(this.context, reader, properties, effectRef, carried)

		this.childEffects += (own.effects?.length ?? 0) + (own.dag ? 1 : 0)

		if (own.dag) this.childDags++

		return own.effects
	}

	// Draws the items from `first` on in an element's effects, its frame `width` x `height` px placed by `matrix`.
	private carry(effects: ShapeEffect[] | undefined, first: number, matrix: readonly number[], width: number, height: number): void {
		const list = this.list

		if (effects === undefined || first >= list.itemCount) return

		const entry = list.addElementEffects({ effects, parent: list.effectScope, ...placedBounds(matrix, width, height) })

		for (let item = first; item < list.itemCount; item++) list.setItemEffects(item, entry)
	}

	// `depth` counts nesting of groups and alternate content; a group or alternate content past MAX_DEPTH
	// is skipped and counted unsupported, so crafted nesting cannot overflow the stack.
	element(reader: DrawingReader, node: number, frame: Frame, depth: number = 0): void {
		const group = reader.group(node)
		const local = reader.local(node)

		if (!SHAPE_GROUPS.has(group)) {
			// mc:AlternateContent around a shape: take the first branch holding drawable children.
			if (group === D.MC && local === "AlternateContent") {
				if (depth > MAX_DEPTH) this.unsupported++
				else this.alternate(reader, node, frame, depth)
			}

			return
		}

		if (hidden(reader, node)) return

		if (local === "pic") {
			if (this.context.storiesOnly !== true) this.picture(reader, node, frame, depth)
		} else if (SHAPES.has(local)) {
			this.shape(reader, node, frame, depth)
		} else if (GROUPS.has(local)) {
			if (depth > MAX_DEPTH) this.unsupported++
			else this.group(reader, node, frame, depth)
		} else if (local === "graphicFrame" || local === "contentPart") {
			if (local !== "graphicFrame" || !this.graphicFrame(reader, node, frame)) this.unsupported++
		}
	}

	// A graphic frame in a group, drawn by the host (ShapeContext.frame) in the box its own xfrm gives it.
	private graphicFrame(reader: DrawingReader, node: number, frame: Frame): boolean {
		const hook = this.context.frame

		if (hook === undefined) return false

		const document = reader.document
		let xfrmNode = -1

		for (let child = document.firstChildElement(node); child >= 0 && xfrmNode < 0; child = document.nextSiblingElement(child))
			if (reader.local(child) === "xfrm") xfrmNode = child

		const xfrm = readXfrm(reader, xfrmNode)
		const box = this.box(xfrm, frame)

		if (!(box.w > 0 && box.h > 0)) return false

		const matrix = multiply(
			frame.matrix,
			boxMatrix(
				box.x / EMU_PER_PX,
				box.y / EMU_PER_PX,
				box.w / EMU_PER_PX,
				box.h / EMU_PER_PX,
				xfrm?.rotation ?? 0,
				xfrm?.flipH ?? false,
				xfrm?.flipV ?? false
			)
		)

		return hook(reader, node, this.list, matrix, box.w, box.h)
	}

	private alternate(reader: DrawingReader, node: number, frame: Frame, depth: number): void {
		const document = reader.document

		for (let branch = document.firstChildElement(node); branch >= 0; branch = document.nextSiblingElement(branch)) {
			let drew = false

			for (let child = document.firstChildElement(branch); child >= 0; child = document.nextSiblingElement(child)) {
				if (SHAPE_GROUPS.has(reader.group(child))) {
					this.element(reader, child, frame, depth + 1)
					drew = true
				}
			}

			if (drew) return
		}
	}

	// The box of an element in its parent's local frame (EMU), from its xfrm (the whole parent frame when
	// it has none). `rotation`: its turn in that frame, in degrees.
	private box(xfrm: Xfrm | undefined, frame: Frame, rotation = xfrm?.rotation ?? 0): { x: number; y: number; w: number; h: number } {
		if (xfrm === undefined) return { x: 0, y: 0, w: frame.width, h: frame.height }

		const { scaleX, scaleY } = frame

		if (frame.grouped && scaleX !== scaleY && quarterTurned(rotation)) {
			const { x, y, cx, cy } = scaledMember(xfrm.x, xfrm.y, xfrm.w, xfrm.h, rotation, scaleX, scaleY)

			return { x: frame.offsetX + x, y: frame.offsetY + y, w: cx, h: cy }
		}

		return {
			x: frame.offsetX + xfrm.x * scaleX,
			y: frame.offsetY + xfrm.y * scaleY,
			w: xfrm.w * scaleX,
			h: xfrm.h * scaleY
		}
	}

	group(reader: DrawingReader, node: number, frame: Frame, depth: number): void {
		const grpSpPr = propertiesOf(reader, node, "grpSpPr")
		const xfrm = readXfrm(reader, reader.child(grpSpPr, D.A, "xfrm"))
		let child: Frame

		if (xfrm === undefined) {
			// No coordinate system of its own: children use the parent's.
			child = { ...frame }
		} else {
			const box = this.box(xfrm, frame)

			const matrix = multiply(
				frame.matrix,
				boxMatrix(
					box.x / EMU_PER_PX,
					box.y / EMU_PER_PX,
					box.w / EMU_PER_PX,
					box.h / EMU_PER_PX,
					xfrm.rotation,
					xfrm.flipH,
					xfrm.flipV
				)
			)

			// Members on one straight line leave their group no extent on an axis, which it does not scale.
			const scaleX = xfrm.childW === 0 ? frame.scaleX : box.w / xfrm.childW
			const scaleY = xfrm.childH === 0 ? frame.scaleY : box.h / xfrm.childH

			child = {
				matrix,
				scaleX,
				scaleY,
				offsetX: -xfrm.childX * scaleX,
				offsetY: -xfrm.childY * scaleY,
				grouped: true,
				width: box.w,
				height: box.h,
				groupFill: frame.groupFill,
				uprightGroupFill: frame.uprightGroupFill,
				flipH: frame.flipH !== xfrm.flipH,
				flipV: frame.flipV !== xfrm.flipV
			}
		}

		const fillNode = fillChild(reader, grpSpPr)
		const fill = readFillElement(this.context, reader, fillNode)

		if (fill !== undefined && fill !== GROUP_PAINT)
			child = {
				...child,
				groupFill: fill,
				uprightGroupFill: reader.bool(fillNode, "rotWithShape", true) ? undefined : { reader, node: fillNode }
			}

		// A nested group's effects (all of them: its items carry none) apply to everything its children draw.
		const list = this.list
		const scope = list.effectScope
		const effects = depth >= this.ownDepth ? this.nestedEffects(reader, grpSpPr, undefined, false) : undefined

		if (this.own3D && shows3D(reader, node, grpSpPr, undefined)) this.flat3D++

		if (effects !== undefined)
			list.effectScope = list.addElementEffects({
				effects,
				parent: scope,
				...placedBounds(child.matrix, child.width / EMU_PER_PX, child.height / EMU_PER_PX)
			})

		const document = reader.document

		for (let element = document.firstChildElement(node); element >= 0; element = document.nextSiblingElement(element)) {
			this.element(reader, element, child, depth + 1)
		}

		list.effectScope = scope
	}

	private shape(reader: DrawingReader, node: number, frame: Frame, depth: number): void {
		const spPr = propertiesOf(reader, node, "spPr")
		const xfrm = readXfrm(reader, reader.child(spPr, D.A, "xfrm"))
		const box = this.box(xfrm, frame)
		const context = this.context

		if (context.storiesOnly === true) {
			if (reader.child(node, D.Wps, "txbx") < 0) return

			const { program, adjust } = shapeGeometry(reader, spPr)

			this.text(reader, node, frame, program, adjust, box, -1)

			return
		}

		const matrix = multiply(
			frame.matrix,
			boxMatrix(
				box.x / EMU_PER_PX,
				box.y / EMU_PER_PX,
				box.w / EMU_PER_PX,
				box.h / EMU_PER_PX,
				xfrm?.rotation ?? 0,
				xfrm?.flipH ?? false,
				xfrm?.flipV ?? false
			)
		)
		const style = propertiesOf(reader, node, "style")
		const fillRef = styleRef(context, reader, reader.child(style, D.A, "fillRef"), "fill")
		const lnRef = styleRef(context, reader, reader.child(style, D.A, "lnRef"), "line")
		const effectRef = styleRef(context, reader, reader.child(style, D.A, "effectRef"), "effect")
		const placement: ShapePlacement = {
			matrix,
			width: box.w / EMU_PER_PX,
			height: box.h / EMU_PER_PX,
			flipH: frame.flipH !== (xfrm?.flipH ?? false),
			flipV: frame.flipV !== (xfrm?.flipV ?? false)
		}
		let fill = shapeFill(context, reader, spPr, fillRef, placement)

		if (fill === GROUP_PAINT) {
			const upright = frame.uprightGroupFill

			fill =
				(upright === undefined ? undefined : readFillElement(context, upright.reader, upright.node, undefined, placement)) ??
				frame.groupFill
		}

		const line = shapeLine(context, reader, reader.child(spPr, D.A, "ln"), lnRef)
		const shadow = shapeShadow(context, reader, spPr, effectRef, placement)
		const { program, adjust } = shapeGeometry(reader, spPr)
		const first = this.list.itemCount
		const carried = this.paths(program, adjust, box.w, box.h, matrix, fill ?? NO_PAINT, line, shadow, node)

		this.text(reader, node, frame, program, adjust, box, style)

		if (depth >= this.ownDepth)
			this.carry(this.nestedEffects(reader, spPr, effectRef, carried), first, matrix, placement.width, placement.height)
		if (this.own3D && shows3D(reader, node, spPr, effectRef)) this.flat3D++
	}

	private paths(
		program: GeometryProgram,
		adjust: ((name: string, slots: Float64Array) => number | undefined) | undefined,
		w: number,
		h: number,
		matrix: readonly number[],
		fill: number,
		line: LineStyle | undefined,
		shadow: number,
		source: number
	): boolean {
		const list = this.list
		const slots = evaluateGuides(program, w, h, adjust)
		const paths = emitPaths(list, program, slots, w, h)
		let shadowLeft = shadow

		for (const path of paths) {
			const pathFill = path.fill === 1 || fill < 0 ? -1 : fill
			const stroke = path.stroke && line !== undefined ? line.stroke : -1

			if (pathFill < 0 && stroke < 0) continue

			const flags = ItemFlag.EVEN_ODD | (pathFill < 0 ? 0 : (FILL_FLAGS[path.fill] ?? 0))

			list.addItem(
				ItemKind.PATH,
				matrix,
				0,
				0,
				w / EMU_PER_PX,
				h / EMU_PER_PX,
				path.firstCommand,
				path.firstCoord,
				pathFill,
				stroke,
				-1,
				shadowLeft,
				flags,
				source
			)
			shadowLeft = -1

			if (stroke >= 0 && path.open && line !== undefined && (line.head !== undefined || line.tail !== undefined))
				addLineEnds(list, matrix, line.head, line.tail, path, stroke, source, pathFill < 0)
		}

		// Whether an item carries the shadow.
		return shadow >= 0 && shadowLeft < 0
	}

	private text(
		reader: DrawingReader,
		node: number,
		frame: Frame,
		program: GeometryProgram,
		adjust: ((name: string, slots: Float64Array) => number | undefined) | undefined,
		box: { x: number; y: number; w: number; h: number },
		style: number
	): void {
		const context = this.context
		const list = this.list
		const document = reader.document
		let txbx = -1
		let txBody = -1
		let bodyPr = -1
		let txXfrm = -1

		for (let child = document.firstChildElement(node); child >= 0; child = document.nextSiblingElement(child)) {
			const local = document.localName(child)

			if (local === "txbx") txbx = child
			else if (local === "txBody") txBody = child
			else if (local === "bodyPr") bodyPr = child
			else if (local === "txXfrm") txXfrm = child
			else if (local === "txSp") txBody = reader.child(child, D.A, "txBody")
		}

		const content = txbx < 0 ? -1 : reader.child(txbx, D.W, "txbxContent")

		if (content < 0 && txBody < 0) return

		const hosted = content < 0 && context.body !== undefined ? context.body(txBody) : undefined
		let body: TextBodyProps
		let parsed: ReturnType<typeof readTextBody> | undefined

		if (content >= 0 || hosted !== undefined) {
			body = readBodyProps(reader, bodyPr >= 0 ? bodyPr : reader.child(txBody, D.A, "bodyPr"))
		} else {
			// DrawingML text: the style's font reference supplies the default typeface and colour.
			const fontRef = reader.child(style, D.A, "fontRef")
			const base = context.text ?? DEFAULT_TEXT
			const refColor: Rgba | undefined = fontRef < 0 ? undefined : readColor(reader, colorChild(reader, fontRef), context.theme)
			const refFont =
				fontRef < 0 ? undefined : resolveTypeface(context.theme, reader.attr(fontRef, "idx") === "major" ? "+mj-lt" : "+mn-lt")
			const defaults: TextDefaults = { ...base, color: refColor ?? base.color, font: refFont ?? base.font }

			parsed = readTextBody(reader, context.theme, txBody, defaults, bodyPr >= 0 ? readBodyProps(reader, bodyPr) : {})

			if (parsed.paragraphs.every(paragraph => paragraph.runs.every(run => run.text === ""))) return

			body = parsed.body
		}

		// The text rectangle: dsp:txXfrm (its own placement), else the geometry's text rectangle.
		let textMatrix: readonly number[]
		let rect: [number, number, number, number]
		const textXfrm = readXfrm(reader, txXfrm)
		const xfrm = readXfrm(reader, reader.child(propertiesOf(reader, node, "spPr"), D.A, "xfrm"))
		const turn = xfrm?.rotation ?? 0
		// Flipped groups mirror their members' space, which the text undoes about its box's vertical middle.
		const mirrored = frame.flipH !== frame.flipV

		if (textXfrm !== undefined) {
			const textBox = this.box(textXfrm, frame, turn + textXfrm.rotation)

			textMatrix = multiply(
				frame.matrix,
				boxMatrix(
					textBox.x / EMU_PER_PX,
					textBox.y / EMU_PER_PX,
					textBox.w / EMU_PER_PX,
					textBox.h / EMU_PER_PX,
					// dsp:txXfrm turns relative to the shape (upright text on a turned shape turns back by its turn).
					turn + textXfrm.rotation,
					false,
					false
				)
			)
			rect = [0, 0, textBox.w / EMU_PER_PX, textBox.h / EMU_PER_PX]

			if (mirrored) textMatrix = multiply(textMatrix, [-1, 0, 0, 1, rect[2], 0])
		} else {
			// The text rectangle follows the flipped geometry, but the text never mirrors: it turns with the shape, and
			// a vertical flip turns it half round, which maps y itself, so x is mirrored for exactly one of the flips.
			const flipH = xfrm?.flipH ?? false
			const flipV = xfrm?.flipV ?? false
			const w = box.w / EMU_PER_PX

			textMatrix = multiply(
				frame.matrix,
				boxMatrix(box.x / EMU_PER_PX, box.y / EMU_PER_PX, w, box.h / EMU_PER_PX, flipV ? turn + 180 : turn, false, false)
			)

			if (mirrored) textMatrix = multiply(textMatrix, [-1, 0, 0, 1, w, 0])

			rect = textRect(program, evaluateGuides(program, box.w, box.h, adjust), box.w, box.h)

			if ((flipH !== flipV) !== mirrored) rect = [w - rect[2], rect[1], w - rect[0], rect[3]]

			// bodyPr rot turns the text about the rectangle's centre; upright text first turns back by the turn the shape
			// shows through its groups' flips.
			const shown = (mirrored ? -turn : turn) + (frame.flipV !== flipV ? 180 : 0)
			const extra = body.rotation - (body.upright ? shown : 0)
			const half = ((extra % 180) + 180) % 180

			if (extra % 360 !== 0) {
				const cx = (rect[0] + rect[2]) / 2
				const cy = (rect[1] + rect[3]) / 2
				// Upright text a quarter turn off its shape lays out across the box the page shows.
				const swap = body.upright && half > 45 && half < 135
				const rw = Math.max(0, swap ? rect[3] - rect[1] : rect[2] - rect[0])
				const rh = Math.max(0, swap ? rect[2] - rect[0] : rect[3] - rect[1])

				textMatrix = multiply(textMatrix, boxMatrix(cx - rw / 2, cy - rh / 2, rw, rh, extra, false, false))
				rect = [0, 0, rw, rh]
			}
		}

		// A story (a Word text box, a slide's hosted body) is laid out by its host, which reads, fits and reports its
		// warp (warp.ts) itself; the painters draw a body's.
		const warp = parsed === undefined ? undefined : readWarp(reader, bodyPr >= 0 ? bodyPr : reader.child(txBody, D.A, "bodyPr"))
		const text =
			parsed === undefined
				? list.text({ kind: "story", body, story: hosted ?? context.story?.(content) ?? content })
				: list.text({
						kind: "body",
						// The painters turn a body by its rotation, which the item's matrix carries already but for a txXfrm box.
						body: textXfrm === undefined && body.rotation !== 0 ? { ...body, rotation: 0 } : body,
						paragraphs: parsed.paragraphs,
						...(warp === undefined ? {} : { warp })
					})

		if (
			warp !== undefined &&
			(verticalRotation(body.vertical) !== 0 ||
				warpApproximated(warp, Math.max(0, rect[2] - rect[0]), Math.max(0, rect[3] - rect[1])))
		)
			this.approximateWarps.push(warp.preset)

		if (content >= 0) this.textboxes.push(content)
		list.addItem(
			ItemKind.TEXT,
			textMatrix,
			rect[0],
			rect[1],
			Math.max(0, rect[2] - rect[0]),
			Math.max(0, rect[3] - rect[1]),
			list.commandCount,
			list.coordCount,
			-1,
			-1,
			text,
			-1,
			0,
			node
		)
	}

	private picture(reader: DrawingReader, node: number, frame: Frame, depth: number): void {
		const context = this.context
		const list = this.list
		const spPr = propertiesOf(reader, node, "spPr")
		const xfrm = readXfrm(reader, reader.child(spPr, D.A, "xfrm"))
		const box = this.box(xfrm, frame)
		const matrix = multiply(
			frame.matrix,
			boxMatrix(
				box.x / EMU_PER_PX,
				box.y / EMU_PER_PX,
				box.w / EMU_PER_PX,
				box.h / EMU_PER_PX,
				xfrm?.rotation ?? 0,
				xfrm?.flipH ?? false,
				xfrm?.flipV ?? false
			)
		)
		const blipFill = propertiesOf(reader, node, "blipFill")
		const image = readBlip(context, reader, blipFill)
		const w = box.w / EMU_PER_PX
		const h = box.h / EMU_PER_PX
		const { program, adjust } = shapeGeometry(reader, spPr)
		const preset = reader.attr(reader.child(spPr, D.A, "prstGeom"), "prst")
		const clipped = reader.child(spPr, D.A, "custGeom") >= 0 || (preset !== undefined && preset !== "rect")
		const placement: ShapePlacement = {
			matrix,
			width: w,
			height: h,
			flipH: frame.flipH !== (xfrm?.flipH ?? false),
			flipV: frame.flipV !== (xfrm?.flipV ?? false)
		}
		const background = readFillElement(context, reader, fillChild(reader, spPr), undefined, placement)
		const shadow = shapeShadow(context, reader, spPr, undefined, placement)
		const first = list.itemCount

		if (background !== undefined && background >= 0) this.paths(program, adjust, box.w, box.h, matrix, background, undefined, -1, node)

		if (image >= 0) {
			const stretch = reader.child(reader.child(blipFill, D.A, "stretch"), D.A, "fillRect")
			const left = reader.fraction(stretch, "l", 0) * w
			const top = reader.fraction(stretch, "t", 0) * h
			const right = reader.fraction(stretch, "r", 0) * w
			const bottom = reader.fraction(stretch, "b", 0) * h
			const firstCommand = list.commandCount
			const firstCoord = list.coordCount

			if (clipped) {
				const slots = evaluateGuides(program, box.w, box.h, adjust)

				emitPaths(list, program, slots, box.w, box.h)
			}

			list.addItem(
				ItemKind.IMAGE,
				matrix,
				left,
				top,
				w - left - right,
				h - top - bottom,
				firstCommand,
				firstCoord,
				-1,
				-1,
				image,
				shadow,
				0,
				node
			)
		}

		const line = shapeLine(context, reader, reader.child(spPr, D.A, "ln"), undefined)

		if (line !== undefined) this.paths(program, adjust, box.w, box.h, matrix, NO_PAINT, line, -1, node)

		if (depth >= this.ownDepth) this.carry(this.nestedEffects(reader, spPr, undefined, shadow >= 0 && image >= 0), first, matrix, w, h)
		if (this.own3D && shows3D(reader, node, spPr, undefined)) this.flat3D++
	}
}

function rootFrame(width: number, height: number): Frame {
	return {
		matrix: IDENTITY,
		scaleX: 1,
		scaleY: 1,
		offsetX: 0,
		offsetY: 0,
		grouped: false,
		width,
		height,
		groupFill: NO_PAINT,
		uprightGroupFill: undefined,
		flipH: false,
		flipV: false
	}
}

// Converts the content of an a:graphicData holding a picture, shape, group, locked canvas or canvas, drawn
// into a frame of width x height EMU (wp:extent): the top-level element's xfrm is mapped onto the frame. `turned`: the
// frame is the element's own box turned by 90° about its centre.
export function convertGraphic(
	context: ShapeContext,
	document: XmlDocument,
	graphicData: number,
	width: number,
	height: number,
	turned = false
): ShapeConversion {
	const reader = drawingReader(document)
	// The host draws the effects of the graphic's own element.
	const walker = new ShapeWalker(context, 1)
	const list = context.list

	list.width = width / EMU_PER_PX
	list.height = height / EMU_PER_PX

	for (let element = document.firstChildElement(graphicData); element >= 0; element = document.nextSiblingElement(element)) {
		const properties = propertiesOf(reader, element, GROUPS.has(reader.local(element)) ? "grpSpPr" : "spPr")
		const xfrm = readXfrm(reader, reader.child(properties, D.A, "xfrm"))
		let frame = rootFrame(width, height)

		if (xfrm !== undefined) {
			// A straight line has no extent on one axis, which nothing scales.
			const scaleX = xfrm.w > 0 ? (turned ? height : width) / xfrm.w : 1
			const scaleY = xfrm.h > 0 ? (turned ? width : height) / xfrm.h : 1
			// From the frame's corner to the box's.
			const inset = turned ? (xfrm.h * scaleY - xfrm.w * scaleX) / 2 : 0

			frame = { ...frame, scaleX, scaleY, offsetX: inset - xfrm.x * scaleX, offsetY: -inset - xfrm.y * scaleY }

			if (xfrm.rotation !== 0) {
				const boxWidth = turned ? list.height : list.width
				const boxHeight = turned ? list.width : list.height

				list.elementBounds = placedBounds(
					boxMatrix((list.width - boxWidth) / 2, (list.height - boxHeight) / 2, boxWidth, boxHeight, xfrm.rotation, false, false),
					boxWidth,
					boxHeight
				)
			}
		}

		walker.element(reader, element, frame)
	}

	return {
		list,
		textboxes: walker.textboxes,
		unsupported: walker.unsupported,
		childEffects: walker.childEffects,
		childDags: walker.childDags,
		flat3D: walker.flat3D,
		approximateWarps: walker.approximateWarps
	}
}

export interface ShapeTreeOptions {
	// The tree's own elements carry their effects too (a SmartArt drawing's shapes, which no host draws around); else
	// the host draws theirs and only nested elements carry their own.
	readonly ownEffects?: boolean
	// No host draws the tree's elements' 3D (a SmartArt drawing's shapes): count those whose 3D shows in flat3D.
	readonly own3D?: boolean
}

// Converts a shape tree whose coordinates are already in the frame's EMU (dsp:spTree of a SmartArt drawing, a slide's
// p:spTree).
export function convertShapeTree(
	context: ShapeContext,
	document: XmlDocument,
	tree: number,
	width: number,
	height: number,
	options: ShapeTreeOptions = {}
): ShapeConversion {
	const reader = drawingReader(document)
	const walker = new ShapeWalker(context, options.ownEffects === true ? 0 : 1, options.own3D === true)
	const list = context.list
	const frame = rootFrame(width, height)

	list.width = width / EMU_PER_PX
	list.height = height / EMU_PER_PX

	for (let element = document.firstChildElement(tree); element >= 0; element = document.nextSiblingElement(element)) {
		walker.element(reader, element, frame)
	}

	return {
		list,
		textboxes: walker.textboxes,
		unsupported: walker.unsupported,
		childEffects: walker.childEffects,
		childDags: walker.childDags,
		flat3D: walker.flat3D,
		approximateWarps: walker.approximateWarps
	}
}
