import { relationshipKind } from "../../docx/index"
import { Relationships, ZipError, crc32, parseRelationships, partKey } from "../../opc/index"
import { classifyHyperlink } from "../../presentation/actions"
import { DeckTally, DEFAULT_PRESENTATION_BUDGETS } from "../../presentation/budget"
import { shapeById } from "../../presentation/shapes"
import type { Dirt, PartChanges } from "../../presentation/edit/apply"
import { creationId, nextSlideId } from "../../presentation/ids"
import { shapeDropsMedia, slideDropsMedia } from "../../presentation/restoredMedia"
import {
	PresentationError,
	refused,
	slideViewAids,
	type Deck,
	type Paragraph,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type Xfrm
} from "../../presentation/model"
import {
	XmlError,
	assertWellFormed,
	decodeUtf8,
	encodeUtf8,
	escapeAttribute,
	escapeText,
	parseXml,
	type XmlDocument,
	type XmlEditor
} from "../../xml/index"
import { concatBytes } from "../../xml/bytes"
import { sameBytes } from "../../docx/write/bytes"
import { SECTIONS_EXT } from "../read/sections"
import { readXfrm } from "../read/drawing"
import { readSlidePart, SlidePartError } from "../read/slide"
import type { SourceActions } from "./emit/text"
import { timingContainer } from "./emit/timing"
import { G, P_MAIN, partReader, type PartReader } from "../read/xml"
import { emitFamilyOf, emitPptx } from "./emit"
import {
	beginDiagramFacts,
	endDiagramFacts,
	notePackageDiagramData,
	noteSharedDiagramParts,
	type PackageDiagramData
} from "./emit/smartart"
import {
	URIS,
	alternateUnit,
	assemble,
	childElements,
	equationAlternate,
	equationShape,
	equationWrapper,
	sameModel,
	rawShape,
	sameShape,
	shapeElement,
	sourceNode,
	xfrmXml,
	type EmitContext,
	type Overlay,
	type Pristine
} from "./emit/shape"
import { slideRoot } from "./emit/slide"
import { placeTransition } from "./emit/transition"
import { builtinTableStyleIds, builtinTableStylesPart } from "./emit/table"
import { showPrMarkup, spliceShowPr, spliceViewPr, viewPrPart } from "./emit/presentation"
import { layoutIdsOf, spliceDesign } from "./emit/design"
import { spliceNotes } from "./emit/notes"
import { madeNotesPart } from "../../presentation/notes"
import { spliceComments } from "./emit/comment"
import { DEFAULT_SHOW } from "../read/props"
import {
	PART_CONTENT_TYPES,
	PackageWriter,
	RELATIONSHIPS,
	XML_DECLARATION,
	heldDeckParts,
	droppedJump,
	droppedRelationshipIds,
	heldRelationshipIds,
	noteDeckLeaving,
	noteDeckReleased,
	carriedPart,
	copiedKind,
	modelName,
	relationshipsPartBytes,
	zipName,
	type ExportTake,
	type PendingRelationship,
	type SaveNotice
} from "./parts"
import { linkToNextSlide, namedRelationshipIds, withHeldRelationships } from "./carry"
import { isRawPart, type RawPart } from "../../presentation/edit/ops"
import { copiedWithoutNotes } from "../../presentation/edit/apply/slide"
import { foreignDesigns, galleryDesigns } from "../../presentation/edit/apply/design"
import { diagramDrawingRelId, diagramRelationshipOwner, notePackageDrawingRel } from "../../presentation/edit/apply/smartart"
import type { EmitPiece, EmitRequest, EmitResult, PptxPartIndex, PptxSaveInput, PptxSnapshot, PptxSource } from "./types"
import { normalSlide, type GateExpectation, type NormalSlide } from "./verify"
import { isRefused } from "../../presentation/refusal"
import { rescaleMarkup, scaledValues, type ScaledValues } from "../../presentation/edit/apply/designScale"

// The splice writer (same-format source): every touched part gets one XmlEditor and the smallest edit its dirt needs
// (an xfrm's attributes; an element replaced by its family's markup, holes copying the source by span; the whole root
// when the shape tree changed shape); parts nobody touched are copied as their raw zip entries. Slide lists, sections,
// custom shows, docProps/app.xml, relationships and content types follow the slides added, copied and removed, and a
// removal takes the parts only that slide used with it (orphans are never left).

// Markup an undo re-read after a save's rebase, held by the session under "raw:N" names (dom/presentation engine
// edit state): a shape whose source is one is written from that document; a restored slide from its bytes.
export interface RawSources {
	document(name: string): XmlDocument | undefined
	part(name: string): RawPart | undefined
	// Every part a restored slide's "raw:N" holds: the slide first, then the parts it owned and the shared ones its
	// removal took (each with its relationships).
	parts?(name: string): readonly RawPart[] | undefined
}

export type PptxSpliceSource = PptxSource & { readonly raw?: RawSources }

const SLIDE_RELATIONSHIP = `${RELATIONSHIPS}slide`
const DIAGRAM_DRAWING_RELATIONSHIP = "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing"
const MAX_DIAGRAM_DEPTH = 128
const DIAGRAM_KINDS: ReadonlySet<string> = new Set(["diagramData", "diagramLayout", "diagramQuickStyle", "diagramColors", "diagramDrawing"])
const LAYOUT_RELATIONSHIP = `${RELATIONSHIPS}slideLayout`
const MASTER_RELATIONSHIP = `${RELATIONSHIPS}slideMaster`
// p:sldMasterId@id and p:sldLayoutId@id share one space from 2^31 (ECMA-376 Part 1 §19.2.1.34, §19.3.1.41).
const FIRST_LAYOUT_ID = 2_147_483_648
const LAST_LAYOUT_ID = 4_294_967_295
const P14_URI = URIS["p14"] ?? ""
// Relationship attributes by their usual names, for a first look at markup (namedRelationshipIds reads them by namespace).
const NAMED_RELATIONSHIP = /\s[\w.-]+:(?:id|embed|link|pict|dm|lo|qs|cs)=["']([^"']+)["']/gu

export interface SpliceSnapshot extends PptxSnapshot {
	readonly kind: "snapshot"
	// What gate 2 compares the written package with: every slide written as the snapshot held it, the slide list
	// and sections by part.
	readonly expectation: GateExpectation
	readonly notices: readonly SaveNotice[]
	readonly source: PptxSpliceSource
}

interface BaseSlide {
	readonly id: number
	readonly rId: string
	readonly part: string
	readonly node: number
}

export { assemble }

function markupOf(result: EmitResult): readonly EmitPiece[] | Refused {
	if (result.kind === "refused") return result
	if (result.kind === "unchanged") return []

	return result.pieces
}

function walk(shapes: readonly ShapeNode[], visit: (shape: ShapeNode) => void): void {
	for (const shape of shapes) {
		visit(shape)
		if (shape.children !== undefined) walk(shape.children, visit)
	}
}

// The shape elements of a source tree (spTree or grpSp) in order: shapes, opaque content and mc:AlternateContent
// wrappers; the tree's own properties and extension list are not shapes.
function sourceUnits(r: PartReader, tree: number): number[] {
	const out: number[] = []

	for (let child = r.first(tree); child >= 0; child = r.next(child)) {
		const group = r.group(child)
		const local = r.local(child)

		if (group === G.P && (local === "nvGrpSpPr" || local === "grpSpPr" || local === "extLst")) continue
		if (group !== G.P && group !== G.P14 && group !== G.MC) continue

		out.push(child)
	}

	return out
}

// The model's tree matches the source's element for element (no shape added, removed or moved), so edits can stay
// inside the shapes.
function sameStructure(context: EmitContext, r: PartReader, tree: number, shapes: readonly ShapeNode[], epoch: number): boolean {
	const units = sourceUnits(r, tree)
	const modelUnits: number[] = []

	for (const shape of shapes) {
		if (shape.src?.format !== "pptx" || shape.src.epoch !== epoch || partKey(shape.src.part) !== partKey(context.pristine?.part ?? ""))
			return false

		const unit = alternateUnit(context, shape.src.node)

		if (modelUnits[modelUnits.length - 1] === unit && unit !== shape.src.node) continue

		modelUnits.push(unit)
	}

	if (units.length !== modelUnits.length || units.some((unit, index) => unit !== modelUnits[index])) return false

	for (const shape of shapes) {
		if (shape.kind !== "grpSp" || shape.children === undefined || shape.lock === "alternateContent") continue
		if (shape.src === undefined || !sameStructure(context, r, shape.src.node, shape.children, epoch)) return false
	}

	return true
}

// The xfrm element of a source shape element, -1 when it has none.
function xfrmNode(r: PartReader, element: number): number {
	switch (r.local(element)) {
		case "sp":
		case "cxnSp":
		case "pic":
			return r.child(r.child(element, G.P, "spPr"), G.A, "xfrm")
		case "grpSp":
			return r.child(r.child(element, G.P, "grpSpPr"), G.A, "xfrm")
		case "graphicFrame":
			return r.child(element, G.P, "xfrm")
		case "contentPart": {
			const p14 = r.child(element, G.P14, "xfrm")

			return p14 >= 0 ? p14 : r.child(element, G.P, "xfrm")
		}
		default:
			return -1
	}
}

function xfrmTag(r: PartReader, element: number): string {
	switch (r.local(element)) {
		case "graphicFrame":
			return "p:xfrm"
		case "contentPart":
			return r.child(element, G.P14, "xfrm") >= 0 ? "p14:xfrm" : "p:xfrm"
		default:
			return "a:xfrm"
	}
}

interface XfrmElements {
	readonly node: number
	readonly off: number
	readonly ext: number
	readonly chOff: number
	readonly chExt: number
}

// The source xfrm elements a box is written into by attribute; undefined when they cannot express it (no source xfrm,
// or one without a:off and a:ext, a group's also without its child space).
function xfrmElements(r: PartReader, element: number, shape: ShapeNode): XfrmElements | undefined {
	const node = xfrmNode(r, element)

	if (node < 0 || shape.xfrm === undefined) return undefined

	const off = r.child(node, G.A, "off")
	const ext = r.child(node, G.A, "ext")
	const chOff = r.child(node, G.A, "chOff")
	const chExt = r.child(node, G.A, "chExt")

	return off < 0 || ext < 0 || (shape.kind === "grpSp" && (chOff < 0 || chExt < 0)) ? undefined : { node, off, ext, chOff, chExt }
}

// A box as attribute edits on its source xfrm (the smallest edit).
function setXfrmAttributes(editor: XmlEditor, r: PartReader, elements: XfrmElements, xfrm: Xfrm, group: boolean): void {
	const { node, off, ext, chOff, chExt } = elements
	const set = (target: number, name: string, value: number): void => {
		if (r.attr(target, name) !== String(value)) editor.setAttribute(target, name, String(value))
	}
	const flag = (name: string, on: boolean): void => {
		if ((r.bool(node, name) ?? false) === on) return

		if (on) editor.setAttribute(node, name, "1")
		else editor.removeAttribute(node, name)
	}

	set(off, "x", Math.round(xfrm.x))
	set(off, "y", Math.round(xfrm.y))
	set(ext, "cx", Math.max(0, Math.round(xfrm.cx)))
	set(ext, "cy", Math.max(0, Math.round(xfrm.cy)))

	if ((r.int(node, "rot") ?? 0) !== Math.round(xfrm.rot)) {
		if (xfrm.rot === 0) editor.removeAttribute(node, "rot")
		else editor.setAttribute(node, "rot", String(Math.round(xfrm.rot)))
	}

	flag("flipH", xfrm.flipH)
	flag("flipV", xfrm.flipV)

	if (group) {
		set(chOff, "x", Math.round(xfrm.chX ?? xfrm.x))
		set(chOff, "y", Math.round(xfrm.chY ?? xfrm.y))
		set(chExt, "cx", Math.max(0, Math.round(xfrm.chCx ?? xfrm.cx)))
		set(chExt, "cy", Math.max(0, Math.round(xfrm.chCy ?? xfrm.cy)))
	}
}

// The xfrm elements of a shape whose edit is only its box, written into them by attribute; undefined for a shape written
// whole.
function boxOnly(r: PartReader, shape: ShapeNode, dirt: Dirt, before: ShapeNode | undefined): XfrmElements | undefined {
	return dirt.kind === "xfrm" && shape.src !== undefined && sameShapeExceptXfrm(shape, before)
		? xfrmElements(r, shape.src.node, shape)
		: undefined
}

// Whether an edited group written whole holds, at any depth, another edited shape or an element `overlay` replaces: two
// edits of the same bytes.
function overlapping(r: PartReader, node: SlideNode, pristine: Pristine, change: PartChanges, overlay: Overlay): boolean {
	const document = r.document
	const edited = (shapes: readonly ShapeNode[]): boolean =>
		shapes.some(shape => change.shapes.has(shape.id) || edited(shape.children ?? []))

	for (const [id, dirt] of change.shapes) {
		const group = shapeById(node.shapes, id)

		if (group?.kind !== "grpSp" || group.src === undefined || group.lock === "alternateContent") continue
		if (boxOnly(r, group, dirt, pristine.shapes.get(group.src.node)) !== undefined) continue
		if (edited(group.children ?? [])) return true

		const from = document.start(group.src.node)
		const to = document.end(group.src.node)

		for (const at of overlay.keys()) if (document.start(at) >= from && document.end(at) <= to) return true
	}

	return false
}

// A shape element's cNvPr (its nvSpPr's, nvPicPr's…), -1 when it has none.
function namingNode(r: PartReader, element: number): number {
	for (let child = r.first(element); child >= 0; child = r.next(child))
		if (r.local(child).startsWith("nv")) return r.child(child, r.group(child), "cNvPr")

	return -1
}

// The branches' copies of a shape inside an mc:AlternateContent (same cNvPr id, same element; or, directly under a
// branch, any element: a Zoom's or chartex's graphic frame whose Fallback is a picture, group or shape), so a move
// updates every branch; the element itself when no wrapper holds it (one held without its other branch).
function branchCopies(r: PartReader, unit: number, element: number): number[] {
	const document = r.document
	const local = r.local(element)
	const idOf = (node: number): string | undefined => {
		const naming = namingNode(r, node)

		return naming < 0 ? undefined : r.attr(naming, "id")
	}
	const branchChild = (node: number): boolean => {
		const parent = document.parent(node)

		return r.is(parent, G.MC, "Choice") || r.is(parent, G.MC, "Fallback")
	}
	const id = idOf(element)
	const top = branchChild(element)
	const wrapper = document.parent(document.parent(element))
	const out: number[] = []

	if (unit === element) return [element]

	for (let node = unit + 1; node < document.count && document.start(node) < document.end(unit); node++) {
		if (r.group(node) !== r.group(element)) continue
		// (A shape inside it may repeat the id.)
		if (top ? !branchChild(node) || document.parent(document.parent(node)) !== wrapper : r.local(node) !== local) continue
		if (idOf(node) === id) out.push(node)
	}

	return out
}

