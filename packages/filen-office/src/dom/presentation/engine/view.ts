import { insertedPartId } from "../../../core/presentation/inserted"
import { heldOdpMedia } from "../../../core/odp/write/save"
import { heldRelationships, releasedMediaBytes, releasedMediaRelationship } from "../../../core/pptx/write/parts"
import { scriptForLanguage } from "../../../core/docx/theme/index"
import { FontManager, logEmbeddedFontFailures, type FontRequest } from "../../../core/fonts/index"
import {
	parseRelationships,
	partKey,
	Relationships,
	relationshipsPartName,
	ZipError,
	type Relationship,
	type Slicing,
	type ZipEntry
} from "../../../core/opc/index"
import { imageWithinBudget } from "../../../core/opc/mediaPolicy"
import type { PresentationBudgets } from "../../../core/presentation/budget"
import { insertedImage, insertedImageWritten } from "../../../core/presentation/edit/apply/picture"
import { chartDocument, chartRelationshipOwner } from "../../../core/presentation/edit/apply/chart"
import { diagramRelationshipOwner, diagramRelationshipTargets } from "../../../core/presentation/edit/apply/smartart"
import { foreignDesignPart } from "../../../core/presentation/edit/apply/design"
import { prepareSlideMedia } from "../media"
import { cloneModel } from "../../../core/presentation/edit/changes"
import { isRawPart, type RawPart } from "../../../core/presentation/edit/ops"
import { bodyShowsNumber } from "../../../core/presentation/slideNumbers"
import {
	bodyHasText,
	PresentationError,
	refused,
	type Deck,
	type Refused,
	type ShapeNode,
	type ShapeRef,
	type SlideNode,
	type SlideRef,
	type TextBody
} from "../../../core/presentation/model"
import type { SlideRender } from "../../../core/presentation/output"
import type { RenderServices, TextLayoutRequest, TextLayoutResult } from "../../../core/presentation/render/services"
import type { PlaceholderPrompts } from "../../../core/presentation/render/prompts"
import { carryPictures } from "../../../core/presentation/render/pictures"
import { renderSlide, type RenderOptions } from "../../../core/presentation/render/slide"
import { fontRequests, layoutBody, type LayoutOptions, type TextEnvironment } from "../../../core/presentation/text/body"
import { resolveBody, shapeBodyContext, type BodyContext, type TextFonts } from "../../../core/presentation/text/resolve"
import { effectiveClrMap, resolveColor, themeOf, themeTypeface, toRgba, type PresentationTheme } from "../../../core/presentation/theme"
import type { DataPoint } from "../../../core/smartart/data"
import { smartArtFontRequests, textAdapterMeasurer, type TextMeasurer } from "../../../core/smartart/measure"
import { MeasureCache } from "../../../core/text/index"
import { parseXml, type XmlDocument } from "../../../core/xml/index"
import { XmlError } from "../../../core/xml/errors"
import type { DocxFontFace } from "../../docx/protocol"
import type { ShadedPng } from "../protocol"
import type { CallContext, EngineSession, ViewCapability } from "../engine"
import { presentationRealm, type PresentationRealm, type RasterCanvas } from "../services"
import { ShadeJob, type ShadedMesh, type ShadedRaster } from "../../../core/drawingml/shade"
import { sliceClock } from "../../../core/slicing"
import { PngSteps } from "../../../core/drawingml/shadePng"
import type { ShapeTextContext, TextServices } from "./text"
import { saveHistoryOf } from "../save"
import { sessionEdits } from "./edit"
import { odpParts } from "./open/odp"
import { pptxParts } from "./open/pptx"
import { smartArtRenderer } from "./smartart"
import { declareEmbeddedFonts, embeddedFaceBytes, loadEmbeddedFaces } from "./fonts"
import { holdSlide, onSlideReleased, useSlide } from "./residency"

// Slide renders for the page's SVG canvas, the raster path and the jobs worker: each slide parsed with its layout,
// master and notes (parse before touch), the XML parts its frames draw from (charts, diagrams) read ahead, then
// rendered by core/presentation/render. Pictures reach the page through image(part), as bytes of an image part.
//
// Text is laid out in this realm (the session's one measuring realm): each body resolved along its placeholder chain
// (presentation defaults, the master's text styles, the master and layout placeholders' list styles, the body's own)
// and laid out by core/presentation/text. Layout is synchronous, so faces are prepared ahead: a slide whose text
// asked for a face not loaded yet is laid out again once it is, and the new faces are sent to the page ("fonts").

// Slides per render call (the page asks for the visible window).
const MAX_RENDER_REFS = 64
// Parts read ahead for one slide's frames, and how deep relationships are followed from the slide's levels.
const MAX_AHEAD_PARTS = 256
const AHEAD_DEPTH = 2
// The largest picture image() hands out.
const MAX_IMAGE_BYTES = 64 * 1024 * 1024

// What this capability reads of a deck's package, whichever reader opened it (core/pptx PptxParts, core/odp OdpParts):
// parsed documents, the lazy node parse, themes, content types and the package's streams.
export interface ViewParts {
	readonly budgets: PresentationBudgets
	// The package's generation: a pptx save's rebase moves the same parts onto the file it wrote.
	readonly epoch: number
	readonly contentTypes: { typeOf(name: string): string | undefined }
	readonly opc: {
		entry(name: string): ZipEntry | undefined
		has(name: string): boolean
		read(name: string, slicing?: Slicing): Promise<Uint8Array>
		xml(name: string, slicing?: Slicing): Promise<XmlDocument>
		relationships(name: string): Promise<Relationships>
	}
	document(part: string): XmlDocument | undefined
	theme(part: string): PresentationTheme | undefined
	refOf(part: string): SlideRef | undefined
	slide(ref: SlideRef, slicing?: Slicing): Promise<SlideNode>
}

export function viewParts(deck: Parameters<typeof pptxParts>[0]): ViewParts | undefined {
	return pptxParts(deck) ?? odpParts(deck)
}

interface ViewText {
	readonly realm: PresentationRealm
	readonly fonts: FontManager
	readonly environment: TextEnvironment
	readonly prepared: Set<string>
	// The faces text laid out outside any render asked for: loaded with the next render.
	readonly missing: Map<string, FontRequest>
	// Each render under way, and the faces its text was laid out without.
	readonly renders: Set<RenderFaces>
	// How often text was laid out without a face it needs.
	unprepared: number
	// The face loads in flight, whoever began them, each until its faces have been sent to the page.
	readonly loads: Set<Promise<void>>
	// Registrations of `fonts` already sent to the page.
	replayed: number
	// Embedded-font failures of `fonts` already logged.
	logged: number
	// The requests of shapes' bodies, captured during renders (one per shapeText call in flight: any render fills
	// every capture its shape matches).
	readonly captures: Set<TextCapture>
	// shapeText answers by shape, at the slide revision they were read at.
	readonly shapes: Map<string, HeldShapeText>
}

