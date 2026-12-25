import { filenTheme } from "../../../templates/themes/catalog"
import { parseThemeName, themeName } from "../../../templates/themes/model"
import { odpLayoutType } from "../../../odp/read/layoutType"
import { odpGalleryMaster } from "../../../templates/themes/odp"
import { LAYOUT_TYPES, designSet, type FilenLayoutType, type LayoutNames } from "../../../templates/themes/pptx"
import { encodeUtf8, parseXml } from "../../../xml/index"
import { XML_DECLARATION, relationshipsPartBytes, type PendingRelationship } from "../../../pptx/write/parts"
import { visitSources } from "../../../pptx/sourcePath"
import { readSlidePart } from "../../../pptx/read/slide"
import { relationshipKind } from "../../../docx/index"
import { DeckTally } from "../../budget"
import { backgroundRaw, noteBackgroundRaw } from "../../background"
import { DEFAULT_CLR_MAP } from "../../theme"
import { refused, type Background, type Deck, type Refused, type ShapeNode, type SlideNode, type SlideRef, type Xfrm } from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Touch } from "../apply"
import type { DesignThemeInfo, PresentationDesignInfo } from "../commands/design"
import {
	THEME_SCHEME_SLOTS,
	type DeckOp,
	type DesignOp,
	type ImportedDesign,
	type ImportedSlide,
	type InsertedImage,
	type RawPart,
	type SlideOp,
	type ThemeSchemeSlot
} from "../ops"
import { ContentScaler, holdsLock, statedValues, statesWithin } from "./designScale"
import { onHeldPage, pageMarkup, sourceReading } from "./heldPage"
import { namesLostImage, registerInsertedImage } from "./picture"
import { heldFooters, restoreFooters, showMasterFooters, type HeldFooters } from "./masterFooters"
import { moveLock } from "./shape"
import { withChildSpace } from "../../groupSpace"
import { isRefused } from "../../refusal"
import { decodeUtf8 } from "../../../xml/utf8"
import { Relationships, crc32, parseRelationships, partKey } from "../../../opc/index"
import { sameDigest } from "../changes"
import { customTheme, customisedTheme, customThemes, setCustomTheme, validColorScheme, validFontScheme } from "../themeScheme"

// The design family: the deck's theme (a Filen gallery theme, or a master the file has), its colour variant, the
// slide size, and slide backgrounds.
//
// A gallery theme is applied as PowerPoint applies a theme: a new master with its eleven layouts and its theme part
// (core/templates/themes, generated at the deck's size), and each slide moved onto the new layout of its layout's
// type. A slide's own markup is not touched: only its relationship to its layout changes, and its placeholders
// inherit by type and idx. A master the file had when it was opened is kept when no slide uses it any more (it stays
// one of the file's own themes); a gallery master this session added is dropped from the deck once unused, since it
// can be made again byte for byte, unless the Slide Master view changed it, its layouts or their list: then it stays
// as the file's own do. A variant is the same theme in another colour variant, applied the same way. In ODP a theme is
// a master page: the file's own are applied by reassigning the pages' master.
//
// The session holds what a gallery theme generates under its part names (DesignReading, the engine's half), so the
// renderer and the writer resolve the new nodes like package parts; the save writes them (pptx emit/design.ts).
// Theme ops need every slide parsed: the engine parses them before the op applies.

export type DesignPartKind = "theme" | "slideMaster" | "slideLayout"

export interface DesignHeldPart {
	readonly name: string
	readonly kind: DesignPartKind
	readonly bytes: Uint8Array
	// Its relationships part, for a master or a layout.
	readonly rels?: Uint8Array
}

// The engine's half: generated parts held in the session, and free names for them.
export interface DesignReading {
	// Holds `part` under its name, so documents, themes and source refs into it resolve like a package part's; a
	// master or layout is read into a node with `ref` (its parent and theme are the caller's to set). Holding a name
	// again replaces what was held (a part made again).
	holdDesign(part: DesignHeldPart, ref?: SlideRef): SlideNode | undefined | Refused
	// A part name of the kind unused in the package and the session ("/ppt/slideMasters/slideMaster3.xml").
	newDesignPart(kind: DesignPartKind): string
	// ODP: the source's styles.xml as the file has it (undefined: the package has none).
	stylesBytes?(): Uint8Array | undefined
	// ODP: why a size change that moves the content could not write a master page shape of styles.xml moved.
	masterMoveRefusal?(deck: Deck): Refused | undefined
	// Pptx: every branch of the mc:AlternateContent a kept shape sits in, and its element there, as the source has them
	// (undefined: none).
	keptSource?(shape: ShapeNode): { readonly branches: Uint8Array; readonly element: Uint8Array } | undefined
	// Pptx: a theme part's bytes as the session holds it now (undefined: no such theme).
	themeBytes?(part: string): Uint8Array | undefined
	// Pptx: a name for a part of another deck's master (a picture it shows), in the directory of `like` and with its
	// extension, unused in the package and the session.
	newCarriedPart?(like: string): string
	// Pptx: a part of another deck's master that is no master, layout or theme, held so the renderer resolves it (an XML
	// part is read as the package's are) until a save writes it.
	holdPart?(part: RawPart): Refused | undefined
}

// ODP: a design op that puts something in styles.xml (a gallery master page, the page layouts' size, a drawing
// resource) refused on a package without one (ODF 1.3 Part 2 §3.1), when it is sent rather than by the save.
export function withoutStyles(deck: Deck, context: ApplyContext): Refused | undefined {
	const reading = deck.format === "odp" ? designReadingOf(context) : undefined

	return reading?.stylesBytes !== undefined && reading.stylesBytes() === undefined
		? refused("unsupported", "a package without styles.xml")
		: undefined
}

export function designReadingOf(context: ApplyContext): DesignReading | undefined {
	const candidate = context as ApplyContext & Partial<DesignReading>

	return typeof candidate.holdDesign === "function" && typeof candidate.newDesignPart === "function"
		? (candidate as ApplyContext & DesignReading)
		: undefined
}

// A gallery master this session made: what makes its parts again.
export interface GalleryDesign {
	readonly themeId: string
	readonly variant: number
	// Model part names ("/ppt/theme/theme2.xml"). ODP: `master` is the master page's style:name, `theme` is empty and
	// `layouts` are the presentation page layouts (layoutType) of the layouts synthesized for it.
	readonly names: { readonly theme: string; readonly master: string; readonly layouts: readonly string[] }
	readonly master: SlideRef
	readonly layouts: readonly SlideRef[]
	// Pptx: the layouts' names by type, in the user's language (the save makes the parts again with them).
	readonly layoutNames?: LayoutNames
}

const GALLERY = new WeakMap<Deck, Map<SlideRef, GalleryDesign>>()

function galleryOf(deck: Deck): Map<SlideRef, GalleryDesign> {
	let map = GALLERY.get(deck)

	if (map === undefined) {
		map = new Map()
		GALLERY.set(deck, map)
	}

	return map
}

// The gallery masters this session made, by master ref (the writer makes their parts at the deck's size).
export function galleryDesigns(deck: Deck): ReadonlyMap<SlideRef, GalleryDesign> {
	return GALLERY.get(deck) ?? new Map<SlideRef, GalleryDesign>()
}

// ODP: the master page name a gallery master this session made is written under.
export function odpGalleryMasterName(deck: Deck, master: SlideRef): string | undefined {
	return deck.format === "odp" ? GALLERY.get(deck)?.get(master)?.names.master : undefined
}

// The Filen theme and variant a master shows, when it is one of ours (made here, or read from its name).
export function masterGalleryTheme(deck: Deck, master: SlideNode): { readonly id: string; readonly variant: number } | undefined {
	const made = GALLERY.get(deck)?.get(master.ref)

	if (made !== undefined) return { id: made.themeId, variant: made.variant }

	const named = parseThemeName(master.name)

	return named !== undefined && filenTheme(named.id) !== undefined ? named : undefined
}

// The design state an inverse puts back, kept by op identity (history keeps its ops).
interface DesignState {
	readonly masters: readonly SlideRef[]
	readonly layouts: readonly SlideRef[]
	readonly parents: readonly (readonly [SlideRef, SlideRef])[]
	readonly footers: ReadonlyMap<SlideRef, HeldFooters>
}

const PRIOR = new WeakMap<DesignOp, DesignState>()
// The gallery design an op as applied made: a redo makes the same one (its refs and part names), so later ops in
// history still name what it made.
const MADE = new WeakMap<DesignOp, GalleryDesign>()
const TOUCHES = new WeakMap<DesignOp, readonly Touch[]>()
// The steps that take an import's masters out and put them back (they move no slide).
const IMPORTED = new WeakSet<DesignOp>()

// Whether a design op judges every slide (the engine parses them all first): any but a background of some slides, and
// the step taking an import's masters out (it names no slide).
export function judgesEverySlide(op: DesignOp): boolean {
	if (op.kind === "setBackground") return op.slides === "all"

	return !(op.kind === "setTheme" && op.slides !== undefined && op.slides.length === 0)
}

// ST_SlideLayoutType values (§19.7.15) outside our eleven, to the nearest of them.
const NEAREST_LAYOUT: Readonly<Record<string, FilenLayoutType>> = {
	tx: "obj",
	twoColTx: "twoObj",
	tbl: "obj",
	txAndChart: "twoObj",
	chartAndTx: "twoObj",
	dgm: "obj",
	chart: "obj",
	txAndClipArt: "twoObj",
	clipArtAndTx: "twoObj",
	txAndObj: "twoObj",
	objAndTx: "twoObj",
	objOnly: "obj",
	txAndMedia: "twoObj",
	mediaAndTx: "twoObj",
	objOverTx: "obj",
	txOverObj: "obj",
	txAndTwoObj: "twoTxTwoObj",
	twoObjAndTx: "twoTxTwoObj",
	twoObjOverTx: "twoObj",
	fourObj: "twoObj",
	clipArtAndVertTx: "vertTx",
	vertTitleAndTxOverChart: "vertTitleAndTx",
	twoObjAndObj: "twoObj",
	objAndTwoObj: "twoObj"
}

// The layout type a slide takes on a new theme: its layout's own, the nearest of ours, else by what its layout holds.
export function targetLayoutType(layout: SlideNode | undefined): FilenLayoutType {
	const type = layout?.layoutType

	if (type !== undefined && (LAYOUT_TYPES as readonly string[]).includes(type)) return type as FilenLayoutType

	const nearest = type === undefined ? undefined : NEAREST_LAYOUT[type]

	if (nearest !== undefined) return nearest

	const placeholders = (layout?.shapes ?? []).flatMap(shape => (shape.ph === undefined ? [] : [shape.ph]))
	const types = new Set(placeholders.map(ph => ph.type))

	if (types.has("ctrTitle") || types.has("subTitle")) return "title"

	const title = types.has("title")
	const body = types.has("body") || types.has("obj") || placeholders.some(ph => ph.idx === 1)

	if (title && body) return "obj"
	if (title) return "titleOnly"

	return "blank"
}

function slidesOf(deck: Deck, refs: readonly SlideRef[]): SlideNode[] | Refused {
	const out: SlideNode[] = []

	for (const ref of refs) {
		if (!deck.slides.includes(ref)) return refused("notFound", `slide ${String(ref)}`)

		const node = deck.nodes.get(ref)

		if (node?.kind !== "slide") return refused("notFound", `slide ${String(ref)} is not parsed`)

		out.push(node)
	}

	return out
}

// ODP: the master's footers each slide shows (a slide that shows none is not listed).
function footersOf(deck: Deck): Map<SlideRef, HeldFooters> {
	const footers = new Map<SlideRef, HeldFooters>()

	if (deck.format !== "odp") return footers

	for (const ref of deck.slides) {
		const node = deck.nodes.get(ref)
		const held = node === undefined ? [] : heldFooters(node)

		if (held.length > 0) footers.set(ref, held)
	}

	return footers
}