// The picture boxes of a Zoom's graphic frame (p166:zmPr/p166:spPr/a:xfrm, MS-PPTX CT_ZoomObjectProperties) carried
// from the frame's old box to its new one. They are in the frame's own space (from its origin), so a move keeps them
// and a resize scales them; a box's position alone cannot tell the two spaces apart.
function zoomPictureXfrms(r: PartReader, frame: number, from: Xfrm, to: Xfrm, out: Overlay): void {
	if (!r.is(frame, G.P, "graphicFrame")) return

	const document = r.document
	const sx = from.cx > 0 ? to.cx / from.cx : 1
	const sy = from.cy > 0 ? to.cy / from.cy : 1

	for (let at = frame + 1; at < document.count && document.start(at) < document.end(frame); at++) {
		if (!r.is(at, G.A, "xfrm")) continue

		const spPr = document.parent(at)

		if (r.local(spPr) !== "spPr" || r.local(document.parent(spPr)) !== "zmPr") continue

		const off = r.child(at, G.A, "off")
		const ext = r.child(at, G.A, "ext")
		const x = r.emu(off, "x")
		const y = r.emu(off, "y")
		const cx = r.emu(ext, "cx")
		const cy = r.emu(ext, "cy")

		if (x === undefined || y === undefined || cx === undefined || cy === undefined) continue

		const box: Xfrm = {
			x: Math.round(x * sx),
			y: Math.round(y * sy),
			cx: Math.round(cx * sx),
			cy: Math.round(cy * sy),
			rot: r.int(at, "rot") ?? 0,
			flipH: r.bool(at, "flipH") ?? false,
			flipV: r.bool(at, "flipV") ?? false
		}

		out.set(at, xfrmXml("a:xfrm", box, false))
	}
}

// The targets of the links of held markup: the held slide itself, and whether a relationship id or a slide part was let
// go of since the markup was read (the model has no such link any more, whatever the markup says).
interface HeldJumps {
	readonly own?: { readonly part: string; readonly ref: SlideRef }
	readonly dropped: (id: string) => boolean
	readonly gone: (part: string) => boolean
}

// The target of a link of held markup let go of since: no slide of any deck, so the model's link never reads as it.
const GONE_SLIDE = -1 as SlideRef

// Builds the reader's view of a part again from its source (a fresh tally, nothing counted against the deck).
function readPristine(
	writer: PackageWriter,
	index: PptxPartIndex,
	baseSlides: ReadonlySet<SlideRef>,
	node: SlideNode,
	part: string,
	document: XmlDocument,
	relationships: Relationships,
	epoch: number = index.epoch,
	held?: HeldJumps
): Pristine {
	const read = readSlidePart({
		ref: node.ref,
		part,
		document,
		relationships,
		epoch,
		tally: new DeckTally(DEFAULT_PRESENTATION_BUDGETS),
		media: {
			contentType: name => writer.contentTypes.typeOf(zipName(name)),
			size: name => writer.opc.entry(zipName(name))?.uncompressedSize
		},
		refOf: name => index.refOf(name),
		themeOf: name => (node.theme !== undefined && partKey(node.theme.part) === partKey(name) ? node.theme : undefined),
		action: (reader, rels, target) => {
			const action = classifyHyperlink(reader, rels, target, name => {
				if (held?.own !== undefined && partKey(held.own.part) === partKey(name)) return held.own.ref

				const ref = index.refOf(name)

				return ref !== undefined && baseSlides.has(ref) ? ref : undefined
			})
			const id = action === undefined && held !== undefined ? reader.rel(target, "id") : undefined

			if (held === undefined || id === undefined || id === "") return action

			const relationship = rels.byId(id)
			const gone =
				relationship === undefined
					? held.dropped(id)
					: relationshipKind(relationship.type) === "slide" &&
						relationship.partName !== undefined &&
						held.gone(relationship.partName)

			return gone ? { kind: "slide", slide: GONE_SLIDE } : action
		}
	})
	const shapes = new Map<number, ShapeNode>()
	const paragraphs = new Map<number, Paragraph>()

	walk(read.node.shapes, shape => {
		if (shape.src !== undefined) shapes.set(shape.src.node, shape)

		for (const paragraph of shape.text?.paragraphs ?? []) if (paragraph.src !== undefined) paragraphs.set(paragraph.src.node, paragraph)
	})

	return { part, epoch, slide: read.node, shapes, paragraphs }
}

// The index of a deck opened without one: parsed nodes only.
function deckIndex(deck: Deck): PptxPartIndex {
	const byPart = new Map<string, SlideRef>()

	for (const node of deck.nodes.values()) byPart.set(partKey(node.part), node.ref)

	return {
		epoch: [...deck.nodes.values()].find(node => node.src !== undefined)?.src?.epoch ?? 0,
		partOf: ref => deck.nodes.get(ref)?.part,
		refOf: part => byPart.get(partKey(part))
	}
}

// Prefixes p, a and r bound to the Transitional namespaces at the root, as every markup the families write assumes.
function checkPrefixes(document: XmlDocument, part: string): Refused | undefined {
	const r = partReader(document)
	const root = document.documentElement()
	const scope = r.namespaces.inScope(root)

	for (const prefix of ["p", "a", "r"]) {
		const uri = scope.get(prefix)

		if (uri !== undefined && uri !== URIS[prefix]) return refused("unsupported", `${part} binds ${prefix}: to ${uri}`)
	}

	return undefined
}

// Child shapes go to the family that writes them.
function dispatch(request: EmitRequest, context: EmitContext): EmitResult {
	return emitPptx(emitFamilyOf(request), request, context)
}

class Splice {
	readonly writer: PackageWriter
	readonly input: PptxSaveInput
	readonly source: PptxSpliceSource
	readonly index: PptxPartIndex
	readonly deck: Deck
	readonly written: NormalSlide[] = []
	readonly notices: SaveNotice[] = []
	private mainPart = ""
	private baseSlides: BaseSlide[] = []
	// The first base slide of each part key.
	private readonly baseByKey = new Map<string, BaseSlide>()
	// The changed parts by part key (the first of each), built on first use.
	private changesByKey: Map<string, PartChanges> | undefined
	private baseRefs = new Set<SlideRef>()
	// Final slide parts (zip names) by ref.
	private readonly finalParts = new Map<SlideRef, string>()
	private readonly removedSlides = new Set<string>()
	// The title of each kept slide this save changed it of, by part key.
	private readonly retitled = new Map<string, { readonly from: string; readonly to: string }>()
	private readonly rawPristines = new Map<string, Pristine | undefined>()
	// The shared parts a restored slide brought back in this save, by the key of the name they were held under.
	private readonly restoredShared = new Map<string, { readonly name: string; readonly bytes: Uint8Array }>()
	// The links jumpToNext rewrites, by part key and id.
	private readonly jumped = new Set<string>()
	// The sections as written (slides in no section joined to the one before them), when the list was rewritten.
	private writtenSections: { name: string; id: string; slides: string[] }[] | undefined
	// Each slide's p:sldId as presentation.xml is written.
	private writtenIds = new Map<SlideRef, number>()
	// Masters whose p:sldLayoutIdLst this save rewrites (a layout added, copied or removed), by part key: the list
	// element and its markup, placed where the master is written.
	private readonly layoutLists = new Map<string, { readonly node: number; readonly markup: string }>()
	// The first master or layout id no part of the package uses after the layout step (the design step's next).
	private nextLayoutId = FIRST_LAYOUT_ID

	constructor(input: PptxSaveInput, writer: PackageWriter) {
		this.input = input
		this.writer = writer
		this.source = input.source as PptxSpliceSource
		this.index = this.source.index ?? deckIndex(input.deck)
		this.deck = input.deck
	}

	private changesOf(part: string): PartChanges | undefined {
		let byKey = this.changesByKey

		if (byKey === undefined) {
			byKey = new Map()

			for (const [name, change] of this.input.changes.parts) {
				const key = partKey(name)

				if (!byKey.has(key)) byKey.set(key, change)
			}

			this.changesByKey = byKey
		}

		return byKey.get(partKey(part))
	}

	// The part a slide is written to after this save (the model's name for one the index does not know).
	slidePart = (ref: SlideRef): string | undefined => {
		const part = this.finalParts.get(ref)

		return part === undefined ? undefined : modelName(part)
	}

	// The package's main part and its slide list, as the slides are written against them.
	private async base(): Promise<XmlDocument | Refused> {
		const writer = this.writer
		const packageRelationships = await writer.opc.relationships("")
		const main = packageRelationships.all.find(
			relationship => !relationship.external && relationshipKind(relationship.type) === "officeDocument"
		)

		if (main?.partName === undefined) return refused("malformed", "The package has no main part")

		this.mainPart = main.partName

		const presentation = await writer.loadDocument(this.mainPart)
		const presentationRels = await writer.loadRelationships(this.mainPart)
		const r = partReader(presentation)
		const root = presentation.documentElement()

		for (const entry of r.children(r.child(root, G.P, "sldIdLst"), G.P, "sldId")) {
			const rId = r.rel(entry, "id")
			const target = rId === undefined ? undefined : presentationRels.byId(rId)

			if (target === undefined || target.external || !writer.opc.has(target.target)) continue

			const slide: BaseSlide = { id: r.int(entry, "id") ?? 0, rId: target.id, part: target.target, node: entry }
			const key = partKey(slide.part)

			this.baseSlides.push(slide)

			if (!this.baseByKey.has(key)) this.baseByKey.set(key, slide)

			const ref = this.index.refOf(modelName(target.target))

			if (ref !== undefined) this.baseRefs.add(ref)
		}

		return presentation
	}

	// Slides as a save writes a copy of each (exportSlides).
	async export(refs: readonly SlideRef[], take: ExportTake): Promise<RawPart[][] | Refused> {
		const writer = this.writer
		const based = await this.base()

		if (isRefused(based)) return based

		await this.noteSharedDiagramParts()
		await this.notePackageDiagramData()

		const out: RawPart[][] = []

		for (const ref of refs) {
			const node = this.deck.nodes.get(ref)

			if (node?.kind !== "slide") return refused("notFound", `slide ${String(ref)} is not parsed`)

			const name = writer.allocate("slide", PART_CONTENT_TYPES.slide)

			this.finalParts.set(ref, name)

			const failed = await this.addSlide(ref, node)

			this.finalParts.delete(ref)

			if (failed !== undefined) return failed

			const parts = await exportedParts(writer, name, take, leftOut)

			if (isRefused(parts)) return parts

			out.push(parts)
		}

		return out
	}

	async run(): Promise<SpliceSnapshot | Refused> {
		const { writer, deck } = this
		const presentation = await this.base()

		if (isRefused(presentation)) return presentation

		// Which slides stay, which are new, which go.
		const kept = new Set<string>()
		const added: { ref: SlideRef; node: SlideNode }[] = []

		for (const ref of deck.slides) {
			const node = deck.nodes.get(ref)
			const part = this.index.partOf(ref) ?? node?.part
			const name = part === undefined ? undefined : zipName(part)
			const base = name === undefined ? undefined : this.baseByKey.get(partKey(name))

			// The package's part is this slide's only when the index binds it to this slide: a slide the session holds
			// under a name a save gave another node (deleted while that save landed, then restored) is written anew, as is one
			// a redo read again under another name.
			if (
				base !== undefined &&
				!kept.has(partKey(base.part)) &&
				this.changesOf(base.part)?.change !== "added" &&
				this.index.refOf(modelName(base.part)) === ref &&
				(node === undefined || partKey(zipName(node.part)) === partKey(base.part))
			) {
				kept.add(partKey(base.part))
				this.finalParts.set(ref, base.part)

				continue
			}

			if (node === undefined) return refused("failed", `The new slide ${String(ref)} was not parsed before the save`)

			const own = zipName(node.part)
			const nameOf =
				own !== "" && !writer.opc.has(own) && writer.claim(own) ? own : writer.allocate("slide", PART_CONTENT_TYPES.slide)

			this.finalParts.set(ref, nameOf)
			added.push({ ref, node })
		}

		for (const slide of this.baseSlides) if (!kept.has(partKey(slide.part))) this.removedSlides.add(partKey(slide.part))

		// New slides first, so what a removal takes is judged against every part that stays, copies included (a copy
		// shares its original's pictures and media).
		// Diagram parts more than one slide of the package relates (an edit of one diagram writes parts of its own).
		await this.noteSharedDiagramParts()
		await this.notePackageDiagramData()

		// A slide an undo restored comes first, so its parts take the names they had (its shapes in the history name
		// them), before a copy of it does. A slide written from the model whose diagrams name parts this save adds (a
		// restored slide brings them back) comes after those, so it relates what they are.
		const order = ({ node }: { readonly node: SlideNode }): number =>
			this.restoredByName(node) ? 0 : this.namesAddedDiagramData(node) ? 2 : 1

		for (const { ref, node } of added.sort((a, b) => order(a) - order(b))) {
			const result = await this.addSlide(ref, node)

			if (result !== undefined) return result
		}

		// The layouts the Slide Master view added, copied or removed, and each master's layout list.
		const removedLayouts = await this.layouts()

		if (isRefused(removedLayouts)) return removedLayouts

		const removedParts = [
			...this.baseSlides.filter(slide => this.removedSlides.has(partKey(slide.part))).map(slide => slide.part),
			...removedLayouts
		]
		const planned = removedParts.length > 0 ? await writer.planRemoval(removedParts) : new Set<string>()
		const skipped: string[] = []

		// Changed parts that stay: slides, and any other node (layouts, masters, notes) an op touched.
		for (const [part, change] of this.input.changes.parts) {
			if (change.change !== "changed") continue

			const name = zipName(part)

			if (!writer.exists(name) || writer.isAdded(name)) continue

			if (planned.has(partKey(name))) {
				skipped.push(name)

				continue
			}

			const ref = this.index.refOf(modelName(name))
			const node = ref === undefined ? undefined : deck.nodes.get(ref)

			if (node === undefined) {
				// Notes taken back while the save that wrote them landed and made again since: emit/notes.ts writes them.
				if (ref === undefined && madeNotesPart(deck, name)) continue

				return refused("failed", `The changed part ${part} has no parsed node`)
			}

			const result = await this.spliceNode(node, name, change)

			if (result !== undefined) return result
		}

		// The layout lists of masters no edit rewrote.
		for (const [key, list] of this.layoutLists) {
			const master = this.input.deck.masters
				.map(ref => this.deck.nodes.get(ref))
				.find(node => node !== undefined && partKey(zipName(node.part)) === key)

			if (master !== undefined) writer.editor(zipName(master.part)).replace(list.node, list.markup)
		}

		this.layoutLists.clear()

		// Chart parts a frame no longer names (its chart written into another part), with what only they kept.
		await writer.removeUnrelated((source, relationship) => this.dangling(source, relationship))

		// Parts this session wrote that nothing reaches any more (dom/presentation/prune.ts), with what only they kept.
		const proposed = (this.input.prune ?? []).filter(name => writer.exists(name) && !writer.isAdded(name) && !writer.isReplaced(name))
		// The save's own output is the judge: a part a part it writes names stays.
		const named = await writer.namedByWritten(new Set(proposed.map(name => partKey(name))))
		const prune = proposed.filter(name => !named.has(partKey(name)))

		if (prune.length > 0) await writer.removeWithOrphans(prune, (source, relationship) => this.dangling(source, relationship))

		// Removals last: what they take with them, and the jumps that pointed at them.
		if (removedParts.length > 0) {
			const gone = await writer.removeWithOrphans(removedParts, (source, relationship) => this.dangling(source, relationship))

			for (const name of skipped)
				if (!gone.has(partKey(name))) return refused("failed", `The changed part ${name} stays, but was planned for removal`)
		}

		// The built-in table styles named by the tables this save writes from the model (on added slides, and the
		// edited shapes of changed ones), defined in the deck; an untouched table keeps the deck as it was.
		const styled = new Set<string>()

		for (const { node } of added) builtinTableStyleIds(node.shapes, styled)

		for (const [part, change] of this.input.changes.parts) {
			if (change.change === "removed" || change.shapes.size === 0) continue

			const ref = this.index.refOf(modelName(zipName(part)))
			const node = ref === undefined ? undefined : deck.nodes.get(ref)

			if (node !== undefined) builtinTableStyleIds(node.shapes, styled, change.shapes)
		}

		if (styled.size > 0) await this.tableStyles(styled)

		// The slide size and the masters a theme change added or dropped (emit/design.ts).
		const designResult = await spliceDesign({
			writer,
			deck,
			changes: this.input.changes,
			mainPart: this.mainPart,
			slidePart: ref => this.finalParts.get(ref),
			firstId: this.nextLayoutId,
			addLayout: (node, masterName) => this.addLayout(node, masterName)
		})

		if (designResult !== undefined) return designResult

		const designEditsResult = await this.designEdits()

		if (designEditsResult !== undefined) return designEditsResult

		const presentationResult = await this.presentation(presentation)

		if (presentationResult !== undefined) return presentationResult

		// Notes slides and notes masters the session made or took back, then the comment and author parts.
		const review = {
			writer,
			deck,
			changes: this.input.changes,
			mainPart: this.mainPart,
			slidePart: (ref: SlideRef) => this.finalParts.get(ref),
			slideId: (ref: SlideRef) => this.writtenIds.get(ref),
			refOf: (part: string) => this.index.refOf(part)
		}
		const notesResult = await spliceNotes(review)

		if (notesResult !== undefined) return notesResult

		const commentsResult = await spliceComments(review)

		if (commentsResult !== undefined) return commentsResult

		await this.appProperties()

		await this.diagramLinks()

		const { changes } = await writer.changes()
		const copies = this.source.archive.entries.length - (changes.replace?.length ?? 0) - (changes.remove?.length ?? 0)
		const sections =
			this.writtenSections ??
			deck.sections.map(section => ({
				name: section.name,
				id: section.id,
				slides: section.slides.flatMap(ref => {
					const part = this.finalParts.get(ref)

					return part === undefined ? [] : [modelName(part)]
				})
			}))

		return {
			kind: "snapshot",
			revision: this.input.revision,
			changes,
			copies,
			expectation: {
				slides: this.written,
				slideParts: deck.slides.flatMap(ref => {
					const part = this.finalParts.get(ref)

					return part === undefined ? [] : [modelName(part)]
				}),
				sections,
				mainPart: this.mainPart,
				inheritedMissing: [...writer.inheritedMissing],
				seeded: writer.seeded
			},
			notices: [...this.notices, ...writer.notices],
			source: this.source
		}
	}

