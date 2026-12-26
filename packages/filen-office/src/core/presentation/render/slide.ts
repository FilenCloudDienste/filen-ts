import { insertedPartName } from "../inserted"
import {
	DrawingList,
	IDENTITY,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFloat,
	ItemInt,
	ItemKind,
	PATH_COMMAND_COORDS,
	PathCommand,
	boxMatrix,
	multiply,
	type ElementEffects,
	type TextBodyProps,
	type TextWarp
} from "../../drawingml/displayList"
import { effectChain, isOuterEffect, paintedEffectRuns } from "../../drawingml/canvasEffects"
import { drawingDataOf, type DrawingData } from "../../drawingml/data"
import type { DrawingTheme } from "../../drawingml/color"
import { styleRef, type ShapeEffect } from "../../drawingml/fill"
import { D, EMU_PER_PX, drawingReader, type DrawingReader } from "../../drawingml/reader"
import { emitPaths, evaluateGuides, presetProgram } from "../../drawingml/geometry/evaluate"
import { LINE_PRESETS } from "../../drawingml/geometry/linePresets"
import { convertShapeTree, shapeGeometry, shows3D, type ShapeContext } from "../../drawingml/shape"
import { fitTextWarp, listedStyles, readTextWarp } from "../../drawingml/warp"
import { UNCLIPPED, invert, matrixOf } from "../../drawingml/paintShared"
import { NodeKind, parseXml, sliceClock, type SliceClock, type XmlDocument } from "../../xml/index"
import { runSliced, type Slicing } from "../../slicing"
import { DEFAULT_PRESENTATION_BUDGETS, type PresentationBudgets } from "../budget"
import { bookmarkTriggers, clickTriggers } from "../../anim/media"
import { mediaPlayback } from "../edit/apply/media"
import { LAYOUT_TOGGLED_TYPES } from "../edit/placeholders"
import { backgroundRaw } from "../background"
import { inheritedDeclarations, parseInScope } from "../edit/canonical"
import { inheritLevels, masterPlaceholder } from "../inherit"
import { notesParagraphs, notesText } from "../notes"
import {
	PresentationError,
	bodyHasText,
	type Deck,
	type Geometry,
	type MediaRef,
	type PlaceholderType,
	type PresetGeometry,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type TextBody,
	type Xfrm
} from "../model"
import { shownThrough } from "../groupSpace"
import { presetSites } from "../connectionSites"
import { odfGlueAt } from "../connectors"
import {
	cellTextCode,
	type ClickArea,
	type GroupMember,
	type LayerPart,
	type LayerRole,
	type ShapeBodyKind,
	type SlideLayer,
	type SlideMediaInfo,
	type SlideRender,
	type TextPage
} from "../output"
import { LINE_FLOATS } from "../../text/displayList"
import { turnOf } from "../text/vertical"
import { RenderReport, layerEffects } from "./effects"
import { drawShape3D, readShape3D, readText3D, shiftedItem } from "./threeD"
import { drawFrame, olePicture } from "./frame"
import { SmartArtTexts } from "./smartartText"
import { ScratchWriter, colorXml, effectsXml, fillXml, geometryXml } from "./markup"
import { InkRoom, writeInk, writeInkFallback } from "./ink"
import {
	EFFECTS,
	TEXT_MARK,
	hasText,
	levelSource,
	placeholderChain,
	resolveLevels,
	resolvedBodyPr,
	resolvedXfrm,
	writeBlipFill,
	writeProperties,
	writeStyle,
	writeTextMarker,
	writeXfrm,
	type ResolveLevel
} from "./resolve"
import type { PlaceholderLevel, RenderServices, TableTextStyle, TextLayoutRequest } from "./services"
import { finishPictures } from "./pictures"
import { ListCopier } from "../../metafile/embed"
import { MetafileLimit } from "../../metafile/limits"
import { promptBody, type PlaceholderPrompts } from "./prompts"
import { renderTableSteps, type TableRenderInput } from "./table"
import { ThemeCache, levels as chainOf } from "./theme"

// A slide to its SlideRender: the background, then one layer per shape that paints (the master's and the layout's
// own shapes when showMasterSp allows, never their placeholders; then the slide's shapes), each a DrawingData in the
// shape's own box placed by its matrix (rotation in the matrix, flips in the drawing), with its text laid out by the
// text adapter into a TextPage painted once by the text painters. Work yields through `slicing` between shapes.

export const MAX_SHAPES_PER_SLIDE = DEFAULT_PRESENTATION_BUDGETS.shapesPerSlide

// Slides whose resolved elements are kept (the editor's current slide and its neighbours, the rail's window).
const SCRATCH_CACHE = 24

interface TextTarget {
	readonly owner: SlideNode
	readonly shape: ShapeNode
	readonly chain: readonly PlaceholderLevel[]
	readonly body: TextBody
	readonly bodyPr: TextBodyProps
	// A hosted body's own WordArt warp (a SmartArt drawing's); a shape's is read from its source and placeholders.
	readonly warp?: TextWarp
	// Nothing visible in it (no body, or no characters): its layer carries the text box for the editor to enter it,
	// and nothing is laid out for painting.
	readonly empty?: true
}

// The body of a shape without one (read only).
const NO_BODY: TextBody = { bodyPr: {}, paragraphs: [] }

interface Entry {
	readonly owner: SlideNode
	readonly shape: ShapeNode
	readonly role: LayerRole
	// The shape is the rendered node's own (not a level's art under it).
	readonly own: boolean
	readonly levels: readonly ResolveLevel[]
	readonly chain: readonly PlaceholderLevel[]
	// EMU; a zero box at the origin when no level has one (resolvedXfrm).
	readonly xfrm: Xfrm
	// The element's drawing is in slide coordinates (a copied fallback), not its own box.
	readonly slideSpace: boolean
}

// Layouts and masters whose art is kept (the levels under the slides of the scratch window).
const ART_CACHE = 16

interface Held<T> {
	readonly key: string
	readonly built: T
}

// What a render keeps between calls for one host: themes, the per-slide scratch documents and the layouts' and
// masters' art, each by the revisions it was built from. Most recently rendered first out last: bounded, so rendering
// every slide of a long deck keeps a window only.
interface RenderCache {
	readonly themes: ThemeCache
	readonly scratch: Map<SlideNode, Held<SlideScratch>>
	// A layout's or master's shapes that are no placeholder, as drawn on the nodes under it: built once for every slide
	// on that level, and kept across edits to those slides.
	readonly art: Map<SlideNode, Held<Scratch>>
}

// One scratch document: the resolved markup of one owner's elements, parsed once.
interface Scratch {
	readonly writer: ScratchWriter
	readonly document: XmlDocument
	readonly reader: DrawingReader
	readonly entries: readonly Entry[]
	// Per entry: its p:spTree in the scratch document, or -1 (frames).
	readonly trees: readonly number[]
	readonly texts: readonly TextTarget[]
	// Group-nested frames, by the index their placeholder element carries.
	readonly frames: readonly ShapeNode[]
	// Per entry: whether a custom geometry in it has more path commands than one shape may (refused, not drawn).
	readonly overPath: readonly boolean[]
	// The custom-geometry path commands of the entries within the per-shape budget.
	readonly commands: number
	// The ink points drawn from strokes, and the traces they are drawn as (a shape each).
	readonly inkPoints: number
	readonly inkTraces: number
}

// What a node draws, back to front: the art of each inherited level it shows (shared), then its own document, whose
// first element is the background.
interface SlideScratch {
	readonly parts: readonly Scratch[]
	readonly own: Scratch
	readonly background: number
}

const caches = new WeakMap<RenderServices, RenderCache>()

function cacheOf(services: RenderServices): RenderCache {
	let cache = caches.get(services)

	if (cache === undefined) {
		cache = { themes: new ThemeCache(services), scratch: new Map(), art: new Map() }
		caches.set(services, cache)
	}

	return cache
}

// The value held for `node` when it was built from `key`, else built now; kept as the most recent, the oldest past
// `limit` dropped.
function remembered<T>(map: Map<SlideNode, Held<T>>, node: SlideNode, key: string, limit: number, build: () => T): T {
	let held = map.get(node)

	map.delete(node)

	if (held?.key !== key) held = { key, built: build() }

	map.set(node, held)

	for (const oldest of map.keys()) {
		if (map.size <= limit) break

		map.delete(oldest)
	}

	return held.built
}

const FRAME_MARK = "foFrame"

// `own`: the shape is the rendered node's own (a layout or master rendered on its own, as the Slide Master view shows
// it, takes its shapes' own roles; drawn under a slide they are its art).
function roleOf(owner: SlideNode, shape: ShapeNode, own: boolean): LayerRole {
	if (!own && (owner.kind === "master" || owner.kind === "notesMaster" || owner.kind === "handoutMaster")) return "master"
	if (!own && owner.kind === "layout") return "layout"
	if (shape.ph !== undefined && shape.kind !== "frame") return "placeholder"

	switch (shape.kind) {
		case "pic":
			return "picture"
		case "grpSp":
			return "group"
		case "ink":
			return "ink"
		case "frame": {
			const kind = shape.frame?.kind

			return kind === "table" || kind === "chart" || kind === "smartart" || kind === "ole" || kind === "media" ? kind : "shape"
		}
		default:
			return "shape"
	}
}

// The inherited levels whose art paints on a node of `chain` (chain[0]), back to front.
function shownLevels(chain: readonly SlideNode[]): SlideNode[] {
	const out: SlideNode[] = []

	// Each inherited level shows when every level below it allows master shapes (a slide's showMasterSp hides its
	// layout's and its master's shapes; a layout's hides its master's).
	for (let k = chain.length - 1; k >= 1; k--) {
		const level = chain[k]

		if (level === undefined) continue

		let shown = true

		for (let below = 0; below < k; below++) if (chain[below]?.showMasterShapes === false) shown = false

		if (shown) out.push(level)
	}

	return out
}

// A level's shapes that paint on the nodes under it (never its placeholders).
function artShapes(level: SlideNode): ShapeNode[] {
	return level.shapes.filter(shape => shape.ph === undefined && !shape.hidden)
}

function slideXfrm(deck: Deck): Xfrm {
	return { x: 0, y: 0, cx: deck.size.cx, cy: deck.size.cy, rot: 0, flipH: false, flipV: false }
}

function writeChildren(
	writer: ScratchWriter,
	deck: Deck,
	services: RenderServices,
	owner: SlideNode,
	shapes: readonly ShapeNode[],
	texts: TextTarget[],
	frames: ShapeNode[],
	depth: number,
	editable: boolean,
	ink: InkRoom
): void {
	if (depth > 128) return

	for (const member of shapes) {
		if (member.hidden) continue

		const child = olePicture(services, member) ?? member
		const levels = resolveLevels(services, owner, child, [])
		const xfrm = child.xfrm

		if (xfrm === undefined) continue

		writeElement(writer, deck, services, owner, child, levels, [], xfrm, false, texts, frames, depth + 1, editable, ink)
	}
}

// The text body a shape holds (textSeedOf's rule: an sp's, a table's per cell; a picture, group or other frame none).
function bodyKindOf(shape: ShapeNode): ShapeBodyKind | undefined {
	if (shape.kind === "frame") return shape.frame?.kind === "table" ? "table" : undefined
	if (shape.kind !== "sp") return undefined

	return shape.ph !== undefined ? "placeholder" : shape.txBox === true ? "textBox" : "shape"
}

// Presets whose stroke is the segment between the line's two ends.
const STRAIGHT_PRESETS: ReadonlySet<string> = new Set(["line", "straightConnector1"])
// Steps a cubic or quadratic of a line's stroke is flattened into for hit testing.
const STROKE_CURVE_STEPS = 12
const strokeScratch = new DrawingList()

// Whether an entry draws as a line between two ends (a connector, or a shape whose resolved geometry, as written to
// the scratch tree, is a line preset), and for one whose stroke is not that segment (an elbow, a curve, a connector's
// own geometry) the stroke as a polyline: x y pairs in EMU of the box before its turn and flips.
function lineOf(
	entry: Entry,
	reader: DrawingReader,
	document: XmlDocument,
	tree: number,
	xfrm: Xfrm
): { readonly path?: number[] } | undefined {
	const connector = entry.shape.kind === "cxnSp"

	if (!connector && (entry.shape.kind !== "sp" || tree < 0)) return undefined

	const spPr = tree < 0 ? -1 : reader.child(document.firstChildElement(tree), D.P, "spPr")
	const preset = reader.attr(reader.child(spPr, D.A, "prstGeom"), "prst")

	if (!connector && (preset === undefined || !LINE_PRESETS.has(preset))) return undefined

	const path = strokeOf(reader, spPr, xfrm)

	return path === undefined ? {} : { path }
}