interface RenderFaces {
	readonly slide: SlideRef
	readonly faces: Map<string, FontRequest>
}

interface TextCapture {
	readonly shape: ShapeRef
	request: TextLayoutRequest | undefined
}

interface ViewState {
	readonly parts: ViewParts
	// The generation of the package `documents` and `relationships` were read from.
	readonly epoch: number
	readonly text: ViewText | undefined
	// XML of parts outside the deck's own nodes (charts, diagram parts, chart styles), by part key.
	readonly documents: Map<string, XmlDocument | null>
	// The package entries what this state read came from (those documents, the relationships, pictures converted or
	// measured), by part key.
	readonly entries: Map<string, ZipEntry>
	readonly relationships: Map<string, Relationships>
	// The parts each prepared slide (or other node) read ahead or read the relationships of, and the nodes each such
	// part was read for: a part no node holds any more is let go of with the last slide that held it.
	readonly aheadOf: Map<SlideRef, Set<string>>
	readonly aheadUsers: Map<string, Set<SlideRef>>
	// Parts read for the presentation itself (its relationships, the table styles): never let go of with a slide.
	readonly deckKeys: Set<string>
	// Set again once the presentation's table styles are located (before the first render).
	services: RenderServices
	located: boolean
}

// Per session, the state of each reading of its deck (an ODP rebase reads the saved file anew): a reading the deck no
// longer holds is let go with its state, never kept until the next render. A pptx rebase keeps the reading, whose state
// is made again: a render under way keeps the one it prepared.
const states = new WeakMap<EngineSession, WeakMap<ViewParts, ViewState>>()
// The session's measuring, carried from one reading to the next: faces come from the realm, not the file, so a save
// neither prepares them again nor sends them to the page again.
const texts = new WeakMap<EngineSession, ViewText>()

function stateOf(session: EngineSession): ViewState {
	const parts = viewParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "render")

	let readings = states.get(session)
	const held = readings?.get(parts)

	if (held !== undefined && held.epoch === parts.epoch) return held

	const documents = new Map<string, XmlDocument | null>()
	const entries = new Map<string, ZipEntry>()
	const relationships = new Map<string, Relationships>()
	const realm = presentationRealm()
	const kept = texts.get(session)

	if (kept !== undefined) {
		// Its answers were read from the previous reading (a pptx rebase keeps the nodes they hold).
		if (held === undefined) kept.shapes.clear()

		if (kept.realm !== realm) kept.fonts.dispose()
	}

	const text: ViewText | undefined =
		kept !== undefined && kept.realm === realm ? kept : realm === undefined ? undefined : measuring(session, realm)
	const services: RenderServices = {
		xml: part => chartDocument(session.deck, part) ?? parts.document(part) ?? documents.get(partKey(part)) ?? undefined,
		relationship(part, id) {
			// A held diagram edit's pictures are its package data part's relationships; a held chart's, its home part's.
			const owner = diagramRelationshipOwner(session.deck, part) ?? chartRelationshipOwner(session.deck, part) ?? part
			const related = (name: string): Relationship | undefined =>
				(isRawPart(name) ? sessionEdits(session).rawRelationships(name) : relationships.get(partKey(name)))?.byId(id)
			// A restored slide's held part has its own; a shape's held markup (an undo's), those of the slide the shape is on:
			// its part's, or until a save writes it, those of the part it is a copy of.
			const slide = isRawPart(owner) ? nodeReading(session.deck, owner) : undefined
			const relationship =
				related(owner) ??
				(slide === undefined ? undefined : (related(slide.part) ?? (slide.src === undefined ? undefined : related(slide.src.part))))

			if (relationship === undefined) {
				// A copied diagram's own drawing: the pictures read for it with the copy.
				const picture = diagramRelationshipTargets(session.deck, part)?.get(id)

				if (picture !== undefined) return { target: picture, external: false }

				// Media a save let go of that an undo put back: related as before until the next save writes them again.
				const released = releasedMediaRelationship(session.deck, slide?.part ?? owner, id)

				if (released === undefined) return undefined

				return released.external
					? { target: released.name, external: true, type: released.type }
					: { target: `/${released.name}`, external: false, type: released.type }
			}

			return relationship.external || relationship.partName === undefined
				? { target: relationship.target, external: true, type: relationship.type }
				: { target: `/${relationship.partName}`, external: false, type: relationship.type }
		},
		contentType: part =>
			insertedContentType(session.deck, part) ?? parts.contentTypes.typeOf(partKey(part)) ?? heldImage(session, part)?.type,
		budgets: parts.budgets,
		...(session.options.chartText === undefined ? {} : { chartText: session.options.chartText }),
		// EMF/WMF pictures and OLE previews, converted into the drawing by the renderer.
		async bytes(part, limit) {
			const found = pictureSource(session, parts, part)

			if (found === undefined || found.size > limit) return undefined
			if (found.held !== undefined) return found.held

			const entry = parts.opc.entry(found.key)

			if (entry !== undefined) entries.set(found.key, entry)

			return await parts.opc.read(found.key)
		},
		...(text === undefined ? {} : { layoutText: request => layoutRequest(parts, text, request) })
	}
	const state: ViewState = {
		parts,
		epoch: parts.epoch,
		text,
		documents,
		entries,
		relationships,
		aheadOf: new Map(),
		aheadUsers: new Map(),
		deckKeys: new Set(),
		services,
		located: false
	}

	// Diagrams without a drawing cache are laid out by the SmartArt engine over the session's current reading and this
	// text adapter (the host the engine keeps for the session reaches no reading a rebase replaced).
	state.services = {
		...services,
		smartart: smartArtRenderer(session, smartArtHost(session, text))
	}

	if (readings === undefined) {
		readings = new WeakMap()
		states.set(session, readings)
		releaseOnClose(session)
		dropAheadOnRelease(session)
	}

	if (held !== undefined) carryReads(held, state)

	readings.set(parts, state)

	if (text === undefined) texts.delete(session)
	else texts.set(session, text)

	return state
}

// The session's measuring, made once. Built apart from stateOf: its font manager keeps the embedded fonts' reader for the
// session, which must hold no reading a save replaced.
function measuring(session: EngineSession, realm: PresentationRealm): ViewText {
	const fonts = new FontManager(realm.text.fontHost, realm.text.fontAssets)

	// The deck's embedded fonts, each decoded when text first needs it.
	declareEmbeddedFonts(session, fonts, async (part, limit) => {
		const opc = viewParts(session.deck)?.opc
		const key = partKey(part)
		const entry = opc?.entry(key)

		return opc === undefined || entry === undefined || entry.uncompressedSize > limit ? undefined : await opc.read(key)
	})

	return {
		realm,
		fonts,
		environment: { fonts, cache: new MeasureCache(realm.text.measurer) },
		prepared: new Set<string>(),
		missing: new Map<string, FontRequest>(),
		renders: new Set(),
		unprepared: 0,
		loads: new Set(),
		replayed: 0,
		logged: 0,
		captures: new Set(),
		shapes: new Map()
	}
}