	// The layouts the Slide Master view changed (presentation "layoutList"): each master the package has (one a design
	// adds in this save is the design step's, which writes its list as the model has it) gets its p:sldLayoutIdLst in
	// the model's order, its kept entries as written, a new layout's part written (a copy from its source's markup, else
	// from the model) and related; the parts of the layouts it no longer lists are returned for removal. Ids stay unique
	// across the masters and their layouts.
	private async layouts(): Promise<string[] | Refused> {
		const { writer, deck } = this

		if (!this.input.changes.presentation.has("layoutList")) return []

		const presentation = await writer.loadDocument(this.mainPart)
		const pr = partReader(presentation)
		const mainRelationships = await writer.opc.relationships(this.mainPart)
		let next = FIRST_LAYOUT_ID

		// Masters and layouts share one id space (ECMA-376 Part 1 §19.2.1.34, §19.3.1.41): every id the package lists is
		// taken, the layout lists of masters this step leaves as they are among them.
		for (const entry of pr.children(pr.child(presentation.documentElement(), G.P, "sldMasterIdLst"), G.P, "sldMasterId")) {
			next = Math.max(next, (pr.int(entry, "id") ?? 0) + 1)

			const rId = pr.rel(entry, "id")
			const target = rId === undefined ? undefined : mainRelationships.byId(rId)

			if (target?.partName === undefined || target.external || !writer.opc.has(target.partName)) continue

			for (const id of layoutIdsOf(await writer.loadDocument(target.partName))) next = Math.max(next, id + 1)
		}

		const masters: {
			readonly node: SlideNode
			readonly name: string
			readonly document: XmlDocument
			readonly entries: BaseSlide[]
		}[] = []

		for (const ref of deck.masters) {
			const node = deck.nodes.get(ref)

			if (node === undefined) continue

			const name = zipName(node.part)

			// A master the package lacks (a design adds it in this save) is left to the design step.
			if (!writer.opc.has(name) || this.index.refOf(modelName(name)) !== ref) continue

			const document = await writer.loadDocument(name)
			const relationships = await writer.opc.relationships(name)
			const r = partReader(document)
			const entries: BaseSlide[] = []

			await writer.loadRelationships(name)

			for (const entry of r.children(r.child(document.documentElement(), G.P, "sldLayoutIdLst"), G.P, "sldLayoutId")) {
				const id = r.int(entry, "id") ?? 0
				const rId = r.rel(entry, "id")
				const target = rId === undefined ? undefined : relationships.byId(rId)

				// A master the presentation does not list (a damaged deck's) takes its layouts' ids too.
				next = Math.max(next, id + 1)

				if (rId !== undefined && target?.partName !== undefined && !target.external)
					entries.push({ id, rId, part: target.partName, node: entry })
			}

			masters.push({ node, name, document, entries })
		}

		// The package's layout parts the model keeps (parsed once, whichever masters list them).
		const held = new Set<string>()

		for (const ref of deck.layouts) {
			const part = this.index.partOf(ref)

			if (part === undefined) continue

			const name = zipName(part)

			if (writer.opc.has(name) && this.changesOf(name)?.change !== "added") held.add(partKey(name))
		}

		const removed: string[] = []

		for (const { node: master, name, document, entries } of masters) {
			const r = partReader(document)
			const root = document.documentElement()
			const list = r.child(root, G.P, "sldLayoutIdLst")
			const byKey = new Map<string, BaseSlide>()

			for (const entry of entries) {
				const key = partKey(entry.part)

				if (!byKey.has(key)) byKey.set(key, entry)
			}

			const used = new Set<BaseSlide>()
			const p = r.namespaces.prefixFor(root, P_MAIN) ?? "p"
			const rel = r.namespaces.prefixFor(root, URIS["r"] ?? "") ?? "r"
			const q = (local: string): string => (p === "" ? local : `${p}:${local}`)
			const markupOf = (entry: BaseSlide): string =>
				decodeUtf8(document.bytes.subarray(document.start(entry.node), document.end(entry.node)))
			const markups: string[] = []
			// The new list's entries in order, undefined for one written here.
			const kept: (BaseSlide | undefined)[] = []

			for (const ref of deck.layouts) {
				const layout = deck.nodes.get(ref)

				if (layout?.parent !== master.ref) continue

				const indexed = this.index.partOf(ref)
				const own = indexed === undefined ? undefined : zipName(indexed)
				const base = own === undefined ? undefined : byKey.get(partKey(own))

				if (base !== undefined && !used.has(base) && this.changesOf(base.part)?.change !== "added") {
					used.add(base)
					markups.push(markupOf(base))
					kept.push(base)

					continue
				}

				if (next > LAST_LAYOUT_ID) return refused("tooLarge", "No free layout id")

				// A layout of the package this master does not list (a damaged deck's, reached through its slides): its
				// part as it is, listed here.
				const written = own !== undefined && held.has(partKey(own)) ? own : await this.addLayout(layout, name)

				if (isRefused(written)) return written

				const rId = writer.relate(name, written, LAYOUT_RELATIONSHIP)

				markups.push(`<${q("sldLayoutId")} id="${String(next++)}" ${rel}:id="${escapeAttribute(rId)}"/>`)
				kept.push(undefined)
			}

			for (const entry of entries) {
				if (used.has(entry)) continue

				// A part listed twice, or by another master too: the model keeps it, so does this list.
				if (held.has(partKey(entry.part))) {
					markups.push(markupOf(entry))
					kept.push(entry)

					continue
				}

				removed.push(entry.part)
			}

			const changed = kept.length !== entries.length || kept.some((entry, index) => entry !== entries[index])

			if (!changed) continue
			if (list < 0) return refused("malformed", `The master ${name} has no p:sldLayoutIdLst`)

			this.layoutLists.set(partKey(name), {
				node: list,
				markup: `<${q("sldLayoutIdLst")}>${markups.join("")}</${q("sldLayoutIdLst")}>`
			})
		}

		this.nextLayoutId = next

		return removed
	}

	// A layout new in this save under its model name: a copy of the layout it duplicates (its relationships, its master
	// with them; the copy's edits spliced in), or written whole from the model and related to its master.
	private async addLayout(node: SlideNode, masterName: string): Promise<string | Refused> {
		const writer = this.writer
		const own = zipName(node.part)

		if (own === "" || writer.opc.has(own) || !writer.claim(own)) return refused("failed", `The new layout's part ${node.part} is taken`)

		// A layout restored by an undo after the save it was deleted in: its parts' bytes as the session holds them.
		if (node.src?.format === "pptx" && isRawPart(node.src.part)) {
			const raw = this.source.raw?.part(node.src.part)

			if (raw === undefined) return refused("stale", `The restored layout ${node.src.part} is not held`)

			const refusal = await this.addRawSlide(own, node, raw, undefined)

			if (refusal !== undefined) return refusal

			await this.retarget(own, masterName, "slideMaster", MASTER_RELATIONSHIP)

			return own
		}

		const original =
			node.src?.format === "pptx" && node.src.epoch === this.index.epoch && !isRawPart(node.src.part)
				? zipName(node.src.part)
				: undefined

		// A copy of a layout of a master the design step adds in this save copies the part as that step wrote it.
		const designed = original !== undefined && !writer.opc.has(original) && writer.isAdded(original)

		if (original !== undefined && (writer.opc.has(original) || designed)) {
			writer.add(
				own,
				writer.typeOf(original) ?? PART_CONTENT_TYPES.slideLayout,
				designed ? encodeUtf8(await writer.writtenText(original)) : await writer.opc.read(original)
			)
			await writer.copyRelationships(original, own, original, own)

			const relationships = designed
				? new Relationships(
						(await writer.loadRelationships(original))
							.all()
							.map(relationship => ({ ...relationship, partName: relationship.external ? undefined : relationship.target }))
					)
				: await writer.opc.relationships(original)
			this.reserveHeld(own, original)

			const refusal = await this.writeFromSource(own, node, modelName(original), relationships, this.index.epoch, false)

			if (refusal !== undefined) return refusal

			await this.restoreHeld(own, node, [own, original])
			await writer.dropUnnamedCopies(own)

			return own
		}

		if (node.src !== undefined) return refused("stale", `The new layout ${node.part} reads from markup no longer held`)

		await writer.loadRelationships(own)
		writer.add(own, PART_CONTENT_TYPES.slideLayout, undefined)

		const drawings = await this.diagramDrawings(own, node.shapes, 0)

		if (drawings !== undefined) return drawings

		writer.relate(own, masterName, MASTER_RELATIONSHIP)

		const context: EmitContext = {
			deck: this.deck,
			document: undefined,
			parts: writer.api(modelName(own)),
			mode: "model",
			slidePart: this.slidePart,
			dispatch,
			...(this.source.raw === undefined ? {} : { rawDocument: this.source.raw.document.bind(this.source.raw) })
		}
		const result = markupOf(slideRoot(context, node))

		if (isRefused(result)) return result

		writer.replace(own, concatBytes([encodeUtf8(XML_DECLARATION), assemble(undefined, result)]))
		this.expect(own, node)

		await this.restoreHeld(own, node, [own])

		return own
	}

	// A surviving part's relationship to a removed slide: a slide jump becomes "next slide" (reported); the
	// presentation's own (its slide list, custom shows) are rebuilt; anything else loses the relationship.
	private async dangling(source: string, relationship: PendingRelationship): Promise<void> {
		const writer = this.writer

		if (partKey(source) === partKey(this.mainPart)) {
			;(await writer.loadRelationships(source)).remove(relationship.id)

			return
		}

		const jump = relationshipKind(relationship.type) === "slide"

		await writer.drop(source, relationship.id, jump ? this.index.refOf(modelName(relationship.target)) : undefined)

		if (jump) this.jumpToNext(source, relationship.id)
	}

	// The links to slides of the diagram parts this save writes. A diagram an undo or a copy put back names a slide by an id
	// its part may not relate: one dropped with the slide, or held for the part (restoreMedia). Related again while the slide
	// is in the deck, a jump to the next slide else; and never related as one of the diagram's pictures.
	private async diagramLinks(): Promise<void> {
		const { writer } = this

		for (const source of writer.linkingParts()) {
			const text = await writer.writtenText(source)

			if (!/<(?:[\w.-]+:)?hlink(?:Click|Hover|MouseOver)\b/u.test(text)) continue

			const r = partReader(parseXml(encodeUtf8(text)))
			const edit = await writer.loadRelationships(source)

			for (let node = 1; node < r.document.count; node++) {
				if (r.group(node) !== G.A || !/^hlink(Click|Hover|MouseOver)$/u.test(r.local(node))) continue

				const id = r.rel(node, "id")

				if (id === undefined || id === "") continue

				const related = edit.byId(id)

				if (related !== undefined) {
					if (related.external || relationshipKind(related.type) === "slide") continue
					if (writer.typeOf(related.target) !== PART_CONTENT_TYPES.slide) continue

					edit.remove(id)
					edit.restore(SLIDE_RELATIONSHIP, related.target, id)

					continue
				}

				const slide = droppedJump(this.deck, source, id)
				const held = writer.lostJumps.find(lost => partKey(lost.source) === partKey(source) && lost.relationship.id === id)

				if (slide === undefined && held === undefined && r.attr(node, "action")?.startsWith("ppaction://hlinksldjump") !== true)
					continue

				const part =
					slide !== undefined
						? this.finalParts.get(slide)
						: held === undefined
							? undefined
							: this.restoredSlide(held.relationship.target)

				if (part === undefined) this.jumpToNext(source, id)
				else edit.restore(SLIDE_RELATIONSHIP, part, id)
			}
		}
	}

	// The links of `source` that name relationship `id` written as jumps to the next slide.
	private jumpToNext(source: string, id: string): void {
		const link = `${partKey(source)}|${id}`

		if (this.jumped.has(link)) return

		this.jumped.add(link)
		this.writer.patchAfter(source, (document, editor) => {
			const r = partReader(document)

			for (let node = 1; node < document.count; node++) {
				// A view's slide list entry (p:sldLst/p:sld in viewProps) goes with the slide.
				if (r.is(node, G.P, "sld") && r.rel(node, "id") === id) {
					editor.remove(node)

					continue
				}

				if (r.group(node) !== G.A || !/^hlink(Click|Hover|MouseOver)$/u.test(r.local(node))) continue
				if (r.rel(node, "id") !== id) continue

				linkToNextSlide(editor, document, node, id)
			}
		})
		this.notices.push({ kind: "jumpRetargeted", part: modelName(source) })
	}

