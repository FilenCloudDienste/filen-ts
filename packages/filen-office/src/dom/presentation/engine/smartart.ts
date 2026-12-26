import { partKey } from "../../../core/opc/index"
import { diagramDataAsItWas } from "../../../core/presentation/edit/apply/smartart"
import { drawingDataOf } from "../../../core/drawingml/data"
import { DrawingList, IDENTITY } from "../../../core/drawingml/displayList"
import { D, EMU_PER_PX, drawingReader } from "../../../core/drawingml/reader"
import { convertSmartArt } from "../../../core/drawingml/smartart"
import type { DeckChanges } from "../../../core/presentation/edit/apply"
import { findShape } from "../../../core/presentation/edit/changes"
import { isRawPart, type CarriedRelationship, type SmartArtDefRef } from "../../../core/presentation/edit/ops"
import { insertedImage, insertedImageWritten } from "../../../core/presentation/edit/apply/picture"
import { insertedPartId } from "../../../core/presentation/inserted"
import { cachedDrawing, cacheHasShapes } from "../../../core/presentation/render/frame"
import {
	PresentationError,
	type Deck,
	type FrameRef,
	type ShapeNode,
	type ShapeRef,
	type SlideNode,
	type SlideRef
} from "../../../core/presentation/model"
import type { SlideRender } from "../../../core/presentation/output"
import type { RenderServices, SmartArtRenderer } from "../../../core/presentation/render/services"
import { ThemeCache } from "../../../core/presentation/render/theme"
import { themeOf } from "../../../core/presentation/theme"
import { sliceClock, type Slicing } from "../../../core/slicing"
import { pointText, SmartArtError, type DataModel, type DataPoint } from "../../../core/smartart/data"
import { diagramInfo, drawingKey, rememberDrawing, type SmartArtInfo } from "../../../core/smartart/edit"
import { isPendingImageId, PART_IMAGE_ID, type EmittedDiagram } from "../../../core/smartart/emit"
import { smartArtColorsDef, smartArtLayoutDef, smartArtStyleDef } from "../../../core/smartart/gallery/defs"
import {
	SMARTART_PREVIEW_BOX as PREVIEW_BOX,
	SMARTART_PREVIEW_MAX_WIDTH as PREVIEW_MAX_WIDTH,
	SMARTART_PREVIEW_MIN_WIDTH as PREVIEW_MIN_WIDTH,
	smartArtLayout
} from "../../../core/smartart/gallery/index"
import type { TextMeasurer } from "../../../core/smartart/interp"
import { AVERAGE_MEASURER, layoutAndEmit, type DiagramSources } from "../../../core/smartart/relayout"
import { diagramShapesMarkup } from "../../../core/smartart/toShapes"
import { encodeUtf8 } from "../../../core/xml/utf8"
import { escapeText } from "../../../core/xml/entities"
import { parseXml, type XmlDocument } from "../../../core/xml/index"
import type { EngineSession, SmartArtCapability } from "../engine"
import type { SmartArtShapes } from "../protocol"
import { presentationRealm } from "../services"
import { rasterizeSlide } from "../thumbs"
import { sessionEdits } from "./edit"
import { pptxParts } from "./open/pptx"
import { holdSlide } from "./residency"
import { partExtension, releasedMediaBytes } from "../../../core/pptx/write/parts"

// The SmartArt engine in the presentation worker: a diagram without a usable drawing cache is laid out from its
// data and its definitions (core/smartart) and drawn as the drawing PowerPoint would cache (emit.ts); the editor
// relays a diagram out through the same path, and the gallery and the switch-layout menu get previews of a layout
// laid out over sample text. The renderer's host (the view) registers what the engine reads through
// (smartArtRenderer): the parts it has parsed and a measurer over the slide text adapter. Relayouts are kept per
// session by slide revision, frame size and parts (MAX_CACHED, least recently used out).

export interface SmartArtHost {
	readonly services: RenderServices
	// A measurer over the slide text adapter with `slide`'s theme fonts, asking for the faces `texts` need; absent,
	// text is measured by average advances.
	measurer?(slide: SlideNode, texts: readonly (string | DataPoint)[]): TextMeasurer
	// Changes when faces the measurer reads have been loaded since (a relayout measured without them is redone).
	fontGeneration?(): number
	// Grows with every face a measurer asked for that is not loaded yet.
	unprepared?(): number
	// Parses `ref` where it was let go of (residency.ts) and reads what a render of it reads ahead: the relationships
	// `services` resolves its diagrams' pictures through. Absent, slides are read as the deck holds them.
	prepare?(ref: SlideRef, slicing: Slicing): Promise<void>
}