function stateOf(deck: Deck): DesignState {
	const parents: [SlideRef, SlideRef][] = []

	for (const ref of deck.slides) {
		const parent = deck.nodes.get(ref)?.parent

		if (parent !== undefined) parents.push([ref, parent])
	}

	return { masters: [...deck.masters], layouts: [...deck.layouts], parents, footers: footersOf(deck) }
}

export function masterOfSlide(deck: Deck, slide: SlideNode): SlideRef | undefined {
	const layout = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)

	return layout?.kind === "master" ? layout.ref : layout?.parent
}

// The last revision of each gallery node the deck dropped and of its theme: one made again continues from them (render
// memo keys).
const DROPPED = new WeakMap<Deck, Map<SlideRef, { readonly node: number; readonly theme: number | undefined }>>()

// The nodes of a master the deck dropped (the master first): where a save wrote edits since undone, their sources are not
// the places the master's parts, held again, have them at. A step back puts them back as they were while the package
// they read from is the deck's (until a save writes it without them).
const KEPT = new WeakMap<Deck, Map<SlideRef, readonly SlideNode[]>>()

function keepNodes(deck: Deck, refs: readonly SlideRef[]): void {
	const nodes = refs.flatMap(ref => deck.nodes.get(ref) ?? [])
	const [master] = nodes

	if (master === undefined || nodes.length !== refs.length) return

	let kept = KEPT.get(deck)

	if (kept === undefined) {
		kept = new Map()
		KEPT.set(deck, kept)
	}

	kept.set(master.ref, nodes)
}

// Puts a dropped master's kept nodes back into the deck's table; false when there are none, or a save since moved the
// deck's base.
function putBackNodes(deck: Deck, master: SlideRef): boolean {
	const nodes = KEPT.get(deck)?.get(master)

	KEPT.get(deck)?.delete(master)

	if (nodes === undefined || nodes[0]?.src?.epoch !== baseEpoch(deck)) return false

	for (const node of nodes) {
		if (node.theme !== undefined) node.theme.revision = nextThemeRevision(deck, node.ref)

		node.revision = nextRevision(deck, node.ref)
		deck.nodes.set(node.ref, node)
	}

	return true
}

// The parts a pptx gallery design generates at a slide size.
function galleryParts(design: GalleryDesign, size: Deck["size"]): ReturnType<typeof designSet> | undefined {
	const theme = filenTheme(design.themeId)

	// Ids are the writer's to choose (unique in the package it writes); these are placeholders.
	return theme === undefined
		? undefined
		: designSet(
				theme,
				design.variant,
				size,
				{ theme: zipOf(design.names.theme), master: zipOf(design.names.master), layouts: design.names.layouts.map(zipOf) },
				2_147_483_648,
				design.layoutNames
			)
}

// A pptx gallery design's master and layouts as it generates them at a slide size, read apart from the session.
function generatedNodes(design: GalleryDesign, size: Deck["size"]): ReadonlyMap<SlideRef, SlideNode> {
	const set = galleryParts(design, size)
	const out = new Map<SlideRef, SlideNode>()
	const read = (ref: SlideRef | undefined, part: string | undefined, markup: string): void => {
		if (ref === undefined || part === undefined) return

		const { node } = readSlidePart({
			ref,
			part,
			document: parseXml(encodeUtf8(XML_DECLARATION + markup)),
			relationships: new Relationships([]),
			epoch: 0,
			tally: new DeckTally(),
			media: { contentType: () => undefined, size: () => undefined },
			refOf: () => undefined,
			themeOf: () => undefined,
			action: () => undefined
		})

		out.set(ref, node)
	}

	if (set !== undefined) {
		read(design.master, design.names.master, set.master.markup)
		set.layouts.forEach((layout, index) => read(design.layouts[index], design.names.layouts[index], layout.markup))
	}

	return out
}

// Whether a gallery node's content is what its design generates (nothing edited on it, or every edit undone).
function asGenerated(node: SlideNode, generated: SlideNode | undefined): boolean {
	const content = ({ ref: _ref, part: _part, parent: _parent, theme: _theme, ...own }: SlideNode): unknown => own

	return generated !== undefined && sameDigest(content(node), content(generated))
}

// Whether a gallery node and its shapes read from its own part, at the places the generated markup has them at (one an
// undo brought back after a save reads from held markup, or from where that save put it).
function sameSources(node: SlideNode, generated: SlideNode | undefined): boolean {
	const places = (of: SlideNode | undefined): string[] => {
		const out = [of?.part ?? "", of?.src?.format === "pptx" ? of.src.part : ""]
		const shapes: string[] = []

		visitSources(of?.shapes, src => {
			shapes.push(`${src.part} ${String(src.node)}`)

			return src
		})

		return [...out, ...shapes.sort()]
	}

	return sameDigest(places(node), places(generated))
}

// Whether a gallery master and its layouts are as their design generates them: none of them edited, added or deleted.
// `sources`: whether they also read from where the generated parts have them, so parts held again serve them as they are.
function reproduced(deck: Deck, design: GalleryDesign): { readonly sources: boolean } | undefined {
	const own = new Set(design.layouts)

	if (deck.layouts.some(ref => !own.has(ref) && deck.nodes.get(ref)?.parent === design.master)) return undefined

	const generated = generatedNodes(design, deck.size)
	let sources = true

	for (const ref of [design.master, ...design.layouts]) {
		const node = deck.nodes.get(ref)
		const made = generated.get(ref)

		if (node === undefined || !asGenerated(node, made)) return undefined

		sources &&= sameSources(node, made)
	}

	return { sources }
}

// Masters this session made that no slide uses any more leave the deck with their layouts (an undo makes them again,
// byte for byte, from their GalleryDesign, or puts their nodes back); one the Slide Master view changed stays, or whose
// list of layouts it did.
function dropUnusedGallery(deck: Deck): void {
	const gallery = GALLERY.get(deck)

	if (gallery === undefined) return

	const used = new Set<SlideRef>()

	for (const ref of deck.slides) {
		const node = deck.nodes.get(ref)
		const master = node === undefined ? undefined : masterOfSlide(deck, node)

		if (master !== undefined) used.add(master)
	}

	for (const [ref, design] of gallery) {
		if (used.has(ref) || !deck.masters.includes(ref)) continue

		if (deck.format === "pptx") {
			const made = reproduced(deck, design)

			if (made === undefined) continue
			if (!made.sources) keepNodes(deck, [design.master, ...design.layouts])
		}

		const layouts = new Set(design.layouts)

		// ODP: layouts synthesized for the master later (a slide moved onto it as the file's own theme) go with it.
		for (const layout of deck.layouts) if (deck.nodes.get(layout)?.parent === ref) layouts.add(layout)

		forgetGallery(deck, design)
		deck.masters = deck.masters.filter(master => master !== ref)
		deck.layouts = deck.layouts.filter(layout => !layouts.has(layout))
	}
}

// A gallery master's nodes out of the deck's table (its last revisions kept).
function forgetGallery(deck: Deck, design: GalleryDesign): void {
	dropNodes(deck, [design.master, ...design.layouts])
}

function dropNodes(deck: Deck, refs: readonly SlideRef[]): void {
	let revisions = DROPPED.get(deck)

	if (revisions === undefined) {
		revisions = new Map()
		DROPPED.set(deck, revisions)
	}

	for (const ref of refs) {
		const node = deck.nodes.get(ref)

		if (node === undefined) continue

		revisions.set(ref, { node: node.revision, theme: node.theme?.revision ?? revisions.get(ref)?.theme })
		deck.nodes.delete(ref)
	}
}

function nextRevision(deck: Deck, ref: SlideRef): number {
	return (deck.nodes.get(ref)?.revision ?? DROPPED.get(deck)?.get(ref)?.node ?? -1) + 1
}

function nextThemeRevision(deck: Deck, ref: SlideRef): number {
	return (deck.nodes.get(ref)?.theme?.revision ?? DROPPED.get(deck)?.get(ref)?.theme ?? -1) + 1
}

function slideTouch(slide: SlideRef, dirt: Extract<Touch, { kind: "slide" }>["dirt"]): Touch {
	return { kind: "slide", slide, dirt }
}

// What a theme change touches: every slide (drawn again on its new layout) and every master and layout it adds or
// drops (their nodes).
function themeTouches(before: DesignState, after: DesignState): Touch[] {
	// A slide's node: its layout is part of it (the writer retargets only the relationship when nothing else of the
	// slide changed).
	const out: Touch[] = after.parents.map(([slide]) => slideTouch(slide, { kind: "node" }))
	const missing = (a: readonly SlideRef[], b: readonly SlideRef[]): SlideRef[] => {
		const set = new Set(b)

		return a.filter(ref => !set.has(ref))
	}

	for (const ref of [
		...missing(after.masters, before.masters),
		...missing(before.masters, after.masters),
		...missing(after.layouts, before.layouts),
		...missing(before.layouts, after.layouts)
	])
		out.push(slideTouch(ref, { kind: "node" }))

	return out
}

// The parts of a gallery design made at the deck's size and held; with `again`, onto its existing nodes.
function holdGallery(deck: Deck, design: GalleryDesign, reading: DesignReading, again: boolean): Refused | undefined {
	if (deck.format === "odp") return holdOdpGallery(deck, design, reading, again)
	if (again && putBackNodes(deck, design.master)) return undefined

	const set = galleryParts(design, deck.size)

	if (set === undefined) return refused("unsupported", `theme ${design.themeId}`)

	// A theme part whose schemes the user set is held with them; held as a save writes it (the base a scheme edit
	// starts from).
	const themeHeld = reading.holdDesign({
		name: design.names.theme,
		kind: "theme",
		bytes: customTheme(deck, design.names.theme)?.bytes ?? encodeUtf8(XML_DECLARATION + set.theme.markup)
	})

	if (isRefused(themeHeld)) return themeHeld

	const masterRevision = again ? nextRevision(deck, design.master) : 0
	const themeRevision = nextThemeRevision(deck, design.master)
	// Held as a save adds them (the declaration first), so the nodes' source refs name the written parts' elements.
	const master = reading.holdDesign(
		{
			name: design.names.master,
			kind: "slideMaster",
			bytes: encodeUtf8(XML_DECLARATION + set.master.markup),
			rels: encodeUtf8(set.master.rels ?? "")
		},
		design.master
	)

	if (master === undefined || isRefused(master)) return master ?? refused("failed", "the theme's master was not read")

	master.theme = { part: design.names.theme, revision: themeRevision }
	master.revision = masterRevision
	deck.nodes.set(design.master, master)

	for (const [index, layoutSet] of set.layouts.entries()) {
		const ref = design.layouts[index]
		const name = design.names.layouts[index]

		if (ref === undefined || name === undefined) return refused("failed", "a theme layout without a ref")

		const revision = again ? nextRevision(deck, ref) : 0
		const layout = reading.holdDesign(
			{ name, kind: "slideLayout", bytes: encodeUtf8(XML_DECLARATION + layoutSet.markup), rels: encodeUtf8(layoutSet.rels ?? "") },
			ref
		)

		if (layout === undefined || isRefused(layout)) return layout ?? refused("failed", "a theme layout was not read")

		layout.parent = design.master
		layout.layoutType ??= layoutSet.type
		layout.revision = revision
		deck.nodes.set(ref, layout)
	}

	return undefined
}