// The stroke of a line with these shape properties in a box, as lineOf gives it; undefined where it draws the segment (a
// straight preset, no geometry).
function strokeOf(reader: DrawingReader, spPr: number, xfrm: Xfrm): number[] | undefined {
	const preset = reader.attr(reader.child(spPr, D.A, "prstGeom"), "prst")

	if (spPr < 0 || (preset !== undefined ? STRAIGHT_PRESETS.has(preset) : reader.child(spPr, D.A, "custGeom") < 0)) return undefined

	return outlineStroke(shapeGeometry(reader, spPr), xfrm)
}

function outlineStroke({ program, adjust }: ReturnType<typeof shapeGeometry>, xfrm: Xfrm): number[] | undefined {
	const list = strokeScratch

	list.rewindPath(0, 0)
	emitPaths(list, program, evaluateGuides(program, xfrm.cx, xfrm.cy, adjust), xfrm.cx, xfrm.cy)

	const path: number[] = []
	const coords = list.coords
	let at = 0
	let x = 0
	let y = 0
	let startX = 0
	let startY = 0
	const to = (nx: number, ny: number): void => {
		path.push(nx * EMU_PER_PX, ny * EMU_PER_PX)
		x = nx
		y = ny
	}

	for (let k = 0; k < list.commandCount; k++) {
		const command = list.commands[k]

		if (command === PathCommand.MOVE) {
			// A new subpath: a gap in the polyline (NaN pair), then its start.
			if (path.length > 0) path.push(Number.NaN, Number.NaN)

			to(coords[at] ?? 0, coords[at + 1] ?? 0)
			startX = x
			startY = y
		} else if (command === PathCommand.LINE) to(coords[at] ?? 0, coords[at + 1] ?? 0)
		else if (command === PathCommand.CLOSE) to(startX, startY)
		else if (command === PathCommand.CUBIC || command === PathCommand.QUAD) {
			const cubic = command === PathCommand.CUBIC
			const x0 = x
			const y0 = y
			const x1 = coords[at] ?? 0
			const y1 = coords[at + 1] ?? 0
			const x2 = cubic ? (coords[at + 2] ?? 0) : 0
			const y2 = cubic ? (coords[at + 3] ?? 0) : 0
			const x3 = coords[at + (cubic ? 4 : 2)] ?? 0
			const y3 = coords[at + (cubic ? 5 : 3)] ?? 0

			for (let step = 1; step <= STROKE_CURVE_STEPS; step++) {
				const t = step / STROKE_CURVE_STEPS
				const u = 1 - t

				if (cubic) {
					to(
						u * u * u * x0 + 3 * u * u * t * x1 + 3 * u * t * t * x2 + t * t * t * x3,
						u * u * u * y0 + 3 * u * u * t * y1 + 3 * u * t * t * y2 + t * t * t * y3
					)
				} else to(u * u * x0 + 2 * u * t * x1 + t * t * x3, u * u * y0 + 2 * u * t * y1 + t * t * y3)
			}
		}

		at += PATH_COMMAND_COORDS[command ?? 0] ?? 0
	}

	list.rewindPath(0, 0)

	return path.length >= 4 ? path : undefined
}

// The connection sites of a shape drawn from a preset geometry (its resolved spPr in the scratch tree): x y pairs in
// EMU of the box before its turn and flips, a:cxnLst order. None for a line, a custom geometry or a graphic frame.
function sitesOf(entry: Entry, reader: DrawingReader, document: XmlDocument, tree: number, xfrm: Xfrm, odf: boolean): number[] | undefined {
	const kind = entry.shape.kind

	if ((kind !== "sp" && kind !== "pic") || tree < 0) return undefined

	const spPr = reader.child(document.firstChildElement(tree), D.P, "spPr")

	if (spPr < 0 || reader.child(spPr, D.A, "custGeom") >= 0) return undefined

	const preset = reader.attr(reader.child(spPr, D.A, "prstGeom"), "prst") ?? "rect"

	if (LINE_PRESETS.has(preset)) return undefined

	const { adjust } = shapeGeometry(reader, spPr)
	const sites = presetSites(preset, xfrm.cx, xfrm.cy, adjust)

	if (sites === undefined) return undefined

	const out = Array.from(sites)

	// ODF glues an end only to the middle of a side of a shape: another site is NaN (its index kept, a:cxnLst order).
	if (odf)
		for (let k = 0; k + 1 < out.length; k += 2)
			if (odfGlueAt(xfrm.cx, xfrm.cy, out[k] ?? 0, out[k + 1] ?? 0) === undefined) out[k] = out[k + 1] = Number.NaN

	return out
}

// An a:prstGeom whose preset has adjust handles (§20.1.9.1) as the outline the editor drags them on: the preset and the
// a:avLst values it overrides. Undefined for any other outline.
function presetAdjust(reader: DrawingReader, spPr: number): PresetGeometry | undefined {
	const element = reader.child(spPr, D.A, "prstGeom")

	if (element < 0) return undefined

	const preset = reader.attr(element, "prst") ?? "rect"

	if ((presetProgram(preset)?.handles.length ?? 0) === 0) return undefined

	const guides = reader
		.children(reader.child(element, D.A, "avLst"), D.A, "gd")
		.map(gd => ({ name: reader.attr(gd, "name") ?? "", formula: reader.attr(gd, "fmla") ?? "" }))
		.filter(guide => guide.name !== "" && guide.formula !== "")

	return { kind: "preset", preset, guides }
}

// The adjustable outline of a shape or connector as it resolves (its spPr in the scratch tree).
function adjustOf(entry: Entry, reader: DrawingReader, document: XmlDocument, tree: number): PresetGeometry | undefined {
	const kind = entry.shape.kind

	if ((kind !== "sp" && kind !== "cxnSp") || tree < 0) return undefined

	const spPr = reader.child(document.firstChildElement(tree), D.P, "spPr")

	return spPr < 0 ? undefined : presetAdjust(reader, spPr)
}

// One resolved element. `local`: the top-level element in its own box (offset and rotation in the layer matrix).
// `editable`: a shape of the rendered node, however deep in its groups (what the editor enters), so one with no
// visible text still gets its text box (a group member's on a layer of its own over the group's drawing).
function writeElement(
	writer: ScratchWriter,
	deck: Deck,
	services: RenderServices,
	owner: SlideNode,
	shape: ShapeNode,
	levels: readonly ResolveLevel[],
	chain: readonly PlaceholderLevel[],
	xfrm: Xfrm,
	local: boolean,
	texts: TextTarget[],
	frames: ShapeNode[],
	depth: number,
	editable: boolean,
	ink: InkRoom
): void {
	const source = levels[0]?.source
	// A shape whose source is a whole mc:AlternateContent: the branch drawn is its look, text included.
	const fallback = source !== undefined && shape.src?.format === "pptx" && source.element !== shape.src.node
	const text = (): void => {
		if (fallback) return

		const empty = shape.text === undefined || !hasText(shape)

		if (empty && (!editable || shape.kind !== "sp")) return

		const bodyPr = resolvedBodyPr(deck, owner, shape)

		texts.push({ owner, shape, chain, body: shape.text ?? NO_BODY, bodyPr, ...(empty ? { empty } : {}) })
		writeTextMarker(writer, texts.length - 1, bodyPr)
	}

	switch (shape.kind) {
		case "grpSp": {
			writer.push("<p:grpSp><p:grpSpPr>")
			writeXfrm(writer, xfrm, local)

			const fill = shape.props?.fill

			if (fill !== undefined) writer.push(fillXml(fill, () => undefined))
			else if (source !== undefined) {
				const node = source.reader.childOf(
					source.properties,
					D.A,
					new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill", "grpFill"])
				)

				if (node >= 0) writer.copy(source.reader, source.part, node)
			}

			// The group's effects (EG_EffectProperties after the fill), drawn around the whole group.
			const effects = shape.props?.effects

			if (effects !== undefined && effects.src === undefined) writer.push(effectsXml(effects))
			else if (source !== undefined) {
				const node = source.reader.childOf(source.properties, D.A, EFFECTS)

				if (node >= 0) writer.copy(source.reader, source.part, node)
			}

			writer.push("</p:grpSpPr>")
			writeChildren(writer, deck, services, owner, shape.children ?? [], texts, frames, depth, editable, ink)
			writer.push("</p:grpSp>")

			return
		}
		case "pic":
			writer.push("<p:pic>")
			writeBlipFill(writer, levels)
			writeProperties(writer, levels, xfrm, local)
			writeStyle(writer, levels)
			writer.push("</p:pic>")

			return
		case "frame":
			frames.push(shape)
			writer.push(`<p:graphicFrame ${FRAME_MARK}="${String(frames.length - 1)}"><p:xfrm>`)
			writer.push(
				`<a:off x="${String(Math.round(local ? 0 : xfrm.x))}" y="${String(Math.round(local ? 0 : xfrm.y))}"/><a:ext cx="${String(Math.round(xfrm.cx))}" cy="${String(Math.round(xfrm.cy))}"/>`
			)
			writer.push("</p:xfrm></p:graphicFrame>")

			return
		case "ink":
		case "opaque": {
			if (source === undefined) return

			const strokes = ink.drawing(services, shape, source.reader)

			if (strokes !== undefined) {
				writeInk(writer, strokes, xfrm, local)

				return
			}

			// Drawn from its source's drawable branch as written; a content part whose ink does not read, from the
			// picture of its mc:Fallback.
			if (reader(source).local(source.element) !== "contentPart") writer.copy(source.reader, source.part, source.element)
			else writeInkFallback(writer, source, shape.xfrm)

			return
		}
		default:
			writer.push("<p:sp>")
			writeProperties(writer, levels, xfrm, local)
			writeStyle(writer, levels)
			text()
			writer.push("</p:sp>")
	}
}

function reader(source: { readonly reader: DrawingReader }): DrawingReader {
	return source.reader
}

function backgroundMarkup(writer: ScratchWriter, services: RenderServices, deck: Deck, node: SlideNode): void {
	const xfrm = slideXfrm(deck)

	writer.push("<p:spTree><p:sp><p:spPr>")
	writeXfrm(writer, xfrm, true)
	writer.push('<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>')

	const level = chainOf(deck, node).find(candidate => candidate.background !== undefined)
	const background = level?.background
	let style = ""

	if (background === undefined) {
		writer.push('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>')
	} else if (background.kind === "fill") {
		const raw = level === undefined || deck.format !== "pptx" ? undefined : backgroundRaw(background)
		const src = background.src
		// Held bytes are read in the scope of the part they come from (a restored slide's is held too), and name their image as
		// it does.
		const own = src?.format === "pptx" ? src.part : ""
		const slide = raw !== undefined && level?.src?.format === "pptx" ? level.src.part : own
		const part = services.xml(own) === undefined ? slide : own
		const host = part === "" ? undefined : services.xml(part)
		const held =
			raw === undefined
				? undefined
				: parseInScope(
						raw,
						host === undefined ? new Map() : inheritedDeclarations(host, host.firstChildElement(host.documentElement()))
					)
		const document = held?.document ?? host
		const bg = held?.node ?? src?.node ?? 0
		let copied = false

		if (document !== undefined && bg > 0 && bg < document.count) {
			const sourceReader = drawingReader(document)
			const fill = sourceReader.childOf(
				sourceReader.child(bg, D.P, "bgPr"),
				D.A,
				new Set(["noFill", "solidFill", "gradFill", "blipFill", "pattFill"])
			)

			const blip = raw === undefined || fill < 0 ? -1 : sourceReader.child(fill, D.A, "blip")
			const image = blip < 0 ? undefined : sourceReader.attrNs(blip, D.R, "embed")

			if (fill >= 0 && (image === undefined || services.relationship(part, image) !== undefined))
				copied = writer.copy(sourceReader, part, fill)
		}

		if (!copied)
			writer.push(
				fillXml(background.fill, fill =>
					fill.part !== undefined
						? writer.target(fill.part)
						: fill.inserted !== undefined
							? writer.target(insertedPartName(fill.inserted))
							: undefined
				)
			)
	} else {
		style = `<p:style><a:lnRef idx="0"/><a:fillRef idx="${String(background.idx)}">${background.color === undefined ? "" : colorXml(background.color)}</a:fillRef><a:effectRef idx="0"/><a:fontRef idx="minor"/></p:style>`
	}

	writer.push(`</p:spPr>${style}</p:sp></p:spTree>`)
}