	// A slide new in this save: a copy of the slide it duplicates (with its notes, comments, charts and diagrams
	// copied, its layout and media shared), or written whole from the model.
	private async addSlide(ref: SlideRef, node: SlideNode): Promise<Refused | undefined> {
		const writer = this.writer
		const name = this.finalParts.get(ref)

		if (name === undefined) return refused("failed", "A new slide without a part name")

		// What the session holds for the slide (a paste's relationships, media a save let go of) is held under this name.
		const own = zipName(node.part)

		const original = node.src?.format === "pptx" && node.src.epoch === this.index.epoch ? zipName(node.src.part) : undefined
		const layoutPart = node.parent === undefined ? undefined : this.index.partOf(node.parent)

		// A slide restored by an undo after the save it was deleted in: its parts' bytes as the session holds them.
		if (node.src?.format === "pptx" && isRawPart(node.src.part)) {
			const raw = this.source.raw?.part(node.src.part)

			if (raw === undefined) return refused("stale", `The restored slide ${node.src.part} is not held`)

			return this.addRawSlide(name, node, raw, layoutPart)
		}

		if (original !== undefined && writer.opc.has(original)) {
			const notes = node.notes === undefined ? undefined : this.deck.nodes.get(node.notes)
			// The copy's notes slide is written under the name the model gave it (the rebase finds it there).
			const notesName = notes === undefined ? undefined : zipName(notes.part)

			writer.add(name, writer.typeOf(original) ?? PART_CONTENT_TYPES.slide, await writer.opc.read(original))
			// The package's notes slide unless the copy was made without notes (its source had none then: an undo since
			// the last save may have left the package's, and the source may have notes again now). Notes not read yet
			// are still the source's: copied.
			const notesGone = notes === undefined && copiedWithoutNotes(this.deck, ref)

			await writer.copyRelationships(
				original,
				name,
				original,
				name,
				relationship => (relationshipKind(relationship.type) === "notesSlide" ? notesName : undefined),
				relationship => !notesGone || relationshipKind(relationship.type) !== "notesSlide"
			)
			this.reserveHeld(name, own)
			this.reserveHeld(name, original)

			const refusal = await this.writeFromSource(
				name,
				node,
				modelName(original),
				await writer.opc.relationships(original),
				this.index.epoch,
				true
			)

			if (refusal !== undefined) return refusal

			// Relationships an element pasted onto the copy names, then those of one pasted onto its source (not saved since),
			// which the copy's markup names too.
			await this.restoreHeld(name, node, [own, original])
			await writer.dropUnnamedCopies(name)

			const lost = await this.lostRelationship(name, await writer.opc.read(original), [own, original])

			if (lost !== undefined) return lost

			if (layoutPart !== undefined) await this.retargetLayout(name, layoutPart)

			// Its notes slide, with the notes node's edits spliced in.
			const copiedNotes = (await writer.loadRelationships(name))
				.all()
				.find(relationship => relationshipKind(relationship.type) === "notesSlide")

			// Notes the session made (no source: a save wrote them from the model, and the rebase left them so) are
			// written from the model under the copy's notes name, as any made notes slide is (emit/notes.ts).
			if (notes !== undefined && notes.src === undefined) return undefined

			if (notes !== undefined && copiedNotes !== undefined && !copiedNotes.external) {
				const source = notes.src?.format === "pptx" && notes.src.epoch === this.index.epoch ? zipName(notes.src.part) : undefined
				const sourceNotes = (await writer.opc.relationships(original)).all.find(
					relationship => relationshipKind(relationship.type) === "notesSlide"
				)

				if (source === undefined || sourceNotes?.partName === undefined || partKey(sourceNotes.partName) !== partKey(source))
					return refused("failed", `The notes of the copied slide ${modelName(original)} are not its source's`)

				return this.writeFromSource(
					copiedNotes.target,
					notes,
					modelName(source),
					await writer.opc.relationships(source),
					this.index.epoch,
					false
				)
			}

			return undefined
		}

		await writer.loadRelationships(name)
		this.reserveHeld(name, own)
		writer.add(name, PART_CONTENT_TYPES.slide, undefined)

		if (layoutPart === undefined) return refused("failed", "A new slide without a layout")

		// First, while the new part's relationship ids are all free: the ones its diagrams' data parts name.
		const drawings = await this.diagramDrawings(name, node.shapes, 0)

		if (drawings !== undefined) return drawings

		writer.relate(name, zipName(layoutPart), LAYOUT_RELATIONSHIP)

		// The parts the session holds resolve here too (a diagram inserted on a slide added since the last save).
		const context: EmitContext = {
			deck: this.deck,
			document: undefined,
			parts: writer.api(modelName(name)),
			mode: "model",
			slidePart: this.slidePart,
			dispatch,
			...(this.source.raw === undefined ? {} : { rawDocument: this.source.raw.document.bind(this.source.raw) })
		}
		const result = markupOf(slideRoot(context, node))

		if (isRefused(result)) return result

		writer.replace(name, concatBytes([encodeUtf8(XML_DECLARATION), assemble(undefined, result)]))
		this.expect(name, node)

		// Relationships an element pasted onto the new slide names.
		await this.restoreHeld(name, node, [own])

		return undefined
	}

	// The jumps of markup held for the part `owners` name, whose slides or relationships a save since may have let go of.
	private heldJumps(owners: readonly string[], own?: HeldJumps["own"], absent: readonly string[] = []): HeldJumps {
		const dropped = owners.flatMap(owner => [droppedRelationshipIds(this.deck, owner), heldRelationshipIds(this.deck, owner)])

		return {
			...(own === undefined ? {} : { own }),
			dropped: id => dropped.some(ids => ids.has(id)),
			gone: part => !this.writer.opc.has(part) && !absent.some(name => partKey(zipName(name)) === partKey(part))
		}
	}

	// The relationship ids held for `owner` taken in `name`'s relationships: markup written into `name` may name them
	// (restoreHeld), so no part this save relates on the way is given one.
	private reserveHeld(name: string, owner: string): void {
		const edit = this.writer.relationshipsOf(name)

		for (const id of heldRelationshipIds(this.deck, owner)) {
			if (edit.byId(id) !== undefined) continue

			edit.restore("", "", id)
			edit.remove(id)
		}
	}

	// What the session holds for `owners` (a part under the names it had, the one it is copied from) that `name`'s
	// written markup names, related under the ids it names them by; the first owner holding an id has it.
	private async restoreHeld(name: string, node: SlideNode, owners: readonly string[]): Promise<void> {
		const held = [...new Set(owners.map(owner => partKey(owner)))].filter(owner => this.writer.hasReleasedMedia(owner))

		if (held.length === 0) return

		const text = await this.writer.writtenText(name)

		for (const owner of held) await this.restoreNamed(name, node, text, owner)
	}

	private async restoreNamed(name: string, node: SlideNode, text: string, owner: string): Promise<void> {
		const shown = new Set<string>()

		walk(node.shapes, ({ frame }) => {
			if (frame?.kind === "smartart" && frame.drawing !== undefined) shown.add(partKey(zipName(frame.drawing)))
		})

		this.writer.restoreMedia(name, text, owner, false, false, await this.writer.unshownDrawings(name, owner, shown))
	}

	// An id the session held or dropped for one of `owners` (restoreHeld) that the written markup names and the part does
	// not relate, unless the markup it was made from (`source`) named it: gate 2 takes one it was not seeded with as the
	// source's own. One nothing was ever held under was dead in the file already. A link to a slide (of a shape kept whole in
	// mc:AlternateContent an undo put back) is related again while the slide is in the deck, else goes to the next slide; any
	// other refuses the save.
	private async lostRelationship(name: string, source: Uint8Array, owners: readonly string[]): Promise<Refused | undefined> {
		const ids = new Set(
			this.writer
				.relationshipsOf(name)
				.all()
				.map(relationship => relationship.id)
		)
		const text = await this.writer.writtenText(name)

		if ([...text.matchAll(NAMED_RELATIONSHIP)].every(([, id]) => ids.has(id ?? ""))) return undefined

		const before = namedRelationshipIds(source)
		const held = owners.flatMap(owner => [heldRelationshipIds(this.deck, owner), droppedRelationshipIds(this.deck, owner)])
		const lost = [...namedRelationshipIds(encodeUtf8(text))].filter(
			id => !ids.has(id) && !before.has(id) && held.some(each => each.has(id))
		)

		for (const id of lost) {
			const jump = owners.map(owner => droppedJump(this.deck, owner, id)).find(ref => ref !== undefined)

			if (jump === undefined) return refused("proofFailed", `/${name} names the relationship ${id}, which it does not have`)

			const part = this.finalParts.get(jump)

			if (part === undefined) this.jumpToNext(name, id)
			else this.writer.relationshipsOf(name).restore(SLIDE_RELATIONSHIP, part, id)
		}

		return undefined
	}

	// A slide written from the model relates every part its diagrams name: a diagram whose data is a package part
	// names its drawing by a relationship of the slide (dsp:dataModelExt@relId, MS-ODRAWXML §2.3.4), which the new part
	// takes under that id (the frame's drawing is its target). A held data part is the diagram emitter's to write.
	private async noteSharedDiagramParts(): Promise<void> {
		let held = false

		for (const node of this.deck.nodes.values())
			walk(node.shapes, shape => {
				const frame = shape.frame

				if (
					frame?.kind === "smartart" &&
					(isRawPart(frame.data) || isRawPart(frame.layout) || isRawPart(frame.style) || isRawPart(frame.colors))
				)
					held = true
			})

		// Only a save that writes a diagram's parts asks.
		if (!held) {
			noteSharedDiagramParts(this.deck, new Set())

			return
		}

		const seen = new Map<string, number>()

		for (const slide of this.baseSlides)
			for (const relationship of (await this.writer.opc.relationships(slide.part)).all)
				if (
					!relationship.external &&
					relationship.partName !== undefined &&
					DIAGRAM_KINDS.has(relationshipKind(relationship.type) ?? "")
				)
					seen.set(partKey(relationship.partName), (seen.get(partKey(relationship.partName)) ?? 0) + 1)

		noteSharedDiagramParts(this.deck, new Set([...seen].filter(([, count]) => count > 1).map(([key]) => key)))
	}

	// The package diagram data the frames of the slides this save writes name (held data: the package part it was read
	// from): its drawing relationship id for the emitter, and its document and picture targets, for data written into
	// parts of its own (a slide that holds that id for another part, a part another diagram shares).
	private async notePackageDiagramData(): Promise<void> {
		const names = new Set<string>()
		const changed = new Set([...this.input.changes.parts.keys()].map(part => partKey(part)))
		const nodes = [...this.deck.nodes.values()]
		let writes = false

		// Only a save that writes a slide with a diagram reads them (every diagram's: a copy names its source's).
		for (const node of nodes)
			if (changed.has(partKey(node.part)) || this.finalParts.has(node.ref))
				walk(node.shapes, shape => {
					if (shape.frame?.kind === "smartart") writes = true
				})

		if (!writes) {
			notePackageDiagramData(this.deck, new Map())

			return
		}

		for (const node of nodes) {
			walk(node.shapes, shape => {
				const frame = shape.frame

				if (frame?.kind !== "smartart") return

				// Held data with pictures of its own names them through its package part's relationships.
				const data = isRawPart(frame.data) ? diagramRelationshipOwner(this.deck, frame.data) : frame.data

				if (data !== undefined) names.add(data)
			})
		}

		const out = new Map<string, PackageDiagramData>()

		// Parts a slide an undo restored holds (this save writes them back), as the session holds them.
		for (const node of nodes) {
			if (node.src?.format !== "pptx" || !isRawPart(node.src.part)) continue

			for (const part of this.source.raw?.parts?.(node.src.part) ?? []) {
				if (!names.has(part.name) || out.has(part.name.toLowerCase())) continue

				let document: XmlDocument

				try {
					document = parseXml(part.bytes)
				} catch {
					continue
				}

				const relationships = part.rels === undefined ? new Relationships([]) : parseRelationships(part.rels, zipName(part.name))
				const relId = diagramDrawingRelId(document)

				if (relId !== undefined) notePackageDrawingRel(this.deck, part.name, relId)

				out.set(part.name.toLowerCase(), {
					document,
					targets: new Map(
						relationships.all.flatMap(relationship =>
							relationship.external || relationship.partName === undefined
								? []
								: [[relationship.id, `/${relationship.partName}`] as const]
						)
					)
				})
			}
		}

		for (const name of names) {
			const zip = zipName(name)

			if (out.has(name.toLowerCase())) continue

			const targets = new Map<string, string>()
			let document: XmlDocument

			if (this.writer.opc.has(zip)) {
				document = await this.writer.loadDocument(zip)

				for (const relationship of (await this.writer.opc.relationships(zip)).all)
					if (!relationship.external && relationship.partName !== undefined)
						targets.set(relationship.id, `/${relationship.partName}`)
			} else {
				// One a save let go of, named again by an undo or a redo.
				const held = carriedPart(this.deck, zip)

				if (held === undefined) continue

				try {
					document = parseXml(held.bytes)
				} catch {
					continue
				}

				for (const { id, name: target, external } of held.relationships) if (!external) targets.set(id, modelName(zipName(target)))
			}

			const relId = diagramDrawingRelId(document)

			if (relId !== undefined) notePackageDrawingRel(this.deck, name, relId)

			out.set(name.toLowerCase(), { document, targets })
		}

		notePackageDiagramData(this.deck, out)
	}

	// Whether the slide is one an undo restored under the name it had (no copy of one).
	private restoredByName(node: SlideNode): boolean {
		const raw = node.src?.format === "pptx" && isRawPart(node.src.part) ? this.source.raw?.part(node.src.part) : undefined

		return raw !== undefined && partKey(zipName(raw.name)) === partKey(zipName(node.part))
	}

	// The part this save writes a slide an undo restored to, by the one it had (`part`), written yet or not.
	private restoredSlide(part: string): string | undefined {
		for (const [ref, name] of this.finalParts) {
			const node = this.deck.nodes.get(ref)

			if (node !== undefined && partKey(zipName(node.part)) === partKey(part) && this.restoredByName(node)) return name
		}

		return undefined
	}

	private namesAddedDiagramData(node: SlideNode): boolean {
		let found = false

		walk(node.shapes, shape => {
			const frame = shape.frame

			if (frame?.kind === "smartart" && !isRawPart(frame.data) && !this.writer.opc.has(zipName(frame.data))) found = true
		})

		return found
	}

	private async diagramDrawings(name: string, shapes: readonly ShapeNode[], depth: number): Promise<Refused | undefined> {
		if (depth > MAX_DIAGRAM_DEPTH) return refused("tooDeep", "groups nested past the writer's depth")

		for (const shape of shapes) {
			if (shape.children !== undefined) {
				const nested = await this.diagramDrawings(name, shape.children, depth + 1)

				if (nested !== undefined) return nested
			}

			const frame = shape.frame

			if (frame?.kind !== "smartart" || frame.drawing === undefined || isRawPart(frame.data) || isRawPart(frame.drawing)) continue

			const data = zipName(frame.data)
			const drawing = zipName(frame.drawing)

			if (!this.writer.exists(data) || !this.writer.exists(drawing)) continue

			const relId = diagramDrawingRelId(await this.writer.loadDocument(data))

			if (relId === undefined) continue

			const edit = this.writer.relationshipsOf(name)
			const held = edit.all().find(relationship => relationship.id === relId)

			if (held !== undefined) {
				if (held.external || partKey(held.target) !== partKey(drawing))
					return refused("failed", `Two diagrams of ${modelName(name)} name relationship ${relId} for different drawings`)

				continue
			}

			// Under the id the data names, one held for an undo included.
			edit.restore(DIAGRAM_DRAWING_RELATIONSHIP, drawing, relId)
		}

		return undefined
	}

	// The slide as gate 2 expects it to read back.
	private expect(name: string, node: SlideNode): void {
		const layout = node.parent === undefined ? undefined : this.index.partOf(node.parent)
		// A removed slide has no part: a jump to it reads back as "next slide" (what the removal writes).
		const partOf = (ref: SlideRef): string | undefined =>
			this.slidePart(ref) ?? (this.baseRefs.has(ref) ? undefined : this.index.partOf(ref))

		this.written.push(normalSlide(modelName(name), node, layout, partOf))
	}