// ODP: the gallery master page (themes/odp.ts odpGalleryMaster at the deck's size) held as a styles document of its
// own and read into the master's node; its layouts synthesized as the reader synthesizes them, one per presentation
// page layout, with the placeholders of a layout of the same page layout the deck has.
function holdOdpGallery(deck: Deck, design: GalleryDesign, reading: DesignReading, again: boolean): Refused | undefined {
	const theme = filenTheme(design.themeId)

	if (theme === undefined) return refused("unsupported", `theme ${design.themeId}`)

	const generated = odpGalleryMaster(theme, design.variant, deck.size, design.names.master, themeName(theme, design.variant))
	const masterRevision = again ? nextRevision(deck, design.master) : 0
	const master = reading.holdDesign(
		{ name: design.names.master, kind: "slideMaster", bytes: encodeUtf8(generated.document) },
		design.master
	)

	if (master === undefined || isRefused(master)) return master ?? refused("failed", "the theme's master page was not read")

	master.revision = masterRevision
	deck.nodes.set(design.master, master)

	for (const [index, ref] of design.layouts.entries()) {
		const type = design.names.layouts[index] ?? ""
		const held = deck.nodes.get(ref)
		const like = deck.layouts
			.map(each => deck.nodes.get(each))
			.find(node => node !== undefined && node.ref !== ref && node.layoutType === type && node.parent !== design.master)
		const layout: SlideNode = {
			ref,
			kind: "layout",
			part: master.part,
			synthetic: true,
			...(like?.name === undefined ? {} : { name: like.name }),
			...(type === "" ? {} : { layoutType: type }),
			parent: design.master,
			showMasterShapes: true,
			hidden: false,
			shapes: (like?.shapes ?? held?.shapes ?? []).map(shape => ({ ...shape })),
			comments: [],
			revision: again ? nextRevision(deck, ref) : 0
		}

		deck.nodes.set(ref, layout)
	}

	return undefined
}

// --- another deck's masters (Keep Source Formatting) ---

// A master of another deck an import holds as this deck's (pptx): the refs of its master and layouts, its parts under
// this deck's names (the master first) until a save writes them (emit/design.ts), and a digest of what it was made
// from (a paste of the same master again takes this one).
export interface ForeignDesign {
	readonly master: SlideRef
	readonly layouts: readonly SlideRef[]
	readonly parts: readonly RawPart[]
	readonly digest: string
}

const FOREIGN = new WeakMap<Deck, Map<SlideRef, ForeignDesign>>()

export function foreignDesigns(deck: Deck): ReadonlyMap<SlideRef, ForeignDesign> {
	return FOREIGN.get(deck) ?? new Map<SlideRef, ForeignDesign>()
}

// A part of a master of another deck the deck holds (a picture its master or a layout shows), by part name.
export function foreignDesignPart(deck: Deck, part: string): RawPart | undefined {
	const designs = FOREIGN.get(deck)

	if (designs === undefined) return undefined

	const key = partKey(part)

	for (const design of designs.values()) for (const each of design.parts) if (partKey(each.name) === key) return each

	return undefined
}

// The parts' bytes in order (their names and relationships aside, which a paste gives anew).
function designDigest(parts: readonly RawPart[]): string {
	return parts.map(part => `${String(part.bytes.length)}:${String(crc32(part.bytes))}`).join(",")
}

function zipOf(name: string): string {
	return name.startsWith("/") ? name.slice(1) : name
}

// A part's relationships with their internal targets renamed by `names` (part key → model name); one to a part the
// design does not hold is left out (nothing would be there).
function renamedRelationships(part: RawPart, name: string, names: ReadonlyMap<string, string>): Uint8Array | undefined {
	if (part.rels === undefined) return undefined

	const out: PendingRelationship[] = []

	for (const relationship of parseRelationships(part.rels, zipOf(part.name)).all) {
		if (relationship.external) {
			out.push({ id: relationship.id, type: relationship.type, target: relationship.target, external: true })

			continue
		}

		const target = relationship.partName === undefined ? undefined : names.get(partKey(relationship.partName))

		if (target !== undefined) out.push({ id: relationship.id, type: relationship.type, target: zipOf(target), external: false })
	}

	return relationshipsPartBytes(zipOf(name), out)
}

type ImportOp = Extract<SlideOp, { kind: "import" }>

// What an import's designs made of the deck.
export interface HeldDesigns {
	// As applied: under the names they took here (a design the deck held already, with none).
	readonly designs: readonly ImportedDesign[]
	// Per design, the refs of its master and its layouts (in its `layouts` order).
	readonly refs: readonly (readonly SlideRef[])[]
	// The layout here of a slide's master and layout in the deck it came from.
	layoutOf(design: ImportedSlide["design"]): SlideRef | undefined
	// Takes the masters it added out again (an undo), with what it touched; none when it added none.
	readonly inverse?: DesignOp
	// Back to the deck as it was (the import refused after its designs were held).
	rollback(): void
}

// The masters an import of another deck's slides brings (Keep Source Formatting): each held as this deck's own, with
// its layouts and theme, under part names free here; a master the deck holds already from the same bytes (a paste of
// the same slides again) is taken as it is. A redo gives each the names and refs it took.
export function importDesigns(deck: Deck, op: ImportOp, context: ApplyContext): HeldDesigns | Refused {
	const designs = op.designs ?? []
	const before = stateOf(deck)
	const held: ForeignDesign[] = []
	const applied: ImportedDesign[] = []
	const refs: SlideRef[][] = []
	const byMaster = new Map<SlideRef, number>()
	const rollback = (): void => {
		deck.masters = [...before.masters]
		deck.layouts = [...before.layouts]

		for (const design of held) forgetForeign(deck, design)
	}
	const fail = (refusal: Refused): Refused => {
		rollback()

		return refusal
	}

	if (designs.length > 0 && deck.format !== "pptx") return refused("unsupported", "another deck's master in this format")
	if (op.designRefs !== undefined && op.designRefs.length !== designs.length) return refused("malformed", "import designs")

	const reading = designs.length === 0 ? undefined : designReadingOf(context)

	for (const [k, design] of designs.entries()) {
		if (byMaster.has(design.master)) return fail(refused("malformed", "a master given twice"))

		byMaster.set(design.master, k)

		const given = op.designRefs?.[k]

		if (given !== undefined && given.length !== design.layouts.length + 1) return fail(refused("malformed", "import design refs"))

		// A design the deck holds (a redo onto one an earlier paste made, or one the deck had before).
		if (given?.[0] !== undefined && deck.masters.includes(given[0])) {
			applied.push(design)
			refs.push([...given])

			continue
		}

		if (design.parts.length === 0) return fail(refused("stale", "the pasted slides' master is no longer held"))

		const digest = designDigest(design.parts)
		const same =
			given === undefined
				? [...(FOREIGN.get(deck)?.values() ?? [])].find(
						each =>
							each.digest === digest &&
							each.layouts.length === design.layouts.length &&
							deck.masters.includes(each.master) &&
							each.layouts.every(ref => deck.layouts.includes(ref))
					)
				: undefined

		if (same !== undefined) {
			applied.push({ master: design.master, parts: [], layouts: design.layouts })
			refs.push([same.master, ...same.layouts])

			continue
		}

		if (reading === undefined) return fail(refused("notImplemented", "design parts in this session"))

		const made = holdForeign(deck, design, given, digest, reading, context)

		if (isRefused(made)) return fail(made)

		held.push(made.held)
		applied.push(made.design)
		refs.push([made.held.master, ...made.held.layouts])
		deck.masters = [...deck.masters, made.held.master]
		deck.layouts = [...deck.layouts, ...made.held.layouts]
	}

	let inverse: DesignOp | undefined

	if (held.length > 0) {
		const touches: Touch[] = [{ kind: "presentation", what: "themes" }]

		for (const design of held) for (const ref of [design.master, ...design.layouts]) touches.push(slideTouch(ref, { kind: "node" }))

		inverse = { family: "design", kind: "setTheme", theme: { kind: "deck", part: "" }, slides: [] }
		PRIOR.set(inverse, before)
		TOUCHES.set(inverse, touches)
		IMPORTED.add(inverse)
		deck.revision++
	}

	return {
		designs: applied,
		refs,
		layoutOf(source) {
			const k = source === undefined ? undefined : byMaster.get(source.master)
			const design = k === undefined ? undefined : designs[k]
			const index = design?.layouts.findIndex(each => each.ref === source?.layout) ?? -1

			return k === undefined || index < 0 ? undefined : refs[k]?.[index + 1]
		},
		...(inverse === undefined ? {} : { inverse }),
		rollback
	}
}

// The touches of the designs an import as applied added (their masters and layouts, read by the slide family); one the
// deck held already came back without parts, and is untouched.
export function importDesignTouches(op: ImportOp): Touch[] {
	const refs = (op.designRefs ?? []).filter((_, k) => (op.designs?.[k]?.parts.length ?? 0) > 0)

	return refs.length === 0 ? [] : [{ kind: "presentation", what: "themes" }, ...refs.flat().map(ref => slideTouch(ref, { kind: "node" }))]
}

// One master of another deck held: its parts renamed to names free here (a redo's are named already), the theme, the
// master and its layouts read into nodes, the rest held for the renderer.
function holdForeign(
	deck: Deck,
	design: ImportedDesign,
	given: readonly SlideRef[] | undefined,
	digest: string,
	reading: DesignReading,
	context: ApplyContext
): { readonly held: ForeignDesign; readonly design: ImportedDesign } | Refused {
	const masterPart = design.parts[0]
	const newCarriedPart = reading.newCarriedPart
	const holdPart = reading.holdPart

	if (newCarriedPart === undefined || holdPart === undefined) return refused("notImplemented", "design parts in this session")

	if (masterPart?.rels === undefined) return refused("malformed", "a pasted master without its relationships")

	const themeTarget = parseRelationships(masterPart.rels, zipOf(masterPart.name)).all.find(
		relationship => !relationship.external && relationshipKind(relationship.type) === "theme"
	)?.partName
	const themeKey = themeTarget === undefined ? undefined : partKey(themeTarget)
	const layoutKeys = new Set(design.layouts.map(layout => partKey(layout.part)))
	const names = new Map<string, string>()
	const rename = given === undefined

	if (themeKey === undefined) return refused("malformed", "a pasted master without its theme")

	for (const [index, part] of design.parts.entries()) {
		const key = partKey(part.name)

		if (names.has(key)) return refused("malformed", "a pasted master's part given twice")

		names.set(
			key,
			!rename
				? part.name
				: index === 0
					? reading.newDesignPart("slideMaster")
					: layoutKeys.has(key)
						? reading.newDesignPart("slideLayout")
						: key === themeKey
							? reading.newDesignPart("theme")
							: newCarriedPart(part.name)
		)
	}

	if (!names.has(themeKey) || design.layouts.some(layout => !names.has(partKey(layout.part))))
		return refused("malformed", "a pasted master without its layouts or theme")

	const parts: RawPart[] = design.parts.map(part => {
		const name = names.get(partKey(part.name)) ?? part.name
		const rels = renamedRelationships(part, name, names)

		return { name, contentType: part.contentType, bytes: part.bytes, ...(rels === undefined ? {} : { rels }) }
	})
	const partOf = (key: string): RawPart | undefined => parts[design.parts.findIndex(part => partKey(part.name) === key)]
	const theme = partOf(themeKey) as RawPart
	const master = parts[0] as RawPart
	const masterRef = given?.[0] ?? context.newSlideRef()
	const layoutRefs = design.layouts.map((_, index) => given?.[index + 1] ?? context.newSlideRef())
	const register = (): { readonly held: ForeignDesign; readonly design: ImportedDesign } => {
		const held: ForeignDesign = { master: masterRef, layouts: layoutRefs, parts, digest }
		let registry = FOREIGN.get(deck)

		if (registry === undefined) {
			registry = new Map()
			FOREIGN.set(deck, registry)
		}

		registry.set(masterRef, held)

		return {
			held,
			design: {
				master: design.master,
				parts,
				layouts: design.layouts.map(layout => ({ ref: layout.ref, part: partOf(partKey(layout.part))?.name ?? layout.part }))
			}
		}
	}

	if (given !== undefined && putBackNodes(deck, masterRef)) return register()

	const themeHeld = reading.holdDesign({ name: theme.name, kind: "theme", bytes: customTheme(deck, theme.name)?.bytes ?? theme.bytes })

	if (isRefused(themeHeld)) return themeHeld

	const kinds = new Set([master.name, theme.name, ...design.layouts.map(layout => partOf(partKey(layout.part))?.name)].map(String))

	for (const part of parts) {
		if (kinds.has(part.name)) continue

		const refusal = holdPart(part)

		if (refusal !== undefined) return refusal
	}

	const masterNode = reading.holdDesign(
		{ name: master.name, kind: "slideMaster", bytes: master.bytes, ...(master.rels === undefined ? {} : { rels: master.rels }) },
		masterRef
	)

	if (masterNode === undefined || isRefused(masterNode)) return masterNode ?? refused("failed", "the pasted master was not read")

	masterNode.theme = { part: theme.name, revision: nextThemeRevision(deck, masterRef) }
	masterNode.revision = nextRevision(deck, masterRef)

	const layoutNodes: SlideNode[] = []

	for (const [index, layout] of design.layouts.entries()) {
		const part = partOf(partKey(layout.part)) as RawPart
		const ref = layoutRefs[index] as SlideRef
		const node = reading.holdDesign(
			{ name: part.name, kind: "slideLayout", bytes: part.bytes, ...(part.rels === undefined ? {} : { rels: part.rels }) },
			ref
		)

		if (node === undefined || isRefused(node)) return node ?? refused("failed", "a pasted layout was not read")

		node.parent = masterRef
		node.revision = nextRevision(deck, ref)
		layoutNodes.push(node)
	}

	deck.nodes.set(masterRef, masterNode)

	for (const node of layoutNodes) deck.nodes.set(node.ref, node)

	return register()
}