const MAX_CACHED = 64
const MAX_SAMPLE = 64
const MAX_GROUP_DEPTH = 128

const hosts = new WeakMap<EngineSession, SmartArtHost>()
const caches = new WeakMap<EngineSession, Map<string, EmittedDiagram>>()

function refusal(error: unknown): PresentationError {
	if (error instanceof PresentationError) return error
	if (error instanceof SmartArtError) return new PresentationError(error.reason, error.message)

	return new PresentationError("malformed", error instanceof Error ? error.message : "smartart")
}

// Lays a diagram out in a w × h EMU frame and emits its drawing; refuses (PresentationError) past the SmartArt
// budgets or on malformed parts.
export function relayoutDiagram(
	sources: DiagramSources,
	box: { readonly w: number; readonly h: number },
	measurerFor: (model: DataModel) => TextMeasurer
): EmittedDiagram {
	try {
		return layoutAndEmit(sources, box, measurerFor)
	} catch (error) {
		throw refusal(error)
	}
}

function frameOf(deck: Deck, target: ShapeRef): { shape: ShapeNode; frame: Extract<FrameRef, { kind: "smartart" }> } {
	const slide = deck.nodes.get(target.slide)
	const shape = slide === undefined ? undefined : findShape(slide.shapes, target.id)?.shape
	const frame = shape?.frame

	if (shape === undefined || frame?.kind !== "smartart") throw new PresentationError("notFound", "smartart frame")

	return { shape, frame }
}

// `run` over a slide kept parsed until it is done, prepared first even where it is parsed: an outline or a find parses
// a slide let go of again without what was read ahead for it. One the deck no longer has is not read back from its part.
async function withSlide<T>(session: EngineSession, ref: SlideRef, slicing: Slicing, run: () => Promise<T>): Promise<T> {
	const { deck } = session
	const release = holdSlide(session, ref)

	try {
		if (deck.nodes.has(ref) || deck.slides.includes(ref)) await hosts.get(session)?.prepare?.(ref, slicing)

		return await run()
	} finally {
		release()
	}
}

// The prompt boxes of each diagram as last laid out (slide:id → the data part it was laid out from and its boxes).
interface Laid {
	readonly data: string
	readonly boxes: EmittedDiagram["prompts"]
	readonly pictures: EmittedDiagram["pictures"]
}

const prompts = new WeakMap<EngineSession, Map<string, Laid>>()

function promptsOf(session: EngineSession): Map<string, Laid> {
	let held = prompts.get(session)

	if (held === undefined) {
		const created = new Map<string, Laid>()

		prompts.set(session, created)
		session.onClose(() => created.clear())
		held = created
	}

	return held
}

function sessionCache(session: EngineSession): Map<string, EmittedDiagram> {
	let cache = caches.get(session)

	if (cache === undefined) {
		const created = new Map<string, EmittedDiagram>()

		caches.set(session, created)
		session.onClose(() => created.clear())
		cache = created
	}

	return cache
}

// The points that hold text: the measurer asks for the faces their runs use (bold, italic, their own typeface).
function texts(model: DataModel): DataPoint[] {
	const out: DataPoint[] = []

	for (const point of model.points.values()) if (pointText(point) !== "") out.push(point)

	return out
}