// What `from`, the state of the package a rebase replaced, read of the parts the saved package holds unchanged (by CRC-32
// and size): a slide drawn after a save reads (from the drive, in a large deck), parses and converts only what it wrote.
function carryReads(from: ViewState, to: ViewState): void {
	const unchanged = (key: string): boolean => {
		const read = from.entries.get(key)
		const entry = read === undefined ? undefined : to.parts.opc.entry(key)

		if (read === undefined || entry?.crc32 !== read.crc32 || entry.uncompressedSize !== read.uncompressedSize) return false

		to.entries.set(key, entry)

		return true
	}
	const used = (key: string): void => {
		for (const ref of from.aheadUsers.get(key) ?? []) readAheadFor(to, ref, key)
	}

	for (const [key, document] of from.documents)
		if (document !== null && unchanged(key)) {
			to.documents.set(key, document)
			used(key)
		}

	for (const [key, relationships] of from.relationships)
		if (unchanged(relationshipsKey(key))) {
			to.relationships.set(key, relationships)
			used(key)
		}

	// An inserted picture's bytes never change under its name.
	carryPictures(from.services, to.services, part => insertedPartId(part) !== undefined || unchanged(partKey(part)))
}

// The key of the part holding the relationships of the part `key`.
function relationshipsKey(key: string): string {
	return partKey(relationshipsPartName(key))
}

// `key` noted as read for `ref`: let go of with the last node it was read for.
function readAheadFor(state: ViewState, ref: SlideRef, key: string): void {
	let own = state.aheadOf.get(ref)
	let users = state.aheadUsers.get(key)

	if (own === undefined) {
		own = new Set()
		state.aheadOf.set(ref, own)
	}

	if (users === undefined) {
		users = new Set()
		state.aheadUsers.set(key, users)
	}

	own.add(key)
	users.add(ref)
}

// Once per session, apart from stateOf (whose closures hold a reading): whatever the session holds when it closes.
function releaseOnClose(session: EngineSession): void {
	session.onClose(() => {
		const current = viewParts(session.deck)
		const last = current === undefined ? undefined : states.get(session)?.get(current)

		last?.documents.clear()
		last?.entries.clear()
		last?.relationships.clear()
		texts.get(session)?.shapes.clear()
		// A worker's faces only served measuring: the page has its own copies.
		texts.get(session)?.fonts.dispose()
		texts.delete(session)
		states.delete(session)
	})
}

// A slide let go of takes what was read ahead for it (and its notes) from the session's current reading. Registered
// apart from stateOf so that its closure holds the session only, never a reading a save's rebase replaced.
function dropAheadOnRelease(session: EngineSession): void {
	onSlideReleased(session, (ref, notes) => {
		const current = viewParts(session.deck)
		const reading = current === undefined ? undefined : states.get(session)?.get(current)

		if (reading === undefined) return

		dropAhead(reading, ref)

		if (notes !== undefined) dropAhead(reading, notes)
	})
}

// What `ref` was read ahead for, let go of where no other node holds it; its shapes' text answers too.
function dropAhead(state: ViewState, ref: SlideRef): void {
	const own = state.aheadOf.get(ref)

	state.aheadOf.delete(ref)

	for (const key of own ?? []) {
		const users = state.aheadUsers.get(key)

		users?.delete(ref)

		if (users !== undefined && users.size > 0) continue

		state.aheadUsers.delete(key)

		if (state.deckKeys.has(key)) continue

		state.documents.delete(key)
		state.entries.delete(key)
		state.relationships.delete(key)
		state.entries.delete(relationshipsKey(key))
	}

	const shapes = state.text?.shapes

	if (shapes === undefined || shapes.size === 0) return

	const prefix = `${String(ref)}:`

	for (const key of shapes.keys()) if (key.startsWith(prefix)) shapes.delete(key)
}

// Built apart from stateOf so that its closures hold the session and its measuring only, never a reading.
function smartArtHost(session: EngineSession, text: ViewText | undefined): Parameters<typeof smartArtRenderer>[1] {
	return {
		get services() {
			return stateOf(session).services
		},
		prepare: async (ref, slicing) => {
			await preparedState({ session, signal: { aborted: false, onAbort: () => undefined }, lane: "priority", slicing }, ref)
		},
		...(text === undefined
			? {}
			: {
					measurer: (slide: SlideNode, texts: readonly (string | DataPoint)[]) =>
						smartArtMeasurer(stateOf(session).parts, text, session, slide, texts),
					fontGeneration: () => text.prepared.size,
					unprepared: () => text.unprepared
				})
	}
}

// The node read from held markup (`raw`), or with a shape that is.
function nodeReading(deck: Deck, raw: string): SlideNode | undefined {
	const holds = (shapes: readonly ShapeNode[]): boolean =>
		shapes.some(shape => shape.src?.part === raw || (shape.children !== undefined && holds(shape.children)))

	for (const node of deck.nodes.values()) if (node.src?.part === raw || holds(node.shapes)) return node

	return undefined
}

// A part a save let go of that an undo put back (another slide's shape showed it), or one a restored slide holds.
function heldPart(session: EngineSession, part: string): { readonly bytes: Uint8Array; readonly contentType: string } | undefined {
	return releasedMediaBytes(session.deck, part) ?? restoredSlidePart(session, part)
}

// A part a restored slide holds until a save adds it back, with what it relates.
function restoredSlidePart(session: EngineSession, part: string): RawPart | undefined {
	return session.deck.format === "odp" || saveHistoryOf(session.deck) === undefined ? undefined : sessionEdits(session).restoredPart(part)
}

// A part the renderer reads as XML: an XML content type, pictures aside (an SVG picture is drawn from its bytes, and
// Illustrator's carry an internal DTD subset the XML reader refuses).
function isXml(type: string | undefined): boolean {
	return type !== undefined && !type.startsWith("image/") && (type.endsWith("+xml") || type.endsWith("/xml"))
}

// A related part read as XML, or null when it is not well-formed: the renderer then draws without it (a picture its
// fallback, a table its own formatting), as for a part over the budget.
async function readableXml(parts: ViewParts, key: string, slicing: Slicing): Promise<XmlDocument | null> {
	try {
		return await parts.opc.xml(key, slicing)
	} catch (error) {
		if (error instanceof XmlError) return null

		throw error
	}
}

const SLIDE_PART = /\/(?:slide|notesSlide)$/u