// A held master of another deck out of the deck's table (its nodes and last revisions kept): a redo puts it back.
function forgetForeign(deck: Deck, design: ForeignDesign): void {
	keepNodes(deck, [design.master, ...design.layouts])
	dropNodes(deck, [design.master, ...design.layouts])
	FOREIGN.get(deck)?.delete(design.master)
}

// Back to a state an op recorded: a gallery master coming back after a save removed its parts has them made again
// (the same bytes, so its nodes' source refs stand).
function restore(deck: Deck, state: DesignState, reading: DesignReading | undefined): Refused | undefined {
	for (const ref of state.masters) {
		const design = GALLERY.get(deck)?.get(ref)

		if (design === undefined || (deck.masters.includes(ref) && deck.nodes.has(ref))) continue
		if (reading === undefined) return refused("notImplemented", "design parts in this session")

		const held = holdGallery(deck, design, reading, true)

		if (held !== undefined) return held
	}

	deck.masters = [...state.masters]
	deck.layouts = [...state.layouts]

	for (const design of GALLERY.get(deck)?.values() ?? []) {
		if (deck.masters.includes(design.master) || !deck.nodes.has(design.master)) continue
		if (deck.format === "pptx" && reproduced(deck, design)?.sources !== true) keepNodes(deck, [design.master, ...design.layouts])

		forgetGallery(deck, design)
	}

	for (const design of [...(FOREIGN.get(deck)?.values() ?? [])]) if (!deck.masters.includes(design.master)) forgetForeign(deck, design)

	for (const [slide, parent] of state.parents) {
		const node = deck.nodes.get(slide)

		if (node !== undefined && node.parent !== parent) {
			node.parent = parent
			node.revision++

			if (deck.format === "odp") restoreFooters(node, state.footers.get(slide) ?? [])
		}
	}

	return undefined
}

function themeApplied<O extends DesignOp>(deck: Deck, op: O, before: DesignState): ApplyResult<O> {
	const after = stateOf(deck)
	const touches = themeTouches(before, after)
	const slides = after.parents.map(([slide]) => slide)
	const inverse: DesignOp = { family: "design", kind: "setTheme", theme: { kind: "deck", part: "" }, slides }

	PRIOR.set(inverse, before)
	TOUCHES.set(op, touches)
	TOUCHES.set(inverse, touches)
	deck.revision++

	return { kind: "applied", inverse: { ops: [inverse], bytes: 64 + 16 * before.parents.length }, op }
}

// Every slide parsed (a theme op moves every slide it names, and judges which masters stay by all of them).
function allParsed(deck: Deck): Refused | undefined {
	for (const ref of deck.slides)
		if (deck.nodes.get(ref)?.kind !== "slide") return refused("notFound", `slide ${String(ref)} is not parsed`)

	return undefined
}

// --- setTheme / setVariant ---

type SetTheme = Extract<DesignOp, { kind: "setTheme" }>

function applyGallery(
	deck: Deck,
	op: SetTheme,
	themeId: string,
	variant: number,
	layoutNames: LayoutNames | undefined,
	context: ApplyContext,
	reuse: GalleryDesign | undefined
): ApplyResult<SetTheme> {
	if (deck.format !== "pptx" && deck.format !== "odp") return refused("unsupported", "a gallery theme in this format")

	const reading = designReadingOf(context)

	if (reading === undefined) return refused("notImplemented", "design parts in this session")

	const stylesless = withoutStyles(deck, context)

	if (stylesless !== undefined) return stylesless
	if (filenTheme(themeId) === undefined) return refused("notFound", `theme ${themeId}`)
	if (!Number.isInteger(variant) || variant < 0 || variant > 3) return refused("malformed", "theme variant")

	const unparsed = allParsed(deck)

	if (unparsed !== undefined) return unparsed

	const slides = slidesOf(deck, op.slides ?? deck.slides)

	if (isRefused(slides)) return slides

	const before = stateOf(deck)
	const design: GalleryDesign =
		reuse ??
		(deck.format === "odp"
			? odpDesign(deck, slides, themeId, variant, reading, context)
			: {
					themeId,
					variant,
					names: {
						theme: reading.newDesignPart("theme"),
						master: reading.newDesignPart("slideMaster"),
						layouts: LAYOUT_TYPES.map(() => reading.newDesignPart("slideLayout"))
					},
					master: context.newSlideRef(),
					layouts: LAYOUT_TYPES.map(() => context.newSlideRef()),
					...(layoutNames === undefined ? {} : { layoutNames })
				})
	const held = holdGallery(deck, design, reading, reuse !== undefined)

	if (held !== undefined) return held

	galleryOf(deck).set(design.master, design)
	deck.masters = [...deck.masters, design.master]
	deck.layouts = [...deck.layouts, ...design.layouts]

	// pptx: by the layout type the slide's layout is nearest; ODP: by its presentation page layout.
	const byType = new Map<string, SlideRef>(
		deck.format === "odp"
			? design.names.layouts.map((type, index) => [type, design.layouts[index] as SlideRef])
			: LAYOUT_TYPES.map((type, index) => [type, design.layouts[index] as SlideRef])
	)

	for (const slide of slides) {
		const current = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)
		const target = byType.get(deck.format === "odp" ? (current?.layoutType ?? "") : targetLayoutType(current))

		if (target === undefined) continue

		slide.parent = target
		slide.revision++
		showMasterFooters(slide, context)
	}

	dropUnusedGallery(deck)

	const applied = themeApplied(deck, { ...op, slides: slides.map(slide => slide.ref) }, before)

	if (applied.kind === "applied") MADE.set(applied.op, design)

	return applied
}

// ODP: a gallery design's master page name and one layout per presentation page layout the moved slides have.
function odpDesign(
	deck: Deck,
	slides: readonly SlideNode[],
	themeId: string,
	variant: number,
	reading: DesignReading,
	context: ApplyContext
): GalleryDesign {
	const types: string[] = []

	for (const slide of slides) {
		const type = (slide.parent === undefined ? undefined : deck.nodes.get(slide.parent))?.layoutType ?? ""

		if (!types.includes(type)) types.push(type)
	}

	return {
		themeId,
		variant,
		names: { theme: "", master: reading.newDesignPart("slideMaster"), layouts: types },
		master: context.newSlideRef(),
		layouts: types.map(() => context.newSlideRef())
	}
}

// How a ThemeChoice of kind "deck" names a master: its part (pptx), or "/styles.xml#" and its name (ODP, where every
// master page lives in styles.xml).
export function deckThemeKey(master: SlideNode): string {
	return master.part === "/styles.xml" ? `${master.part}#${master.name ?? ""}` : master.part
}

// ODP: a layout of `master` for the presentation page layout the slide had, made as the reader makes them (layouts
// are synthesized per master and page layout, never written).
function synthesizedLayout(deck: Deck, master: SlideNode, current: SlideNode, ref: SlideRef): SlideNode {
	const layout: SlideNode = {
		ref,
		kind: "layout",
		part: master.part,
		synthetic: true,
		...(current.name === undefined ? {} : { name: current.name }),
		...(current.layoutType === undefined ? {} : { layoutType: current.layoutType }),
		parent: master.ref,
		showMasterShapes: true,
		hidden: false,
		shapes: current.shapes.map(shape => ({ ...shape })),
		comments: [],
		revision: 0
	}
	const at = deck.layouts.findLastIndex(each => deck.nodes.get(each)?.parent === master.ref)

	deck.nodes.set(ref, layout)
	deck.layouts = at < 0 ? [...deck.layouts, ref] : [...deck.layouts.slice(0, at + 1), ref, ...deck.layouts.slice(at + 1)]

	return layout
}

// The file's own theme: the slides onto the master `key` names, each on its layout of the same type (else the
// nearest, else, in ODP, one made for its page layout, else the master's first).
function applyDeckTheme(deck: Deck, op: SetTheme, key: string, context: ApplyContext): ApplyResult<SetTheme> {
	const master = deck.masters.map(ref => deck.nodes.get(ref)).find(node => node !== undefined && deckThemeKey(node) === key)

	if (master === undefined) return refused("notFound", `master ${key}`)

	const unparsed = allParsed(deck)

	if (unparsed !== undefined) return unparsed

	const slides = slidesOf(deck, op.slides ?? deck.slides)

	if (isRefused(slides)) return slides

	const before = stateOf(deck)
	const own = (): SlideNode[] =>
		deck.layouts.map(ref => deck.nodes.get(ref)).filter((node): node is SlideNode => node?.parent === master.ref)

	for (const slide of slides) {
		const current = slide.parent === undefined ? undefined : deck.nodes.get(slide.parent)

		if (current?.parent === master.ref) continue

		const layouts = own()
		const type = current?.layoutType
		let target =
			layouts.find(layout => type !== undefined && layout.layoutType === type) ??
			(deck.format === "odp" ? undefined : layouts.find(layout => layout.layoutType === targetLayoutType(current)))

		if (target === undefined && deck.format === "odp" && current !== undefined)
			target = synthesizedLayout(deck, master, current, context.newSlideRef())

		target ??= layouts[0]

		if (target === undefined || target.ref === slide.parent) continue

		slide.parent = target.ref
		slide.revision++
		showMasterFooters(slide, context)
	}

	dropUnusedGallery(deck)

	return themeApplied(deck, { ...op, slides: slides.map(slide => slide.ref) }, before)
}