// The scratch document of `owner`'s `shapes`. `own`: the shapes of the node rendered (their placeholder chains and
// text boxes for the editor), after the node's background; else a level's art as drawn on the nodes under it, which
// depends on that level and its chain only. `inkPoints`, `inkTraces` and `commands`: the ink points, the shapes ink
// traces may be drawn as and the path commands the slide has left for it; ink past any is drawn from its fallback
// picture.
function buildScratch(
	deck: Deck,
	owner: SlideNode,
	shapes: readonly ShapeNode[],
	own: boolean,
	services: RenderServices,
	inkPoints: number,
	inkTraces: number,
	commandRoom: number,
	inkCommands?: number
): { readonly scratch: Scratch; readonly background: number } {
	const writer = new ScratchWriter(services)
	const entries: Entry[] = []
	const texts: TextTarget[] = []
	const frames: ShapeNode[] = []
	const budgets = budgetsOf(services)
	const ink = new InkRoom(inkPoints, inkCommands ?? commandRoom, inkTraces)

	if (own) backgroundMarkup(writer, services, deck, owner)

	for (const painted of shapes) {
		const shape = olePicture(services, painted) ?? painted
		const chain = own ? placeholderChain(deck, owner, shape) : []
		const levels = resolveLevels(services, owner, shape, chain)
		// Opaque markup and an ink fallback picture carry their own slide placement; ink drawn from its strokes is placed
		// by its box.
		const slideSpace =
			(shape.kind === "ink" || shape.kind === "opaque") &&
			levels[0]?.source !== undefined &&
			(shape.kind !== "ink" || ink.drawing(services, shape, levels[0].source.reader) === undefined)
		const xfrm = slideSpace ? slideXfrm(deck) : resolvedXfrm(levels)
		const entry: Entry = { owner, shape, role: roleOf(owner, painted, own), own, levels, chain, xfrm, slideSpace }

		entries.push(entry)

		if (shape.kind === "frame") continue

		writer.push("<p:spTree>")
		writeElement(writer, deck, services, owner, shape, levels, chain, xfrm, !slideSpace, texts, frames, 0, own, ink)
		writer.push("</p:spTree>")
	}

	const document = parseXml(new TextEncoder().encode(writer.finish()))
	const root = document.documentElement()
	const background = own ? document.firstChildElement(root) : -1
	const trees: number[] = []
	const overPath: boolean[] = []
	const reader = drawingReader(document)
	let tree = own ? document.nextSiblingElement(background) : document.firstChildElement(root)
	let commands = 0

	for (const entry of entries) {
		if (entry.shape.kind === "frame") {
			trees.push(-1)
			overPath.push(false)
		} else {
			const next = document.nextSiblingElement(tree)
			const most = mostPathCommands(document, reader, tree, next < 0 ? document.count : next)
			const over = most.shape > budgets.pathCommandsPerShape

			trees.push(tree)
			overPath.push(over)

			if (!over) commands += most.total

			tree = next
		}
	}

	// Over the room with ink drawn from strokes: built once more with the excess taken from the ink, which then draws
	// its fallback pictures.
	if (commands > commandRoom && ink.commands > 0 && inkCommands === undefined)
		return buildScratch(
			deck,
			owner,
			shapes,
			own,
			services,
			inkPoints,
			inkTraces,
			commandRoom,
			Math.max(0, ink.commands - (commands - commandRoom))
		)

	return {
		scratch: {
			writer,
			document,
			reader,
			entries,
			trees,
			texts,
			frames,
			overPath,
			commands,
			inkPoints: ink.points,
			inkTraces: ink.traces
		},
		background
	}
}

// What `node` draws: its inherited levels' art from the cache (rebuilt only when that level or its chain changed),
// then its own shapes. Refused past the per-slide shape and path-command budgets.
function slideScratch(
	deck: Deck,
	node: SlideNode,
	chain: readonly SlideNode[],
	services: RenderServices,
	cache: RenderCache
): SlideScratch {
	const budgets = budgetsOf(services)
	const levels = shownLevels(chain)
	const ownShapes = node.shapes.filter(shape => !shape.hidden)
	let count = ownShapes.length

	for (const level of levels) for (const shape of level.shapes) if (shape.ph === undefined && !shape.hidden) count++

	if (count > budgets.shapesPerSlide) throw new PresentationError("tooLarge", "shapes per slide")

	let inkPoints = 0
	let inkTraces = 0
	let commands = 0
	// Each level's room is what the levels behind it leave: those are fixed by the level and its chain, so its cached
	// art holds for every node under it.
	const parts = levels.map(level => {
		const part = remembered(
			cache.art,
			level,
			revisionKey(deck, chainOf(deck, level)),
			ART_CACHE,
			() =>
				buildScratch(
					deck,
					level,
					artShapes(level),
					false,
					services,
					budgets.inkPointsPerSlide - inkPoints,
					budgets.shapesPerSlide - inkTraces,
					budgets.pathCommandsPerSlide - commands
				).scratch
		)

		inkPoints += part.inkPoints
		inkTraces += part.inkTraces
		commands += part.commands

		return part
	})
	const { scratch: own, background } = buildScratch(
		deck,
		node,
		ownShapes,
		true,
		services,
		budgets.inkPointsPerSlide - inkPoints,
		budgets.shapesPerSlide - count - inkTraces,
		budgets.pathCommandsPerSlide - commands
	)

	commands += own.commands

	// Counted from the markup, before any geometry is evaluated into the display list.
	if (commands > budgets.pathCommandsPerSlide) throw new PresentationError("tooLarge", "path commands on a slide")

	parts.push(own)

	return { parts, own, background }
}

function budgetsOf(services: RenderServices): PresentationBudgets {
	return services.budgets ?? DEFAULT_PRESENTATION_BUDGETS
}

// The custom-geometry path commands (a:custGeom/a:pathLst/a:path children, §20.1.9.8) of the nodes [from, to): the
// most in one geometry, and all of them.
function mostPathCommands(
	document: XmlDocument,
	reader: DrawingReader,
	from: number,
	to: number
): { readonly shape: number; readonly total: number } {
	let shape = 0
	let total = 0

	for (let node = from; node < to; node++) {
		if (document.kinds[node] !== NodeKind.Element || !reader.is(node, D.A, "pathLst")) continue

		let commands = 0

		for (let path = document.firstChildElement(node); path >= 0; path = document.nextSiblingElement(path)) {
			for (let command = document.firstChildElement(path); command >= 0; command = document.nextSiblingElement(command)) commands++
		}

		shape = Math.max(shape, commands)
		total += commands
	}

	return { shape, total }
}

function revisionKey(deck: Deck, chain: readonly SlideNode[]): string {
	return [
		deck.revision,
		...chain.map(level => `${String(level.ref)}:${String(level.revision)}:${String(level.theme?.revision ?? "")}`)
	].join("/")
}

// What a render read, as numbers: the deck's revision and each level's node, revision and theme revision.
interface RenderStamp {
	readonly deck: number
	readonly chain: readonly SlideNode[]
	readonly revisions: readonly number[]
	readonly themes: readonly number[]
}

function stampOf(deck: Deck, chain: readonly SlideNode[]): RenderStamp {
	const revisions: number[] = []
	const themes: number[] = []

	for (const level of chain) {
		revisions.push(level.revision)
		themes.push(level.theme?.revision ?? -1)
	}

	return { deck: deck.revision, chain, revisions, themes }
}

// An edit to the deck, a level of the chain or its theme, or a level replaced or dropped since the stamp.
function stampChanged(deck: Deck, stamp: RenderStamp): boolean {
	if (deck.revision !== stamp.deck) return true

	for (let index = 0; index < stamp.chain.length; index++) {
		const level = stamp.chain[index] as SlideNode

		if (
			deck.nodes.get(level.ref) !== level ||
			level.revision !== stamp.revisions[index] ||
			(level.theme?.revision ?? -1) !== stamp.themes[index]
		) {
			return true
		}
	}

	return false
}

function emptyDrawing(width: number, height: number): DrawingData {
	const list = new DrawingList()

	list.width = width
	list.height = height

	return drawingDataOf(list)
}

// The text box of a story item: its rectangle inside the insets, turned as turnOf turns the body (vert, eaVert and
// mongolianVert by 90°, vert270 by 270°; §21.1.2.1.1 vert, §20.1.10.83).
export function textBox(
	item: readonly number[],
	x: number,
	y: number,
	w: number,
	h: number,
	body: TextBodyProps
): { readonly matrix: number[]; readonly width: number; readonly height: number } {
	const ix = x + body.insets.left
	const iy = y + body.insets.top
	const iw = Math.max(0, w - body.insets.left - body.insets.right)
	const ih = Math.max(0, h - body.insets.top - body.insets.bottom)

	const turn = turnOf(body.vertical)

	if (turn === 90) return { matrix: multiply(item, [0, 1, -1, 0, ix + iw, iy]), width: ih, height: iw }
	if (turn === 270) return { matrix: multiply(item, [0, -1, 1, 0, ix, iy + ih]), width: ih, height: iw }

	return { matrix: multiply(item, [1, 0, 0, 1, ix, iy]), width: iw, height: ih }
}

// a:bodyPr vertOverflow and horzOverflow (ECMA-376 §21.1.2.1.1): text past the text box (TextPage px) clipped at its
// edges on the axes they clip (an ellipsis cuts the lines too, as the text layout does).
function overflowClip(
	body: TextBodyProps,
	box: { readonly width: number; readonly height: number }
): readonly [number, number, number, number] | undefined {
	const vertical = body.verticalOverflow === "clip" || body.verticalOverflow === "ellipsis"
	const horizontal = body.horizontalOverflow === "clip"

	if (!vertical && !horizontal) return undefined

	return [
		horizontal ? 0 : -UNCLIPPED,
		vertical ? 0 : -UNCLIPPED,
		horizontal ? box.width : box.width + UNCLIPPED,
		vertical ? box.height : box.height + UNCLIPPED
	]
}

export interface RenderOptions {
	// The editor's view: a slide's empty placeholders carry their prompt (SlideLayer.prompt) in these strings.
	readonly prompts?: PlaceholderPrompts
	// A handout page drawn from the handout master: its slide-number fields show this page number.
	readonly pageNumber?: number
}

// Renders one slide (or a layout or master on its own). The deck's nodes for the slide, its layout, master and notes
// are parsed (parse before touch). `report` collects what was approximated or not drawn.
export async function renderSlide(
	deck: Deck,
	ref: SlideRef,
	services: RenderServices,
	slicing: Slicing,
	report: RenderReport = new RenderReport(),
	options: RenderOptions = {}
): Promise<SlideRender> {
	const clock = sliceClock(slicing)

	// An edit landing during a pause changes what was read: the render starts over on the new state. The last attempt
	// runs to its end and carries the revision it started from, so a slide edited on every pause still renders and the
	// page asks again for the newer revision.
	for (let attempt = 0; ; attempt++) {
		const render = await renderOnce(deck, ref, services, clock, report, options, attempt === MAX_RESTARTS)

		if (render !== undefined) return render
	}
}

const MAX_RESTARTS = 4