	// A new part written from the markup it was made from (a copy's source, a held part), with its node's model spliced
	// in: holes copy that markup, so what the model does not hold stays. `sourcePart` and `relationships` are the
	// source's (what the node's refs name); `copy` gives a copied slide its own p14:creationId.
	private async writeFromSource(
		name: string,
		node: SlideNode,
		sourcePart: string,
		relationships: Relationships,
		epoch: number,
		copy: boolean,
		jumps?: HeldJumps
	): Promise<Refused | undefined> {
		const writer = this.writer
		const document = await writer.loadDocument(name)
		const refusal = checkPrefixes(document, name)

		if (refusal !== undefined) return refusal

		const pristine = readPristine(writer, this.index, this.baseRefs, node, sourcePart, document, relationships, epoch, jumps)
		const context = this.context(document, modelName(name), pristine, relationships)
		const r = partReader(document)
		const overlay: Overlay = new Map()

		// A copied slide gets its own p14:creationId (PowerPoint tells slides apart by it).
		if (copy) {
			for (let at = 1; at < document.count; at++) {
				if (r.is(at, G.P14, "creationId")) {
					const id = creationId(count =>
						Uint32Array.from({ length: count }, (_, k) => crcWord(`${name}:${String(k)}:${r.attr(at, "val") ?? ""}`))
					)

					overlay.set(at, `<${document.name(at)}${unprefixedAttributes(document, at, "val")} val="${String(id)}"/>`)
				}
			}
		}

		const alternates = alternateXfrms(context, node.shapes)

		if (isRefused(alternates)) return alternates

		for (const [at, markup] of alternates) overlay.set(at, markup)

		const result = markupOf(slideRoot(context, node))

		if (isRefused(result)) return result

		const root = document.documentElement()

		writer.replace(
			name,
			concatBytes([
				document.bytes.subarray(0, document.start(root)),
				assemble(document, result, overlay),
				document.bytes.subarray(document.end(root))
			])
		)
		this.expect(name, node)

		return undefined
	}

	// A master the design step added from the markup the session holds (a gallery theme's, or one another deck's slides
	// brought with Keep Source Formatting): its edits since, and its layouts', written over the added parts under the
	// relationships the step gave them (an untouched one stays as it was).
	private async designEdits(): Promise<Refused | undefined> {
		for (const design of [...galleryDesigns(this.deck).values(), ...foreignDesigns(this.deck).values()]) {
			if (!this.deck.masters.includes(design.master)) continue

			for (const each of [design.master, ...design.layouts]) {
				const node = this.deck.nodes.get(each)
				const name = node === undefined ? "" : zipName(node.part)

				if (node?.src?.format !== "pptx" || !this.writer.isAdded(name) || !this.input.changes.parts.has(node.part)) continue

				const relationships = new Relationships(
					(await this.writer.loadRelationships(name))
						.all()
						.map(relationship => ({ ...relationship, partName: relationship.external ? undefined : relationship.target }))
				)
				const refusal = await this.writeFromSource(name, node, modelName(name), relationships, node.src.epoch, false)

				if (refusal !== undefined) return refusal
			}
		}

		return undefined
	}

	// A slide (or a layout) restored by an undo after the save that removed it, from the parts the session holds
	// (RawSources.parts: the slide first, then the parts it owned and the shared ones its removal took). Every held part
	// the slide reaches is written again under a free name (the notes slide under its node's), with the relationships
	// between them rewritten; a shared one the package still has with the same bytes, or another restored slide brought
	// back, is reused. A relationship to a part that is neither held nor in the package refuses the save (never a dangling
	// relationship); one to a slide gone since becomes a "next slide" jump, as a removal writes it. One the source itself
	// lacked (RawPart.absent) is written back as the source had it.
	private async addRawSlide(name: string, node: SlideNode, raw: RawPart, layoutPart: string | undefined): Promise<Refused | undefined> {
		const writer = this.writer
		const src = node.src?.format === "pptx" ? node.src : undefined
		const held = (src === undefined ? undefined : this.source.raw?.parts?.(src.part)) ?? [raw]
		const slide = held[0] ?? raw
		const byKey = new Map(held.map(part => [partKey(zipName(part.name)), part]))
		const relationshipsOf = new Map<string, Relationships>()
		const relsOf = (part: RawPart): Relationships => {
			const key = partKey(zipName(part.name))
			let relationships = relationshipsOf.get(key)

			if (relationships === undefined) {
				relationships = part.rels === undefined ? new Relationships([]) : parseRelationships(part.rels, zipName(part.name))
				relationshipsOf.set(key, relationships)
			}

			return relationships
		}
		const slideKey = partKey(zipName(slide.name))
		const notesNode = node.notes === undefined ? undefined : this.deck.nodes.get(node.notes)
		// The held parts the slide reaches, in order; owned ones (reached by a copied kind) are always written anew.
		const reached: RawPart[] = []
		const owned = new Set<string>()
		const seen = new Set<string>([slideKey])
		let notesKey: string | undefined
		// The held slide's notes when the slide has none now (an undo took them away): neither written nor related.
		const notesGone = (part: RawPart, relationship: { readonly type: string }): boolean =>
			notesNode === undefined && partKey(zipName(part.name)) === slideKey && relationshipKind(relationship.type) === "notesSlide"
		const walk = (part: RawPart): void => {
			for (const relationship of relsOf(part).all) {
				if (relationship.external || relationship.partName === undefined || notesGone(part, relationship)) continue

				const key = partKey(relationship.partName)
				const target = byKey.get(key)

				if (target === undefined) continue
				if (copiedKind(relationship.type)) owned.add(key)
				if (partKey(zipName(part.name)) === slideKey && relationshipKind(relationship.type) === "notesSlide") notesKey = key
				if (seen.has(key)) continue

				seen.add(key)
				reached.push(target)
				walk(target)
			}
		}

		walk(slide)

		// Written names, by held part key.
		const names = new Map<string, string>([[slideKey, name]])
		const reused = new Set<string>()

		for (const part of reached) {
			const key = partKey(zipName(part.name))
			const heldName = zipName(part.name)
			const entry = writer.opc.entry(heldName)

			if (
				!owned.has(key) &&
				entry !== undefined &&
				writer.exists(heldName) &&
				entry.uncompressedSize === part.bytes.length &&
				entry.crc32 === crc32(part.bytes)
			) {
				names.set(key, entry.name)
				reused.add(key)

				continue
			}

			// One another slide this save restores shares: written with that one.
			const shared = owned.has(key) ? undefined : this.restoredShared.get(key)

			if (shared !== undefined && sameBytes(shared.bytes, part.bytes)) {
				names.set(key, shared.name)
				reused.add(key)

				continue
			}

			// One a slide written before names by what the session held for it (restoreHeld).
			if (!owned.has(key) && writer.adds(heldName, part.bytes)) {
				names.set(key, heldName)
				reused.add(key)

				continue
			}

			const wanted = key === notesKey && notesNode !== undefined ? zipName(notesNode.part) : heldName
			const written =
				!writer.opc.has(wanted) && writer.claim(wanted) ? wanted : writer.allocate(undefined, part.contentType, heldName)

			names.set(key, written)
			if (!owned.has(key)) this.restoredShared.set(key, { name: written, bytes: part.bytes })
		}

		const gone: { source: string; relationship: PendingRelationship }[] = []
		// The layout the slide is on now: its held relationships may name one the package no longer has.
		const layout = node.kind === "slide" && node.parent !== undefined ? this.deck.nodes.get(node.parent) : undefined
		const parent = layout === undefined ? undefined : zipName(layout.part)
		const api = writer.api(name)

		for (const part of [slide, ...reached]) {
			const key = partKey(zipName(part.name))
			const written = names.get(key)

			if (written === undefined || reused.has(key)) continue

			writer.add(written, part.contentType, part.bytes)
			if (partKey(written) === partKey(zipName(part.name))) writer.restored.add(partKey(written))

			const edit = await writer.loadRelationships(written)
			const relationships = relsOf(part).all
			const given = new Set<string>()

			writer.seed(written, relationships)

			for (const relationship of relationships) {
				let target = relationship.external ? relationship.target : relationship.partName

				if (target === undefined || notesGone(part, relationship)) continue

				if (!relationship.external) {
					const mapped =
						names.get(partKey(target)) ??
						(relationshipKind(relationship.type) === "slide" ? this.restoredSlide(target) : undefined)

					if (mapped !== undefined) {
						target = mapped
					} else if (!writer.exists(target) && inherited(part, target)) {
						// The source already lacked it when the part was held: written back as it was (gate 2: inherited).
						writer.inheritedMissing.add(partKey(target))
					} else if (!writer.exists(target) && parent !== undefined && relationshipKind(relationship.type) === "slideLayout") {
						target = parent
					} else if (api.has?.(target) !== true) {
						if (relationshipKind(relationship.type) !== "slide")
							return refused("stale", `The restored ${part.name} relates to ${target}, neither held nor in the package`)

						gone.push({
							source: written,
							relationship: { id: relationship.id, type: relationship.type, target, external: false }
						})
					}
				}

				// Under its own id, one retired for an undo included (the markup names it).
				if (given.has(relationship.id)) edit.add(relationship.type, target, relationship.external)
				else edit.restore(relationship.type, target, relationship.id, relationship.external)

				given.add(relationship.id)
			}
		}

		const own = zipName(node.part)

		this.reserveHeld(name, own)
		this.reserveHeld(name, slideKey)

		for (const { source, relationship } of gone) await this.dangling(source, relationship)

		// A jump of its own to itself, as its relationships are written.
		const jumps = this.heldJumps(
			[own, slideKey],
			{ part: zipName(slide.name), ref: node.ref },
			held.flatMap(part => part.absent ?? [])
		)
		const refusal = await this.writeFromSource(
			name,
			node,
			src?.part ?? name,
			relsOf(slide),
			src?.epoch ?? this.index.epoch,
			false,
			jumps
		)

		if (refusal !== undefined) return refusal

		// Media its held relationships lack (let go of before its delete, or pasted since), named again; those of a shape
		// deleted before it, let go of as a save of the slide would.
		await this.restoreHeld(name, node, [own, slideKey])
		await writer.releaseMedia(name, await writer.writtenText(name), slide.bytes)

		const lost = await this.lostRelationship(name, slide.bytes, [own, slideKey])

		if (lost !== undefined) return lost
		if (layoutPart !== undefined) await this.retargetLayout(name, layoutPart)

		// Its notes slide, from the held markup with the notes node's edits spliced in.
		const notesHeld = notesKey === undefined ? undefined : byKey.get(notesKey)
		const notesName = notesKey === undefined ? undefined : names.get(notesKey)
		const notesSrc = notesNode?.src?.format === "pptx" ? notesNode.src : undefined

		if (
			notesNode !== undefined &&
			notesHeld !== undefined &&
			notesName !== undefined &&
			notesSrc !== undefined &&
			isRawPart(notesSrc.part)
		) {
			if (this.source.raw?.document(notesSrc.part) === undefined)
				return refused("stale", `The restored notes ${notesSrc.part} are not held`)

			return this.writeFromSource(notesName, notesNode, notesSrc.part, relsOf(notesHeld), notesSrc.epoch, false, jumps)
		}

		return undefined
	}

	private context(document: XmlDocument, owner: string, pristine: Pristine, relationships: Relationships): EmitContext {
		// What the held markup of a shape names: the source's relationships, and those held for the slide and for its source.
		const held = withHeldRelationships(this.deck, pristine.part, withHeldRelationships(this.deck, owner, relationships))

		return {
			deck: this.deck,
			document,
			parts: this.writer.api(owner),
			mode: "splice",
			pristine,
			slidePart: this.slidePart,
			dispatch,
			...(this.source.raw === undefined
				? {}
				: {
						rawDocument: this.source.raw.document.bind(this.source.raw),
						rawPristine: (name: string) => this.rawPristine(name, pristine.slide, held, owner),
						alternates: alternateXfrms
					})
		}
	}

	// A held shape document read as the reader reads it, once per save (its shapes are spliced against it, so what
	// still reads as it was is copied as its bytes); undefined when it is not held or does not read.
	private rawPristine(name: string, node: SlideNode, relationships: Relationships, owner: string): Pristine | undefined {
		if (this.rawPristines.has(name)) return this.rawPristines.get(name)

		const document = this.source.raw?.document(name)
		let pristine: Pristine | undefined

		try {
			pristine =
				document === undefined
					? undefined
					: readPristine(
							this.writer,
							this.index,
							this.baseRefs,
							node,
							name,
							document,
							relationships,
							this.index.epoch,
							this.heldJumps([node.part, owner])
						)
		} catch (error) {
			// A held element that is no slide tree (no reader's view of it): written from the model over it.
			if (!(error instanceof PresentationError) && !(error instanceof SlidePartError)) throw error
		}

		this.rawPristines.set(name, pristine)

		return pristine
	}

	private retargetLayout(name: string, layoutPart: string): Promise<void> {
		return this.retarget(name, layoutPart, "slideLayout", LAYOUT_RELATIONSHIP)
	}

	// `name`'s relationship of `kind` pointed at `target` (added when it has none).
	private async retarget(name: string, target: string, kind: "slideLayout" | "slideMaster", type: string): Promise<void> {
		const edit = await this.writer.loadRelationships(name)
		const current = edit.all().find(relationship => relationship.type.endsWith(`/${kind}`))

		if (current === undefined) {
			edit.add(type, zipName(target), false)
		} else if (partKey(current.target) !== partKey(zipName(target))) {
			edit.retarget(current.id, zipName(target))
		}
	}