// The parts a restored slide's held part, or one held with it, relates that no node of the deck stands for, pictures of
// the package aside.
function heldTargets(parts: ViewParts, relationships: Relationships | undefined): string[] {
	return (relationships?.all ?? []).flatMap(({ partName, type }) =>
		partName === undefined ||
		SLIDE_PART.test(type) ||
		parts.refOf(`/${partName}`) !== undefined ||
		(parts.opc.has(partName) && !isXml(parts.contentTypes.typeOf(partName)))
			? []
			: [`/${partName}`]
	)
}

// A held part as readableXml reads one of the package.
function heldXml(parts: ViewParts, held: { readonly bytes: Uint8Array; readonly contentType: string }): XmlDocument | null {
	if (!isXml(held.contentType) || held.bytes.length > parts.budgets.xmlPartBytes) return null

	try {
		return parseXml(held.bytes)
	} catch (error) {
		if (error instanceof XmlError) return null

		throw error
	}
}

async function relationshipsOf(state: ViewState, part: string): Promise<Relationships> {
	const key = partKey(part)
	const held = state.relationships.get(key)

	if (held !== undefined) return held

	const { opc } = state.parts
	const from = relationshipsKey(key)
	const entry = opc.entry(from)
	const read = await opc.relationships(key)

	state.relationships.set(key, read)

	if (entry !== undefined) state.entries.set(from, entry)

	return read
}

const OFFICE_DOCUMENT = /\/officeDocument$/u
const TABLE_STYLES = /\/tableStyles$/u

// The presentation's table styles located, once: a read that failed is made again for the next slide.
async function locateTableStyles(context: CallContext, state: ViewState): Promise<void> {
	if (state.located) return

	try {
		await readTableStyles(context, state)
	} catch (error) {
		// Damaged zip data stays damaged: the deck draws without its table styles, as when they are not well-formed XML.
		if (!(error instanceof ZipError)) throw error
	}

	state.located = true
}

// The presentation's tableStyles part (§19.3.3.1), read into the documents the renderer reads.
async function readTableStyles(context: CallContext, state: ViewState): Promise<void> {
	state.deckKeys.add(partKey(""))

	const main = (await relationshipsOf(state, "")).all.find(
		relationship => !relationship.external && OFFICE_DOCUMENT.test(relationship.type)
	)

	if (main?.partName === undefined) return

	state.deckKeys.add(partKey(main.partName))

	const styles = (await relationshipsOf(state, main.partName)).all.find(
		relationship => !relationship.external && TABLE_STYLES.test(relationship.type)
	)

	if (styles?.partName === undefined || !state.parts.opc.has(styles.partName)) return

	const entry = state.parts.opc.entry(styles.partName)

	if (entry === undefined || entry.uncompressedSize > state.parts.budgets.xmlPartBytes) return

	const key = partKey(styles.partName)
	const document = state.documents.get(key) ?? (await readableXml(state.parts, styles.partName, context.slicing))

	// A table style part that does not read is no table style part.
	if (document === null) return

	state.deckKeys.add(key)
	state.documents.set(key, document)
	state.entries.set(key, entry)

	const services = { ...state.services, tableStylesPart: `/${styles.partName}` }

	carryPictures(state.services, services, () => true)
	state.services = services
}