async function renderOnce(
	deck: Deck,
	ref: SlideRef,
	services: RenderServices,
	clock: SliceClock,
	report: RenderReport,
	options: RenderOptions,
	final: boolean
): Promise<SlideRender | undefined> {
	const node = deck.nodes.get(ref)

	if (node === undefined) throw new PresentationError("notFound", "slide not parsed")

	const cache = cacheOf(services)
	const chain = chainOf(deck, node)
	const key = revisionKey(deck, chain)
	// Read before any await: the render is stamped with the revision its targets were built from.
	const revision = node.revision
	const stamp = stampOf(deck, chain)
	// Every await (a slice pause, a picture's bytes, a diagram's relayout) can let an edit land. A parent change bumps
	// the child's revision, so comparing the levels read here covers a chain that changed shape.
	const stale = (): boolean => !final && stampChanged(deck, stamp)
	const scratch = remembered(cache.scratch, node, key, SCRATCH_CACHE, () => slideScratch(deck, node, chain, services, cache))
	const theme = cache.themes.of(deck, node)
	const own = scratch.own
	const images = (id: string): ReturnType<ScratchWriter["image"]> => own.writer.image(id)
	const backgroundList = new DrawingList()

	convertShapeTree({ list: backgroundList, theme, images, effects: false }, own.document, scratch.background, deck.size.cx, deck.size.cy)

	const background = (await finishPictures(backgroundList, services, report)).list

	if (stale()) return undefined

	const layers: SlideLayer[] = []
	const tally = new DrawingTally(budgetsOf(services))
	const triggers = clickTriggers(node.timing)

	tally.add(background.itemCount, background.commandCount)

	for (const part of scratch.parts) {
		for (let k = 0; k < part.entries.length; k++) {
			const entry = part.entries[k]

			if (entry === undefined) continue

			const first = layers.length

			if (part.overPath[k] === true) {
				report.refuse("custGeom:tooLarge")
				layers.push({
					...layerBase(entry, entry.shape.id),
					drawing: emptyDrawing(entry.xfrm.cx / EMU_PER_PX, entry.xfrm.cy / EMU_PER_PX),
					matrix: entryMatrix(entry)
				})
			} else {
				await renderEntry(
					deck,
					node,
					entry,
					part,
					part.trees[k] ?? -1,
					theme,
					services,
					clock,
					report,
					layers,
					// Prompts are a slide's own, and a layout's or master's on their own render (the Slide Master view).
					node.kind === "slide" || node.kind === "layout" || node.kind === "master" ? options.prompts : undefined,
					options.pageNumber,
					entry.owner === node ? triggers : NO_TRIGGERS
				)

				if (stale()) return undefined
			}

			// The slide's own shapes carry their box for the editor (every layer the entry made, overlays included).
			// One drawn in slide coordinates that has no box of its own has none here either.
			const placed = placedBox(entry)

			if (entry.owner === node && placed !== undefined) {
				const shape = entry.shape
				const body = bodyKindOf(shape)
				const line = lineOf(entry, part.reader, part.document, part.trees[k] ?? -1, entry.xfrm)
				// Only the editor's renders need the sites and the glue.
				const glue = options.prompts !== undefined
				const sites =
					glue && line === undefined
						? sitesOf(entry, part.reader, part.document, part.trees[k] ?? -1, entry.xfrm, deck.format === "odp")
						: undefined
				const route = glue && deck.format === "odp" ? ownRoute(shape) : undefined
				const adjust = glue && route === undefined ? adjustOf(entry, part.reader, part.document, part.trees[k] ?? -1) : undefined
				const members = entryMembers(entry, services, glue, glue && deck.format === "odp", part.overPath[k] === true)
				const box = {
					id: shape.id,
					xfrm: { ...placed },
					...(shape.alt === undefined ? {} : { alt: { ...shape.alt } }),
					...(shape.locks === undefined ? {} : { locks: shape.locks }),
					...(line === undefined ? {} : { line: true as const }),
					...(line?.path === undefined ? {} : { path: line.path }),
					...(route === undefined ? {} : { route }),
					...(glue && shape.kind === "cxnSp" ? { connection: shape.connection ?? {} } : {}),
					...(sites === undefined ? {} : { sites }),
					...(adjust === undefined ? {} : { adjust }),
					...(body === undefined ? {} : { body }),
					...(members === undefined ? {} : { members }),
					...(shape.ph === undefined ? {} : { placeholder: { type: shape.ph.type, idx: shape.ph.idx } })
				}

				for (let layer = first; layer < layers.length; layer++) layers[layer] = { ...(layers[layer] as SlideLayer), box }
			}

			for (let layer = first; layer < layers.length; layer++) tally.layer(layers[layer]?.drawing)

			if (clock.due) {
				await clock.pause()

				if (stale()) return undefined
			}
		}
	}

	if (stale()) return undefined

	const notes = notesParagraphs(deck, node)
	const hiddenPlaceholders = node.shapes.flatMap(shape => {
		if (!shape.hidden || shape.ph === undefined) return []

		// A locked one cannot be given a box.
		const unplaced = shape.lock === undefined && inheritLevels(deck, node, shape).levels.every(level => level.shape.xfrm === undefined)

		return [{ id: shape.id, type: shape.ph.type, idx: shape.ph.idx, ...(unplaced ? { unplaced: true as const } : {}) }]
	})
	const unplacedTypes =
		node.kind === "layout" ? unplacedByMaster(node.parent === undefined ? undefined : deck.nodes.get(node.parent)) : []

	return {
		ref,
		index: deck.slides.indexOf(ref),
		revision,
		hidden: node.hidden,
		...(node.parent === undefined ? {} : { layout: node.parent }),
		...(node.showMasterShapes ? {} : { hidesMasterShapes: true as const }),
		background: drawingDataOf(background),
		layers,
		...(hiddenPlaceholders.length === 0 ? {} : { hiddenPlaceholders }),
		...(unplacedTypes.length === 0 ? {} : { unplacedTypes }),
		notesText: notesText(deck, node),
		...(notes === undefined ? {} : { notes }),
		animated: node.timing !== undefined
	}
}

// The types a layout's Title and Footers commands make that `master` gives no box (a hidden placeholder gives its own).
function unplacedByMaster(master: SlideNode | undefined): PlaceholderType[] {
	return LAYOUT_TOGGLED_TYPES.filter(type => masterPlaceholder(master, { ph: { type, idx: 0 } })?.xfrm === undefined)
}

// The display items and path commands a slide's layers hold, refused past the per-slide budgets as each shape is
// drawn (one shape's own work is bounded by its own budgets).
class DrawingTally {
	private items = 0
	private commands = 0
	// Layers cut from one drawing share its command arrays: each is counted once.
	private last: Uint8Array | undefined
	private readonly budgets: PresentationBudgets

	constructor(budgets: PresentationBudgets) {
		this.budgets = budgets
	}

	layer(drawing: DrawingData | undefined): void {
		if (drawing === undefined) return

		const shared = drawing.commands === this.last

		this.last = drawing.commands
		this.add(drawing.itemCount, shared ? 0 : drawing.commands.length)
	}

	add(items: number, commands: number): void {
		this.items += items
		this.commands += commands

		if (this.items > this.budgets.displayItemsPerSlide) throw new PresentationError("tooLarge", "display items on a slide")
		if (this.commands > this.budgets.pathCommandsPerSlide) throw new PresentationError("tooLarge", "path commands on a slide")
	}
}

// The box an entry's shape has on the slide; undefined for one drawn in slide coordinates that has none of its own.
function placedBox(entry: Entry): Xfrm | undefined {
	return entry.slideSpace ? entry.shape.xfrm : entry.xfrm
}

// The layer matrix of an element: its offset and rotation, or none for a drawing in slide coordinates.
function entryMatrix(entry: Entry): number[] {
	const xfrm = entry.xfrm

	if (entry.slideSpace) return [...IDENTITY]
	if (xfrm.rot === 0) return [1, 0, 0, 1, xfrm.x / EMU_PER_PX, xfrm.y / EMU_PER_PX]

	return boxMatrix(xfrm.x / EMU_PER_PX, xfrm.y / EMU_PER_PX, xfrm.cx / EMU_PER_PX, xfrm.cy / EMU_PER_PX, xfrm.rot / 60000, false, false)
}

// A layer's identity: the shape it draws, named in the node that owns it (a layout's or master's shape drawn on a
// slide names that layout or master, so it never shares a ref with a slide shape of the same id). `child` names the
// group child (of entry.shape) the layer draws, with its own role and alt text (the group's actions and lock hold for
// its children unless the child has its own).
function layerBase(
	entry: Entry,
	id: number,
	child?: ShapeNode
): Pick<SlideLayer, "shape" | "role" | "alt" | "actions" | "lock" | "media" | "holds"> {
	const shape = child ?? entry.shape
	// A group drawn in parts: each part's layer carries what the whole group holds, so a group shown only through its
	// children's layers still says what flipping it would mirror.
	const holds = entryHeldRoles(entry)
	const alt = altOf(shape)
	const actions = shape.actions ?? entry.shape.actions
	const lock = shape.lock ?? entry.shape.lock

	return {
		shape: { slide: entry.owner.ref, id },
		role: child === undefined ? entry.role : roleOf(entry.owner, child, entry.own),
		...(alt === undefined ? {} : { alt }),
		...(actions === undefined ? {} : { actions }),
		...(lock === undefined ? {} : { lock }),
		...(shape.media === undefined ? {} : { media: mediaInfo(shape.media, entry.owner, shape.id) }),
		...(holds.length === 0 ? {} : { holds })
	}
}

function altOf(shape: ShapeNode): string | undefined {
	const alt = shape.alt?.decorative === true ? undefined : (shape.alt?.descr ?? shape.alt?.title)

	return alt === "" ? undefined : alt
}

const NO_TRIGGERS: ReadonlySet<number> = new Set()

// The click areas of a drawn group, or of ink drawn in slide coordinates (SlideLayer.clicks): its own under everything it
// holds, then in z order those of its members however deep, its media included, each on the layer that draws its shape,
// else the next one up, so what is drawn over a shape lies over its area too. `triggers`: the shapes a click starts
// animations on. `turn`: what places the group past its box (its 3D camera). The group's layers are layers[from..].
function placeClicks(
	entry: Entry,
	layers: SlideLayer[],
	from: number,
	triggers: ReadonlySet<number>,
	turn: readonly number[] | undefined
): void {
	const drawn: number[] = []
	// The first layer of each shape, by its place in `drawn`.
	const layerOf = new Map<number, number>()

	for (let index = from; index < layers.length; index++) {
		const layer = layers[index]

		if (layer === undefined || layer.effectsOnly === true) continue
		if (!layerOf.has(layer.shape.id)) layerOf.set(layer.shape.id, drawn.length)

		drawn.push(index)
	}

	const areaOf = (shape: ShapeNode, chain: readonly Xfrm[], own: Xfrm, shown: boolean): ClickArea | undefined => {
		// A medium's own click plays it.
		const click = shape.actions?.click?.kind === "media" ? undefined : shape.actions?.click
		const media = shape.media

		if (click === undefined && media === undefined && !triggers.has(shape.id)) return undefined

		const { x, y, cx, cy, rot } = shownThrough(chain, own)
		const width = cx / EMU_PER_PX
		const height = cy / EMU_PER_PX
		const matrix = boxMatrix(x / EMU_PER_PX, y / EMU_PER_PX, width, height, rot / 60000, false, false)
		const alt = altOf(shape)

		return {
			id: shape.id,
			...(alt === undefined ? {} : { alt }),
			...(click === undefined ? {} : { click }),
			...(media === undefined ? {} : { media: mediaInfo(media, entry.owner, shape.id) }),
			width,
			height,
			matrix: turn === undefined ? matrix : multiply(turn, matrix),
			...(shown ? { drawn: true as const } : {})
		}
	}
	const placed = placedBox(entry)
	const whole = placed === undefined ? undefined : areaOf(entry.shape, [], placed, true)
	const areas: ClickArea[][] = drawn.map(() => [])

	if (whole !== undefined) {
		const parts = drawn.map((index): LayerPart => {
			const { drawing, text } = layers[index] as SlideLayer

			return { drawing, ...(text === undefined ? {} : { text }) }
		})

		areas[0]?.push(parts.length > 1 ? { ...whole, parts } : whole)
	}

	let waiting: ClickArea[] = []
	let at = 0
	const walk = (shapes: readonly ShapeNode[], chain: readonly Xfrm[]): void => {
		if (chain.length > 128) return

		for (const shape of shapes) {
			const own = shape.xfrm

			if (shape.hidden || own === undefined) continue

			const layer = layerOf.get(shape.id) ?? -1
			const area = areaOf(shape, chain, own, layer >= at)

			if (area !== undefined) waiting.push(area)

			if (layer >= at) {
				areas[layer]?.push(...waiting)
				waiting = []
				at = layer
			}

			if (shape.children !== undefined) walk(shape.children, [...chain, own])
		}
	}

	walk(entry.shape.children ?? [], [entry.xfrm])
	areas.at(-1)?.push(...waiting)

	// One without a box takes no click: its layer's box is the slide.
	if (placed !== undefined && areas.every(clicks => clicks.length === 0)) return

	drawn.forEach((index, k) => {
		layers[index] = { ...(layers[index] as SlideLayer), clicks: areas[k] ?? [] }
	})
}

const FRAME_ROLES: ReadonlySet<LayerRole> = new Set(["table", "chart", "smartart", "ole", "media"])

// The roles of the graphic frames and media among a group's members, however deep (drawn on the group's layer or on
// their own): what flipping the group would mirror. Empty for a shape that is no group.
// Once per render's entry (a group drawn in parts asks for every part's layer; the model may change between renders).
const heldRolesOf = new WeakMap<Entry, LayerRole[]>()