function setTheme(deck: Deck, op: SetTheme, context: ApplyContext): ApplyResult<SetTheme> {
	const prior = PRIOR.get(op)

	if (prior !== undefined) {
		const before = stateOf(deck)
		const refusal = restore(deck, prior, designReadingOf(context))

		if (refusal !== undefined) return refusal

		const own = IMPORTED.has(op) ? TOUCHES.get(op) : undefined

		// An import's masters taken out or put back: no slide moves, so only they are touched.
		if (own !== undefined) {
			const inverse: DesignOp = { family: "design", kind: "setTheme", theme: { kind: "deck", part: "" }, slides: [] }

			PRIOR.set(inverse, before)
			TOUCHES.set(inverse, own)
			IMPORTED.add(inverse)
			deck.revision++

			return { kind: "applied", inverse: { ops: [inverse], bytes: 64 }, op }
		}

		const applied = themeApplied(deck, op, before)

		return applied
	}

	return op.theme.kind === "gallery"
		? applyGallery(deck, op, op.theme.id, op.theme.variant, op.theme.layoutNames, context, MADE.get(op))
		: applyDeckTheme(deck, op, op.theme.part, context)
}

type SetVariant = Extract<DesignOp, { kind: "setVariant" }>

// A variant of a master's gallery theme: that theme again in the variant, for the slides on the master.
function setVariant(deck: Deck, op: SetVariant, context: ApplyContext): ApplyResult<SetVariant> {
	const master = deck.nodes.get(op.master)

	if (master?.kind !== "master") return refused("notFound", `master ${String(op.master)}`)

	const theme = masterGalleryTheme(deck, master)

	if (theme === undefined) return refused("unsupported", "a variant of a theme that is not one of ours")

	const unparsed = allParsed(deck)

	if (unparsed !== undefined) return unparsed

	const slides = deck.slides.filter(ref => {
		const node = deck.nodes.get(ref)

		return node !== undefined && masterOfSlide(deck, node) === master.ref
	})
	// The new variant's layouts keep the names the master's have (the language the deck was made in).
	const layoutNames: Partial<Record<string, string>> = {}

	for (const ref of deck.layouts) {
		const layout = deck.nodes.get(ref)

		if (layout?.parent === master.ref && layout.layoutType !== undefined && layout.name !== undefined)
			layoutNames[layout.layoutType] ??= layout.name
	}

	const applied = applyGallery(
		deck,
		{ family: "design", kind: "setTheme", theme: { kind: "gallery", id: theme.id, variant: op.variant, layoutNames }, slides },
		theme.id,
		op.variant,
		layoutNames,
		context,
		MADE.get(op)
	)

	if (applied.kind === "refused") return applied

	const touches = TOUCHES.get(applied.op)
	const made = MADE.get(applied.op)

	if (touches !== undefined) TOUCHES.set(op, touches)
	if (made !== undefined) MADE.set(op, made)

	return { kind: "applied", inverse: applied.inverse, op }
}

// --- setThemeScheme ---

type SetThemeScheme = Extract<DesignOp, { kind: "setThemeScheme" }>

// The theme part's colour or font scheme set (or back to the part's own), held under the part's name so every node
// on it draws with it; the masters on the part are redrawn (their theme revision bumps).
function setThemeScheme(deck: Deck, op: SetThemeScheme, context: ApplyContext): ApplyResult<SetThemeScheme> {
	if (deck.format !== "pptx") return refused("unsupported", "theme colours or fonts in this format")

	const master = deck.nodes.get(op.master)

	if (master?.kind !== "master") return refused("notFound", `master ${String(op.master)}`)
	if (master.theme === undefined) return refused("unsupported", "a master without a theme")
	if (op.colors !== undefined && op.colors !== "theme" && !validColorScheme(op.colors)) return refused("malformed", "theme colours")
	if (op.fonts !== undefined && op.fonts !== "theme" && !validFontScheme(op.fonts)) return refused("malformed", "theme fonts")

	const reading = designReadingOf(context)

	if (reading?.themeBytes === undefined) return refused("notImplemented", "design parts in this session")

	const part = master.theme.part
	const entry = customTheme(deck, part)
	const base = entry?.base ?? reading.themeBytes(part)

	if (base === undefined) return refused("notFound", `theme ${part}`)

	const colors = op.colors === undefined ? entry?.colors : op.colors === "theme" ? undefined : op.colors
	const fonts = op.fonts === undefined ? entry?.fonts : op.fonts === "theme" ? undefined : op.fonts
	const bytes = customisedTheme(base, colors, fonts)

	if (isRefused(bytes)) return bytes

	const held = reading.holdDesign({ name: part, kind: "theme", bytes })

	if (isRefused(held)) return held

	setCustomTheme(deck, { part, base, colors, fonts, bytes })

	const key = partKey(part)
	const touches: Touch[] = [{ kind: "presentation", what: "themes" }]

	for (const node of deck.nodes.values()) {
		if (node.theme === undefined || partKey(node.theme.part) !== key) continue

		node.theme.revision++

		if (node.kind === "master") touches.push(slideTouch(node.ref, { kind: "slidePart", part: "attributes" }))
	}

	const inverse: SetThemeScheme = {
		family: "design",
		kind: "setThemeScheme",
		master: op.master,
		...(op.colors === undefined ? {} : { colors: entry?.colors ?? "theme" }),
		...(op.fonts === undefined ? {} : { fonts: entry?.fonts ?? "theme" })
	}

	TOUCHES.set(op, touches)
	TOUCHES.set(inverse, touches)
	deck.revision++

	return { kind: "applied", inverse: { ops: [inverse], bytes: 64 }, op }
}

// --- setSize ---

type SetSize = Extract<DesignOp, { kind: "setSize" }>

function scaledXfrm(xfrm: Xfrm, s: number, dx: number, dy: number): Xfrm {
	return {
		...xfrm,
		x: Math.round(xfrm.x * s + dx),
		y: Math.round(xfrm.y * s + dy),
		cx: Math.round(xfrm.cx * s),
		cy: Math.round(xfrm.cy * s)
	}
}

// ST_SlideSizeCoordinate (§19.7.16): 914400 to 51206400 EMU.
const MIN_SIZE = 914_400
const MAX_SIZE = 51_206_400

// The content a scaled change replaced, by the size op of its inverse: what the undo puts back (designScale.ts) on
// which nodes, in the order they were scaled, and the change's scale.
interface ScaledContent {
	readonly nodes: readonly SlideRef[]
	readonly values: unknown[]
	readonly scale: number
}

const RESTORE = new WeakMap<DesignOp, ScaledContent>()

// The text scale the deck's content took since its base file was read (by the base's epoch): ODP writes it into the
// font sizes of styles.xml, which the model does not hold.
const TEXT_SCALES = new WeakMap<Deck, { readonly epoch: number; readonly scale: number }>()

// The epoch of the reading an ODP deck was last moved onto: its masters cannot say it while all were made since (a
// gallery's) or styles.xml has none.
const EPOCHS = new WeakMap<Deck, number>()

function baseEpoch(deck: Deck): number {
	const noted = EPOCHS.get(deck)

	if (noted !== undefined) return noted

	for (const ref of deck.masters) {
		const epoch = deck.nodes.get(ref)?.src?.epoch

		if (epoch !== undefined) return epoch
	}

	return 0
}

export function textScaleOf(deck: Deck): number {
	const held = TEXT_SCALES.get(deck)

	return held !== undefined && held.epoch === baseEpoch(deck) ? held.scale : 1
}

// The text scale the deck's content took since the session opened it, whatever was saved meanwhile.
const CONTENT_SCALES = new WeakMap<Deck, number>()

export function contentScaleOf(deck: Deck): number {
	return CONTENT_SCALES.get(deck) ?? 1
}

// Changes that cancel out leave the scale at 1 exactly.
export function whole(scale: number): number {
	return Math.abs(scale - 1) < 1e-9 ? 1 : scale
}

function scaleText(deck: Deck, factor: number): void {
	TEXT_SCALES.set(deck, { epoch: baseEpoch(deck), scale: whole(textScaleOf(deck) * factor) })
	CONTENT_SCALES.set(deck, whole(contentScaleOf(deck) * factor))
}

// Shapes copied while the deck's text was at `copied`, put on an ODP page now: their text (and their members') takes the
// scale the deck's took since, as the styles their markup names do when the save writes them. `read`: the shapes as
// markup held through a save reads now; one kept as written is written from it, scaled since the base file.
export function scaleCopiedText(deck: Deck, shapes: readonly ShapeNode[], copied: number, read: readonly ShapeNode[] = []): void {
	const factor = contentScaleOf(deck) / copied

	if (whole(factor) === 1) return

	const typed = new ContentScaler(factor)
	const kept = new ContentScaler(textScaleOf(deck))
	const held = new Map<number, ShapeNode>()
	const see = (each: ShapeNode): void => {
		if (each.src !== undefined) held.set(each.src.node, each)

		each.children?.forEach(see)
	}
	const scale = (each: ShapeNode, locked: boolean): void => {
		// A master's field a slide shows is its master's (scaleContent).
		if (each.lock === "master" && each.synthetic !== true) return

		const own = locked || (each.lock !== undefined && each.synthetic !== true)
		const source = own && each.src !== undefined ? held.get(each.src.node) : undefined
		const { text, frame } = source ?? each
		const scaler = source === undefined ? typed : kept

		if (text !== undefined) each.text = scaler.body(text)
		if (frame?.kind === "table") each.frame = { kind: "table", table: scaler.table(frame.table, false) }

		for (const child of each.children ?? []) scale(child, own)
	}

	read.forEach(see)
	for (const each of shapes) scale(each, false)
}

// A size change's mapping of the page: x · scale + dx, y · scale + dy (EMU).
export interface PageMapping {
	readonly scale: number
	readonly dx: number
	readonly dy: number
}

const UNMAPPED: PageMapping = { scale: 1, dx: 0, dy: 0 }

// How many size changes that moved the content are in effect since the base file was read (an undo of one takes one
// off; after a save, its undo counts -1). `mapping` is theirs composed: where a source position is now. None and no
// mapping (the undo of a saved change and a new one count none together): every master shape stands at its source box.
const BOX_MOVES = new WeakMap<Deck, { readonly epoch: number; readonly moves: number; readonly mapping: PageMapping }>()
// The size ops of inverses that move the content back, with the mapping of the change they undo.
const MOVES_BACK = new WeakMap<DesignOp, PageMapping>()
// ODP: by the inverse of a size change, the master's footers each slide showed (no shape op moves one).
const FOOTERS_BACK = new WeakMap<DesignOp, ReadonlyMap<SlideRef, HeldFooters>>()

export function boxesMovedSinceBase(deck: Deck): boolean {
	const held = BOX_MOVES.get(deck)

	if (held === undefined || held.epoch !== baseEpoch(deck)) return false

	const { scale, dx, dy } = held.mapping

	// An undo's mapping back is exact but for floating point.
	return held.moves !== 0 || Math.abs(scale - 1) > 1e-9 || Math.abs(dx) >= 0.5 || Math.abs(dy) >= 0.5
}

// The page mapping of the size changes in effect since the base file was read.
export function pageMappingSinceBase(deck: Deck): PageMapping {
	const held = BOX_MOVES.get(deck)

	return held !== undefined && held.epoch === baseEpoch(deck) ? held.mapping : UNMAPPED
}

function countMove(deck: Deck, step: number, by: PageMapping): void {
	const held = BOX_MOVES.get(deck)
	const epoch = baseEpoch(deck)
	const prior = held?.epoch === epoch ? held : { moves: 0, mapping: UNMAPPED }
	const mapping: PageMapping = {
		scale: prior.mapping.scale * by.scale,
		dx: prior.mapping.dx * by.scale + by.dx,
		dy: prior.mapping.dy * by.scale + by.dy
	}

	BOX_MOVES.set(deck, { epoch, moves: prior.moves + step, mapping })
}

// The gallery design that made a node (its master, or one of its own layouts); a layout the Slide Master view put on
// such a master is as any other.
function designOf(deck: Deck, node: SlideNode): GalleryDesign | undefined {
	const gallery = GALLERY.get(deck)

	if (node.kind === "master") return gallery?.get(node.ref)

	const design = node.kind === "layout" && node.parent !== undefined ? gallery?.get(node.parent) : undefined

	return design?.layouts.includes(node.ref) === true ? design : undefined
}