async function relayoutTarget(
	session: EngineSession,
	host: SmartArtHost,
	target: ShapeRef,
	frame: Extract<FrameRef, { kind: "smartart" }>,
	box: { readonly w: number; readonly h: number },
	slicing: Slicing
): Promise<EmittedDiagram> {
	const slide = session.deck.nodes.get(target.slide)

	if (slide === undefined) throw new PresentationError("notFound", "slide")

	// The theme the measurer reads fonts through (slideFonts): a theme edit or swap relays the diagram out, however the
	// slide's own revision moves.
	const theme = themeOf(session.deck.nodes, slide)
	const key = [
		target.slide,
		target.id,
		slide.revision,
		theme?.part ?? "",
		theme?.revision ?? 0,
		host.fontGeneration?.() ?? 0,
		Math.round(box.w),
		Math.round(box.h),
		frame.data,
		frame.layout,
		frame.style,
		frame.colors
	].join("\u0000")
	const cache = sessionCache(session)
	const known = cache.get(key)
	// The drawing the writer saves for an edited diagram is the one laid out here (core/smartart/edit.ts).
	const remember = (emitted: EmittedDiagram): void => {
		const data = host.services.xml(frame.data)

		promptsOf(session).set(`${String(target.slide)}:${String(target.id)}`, {
			data: frame.data,
			boxes: emitted.prompts,
			pictures: emitted.pictures
		})

		if (data !== undefined) rememberDrawing(data, drawingKey(frame.layout, frame.style, frame.colors, box.w, box.h), emitted.drawingXml)
	}

	if (known !== undefined) {
		cache.delete(key)
		cache.set(key, known)
		remember(known)

		return known
	}

	const clock = sliceClock(slicing)

	if (clock.due) await clock.pause()

	const services = host.services
	const data = services.xml(frame.data)
	const layout = services.xml(frame.layout)

	if (data === undefined || layout === undefined) throw new PresentationError("notFound", "smartart parts")

	const unprepared = host.unprepared?.()
	const emitted = relayoutDiagram({ data, layout, style: services.xml(frame.style), colors: services.xml(frame.colors) }, box, model =>
		host.measurer === undefined ? AVERAGE_MEASURER : host.measurer(slide, texts(model))
	)

	// One measured without a face it needs is laid out again by whoever asks next, which then asks for the face too.
	if (host.unprepared?.() === unprepared) cache.set(key, emitted)

	remember(emitted)

	if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string)

	return emitted
}

// The renderer's SmartArt engine for a session, over its host; registers the host for the session's relayouts and
// previews.
export function smartArtRenderer(session: EngineSession, host: SmartArtHost): SmartArtRenderer {
	hosts.set(session, host)

	return {
		async relayout(target, frame, slicing) {
			const xfrm = findShape(session.deck.nodes.get(target.slide)?.shapes ?? [], target.id)?.shape.xfrm

			if (xfrm === undefined || !(xfrm.cx > 0 && xfrm.cy > 0)) return undefined

			try {
				return await relayoutTarget(session, host, target, frame, { w: xfrm.cx, h: xfrm.cy }, slicing)
			} catch (error) {
				// The renderer reports the diagram as undrawn; aborts go on up.
				if (error instanceof PresentationError && error.reason === "aborted") throw error

				return undefined
			}
		}
	}
}

function hostOf(session: EngineSession): SmartArtHost {
	const host = hosts.get(session)

	if (host === undefined) throw new PresentationError("notFound", "smartart host: no slide has been rendered")

	return host
}

type DefinitionKind = "layout" | "style" | "colors"

const ROOTS: Readonly<Record<DefinitionKind, string>> = { layout: "layoutDef", style: "styleDef", colors: "colorsDef" }

function partOf(frame: Extract<FrameRef, { kind: "smartart" }>, kind: DefinitionKind): string {
	return kind === "layout" ? frame.layout : kind === "style" ? frame.style : frame.colors
}

function* frames(shapes: readonly ShapeNode[], depth: number): Generator<Extract<FrameRef, { kind: "smartart" }>> {
	if (depth > MAX_GROUP_DEPTH) return

	for (const shape of shapes) {
		if (shape.frame?.kind === "smartart") yield shape.frame
		if (shape.children !== undefined) yield* frames(shape.children, depth + 1)
	}
}

// A definition by uniqueId: our gallery's, or one a diagram of the deck embeds (the file's own definitions serve
// that file only).
async function definition(
	session: EngineSession,
	host: SmartArtHost,
	kind: DefinitionKind,
	ref: SmartArtDefRef | undefined
): Promise<XmlDocument | undefined> {
	if (ref === undefined) return undefined

	if (ref.source === "gallery") {
		const text =
			kind === "layout"
				? smartArtLayoutDef(ref.uniqueId)
				: kind === "style"
					? smartArtStyleDef(ref.uniqueId)
					: smartArtColorsDef(ref.uniqueId)

		return text === undefined ? undefined : parseXml(new TextEncoder().encode(text))
	}

	for (const [part, partKind] of definitionParts(session)) {
		if (partKind !== kind) continue

		const document = host.services.xml(part) ?? (await diagramPart(session, part))

		if (document === undefined) continue

		const reader = drawingReader(document)
		const element = document.documentElement()

		if (reader.is(element, D.Dgm, ROOTS[kind]) && reader.attr(element, "uniqueId") === ref.uniqueId) return document
	}

	return undefined
}