function entryHeldRoles(entry: Entry): LayerRole[] {
	let roles = heldRolesOf.get(entry)

	if (roles === undefined) {
		roles = heldRoles(entry.shape)
		heldRolesOf.set(entry, roles)
	}

	return roles
}

function heldRoles(shape: ShapeNode): LayerRole[] {
	if (shape.children === undefined) return []

	const out = new Set<LayerRole>()
	const stack = [...shape.children]

	for (let member = stack.pop(); member !== undefined; member = stack.pop()) {
		if (member.media !== undefined) out.add("media")
		if (member.kind === "frame") {
			const kind = member.frame?.kind

			if (kind !== undefined && FRAME_ROLES.has(kind as LayerRole)) out.add(kind as LayerRole)
		}

		for (const inner of member.children ?? []) stack.push(inner)
	}

	return [...out]
}

// A group's shown members for the editor (SlideLayer.box.members), each placed on the slide through its groups; once
// per entry (the scratch keeps its entries per slide revision). The editor's carry the adjustable outlines too.
const membersOf = new WeakMap<Entry, readonly GroupMember[]>()
const editorMembersOf = new WeakMap<Entry, readonly GroupMember[]>()

// `editor`: members carry their adjustable outline (memberAdjust) and, unless the group is refused for its path commands
// (`overPath`), a bent line's stroke (memberStroke). `routes`: they carry an ODF connector's route of its own (ownRoute);
// those are built afresh for every render (a sent render's arrays are transferred), the rest are kept per entry.
function entryMembers(
	entry: Entry,
	services: RenderServices,
	editor: boolean,
	routes: boolean,
	overPath: boolean
): readonly GroupMember[] | undefined {
	if (entry.shape.kind !== "grpSp" || entry.shape.children === undefined) return undefined

	if (routes && holdsRoute(entry.shape.children, 0))
		return groupMembers(
			entry.owner,
			services,
			entry.shape.children,
			[entry.xfrm],
			entry.shape.lock,
			0,
			editor,
			true,
			editor && !overPath
		)

	const cache = editor ? editorMembersOf : membersOf
	let members = cache.get(entry)

	if (members === undefined) {
		members = groupMembers(
			entry.owner,
			services,
			entry.shape.children,
			[entry.xfrm],
			entry.shape.lock,
			0,
			editor,
			false,
			editor && !overPath
		)
		cache.set(entry, members)
	}

	return members
}

// Whether a connector among `shapes` (groups' members included) has a route of its own.
function holdsRoute(shapes: readonly ShapeNode[], depth: number): boolean {
	return (
		depth <= 128 &&
		shapes.some(
			shape =>
				(shape.kind === "cxnSp" && shape.props?.geometry?.kind === "custom") ||
				(shape.children !== undefined && holdsRoute(shape.children, depth + 1))
		)
	)
}

// A connector's route of its own (a custom outline), copied: a render's arrays are transferred, which would detach the
// model's.
function ownRoute(shape: ShapeNode): Geometry | undefined {
	const geometry = shape.props?.geometry

	if (shape.kind !== "cxnSp" || geometry?.kind !== "custom") return undefined

	return { ...geometry, paths: geometry.paths.map(path => ({ ...path, commands: path.commands.slice(), coords: path.coords.slice() })) }
}

// Whether a member draws as a line between two ends: a connector, or a shape whose geometry (its edit's, else its
// source's) is a line preset.
function memberLine(services: RenderServices, shape: ShapeNode): boolean {
	if (shape.kind === "cxnSp") return true
	if (shape.kind !== "sp") return false

	const geometry = shape.props?.geometry

	if (geometry !== undefined) return geometry.kind === "preset" && LINE_PRESETS.has(geometry.preset)

	const source = levelSource(services, shape)

	if (source === undefined || source.properties < 0) return false

	const preset = source.reader.attr(source.reader.child(source.properties, D.A, "prstGeom"), "prst")

	return preset !== undefined && LINE_PRESETS.has(preset)
}

// A member's adjustable outline: its edit's, else its source's.
function memberAdjust(services: RenderServices, shape: ShapeNode): PresetGeometry | undefined {
	if (shape.kind !== "sp" && shape.kind !== "cxnSp") return undefined

	const geometry = shape.props?.geometry

	if (geometry !== undefined)
		return geometry.kind === "preset" && (presetProgram(geometry.preset)?.handles.length ?? 0) > 0 ? geometry : undefined

	const source = levelSource(services, shape)

	return source === undefined || source.properties < 0 ? undefined : presetAdjust(source.reader, source.properties)
}

// The compiled outline of an edit's geometry: read from markup once for as long as the model holds it, then evaluated in
// each box it shows in.
const outlinesOf = new WeakMap<Geometry, ReturnType<typeof shapeGeometry>>()

function outlineOf(services: RenderServices, geometry: Geometry): ReturnType<typeof shapeGeometry> {
	let outline = outlinesOf.get(geometry)

	if (outline === undefined) {
		const writer = new ScratchWriter(services)

		writer.push(`<p:spPr>${geometryXml(geometry)}</p:spPr>`)

		const document = parseXml(new TextEncoder().encode(writer.finish()))

		outline = shapeGeometry(drawingReader(document), document.firstChildElement(document.documentElement()))
		outlinesOf.set(geometry, outline)
	}

	return outline
}

// A member line's stroke in the box it shows in, when it is not the segment between its ends (the box's `path`): from its
// edit's geometry, else its source's.
function memberStroke(services: RenderServices, shape: ShapeNode, shown: Xfrm): readonly number[] | undefined {
	const geometry = shape.props?.geometry

	if (geometry !== undefined)
		return geometry.kind === "preset" && STRAIGHT_PRESETS.has(geometry.preset)
			? undefined
			: outlineStroke(outlineOf(services, geometry), shown)

	const source = levelSource(services, shape)

	return source === undefined ? undefined : strokeOf(source.reader, source.properties, shown)
}

function groupMembers(
	owner: SlideNode,
	services: RenderServices,
	shapes: readonly ShapeNode[],
	chain: readonly Xfrm[],
	groupLock: ShapeNode["lock"],
	depth: number,
	editor: boolean,
	routes: boolean,
	strokes: boolean
): GroupMember[] {
	const out: GroupMember[] = []

	if (depth > 128) return out

	for (const shape of shapes) {
		const own = shape.xfrm

		if (shape.hidden || own === undefined) continue

		const body = bodyKindOf(shape)
		const lock = shape.lock ?? groupLock
		const members =
			shape.kind === "grpSp" && shape.children !== undefined
				? groupMembers(owner, services, shape.children, [...chain, own], lock, depth + 1, editor, routes, strokes)
				: undefined
		const route = routes ? ownRoute(shape) : undefined
		const adjust = editor && route === undefined ? memberAdjust(services, shape) : undefined
		const line = memberLine(services, shape)
		const xfrm = shownThrough(chain, own)
		const path = line && strokes ? memberStroke(services, shape, xfrm) : undefined

		out.push({
			id: shape.id,
			role: roleOf(owner, shape, true),
			own: { ...own },
			xfrm,
			...(shape.alt === undefined ? {} : { alt: { ...shape.alt } }),
			...(shape.locks === undefined ? {} : { locks: shape.locks }),
			...(line ? { line: true as const } : {}),
			...(path === undefined ? {} : { path }),
			...(route === undefined ? {} : { route }),
			...(adjust === undefined ? {} : { adjust }),
			...(body === undefined ? {} : { body }),
			...(lock === undefined ? {} : { lock }),
			...(shape.media === undefined ? {} : { media: mediaInfo(shape.media, owner, shape.id) }),
			...(members === undefined ? {} : { members })
		})
	}

	return out
}

// What a medium's layer plays, with its playback options from the slide's timing.
function mediaInfo(media: MediaRef, owner: SlideNode, id: number): SlideMediaInfo {
	const playback = mediaPlayback(owner.timing, id)
	const triggered = [...new Set(bookmarkTriggers(owner.timing).flatMap(trigger => (trigger.shape === id ? [trigger.bookmark] : [])))]

	return {
		kind: media.kind,
		...(media.part === undefined ? {} : { part: media.part }),
		...(media.external === undefined ? {} : { external: media.external }),
		contentType: media.contentType,
		...(media.size === undefined ? {} : { size: media.size }),
		...(Object.keys(playback).length === 0 ? {} : { playback }),
		...(media.timing === undefined ? {} : { timing: media.timing }),
		...(triggered.length === 0 ? {} : { triggered })
	}
}

// The descendant of a group with this id.
function childShape(shapes: readonly ShapeNode[] | undefined, id: number): ShapeNode | undefined {
	for (const shape of shapes ?? []) {
		if (shape.id === id) return shape

		const found = childShape(shape.children, id)

		if (found !== undefined) return found
	}

	return undefined
}

function layoutText(
	deck: Deck,
	slide: SlideNode,
	services: RenderServices,
	theme: DrawingTheme,
	target: TextTarget,
	box: { readonly width: number; readonly height: number },
	pageNumber: number | undefined,
	whole = false
): TextPage | undefined {
	const request = textRequest(deck, slide, theme, target, box, pageNumber)

	return services.layoutText?.(whole ? { ...request, ellipsis: false } : request)?.page
}

// An empty slide placeholder's prompt laid out as its own body would be (its chain, box and bodyPr).
function promptPage(
	deck: Deck,
	slide: SlideNode,
	services: RenderServices,
	theme: DrawingTheme,
	target: TextTarget,
	box: { readonly width: number; readonly height: number },
	prompts: PlaceholderPrompts | undefined,
	pageNumber: number | undefined
): TextPage | undefined {
	if (prompts === undefined || target.owner !== slide || services.layoutText === undefined) return undefined

	const body = promptBody(target.shape, target.chain, prompts)

	if (body === undefined) return undefined

	return services.layoutText({ ...textRequest(deck, slide, theme, { ...target, body }, box, pageNumber), prompt: true })?.page
}

function textRequest(
	deck: Deck,
	slide: SlideNode,
	theme: DrawingTheme,
	target: TextTarget,
	box: { readonly width: number; readonly height: number },
	pageNumber: number | undefined
): TextLayoutRequest {
	return {
		deck,
		slide,
		owner: target.owner,
		shape: target.shape,
		chain: target.chain,
		body: target.body,
		bodyPr: target.bodyPr,
		width: box.width,
		height: box.height,
		theme,
		...(pageNumber === undefined ? {} : { pageNumber })
	}
}

// A group's shown children whose own 3D shows, which is drawn flat: read from their sources (resolved elements carry no
// 3D), an edited top bevel standing for the source's a:sp3d. Frames are drawn as frames of their own.
function children3D(context: ShapeContext, services: RenderServices, shapes: readonly ShapeNode[]): number {
	let count = 0

	for (const shape of shapes) {
		if (shape.hidden || shape.kind === "frame") continue

		const source = levelSource(services, shape)
		const bevel = shape.props?.bevel
		const effectRef =
			source === undefined
				? undefined
				: styleRef(
						context,
						source.reader,
						source.reader.child(source.reader.child(source.element, D.P, "style"), D.A, "effectRef"),
						"effect"
					)

		if (
			(bevel !== undefined && bevel !== "none" && bevel.w > 0 && bevel.h > 0) ||
			(source !== undefined &&
				shows3D(
					source.reader,
					source.element,
					source.properties,
					effectRef,
					bevel === undefined ? undefined : bevel === "none" ? "none" : "sized"
				))
		)
			count++

		if (shape.children !== undefined) count += children3D(context, services, shape.children)
	}

	return count
}