// The slide, its layout, master and notes parsed, their relationships and the XML their frames draw from read.
async function prepare(context: CallContext, state: ViewState, ref: SlideRef): Promise<void> {
	const { parts } = state

	await locateTableStyles(context, state)

	const deck = context.session.deck
	const node = await parts.slide(ref, context.slicing)
	const levels: SlideNode[] = []

	for (let at: SlideNode | undefined = node; at !== undefined && levels.length < 8;) {
		levels.push(at)
		at = at.parent === undefined ? undefined : (deck.nodes.get(at.parent) ?? (await parts.slide(at.parent, context.slicing)))
	}

	if (node.notes !== undefined) levels.push(deck.nodes.get(node.notes) ?? (await parts.slide(node.notes, context.slicing)))

	const seen = new Set<string>()

	// A slide no save wrote yet names the relationships of the part it copies (a duplicate), or of the one its delete held.
	let frontier = levels.flatMap(({ part, src }) =>
		src?.format !== "pptx" || src.part === part
			? [part]
			: [part, ...(isRawPart(src.part) ? heldTargets(parts, sessionEdits(context.session).rawRelationships(src.part)) : [src.part])]
	)

	for (let depth = 0; depth <= AHEAD_DEPTH && frontier.length > 0; depth++) {
		const next: string[] = []

		for (const part of frontier) {
			const key = partKey(part)

			if (seen.has(key) || seen.size >= MAX_AHEAD_PARTS) continue

			seen.add(key)
			// Registered before any read: a part another slide shares (a layout's relationships, say) is never let go
			// of by that slide's release while this one awaits.
			readAheadFor(state, ref, key)

			// What a save let go of for the part, or of it, while an undo may name it: read from what is held of it.
			for (const relationship of heldRelationships(deck, part).values())
				if (!relationship.external && !parts.opc.has(relationship.name)) next.push(`/${relationship.name}`)

			if (!parts.opc.has(key)) {
				const held = parts.document(part) === undefined && !state.documents.has(key) ? heldPart(context.session, part) : undefined

				if (held !== undefined) state.documents.set(key, heldXml(parts, held))

				const restored = state.relationships.has(key) ? undefined : restoredSlidePart(context.session, part)

				if (restored !== undefined)
					state.relationships.set(
						key,
						restored.rels === undefined
							? new Relationships([])
							: parseRelationships(restored.rels, restored.name.replace(/^\//u, ""))
					)

				next.push(...heldTargets(parts, state.relationships.get(key)))

				continue
			}

			if (parts.document(part) === undefined && !state.documents.has(key)) {
				const entry = parts.opc.entry(key)
				const fits =
					entry !== undefined && isXml(parts.contentTypes.typeOf(key)) && entry.uncompressedSize <= parts.budgets.xmlPartBytes

				state.documents.set(key, fits ? await readableXml(parts, key, context.slicing) : null)

				if (entry !== undefined) state.entries.set(key, entry)
			}

			for (const relationship of (await relationshipsOf(state, part)).all) {
				if (
					relationship.external ||
					relationship.partName === undefined ||
					!isXml(parts.contentTypes.typeOf(relationship.partName))
				)
					continue

				// The deck's own nodes are parsed through the parts (slides are never read ahead from another slide).
				if (parts.refOf(`/${relationship.partName}`) !== undefined) continue

				next.push(`/${relationship.partName}`)
			}
		}

		frontier = next
	}

	// The least recently used slides beyond the session's budget are let go of (never this one: the render holds it).
	useSlide(context.session, ref)

	if (context.signal.aborted) throw new PresentationError("aborted", "render")
}

function requestKey(request: FontRequest): string {
	return `${request.family.toLowerCase()}\u0000${request.bold ? 1 : 0}${request.italic ? 1 : 0}${request.slot}`
}

// What a body inherits: the one resolver's chain (core/presentation/text/resolve.ts shapeBodyContext) with the
// slide's theme fonts and colours.
export function bodyContextOf(parts: ViewParts, request: Omit<TextLayoutRequest, "theme">): BodyContext {
	const { deck } = request
	const themeRef = themeOf(deck.nodes, request.owner)
	const theme = themeRef === undefined ? undefined : parts.theme(themeRef.part)
	const clrMap = effectiveClrMap(deck.nodes, request.slide)
	const fonts: TextFonts = {
		color: color => {
			const resolved = resolveColor(color, { theme, clrMap })

			return resolved === undefined ? undefined : toRgba(resolved)
		},
		typeface: (typeface, lang) => themeTypeface(theme, typeface, scriptForLanguage(lang))
	}

	return shapeBodyContext(deck, request.owner, request.shape, fonts, request.bodyPr, request.cell)
}

// The theme fonts and colours text of `slide` resolves against.
function slideFonts(parts: ViewParts, deck: Deck, slide: SlideNode): TextFonts {
	const themeRef = themeOf(deck.nodes, slide)
	const theme = themeRef === undefined ? undefined : parts.theme(themeRef.part)
	const clrMap = effectiveClrMap(deck.nodes, slide)

	return {
		color: color => {
			const resolved = resolveColor(color, { theme, clrMap })

			return resolved === undefined ? undefined : toRgba(resolved)
		},
		typeface: (typeface, lang) => themeTypeface(theme, typeface, scriptForLanguage(lang))
	}
}

// A face text was laid out without, for the renders of `slide` to load before they answer; absent, for every render
// under way (a diagram is laid out for whichever asks first).
function askFace(text: ViewText, key: string, font: FontRequest, slide?: SlideRef): void {
	let asked = false

	text.unprepared++

	for (const render of text.renders) {
		if (slide !== undefined && render.slide !== slide) continue

		render.faces.set(key, font)
		asked = true
	}

	if (!asked) text.missing.set(key, font)
}

// A SmartArt measurer over the slide text adapter; the faces it needs are requested like a body's (the render that
// asked is redone once they are loaded, and the engine's cache keys on fontGeneration).
function smartArtMeasurer(
	parts: ViewParts,
	text: ViewText,
	session: EngineSession,
	slide: SlideNode,
	texts: readonly (string | DataPoint)[]
): TextMeasurer {
	const fonts = slideFonts(parts, session.deck, slide)

	for (const font of smartArtFontRequests(texts, fonts)) {
		const key = requestKey(font)

		if (!text.prepared.has(key)) askFace(text, key, font)
	}

	return textAdapterMeasurer(text.environment, fonts)
}

function layoutRequest(parts: ViewParts, text: ViewText, request: TextLayoutRequest): TextLayoutResult | undefined {
	const own = request.cell === undefined

	// A layer names the node that owns its shape (a layout's or master's shape drawn on a slide names that layout or
	// master), so the slide shape's own body is the one captured; a table cell's body is captured for that cell only.
	if (request.prompt !== true) {
		for (const capture of text.captures) {
			const wanted = capture.shape.cell

			if (
				capture.shape.slide === request.owner.ref &&
				capture.shape.id === request.shape.id &&
				(wanted === undefined ? own : request.cell?.row === wanted.row && request.cell.column === wanted.col)
			)
				capture.request = request
		}
	}

	// A shape body with nothing visible in it paints nothing: the render hands it over only so the editor can enter it.
	if (own && !bodyHasText(request.body)) return undefined

	// A table cell's text laid out before, unchanged (its body is the same object until an edit replaces it): a copy
	// of that layout (the answer transfers its buffers), so a one-cell edit lays out one cell.
	// A row's measure (height 0: only the laid-out height is read, the page is never sent) takes the held layout as
	// it is; a held layout whose buffers went with an answer anyway is laid out again.
	const cellKey = request.cell === undefined ? undefined : cellLayoutKey(request)
	const measure = request.cell !== undefined && request.height === 0
	const held = cellKey === undefined ? undefined : cellLayouts.get(request.body)?.get(cellKey)

	if (held !== undefined && !detached(held)) return measure ? held : copyCellLayout(held)

	const resolved = resolveBody(request.body, bodyContextOf(parts, request))
	// Whether a face this body names is not prepared yet.
	let unprepared = false

	for (const font of fontRequests(resolved)) {
		const key = requestKey(font)

		if (!text.prepared.has(key)) {
			askFace(text, key, font, request.slide.ref)
			unprepared = true
		}
	}

	const result = layoutBody(
		resolved,
		{ width: request.width, height: request.height },
		text.environment,
		request.ellipsis === false
			? { ...layoutOptionsOf(request.deck, request.slide, request.cell !== undefined, request.pageNumber), ellipsis: false }
			: layoutOptionsOf(request.deck, request.slide, request.cell !== undefined, request.pageNumber)
	)
	const answer = { page: result.page, height: result.height }

	// Laid out with every face it names (a missing one renders the slide again once loaded).
	if (cellKey !== undefined && !unprepared) {
		let layouts = cellLayouts.get(request.body)

		// A render lays a cell out twice (its row's height, then its box): two entries, a box change drops the rest.
		if (layouts === undefined || layouts.size >= 2) {
			layouts = new Map()
			cellLayouts.set(request.body, layouts)
		}

		layouts.set(cellKey, measure ? answer : copyCellLayout(answer))
	}

	return answer
}

// Whether a layout's buffers were transferred away (a detached buffer reads as empty).
function detached(layout: TextLayoutResult): boolean {
	const page = layout.page.page

	return page.fragmentCount > 0 && page.fragmentInts.length === 0
}

const cellLayouts = new WeakMap<TextBody, Map<string, TextLayoutResult>>()

// A held cell layout apart from the answer that transfers its buffers: every typed array copied, the values nothing
// changes (strings, numbers, the style rows) shared; the few paints, strokes and effects copied whole (a shaded paint
// or a custom dash holds a typed array).
function copyCellLayout(layout: TextLayoutResult): TextLayoutResult {
	const text = layout.page
	const page: Record<string, unknown> = { ...text.page }

	for (const key in page) {
		const value = page[key]

		if (ArrayBuffer.isView(value)) page[key] = (value as Uint8Array).slice()
	}

	return {
		height: layout.height,
		page: {
			...text,
			page: page as unknown as TextLayoutResult["page"]["page"],
			paints: cloneModel(text.paints),
			strokes: cloneModel(text.strokes),
			textEffects: cloneModel(text.textEffects),
			...(text.markers === undefined ? {} : { markers: text.markers.slice() })
		}
	}
}

// What a cell's layout depends on beside its body: its box and text direction, its table style's text, the deck's text
// defaults, its slide's layout and master (which they are, their text styles and theme).
function cellLayoutKey(request: TextLayoutRequest): string {
	const layout = request.slide.parent === undefined ? undefined : request.deck.nodes.get(request.slide.parent)
	const master = layout?.parent === undefined ? undefined : request.deck.nodes.get(layout.parent)
	const style = request.cell?.style

	return [
		request.width,
		request.height,
		request.bodyPr.vertical,
		request.deck.revision,
		request.slide.parent,
		layout?.revision,
		layout?.parent,
		master?.revision,
		master?.theme?.revision,
		// A slide-number field shows the slide's place, which a list change moves without touching the body.
		bodyShowsNumber(request.body) ? (request.pageNumber ?? slideNumberOf(request.deck, request.slide)) : undefined,
		style?.bold,
		style?.italic,
		style?.color,
		style?.font
	].join("|")
}

function slideIndexOf(deck: EngineSession["deck"], node: TextLayoutRequest["slide"]): number {
	const index = deck.slides.indexOf(node.ref)

	if (index >= 0 || node.kind !== "notes") return index

	return deck.slides.findIndex(ref => deck.nodes.get(ref)?.notes === node.ref)
}

function slideNumberOf(deck: Deck, slide: SlideNode): number {
	return deck.firstSlideNumber + Math.max(0, slideIndexOf(deck, slide))
}

// The options a body of `slide` (a slide or notes page) is laid out with, by the render and by the editor alike: the
// editor's line breaks are the render's. Made per call (the slide number follows a reorder, the date the clock). A
// handout page's `pageNumber` stands for the slide number.
function layoutOptionsOf(deck: Deck, slide: SlideNode, cell: boolean, pageNumber?: number): LayoutOptions {
	return {
		fields: { slideNumber: pageNumber ?? slideNumberOf(deck, slide), now: new Date() },
		hyperlinks: true,
		// ODF shrink-to-fit names no scale: LibreOffice finds it as it lays the text out.
		...(deck.format === "odp" ? { shrinkOnLayout: true } : {}),
		// Table cells keep the face's own line height (LibreOffice 7.5, measured).
		...(cell ? { lineMetrics: "face" as const } : {})
	}
}

// Loads the faces text asked for, those not loaded yet, and sends the page the ones newly registered.
function prepareFaces(session: EngineSession, text: ViewText, requests: Iterable<FontRequest>): Promise<void> {
	const wanted = [...requests].filter(request => !text.prepared.has(requestKey(request)))

	if (wanted.length === 0) return Promise.resolve()

	const load = loadFaces(session, text, wanted)
	const done = (): void => {
		text.loads.delete(load)
	}

	text.loads.add(load)
	load.then(done, done)

	return load
}

async function loadFaces(session: EngineSession, text: ViewText, wanted: readonly FontRequest[]): Promise<void> {
	await text.fonts.prepare(wanted)

	for (const request of wanted) text.prepared.add(requestKey(request))

	text.logged = logEmbeddedFontFailures(text.fonts.failures(), text.logged)

	const registrations = text.fonts.registrations()
	const faces: DocxFontFace[] = []

	// The registrations not yet sent are claimed before anything is awaited: concurrent preparations (a render, the
	// thumbnails, the editor's text) share the counter, and an await inside the loop would let each advance it past
	// faces another one registered meanwhile, which then never reach the page.
	const from = text.replayed
	const to = registrations.length

	text.replayed = to

	for (let index = from; index < to; index++) {
		const registration = registrations[index]

		if (registration === undefined) continue

		const face = { family: registration.family, weight: registration.weight, italic: registration.italic }

		if (registration.source === "asset")
			faces.push({ kind: "bytes", face, bytes: await text.realm.text.fontAssets.read(registration.file) })
		else if (registration.source === "local") faces.push({ kind: "local", face, name: registration.name })
		else {
			// Sent as a copy: the session keeps the decoded font for later sends.
			const bytes = embeddedFaceBytes(session, registration)

			if (bytes !== undefined) faces.push({ kind: "bytes", face, bytes: bytes.slice() })
		}
	}

	if (faces.length > 0) session.emit({ type: "fonts", faces })
}

// One slide rendered (the thumbnails and the jobs worker render through it too, without options); or a layout or
// master on its own, as the Slide Master view shows them.
export async function renderSlideFor(context: CallContext, ref: SlideRef, options?: RenderOptions): Promise<SlideRender> {
	const deck = context.session.deck

	if (!deck.slides.includes(ref) && !deck.layouts.includes(ref) && !deck.masters.includes(ref))
		throw new PresentationError("notFound", "slide")

	return renderNodeFor(context, ref, options)
}

// The open's prompt strings when the deck can be edited: the editor's view asks for them (render's `prompts`).
function editorPrompts(session: EngineSession): PlaceholderPrompts | undefined {
	const prompts = session.options.prompts

	if (prompts === undefined || session.options.viewOnly === true || session.package.viewOnly === true) return undefined

	return session.deck.gate.length === 0 ? prompts : undefined
}

// The faces registered from index `from` on, and the index to ask from next: an export asks again after each slide it
// has rendered, as a slide laid out for the first time can register more.
export interface SessionFaces {
	readonly faces: readonly DocxFontFace[]
	readonly next: number
}

export async function sessionFaces(session: EngineSession, from = 0): Promise<SessionFaces> {
	const text = stateOf(session).text

	if (text === undefined) return { faces: [], next: from }

	if (from === 0) {
		// The first list holds every face the deck embeds, loaded now.
		await loadEmbeddedFaces(session)

		// Faces refused here may be on slides no render reached: logged now, or never.
		text.logged = logEmbeddedFontFailures(text.fonts.failures(), text.logged)
	}

	const faces: DocxFontFace[] = []
	// Cut before any bytes are read: what another render registers meanwhile is in the next list. The index counts the
	// embedded faces left out for want of their bytes too.
	const registrations = text.fonts.registrations().slice(from)
	const next = from + registrations.length

	for (const registration of registrations) {
		const face = { family: registration.family, weight: registration.weight, italic: registration.italic }

		if (registration.source === "asset")
			faces.push({ kind: "bytes", face, bytes: await text.realm.text.fontAssets.read(registration.file) })
		else if (registration.source === "local") faces.push({ kind: "local", face, name: registration.name })
		else {
			const bytes = embeddedFaceBytes(session, registration)

			if (bytes !== undefined) faces.push({ kind: "bytes", face, bytes })
		}
	}

	return { faces, next }
}

export async function renderNodeFor(context: CallContext, ref: SlideRef, options?: RenderOptions): Promise<SlideRender> {
	// Kept parsed, with what was read ahead for it, from its preparing to its answer: the calls beside it (find, the
	// thumbnails) use other slides meanwhile.
	const release = holdSlide(context.session, ref)

	try {
		return await renderHeld(context, ref, options)
	} finally {
		release()
	}
}

// How often a slide is laid out for one answer at most: again for each face its text asked for that was not loaded, or
// for a save that landed meanwhile.
const MAX_LAYOUTS = 4

async function renderHeld(context: CallContext, ref: SlideRef, options: RenderOptions | undefined): Promise<SlideRender> {
	const { session } = context
	let state = await preparedState(context, ref)

	for (let layouts = 1; ; layouts++) {
		const { text } = state
		const asked: RenderFaces = { slide: ref, faces: new Map() }
		const again = (): boolean => layouts < MAX_LAYOUTS && replaced(context, state, ref)
		let render: SlideRender | undefined

		text?.renders.add(asked)

		try {
			render = await renderSlide(session.deck, ref, state.services, context.slicing, undefined, options)
		} catch (error) {
			if (!again()) throw error
		} finally {
			text?.renders.delete(asked)
		}

		if (text !== undefined && render !== undefined) {
			// Those other calls are loading are waited for too: this render's text may be laid out in one the page has not
			// been sent yet.
			const loads = [...text.loads]
			const missing = [...text.missing.values(), ...asked.faces.values()]

			text.missing.clear()
			await prepareFaces(session, text, missing)
			await Promise.allSettled(loads)
		}

		if (again()) state = await preparedState(context, ref)
		else if (render !== undefined && (asked.faces.size === 0 || layouts === MAX_LAYOUTS)) return render
	}
}

// The session's state with `ref` prepared in it: again when a save landed meanwhile, whose file the reads of the one it
// replaced may be refused for.
async function preparedState(context: CallContext, ref: SlideRef): Promise<ViewState> {
	for (let reads = 1; ; reads++) {
		const state = stateOf(context.session)
		const again = (): boolean => reads < MAX_LAYOUTS && replaced(context, state, ref)

		try {
			await prepare(context, state, ref)

			if (!again()) return state
		} catch (error) {
			if (!again()) throw error
		}
	}
}

// Whether a save moved the session off the package `state` was read from, while the deck still has `ref` and the call
// is wanted.
function replaced({ session, signal }: CallContext, state: ViewState, ref: SlideRef): boolean {
	const parts = viewParts(session.deck)

	return (
		!signal.aborted &&
		states.has(session) &&
		session.deck.nodes.has(ref) &&
		parts !== undefined &&
		(parts !== state.parts || parts.epoch !== state.epoch)
	)
}

// The text context of one shape for the editor's layoutText: what the render resolved for its body (chain, theme,
// box), read once per slide revision.
export const presentationTextServices: TextServices = {
	async shapeText(session, shape, slicing) {
		// Its slide (or notes) kept parsed while it is read and rendered.
		const release = holdSlide(session, shape.slide)

		try {
			return await shapeTextHeld(session, shape, slicing)
		} finally {
			release()
		}
	}
}

// The most shapeText answers a session keeps: the body in the editor and a few it went through just before (each holds
// its slide's node and the deck).
export const SHAPE_TEXTS_KEPT = 16

// Without the theme it was drawn with, which holds the services of its render, and so the state a save replaced.
type HeldShapeText = { readonly revision: number; readonly request: Omit<TextLayoutRequest, "theme"> }

// Keeps `held` for `key` (of the slide keys start with `prefix`): the slide's answers read at another revision go (they
// hold a node no edit can use again), then the least recently asked ones past SHAPE_TEXTS_KEPT.
export function holdShapeText(shapes: Map<string, HeldShapeText>, prefix: string, key: string, held: HeldShapeText): void {
	for (const [other, entry] of shapes) if (entry.revision !== held.revision && other.startsWith(prefix)) shapes.delete(other)

	shapes.delete(key)
	shapes.set(key, held)

	for (const other of shapes.keys()) {
		if (shapes.size <= SHAPE_TEXTS_KEPT) break

		shapes.delete(other)
	}
}

// Marks the answer held for `key` as the most recently asked: it moves last, so the bound lets go of it last.
export function askedShapeText(shapes: Map<string, HeldShapeText>, key: string, held: HeldShapeText): void {
	shapes.delete(key)
	shapes.set(key, held)
}

async function shapeTextHeld(session: EngineSession, shape: ShapeRef, slicing: Slicing): Promise<ShapeTextContext | Refused> {
	const state = stateOf(session)
	const text = state.text

	if (text === undefined) return refused("notImplemented", "text needs a measuring realm")

	const prefix = `${String(shape.slide)}:`
	const key = `${prefix}${String(shape.id)}${shape.cell === undefined ? "" : `:${String(shape.cell.row)}:${String(shape.cell.col)}`}`
	const node = session.deck.nodes.get(shape.slide) ?? (await state.parts.slide(shape.slide, slicing))
	let held = text.shapes.get(key)

	if (held === undefined || held.revision !== node.revision) {
		const signal = { aborted: false, onAbort: () => undefined }
		const capture: TextCapture = { shape, request: undefined }
		let revision: number

		text.captures.add(capture)

		try {
			const render = node.kind === "notes" ? renderNodeFor : renderSlideFor

			// The revision the render was built from: an edit landing during it leaves the capture behind.
			revision = (await render({ session, signal, lane: "priority", slicing }, shape.slide)).revision
		} finally {
			text.captures.delete(capture)
		}

		if (capture.request === undefined) return refused("notFound", "the shape has no text body")

		const { theme: _theme, ...request } = capture.request

		held = { revision, request }
		holdShapeText(text.shapes, prefix, key, held)
	} else {
		askedShapeText(text.shapes, key, held)
	}

	const request = held.request
	const answer: ShapeTextContext = {
		kind: "shapeText",
		context: bodyContextOf(viewParts(session.deck) ?? state.parts, request),
		box: { width: request.width, height: request.height },
		environment: text.environment,
		prepare: requests => prepareFaces(session, text, requests),
		options: layoutOptionsOf(session.deck, node, request.cell !== undefined),
		// PowerPoint refits a body's autofit as it is edited; an ODF one shrinks on every layout (shrinkOnLayout).
		refit: session.deck.format !== "odp" && request.cell === undefined && node.kind !== "notes",
		revision: held.revision
	}

	return answer
}

const IMAGE_TYPES = /^image\/(?:png|jpeg|gif|bmp|webp|svg\+xml|tiff|x-emf|x-wmf|emf|wmf)$/u

// The type of an image an op inserted ("inserted:<id>", edit/apply/picture.ts), held or written by a save; undefined
// for any other part.
function insertedContentType(deck: Deck, part: string): string | undefined {
	const id = insertedPartId(part)

	if (id === undefined) return undefined

	return insertedImage(deck, id)?.contentType ?? insertedImageWritten(deck, id)?.contentType
}

// Where a picture's bytes are: held by the session, or in the package under `key`.
interface PictureSource {
	readonly key: string
	readonly size: number
	readonly type: string | undefined
	readonly held?: Uint8Array
	// Held for an op that inserted it, which no save has written yet.
	readonly inserted?: true
}

// A picture as the session has it now: one an op inserted (edit/apply/picture.ts), the part a save wrote that one to,
// the package's part, or one a save let go of that an undo put back.
function pictureSource(session: EngineSession, parts: ViewParts, part: string): PictureSource | undefined {
	const id = insertedPartId(part)

	if (id !== undefined) {
		const image = insertedImage(session.deck, id)

		if (image !== undefined) return { key: part, size: image.bytes.length, type: image.contentType, held: image.bytes, inserted: true }

		const written = insertedImageWritten(session.deck, id)

		return written === undefined ? undefined : pictureSource(session, parts, written.part)
	}

	const key = partKey(part)
	const entry = parts.opc.entry(key)

	if (entry !== undefined) return { key, size: entry.uncompressedSize, type: parts.contentTypes.typeOf(key)?.toLowerCase() }

	const held = heldImage(session, part)

	return held === undefined ? undefined : { key, size: held.bytes.length, type: held.type, held: held.bytes }
}

// An image part's bytes and type; null when the package has none (or the part is not an image). Decks of the other
// formats are refused until their readers serve pictures.
export async function readImage(
	session: EngineSession,
	part: string
): Promise<{ readonly bytes: Uint8Array; readonly type: string } | null> {
	const parts = viewParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "image")

	const found = pictureSource(session, parts, part)

	if (found?.type === undefined) return null

	const { type, held } = found

	// Held bytes are answered as a copy: the answer transfers them.
	if (held !== undefined && found.inserted === true) return { bytes: held.slice(), type }
	if (!IMAGE_TYPES.test(type.toLowerCase()) || found.size > MAX_IMAGE_BYTES) return null

	const bytes = held ?? (await parts.opc.read(found.key))

	// Held to the decoded-pixel budget from its header, before the page decodes it.
	return imageWithinBudget(bytes, parts.budgets) ? { bytes: held === undefined ? bytes : held.slice(), type } : null
}

export async function readPart(session: EngineSession, part: string): Promise<Uint8Array | null> {
	return (await readImage(session, part))?.bytes ?? null
}

// A worker raster's pixels at most (the page asks within its own, smaller, budget).
const MAX_SHADE_RASTER_PIXELS = 4 * 1024 * 1024

export const viewCapability: ViewCapability = {
	async render(context, refs, options) {
		// A deck no reader of this capability opened is refused before its arguments are looked at.
		stateOf(context.session)

		if (refs.length > MAX_RENDER_REFS) throw new PresentationError("tooLarge", "render")

		const out: SlideRender[] = []
		const prompts = options?.prompts === true ? editorPrompts(context.session) : undefined
		const renderOptions = prompts === undefined ? undefined : { prompts }

		for (const ref of refs) {
			if (context.signal.aborted) throw new PresentationError("aborted", "render")

			out.push(await renderSlideFor(context, ref, renderOptions))
			// Its deflated media start preparing now, in the background lane.
			prepareSlideMedia(context.session, ref)
		}

		return out
	},
	image: (context, part) => readImage(context.session, part),
	shade: (context, meshes, scale, maxPixels) => shadeRasterFor(context, meshes, scale, maxPixels)
}

// A render's shaded meshes rasterised and encoded here, off the page's thread, in the call's slices: the raster the
// page planned (ShadeJob.plan of the same meshes, scale and pixels is deterministic, so its size and extent are the
// page's), as a PNG Blob through the realm's canvas encoder where it has one (OffscreenCanvas.convertToBlob), else
// through the sliced encoder.
async function shadeRasterFor(
	context: CallContext,
	meshes: readonly ShadedMesh[],
	scale: number,
	maxPixels: number
): Promise<ShadedPng | null> {
	const job = ShadeJob.plan(meshes, scale, Math.min(maxPixels, MAX_SHADE_RASTER_PIXELS))

	if (job === undefined) return null

	const clock = sliceClock(context.slicing)
	const check = (): void => {
		if (context.signal.aborted) throw new PresentationError("aborted", "shade")
	}

	check()

	while (!job.step(() => clock.due)) {
		await clock.pause()
		check()
	}

	const raster = job.result()
	const encoded = await canvasPng(raster)

	if (encoded !== undefined) return { png: encoded, bounds: raster.bounds }

	const Blob: unknown = Reflect.get(globalThis, "Blob")

	if (typeof Blob !== "function") throw new PresentationError("notImplemented", "shade: no Blob")

	const png = new PngSteps(raster.rgba, raster.width, raster.height)

	while (!png.step(() => clock.due)) {
		await clock.pause()
		check()
	}

	return {
		png: new (Blob as new (parts: readonly Uint8Array[], options: { readonly type: string }) => ShadedPng["png"])(png.result(), {
			type: "image/png"
		}),
		bounds: raster.bounds
	}
}

interface EncodingCanvas extends RasterCanvas {
	convertToBlob(options: { readonly type: string }): Promise<ShadedPng["png"]>
}

// The raster through the realm's canvas encoder (a worker's OffscreenCanvas encodes off its thread's slices);
// undefined where the realm has none.
async function canvasPng(raster: ShadedRaster): Promise<ShadedPng["png"] | undefined> {
	const ImageData: unknown = Reflect.get(globalThis, "ImageData")
	const canvas = presentationRealm()?.canvas.canvas(raster.width, raster.height)
	const ctx = canvas?.getContext("2d") ?? null
	const put: unknown = ctx === null ? undefined : Reflect.get(ctx, "putImageData")

	if (
		canvas === undefined ||
		ctx === null ||
		typeof ImageData !== "function" ||
		typeof put !== "function" ||
		typeof Reflect.get(canvas, "convertToBlob") !== "function"
	) {
		if (canvas !== undefined) release(canvas)

		return undefined
	}

	try {
		const pixels = new (ImageData as new (data: Uint8ClampedArray, width: number, height: number) => unknown)(
			new Uint8ClampedArray(raster.rgba.buffer as ArrayBuffer, raster.rgba.byteOffset, raster.rgba.length),
			raster.width,
			raster.height
		)

		Reflect.apply(put, ctx, [pixels, 0, 0])

		return await (canvas as EncodingCanvas).convertToBlob({ type: "image/png" })
	} finally {
		release(canvas)
	}
}

// An OffscreenCanvas has no close(): only a bitmap-like canvas of a test realm does.
function release(canvas: RasterCanvas): void {
	const close: unknown = Reflect.get(canvas, "close")

	if (typeof close === "function") Reflect.apply(close, canvas, [])
}

function heldImage(session: EngineSession, part: string): { readonly bytes: Uint8Array; readonly type: string } | undefined {
	if (session.deck.format !== "odp") {
		// (Or a picture another deck's master shows, held with it until a save writes it.)
		const held = heldPart(session, part) ?? foreignDesignPart(session.deck, part)

		return held === undefined ? undefined : { bytes: held.bytes, type: held.contentType }
	}

	const held = heldOdpMedia(session.deck, part)

	return held === undefined ? undefined : { bytes: held.bytes, type: held.mediaType }
}