// A data model of sample nodes, each at its level under the nearest shallower one before it.
export function sampleData(sample: readonly { readonly level: number; readonly text: string }[]): XmlDocument {
	let points = '<dgm:pt modelId="0" type="doc"><dgm:prSet/><dgm:spPr/></dgm:pt>'
	let cxns = ""
	const parents: string[] = ["0"]
	const order = new Map<string, number>()

	sample.slice(0, MAX_SAMPLE).forEach((item, i) => {
		const id = `n${i}`
		const level = Math.max(1, Math.min(parents.length, Math.floor(item.level) || 1))
		const parent = parents[level - 1] as string
		const ord = order.get(parent) ?? 0

		order.set(parent, ord + 1)
		parents.length = level
		parents.push(id)
		points +=
			`<dgm:pt modelId="${id}"><dgm:prSet/><dgm:spPr/><dgm:t><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>${escapeText(item.text)}</a:t></a:r></a:p></dgm:t></dgm:pt>` +
			`<dgm:pt modelId="p${i}" type="parTrans" cxnId="c${i}"/><dgm:pt modelId="s${i}" type="sibTrans" cxnId="c${i}"/>`
		cxns += `<dgm:cxn modelId="c${i}" srcId="${parent}" destId="${id}" srcOrd="${ord}" destOrd="0" parTransId="p${i}" sibTransId="s${i}"/>`
	})

	return parseXml(
		new TextEncoder().encode(
			`<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><dgm:ptLst>${points}</dgm:ptLst><dgm:cxnLst>${cxns}</dgm:cxnLst></dgm:dataModel>`
		)
	)
}

const EMPTY_SAMPLE = [1, 1, 1].map(level => ({ level, text: "" }))

const KIND_OF_TYPE: ReadonlyMap<string, DefinitionKind> = new Map([
	["application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml", "layout"],
	["application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml", "style"],
	["application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml", "colors"]
])

// The deck's own definitions by part name: those the parsed slides' diagrams name (an op's held ones with them), then
// every layout, style and colours part of the package, whether the slide naming it is parsed or not.
function definitionParts(session: EngineSession): Map<string, DefinitionKind> {
	const parts = pptxParts(session.deck)
	const named = new Map<string, DefinitionKind>()

	for (const node of session.deck.nodes.values())
		for (const each of frames(node.shapes, 0))
			for (const kind of ["layout", "style", "colors"] as const) named.set(partOf(each, kind), kind)

	for (const entry of parts?.opc.entries() ?? []) {
		const kind = KIND_OF_TYPE.get(parts?.contentTypes.typeOf(entry.name) ?? "")

		if (kind !== undefined) named.set(`/${entry.name}`, kind)
	}

	named.delete("")

	return named
}

// A diagram part read once into the package's documents (an op's prepare reads the same way), or one an op held.
export async function diagramPart(session: EngineSession, part: string): Promise<XmlDocument | undefined> {
	const parts = pptxParts(session.deck)

	if (parts === undefined || part === "") return undefined

	const held = parts.document(part)

	if (held !== undefined || isRawPart(part)) return held
	if (!parts.opc.has(part)) return restoredPart(session, part)
	if ((parts.opc.entry(part)?.uncompressedSize ?? 0) > parts.budgets.xmlPartBytes) throw new PresentationError("tooLarge", part)

	const document = await parts.opc.xml(part)

	parts.adopt(part, document)

	return document
}

// A diagram part of a slide or a frame an undo restored after a save left its parts out: the bytes its delete held (the
// edit session's, which ops read too) or the save did, adopted into the package's documents once.
export function restoredPart(session: EngineSession, part: string): XmlDocument | undefined {
	const parts = pptxParts(session.deck)

	if (parts === undefined) return undefined

	const key = partKey(part)

	for (const node of session.deck.nodes.values()) {
		const src = node.src

		if (src?.format !== "pptx" || !isRawPart(src.part)) continue

		const held = sessionEdits(session)
			.rawParts(src.part)
			?.find(each => partKey(each.name) === key)

		if (held === undefined) continue
		if (held.bytes.length > parts.budgets.xmlPartBytes) throw new PresentationError("tooLarge", part)

		const document = parseXml(held.bytes)

		parts.adopt(part, document)

		return document
	}

	const released = releasedMediaBytes(session.deck, part)

	if (released === undefined) return undefined
	if (released.bytes.length > parts.budgets.xmlPartBytes) throw new PresentationError("tooLarge", part)

	const document = parseXml(released.bytes)

	parts.adopt(part, document)

	return document
}