async function renderEntry(
	deck: Deck,
	slide: SlideNode,
	entry: Entry,
	scratch: Scratch,
	tree: number,
	theme: DrawingTheme,
	services: RenderServices,
	slicing: Slicing,
	report: RenderReport,
	layers: SlideLayer[],
	prompts: PlaceholderPrompts | undefined,
	// A handout page's number, for the master's slide-number fields.
	pageNumber: number | undefined,
	// The shapes a click starts animations on.
	triggers: ReadonlySet<number>
): Promise<void> {
	const xfrm = entry.xfrm
	const first = layers.length
	const w = xfrm.cx / EMU_PER_PX
	const h = xfrm.cy / EMU_PER_PX
	const matrix = entryMatrix(entry)
	const drawn = new DrawingList()
	const base = layerBase(entry, entry.shape.id)
	const images = (id: string): ReturnType<ScratchWriter["image"]> => scratch.writer.image(id)

	if (entry.shape.kind === "frame") {
		const frame = entry.shape.frame

		const list = drawn

		list.width = w
		list.height = h

		if (frame?.kind === "table") {
			await renderTableLayer(
				deck,
				slide,
				entry,
				frame.table,
				list,
				theme,
				services,
				matrix,
				base,
				slicing,
				report,
				layers,
				pageNumber
			)

			return
		}

		const context: ShapeContext = { list, theme, images, effects: true, outer: matrix }
		// SmartArt text is laid out by the text adapter, as slide shapes' is.
		const texts = frame?.kind === "smartart" ? new SmartArtTexts(deck, entry.owner, entry.shape, services) : undefined
		const drew =
			frame !== undefined &&
			(await drawFrame(
				frame,
				base.shape,
				entry.shape.src?.part,
				context,
				services,
				undefined,
				xfrm.cx,
				xfrm.cy,
				slicing,
				report,
				texts
			))

		if (!drew) report.refuse(`frame:${frame?.kind ?? "missing"}`)

		// OLE previews and media posters that are metafiles, tiled fills.
		const finished = (await finishPictures(list, services, report)).list

		if (texts === undefined || texts.texts.length === 0) {
			layers.push({ ...base, drawing: drawingDataOf(finished), matrix })

			return
		}

		await layersOf({
			deck,
			slide,
			entry,
			list: finished,
			texts: story => smartArtTarget(texts, story),
			overlays: [],
			matrix,
			base,
			effects: undefined,
			theme,
			services,
			pageNumber,
			report,
			layers
		})

		return
	}

	const nested: Promise<boolean>[] = []
	const overlays: Overlay[] = []
	const context: ShapeContext = {
		list: drawn,
		theme,
		images,
		effects: true,
		outer: matrix,
		body: txBody => {
			const mark = scratch.reader.attr(txBody, TEXT_MARK)

			return mark === undefined ? undefined : Number(mark)
		},
		frame: (frameReader, node, target, frameMatrix, width, height) => {
			const index = Number(frameReader.attr(node, FRAME_MARK) ?? "-1")
			const child = scratch.frames[index]
			const frame = child?.frame

			if (child === undefined || frame === undefined) {
				report.refuse("frameInGroup:missing")

				return false
			}

			// Tables (their cell texts) and SmartArt (a shape tree of its own frame) become layers of their own over the
			// group's drawing, placed through the group.
			if (frame.kind === "table" || frame.kind === "smartart") {
				overlays.push({ shape: child, matrix: frameMatrix, width, height, at: drawn.itemCount, scope: drawn.effectScope })

				return true
			}

			nested.push(
				drawFrame(
					frame,
					base.shape,
					entry.shape.src?.part,
					{ ...context, list: target },
					services,
					frameMatrix,
					width,
					height,
					slicing,
					report
				)
			)

			return true
		}
	}
	const conversion = convertShapeTree(context, scratch.document, tree, xfrm.cx, xfrm.cy)

	await Promise.all(nested)

	// EMF/WMF pictures replaced by what they draw (the items move, so overlay positions are carried over), tiles placed.
	const expanded = await finishPictures(drawn, services, report)
	const list = expanded.list

	if (conversion.unsupported > 0) report.refuse("element", conversion.unsupported)
	if (conversion.childEffects > 0) report.approximate("group:childEffects", conversion.childEffects)

	for (const preset of conversion.approximateWarps) report.approximate(`prstTxWarp:${preset}`)

	const flatChildren = entry.shape.children === undefined ? 0 : children3D(context, services, entry.shape.children)

	if (flatChildren > 0) report.approximate("group:child3d", flatChildren)

	const element = scratch.document.firstChildElement(tree)
	// A shape that draws no fill or line: PowerPoint draws its effects (its first outer shadow too, which no item
	// carries) on its text. Only a p:sp is judged: a picture always draws, and a group's items are its children's.
	const sp = element >= 0 && scratch.document.localName(element) === "sp"
	let carried = !sp
	let painted = !sp

	for (let item = 0; sp && item < list.itemCount && !carried; item++) {
		if (list.itemInt(item, ItemInt.SHADOW) >= 0) carried = true
		if (list.kind(item) !== ItemKind.TEXT) painted = true
	}

	const effects = element < 0 ? undefined : layerEffects(context, scratch.reader, element, report, carried)
	// 3D is never copied into the resolved element: read from the nearest level that has it, else the style's.
	const solid =
		element < 0 || entry.slideSpace
			? undefined
			: readShape3D(
					entry.levels,
					styleRef(
						context,
						scratch.reader,
						scratch.reader.child(scratch.reader.child(element, D.P, "style"), D.A, "effectRef"),
						"effect"
					),
					theme,
					w,
					h,
					xfrm.rot / 60000,
					report
				)
	// Faces and the text cut come from the drawing before its metafile pictures expanded: a picture's 3D is its frame's.
	const inserted =
		solid === undefined
			? []
			: drawShape3D(list, solid, report, expanded.starts === undefined ? undefined : { list: drawn, starts: expanded.starts })
	const placed = solid?.projection === undefined ? matrix : multiply(matrix, solid.projection)
	// The text turns with the shape unless a:flatTx keeps it facing the viewer, then by its own a:bodyPr camera.
	const textFlat = solid?.flatText === true ? matrix : placed
	const textTurn = element < 0 || entry.slideSpace ? undefined : readText3D(entry.levels, w, h, report)
	const textBase = textTurn === undefined ? textFlat : multiply(textFlat, textTurn)

	await layersOf({
		deck,
		slide,
		entry,
		list,
		texts: story => scratch.texts[story],
		overlays: overlays.map(overlay => ({ at: shiftedItem(expanded.starts?.[overlay.at] ?? overlay.at, inserted), overlay })),
		matrix: placed,
		...(textBase === placed ? {} : { textBase }),
		base,
		effects,
		effectsOnText: !painted,
		theme,
		services,
		pageNumber,
		report,
		layers,
		prompts,
		overlay: overlay => renderOverlay(deck, slide, entry, overlay, placed, theme, services, images, slicing, report, layers, pageNumber)
	})

	if (entry.shape.children !== undefined || (entry.slideSpace && (base.actions?.click !== undefined || triggers.has(entry.shape.id))))
		placeClicks(entry, layers, first, triggers, placed === matrix ? undefined : multiply(placed, invert(matrixOf(matrix)) ?? IDENTITY))
}

interface Overlay {
	readonly shape: ShapeNode
	readonly matrix: readonly number[]
	readonly width: number
	readonly height: number
	// The item the overlay stacks before (the drawing up to there is under it).
	readonly at: number
	// The innermost nested element effects it is drawn in (an index of the drawing's elementEffects), or -1.
	readonly scope: number
}

// What an overlay drew: its drawing, placed into its group's drawing space by `matrix`.
interface OverlayDrawing {
	readonly list: DrawingList
	readonly matrix: readonly number[]
}

// Where a layer is cut from an entry's drawing: after an item, a text page under the overlay (a table or SmartArt frame)
// that follows the same item. A total order: two overlays at one item compare equal and keep their spTree order (the
// sort is stable).
export function cutOrder(
	a: { readonly at: number; readonly overlay?: unknown },
	b: { readonly at: number; readonly overlay?: unknown }
): number {
	return a.at - b.at || Number(a.overlay !== undefined) - Number(b.overlay !== undefined)
}

// A drawing as layers, cut at every story text (laid out by the text adapter) and every overlay, so each paints in its
// shape's own z position: a child's text right after that child's drawing, under the next sibling (spTree order).
async function layersOf(input: {
	readonly deck: Deck
	readonly slide: SlideNode
	readonly entry: Entry
	readonly list: DrawingList
	readonly texts: (story: number) => TextTarget | undefined
	readonly overlays: readonly { readonly at: number; readonly overlay: Overlay }[]
	readonly matrix: number[]
	// What text boxes are placed through when not `matrix` (a:flatTx: text that keeps facing the viewer).
	readonly textBase?: readonly number[]
	readonly base: ReturnType<typeof layerBase>
	readonly effects: SlideLayer["effects"]
	readonly effectsOnText?: boolean
	readonly theme: DrawingTheme
	readonly services: RenderServices
	readonly pageNumber: number | undefined
	readonly report: RenderReport
	readonly layers: SlideLayer[]
	// The slide's empty placeholders get their prompt laid out (the editor's view).
	readonly prompts?: PlaceholderPrompts | undefined
	readonly overlay?: (overlay: Overlay) => Promise<OverlayDrawing | undefined>
}): Promise<void> {
	const { deck, slide, entry, list, matrix, base, effects, theme, services, pageNumber, report, layers } = input
	const drawing = drawingDataOf(list)
	const cuts: { readonly at: number; readonly text?: number; readonly overlay?: Overlay; readonly index?: number }[] = []

	for (let item = 0; item < list.itemCount; item++) {
		if (list.kind(item) !== ItemKind.TEXT) continue

		const text = list.texts[list.itemInt(item, ItemInt.REF)]

		if (text?.kind === "story" && input.texts(text.story) !== undefined) cuts.push({ at: item + 1, text: item })
	}

	input.overlays.forEach((overlay, index) => cuts.push({ ...overlay, index }))
	cuts.sort(cutOrder)

	// Every cut stays at its place in the shape tree. Effects a cut falls inside (a group's own, a nested element's) are
	// cast once from all their items, and the overlays they hold, by a layer of their own under them; the pieces draw
	// without them.
	const split =
		cuts.length === 0
			? undefined
			: castEffects(drawing, list.elementEffects, cuts, entry.shape.children === undefined ? undefined : effects, input.overlays)
	const pieces = split?.pieces ?? drawing
	const casts = split?.casts ?? []
	// Split (a cut inside its drawing, or an overlay it holds), a group's effects that change its content (inner shadow,
	// soft edge, blur) go on every piece and every overlay, whether or not it has outer effects.
	const pieceEffects = split?.split === true ? effects?.filter(effect => !isOuterEffect(effect)) : undefined
	// What each overlay drew, for the casts that hold it.
	const shown: (OverlayDrawing | undefined)[] = []
	// Casts that hold overlays, completed once those are drawn: their layer's index.
	const pending: { readonly index: number; readonly cast: Cast }[] = []
	const chains = new Map<number, readonly number[]>()
	let cast = 0
	let start = 0
	let first = true
	// The layers of the entry's own shape.
	const ownLayers: number[] = []
	// The entry's own effects go on its first drawing layer, past any overlay stacked before it.
	let effectsLeft = effects !== undefined && split?.split !== true
	const segment = (
		end: number,
		id: number
	): Pick<SlideLayer, "shape" | "role" | "alt" | "actions" | "lock" | "media"> & Pick<SlideLayer, "drawing"> => {
		// The entry's own base only for its own layers: a group child's text layer is the child's.
		const piece = id === entry.shape.id ? base : layerBase(entry, id, childShape(entry.shape.children, id))
		const part = start === 0 && end === list.itemCount ? pieces : drawingSlice(pieces, start, end)

		start = end

		return { ...piece, drawing: part }
	}
	const push = (layer: SlideLayer): void => {
		if (layer.shape.id === entry.shape.id) ownLayers.push(layers.length)

		layers.push(
			effectsLeft && effects !== undefined
				? { ...layer, effects, ...(input.effectsOnText === true ? { effectsOnText: true as const } : {}) }
				: pieceEffects !== undefined && pieceEffects.length > 0 && layer.drawing.itemCount > 0
					? { ...layer, effects: pieceEffects }
					: layer
		)
		first = false
		effectsLeft = false
	}
	// A cast's layer: the entry's, with nothing of its own to show, select or act on.
	const castLayer = (next: Cast): void => {
		const own = layerBase(entry, entry.shape.id)

		if (next.overlays.length > 0) pending.push({ index: layers.length, cast: next })

		layers.push({
			shape: own.shape,
			role: own.role,
			...(own.lock === undefined ? {} : { lock: own.lock }),
			...(own.holds === undefined ? {} : { holds: own.holds }),
			drawing: castDrawing(drawing, next),
			matrix,
			effectsOnly: true
		})
	}
	// The casts that open before item `until` (one opening at a cut goes over what the cut stacks, unless it holds the
	// overlay the cut stacks: `overlay`), each after the items before it.
	const castBefore = (until: number, overlay = false): void => {
		for (
			let next = casts[cast];
			next !== undefined && (next.at < until || (overlay && next.lead && next.at === until));
			next = casts[++cast]
		) {
			if (next.at > start) push({ ...segment(next.at, entry.shape.id), matrix })

			castLayer(next)
		}
	}
	// The content-changing effects an overlay's layers draw with: the split group's, then those of the nested elements
	// it is drawn in, outermost first.
	const overlayEffects = (overlay: Overlay): ShapeEffect[] => {
		const out: ShapeEffect[] = [...(pieceEffects ?? [])]

		for (const at of effectChain(list.elementEffects, overlay.scope, chains))
			for (const effect of list.elementEffects[at]?.effects ?? []) if (!isOuterEffect(effect)) out.push(effect)

		return out
	}

	// A group's own cast goes under everything it holds, an overlay stacked first too.
	if (split?.own !== undefined) castLayer(split.own)

	for (const cut of cuts) {
		castBefore(cut.at, cut.overlay !== undefined)

		if (cut.text !== undefined) {
			const item = cut.text
			const story = list.texts[list.itemInt(item, ItemInt.REF)]
			const target = story?.kind === "story" ? input.texts(story.story) : undefined

			if (target === undefined) continue

			const itemMatrix = [ItemFloat.A, ItemFloat.B, ItemFloat.C, ItemFloat.D, ItemFloat.E, ItemFloat.F].map(field =>
				list.itemFloat(item, field)
			)
			const box = textBox(
				itemMatrix,
				list.itemFloat(item, ItemFloat.X),
				list.itemFloat(item, ItemFloat.Y),
				list.itemFloat(item, ItemFloat.WIDTH),
				list.itemFloat(item, ItemFloat.HEIGHT),
				target.bodyPr
			)
			// A warp fits every line to the shape: a warped body is laid out whole (vertOverflow ellipsis cuts nothing),
			// and cut after all when its warp does not fit.
			const declared = target.empty === true ? undefined : declaredWarp(services, target)
			const whole = declared !== undefined && turnOf(target.bodyPr.vertical) === 0 && target.bodyPr.verticalOverflow === "ellipsis"
			let page = target.empty === true ? undefined : layoutText(deck, slide, services, theme, target, box, pageNumber, whole)
			const warp = page === undefined || declared === undefined ? undefined : warpOf(target, declared, box, page, report)

			if (whole && warp === undefined) page = layoutText(deck, slide, services, theme, target, box, pageNumber)

			// The text adapter still hears of an empty body (the editor's text context is read from it); nothing paints.
			if (target.empty === true) services.layoutText?.(textRequest(deck, slide, theme, target, box, pageNumber))

			const prompt =
				target.empty === true ? promptPage(deck, slide, services, theme, target, box, input.prompts, pageNumber) : undefined

			// A warped body is fitted to its shape: its overflow is never clipped.
			const textClip = warp === undefined ? overflowClip(target.bodyPr, box) : undefined

			push({
				...segment(Math.max(start, cut.at), target.shape.id),
				...(page === undefined ? {} : { text: page }),
				...(prompt === undefined ? {} : { prompt }),
				...(textClip === undefined ? {} : { textClip }),
				matrix,
				textMatrix:
					warp === undefined
						? multiply(input.textBase ?? matrix, box.matrix)
						: multiply(multiply(input.textBase ?? matrix, box.matrix), warp)
			})

			continue
		}

		const overlay = cut.overlay

		if (overlay === undefined || input.overlay === undefined) continue
		if (cut.at > start) push({ ...segment(cut.at, entry.shape.id), matrix })

		const from = layers.length

		const drew = await input.overlay(overlay)

		if (cut.index !== undefined) shown[cut.index] = drew

		first = false

		const extra = overlayEffects(overlay)

		for (let index = from; extra.length > 0 && index < layers.length; index++) {
			const layer = layers[index]

			if (layer !== undefined && layer.effectsOnly !== true && layer.drawing.itemCount > 0)
				layers[index] = { ...layer, effects: [...(layer.effects ?? []), ...extra] }
		}
	}

	castBefore(Infinity)

	if (start < list.itemCount || first) push({ ...segment(list.itemCount, entry.shape.id), matrix })

	// Drawn on several layers, the entry is described and clicked once: on the first without a text of its own (a
	// description is told in place of a text), else on the first.
	const speaks = ownLayers.find(index => layers[index]?.text === undefined) ?? ownLayers[0]

	for (const index of ownLayers) {
		if (index !== speaks) layers[index] = unspoken(layers[index] as SlideLayer)
	}

	// The overlays a cast holds are drawn after its layer: their drawings join its own now.
	for (const { index, cast: held } of pending) {
		const layer = layers[index]
		const joined = layer === undefined ? undefined : castWithOverlays(list, held, input.overlays, shown)

		if (layer !== undefined && joined !== undefined) layers[index] = { ...layer, drawing: joined }
	}
}