	// A part that stays, edited in place: attribute edits for moves, an element replaced for anything else, the whole
	// root when shapes were added, removed or reordered (or the slide itself changed).
	private async spliceNode(node: SlideNode, name: string, change: PartChanges): Promise<Refused | undefined> {
		const writer = this.writer
		const document = await writer.loadDocument(name)
		const relationships = await writer.opc.relationships(name)

		await writer.loadRelationships(name)

		const refusal = checkPrefixes(document, name)

		if (refusal !== undefined) return refusal

		const pristine = readPristine(writer, this.index, this.baseRefs, node, modelName(name), document, relationships)

		if (node.kind === "slide") {
			const [from, to] = [titleOf(pristine.slide), titleOf(node)]

			if (from !== to) this.retitled.set(partKey(name), { from, to })
		}

		const context = this.context(document, modelName(name), pristine, relationships)
		const r = partReader(document)
		const root = document.documentElement()
		const tree = r.path(root, G.P, "cSld", "spTree")
		const editor = writer.editor(name)
		const slideDirt = change.slide
		const inPlace =
			sameStructure(context, r, tree, node.shapes, this.index.epoch) &&
			(slideDirt === undefined ||
				(slideDirt.kind === "slidePart" && slideDirt.part !== "hf" && slideDirt.part !== "clrMapOvr") ||
				(slideDirt.kind === "node" && node.kind === "slide" && onlyRelayout(node, pristine.slide)))
		const overlay = alternateXfrms(context, node.shapes)

		if (isRefused(overlay)) return overlay
		if (inPlace) {
			const locked = lockedEdit(node, pristine, change)

			if (locked !== undefined) return locked
		}

		const surgical = inPlace && !overlapping(r, node, pristine, change, overlay)

		// Slide parts written by their own families (p:timing, p:transition, the background): asked for, never assumed. The
		// background's family edits the part itself: a whole-root rewrite writes it in its slot.
		if (
			slideDirt?.kind === "slidePart" &&
			(slideDirt.part === "timing" || slideDirt.part === "transition" || (surgical && slideDirt.part === "background"))
		) {
			const result = emitPptx(
				emitFamilyOf({ slide: node, touch: { kind: "slide", slide: node.ref, dirt: slideDirt } }),
				{ slide: node, touch: { kind: "slide", slide: node.ref, dirt: slideDirt } },
				context
			)

			if (result.kind === "refused") return result

			// A whole-root rewrite writes the timing and the transition in their slots; a surgical one puts them in place here.
			if (surgical && slideDirt.part === "timing" && result.kind === "markup") placeTiming(editor, document, r, root, result.pieces)
			if (surgical && slideDirt.part === "transition" && result.kind === "markup")
				placeTransition(editor, document, assemble(document, result.pieces))
		}

		if (node.kind === "slide" && node.parent !== undefined) {
			const layout = this.index.partOf(node.parent)

			if (layout !== undefined) await this.retargetLayout(name, layout)
		}

		// A master's layout list this save rewrites, in place inside the master as written.
		const layoutList = this.layoutLists.get(partKey(name))

		this.layoutLists.delete(partKey(name))

		if (layoutList !== undefined) overlay.set(layoutList.node, layoutList.markup)

		if (!surgical) {
			const result = markupOf(slideRoot(context, node))

			if (isRefused(result)) return result

			replaceChanged(editor, document, root, assemble(document, result, overlay))
			this.expect(name, node)

			return this.media(name, node, change)
		}

		if (slideDirt !== undefined) rootAttributes(editor, r, root, node, pristine.slide)

		for (const [at, markup] of overlay) editor.replace(at, markup)

		const kept = keptMembers(node.shapes)

		for (const [id, dirt] of change.shapes) {
			const shape = shapeById(node.shapes, id)

			// One kept inside mc:AlternateContent, or in a group kept there, is the overlay's.
			if (shape?.src === undefined || shape.lock === "alternateContent" || kept.has(shape)) continue

			const element = shape.src.node

			// A shape of an equation wrapper is written in place of the whole wrapper (its Fallback goes with it), only
			// when it changed.
			const wrapper = equationWrapper(context, shape)
			const before = pristine.shapes.get(element)

			if (wrapper >= 0 && before !== undefined && sameShape(shape, before)) continue

			const box = wrapper < 0 ? boxOnly(r, shape, dirt, before) : undefined

			if (box !== undefined && shape.xfrm !== undefined) {
				setXfrmAttributes(editor, r, box, shape.xfrm, shape.kind === "grpSp")

				continue
			}

			const request = { slide: node, shape, touch: { kind: "shape", slide: node.ref, shape: id, dirt } } as const
			const write = (inner: EmitContext): EmitResult => {
				const written = emitPptx(emitFamilyOf(request), request, inner)

				return written.kind === "refused" &&
					written.reason === "notImplemented" &&
					sameShapeExceptXfrmAndNv(shape, pristine.shapes.get(element))
					? emitPptx("shape", request, inner)
					: written
			}
			const result = equationShape(context, shape) ? equationAlternate(context, write) : write(context)
			const markup = markupOf(result)

			if (isRefused(markup)) return markup

			replaceChanged(editor, document, wrapper >= 0 ? wrapper : element, assemble(document, markup))
		}

		this.expect(name, node)

		return this.media(name, node, change)
	}

	// The media a written part's markup stopped naming (a picture, medium or object deleted, a picture's image or the
	// background replaced) let go of; those it names again (an undo after the save that let them go) related again.
	// Read only where a change can have done either.
	private async media(name: string, node: SlideNode, change: PartChanges): Promise<Refused | undefined> {
		const writer = this.writer
		// A shape deleted, an image or the background replaced (restoredMedia.ts mediaDropped, for this part).
		const dropped =
			slideDropsMedia(change.slide) || [...change.shapes].some(([id, dirt]) => shapeDropsMedia(dirt, shapeById(node.shapes, id)))
		const restoring = writer.hasReleasedMedia(name)

		if (dropped || restoring) {
			const text = await writer.writtenText(name)

			if (dropped) await writer.releaseMedia(name, text)
			if (restoring) await this.restoreNamed(name, node, text, name)
		}

		return heldRelationshipIds(this.deck, name).size === 0 && droppedRelationshipIds(this.deck, name).size === 0
			? undefined
			: this.lostRelationship(name, await writer.opc.read(name), [name])
	}

	// presentation.xml: the slide list, sections and custom shows, when they changed.
	private async presentation(document: XmlDocument): Promise<Refused | undefined> {
		const writer = this.writer
		const r = partReader(document)
		const root = document.documentElement()
		const main = this.mainPart
		const deck = this.deck
		const touched = this.input.changes.presentation
		const finalOrder = deck.slides.map(ref => this.finalParts.get(ref) ?? "")
		const baseOrder = this.baseSlides.map(slide => slide.part)
		const listChanged =
			finalOrder.length !== baseOrder.length || finalOrder.some((part, index) => partKey(part) !== partKey(baseOrder[index] ?? ""))
		const ids = new Map<SlideRef, number>()
		const used = [...this.baseSlides.map(slide => slide.id), ...(this.index.assignedSlideIds?.values() ?? [])]
		const prefix = (uri: string, fallback: string): string => r.namespaces.prefixFor(root, uri) ?? fallback
		const p = prefix(P_MAIN, "p")
		const rel = prefix(URIS["r"] ?? "", "r")
		const q = (local: string): string => (p === "" ? local : `${p}:${local}`)

		if (r.namespaces.prefixFor(root, URIS["r"] ?? "") === undefined && listChanged)
			return refused("unsupported", "presentation.xml declares no relationships prefix")

		const editor = writer.editor(main)
		const rIds = new Map<SlideRef, string>()

		this.writtenIds = ids

		const bases = deck.slides.map(ref => this.baseByKey.get(partKey(this.finalParts.get(ref) ?? "")))
		// Ids of the slides that stay and of the new ones written so far (a removed slide's is free for its own slide,
		// written into another part).
		const taken = new Set(bases.map(base => base?.id))

		for (const [index, ref] of deck.slides.entries()) {
			const part = this.finalParts.get(ref) ?? ""
			const base = bases[index]

			if (base !== undefined) {
				ids.set(ref, base.id)
				rIds.set(ref, base.rId)

				continue
			}

			const own = this.index.heldSlideId?.(ref)
			const id = own !== undefined && !taken.has(own) ? own : nextSlideId(used)

			if (id === undefined) return refused("tooLarge", "No free slide id")

			used.push(id)
			taken.add(id)
			ids.set(ref, id)
			rIds.set(ref, writer.relate(main, part, SLIDE_RELATIONSHIP))
		}

		this.index.noteWrittenSlideIds?.(ids)

		if (listChanged) {
			const list = r.child(root, G.P, "sldIdLst")
			// A kept slide's entry is its source element (its p:extLst stays); a new one is written.
			const entries: EmitPiece[] = deck.slides.map((ref, index) => {
				const base = bases[index]

				return base !== undefined
					? { hole: base.node }
					: `<${q("sldId")} id="${String(ids.get(ref) ?? 0)}" ${rel}:id="${escapeAttribute(rIds.get(ref) ?? "")}"/>`
			})
			const markup = entries.length === 0 ? "" : assemble(document, [`<${q("sldIdLst")}>`, ...entries, `</${q("sldIdLst")}>`])

			if (list >= 0) {
				if (typeof markup === "string") editor.remove(list)
				else editor.replace(list, markup)
			} else if (typeof markup !== "string") {
				const before = r.child(root, G.P, "sldSz")
				const after = [
					r.child(root, G.P, "handoutMasterIdLst"),
					r.child(root, G.P, "notesMasterIdLst"),
					r.child(root, G.P, "sldMasterIdLst")
				].find(node => node >= 0)

				if (after !== undefined) editor.insertAfter(after, markup)
				else if (before >= 0) editor.insertBefore(before, markup)
				else editor.prepend(root, markup)
			}
		}

		const removed = this.removedSlides.size > 0

		if (touched.has("sections") || listChanged || removed) this.sections(document, editor, ids)
		if (touched.has("customShows") || removed) this.customShows(document, editor, rIds, q, rel)

		if (touched.has("show")) {
			const shown = await this.showProperties()

			if (shown !== undefined) return shown
		}

		return touched.has("viewAids") ? this.viewProperties() : undefined
	}

	// viewProps.xml's grid and guides as the deck's; the part, its relationship and its content type made when the
	// package has none and the aids are not what a package without one means.
	private async viewProperties(): Promise<Refused | undefined> {
		const writer = this.writer
		const main = this.mainPart
		const relationships = await writer.loadRelationships(main)
		const aids = slideViewAids(this.deck)
		const existing = relationships
			.all()
			.find(
				relationship =>
					!relationship.external && relationshipKind(relationship.type) === "viewProps" && writer.exists(relationship.target)
			)

		if (existing !== undefined) return spliceViewPr(await writer.loadDocument(existing.target), writer.editor(existing.target), aids)

		const markup = viewPrPart(aids, XML_DECLARATION)

		if (markup === undefined) return undefined

		const name = writer.claim("ppt/viewProps.xml")
			? "ppt/viewProps.xml"
			: writer.allocate(undefined, PART_CONTENT_TYPES.viewProps, "ppt/viewProps.xml")

		writer.add(name, PART_CONTENT_TYPES.viewProps, encodeUtf8(markup))
		writer.relate(main, name, `${RELATIONSHIPS}viewProps`)

		return undefined
	}

	// A deck without a tableStyles part (§19.3.3.1) gets one holding every built-in style in `ids`, related from
	// presentation.xml with its content type: LibreOffice 7.5 draws no table style without the part.
	private async tableStyles(ids: ReadonlySet<string>): Promise<void> {
		const writer = this.writer
		const main = this.mainPart
		const relationships = await writer.loadRelationships(main)
		const existing = relationships
			.all()
			.find(
				relationship =>
					!relationship.external && relationshipKind(relationship.type) === "tableStyles" && writer.exists(relationship.target)
			)

		// A deck with the part keeps it as it is: readers draw a built-in style its tables name from the part's presence
		// (LibreOffice 7.5 measured, PowerPoint knows them), and a save that rewrote it would change an untouched deck.
		if (existing !== undefined) return

		const markup = builtinTableStylesPart(ids)

		if (markup === undefined) return

		const name = writer.claim("ppt/tableStyles.xml")
			? "ppt/tableStyles.xml"
			: writer.allocate(undefined, PART_CONTENT_TYPES.tableStyles, "ppt/tableStyles.xml")

		writer.add(name, PART_CONTENT_TYPES.tableStyles, encodeUtf8(markup))
		writer.relate(main, name, `${RELATIONSHIPS}tableStyles`)
	}

	// presProps.xml's p:showPr as the deck's show settings; the part, its relationship and its content type made when
	// the package has none and the settings are not the defaults.
	private async showProperties(): Promise<Refused | undefined> {
		const writer = this.writer
		const main = this.mainPart
		const relationships = await writer.loadRelationships(main)
		const existing = relationships
			.all()
			.find(
				relationship =>
					!relationship.external && relationshipKind(relationship.type) === "presProps" && writer.exists(relationship.target)
			)

		if (existing !== undefined) {
			const document = await writer.loadDocument(existing.target)

			return spliceShowPr(document, writer.editor(existing.target), this.deck.show)
		}

		if (sameModel(this.deck.show, DEFAULT_SHOW)) return undefined

		const name = writer.claim("ppt/presProps.xml")
			? "ppt/presProps.xml"
			: writer.allocate(undefined, PART_CONTENT_TYPES.presProps, "ppt/presProps.xml")

		writer.add(
			name,
			PART_CONTENT_TYPES.presProps,
			encodeUtf8(
				`${XML_DECLARATION}<p:presentationPr xmlns:a="${URIS["a"] ?? ""}" xmlns:r="${URIS["r"] ?? ""}" xmlns:p="${P_MAIN}">${showPrMarkup(this.deck.show)}</p:presentationPr>`
			)
		)
		writer.relate(main, name, `${RELATIONSHIPS}presProps`)

		return undefined
	}