// The deck's masters, layouts and slides, in order.
function deckNodes(deck: Deck): SlideNode[] | Refused {
	const out: SlideNode[] = []

	for (const ref of [...deck.masters, ...deck.layouts, ...deck.slides]) {
		const node = deck.nodes.get(ref)

		if (node === undefined) return refused("notFound", `slide ${String(ref)} is not parsed`)

		out.push(node)
	}

	return out
}

// The gallery nodes of a pptx deck that are as their designs generate them, each with what its design generates at
// `size`: a size change gives them those boxes (all that a size changes there). One the Slide Master view edited is
// scaled as any other node.
function resizedGallery(deck: Deck, size: Deck["size"]): Map<SlideNode, SlideNode> {
	const out = new Map<SlideNode, SlideNode>()

	if (deck.format !== "pptx") return out

	for (const design of GALLERY.get(deck)?.values() ?? []) {
		if (!deck.masters.includes(design.master)) continue

		const from = generatedNodes(design, deck.size)
		const to = generatedNodes(design, size)

		for (const ref of [design.master, ...design.layouts.filter(layout => deck.layouts.includes(layout))]) {
			const node = deck.nodes.get(ref)
			const next = to.get(ref)

			if (node !== undefined && next !== undefined && asGenerated(node, from.get(ref))) out.set(node, next)
		}
	}

	return out
}

// Font sizes, spacing and tables of `nodes` scaled (or put back) by `scaler`; `boxes` the frames' boxes before and
// after, for a table's columns and rows.
function scaleContent(
	deck: Deck,
	nodes: readonly SlideNode[],
	scaler: ContentScaler,
	boxes: ReadonlyMap<ShapeNode, { readonly before: Xfrm; readonly after: Xfrm }>,
	touches: Touch[]
): void {
	// `kept`: the outermost shape in mc:AlternateContent `each` is (or sits in), whose save rewrites the stated values of
	// its text in every branch: a change to its members' text is a change to it.
	const shape = (node: SlideNode, each: ShapeNode, top: boolean, kept?: ShapeNode, silent?: boolean): void => {
		const alternate = deck.format === "pptx" && each.lock === "alternateContent" && each.synthetic !== true
		// An ODP shape kept as written: its text follows through the save's scaled copies of its styles (nothing for the
		// shape writer to write from the model, so no touch), the model scaled with it.
		const keptOdp = deck.format === "odp" && each.lock !== undefined && each.lock !== "master" && each.synthetic !== true

		// A master's field a slide shows (locked "master") follows its master like the master's own shapes.
		if (scaler.skips(each.lock !== undefined && each.synthetic !== true && !alternate && !keptOdp)) return

		const owner = kept ?? (alternate ? each : undefined)
		let touched = false

		if (each.text !== undefined) {
			each.text = scaler.body(each.text)
			touched = true
		}

		if (each.frame?.kind === "table") {
			each.frame = { kind: "table", table: scaler.table(each.frame.table, top, boxes.get(each)) }
			touched = true
		}

		if (keptOdp || silent === true) {
			// No touch: the kept markup is written as its source.
		} else if (touched && owner !== undefined) {
			if (!touches.some(touch => touch.kind === "shape" && touch.slide === node.ref && touch.shape === owner.id))
				touches.push({ kind: "shape", slide: node.ref, shape: owner.id, dirt: { kind: "text" } })
		} else if (touched)
			touches.push({
				kind: "shape",
				slide: node.ref,
				shape: each.id,
				dirt: each.frame === undefined ? { kind: "text" } : { kind: "node" }
			})

		for (const child of each.children ?? []) shape(node, child, false, owner, silent === true || keptOdp)
	}

	for (const node of nodes) {
		if (node.txStyles !== undefined) {
			node.txStyles = {
				title: scaler.listStyle(node.txStyles.title, true),
				body: scaler.listStyle(node.txStyles.body, true),
				other: scaler.listStyle(node.txStyles.other, true)
			}
			touches.push(slideTouch(node.ref, { kind: "node" }))
		}

		for (const each of node.shapes) shape(node, each, true)

		node.revision++
	}

	// ODP's defaults are its styles.xml's, scaled there by the save (textScaleOf).
	if (deck.format === "pptx") {
		deck.defaultTextStyle = scaler.listStyle(deck.defaultTextStyle, true)
		touches.push({ kind: "presentation", what: "defaults" })
	}
}

// What a size change will touch, before it applies (the engine reads each key's state before the op): every box it
// moves, and scaled, every text and table it scales, the masters' text styles and the deck's default text style. A
// pptx gallery's nodes are read whether or not they were edited; ODP makes them again.
export function predictedSizeTouches(deck: Deck, op: DeckOp): Touch[] {
	if (op.family !== "design" || op.kind !== "setSize") return []

	const scales = op.scale !== "none"
	const all = deckNodes(deck)

	if (isRefused(all)) return []

	const nodes = all.filter(node => (designOf(deck, node) === undefined ? scales : deck.format === "pptx"))
	const out: Touch[] = scales && deck.format === "pptx" ? [{ kind: "presentation", what: "defaults" }] : []
	const shape = (node: SlideNode, each: ShapeNode, top: boolean): void => {
		if (top && each.xfrm !== undefined && node.synthetic !== true)
			out.push({ kind: "shape", slide: node.ref, shape: each.id, dirt: { kind: "xfrm" } })
		if (!scales || each.lock !== undefined) return
		if (each.frame?.kind === "table") out.push({ kind: "shape", slide: node.ref, shape: each.id, dirt: { kind: "node" } })
		else if (each.text !== undefined) out.push({ kind: "shape", slide: node.ref, shape: each.id, dirt: { kind: "text" } })

		for (const child of each.children ?? []) shape(node, child, false)
	}

	for (const node of nodes) {
		if (scales && node.txStyles !== undefined) out.push(slideTouch(node.ref, { kind: "node" }))

		for (const each of node.shapes) shape(node, each, true)
	}

	return out
}

function holdsText(shape: ShapeNode): boolean {
	return shape.text !== undefined || (shape.children ?? []).some(holdsText)
}

// Whether a kept shape's text (or its members') could not follow a scale. An ODP's text takes its sizes from named
// automatic styles, which the save writes again scaled under new names for a kept shape (odpKeptTextMarkup): it can.
// Pptx text that states no value a scale
// rewrites follows through the styles it inherits; a shape in mc:AlternateContent has its stated values rewritten in
// every branch by the save, which can when each branch states only values the branch the reader took does (the model
// says what each becomes); any other kept shape keeps its markup and cannot. A member of a group in mc:AlternateContent
// (`inKept`) follows with the group, whose check covers it, unless it sits in one of its own, which the save rewrites
// by itself.
function textCannotFollow(shape: ShapeNode, format: Deck["format"], context: ApplyContext, inKept: boolean): boolean {
	if (!holdsText(shape) || format === "odp") return false

	const alternate = shape.lock === "alternateContent"
	const kept = alternate ? designReadingOf(context)?.keptSource?.(shape) : undefined

	if (kept !== undefined) return !statesWithin(decodeUtf8(kept.branches), decodeUtf8(kept.element))
	if (inKept && alternate) return false
	if (shape.src === undefined) return true

	const own = context.sourceBytes(shape.src)

	return isRefused(own) || statedValues(decodeUtf8(own)).size > 0
}

// Why a locked shape (or a locked member of a group) would not follow a slide size change: its box cannot be rewritten
// (`moves`), or a scale would have to resize content written as its source (its text, a table's cells). A pptx group's
// members follow its transform; an ODP group has none, so each member's own box is rewritten (`membersMove`).
// `inKept`: it is a member of a pptx group in mc:AlternateContent.
function keptRefusal(
	shape: ShapeNode,
	format: Deck["format"],
	moves: boolean,
	scales: boolean,
	membersMove: boolean,
	context: ApplyContext,
	inKept = false
): Refused | undefined {
	const name = shape.name || "a shape"

	if (shape.lock !== undefined && shape.synthetic !== true) {
		// Content the reader keeps whole without reading it (an AlternateContent branch it does not know): its box is
		// not known, so it cannot follow.
		if (moves && shape.kind === "opaque") return refused("locked", `${name} is kept as written and cannot move with the slide size`)
		if (moves && moveLock(shape, context) !== undefined)
			return refused("locked", `${name} is kept as written and cannot move with the slide size`)
		if (scales && (shape.frame?.kind === "table" || textCannotFollow(shape, format, context, inKept)))
			return refused("locked", `${name} is kept as written and its text would not scale with the slide size`)
	}

	// (Written with its group, in every branch: its text scales there, a table does not.)
	if (inKept && shape.lock === undefined && scales && shape.frame?.kind === "table")
		return refused("locked", `${name} is kept as written and its text would not scale with the slide size`)

	if (!(scales || (moves && membersMove)) || !(inKept || holdsLock(shape))) return undefined

	const kept = inKept || (format === "pptx" && shape.lock === "alternateContent")

	for (const child of shape.children ?? []) {
		const inner = keptRefusal(child, format, membersMove, scales, membersMove, context, kept)

		if (inner !== undefined) return inner
	}

	return undefined
}