// A further layer of a shape: without the description and the actions another layer of it has.
function unspoken<T extends { readonly alt?: string; readonly actions?: SlideLayer["actions"] }>(layer: T): Omit<T, "alt" | "actions"> {
	const { alt: _alt, actions: _actions, ...rest } = layer

	return rest
}

// The body's WordArt warp (drawingml/warp.ts): a hosted body's own, else the one its shape or nearest placeholder
// writes; undefined for none.
function declaredWarp(services: RenderServices, target: TextTarget): TextWarp | undefined {
	return target.warp ?? shapeWarp(services, target)
}

// The affine fit of a body's warp in text page px. Sideways text keeps its turn and is not warped.
function warpOf(
	target: TextTarget,
	warp: TextWarp,
	box: { readonly width: number; readonly height: number },
	page: TextPage,
	report: RenderReport
): readonly number[] | undefined {
	if (turnOf(target.bodyPr.vertical) !== 0) {
		report.approximate("prstTxWarp:vertical")

		return undefined
	}

	const fit = fitTextWarp(warp, page.page, 0, page.page.lineCount, listedStyles(page.styles), box.width, box.height)

	if (fit === undefined || fit.approximate) report.approximate(`prstTxWarp:${warp.preset}`)

	return fit?.matrix
}

// The warp the shape or its nearest placeholder writes in its p:txBody.
function shapeWarp(services: RenderServices, target: TextTarget): TextWarp | undefined {
	for (const shape of [target.shape, ...target.chain.map(level => level.shape)]) {
		const source = levelSource(services, shape)
		const txBody = source === undefined ? -1 : source.reader.child(source.element, D.P, "txBody")
		const warp = txBody < 0 || source === undefined ? undefined : readTextWarp(source.reader, txBody)

		if (warp !== undefined) return warp
	}

	return undefined
}

function smartArtTarget(texts: SmartArtTexts, story: number): TextTarget | undefined {
	const text = texts.texts[story]

	return text === undefined ? undefined : { ...text, chain: [] }
}

// A table or SmartArt frame inside a group, as layers of its own placed through the group; what it drew (its layers'
// drawing), undefined for nothing.
async function renderOverlay(
	deck: Deck,
	slide: SlideNode,
	entry: Entry,
	overlay: { readonly shape: ShapeNode; readonly matrix: readonly number[]; readonly width: number; readonly height: number },
	matrix: readonly number[],
	theme: DrawingTheme,
	services: RenderServices,
	images: (id: string) => ReturnType<ScratchWriter["image"]>,
	slicing: Slicing,
	report: RenderReport,
	layers: SlideLayer[],
	pageNumber: number | undefined
): Promise<OverlayDrawing | undefined> {
	const frame = overlay.shape.frame
	// Drawn at the frame's own size, scaled into the box the group's child space gives it.
	const cx = overlay.shape.xfrm?.cx ?? overlay.width
	const cy = overlay.shape.xfrm?.cy ?? overlay.height
	// In the group's drawing space; every layer it makes is placed by `placed`.
	const within = multiply(overlay.matrix, [cx > 0 ? overlay.width / cx : 1, 0, 0, cy > 0 ? overlay.height / cy : 1, 0, 0])
	const placed = multiply(matrix, within)
	const own = new DrawingList()
	// A frame without a description takes its group's, unless it is marked decorative.
	const alt = altOf(overlay.shape) ?? (overlay.shape.alt?.decorative === true ? undefined : altOf(entry.shape))
	const overlayBase: ReturnType<typeof layerBase> = {
		...layerBase(entry, overlay.shape.id, overlay.shape),
		role: frame?.kind === "table" ? "table" : "smartart",
		...(alt === undefined ? {} : { alt })
	}

	own.width = cx / EMU_PER_PX
	own.height = cy / EMU_PER_PX

	if (frame?.kind === "table") {
		await renderTableLayer(
			deck,
			slide,
			{ ...entry, shape: overlay.shape },
			frame.table,
			own,
			theme,
			services,
			placed,
			overlayBase,
			slicing,
			report,
			layers,
			pageNumber
		)

		return { list: own, matrix: within }
	}

	if (frame !== undefined) {
		const texts = frame.kind === "smartart" ? new SmartArtTexts(deck, entry.owner, overlay.shape, services) : undefined
		const drew = await drawFrame(
			frame,
			overlayBase.shape,
			entry.shape.src?.part,
			{ list: own, theme, images, effects: true, outer: placed },
			services,
			undefined,
			cx,
			cy,
			slicing,
			report,
			texts
		)

		if (!drew) return undefined

		const finished = (await finishPictures(own, services, report)).list

		if (texts === undefined || texts.texts.length === 0) {
			layers.push({ ...overlayBase, drawing: drawingDataOf(finished), matrix: placed })

			return { list: finished, matrix: within }
		}

		await layersOf({
			deck,
			slide,
			entry: { ...entry, role: "smartart", shape: overlay.shape },
			list: finished,
			texts: story => smartArtTarget(texts, story),
			overlays: [],
			matrix: placed,
			base: overlayBase,
			effects: undefined,
			theme,
			services,
			pageNumber,
			report,
			layers
		})

		return { list: finished, matrix: within }
	}

	return undefined
}

// A layer casting an element's outer effects across cuts (effectsOnly): from items [start, end) and the overlays
// (indices of layersOf's overlays, ascending) it holds. `at`: the item it opens at; `lead`: one of its overlays stacks
// at `at`, so it goes under that overlay. `entry`: its element's elementEffects index, -1 for the entry's own.
interface Cast {
	readonly at: number
	readonly lead: boolean
	readonly entry: number
	readonly start: number
	readonly end: number
	readonly effects: ElementEffects
	readonly overlays: readonly number[]
}

// Effects a cut falls inside, each cast once from every item, and every overlay, it is cast from by a layer of its own
// (effectsOnly) under them: `own`, the entry's outer effects (a group's, §19.3.1.22 grpSp) when the group is `split`
// (a cut falls inside its drawing, or it holds an overlay); `casts`, in the order they open, every nested element's
// outer effects when a cut falls inside its items or it holds an overlay. `pieces`: the drawing the layers between the
// cuts are cut from, those elements keeping only their other effects. `entries`: the drawing's nested element effects,
// those no item is drawn in too. Undefined when nothing is split.
function castEffects(
	data: DrawingData,
	entries: readonly ElementEffects[],
	cuts: readonly { readonly at: number }[],
	effects: SlideLayer["effects"],
	overlays: readonly { readonly at: number; readonly overlay: Overlay }[]
): { readonly split: boolean; readonly own?: Cast; readonly casts: readonly Cast[]; readonly pieces: DrawingData } | undefined {
	// Whether a cut falls strictly inside items [start, end): cuts ascend, so the first past `start` decides.
	const inside = (start: number, end: number): boolean => {
		let low = 0
		let high = cuts.length

		while (low < high) {
			const middle = (low + high) >>> 1

			if ((cuts[middle]?.at ?? 0) <= start) low = middle + 1
			else high = middle
		}

		return (cuts[low]?.at ?? end) < end
	}
	const split = effects !== undefined && (overlays.length > 0 || inside(0, data.itemCount))
	const outer = split ? (effects?.filter(isOuterEffect) ?? []) : []
	const own: Cast | undefined =
		outer.length > 0
			? {
					at: 0,
					lead: true,
					entry: -1,
					start: 0,
					end: data.itemCount,
					effects: { effects: outer, parent: -1, x: 0, y: 0, width: data.width, height: data.height },
					overlays: overlays.map((_, index) => index)
				}
			: undefined
	// Per nested element casting outer effects, the overlays drawn in it.
	const held = new Map<number, number[]>()
	const chains = new Map<number, readonly number[]>()

	overlays.forEach(({ overlay }, index) => {
		for (const at of effectChain(entries, overlay.scope, chains)) {
			if (!(entries[at]?.effects.some(isOuterEffect) ?? false)) continue

			const members = held.get(at)

			if (members === undefined) held.set(at, [index])
			else members.push(index)
		}
	})

	const casts: Cast[] = []
	const opened = new Set<number>()
	const open = (index: number, entry: ElementEffects, start: number, end: number, members: readonly number[]): void => {
		let first = Infinity

		for (const member of members) first = Math.min(first, overlays[member]?.at ?? Infinity)

		const lead = start >= end || first <= start

		opened.add(index)
		casts.push({
			at: lead ? first : start,
			lead,
			entry: index,
			start,
			end,
			effects: { ...entry, effects: entry.effects.filter(isOuterEffect), parent: -1 },
			overlays: members
		})
	}
	const known = data.elementEffects ?? []
	let kept: ElementEffects[] | undefined

	for (const run of data.itemEffects === undefined ? [] : paintedEffectRuns(data)) {
		const entry = known[run.entry]

		if (entry === undefined || !entry.effects.some(isOuterEffect)) continue

		// An element's overlays go with the first of its runs.
		const members = opened.has(run.entry) ? [] : (held.get(run.entry) ?? [])

		if (members.length === 0 && !inside(run.start, run.end)) continue

		open(run.entry, entry, run.start, run.end, members)
		kept ??= [...known]
		kept[run.entry] = { ...entry, effects: entry.effects.filter(effect => !isOuterEffect(effect)) }
	}

	// An element that draws nothing but overlays.
	for (const [index, members] of held) {
		const entry = entries[index]

		if (!opened.has(index) && entry !== undefined) open(index, entry, 0, 0, members)
	}

	// Ascending by where they open; at one item, those under an overlay first, then the outer element first.
	casts.sort((a, b) => a.at - b.at || Number(b.lead) - Number(a.lead) || a.entry - b.entry)

	if (!split && casts.length === 0) return undefined

	return {
		split,
		...(own === undefined ? {} : { own }),
		casts,
		pieces: kept === undefined ? data : { ...data, elementEffects: kept }
	}
}