// Edited diagrams (a frame whose data an op holds) laid out before a save's snapshot, so the writer saves the drawing
// the renderer draws even for a slide never shown since the edit (Replace All). One the renderer has not registered
// for, or that does not lay out, is saved without a drawing: the consumer lays it out.
export async function layoutEditedDiagrams(session: EngineSession, changes: DeckChanges, slicing: Slicing): Promise<void> {
	const host = hosts.get(session)

	if (host === undefined) return

	for (const [part, change] of changes.parts) {
		const node = [...session.deck.nodes.values()].find(each => each.part === part)

		if (node === undefined) continue

		for (const id of change.shapes.keys()) {
			const shape = findShape(node.shapes, id)?.shape
			const frame = shape?.frame

			if (frame?.kind !== "smartart" || !isRawPart(frame.data) || shape?.xfrm === undefined) continue
			// Data as it was (an undo's after a save, a copy's) is written as it is, with the drawing it names (no layout).
			if (diagramDataAsItWas(session.deck, frame.data)) continue
			if (!(shape.xfrm.cx > 0 && shape.xfrm.cy > 0)) continue

			try {
				await relayoutTarget(session, host, { slide: node.ref, id }, frame, { w: shape.xfrm.cx, h: shape.xfrm.cy }, slicing)
			} catch (error) {
				if (error instanceof PresentationError && error.reason === "aborted") throw error
			}
		}
	}
}

// The text pane's outline of a diagram and the deck's own definitions.
// Without a slice clock (a caller outside a call) the layout runs to its end.
const UNSLICED: Slicing = { pause: () => Promise.resolve(), sliceMs: Number.POSITIVE_INFINITY, now: () => 0 }

function diagramInfoOf(session: EngineSession, target: ShapeRef, slicing: Slicing = UNSLICED): Promise<SmartArtInfo> {
	return withSlide(session, target.slide, slicing, () => diagramInfoHeld(session, target, slicing))
}

async function diagramInfoHeld(session: EngineSession, target: ShapeRef, slicing: Slicing): Promise<SmartArtInfo> {
	const { shape, frame } = frameOf(session.deck, target)
	const data = await diagramPart(session, frame.data)

	if (data === undefined) throw new PresentationError("notFound", "smartart data")

	const definitions: { kind: DefinitionKind; document: XmlDocument }[] = []

	for (const [part, kind] of definitionParts(session)) {
		const document = await diagramPart(session, part)

		if (document !== undefined) definitions.push({ kind, document })
	}

	try {
		const info = diagramInfo(data, definitions)

		if ("kind" in info) throw new PresentationError(info.reason, info.detail ?? "smartart data")

		let laid = promptsOf(session).get(`${String(target.slide)}:${String(target.id)}`)

		// A diagram drawn from its saved drawing (or laid out from older data): laid out now, for an empty node's prompt
		// or a picture placeholder.
		const host = hosts.get(session)
		const layoutDocument = host?.services.xml(frame.layout)
		const xfrm = shape.xfrm

		if (
			(laid === undefined || laid.data !== frame.data) &&
			host !== undefined &&
			xfrm !== undefined &&
			xfrm.cx > 0 &&
			xfrm.cy > 0 &&
			(info.nodes.some(node => node.text === "") || (layoutDocument !== undefined && hasPicturePlaceholders(layoutDocument)))
		) {
			await relayoutTarget(session, host, target, frame, { w: xfrm.cx, h: xfrm.cy }, slicing)
			laid = promptsOf(session).get(`${String(target.slide)}:${String(target.id)}`)
		}

		return laid === undefined || laid.data !== frame.data
			? info
			: {
					...info,
					prompts: laid.boxes.map(box => ({ x: box.x, y: box.y, w: box.w, h: box.h })),
					pictures: laid.pictures.map(each => ({
						x: each.box.x,
						y: each.box.y,
						w: each.box.w,
						h: each.box.h,
						node: each.node,
						placeholder: each.placeholder,
						filled: each.filled
					}))
				}
	} catch (error) {
		throw refusal(error)
	}
}