function setSize(deck: Deck, op: SetSize, context: ApplyContext): ApplyResult<SetSize> {
	const { cx, cy } = op

	if (![cx, cy].every(value => Number.isInteger(value) && value >= MIN_SIZE && value <= MAX_SIZE))
		return refused("malformed", "slide size")

	const stylesless = withoutStyles(deck, context)

	if (stylesless !== undefined) return stylesless

	const from = { ...deck.size }
	const inverse: DeckOp[] = []
	const touches: Touch[] = [{ kind: "presentation", what: "size" }]
	const scaled: { readonly node: SlideNode; readonly shape: ShapeNode; readonly xfrm: Xfrm }[] = []
	const footers = footersOf(deck)
	const footersBack = FOOTERS_BACK.get(op)
	const gallery = GALLERY.get(deck)
	const reading = designReadingOf(context)
	const restoring = RESTORE.get(op)
	let recorded: ScaledContent | undefined
	let moved: PageMapping | undefined

	if (gallery !== undefined && [...gallery.keys()].some(ref => deck.masters.includes(ref)) && reading === undefined)
		return refused("notImplemented", "design parts in this session")

	// An undo puts every box back itself (its inverse's own ops).
	const resized = restoring === undefined ? resizedGallery(deck, { cx, cy }) : new Map<SlideNode, SlideNode>()

	if (op.scale !== "none") {
		const unparsed = allParsed(deck)

		if (unparsed !== undefined) return unparsed

		// Ensure fit keeps everything on the slide (the smaller ratio); maximize fills it (the larger). Content is
		// centred on the new slide either way.
		const s = op.scale === "ensureFit" ? Math.min(cx / from.cx, cy / from.cy) : Math.max(cx / from.cx, cy / from.cy)
		const dx = (cx - from.cx * s) / 2
		const dy = (cy - from.cy * s) / 2
		const all = deckNodes(deck)

		if (isRefused(all)) return all

		const nodes = all.filter(node => !resized.has(node) && (deck.format === "pptx" || designOf(deck, node) === undefined))

		// A locked shape is written as its source: it follows the change when only its box moves and scales (its box
		// rewritten, as a move of it is), else the change is refused naming it, never leaving it behind.
		const moves = s !== 1 || Math.round(dx) !== 0 || Math.round(dy) !== 0

		for (const node of nodes) {
			if (node.synthetic === true) continue

			for (const shape of node.shapes) {
				if (shape.synthetic === true) continue

				const kept = keptRefusal(shape, deck.format, moves, s !== 1, moves && deck.format === "odp", context)

				if (kept !== undefined) return kept
			}
		}

		const unmovable = moves ? reading?.masterMoveRefusal?.(deck) : undefined

		if (unmovable !== undefined) return unmovable

		const boxes = new Map<ShapeNode, { readonly before: Xfrm; readonly after: Xfrm }>()

		for (const node of nodes) {
			if (node.synthetic === true) continue

			for (const shape of node.shapes) {
				if (shape.xfrm === undefined) continue

				scaled.push({ node, shape, xfrm: shape.xfrm })

				const next = scaledXfrm(shape.xfrm, s, dx, dy)

				shape.xfrm = shape.kind === "grpSp" ? withChildSpace(next, shape.xfrm) : next
				boxes.set(shape, { before: scaled[scaled.length - 1]?.xfrm ?? shape.xfrm, after: shape.xfrm })
				touches.push({ kind: "shape", slide: node.ref, shape: shape.id, dirt: { kind: "xfrm" } })
				node.revision++
			}
		}

		if (moves) {
			moved = { scale: s, dx, dy }
			countMove(deck, 1, moved)
		}

		if (s !== 1) {
			const scaler = new ContentScaler(s)

			scaleContent(deck, nodes, scaler, boxes, touches)
			scaleText(deck, s)
			recorded = { nodes: nodes.map(node => node.ref), values: scaler.values, scale: s }
		}
	} else {
		const refs = restoring?.nodes ?? []
		const nodes = refs.flatMap(ref => deck.nodes.get(ref) ?? [])

		if (nodes.length !== refs.length) return refused("notFound", "a node the size change scaled")

		// First: the walk below visits the shapes in the order it recorded their values in.
		for (const [ref, held] of footersBack ?? []) {
			const node = deck.nodes.get(ref)

			if (node === undefined) continue

			restoreFooters(node, held)
			node.revision++
		}

		if (restoring !== undefined && restoring.scale !== 1) {
			scaleContent(deck, nodes, new ContentScaler(undefined, restoring.values), new Map(), touches)
			scaleText(deck, 1 / restoring.scale)
		}
	}

	// Gallery nodes as generated follow the size.
	for (const [node, next] of resized) {
		node.shapes.forEach((shape, index) => {
			const xfrm = next.shapes[index]?.xfrm

			if (shape.xfrm === undefined || xfrm === undefined) return

			scaled.push({ node, shape, xfrm: shape.xfrm })
			shape.xfrm = xfrm
			touches.push({ kind: "shape", slide: node.ref, shape: shape.id, dirt: { kind: "xfrm" } })
		})
		node.revision++
	}

	// The inverse puts every xfrm back exactly (scaling back would round); FOOTERS_BACK a master's fields a slide shows.
	const priors = new Map<SlideRef, { readonly id: number; readonly xfrm: Xfrm }[]>()

	for (const { node, shape, xfrm } of scaled) {
		if (shape.synthetic === true) continue

		const boxes = priors.get(node.ref)

		if (boxes === undefined) priors.set(node.ref, [{ id: shape.id, xfrm }])
		else boxes.push({ id: shape.id, xfrm })
	}

	for (const [slide, xfrms] of priors) inverse.push({ family: "shape", kind: "setXfrms", slide, xfrms, exact: true })

	const undone = MOVES_BACK.get(op)

	if (undone !== undefined) countMove(deck, -1, { scale: 1 / undone.scale, dx: -undone.dx / undone.scale, dy: -undone.dy / undone.scale })

	deck.size = { cx, cy, ...(op.type === undefined ? {} : { type: op.type }) }
	deck.revision++

	// ODP: gallery masters follow the size, their pages made again.
	for (const design of deck.format === "odp" ? (gallery?.values() ?? []) : []) {
		if (!deck.masters.includes(design.master) || reading === undefined) continue

		const refusal = holdGallery(deck, design, reading, true)

		if (refusal !== undefined) return refusal

		// A layout of it the Slide Master view deleted stays out of the node table (its delete's undo puts it back).
		for (const ref of design.layouts) if (!deck.layouts.includes(ref)) deck.nodes.delete(ref)

		for (const ref of deck.slides) {
			const node = deck.nodes.get(ref)

			if (node === undefined || footersBack?.has(ref) === true || masterOfSlide(deck, node) !== design.master) continue

			showMasterFooters(node, context)
			node.revision++
		}
	}

	for (const ref of deck.slides) touches.push(slideTouch(ref, { kind: "slidePart", part: "attributes" }))

	const back: SetSize = {
		family: "design",
		kind: "setSize",
		cx: from.cx,
		cy: from.cy,
		...(from.type === undefined ? {} : { type: from.type }),
		scale: "none"
	}

	RESTORE.set(back, recorded ?? { nodes: [], values: [], scale: 1 })
	if (moved !== undefined) MOVES_BACK.set(back, moved)
	if (footers.size > 0) FOOTERS_BACK.set(back, footers)

	TOUCHES.set(op, touches)
	TOUCHES.set(back, touches)

	return {
		kind: "applied",
		inverse: { ops: [back, ...inverse], bytes: 64 + 48 * scaled.length + 16 * (recorded?.values.length ?? 0) },
		op
	}
}

// --- setBackground ---

type SetBackground = Extract<DesignOp, { kind: "setBackground" }>

// An image a picture background brings (the page's file), when the op carries one.
function imageOf(op: SetBackground): InsertedImage | undefined {
	return (op as SetBackground & { readonly image?: InsertedImage }).image
}

function setBackground(deck: Deck, op: SetBackground, context: ApplyContext): ApplyResult<SetBackground> {
	const refs = op.slides === "all" ? deck.slides : op.slides
	const nodes = slidesOf(deck, refs)

	if (isRefused(nodes)) return nodes

	const keep = op.keepBackground === true
	let given = keep ? undefined : op.background
	const image = imageOf(op)

	// A gradient, pattern or picture is a drawing resource of styles.xml.
	if (given?.kind === "fill" && given.fill.kind !== "solid") {
		const stylesless = withoutStyles(deck, context)

		if (stylesless !== undefined) return stylesless
	}

	if (given?.kind === "fill" && given.fill.kind === "picture" && image !== undefined) {
		const id = registerInsertedImage(deck, image, given.fill.inserted)

		given = { ...given, fill: { ...given.fill, inserted: id } }
	}

	if (given?.kind === "fill" && given.fill.kind === "picture" && given.fill.part === undefined && given.fill.inserted === undefined)
		return refused("malformed", "a picture background without its image")
	// One naming an image the registry let go of (held outside the deck and the history) no save could write.
	if (given?.kind === "fill" && given.fill.kind === "picture" && namesLostImage(deck, given))
		return refused("notFound", "an image no longer held")

	const inverse: DeckOp[] = []
	let bytes = 0

	for (const node of nodes) {
		const prior = keep ? undefined : node.background
		let raw = prior === undefined ? undefined : backgroundRaw(prior)

		if (raw === undefined && prior?.src !== undefined) {
			const source = context.sourceBytes(prior.src)

			if (!(source instanceof Uint8Array)) return source

			raw = source
		}

		inverse.push({
			family: "design",
			kind: "setBackground",
			slides: [node.ref],
			background: prior,
			...(op.hideGraphics === undefined ? {} : { hideGraphics: !node.showMasterShapes }),
			...(keep ? { keepBackground: true } : {}),
			...(raw === undefined ? {} : { raws: [raw] })
		})
		bytes += 64 + (raw?.length ?? 0)
	}

	nodes.forEach((node, index) => {
		const raw = op.raws?.[index]

		if (keep) {
			// The slide's own stays.
		} else if (given === undefined) {
			delete node.background
		} else if (raw !== undefined) {
			// Drawn from its source while that reads, else (a save since rewrote the part) from the bytes.
			const { src, ...own } = given
			const held = (src !== undefined && context.sourceBytes(src) instanceof Uint8Array ? { ...own, src } : own) as Background

			node.background = held
			noteBackgroundRaw(held, raw)
		} else {
			const { src: _src, ...own } = given

			node.background = own as Background
		}

		if (op.hideGraphics !== undefined) node.showMasterShapes = !op.hideGraphics

		node.revision++
	})

	const applied: SetBackground = { ...op, slides: nodes.map(node => node.ref), background: given }

	TOUCHES.set(applied, backgroundTouches(applied))

	return { kind: "applied", inverse: { ops: inverse, bytes }, op: applied }
}

function backgroundTouches(op: SetBackground): Touch[] {
	return op.slides === "all"
		? []
		: op.slides.flatMap(slide => [
				...(op.keepBackground === true ? [] : [slideTouch(slide, { kind: "slidePart", part: "background" })]),
				...(op.hideGraphics === undefined ? [] : [slideTouch(slide, { kind: "slidePart", part: "attributes" })])
			])
}

// What a theme, variant or every-slide background change will touch, before it applies (the engine reads each key's
// state before the op): a theme or variant change, every node themeTouches can name (each slide, and each master and
// layout it may drop; those it adds are absent before); a background on every slide, each slide's background.
export function predictedDesignTouches(deck: Deck, op: DeckOp): Touch[] {
	if (op.family !== "design") return []

	switch (op.kind) {
		case "setTheme":
		case "setVariant":
			// An import's masters taken out or put back: only they.
			if (IMPORTED.has(op)) return [...(TOUCHES.get(op) ?? [])]

			return [...deck.slides, ...deck.layouts, ...deck.masters].map(ref => slideTouch(ref, { kind: "node" }))
		case "setBackground":
			return op.slides === "all" ? backgroundTouches({ ...op, slides: deck.slides }) : []
		case "setSize":
		case "setThemeScheme":
			return []
	}
}

function applyOne(deck: Deck, op: DesignOp, context: ApplyContext): ApplyResult<DesignOp> {
	switch (op.kind) {
		case "setTheme":
			return setTheme(deck, op, context)
		case "setVariant":
			return setVariant(deck, op, context)
		case "setSize":
			return setSize(deck, op, context)
		case "setBackground":
			return setBackground(deck, op, context)
		case "setThemeScheme":
			return setThemeScheme(deck, op, context)
	}
}

// --- ODP: the source's own bytes back after an undo across a save ---
//
// An inverse holds the source markup of each page the op changed (a page whose revision moved), and, when the op
// changed what styles.xml holds while styles.xml was still the file's own, its bytes. An undo after a save puts the
// pages back on their held markup (heldPage.ts), so the writer copies a page the undo returned to its source state;
// and styles.xml, back in the state its bytes were held in, is written as those bytes (heldStyles). A state of
// styles.xml is a token: an op that changes it makes a new one (the same one again for a redo from the same state),
// its inverse puts the one it found back. Only parts the op changes are held, and they count in the inverse's bytes.

interface StylesState {
	readonly epoch: number
	// The state the base file's styles.xml is in, and the deck's now.
	readonly base: object
	current: object
}

interface DesignHolds {
	readonly pages: readonly (readonly [SlideRef, Uint8Array])[]
	readonly styles?: { readonly state: object; readonly bytes?: Uint8Array }
}

const STYLES = new WeakMap<Deck, StylesState>()
// The styles.xml bytes an undo put the deck's state back to.
const STYLES_HELD = new WeakMap<Deck, { readonly state: object; readonly bytes: Uint8Array }>()
// What an op made of a state it applied from, so a redo from the same state makes the same one.
const STYLES_AFTER = new WeakMap<DesignOp, { readonly before: object; readonly after: object }>()
// By an inverse's first op: what it puts back.
const HOLDS = new WeakMap<DesignOp, DesignHolds>()
const INVERSES = new WeakSet<DesignOp>()