	// p14:sectionLst from the deck's sections: removed slides dropped, a slide in no section joins the section of the
	// slide before it (the first section for the first slide).
	private sections(document: XmlDocument, editor: XmlEditor, ids: ReadonlyMap<SlideRef, number>): void {
		this.writtenSections = undefined

		const r = partReader(document)
		const root = document.documentElement()
		const extLst = r.child(root, G.P, "extLst")
		const ext = r.children(extLst, G.P, "ext").find(node => r.attr(node, "uri") === SECTIONS_EXT)
		const deck = this.deck

		if (deck.sections.length === 0) {
			if (ext !== undefined) editor.remove(ext)

			return
		}

		const membership = new Map<SlideRef, number>()

		deck.sections.forEach((section, index) => {
			for (const ref of section.slides) if (ids.has(ref) && !membership.has(ref)) membership.set(ref, index)
		})

		let previous = 0

		for (const ref of deck.slides) {
			const index = membership.get(ref)

			if (index === undefined) membership.set(ref, previous)
			else previous = index
		}

		this.writtenSections = deck.sections.map((section, index) => ({
			name: section.name,
			id: section.id,
			slides: deck.slides.filter(ref => membership.get(ref) === index).map(ref => modelName(this.finalParts.get(ref) ?? ""))
		}))

		const sourceList = ext === undefined ? -1 : r.child(ext, G.P14, "sectionLst")
		const sourceSections = new Map(r.children(sourceList, G.P14, "section").map(node => [r.attr(node, "id") ?? "", node]))
		// A section the source has keeps its element (its p14:extLst and attributes): only its name and slide list are
		// written; a new one is written whole.
		const sections = deck.sections.flatMap((section, index): EmitPiece[] => {
			const slides = `<p14:sldIdLst>${deck.slides
				.filter(ref => membership.get(ref) === index)
				.map(ref => `<p14:sldId id="${String(ids.get(ref) ?? 0)}"/>`)
				.join("")}</p14:sldIdLst>`
			const source = sourceSections.get(section.id)

			if (source === undefined)
				return [`<p14:section name="${escapeAttribute(section.name)}" id="${escapeAttribute(section.id)}">${slides}</p14:section>`]

			const attributes = document
				.attributes(source)
				.map(attribute =>
					attribute.name === "name"
						? ` name="${escapeAttribute(section.name)}"`
						: ` ${attribute.name}="${escapeAttribute(attribute.value)}"`
				)
				.join("")
			const pieces: EmitPiece[] = [`<${document.name(source)}${attributes}>`]
			let listed = false

			for (let child = r.first(source); child >= 0; child = r.next(child)) {
				if (r.is(child, G.P14, "sldIdLst")) {
					pieces.push(slides)
					listed = true
				} else {
					pieces.push({ hole: child })
				}
			}

			if (!listed) pieces.splice(1, 0, slides)

			pieces.push(`</${document.name(source)}>`)

			return pieces
		})
		const ownDeclarations =
			sourceList < 0
				? ""
				: document
						.attributes(sourceList)
						.filter(attribute => attribute.name.startsWith("xmlns:") && attribute.name !== "xmlns:p14")
						.map(attribute => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`)
						.join("")
		const list = assemble(document, [`<p14:sectionLst xmlns:p14="${P14_URI}"${ownDeclarations}>`, ...sections, "</p14:sectionLst>"])

		if (sourceList >= 0) {
			editor.replace(sourceList, list)
		} else if (ext !== undefined) {
			editor.append(ext, list)
		} else {
			const p = r.namespaces.prefixFor(root, P_MAIN) ?? "p"
			const q = (local: string): string => (p === "" ? local : `${p}:${local}`)
			const markup = concatBytes([encodeUtf8(`<${q("ext")} uri="${SECTIONS_EXT}">`), list, encodeUtf8(`</${q("ext")}>`)])

			if (extLst >= 0) editor.append(extLst, markup)
			else editor.append(root, concatBytes([encodeUtf8(`<${q("extLst")}>`), markup, encodeUtf8(`</${q("extLst")}>`)]))
		}
	}

	// p:custShowLst from the deck's custom shows (removed slides dropped).
	private customShows(
		document: XmlDocument,
		editor: XmlEditor,
		rIds: ReadonlyMap<SlideRef, string>,
		q: (local: string) => string,
		rel: string
	): void {
		const r = partReader(document)
		const root = document.documentElement()
		const list = r.child(root, G.P, "custShowLst")
		const shows = this.deck.customShows
		const sldLst = (slides: readonly SlideRef[]): string =>
			`<${q("sldLst")}>${slides.flatMap(ref => (rIds.has(ref) ? [`<${q("sld")} ${rel}:id="${escapeAttribute(rIds.get(ref) ?? "")}"/>`] : [])).join("")}</${q("sldLst")}>`
		const seen = new Set<number>()

		for (const node of r.children(list, G.P, "custShow")) {
			const id = r.int(node, "id")
			const show = shows.find(candidate => candidate.id === id)

			if (show === undefined || id === undefined) {
				editor.remove(node)

				continue
			}

			seen.add(id)

			const slides = r.child(node, G.P, "sldLst")

			if (r.attr(node, "name") !== show.name) editor.setAttribute(node, "name", show.name)
			if (slides >= 0) editor.replace(slides, sldLst(show.slides))
			else editor.prepend(node, sldLst(show.slides))
		}

		const added = shows.filter(show => !seen.has(show.id))

		if (added.length === 0) return

		const markup = added
			.map(
				show =>
					`<${q("custShow")} name="${escapeAttribute(show.name)}" id="${String(show.id)}">${sldLst(show.slides)}</${q("custShow")}>`
			)
			.join("")

		if (list >= 0) {
			editor.append(list, markup)
		} else {
			// CT_Presentation order: notesSz, smartTags, embeddedFontLst, custShowLst, photoAlbum, custDataLst, kinsoku,
			// defaultTextStyle, modifyVerifier, extLst.
			const element = `<${q("custShowLst")}>${markup}</${q("custShowLst")}>`
			const before = ["photoAlbum", "custDataLst", "kinsoku", "defaultTextStyle", "modifyVerifier", "extLst"]
				.map(local => r.child(root, G.P, local))
				.find(node => node >= 0)
			const after = ["embeddedFontLst", "smartTags", "notesSz"].map(local => r.child(root, G.P, local)).find(node => node >= 0)

			if (before !== undefined) editor.insertBefore(before, element)
			else if (after !== undefined) editor.insertAfter(after, element)
			else editor.append(root, element)
		}
	}

	// docProps/app.xml: the slide, notes and hidden-slide counts and the slide titles, when slides came or went; only the
	// titles in their new order when slides moved, and those that changed otherwise.
	private async appProperties(): Promise<void> {
		const writer = this.writer
		const relationships = await writer.opc.relationships("")
		const app = relationships.all.find(
			relationship => !relationship.external && relationshipKind(relationship.type) === "extended-properties"
		)

		if (app?.partName === undefined || !writer.opc.has(app.partName)) return

		const finalCount = this.deck.slides.length
		const sameSlides =
			finalCount === this.baseSlides.length &&
			this.removedSlides.size === 0 &&
			![...this.finalParts.values()].some(part => writer.isAdded(part))

		const moved =
			sameSlides &&
			this.deck.slides.some((ref, k) => partKey(this.finalParts.get(ref) ?? "") !== partKey(this.baseSlides[k]?.part ?? ""))

		if (sameSlides && !moved && this.retitled.size === 0) return

		const document = await this.editable(app.partName)

		if (document === undefined) return

		const editor = writer.editor(app.partName)
		const root = document.documentElement()
		const child = (local: string): number => {
			for (let node = document.firstChildElement(root); node >= 0; node = document.nextSiblingElement(node))
				if (document.localName(node) === local) return node

			return -1
		}

		if (sameSlides) {
			this.slideTitles(document, editor, child, !moved)

			return
		}

		const setCount = (local: string, value: number): void => {
			const node = child(local)

			if (node >= 0 && document.textContent(node).trim() !== String(value)) editor.setText(node, String(value))
		}
		let hidden = 0
		let notes = 0

		for (const ref of this.deck.slides) {
			const node = this.deck.nodes.get(ref)

			if (node?.hidden ?? this.deck.hiddenSlides?.has(ref) === true) hidden++
		}

		for (const part of this.finalParts.values()) {
			const edit = await writer.loadRelationships(part)

			if (edit.all().some(relationship => relationshipKind(relationship.type) === "notesSlide")) notes++
		}

		setCount("Slides", finalCount)
		setCount("Notes", notes)
		setCount("HiddenSlides", hidden)
		this.slideTitles(document, editor, child, false)
	}

	// A part no slide depends on, loaded to be edited; undefined for a damaged one, which a save leaves as it is.
	private async editable(name: string): Promise<XmlDocument | undefined> {
		try {
			const document = await this.writer.loadDocument(name)

			assertWellFormed(document)

			return document
		} catch (error) {
			if (error instanceof XmlError || error instanceof ZipError) return undefined

			throw error
		}
	}

	// TitlesOfParts and HeadingPairs: the slide titles group (the last pair, counting the base deck's slides) follows
	// the new slide order; kept slides keep their entries, those whose title changed and new ones take their title
	// placeholder's text. With `inPlace` only the entries of the changed titles are written.
	private slideTitles(document: XmlDocument, editor: XmlEditor, child: (local: string) => number, inPlace: boolean): void {
		const vectorOf = (node: number): number => (node < 0 ? -1 : document.firstChildElement(node))
		const pairs = vectorOf(child("HeadingPairs"))
		const titles = vectorOf(child("TitlesOfParts"))

		if (pairs < 0 || titles < 0) return

		const variants = childElements(document, pairs)
		const counts: number[] = []

		for (let k = 1; k < variants.length; k += 2) {
			const variant = variants[k] ?? -1
			const value = variant < 0 ? -1 : document.firstChildElement(variant)

			counts.push(value < 0 ? 0 : Number(document.textContent(value).trim()))
		}

		const last = counts.length - 1
		const entries = childElements(document, titles)

		if (last < 0 || counts[last] !== this.baseSlides.length || counts.reduce((sum, count) => sum + count, 0) !== entries.length) return

		const firstSlide = entries.length - this.baseSlides.length
		const oldTitle = new Map<string, string>()

		const own = entries.slice(firstSlide)
		const plain = (text: string): string => text.replace(/\s+/gu, " ").trim()
		const holds = (at: number, title: string): boolean => plain(document.textContent(own[at] as number)) === plain(title)
		// The slides with a new title whose entry is found by the old one.
		const found = new Set<number>()

		this.baseSlides.forEach((slide, index) => {
			const from = this.retitled.get(partKey(slide.part))?.from

			if (from !== undefined && holds(index, from)) found.add(index)
		})

		// Entries out of the slides' order (a file whose slides moved without them): a slide with a new title takes the one
		// holding its old title, and that one's slide takes its.
		this.baseSlides.forEach((slide, index) => {
			const from = this.retitled.get(partKey(slide.part))?.from

			if (from === undefined || found.has(index)) return

			const at = own.findIndex((_, k) => !found.has(k) && holds(k, from))

			if (at < 0) return

			found.add(index)
			;[own[index], own[at]] = [own[at] as number, own[index] as number]
		})

		this.baseSlides.forEach((slide, index) => {
			const entry = own[index] as number
			const title = this.retitled.get(partKey(slide.part))
			const text = document.textContent(entry)

			// An untitled slide's entry holding something else may be another slide's.
			if (inPlace && title !== undefined && title.to !== text && (found.has(index) || title.from !== ""))
				editor.setText(entry, title.to)

			oldTitle.set(partKey(slide.part), title?.to ?? text)
		})

		if (inPlace) return

		const lpstr = entries[0] === undefined ? "vt:lpstr" : document.name(entries[0])
		const newTitles = this.deck.slides.map(ref => {
			const part = this.finalParts.get(ref) ?? ""
			const kept = oldTitle.get(partKey(part))

			return kept ?? titleOf(this.deck.nodes.get(ref))
		})
		const countVariant = variants[last * 2 + 1] ?? -1
		const countValue = countVariant < 0 ? -1 : document.firstChildElement(countVariant)

		if (countValue >= 0) editor.setText(countValue, String(newTitles.length))

		for (let k = firstSlide; k < entries.length; k++) {
			const entry = entries[k]

			if (entry !== undefined) editor.remove(entry)
		}

		editor.append(titles, newTitles.map(title => `<${lpstr}>${escapeText(title)}</${lpstr}>`).join(""))
		editor.setAttribute(titles, "size", String(firstSlide + newTitles.length))
	}
}

// An element's markup with its id attribute replaced.
function withId(document: XmlDocument, node: number, id: number): string {
	const span = new Int32Array(2)

	if (!document.findAttribute(node, "id", span)) return decodeUtf8(document.raw(node))

	const [from, to] = [span[0] ?? 0, span[1] ?? 0]

	return `${decodeUtf8(document.bytes, document.start(node), from)}${String(id)}${decodeUtf8(document.bytes, to, document.end(node))}`
}

// The members of the groups kept inside mc:AlternateContent, however deep.
function keptMembers(shapes: readonly ShapeNode[]): ReadonlySet<ShapeNode> {
	const out = new Set<ShapeNode>()

	walk(shapes, shape => {
		if (shape.lock === "alternateContent" || out.has(shape)) for (const child of shape.children ?? []) out.add(child)
	})

	return out
}

// The source elements of the kept groups' members an undo put back on markup of their own, by their place in the group:
// members are never added, moved or removed.
function placesOf(
	context: EmitContext,
	r: PartReader,
	shapes: readonly ShapeNode[],
	members: ReadonlySet<ShapeNode>
): Map<ShapeNode, number> {
	const out = new Map<ShapeNode, number>()

	walk(shapes, group => {
		const element = sourceNode(context, group.src)
		const children = group.children ?? []

		if (element < 0 || !children.some(child => members.has(child) && sourceNode(context, child.src) < 0)) return

		const units = sourceUnits(r, element)

		if (units.length !== children.length) return

		for (const [k, child] of children.entries())
			if (child.src?.format === "pptx" && sourceNode(context, child.src) < 0) out.set(child, units[k] as number)
	})

	return out
}

// Whether a member of a kept group links elsewhere than its source: the one change an edit makes to a member locked with
// the group (the slide it went to deleted, or back).
function relinked(shape: ShapeNode, before: ShapeNode): boolean {
	const links = ({ actions, text }: ShapeNode): unknown[] => [
		actions,
		...(text?.paragraphs ?? []).flatMap(({ runs }) =>
			runs.map(run => (run.kind === "opaque" ? undefined : [run.rPr.hlinkClick, run.rPr.hlinkMouseOver]))
		)
	]

	return !sameModel(links(shape), links(before))
}

// Shapes kept inside mc:AlternateContent, written in every branch: the new xfrm of one that moved, the new id of a member
// its group's copy renumbered, and the text values (sizes, spacing, indents) of one a slide size change scaled. An
// edited member is written where it was read from. Refused when a branch states a value the model does not say the scale of.
function alternateXfrms(context: EmitContext, shapes: readonly ShapeNode[]): Overlay | Refused {
	const out: Overlay = new Map()
	const pristine = context.pristine
	const document = context.document
	let failure: Refused | undefined

	if (pristine === undefined || document === undefined) return out

	const r = partReader(document)
	const members = keptMembers(shapes)
	const places = members.size === 0 ? undefined : placesOf(context, r, shapes, members)
	const whole: number[] = []
	const put = (at: number, markup: readonly EmitPiece[] | Refused): boolean => {
		if (isRefused(markup)) {
			failure = markup

			return false
		}

		out.set(at, decodeUtf8(assemble(document, markup)))
		whole.push(at)

		return true
	}

	walk(shapes, shape => {
		const member = members.has(shape)

		if ((!member && shape.lock !== "alternateContent") || failure !== undefined) return

		const place = places?.get(shape)

		if (place !== undefined) {
			put(place, markupOf(rawShape(context, shape, [shape])))

			return
		}

		// A shape of another document (held markup) is that document's.
		const element = sourceNode(context, shape.src)

		if (element < 0) return

		// The pristine read has no shape for an Office 2016 chart the open read from its Choice (it takes the Fallback).
		const before = pristine.shapes.get(element)
		const from = before === undefined ? readXfrm(r, xfrmNode(r, element)) : before.xfrm
		const moved = !member && shape.xfrm !== undefined && !sameModel(shape.xfrm, from)
		const values = before === undefined || member ? undefined : keptScale(shape, before)
		// A copy of a group gives its members ids free on the slide.
		const id = shape.sourceId ?? shape.id
		const renumbered = before !== undefined && id !== (before.sourceId ?? before.id)

		if (member && before !== undefined && shape.lock === undefined) {
			if (!sameShape(shape, before) && !scaledOnly(shape, before)) {
				const wrapper = equationWrapper(context, shape)

				if (!put(wrapper < 0 ? element : wrapper, markupOf(memberElement(context, shape)))) return
			}
		} else if (member && before !== undefined && relinked(shape, before)) {
			const { lock: _lock, ...own } = shape

			if (!put(element, markupOf(shapeElement(context, own)))) return
		}

		if (!moved && values === undefined && !renumbered) return

		for (const copy of branchCopies(r, alternateUnit(context, element), element)) {
			const node = xfrmNode(r, copy)
			const naming = namingNode(r, copy)

			if (renumbered && naming >= 0) out.set(naming, withId(document, naming, id))

			const group = r.local(copy) === "grpSp"

			// A group's copy needs the group's child space, which only a group's own xfrm holds.
			if (moved && shape.xfrm !== undefined && node >= 0 && (!group || shape.kind === "grpSp")) {
				out.set(node, xfrmXml(xfrmTag(r, copy), shape.xfrm, group))

				if (from !== undefined) zoomPictureXfrms(r, copy, from, shape.xfrm, out)
			}
			if (values === undefined) continue

			for (let at = copy + 1; at < document.count && document.start(at) < document.end(copy); at++) {
				if (!r.is(at, G.P, "txBody")) continue

				const markup = decodeUtf8(document.raw(at))
				const scaled = rescaleMarkup(markup, values)

				if (scaled === undefined) {
					failure = refused("locked", `Shape ${String(shape.id)} sits in mc:AlternateContent with text the scale cannot rewrite`)

					return
				}

				if (scaled !== markup) out.set(at, scaled)
			}
		}
	})

	// A member is written whole, with what else changed in it.
	for (const at of [...out.keys()])
		if (
			whole.some(
				element => at !== element && document.start(element) <= document.start(at) && document.end(at) <= document.end(element)
			)
		)
			out.delete(at)

	return failure ?? out
}

// What a copy's shapes have otherwise than their source (`context`'s document) where their markup takes it from there: the
// boxes of those kept inside mc:AlternateContent, written in every branch, those of others kept as the file has them and of
// their members, the links shapes no longer have, and whole any member of a kept group that differs otherwise from what its
// source reads as (`read`: by element; a change no save wrote, or one undone since its save).
export function copyOverlay(
	context: EmitContext & SourceActions,
	slide: SlideNode,
	shapes: readonly ShapeNode[],
	read: () => ReadonlyMap<number, ShapeNode>
): Overlay | Refused {
	const pristine: Pristine = { part: slide.part, epoch: 0, slide, shapes: new Map(), paragraphs: new Map() }
	const out = alternateXfrms({ ...context, pristine }, shapes)
	const { document, relationships, sourceAction } = context

	if (isRefused(out) || document === undefined || relationships === undefined || sourceAction === undefined) return out

	const r = partReader(document)
	const visit = (shape: ShapeNode, inside: boolean): void => {
		// (alternateXfrms has its own box, not its members'.)
		if (shape.lock === "alternateContent") {
			for (const child of shape.children ?? []) visit(child, true)

			return
		}

		const element = sourceNode(context, shape.src)
		const kept = inside || shape.lock !== undefined
		const box = kept && element >= 0 && shape.xfrm !== undefined ? xfrmNode(r, element) : -1

		if (box >= 0 && shape.xfrm !== undefined && !sameModel(shape.xfrm, readXfrm(r, box)))
			out.set(box, xfrmXml(xfrmTag(r, element), shape.xfrm, r.local(element) === "grpSp"))

		for (const child of shape.children ?? []) visit(child, kept)

		if (shape.lock !== undefined) return

		const naming = element < 0 ? -1 : namingNode(r, element)

		for (const [local, action] of [
			["hlinkClick", shape.actions?.click],
			["hlinkHover", shape.actions?.hover]
		] as const) {
			const link = naming < 0 || action !== undefined ? -1 : r.child(naming, G.A, local)

			if (link >= 0 && sourceAction(r, relationships, link) !== undefined) out.set(link, "")
		}
	}

	for (const shape of shapes) visit(shape, false)

	const members = [...keptMembers(shapes)].filter(({ src, lock }) => lock === undefined && sourceNode(context, src) >= 0)

	if (members.length === 0) return out

	const sources = read()

	// The innermost first: a group is written with its members as they are.
	for (const shape of members.reverse()) {
		const element = sourceNode(context, shape.src)
		const before = sources.get(element)

		// (Its box is written above, its own members by themselves.)
		if (
			before === undefined ||
			sameShape(
				{ ...shape, ...(before.xfrm === undefined ? {} : { xfrm: before.xfrm }), children: before.children ?? [] },
				{ ...before, children: before.children ?? [] }
			)
		)
			continue

		const markup = markupOf(memberElement(context, shape, slide))

		// (One no copy can write stays as its source has it.)
		if (isRefused(markup)) continue

		const wrapper = equationWrapper(context, shape)

		// (What it keeps of its source holds the changes above; assemble leaves out what lies inside another.)
		out.set(wrapper < 0 ? element : wrapper, decodeUtf8(assemble(document, markup, out)))
	}

	return out
}

// A member of a kept group from its family, as a group's own members are written.
function memberElement(context: EmitContext, shape: ShapeNode, slide = context.pristine?.slide): EmitResult {
	if (slide === undefined) return shapeElement(context, shape)

	const request: EmitRequest = { slide, shape, touch: { kind: "shape", slide: slide.ref, shape: shape.id, dirt: { kind: "node" } } }
	const write = (inner: EmitContext): EmitResult => {
		const written = (inner.dispatch ?? dispatch)(request, inner)

		return written.kind === "refused" && written.reason === "notImplemented" ? shapeElement(inner, shape) : written
	}

	return equationShape(context, shape) ? equationAlternate(context, write) : write(context)
}

// An edit of a shape kept inside mc:AlternateContent the writer cannot make in its branches: anything but its box, a scale
// of its text and a member's links.
function lockedEdit(node: SlideNode, pristine: Pristine, change: PartChanges): Refused | undefined {
	const members = keptMembers(node.shapes)

	for (const [id, dirt] of change.shapes) {
		const shape = shapeById(node.shapes, id)

		if (shape?.src === undefined || shape.lock !== "alternateContent" || dirt.kind === "xfrm") continue

		const before = pristine.shapes.get(shape.src.node)

		// One the pristine read has no shape for (alternateXfrms) is gate 2's to compare, as is what a relinked member is.
		if (
			before !== undefined &&
			!(members.has(shape) && relinked(shape, before)) &&
			!sameShapeExceptXfrm(shape, before) &&
			!scaledOnly(shape, before)
		)
			return refused("locked", `Shape ${String(id)} sits in mc:AlternateContent`)
	}

	return undefined
}

// A slide whose node differs from its source only in its layout (a theme change): spliced in place, only its layout
// relationship retargeted.
function onlyRelayout(node: SlideNode, pristine: SlideNode): boolean {
	const { parent: _parent, revision: _revision, shapes: _shapes, ...own } = node
	const { parent: _before, revision: _was, shapes: _sourceShapes, ...source } = pristine

	return sameModel(own, source)
}

// The slide's own attributes (show, showMasterSp, the cSld name) as attribute edits.
function rootAttributes(editor: XmlEditor, r: PartReader, root: number, node: SlideNode, pristine: SlideNode): void {
	if (node.kind === "slide" && node.hidden !== pristine.hidden) {
		if (node.hidden) editor.setAttribute(root, "show", "0")
		else editor.removeAttribute(root, "show")
	}

	if ((node.kind === "slide" || node.kind === "layout") && node.showMasterShapes !== pristine.showMasterShapes) {
		if (node.showMasterShapes) editor.removeAttribute(root, "showMasterSp")
		else editor.setAttribute(root, "showMasterSp", "0")
	}

	const cSld = r.child(root, G.P, "cSld")

	if (node.name !== pristine.name && cSld >= 0) {
		if (node.name === undefined) editor.removeAttribute(cSld, "name")
		else editor.setAttribute(cSld, "name", node.name)
	}
}

// The slide's p:timing (ECMA-376 Part 1 §19.3.1.38: after p:transition, before p:extLst) replaced, removed or added.
// The timing family's markup (a bare p:timing, or the mc:AlternateContent holding it) in place of the slide's timing
// container, or after the root's last child before its extLst.
function placeTiming(editor: XmlEditor, document: XmlDocument, r: PartReader, root: number, pieces: readonly EmitPiece[]): void {
	const bytes = assemble(document, pieces)
	const current = timingContainer(r, root)

	if (current >= 0) {
		if (bytes.length === 0) editor.remove(current)
		else replaceChanged(editor, document, current, bytes)

		return
	}

	if (bytes.length === 0) return

	let anchor = -1

	for (let child = r.first(root); child >= 0; child = r.next(child)) if (!r.is(child, G.P, "extLst")) anchor = child

	if (anchor >= 0) editor.insertAfter(anchor, bytes)
	else editor.prepend(root, bytes)
}

// Replaces a node only when its bytes change (an unchanged UTF-16 part stays as it was, never transcoded).
function replaceChanged(editor: XmlEditor, document: XmlDocument, node: number, bytes: Uint8Array): void {
	const from = document.start(node)
	const to = document.end(node)

	if (to - from === bytes.length) {
		let same = true

		for (let k = 0; k < bytes.length && same; k++) same = document.bytes[from + k] === bytes[k]

		if (same) return
	}

	editor.replace(node, bytes)
}

function titleOf(node: SlideNode | undefined): string {
	const title = node?.shapes.find(shape => shape.ph?.type === "title" || shape.ph?.type === "ctrTitle")

	return (title?.text?.paragraphs ?? [])
		.map(paragraph => paragraph.runs.map(run => (run.kind === "br" ? " " : run.text)).join(""))
		.join(" ")
		.trim()
}

// What a slide size change did to a kept shape's text (and its members'): its stated values before → after; undefined
// when they are as they were or the text changed otherwise.
function keptScale(shape: ShapeNode, before: ShapeNode): ScaledValues | undefined {
	const values = scaledValues(before, shape)

	return values !== undefined && [...values.values()].some(pairs => [...pairs].some(([from, to]) => from !== to)) ? values : undefined
}

// A kept shape whose text (and members') a scale changed and nothing else but its box: the overlays write it.
function scaledOnly(shape: ShapeNode, before: ShapeNode | undefined): boolean {
	return (
		before !== undefined &&
		keptScale(shape, before) !== undefined &&
		sameShapeExceptXfrm(
			{
				...shape,
				...(before.text === undefined ? {} : { text: before.text }),
				...(before.children === undefined ? {} : { children: before.children })
			},
			before
		)
	)
}

function sameShapeExceptXfrm(shape: ShapeNode, pristine: ShapeNode | undefined): boolean {
	return (
		pristine !== undefined &&
		sameModel({ ...shape, xfrm: undefined, children: undefined }, { ...pristine, xfrm: undefined, children: undefined })
	)
}

function sameShapeExceptXfrmAndNv(shape: ShapeNode, pristine: ShapeNode | undefined): boolean {
	return (
		pristine !== undefined &&
		sameModel(shape.props, undefined) &&
		shape.formatReset === undefined &&
		sameModel(shape.text, pristine.text) &&
		sameModel(shape.style, pristine.style)
	)
}

function unprefixedAttributes(document: XmlDocument, node: number, skip: string): string {
	return document
		.attributes(node)
		.filter(attribute => attribute.name !== skip)
		.map(attribute => ` ${attribute.name}="${escapeAttribute(attribute.value)}"`)
		.join("")
}

// A 32-bit word from a string (deterministic: the same copy gets the same creation id on a second save).
function crcWord(text: string): number {
	let hash = 0x811c9dc5

	for (let k = 0; k < text.length; k++) {
		hash ^= text.charCodeAt(k)
		hash = Math.imul(hash, 0x01000193) >>> 0
	}

	return hash >>> 0
}

// Serializes every changed part at revision R (bounded by the changed parts), before any copy streams.
export async function spliceSnapshot(input: PptxSaveInput): Promise<SpliceSnapshot | Refused> {
	// A gated deck (signed, strict, write-protected, malformed markup) is view-only: it saves only as a new file.
	if (input.deck.gate.length > 0) return refused("viewOnly", `The deck is view-only (${input.deck.gate.join(", ")})`)

	const writer = new PackageWriter(input.source.package, await input.source.package.contentTypes())

	writer.issue(
		input.deck,
		Array.from(input.deck.nodes.values(), node => node.part)
	)
	writer.keepParts(input.keep ?? [])
	writer.holdParts(heldDeckParts(input.deck))
	beginDiagramFacts(input.deck)

	try {
		const snapshot = await new Splice(input, writer).run()

		noteDeckReleased(input.deck, [...writer.releasedParts()])
		if (snapshot.kind === "snapshot") noteDeckLeaving(input.deck, (snapshot.changes.remove ?? []).map(modelName))

		return snapshot
	} catch (error) {
		if (error instanceof PresentationError) return refused(error.reason, error.message)

		throw error
	} finally {
		endDiagramFacts(input.deck)
	}
}

// What a copy of a slide leaves out for another deck: its layout and notes master (that deck's own take their place),
// other slides (a jump to one is that deck's to rewrite) and comments (their authors are the presentation's).
const LEFT_OUT: ReadonlySet<string> = new Set([
	"slideLayout",
	"slideMaster",
	"notesMaster",
	"handoutMaster",
	"slide",
	"comments",
	"commentAuthors"
])
const MODERN_COMMENT_TYPES = /\/(?:comments|authors)$/u

function leftOut(type: string): boolean {
	return LEFT_OUT.has(relationshipKind(type) ?? "") || (MODERN_COMMENT_TYPES.test(type) && type.includes("/2018/"))
}

// What a copy of a master leaves out for another deck: the slides and the notes and handout masters (its layouts and
// theme go with it).
const DESIGN_LEFT_OUT: ReadonlySet<string> = new Set(["notesMaster", "handoutMaster", "slide", "comments", "commentAuthors"])

function designLeftOut(type: string): boolean {
	return DESIGN_LEFT_OUT.has(relationshipKind(type) ?? "") || (MODERN_COMMENT_TYPES.test(type) && type.includes("/2018/"))
}

// The parts of a slide a scratch writer wrote (its copy), the slide first: every part it reaches, but for those another
// deck has its own of (LEFT_OUT, kept as relationships to rewrite there, comments dropped), within what `take` has left.
// Model names.
async function exportedParts(
	writer: PackageWriter,
	slide: string,
	take: ExportTake,
	skip: (type: string) => boolean
): Promise<RawPart[] | Refused> {
	const out: RawPart[] = []
	const queue = [slide]
	const seen = new Set<string>([partKey(slide)])

	for (let at = 0; at < queue.length; at++) {
		const name = queue[at] ?? ""
		const part = await writer.exportPart(name, take)

		if (part === undefined) return refused("stale", `the copied slide's part ${name}`)
		if (isRefused(part)) return part

		const kept: PendingRelationship[] = []

		for (const each of part.relationships) {
			// (An edited diagram's links to slides are written as its pictures are.)
			const slide = !each.external && writer.typeOf(each.target) === PART_CONTENT_TYPES.slide
			const relationship = slide && relationshipKind(each.type) !== "slide" ? { ...each, type: SLIDE_RELATIONSHIP } : each
			const kind = relationshipKind(relationship.type) ?? ""

			if (
				!relationship.external &&
				(kind === "comments" || kind === "commentAuthors" || MODERN_COMMENT_TYPES.test(relationship.type))
			)
				continue

			kept.push(relationship)

			if (relationship.external || skip(relationship.type)) continue

			const key = partKey(relationship.target)

			if (seen.has(key)) continue

			seen.add(key)
			queue.push(relationship.target)
		}

		const rels = kept.length === 0 ? undefined : relationshipsPartBytes(name, kept)

		take.left -= rels?.length ?? 0

		if (take.left < 0) return refused("tooLarge", "the copied parts")

		out.push({ name: modelName(name), contentType: part.contentType, bytes: part.bytes, ...(rels === undefined ? {} : { rels }) })
	}

	return out
}

// Slides as a save would write a copy of each (their edits in, their charts, diagrams and notes copied), read back as
// the parts a restore holds, for a paste into another deck. A scratch writer: nothing is saved, no name it gives is the
// deck's.
export async function exportSlides(input: PptxSaveInput, refs: readonly SlideRef[], take: ExportTake): Promise<RawPart[][] | Refused> {
	const writer = new PackageWriter(input.source.package, await input.source.package.contentTypes())

	writer.exportFor(input.deck)
	beginDiagramFacts(input.deck)

	try {
		return await new Splice(input, writer).export(refs, take)
	} catch (error) {
		if (error instanceof PresentationError) return refused(error.reason, error.message)

		throw error
	} finally {
		endDiagramFacts(input.deck)
	}
}

// Masters as a save would write a copy of each (the session's edits of them, a theme it applied, the colours or fonts
// it set), each with every part it reaches but slides and notes masters (its layouts, its theme, their pictures), for
// slides pasted into another deck with their source formatting. A scratch writer as for exportSlides: a deck with
// changes is written whole first, a deck without any is read as its package has it.
export async function exportDesigns(input: PptxSaveInput, masters: readonly SlideNode[], take: ExportTake): Promise<RawPart[][] | Refused> {
	const writer = new PackageWriter(input.source.package, await input.source.package.contentTypes())

	writer.exportFor(input.deck)
	beginDiagramFacts(input.deck)

	try {
		if (!input.changes.empty) {
			const written = await new Splice(input, writer).run()

			if (isRefused(written)) return written
		}

		const out: RawPart[][] = []

		for (const master of masters) {
			const parts = await exportedParts(writer, zipName(master.part), take, designLeftOut)

			if (isRefused(parts)) return parts

			out.push(parts)
		}

		return out
	} catch (error) {
		if (error instanceof PresentationError) return refused(error.reason, error.message)

		throw error
	} finally {
		endDiagramFacts(input.deck)
	}
}

// Whether a held part's relationship target was already missing from the package it was held from.
function inherited(part: RawPart, target: string): boolean {
	const key = partKey(target)

	return part.absent?.some(name => partKey(name) === key) === true
}