// Whether a layout definition has a picture placeholder (a dgm:shape with blipPhldr).
function hasPicturePlaceholders(layout: XmlDocument): boolean {
	const reader = drawingReader(layout)

	for (let node = 1; node < layout.count; node++)
		if (reader.is(node, D.Dgm, "shape") && reader.bool(node, "blipPhldr", false)) return true

	return false
}

const IMAGE_RELATIONSHIP = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/image"

// Convert to Shapes: the drawing the diagram is drawn from (the cache beside it, else its layout, as the renderer
// draws it) as one group of shapes in the frame's place; its pictures go with it (a package part by name, an inserted
// image no save stored by its bytes). Only a diagram on the slide itself (a drawing inside a group is not placed).
function diagramShapesOf(
	session: EngineSession,
	target: ShapeRef,
	names: { readonly group: string; readonly shape: string },
	slicing: Slicing = UNSLICED
): Promise<SmartArtShapes> {
	return withSlide(session, target.slide, slicing, () => diagramShapesHeld(session, target, names, slicing))
}

async function diagramShapesHeld(
	session: EngineSession,
	target: ShapeRef,
	names: { readonly group: string; readonly shape: string },
	slicing: Slicing
): Promise<SmartArtShapes> {
	const host = hostOf(session)
	// What was read ahead for the slide, also once a save has moved the session onto its file.
	const services = host.services
	const deck = session.deck
	const slide = deck.nodes.get(target.slide)
	const { shape, frame } = frameOf(deck, target)
	const xfrm = shape.xfrm

	if (slide === undefined || !slide.shapes.includes(shape)) throw new PresentationError("unsupported", "a diagram inside a group")
	if (xfrm === undefined || !(xfrm.cx > 0 && xfrm.cy > 0)) throw new PresentationError("unsupported", "a diagram without a box")

	const cached = frame.drawing ?? cachedDrawing(services, frame.data, slide.part)
	let drawing = cached === undefined ? undefined : await diagramPart(session, cached)
	let source = cached

	if (drawing !== undefined && !cacheHasShapes(drawing)) drawing = undefined

	if (drawing === undefined) {
		const emitted = await relayoutTarget(session, host, target, frame, { w: xfrm.cx, h: xfrm.cy }, slicing)

		drawing = parseXml(encodeUtf8(emitted.drawingXml))
		source = frame.data
	}

	const relationships: CarriedRelationship[] = []
	const carried = (part: string | undefined, id: string): Omit<CarriedRelationship, "id"> | undefined => {
		if (isPendingImageId(id)) {
			if (id.startsWith(PART_IMAGE_ID))
				return { type: IMAGE_RELATIONSHIP, target: id.slice(PART_IMAGE_ID.length).replace(/^\//u, "") }

			const inserted = insertedPartId(id)

			if (inserted === undefined) return undefined

			const image = insertedImage(deck, inserted)

			if (image !== undefined)
				return {
					type: IMAGE_RELATIONSHIP,
					target: `ppt/media/image${partExtension(image.contentType) ?? ".bin"}`,
					bytes: image.bytes,
					contentType: image.contentType
				}

			const written = insertedImageWritten(deck, inserted)

			return written === undefined ? undefined : { type: IMAGE_RELATIONSHIP, target: written.part.replace(/^\//u, "") }
		}

		const relationship = part === undefined ? undefined : services.relationship(part, id)

		if (relationship === undefined) return undefined
		if (relationship.external) return { type: relationship.type ?? IMAGE_RELATIONSHIP, target: relationship.target, external: true }

		return { type: relationship.type ?? IMAGE_RELATIONSHIP, target: relationship.target.replace(/^\//u, "") }
	}
	// The ids of one part's relationships as the ids the pasted markup carries them by (each carried once).
	const mapper = (part: string | undefined): ((id: string) => string | undefined) => {
		const ids = new Map<string, string | undefined>()

		return id => {
			if (ids.has(id)) return ids.get(id)

			const made = carried(part, id)
			const mapped = made === undefined ? undefined : `rIdShape${String(relationships.length + 1)}`

			if (made !== undefined && mapped !== undefined) relationships.push({ id: mapped, ...made })

			ids.set(id, mapped)

			return mapped
		}
	}
	const relationship = mapper(source)
	// The renderer draws the data model's background and outline under the diagram's shapes.
	const data = await diagramPart(session, frame.data)
	const markup = diagramShapesMarkup(drawing, {
		frame: xfrm,
		groupName: names.group,
		shapeName: n => `${names.shape} ${String(n)}`,
		relationship,
		...(data === undefined ? {} : { backdrop: { data, relationship: source === frame.data ? relationship : mapper(frame.data) } })
	})

	if (markup === undefined) throw new PresentationError("unsupported", "a diagram without shapes")

	return { shape: { raw: encodeUtf8(markup) }, relationships }
}

// The slide a preview takes its theme from: the first, whichever slides are parsed (another may have another theme); a
// deck without slides, its first master.
async function themedNode(session: EngineSession, slicing: Slicing): Promise<SlideNode | undefined> {
	const ref = session.deck.slides[0] ?? session.deck.masters[0]

	if (ref === undefined) return undefined

	return session.deck.nodes.get(ref) ?? (await withSlide(session, ref, slicing, () => Promise.resolve(session.deck.nodes.get(ref))))
}

export const smartartCapability: SmartArtCapability = {
	async preview(session, layoutRef, options, slicing) {
		const realm = presentationRealm()

		if (realm === undefined) throw new PresentationError("notImplemented", "smartart previews need a canvas realm")

		const width = Math.round(options.widthPx)

		if (!(width >= PREVIEW_MIN_WIDTH && width <= PREVIEW_MAX_WIDTH)) throw new PresentationError("tooLarge", "smartart preview width")

		const host = hostOf(session)
		const layout = await definition(session, host, "layout", layoutRef)

		if (layout === undefined) throw new PresentationError("notFound", "smartart layout")

		const entry = layoutRef.source === "gallery" ? smartArtLayout(layoutRef.uniqueId) : undefined
		const sample = options.sample !== undefined ? options.sample.map(text => ({ level: 1, text })) : (entry?.sample ?? EMPTY_SAMPLE)
		const style = await definition(session, host, "style", options.style)
		const colors = await definition(session, host, "colors", options.colors)
		const clock = sliceClock(slicing)

		if (clock.due) await clock.pause()

		// Read last: no await between it and the layout and theme read through it.
		const themed = await themedNode(session, slicing)
		const deck = session.deck

		if (themed === undefined) throw new PresentationError("notFound", "a slide to take the theme from")

		const emitted = relayoutDiagram(
			{
				data: sampleData(sample),
				layout,
				style,
				colors
			},
			PREVIEW_BOX,
			model => (host.measurer === undefined ? AVERAGE_MEASURER : host.measurer(themed, texts(model)))
		)
		const list = new DrawingList()
		const theme = new ThemeCache(host.services).of(deck, themed)

		list.width = PREVIEW_BOX.w / EMU_PER_PX
		list.height = PREVIEW_BOX.h / EMU_PER_PX

		convertSmartArt(
			{ list, theme, images: () => undefined, effects: true },
			parseXml(new TextEncoder().encode(emitted.drawingXml)),
			PREVIEW_BOX.w,
			PREVIEW_BOX.h
		)

		const background = new DrawingList()

		background.width = list.width
		background.height = list.height

		const render: SlideRender = {
			ref: themed.ref,
			index: 0,
			revision: 0,
			hidden: false,
			background: drawingDataOf(background),
			layers: [{ shape: { slide: themed.ref, id: 0 }, drawing: drawingDataOf(list), matrix: [...IDENTITY], role: "smartart" }],
			notesText: "",
			animated: false
		}
		const raster = await rasterizeSlide(render, {
			canvas: realm.canvas,
			size: { cx: PREVIEW_BOX.w, cy: PREVIEW_BOX.h },
			widthPx: width,
			read: () => Promise.resolve(null)
		})

		if (raster === undefined) throw new PresentationError("tooLarge", "smartart preview canvas")

		return raster.bitmap
	},
	info: (session, target) => diagramInfoOf(session, target),
	shapes: (session, target, names) => diagramShapesOf(session, target, names),
	smartArtPreview: (context, layout, options) => smartartCapability.preview(context.session, layout, options, context.slicing),
	smartArtInfo: (context, target) => diagramInfoOf(context.session, target, context.slicing),
	smartArtShapes: (context, target, names) => diagramShapesOf(context.session, target, names, context.slicing)
}