function stylesState(deck: Deck): StylesState {
	const held = STYLES.get(deck)
	const epoch = baseEpoch(deck)

	if (held !== undefined && held.epoch === epoch) return held

	// A save since: its styles.xml is the state the deck was saved in.
	const current = held?.current ?? {}
	const state: StylesState = { epoch, base: current, current }

	STYLES.set(deck, state)

	return state
}

// Whether an ODP deck's styles.xml is not the base file's any more (a change no save has written yet).
export function stylesChangedSinceBase(deck: Deck): boolean {
	const state = deck.format === "odp" ? stylesState(deck) : undefined

	return state !== undefined && state.current !== state.base
}

// What the size changes in effect made of the deck since its base file was read, as a save's snapshot finds it.
export interface SizeState {
	readonly epoch: number
	readonly scale: number
	readonly moves: number
	readonly mapping: PageMapping
	readonly styles: object
}

export function sizeStateOf(deck: Deck): SizeState {
	const moved = BOX_MOVES.get(deck)
	const epoch = baseEpoch(deck)

	return {
		epoch,
		scale: textScaleOf(deck),
		moves: moved?.epoch === epoch ? moved.moves : 0,
		mapping: pageMappingSinceBase(deck),
		styles: stylesState(deck).current
	}
}

// Whether a size change that moved or scaled the content as the snapshot `saved` found the deck was taken back since
// (while the save uploaded).
export function sizeTakenBack(deck: Deck, saved: SizeState): boolean {
	const moved = BOX_MOVES.get(deck)

	return saved.moves !== 0 && moved?.epoch === saved.epoch && moved.moves < saved.moves
}

// The deck moved onto the reading at `epoch`, the file a save made of `saved` (none: not known): what a size change did
// or undid since that snapshot (while the save uploaded) is all that is in effect against it.
export function rebaseSizeState(deck: Deck, saved: SizeState | undefined, epoch: number): void {
	EPOCHS.set(deck, epoch)

	if (saved === undefined) return

	const text = TEXT_SCALES.get(deck)
	const moved = BOX_MOVES.get(deck)
	const styles = STYLES.get(deck)

	if (text?.epoch === saved.epoch) TEXT_SCALES.set(deck, { epoch, scale: whole(text.scale / saved.scale) })

	if (moved?.epoch === saved.epoch) {
		const scale = whole(moved.mapping.scale / saved.mapping.scale)

		BOX_MOVES.set(deck, {
			epoch,
			moves: moved.moves - saved.moves,
			mapping: { scale, dx: moved.mapping.dx - saved.mapping.dx * scale, dy: moved.mapping.dy - saved.mapping.dy * scale }
		})
	}

	if (styles?.epoch === saved.epoch) STYLES.set(deck, { epoch, base: saved.styles, current: styles.current })
}

// The styles.xml bytes the save writes for an ODP deck an undo put back in a state the file had before a save since.
export function heldStyles(deck: Deck): Uint8Array | undefined {
	const state = stylesState(deck)
	const held = STYLES_HELD.get(deck)

	return held !== undefined && held.state === state.current && state.current !== state.base ? held.bytes : undefined
}

// The gallery masters the deck has, in order: styles.xml holds a master page for each.
function galleryKey(deck: Deck): string {
	const gallery = GALLERY.get(deck)

	return deck.masters.filter(ref => gallery?.has(ref) === true).join(",")
}

// Whether an op (not an inverse) changed what styles.xml holds: the page layouts' size, a gallery master page, a
// drawing resource a background names.
function stylesChanged(op: DesignOp, gallery: string, deck: Deck): boolean {
	switch (op.kind) {
		case "setSize":
			return true
		case "setBackground":
			return op.background?.kind === "fill" && op.background.fill.kind !== "solid"
		case "setTheme":
		case "setVariant":
			return galleryKey(deck) !== gallery
		case "setThemeScheme":
			return false
	}
}

function applyOdp(deck: Deck, op: DesignOp, context: ApplyContext): ApplyResult<DesignOp> {
	const reading = sourceReading(context)
	const holds = HOLDS.get(op)

	// An inverse's held pages first: nothing changes before every one reads.
	const settle: (() => void)[] = []

	if (holds !== undefined && reading !== undefined) {
		for (const [ref, raw] of holds.pages) {
			const node = deck.nodes.get(ref)

			if (node?.kind !== "slide") continue

			const held = onHeldPage(deck, node, raw, reading)

			if (typeof held === "string") return refused("stale", held)

			settle.push(held)
		}
	}

	const inverse = INVERSES.has(op)
	const styles = stylesState(deck)
	const before = styles.current
	const revisions = inverse ? undefined : deck.slides.map(ref => deck.nodes.get(ref)?.revision)
	const gallery = galleryKey(deck)
	const result = applyOne(deck, op, context)

	if (result.kind !== "applied") return result

	for (const each of settle) each()

	if (holds?.styles !== undefined) {
		styles.current = holds.styles.state

		if (holds.styles.bytes !== undefined) STYLES_HELD.set(deck, { state: holds.styles.state, bytes: holds.styles.bytes })
	}

	if (inverse || revisions === undefined) return result

	const changed = stylesChanged(op, gallery, deck)

	if (changed) {
		const after = STYLES_AFTER.get(op)

		styles.current = after?.before === before ? after.after : {}
		STYLES_AFTER.set(op, { before, after: styles.current })
	}

	const pages: (readonly [SlideRef, Uint8Array])[] = []
	let bytes = 0

	for (const [index, ref] of deck.slides.entries()) {
		const node = deck.nodes.get(ref)
		const markup = node === undefined || node.revision === revisions[index] ? undefined : pageMarkup(node, reading)

		if (markup === undefined) continue

		pages.push([ref, markup])
		bytes += 16 + markup.length
	}

	const stylesBytes = changed && before === styles.base ? designReadingOf(context)?.stylesBytes?.() : undefined
	const back: DesignHolds = {
		pages,
		...(changed ? { styles: { state: before, ...(stylesBytes === undefined ? {} : { bytes: stylesBytes }) } } : {})
	}
	const ops = result.inverse.ops

	for (const each of ops) if (each.family === "design") INVERSES.add(each)

	const first = ops[0]

	if (first?.family !== "design") return result

	HOLDS.set(first, back)

	return { ...result, inverse: { ops, bytes: result.inverse.bytes + bytes + (stylesBytes?.length ?? 0) } }
}

// The pages (their markup) an ODP inverse holds.
export function heldPageMarkup(op: DesignOp): readonly Uint8Array[] {
	return HOLDS.get(op)?.pages.map(([, markup]) => markup) ?? []
}

// What an inverse holds off its ops: an ODP inverse's copied pages and styles.xml, a scaled size's prior values.
function heldBytes(op: DesignOp): number {
	const holds = HOLDS.get(op)
	let bytes = 16 * (RESTORE.get(op)?.values.length ?? 0) + (holds?.styles?.bytes?.length ?? 0)

	for (const [, markup] of holds?.pages ?? []) bytes += 16 + markup.length

	return bytes
}

export const applyDesign: ApplyFamily<DesignOp> = {
	apply(deck, op, context): ApplyResult<DesignOp> {
		return deck.format === "odp" ? applyOdp(deck, op, context) : applyOne(deck, op, context)
	},
	held: heldBytes,
	// Before an op applies, what it names; once applied (and for its inverse), all it touched.
	touches(op) {
		const known = TOUCHES.get(op)

		if (known !== undefined) return known

		switch (op.kind) {
			case "setBackground":
				return backgroundTouches(op)
			case "setSize":
				return [{ kind: "presentation", what: "size" }]
			case "setTheme":
				return (op.slides ?? []).map(slide => slideTouch(slide, { kind: "node" }))
			case "setVariant":
				return []
			case "setThemeScheme":
				return [{ kind: "presentation", what: "themes" }, slideTouch(op.master, { kind: "slidePart", part: "attributes" })]
		}
	}
}

// --- what the Design tab shows ---

// A theme as the design info needs it (core/presentation/theme.ts PresentationTheme has it).
export interface DesignThemeColors {
	readonly colors: ReadonlyMap<string, string>
	readonly major: { readonly latin: string }
	readonly minor: { readonly latin: string }
}

// The deck's masters as "the file's own themes": names, our gallery theme where it is one, colours (through each
// master's colour map) and fonts. `theme` reads a theme part (pptx); an ODP master has none, so its solid background
// stands in for its colours.
export function designInfo(deck: Deck, theme: (part: string) => DesignThemeColors | undefined): PresentationDesignInfo {
	const themes: DesignThemeInfo[] = []

	for (const ref of deck.masters) {
		const master = deck.nodes.get(ref)

		if (master === undefined) continue

		const gallery = masterGalleryTheme(deck, master)
		const read = master.theme === undefined ? undefined : theme(master.theme.part)
		const map = master.clrMap ?? DEFAULT_CLR_MAP
		const slot = (key: keyof typeof map): string | undefined => read?.colors.get(map[key])
		const solid =
			master.background?.kind === "fill" && master.background.fill.kind === "solid" && master.background.fill.color.kind === "srgb"
				? master.background.fill.color.rgb
				: undefined
		const background = slot("bg1") ?? solid
		const text = slot("tx1")
		const accents = (["accent1", "accent2", "accent3", "accent4", "accent5", "accent6"] as const).flatMap(key => {
			const value = read?.colors.get(key)

			return value === undefined ? [] : [value]
		})

		themes.push({
			master: ref,
			key: deckThemeKey(master),
			...(master.name === undefined || master.name === "" ? {} : { name: master.name }),
			...(gallery === undefined ? {} : { gallery }),
			...(background === undefined
				? {}
				: { colors: { background, text: text ?? (isDark(background) ? "FFFFFF" : "000000"), accents } }),
			...(read === undefined ? {} : { fonts: { major: read.major.latin, minor: read.minor.latin } }),
			...(read === undefined || deck.format !== "pptx" ? {} : { scheme: schemeOf(read.colors) }),
			...customOf(deck, master)
		})
	}

	return { themes }
}

function schemeOf(colors: ReadonlyMap<string, string>): Partial<Record<ThemeSchemeSlot, string>> {
	const out: Partial<Record<ThemeSchemeSlot, string>> = {}

	for (const slot of THEME_SCHEME_SLOTS) {
		const value = colors.get(slot)

		if (value !== undefined) out[slot] = value
	}

	return out
}

function customOf(deck: Deck, master: SlideNode): Pick<DesignThemeInfo, "custom"> {
	const entry = master.theme === undefined ? undefined : customThemes(deck).get(partKey(master.theme.part))

	if (entry === undefined || (entry.colors === undefined && entry.fonts === undefined)) return {}

	return {
		custom: {
			...(entry.colors === undefined ? {} : { colors: entry.colors.name }),
			...(entry.fonts === undefined ? {} : { fonts: entry.fonts.name })
		}
	}
}

function isDark(hex: string): boolean {
	const value = Number.parseInt(hex, 16)

	return ((value >> 16) & 255) * 0.299 + ((value >> 8) & 255) * 0.587 + (value & 255) * 0.114 < 128
}

// Every layout as the page offers it (OpenInfo.layouts), master by master: its master, type and name.
export function designLayouts(
	deck: Deck
): { readonly ref: SlideRef; readonly master: SlideRef; readonly type?: string; readonly name?: string }[] {
	return deck.layouts.flatMap(ref => {
		const node = deck.nodes.get(ref)
		// ODP: layoutType is the presentation page layout's style:name; the type is what its placeholders make it.
		const type = node === undefined ? undefined : deck.format === "odp" ? odpLayoutType(node) : node.layoutType

		return node === undefined || node.parent === undefined
			? []
			: [
					{
						ref,
						master: node.parent,
						...(type === undefined ? {} : { type }),
						...(node.name === undefined ? {} : { name: node.name })
					}
				]
	})
}