// A cast's items as one element casting its effects (a layer's effectsOnly drawing): without the items' own shadows
// or their elements' effects, which the pieces draw. A cast over the whole drawing shares its item arrays.
function castDrawing(data: DrawingData, cast: Cast): DrawingData {
	const { start, end } = cast
	const whole = start === 0 && end === data.itemCount

	return {
		...data,
		itemCount: end - start,
		itemFloats: whole ? data.itemFloats : data.itemFloats.slice(start * ITEM_FLOATS, end * ITEM_FLOATS),
		itemInts: whole ? data.itemInts : data.itemInts.slice(start * ITEM_INTS, end * ITEM_INTS),
		...(data.itemClips === undefined ? {} : { itemClips: whole ? data.itemClips : data.itemClips.slice(start, end) }),
		shadows: [],
		elementEffects: [cast.effects],
		itemEffects: new Int32Array(end - start)
	}
}

// A cast's drawing with the overlays it holds (what each drew, placed into the group's drawing space), each among the
// items in its place; undefined when the drawings exceed what a drawing holds (the cast keeps its items only).
function castWithOverlays(
	list: DrawingList,
	cast: Cast,
	overlays: readonly { readonly at: number }[],
	shown: readonly (OverlayDrawing | undefined)[]
): DrawingData | undefined {
	const out = new DrawingList()

	out.width = list.width
	out.height = list.height
	out.effectScope = out.addElementEffects(cast.effects)

	try {
		const host = cast.end > cast.start ? new ListCopier(out, list, IDENTITY, -1) : undefined
		let item = cast.start
		const copyTo = (end: number): void => {
			for (; item < end; item++) host?.copy(item)
		}

		for (const member of cast.overlays) {
			const drew = shown[member]

			copyTo(Math.min(Math.max(overlays[member]?.at ?? item, item), cast.end))

			if (drew === undefined || drew.list.itemCount === 0) continue

			const copier = new ListCopier(out, drew.list, drew.matrix, -1)

			for (let k = 0; k < drew.list.itemCount; k++) copier.copy(k)
		}

		copyTo(cast.end)
	} catch (error) {
		if (error instanceof MetafileLimit) return undefined

		throw error
	}

	return { ...drawingDataOf(out), shadows: [] }
}

// Items [start, end) of a drawing: its own item arrays (their clips and nested elements' effects), the shared path,
// paint, image, clip and effects tables.
function drawingSlice(data: DrawingData, start: number, end: number): DrawingData {
	return {
		...data,
		itemCount: end - start,
		itemFloats: data.itemFloats.slice(start * ITEM_FLOATS, end * ITEM_FLOATS),
		itemInts: data.itemInts.slice(start * ITEM_INTS, end * ITEM_INTS),
		...(data.itemClips === undefined ? {} : { itemClips: data.itemClips.slice(start, end) }),
		...(data.itemEffects === undefined ? {} : { itemEffects: data.itemEffects.slice(start, end) })
	}
}

async function renderTableLayer(
	deck: Deck,
	slide: SlideNode,
	entry: Entry,
	table: TableRenderInput["table"],
	list: DrawingList,
	theme: DrawingTheme,
	services: RenderServices,
	matrix: readonly number[],
	base: ReturnType<typeof layerBase>,
	slicing: Slicing,
	report: RenderReport,
	layers: SlideLayer[],
	pageNumber: number | undefined
): Promise<void> {
	const clock = sliceClock(slicing)
	const part = table.src?.format === "pptx" ? table.src.part : entry.shape.src?.part
	const stylesPart = tableStylesPart(services)
	const stylesDocument = stylesPart === undefined ? undefined : services.xml(stylesPart)
	const context = { list, theme, images: () => undefined, effects: false, outer: matrix }
	const request = (
		cellText: TextBody,
		width: number,
		height: number,
		cell: { row: number; column: number; style: TableTextStyle | undefined },
		bodyPr: TextBodyProps = CELL_BODY
	) =>
		services.layoutText?.({
			deck,
			slide,
			owner: entry.owner,
			shape: entry.shape,
			chain: [],
			body: cellText,
			bodyPr: { ...bodyPr },
			width,
			height,
			theme,
			cell,
			...(pageNumber === undefined ? {} : { pageNumber })
		})
	const heights = new Map<string, number>()
	// A table is cut into steps (one per cell), so a large or hostile one never holds the thread past a slice.
	const steps = renderTableSteps({
		table,
		context,
		services,
		part,
		tableStyles: stylesDocument === undefined || stylesPart === undefined ? undefined : { document: stylesDocument, part: stylesPart },
		// An empty cell still holds its paragraph mark's line: a row never shrinks below it (as PowerPoint and LibreOffice
		// lay a table out).
		// A turned cell's lines run down (or up) the cell: wrapped at its row's height, they grow the row by the longest
		// (unwrapped where the row stores no height).
		textHeight: (cell, row, column, width, style, vert, length) => {
			const turned = turnedCellBody(vert)

			if (turned !== undefined) {
				const measured = request(cell.text, length, 0, { row, column, style }, length > 0 ? turned : { ...turned, wrap: false })

				return measured === undefined ? 0 : longestLine(measured.page)
			}

			const result = request(cell.text, width, 0, { row, column, style })
			const height = result?.height ?? 0

			heights.set(`${String(row)}:${String(column)}`, height)

			return height
		}
	})
	const rendered = await runSliced(steps, clock)

	if (rendered.refused !== undefined) report.refuse("table:tooLarge")

	const areas = new Int32Array(rendered.cells.length * 4)
	const textBoxes = new Float64Array(rendered.cells.length * 4)
	const margins = new Float64Array(rendered.cells.length * 4)
	const cellText = new Uint8Array(rendered.cells.length)

	rendered.cells.forEach((cell, k) => {
		areas.set([cell.row, cell.column, cell.rowSpan, cell.columnSpan], k * 4)
		margins.set([cell.marL, cell.marT, cell.marR, cell.marB], k * 4)
		cellText[k] = cellTextCode(cell.anchor, cell.vert)
		textBoxes.set(
			[
				cell.x + cell.marL,
				cell.y + cell.marT,
				Math.max(0, cell.width - cell.marL - cell.marR),
				Math.max(0, cell.height - cell.marT - cell.marB)
			],
			k * 4
		)
	})
	layers.push({
		...base,
		drawing: drawingDataOf(list),
		matrix,
		table: {
			columnEdges: rendered.columnEdges,
			rowEdges: rendered.rowEdges,
			areas,
			textBoxes,
			margins,
			cellText,
			...(table.styleId === undefined ? {} : { styleId: table.styleId }),
			flags: { ...table.flags }
		}
	})

	const cellBase = unspoken(base)

	for (const cell of rendered.cells) {
		if (clock.due) await clock.pause()

		const turned = turnedCellBody(cell.vert)
		const hasText = bodyHasText(cell.cell.text)

		if (turned !== undefined) {
			// Laid out in the turned inner box (textBox swaps its sides), anchored across the cell. An empty one still gets
			// its box, so the editor types into it turned. The rows grew to its longest line, so it wraps where it measured.
			const insets = { left: cell.marL, top: cell.marT, right: cell.marR, bottom: cell.marB }
			const box = textBox(IDENTITY, cell.x, cell.y, cell.width, cell.height, { ...turned, insets })
			const where = { row: cell.row, column: cell.column, style: cell.textStyle }
			const result = request(cell.cell.text, box.width, box.height, where, turned)

			if (result === undefined) continue

			const spare = box.height - result.height
			const offset = Math.max(0, cell.anchor === "ctr" ? spare / 2 : cell.anchor === "b" ? spare : 0)

			layers.push({
				...cellBase,
				drawing: emptyDrawing(0, 0),
				...(hasText ? { text: result.page } : {}),
				matrix,
				textMatrix: multiply(matrix, multiply(box.matrix, [1, 0, 0, 1, 0, offset])),
				cell: [cell.row, cell.column]
			})

			continue
		}

		if (!hasText) continue
		// Stacked WordArt (wordArtVert, wordArtVertRtl) is drawn horizontally.
		if (cell.vert !== undefined && cell.vert !== "horz") report.approximate("tableCell:vert")

		const width = Math.max(0, cell.width - cell.marL - cell.marR)
		const available = Math.max(0, cell.height - cell.marT - cell.marB)
		const result = request(cell.cell.text, width, available, { row: cell.row, column: cell.column, style: cell.textStyle })

		if (result === undefined) continue

		const used = heights.get(`${String(cell.row)}:${String(cell.column)}`) ?? result.height
		const offset = cell.anchor === "ctr" ? (available - used) / 2 : cell.anchor === "b" ? available - used : 0

		layers.push({
			...cellBase,
			drawing: emptyDrawing(0, 0),
			text: result.page,
			matrix,
			textMatrix: multiply(matrix, [1, 0, 0, 1, cell.x + cell.marL, cell.y + cell.marT + Math.max(0, offset)]),
			cell: [cell.row, cell.column]
		})
	}
}

// Cell text is laid out at the cell's box with no insets of its own (the margins are the cell's).
const CELL_BODY: TextBodyProps = {
	insets: { left: 0, top: 0, right: 0, bottom: 0 },
	anchor: "t",
	anchorCenter: false,
	vertical: "horz",
	wrap: true,
	rotation: 0,
	upright: false,
	columns: 1,
	columnSpacing: 0,
	autofit: "none",
	fontScale: 1,
	lineSpacingReduction: 0
}

// A cell body turned by its tcPr@vert (§21.1.3.17; the values turnOf turns); undefined for horizontal and stacked text.
function turnedCellBody(vert: string | undefined): TextBodyProps | undefined {
	switch (vert) {
		case "vert":
		case "vert270":
		case "eaVert":
		case "mongolianVert":
			return { ...CELL_BODY, vertical: vert }
		default:
			return undefined
	}
}

// The longest line of a laid-out page along its lines (px).
function longestLine(page: TextPage): number {
	const lines = page.page.lineFloats
	let longest = 0

	for (let line = 0; line < page.page.lineCount; line++) {
		const x = lines[line * LINE_FLOATS + 3] ?? 0
		const width = lines[line * LINE_FLOATS + 4] ?? 0

		longest = Math.max(longest, width, x + width)
	}

	return longest
}

// The tableStyles part (the presentation's relationship of that type), else its usual name.
function tableStylesPart(services: RenderServices): string | undefined {
	const part = services.tableStylesPart ?? "/ppt/tableStyles.xml"

	return services.xml(part) === undefined ? undefined : part
}
