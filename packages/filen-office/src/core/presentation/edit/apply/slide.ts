import { matchShapes } from "./match"
import { backgroundRaw, copyBackgroundRaw } from "../../background"
import { copiedCommentCharacters, copiedCommentsFit, countCopiedComments, setSlideComments, slideComments } from "../../comments"
import {
	claimedIndex,
	claimPlaceholders,
	freeIdx,
	inheritLevels,
	layoutPlaceholder,
	matchesIdx,
	placeholderClass,
	resolveShape,
	sameIndex,
	stackedPlaceholders
} from "../../inherit"
import { odpLayoutBox, shownBox } from "../../odpLayoutBox"
import {
	refused,
	type Action,
	type Background,
	type CustomShow,
	type Paragraph,
	type Deck,
	type Placeholder,
	type PlaceholderType,
	type Refused,
	type Section,
	type ShapeNode,
	type ShapePropsEdit,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type TextBody,
	type Xfrm
} from "../../model"
import type { ApplyContext, ApplyFamily, ApplyResult, Dirt, Touch } from "../apply"
import { cloneModel, findShape, sameDigest } from "../changes"
import { forEachShape } from "../../shapes"
import { holdDiagramCopies } from "./smartart"
import { designReadingOf, importDesigns, importDesignTouches, masterOfSlide, scaleCopiedText } from "./design"
import { heldFooters, restoreFooters, showMasterFooters, type HeldFooters } from "./masterFooters"
import { copyTransitionRaw } from "./transition"
import { heldChart, isHeldChart, restoreCharts } from "./chart"
import { namesLostImage, registerInsertedImage, reinstateInsertedImage, reviveWrittenImage, writtenImagesBack } from "./picture"
import { copyMarkup } from "../markupScale"
import { withDeckIds } from "../portable"
import {
	deadJumps,
	jumpsTo,
	partRemoval,
	planDelete,
	sectionsAfterInsert,
	sectionsAfterMove,
	type JumpRewrite,
	type PartOf,
	type ReferenceFacts
} from "../integrity"
import { isRawPart, type DeckOp, type ImportedSlide, type NotesOp, type OpOf, type PortableSlide, type RawPart, type SlideOp } from "../ops"
import { applyNotes } from "./notes"
import { insertedSince, moveLock, replacingDelete, restoringProps, type SourceReading } from "./shape"
import { bodyInverse } from "./text"
import { withGluedEnds } from "./connectors"
import { isRefused } from "../../refusal"
import { parseXml, type XmlDocument } from "../../../xml/index"
import { sameMarkup, visitSources } from "../../../pptx/sourcePath"
import { sameBytes } from "../../../docx/write/bytes"
import { LAYOUT_FOOTERS, PLACEHOLDER_NAMES } from "../placeholders"
import { FOOTER_PLACEHOLDERS, TITLE_LAYOUT, setHeaderFooter } from "./headerFooter"

// The slide ops on the model, in place, with the integrity graph's model half (edit/integrity.ts): a delete takes
// the slides out of their sections and custom shows and turns jumps to them into "next slide"; an add or a
// duplicate joins the section of the slide before it. A deleted slide is undone by restore, which holds its parts'
// bytes (read back after a save's rebase) and the nodes' typed state (the edits on them); a slide an op made has no
// parts and comes back from its typed state alone.

// What the engine adds to ApplyContext for slide ops.
export interface SlideSourceReading extends SourceReading {
	// A slide's parts as they are in the package now, for an inverse: the slide, the parts it owns (notes, comments,
	// charts with their workbooks, diagram parts...), then the shared parts it refers to that are in `removed` (the
	// ones its delete takes out of the package: a picture only it shows) when they were read. Empty for a slide an
	// op made. Without `removed`, the slide and its owned parts.
	rawParts(slide: SlideNode, removed?: ReadonlySet<string>): readonly RawPart[] | Refused
	// Shared parts of a slide or layout a save on its way may take out of the package, for its delete to hold beside those
	// it removes itself.
	leaving?(node: SlideNode): readonly string[]
	// The slide (first) and its notes read back from parts an inverse held. `layout`: the layout the slide is put on,
	// whichever its held relationships name. `notes` false: the slide has none now (an undo took them back since the
	// save that wrote the parts), so theirs are not read, nor what they relate asked for.
	readSlides(ref: SlideRef, parts: readonly RawPart[], layout?: SlideRef, notes?: boolean): readonly SlideNode[] | Refused
	// A layout (pptx) read back from parts an inverse held (the layout first), under a part name free again.
	readLayout?(ref: SlideRef, parts: readonly RawPart[]): SlideNode | Refused
	// A new part name for a slide or a notes slide, unused in the package and the session.
	newPart(kind: "slide" | "notesSlide"): string
	// ODP, which keeps header and footer settings per page: a slide an add made takes `neighbour`'s (as LibreOffice
	// gives an inserted page the current page's), with the master footers they show.
	headerFooterFrom?(slide: SlideNode, neighbour: SlideRef): void
	// Whether a part name an op gave before can be given again (a redo) to `ref`: no node has it, and the package
	// either has no such part or binds it to `ref` itself (a slide an undo after a save took out, made again).
	partFree?(name: string, ref: SlideRef): boolean
	// The package's epoch (pptx): a held node whose parts the package still has byte for byte reads from them now.
	readonly epoch?: number
	// A slide or layout restored onto the package's parts (bound to `epoch`), with the parts its delete held: a save in
	// flight may commit a file without them, and the engine then gives it its held parts back.
	restoredLive?(ref: SlideRef, parts: readonly RawPart[]): void
	// A slide of another deck (pptx) read from the parts its copy holds as a slide of `layout` (the slide first, then its
	// notes): related to this deck's layout and notes master (core/pptx/write/importSlide.ts).
	importSlide?(ref: SlideRef, parts: readonly RawPart[], layout: SlideRef): readonly SlideNode[] | Refused
	readonly facts: ReferenceFacts
	readonly partOf: PartOf
}

// A restore entry: the parts' bytes, the nodes' typed state, and on the first entry the custom shows and jumps.
type RestoreEntry = Extract<SlideOp, { kind: "restore" }>["slides"][number]

function reading(context: ApplyContext): SlideSourceReading | undefined {
	return "readSlides" in context ? (context as SlideSourceReading) : undefined
}

function clone<T>(value: T): T {
	return cloneModel(value)
}

export function cloneSlide(node: SlideNode): SlideNode {
	const copy = clone(node)

	copyBackgroundRaw(node.background, copy.background)
	copyTransitionRaw(node.transition, copy.transition)

	return copy
}

// Up to this many slides an op looks each up in the deck by a scan; past it, one map over the deck (a many-slide op
// stays linear in the deck's size, a one-slide op allocates no map of the deck).
const FEW_SLIDES = 16

// Each slide's index in the deck.
function deckIndex(deck: Deck): Map<SlideRef, number> {
	const out = new Map<SlideRef, number>()

	for (const [index, ref] of deck.slides.entries()) out.set(ref, index)

	return out
}

// A list op names at least one slide, each in the deck: a missing one is refused, never skipped. Returns the index in
// the deck of each slide it names.
function listed(deck: Deck, refs: readonly SlideRef[]): ReadonlyMap<SlideRef, number> | Refused {
	if (refs.length === 0) return refused("malformed", "no slides")

	if (refs.length > FEW_SLIDES) {
		const positions = deckIndex(deck)

		for (const ref of refs) if (!positions.has(ref)) return refused("notFound", `slide ${String(ref)}`)

		return positions
	}

	const positions = new Map<SlideRef, number>()

	for (const ref of refs) {
		const index = deck.slides.indexOf(ref)

		if (index < 0) return refused("notFound", `slide ${String(ref)}`)

		positions.set(ref, index)
	}

	return positions
}

// The deck's order with restored slides put back, each at its index clamped to the end as splicing them in turn
// (ascending, distinct indices) would: every one lands at min(at, slides before it), and none moves a slide placed
// before it. One pass, where a splice per slide is quadratic in a many-slide undo.
function withRestored(slides: readonly SlideRef[], entries: readonly RestoreEntry[]): SlideRef[] {
	const out: SlideRef[] = []
	let next = 0

	for (const [k, entry] of entries.entries()) {
		const index = Math.min(entry.at, slides.length + k)

		while (out.length < index) out.push(slides[next++] as SlideRef)

		out.push(entry.ref)
	}

	while (next < slides.length) out.push(slides[next++] as SlideRef)

	return out
}

function presentation(what: Extract<Touch, { kind: "presentation" }>["what"]): Touch {
	return { kind: "presentation", what }
}

function slideTouch(slide: SlideRef, dirt: Dirt): Touch {
	return { kind: "slide", slide, dirt }
}

// setSections back to the deck's sections now, when an op changes them.
function sectionsBack(deck: Deck, next: readonly Section[] | undefined): DeckOp[] {
	return next === undefined ? [] : [{ family: "slide", kind: "setSections", sections: clone(deck.sections) }]
}

// Header and footer placeholders are not taken from the layout: a new slide shows the ones its neighbour shows
// (footersFrom; ODP: SlideSourceReading.headerFooterFrom).
const SKIPPED_ON_NEW: ReadonlySet<PlaceholderType> = new Set(["dt", "ftr", "sldNum", "hdr", "sldImg"])
const TEXT_PLACEHOLDERS: ReadonlySet<PlaceholderType> = new Set(["title", "ctrTitle", "subTitle", "body", "obj"])

// A slide on `layout`: an empty placeholder for each of the layout's content placeholders.
function newSlide(ref: SlideRef, part: string, layout: SlideNode): SlideNode {
	const shapes: ShapeNode[] = []
	let id = 2

	for (const shape of layout.shapes) {
		const ph = shape.ph

		if (ph === undefined || SKIPPED_ON_NEW.has(ph.type)) continue

		shapes.push({
			id,
			name: `${PLACEHOLDER_NAMES[ph.type] ?? "Placeholder"} ${String(id - 1)}`,
			hidden: false,
			kind: "sp",
			ph: { ...ph },
			...(TEXT_PLACEHOLDERS.has(ph.type) ? { text: { bodyPr: {}, paragraphs: [{ pPr: {}, runs: [] }] } } : {})
		})
		id++
	}

	return { ref, kind: "slide", part, parent: layout.ref, showMasterShapes: true, hidden: false, shapes, comments: [], revision: 0 }
}

// A pptx slide an add made shows the date, footer and slide number its neighbour shows (as Header and Footer left
// them), each at its own layout's placeholder of the type; a neighbour not read shows none on it.
function footersFrom(deck: Deck, slide: SlideNode, layout: SlideNode, neighbour: SlideRef): void {
	const from = deck.nodes.get(neighbour)

	if (from === undefined) return

	let id = slide.shapes.reduce((last, shape) => Math.max(last, shape.id), 1) + 1

	for (const type of FOOTER_PLACEHOLDERS) {
		const shown = from.shapes.find(shape => shape.ph?.type === type && shape.hidden !== true)
		const at = layout.shapes.find(shape => shape.ph?.type === type)?.ph

		if (shown?.text === undefined || at === undefined) continue

		slide.shapes.push({
			id,
			name: `${PLACEHOLDER_NAMES[type] ?? "Placeholder"} ${String(id - 1)}`,
			hidden: false,
			kind: "sp",
			ph: { type, idx: at.idx, idxWritten: true, ...(at.sz === undefined ? {} : { sz: at.sz }) },
			text: {
				bodyPr: clone(shown.text.bodyPr),
				...(shown.text.lstStyle === undefined ? {} : { lstStyle: clone(shown.text.lstStyle) }),
				paragraphs: shown.text.paragraphs.map(unsourced)
			}
		})
		id++
	}
}

function onTitleLayout(deck: Deck, slide: SlideNode): boolean {
	return (slide.parent === undefined ? undefined : deck.nodes.get(slide.parent))?.layoutType === TITLE_LAYOUT
}

// How many slides on each side of an insert point a new slide may take its footers from.
const FOOTER_SOURCE_REACH = 8

// The deck indices a new slide at `at` may take its footers from, nearest first: before it, then after it. The engine
// reads these in this order (with their layouts) before an add, up to the first one alike, so which slide footerSource
// picks never depends on what else is in memory.
export function* footerCandidates(slides: number, at: number): Generator<number> {
	for (let index = at - 1; index >= Math.max(0, at - FOOTER_SOURCE_REACH); index--) yield index
	for (let index = at; index < Math.min(slides, at + FOOTER_SOURCE_REACH); index++) yield index
}

// Whether `ref` is a read slide on a title layout exactly when `layout` is one: Header and Footer's "not on title
// slide" leaves title slides without footers, so a title neighbour says nothing about a content slide's, nor a content
// neighbour about a title slide's.
export function footerAlike(deck: Deck, ref: SlideRef | undefined, layout: SlideNode): boolean {
	const node = ref === undefined ? undefined : deck.nodes.get(ref)

	return node?.kind === "slide" && onTitleLayout(deck, node) === (layout.layoutType === TITLE_LAYOUT)
}

// The first footer candidate alike a new slide on `layout`; undefined when none is.
function footerSource(deck: Deck, at: number, layout: SlideNode): SlideRef | undefined {
	for (const index of footerCandidates(deck.slides.length, at))
		if (footerAlike(deck, deck.slides[index], layout)) return deck.slides[index]

	return undefined
}

function freshRef(deck: Deck, wanted: SlideRef | undefined, context: ApplyContext): SlideRef {
	return wanted !== undefined && !deck.nodes.has(wanted) && !deck.slides.includes(wanted) ? wanted : context.newSlideRef()
}

function add(deck: Deck, op: OpOf<"slide"> & { kind: "add" }, context: SlideSourceReading): ApplyResult<typeof op> {
	const layout = deck.nodes.get(op.layout)

	if (layout?.kind !== "layout") return refused("notFound", `layout ${String(op.layout)}`)

	const ref = freshRef(deck, op.ref, context)
	const at = Math.max(0, Math.min(op.at, deck.slides.length))
	const order = [...deck.slides]

	order.splice(at, 0, ref)

	const sections = sectionsAfterInsert(deck.sections, order, ref)
	const back: DeckOp[] = [{ family: "slide", kind: "delete", slides: [ref] }, ...sectionsBack(deck, sections)]

	const part = partFor(context, MADE_PARTS.get(op)?.slide, "slide", ref)
	const node = newSlide(ref, part, layout)
	// The slide before it, else (first) the one after.
	const neighbour = deck.slides[at - 1] ?? deck.slides[at]

	if (neighbour !== undefined) {
		if (context.headerFooterFrom === undefined) footersFrom(deck, node, layout, footerSource(deck, at, layout) ?? neighbour)
		else context.headerFooterFrom(node, neighbour)
	}

	deck.nodes.set(ref, node)
	deck.slides = order

	if (sections !== undefined) deck.sections = sections

	const applied = { ...op, ref, at }

	MADE_PARTS.set(applied, { slide: part })

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op: applied }
}

// The notes slide a duplicate made, by the op as applied (the history's): a redo of it makes the copy's notes under
// the same ref again, so the later steps that name them (an edit of the copy's notes) still find them. Kept beside the
// op, never in its contract (as notes.ts keeps what setNotes made).
const DUPLICATED_NOTES = new WeakMap<object, SlideRef>()
// Copies a duplicate made without notes because its source had none: their writer gives them none, whatever the
// package's source slide relates (an undo since the last save may have left notes there, and the source may have
// notes again by the save). A copy whose source's notes were not read is not here: it keeps the package's.
const NOTELESS_COPIES = new WeakMap<Deck, Set<SlideRef>>()

export function copiedWithoutNotes(deck: Deck, ref: SlideRef): boolean {
	return NOTELESS_COPIES.get(deck)?.has(ref) === true
}

function noteCopyNotes(deck: Deck, ref: SlideRef, none: boolean): void {
	let held = NOTELESS_COPIES.get(deck)

	if (held === undefined) {
		if (!none) return

		held = new Set()
		NOTELESS_COPIES.set(deck, held)
	}

	if (none) held.add(ref)
	else held.delete(ref)
}

// The part names an add or a duplicate gave (the slide's, its notes'), by the op as applied: a redo gives them again
// while they are free, so saving the same state again writes the same package.
const MADE_PARTS = new WeakMap<object, { readonly slide: string; readonly notes?: string }>()

function partFor(context: SlideSourceReading, made: string | undefined, kind: "slide" | "notesSlide", ref: SlideRef): string {
	return made !== undefined && context.partFree?.(made, ref) === true ? made : context.newPart(kind)
}

function duplicate(deck: Deck, op: OpOf<"slide"> & { kind: "duplicate" }, context: SlideSourceReading): ApplyResult<typeof op> {
	const source = deck.nodes.get(op.slide)
	const index = deck.slides.indexOf(op.slide)

	if (source === undefined || index < 0) return refused("notFound", `slide ${String(op.slide)}`)

	// The copy brings its source's comments (read by prepareReview), counted against the deck's bound.
	const copied = copiedCommentCharacters(deck, op.slide) ?? 0

	if (!copiedCommentsFit(deck, copied)) return refused("tooLarge", "comment characters of the copy over the deck's bound")

	const ref = freshRef(deck, op.ref, context)
	const at = Math.max(0, Math.min(op.at ?? index + 1, deck.slides.length))
	// The copy (and its shapes) keep the source's refs: it reads from the source slide's markup until it is written.
	const copy = cloneSlide(source)

	copy.ref = ref
	const madeParts = MADE_PARTS.get(op)

	copy.part = partFor(context, madeParts?.slide, "slide", ref)
	copy.revision = 0

	// The copy's diagrams take parts of their own.
	const diagrams = holdDiagramCopies(deck, copy.shapes, context)

	if (diagrams !== undefined) return diagrams

	noteCopyNotes(deck, ref, source.notes === undefined)

	if (source.notes !== undefined) {
		const notes = deck.nodes.get(source.notes)

		if (notes === undefined) {
			delete copy.notes
		} else {
			const notesCopy = clone(notes)
			const made = DUPLICATED_NOTES.get(op)
			const notesRef = made !== undefined && !deck.nodes.has(made) ? made : context.newSlideRef()

			notesCopy.ref = notesRef
			notesCopy.part = partFor(context, madeParts?.notes, "notesSlide", notesRef)
			notesCopy.revision = 0
			deck.nodes.set(notesRef, notesCopy)
			copy.notes = notesRef
		}
	}

	const order = [...deck.slides]

	order.splice(at, 0, ref)

	const sections = sectionsAfterInsert(deck.sections, order, ref)
	const back: DeckOp[] = [{ family: "slide", kind: "delete", slides: [ref] }, ...sectionsBack(deck, sections)]

	deck.nodes.set(ref, copy)
	deck.slides = order
	// The source's comments as the session holds them (edited, added to, replied to since the file was read): the
	// copy's, not the package's.
	const held = slideComments(deck, op.slide)

	if (held !== undefined) setSlideComments(deck, ref, { entries: [...held.entries], scope: held.scope })

	countCopiedComments(deck, ref, copied)

	if (sections !== undefined) deck.sections = sections

	const applied = { ...op, ref, at }

	if (copy.notes !== undefined) DUPLICATED_NOTES.set(applied, copy.notes)

	const notesPart = copy.notes === undefined ? undefined : deck.nodes.get(copy.notes)?.part

	MADE_PARTS.set(applied, { slide: copy.part, ...(notesPart === undefined ? {} : { notes: notesPart }) })

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op: applied }
}

function setSiteAction(node: SlideNode, rewrite: JumpRewrite, action: Action): void {
	const site = rewrite.site
	const shape = findShape(node.shapes, site.shape.id)?.shape

	if (shape === undefined) return

	if (site.kind === "shape") {
		shape.actions = { ...shape.actions, [site.trigger]: action }

		return
	}

	const body =
		site.cell === undefined
			? shape.text
			: shape.frame?.kind === "table"
				? shape.frame.table.rows[site.cell.row]?.cells[site.cell.col]?.text
				: undefined
	const paragraph = body?.paragraphs[site.paragraph]
	const run = paragraph?.runs[site.run]

	if (paragraph === undefined || run === undefined || run.kind === "opaque") return

	paragraph.runs[site.run] = { ...run, rPr: { ...run.rPr, [site.trigger]: action } }
}

function rewriteJumps(deck: Deck, jumps: readonly JumpRewrite[], to: "from" | "to"): void {
	for (const rewrite of jumps) {
		const node = deck.nodes.get(rewrite.site.shape.slide)

		if (node === undefined) continue

		setSiteAction(node, rewrite, rewrite[to])
		node.revision++
	}
}

// A jump is rewritten in its shape's markup: a locked shape (proof gate 1, or a reader's lock) is never re-emitted, but for
// the links of a member of a group in mc:AlternateContent (a summary Zoom's picture).
function writesJump(deck: Deck, site: JumpRewrite["site"]): boolean {
	const shapes = deck.nodes.get(site.shape.slide)?.shapes ?? []
	const at = findShape(shapes, site.shape.id)
	const lock = at?.shape.lock

	return (
		lock === undefined ||
		(lock === "alternateContent" &&
			!(site.kind === "run" && site.cell !== undefined) &&
			findShape(shapes, at?.parent ?? 0)?.shape.lock === lock)
	)
}

function remove(deck: Deck, op: OpOf<"slide"> & { kind: "delete" }, context: SlideSourceReading): ApplyResult<typeof op> {
	const positions = listed(deck, op.slides)

	if (isRefused(positions)) return positions

	const at = (ref: SlideRef): number => positions.get(ref) as number
	const refs = [...new Set(op.slides)].sort((a, b) => at(a) - at(b))
	if (refs.length >= deck.slides.length) return refused("unsupported", "a deck keeps one slide")

	const plan = planDelete(deck, refs, context.facts, context.partOf)

	if (plan.parse.length > 0) return refused("notFound", "slides that jump to a deleted one are not parsed")

	for (const { site } of plan.jumps)
		if (!writesJump(deck, site)) return refused("locked", `shape ${String(site.shape.id)} jumps to a deleted slide`)

	const entries: RestoreEntry[] = []
	let bytes = 0

	for (const ref of refs) {
		const node = deck.nodes.get(ref)

		if (node === undefined) return refused("notFound", `slide ${String(ref)} is not parsed`)

		const parts = node.src === undefined ? [] : context.rawParts(node, new Set([...plan.remove, ...(context.leaving?.(node) ?? [])]))

		if (isRefused(parts)) return parts

		const notes = node.notes === undefined ? undefined : deck.nodes.get(node.notes)

		for (const part of parts) bytes += part.bytes.length + (part.rels?.length ?? 0)

		entries.push({ ref, at: at(ref), parts, nodes: [cloneSlide(node), ...(notes === undefined ? [] : [clone(notes)])] })
	}

	entries[0] = {
		...(entries[0] as RestoreEntry),
		...(plan.customShows === undefined ? {} : { customShows: clone(deck.customShows) }),
		...(plan.jumps.length === 0 ? {} : { jumps: clone(plan.jumps) })
	}

	// (A slide restored joins a section: the sections go back also where the delete leaves them as they are.)
	const back: DeckOp[] = [
		{ family: "slide", kind: "restore", slides: entries },
		...(deck.sections.length === 0 ? [] : sectionsBack(deck, deck.sections))
	]
	const gone = new Set(refs)

	for (const ref of gone) {
		const node = deck.nodes.get(ref)

		if (node?.notes !== undefined) deck.nodes.delete(node.notes)

		deck.nodes.delete(ref)
	}

	deck.slides = deck.slides.filter(ref => !gone.has(ref))

	if (plan.sections !== undefined) deck.sections = plan.sections.map(section => ({ ...section, slides: [...section.slides] }))
	if (plan.customShows !== undefined) deck.customShows = plan.customShows.map(show => ({ ...show, slides: [...show.slides] }))

	rewriteJumps(deck, plan.jumps, "to")

	return { kind: "applied", inverse: { ops: back, bytes }, op: { ...op, slides: refs } }
}

function sameRawParts(live: readonly RawPart[] | Refused, held: readonly RawPart[]): boolean {
	if (isRefused(live) || live.length !== held.length) return false

	return live.every((part, index) => {
		const other = held[index] as RawPart

		return part.name === other.name && sameBytes(part.bytes, other.bytes)
	})
}

// A held node with the source refs of its re-read: every typed field from the held copy. `same`: the re-read is of the
// markup the node's own refs name, held as it was, so a ref names the element with its number there, whatever an edit
// did to the shape, row, cell or paragraph it is on. `places`: the element of the re-read's markup a shape is, by its id,
// where the holder noted it. Any other shape's source is the one matchShapes finds for it.
export function overlayNode(typed: SlideNode, read: SlideNode | undefined, same = true, places?: ReadonlyMap<number, number>): SlideNode {
	if (read === undefined) return typed

	const out: SlideNode = { ...typed }
	const from = same && typed.src?.node === read.src?.node ? typed.src : undefined
	const to = read.src
	const own = (src: SourceRef | undefined): boolean => src !== undefined && from !== undefined && sameMarkup(src, from)
	// Read from held markup of its own (pasted, or put back by an undo, and in no save since): the re-read has none of it.
	const apart = (src: SourceRef | undefined): boolean => src !== undefined && isRawPart(src.part) && src.part !== typed.src?.part

	if (to === undefined) delete out.src
	else out.src = to

	// The elements shapes name themselves, never another's match (one inserted since, of the same name).
	const claimed = new Set<number>()
	const placed = new Map<ShapeNode, ShapeNode>()

	forEachShape(out.shapes, ({ src }) => {
		if (src !== undefined && own(src)) claimed.add(src.node)
	})

	if (places !== undefined) {
		const byNode = new Map<number, ShapeNode>()

		forEachShape(read.shapes, shape => {
			if (shape.src !== undefined) byNode.set(shape.src.node, shape)
		})
		forEachShape(out.shapes, shape => {
			const node = places.get(shape.id)
			const at = node === undefined ? undefined : byNode.get(node)

			if (node === undefined || at === undefined || at.kind !== shape.kind) return

			claimed.add(node)
			placed.set(shape, at)
		})
	}

	if (typed.background !== undefined && backgroundRaw(typed.background) === undefined && sameDigest(typed.background, read.background))
		out.background = read.background as Background

	const rebind = (shapes: readonly ShapeNode[], read: readonly ShapeNode[]): void => {
		// (A master's field shown on the page is none of its shapes, whatever its number.)
		const matches = new Map(
			[false, true].flatMap(synthetic => {
				const mine = shapes.filter(shape => (shape.synthetic === true) === synthetic)
				const found = matchShapes(
					mine,
					read.filter(shape => (shape.synthetic === true) === synthetic)
				)

				return mine.map((shape, k) => [shape, found[k]] as const)
			})
		)

		shapes.forEach(shape => {
			const at = placed.get(shape)
			const found = at ?? matches.get(shape)
			const match =
				at !== undefined ? at : !own(shape.src) && found?.src !== undefined && claimed.has(found.src.node) ? undefined : found

			if (!own(shape.src) && !apart(shape.src)) {
				if (match?.src === undefined || insertedSince(shape, match)) delete shape.src
				else shape.src = match.src

				if (match?.text !== undefined && shape.text !== undefined && sameDigest(shape.text, match.text)) shape.text = match.text
				if (shape.frame?.kind === "table" && match?.frame?.kind === "table" && sameDigest(shape.frame, match.frame))
					shape.frame = match.frame
			}

			if (shape.children !== undefined) rebind(shape.children, match?.children ?? [])
		})
	}

	rebind(out.shapes, read.shapes)

	if (from !== undefined && to !== undefined) visitSources(out, src => (own(src) ? { ...to, node: src.node } : src))

	return out
}

// Every pptx source ref in `value` (a node's, its shapes', their text's) bound to `epoch`: the same part bytes, read
// from the package as it is now.
export function rebindEpoch(value: unknown, epoch: number): void {
	if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return

	if (Array.isArray(value)) {
		for (const item of value) rebindEpoch(item, epoch)

		return
	}

	const record = value as Record<string, unknown>

	for (const [key, item] of Object.entries(record)) {
		if (key === "src" && typeof item === "object" && item !== null) {
			const src = item as { readonly format?: unknown; readonly epoch?: unknown }

			if (src.format === "pptx" && typeof src.epoch === "number" && src.epoch !== epoch) record[key] = { ...src, epoch }
		} else rebindEpoch(item, epoch)
	}
}

// The sources of `shapes` (and their children) that name a part of the package, taken off.
function dropPackageSources(shapes: readonly ShapeNode[]): void {
	for (const shape of shapes) {
		if (shape.src?.format === "pptx" && !isRawPart(shape.src.part)) delete shape.src
		if (shape.children !== undefined) dropPackageSources(shape.children)
	}
}

// A chart frame among `shapes` (or their children) naming a version the registry let go of.
function lostChart(deck: Deck, shapes: readonly ShapeNode[]): boolean {
	return shapes.some(
		shape =>
			(shape.frame?.kind === "chart" && isHeldChart(shape.frame.part) && heldChart(deck, shape.frame.part) === undefined) ||
			(shape.children !== undefined && lostChart(deck, shape.children))
	)
}

// Jumps the deck holds to slides a restore brings back (a copy's, pasted while the slide was cut): a save meanwhile wrote
// them as jumps to the next slide, so their shapes are the restore's too.
export function revivedJumps(deck: Deck, back: ReadonlySet<SlideRef>): JumpRewrite[] {
	return jumpsTo(deck, back).filter(({ site }) => writesJump(deck, site))
}

// Atomic: every entry's nodes are read first, and the deck changes only once none was refused (an undo refused half
// way would leave slides back that no history step accounts for, and every retry refused as "in the deck").
function restore(deck: Deck, op: OpOf<"slide"> & { kind: "restore" }, context: SlideSourceReading): ApplyResult<typeof op> {
	const sorted = [...op.slides].sort((a, b) => a.at - b.at)
	const read: { readonly entry: RestoreEntry; readonly nodes: readonly SlideNode[]; readonly live: boolean }[] = []

	// A delete's indices: whole, from 0, one slide each.
	for (const [k, entry] of sorted.entries())
		if (!Number.isInteger(entry.at) || entry.at < 0 || (k > 0 && entry.at === sorted[k - 1]?.at))
			return refused("malformed", `slide ${String(entry.ref)} restores at ${String(entry.at)}`)

	const inDeck = sorted.length > FEW_SLIDES ? deckIndex(deck) : undefined
	const listedNow = (ref: SlideRef): boolean => (inDeck === undefined ? deck.slides.includes(ref) : inDeck.has(ref))
	const seen = new Set<SlideRef>()

	for (const entry of sorted) {
		if (listedNow(entry.ref) || seen.has(entry.ref)) return refused("malformed", `slide ${String(entry.ref)} is in the deck`)

		seen.add(entry.ref)

		const typed = entry.nodes?.map(cloneSlide)
		const main = typed?.[0]

		if (
			main !== undefined &&
			(entry.parts.length === 0 || sameRawParts(context.rawParts(main, new Set(entry.parts.map(part => part.name))), entry.parts))
		) {
			// A slide an op made, or parts still in the package as they were: the held nodes' refs are live (bound to the
			// package as it is now, a save's rebase since the delete gave it a new epoch).
			const nodes = typed ?? []
			const live = context.epoch !== undefined && entry.parts.length > 0

			if (live) for (const node of nodes) rebindEpoch(node, context.epoch)
			// An op's slide is held without the part a save wrote it to: a diagram that save bound to it is a new one again.
			else if (context.epoch !== undefined && main.src === undefined) dropPackageSources(main.shapes)

			if (main !== undefined && entry.textScale !== undefined) {
				scaleCopiedText(deck, main.shapes, entry.textScale)
				main.revision++
			}

			read.push({ entry, nodes, live })
		} else {
			const parts = context.readSlides(entry.ref, entry.parts, main?.parent, main === undefined || main.notes !== undefined)

			if (isRefused(parts)) return parts

			const nodes = typed === undefined ? parts : typed.map((node, index) => overlayNode(node, parts[index]))

			if (typed !== undefined && entry.textScale !== undefined)
				scaleCopiedText(deck, nodes[0]?.shapes ?? [], entry.textScale, parts[0]?.shapes)

			read.push({ entry, nodes, live: false })
		}

		if (read[read.length - 1]?.nodes[0] === undefined) return refused("malformed", "a restore without its slide")
	}

	// A cut's slides pasted back after the history let go of what they name: no save could write a slide naming an image
	// or a chart version the registries let go of. The images the cut took along come back under their own ids.
	// An image written to a part a later save left out comes back as that part where the restore holds it (pptx: the
	// cut took the slide's media), else from the bytes the cut took.
	const back = read.map(({ entry }) => writtenImagesBack(deck, entry.parts))

	for (const [k, { entry, nodes }] of read.entries()) {
		const carried = new Set([...(entry.images ?? []).map(image => image.id), ...(back[k] ?? [])])

		if (namesLostImage(deck, nodes, carried)) return refused("notFound", "an image no longer held")
		if (nodes.some(node => lostChart(deck, node.shapes))) return refused("stale", "a chart version no longer held")

		// A pptx slide relates to a layout: one deleted since the cut leaves it none. (A slide its file gave none keeps none.)
		const parent = deck.format === "pptx" ? nodes[0]?.parent : undefined

		if (parent !== undefined && !deck.layouts.includes(parent)) return refused("stale", "the slide's layout is no longer in the deck")
	}

	for (const ids of back) for (const id of ids) reviveWrittenImage(deck, id)
	for (const { entry } of read) for (const { id, image } of entry.images ?? []) reinstateInsertedImage(deck, id, image)

	const revived = revivedJumps(deck, seen)
	const restored: SlideRef[] = []

	for (const { entry, nodes, live } of read) {
		const slide = nodes[0] as SlideNode

		if (live) context.restoredLive?.(entry.ref, entry.parts)

		slide.ref = entry.ref

		for (const node of nodes) {
			restoreCharts(deck, node.shapes)
			deck.nodes.set(node.ref, node)
		}

		restored.push(entry.ref)

		if (entry.customShows !== undefined) deck.customShows = clone(entry.customShows) as CustomShow[]

		rewriteJumps(deck, entry.jumps ?? [], "from")
	}

	rewriteJumps(deck, revived, "from")
	deck.slides = withRestored(deck.slides, sorted)

	// A slide back without one it jumps to (deleted since the cut) is not what its parts say.
	for (const { site } of deadJumps(deck, restored)) (deck.nodes.get(site.shape.slide) as SlideNode).revision++

	// One in no section joins that of the slide before it, as a save writes it.
	const sections = sectionsAfterMove(deck.sections, deck.slides, new Set(restored))
	const inverse: DeckOp[] = [{ family: "slide", kind: "delete", slides: restored }, ...sectionsBack(deck, sections)]

	if (sections !== undefined) deck.sections = sections

	const [head, ...rest] = op.slides

	return {
		kind: "applied",
		inverse: { ops: inverse, bytes: 0 },
		op:
			head === undefined || revived.length === 0
				? op
				: { ...op, slides: [{ ...head, jumps: [...(head.jumps ?? []), ...clone(revived)] }, ...rest] }
	}
}

// The layout a slide of another deck takes here (PowerPoint's "Use Destination Theme"): among the layouts of the master
// of the slide it follows (else of the one after it, else the first master), the one of its type and name, else of
// its type, else of its name, else the first content layout, else the first.
export function importLayout(deck: Deck, wanted: ImportedSlide["layout"], at: number): SlideRef | undefined {
	const neighbour = at > 0 ? deck.slides[at - 1] : deck.slides[at]
	const node = neighbour === undefined ? undefined : deck.nodes.get(neighbour)
	const master = (node?.parent === undefined ? undefined : deck.nodes.get(node.parent)?.parent) ?? deck.masters[0]
	const parsed = deck.layouts.flatMap(ref => {
		const layout = deck.nodes.get(ref)

		return layout?.kind === "layout" ? [layout] : []
	})
	const own = parsed.filter(layout => layout.parent === master)
	const candidates = own.length > 0 ? own : parsed
	const type = wanted.type === undefined || wanted.type === "cust" ? undefined : wanted.type
	const name = wanted.name?.trim().toLowerCase()
	const named = (layout: SlideNode): boolean => name !== undefined && name !== "" && layout.name?.trim().toLowerCase() === name
	const typed = (layout: SlideNode): boolean => type !== undefined && layout.layoutType === type

	return (
		candidates.find(layout => typed(layout) && named(layout)) ??
		candidates.find(typed) ??
		candidates.find(named) ??
		candidates.find(layout => layout.layoutType === "obj") ??
		candidates[0]
	)?.ref
}

// The notes ops an import made for slides of a deck without a notes master (their notes as notes the deck makes), by
// the op as applied: a redo makes them under the same refs.
const IMPORT_NOTES = new WeakMap<object, readonly NotesOp[]>()

// What an import reads before it changes the deck: each slide's nodes (the slide first) under its ref and layout, and
// what its masters' import (Keep Source Formatting) holds.
interface ImportRead {
	readonly slides: readonly { readonly ref: SlideRef; readonly layout: SlideRef; readonly nodes: readonly SlideNode[] }[]
	readonly designs: Exclude<ReturnType<typeof importDesigns>, Refused> | undefined
	// Each pasted slide's ref by the ref its deck gave it, where the op says (ops.ts PortableSlide.from).
	readonly jumps?: ReadonlyMap<SlideRef, SlideRef>
}

// A slide's ref in the import: the one the op as applied gave it while free, else a new one.
function importRef(
	deck: Deck,
	op: OpOf<"slide"> & { kind: "import" },
	k: number,
	taken: Set<SlideRef>,
	context: SlideSourceReading
): SlideRef {
	const wanted = op.refs?.[k]
	let ref = wanted !== undefined && !taken.has(wanted) ? freshRef(deck, wanted, context) : context.newSlideRef()

	while (taken.has(ref) || deck.nodes.has(ref)) ref = context.newSlideRef()

	taken.add(ref)

	return ref
}

// The layout a slide of the import takes on this deck's masters: the op's as applied, else importLayout's.
function importedLayout(deck: Deck, op: OpOf<"slide"> & { kind: "import" }, k: number, at: number): SlideRef | undefined {
	const given = op.layouts?.[k]

	return given !== undefined && deck.nodes.get(given)?.kind === "layout" ? given : importLayout(deck, op.slides[k]?.layout ?? {}, at)
}

// PresentationML slides: their parts read under this deck's layouts (or, with their designs, their own masters').
function readImported(deck: Deck, op: OpOf<"slide"> & { kind: "import" }, context: SlideSourceReading, at: number): ImportRead | Refused {
	if (deck.format !== "pptx" || context.importSlide === undefined || op.slides.some(slide => slide.portable !== undefined))
		return refused("unsupported", "slides of another deck")

	// Their own masters first (Keep Source Formatting), so each slide takes its own layout among them.
	const designs = importDesigns(deck, op, context)

	if (isRefused(designs)) return designs

	const keepSource = (op.designs?.length ?? 0) > 0
	const failed = (refusal: Refused): Refused => {
		designs.rollback()

		return refusal
	}
	const slides: ImportRead["slides"][number][] = []
	const taken = new Set<SlideRef>()

	for (const [k, entry] of op.slides.entries()) {
		const own = keepSource ? designs.layoutOf(entry.design) : undefined

		if (keepSource && own === undefined) return failed(refused("malformed", "a pasted slide without its master"))

		const layout = own ?? importedLayout(deck, op, k, at)

		if (layout === undefined) return failed(refused("notFound", "a layout for the pasted slide"))

		const ref = importRef(deck, op, k, taken, context)
		const nodes = context.importSlide(ref, entry.parts, layout)

		if (isRefused(nodes)) return failed(nodes)
		if (nodes[0] === undefined) return failed(refused("malformed", "a pasted slide without its part"))

		slides.push({ ref, layout, nodes })
	}

	return { slides, designs }
}

// ODP pages of another ODP deck (ops.ts PortableSlide): each a new page on this deck's matching layout with the
// shapes, background, transition, animations and visibility it came with, the header and footer of the page it
// follows; its pictures this deck's inserted images (one for each image the op carries, the same again on a redo while
// held), its jumps to a page pasted with it that page's copy (portable.ts withDeckIds).
function readPortable(deck: Deck, op: OpOf<"slide"> & { kind: "import" }, context: SlideSourceReading, at: number): ImportRead | Refused {
	if ((op.designs?.length ?? 0) > 0) return refused("unsupported", "the masters of another deck's pages")

	const taken = new Set<SlideRef>()
	const neighbour = deck.slides[at - 1] ?? deck.slides[at]
	const placed: { readonly portable: PortableSlide; readonly ref: SlideRef; readonly layout: SlideRef }[] = []
	const jumps = new Map<SlideRef, SlideRef>()

	for (const [k, entry] of op.slides.entries()) {
		const portable = entry.portable

		if (portable === undefined) return refused("unsupported", "slides of another deck")

		const layout = importedLayout(deck, op, k, at)

		if (layout === undefined || deck.nodes.get(layout)?.kind !== "layout") return refused("notFound", "a layout for the pasted slide")

		const ref = importRef(deck, op, k, taken, context)

		if (portable.from !== undefined) jumps.set(portable.from, ref)

		placed.push({ portable, ref, layout })
	}

	const slides: ImportRead["slides"][number][] = []

	// An image registered for a page a refusal leaves out is let go of with the images nothing names.
	for (const { portable, ref, layout } of placed) {
		const ids = new Map<number, number>()

		for (const carried of portable.images) ids.set(carried.id, registerInsertedImage(deck, carried.image, undefined))

		const shapes = withDeckIds(portable.shapes, ids, jumps)

		if (isRefused(shapes)) return shapes

		const background = portable.background === undefined ? undefined : withDeckIds(portable.background, ids, jumps)

		if (background !== undefined && isRefused(background)) return background

		const node: SlideNode = {
			ref,
			kind: "slide",
			part: context.newPart("slide"),
			parent: layout,
			showMasterShapes: portable.showMasterShapes !== false,
			hidden: portable.hidden === true,
			shapes: shapes.value as ShapeNode[],
			...(background === undefined ? {} : { background: background.value }),
			...(portable.transition === undefined ? {} : { transition: cloneModel(portable.transition) }),
			...(portable.timing === undefined ? {} : { timing: cloneModel(portable.timing) }),
			comments: [],
			revision: 0
		}

		if (neighbour !== undefined) context.headerFooterFrom?.(node, neighbour)

		slides.push({ ref, layout, nodes: [node] })
	}

	return { slides, designs: undefined, jumps }
}

// The notes a pasted slide comes with, as its deck makes them: their jumps to a slide of the deck they came from
// name that slide's copy (`jumps`), else the next slide.
function notesOf(body: TextBody, slide: SlideRef, jumps: ReadonlyMap<SlideRef, SlideRef> = new Map()): NotesOp | Refused {
	const retargeted = withDeckIds(body, new Map(), jumps)

	return isRefused(retargeted) ? retargeted : { family: "notes", kind: "setNotes", slide, body: retargeted.value }
}

function importSlides(deck: Deck, op: OpOf<"slide"> & { kind: "import" }, context: SlideSourceReading): ApplyResult<typeof op> {
	if (op.slides.length === 0 || (op.refs !== undefined && op.refs.length !== op.slides.length)) return refused("malformed", "import")

	const at = Math.max(0, Math.min(op.at, deck.slides.length))
	// Read first, all or nothing: a refusal leaves the deck as it was.
	const imported = deck.format === "odp" ? readPortable(deck, op, context, at) : readImported(deck, op, context, at)

	if (isRefused(imported)) return imported

	const { slides: read, designs } = imported
	const keepSource = designs !== undefined && (op.designs?.length ?? 0) > 0
	const failed = (refusal: Refused): Refused => {
		designs?.rollback()

		return refusal
	}

	const before = { slides: [...deck.slides], sections: deck.sections }
	const order = [...deck.slides]
	let sections: Section[] | undefined

	read.forEach(({ ref, layout, nodes }, k) => {
		const slide = nodes[0] as SlideNode

		slide.ref = ref
		// Its layout as the import chose it (one no save wrote yet is no package part its relationship resolves to).
		slide.parent = layout

		for (const node of nodes) deck.nodes.set(node.ref, node)

		order.splice(at + k, 0, ref)
		sections = sectionsAfterInsert(sections ?? deck.sections, order, ref) ?? sections
	})

	const back: DeckOp[] = [{ family: "slide", kind: "delete", slides: read.map(each => each.ref) }, ...sectionsBack(deck, sections)]

	deck.slides = order

	if (sections !== undefined) deck.sections = sections

	// Notes the deck has no master for come as notes it makes (and its master with the first).
	const made = IMPORT_NOTES.get(op) ?? []
	const notesOps: NotesOp[] = []
	const notesBack: DeckOp[] = []

	for (const [k, entry] of op.slides.entries()) {
		const slide = read[k]

		if (entry.notes === undefined || slide === undefined || slide.nodes[0]?.notes !== undefined) continue

		const notesOp = made.find(each => each.slide === slide.ref) ?? notesOf(entry.notes, slide.ref, imported.jumps)
		const applied = isRefused(notesOp) ? notesOp : applyNotes.apply(deck, notesOp, context)

		if (isRefused(applied)) {
			for (const each of read) for (const node of each.nodes) deck.nodes.delete(node.ref)

			deck.slides = before.slides
			deck.sections = before.sections

			return failed(applied)
		}

		notesOps.push(applied.op)
		notesBack.unshift(...applied.inverse.ops)
	}

	const applied = {
		...op,
		at,
		refs: read.map(each => each.ref),
		layouts: read.map(each => each.layout),
		...(keepSource ? { designs: designs.designs, designRefs: designs.refs } : {})
	}

	if (notesOps.length > 0) IMPORT_NOTES.set(applied, notesOps)

	return {
		kind: "applied",
		inverse: { ops: [...notesBack, ...back, ...(designs?.inverse === undefined ? [] : [designs.inverse])], bytes: 0 },
		op: applied
	}
}

// The deck's order with `moved` (in deck order) together at `to` of `staying` (clamped).
function around(staying: readonly SlideRef[], moved: readonly SlideRef[], to: number): SlideRef[] {
	const at = Math.max(0, Math.min(to, staying.length))

	return [...staying.slice(0, at), ...moved, ...staying.slice(at)]
}

// The deck's order with each of `slides` (distinct) at its index in `at` (ascending whole indices in the deck), and
// `staying` filling the rest in their order.
function placed(slides: readonly SlideRef[], at: readonly number[], staying: readonly SlideRef[], length: number): SlideRef[] | Refused {
	if (staying.length + slides.length !== length) return refused("malformed", "a move names a slide twice")
	if (at.length !== slides.length) return refused("malformed", "a move names a slide without its index")

	const out: SlideRef[] = []
	let next = 0

	for (const [k, index] of at.entries()) {
		if (!Number.isInteger(index) || index < out.length || index >= length)
			return refused("malformed", "a move's indices are out of order")

		while (out.length < index) out.push(staying[next++] as SlideRef)

		out.push(slides[k] as SlideRef)
	}

	while (next < staying.length) out.push(staying[next++] as SlideRef)

	return out
}

function move(deck: Deck, op: OpOf<"slide"> & { kind: "move" }): ApplyResult<typeof op> {
	const positions = listed(deck, op.slides)

	if (isRefused(positions)) return positions

	const moving = new Set(op.slides)

	const staying = deck.slides.filter(ref => !moving.has(ref))
	const moved = deck.slides.filter(ref => moving.has(ref))
	const order = "at" in op ? placed(op.slides, op.at, staying, deck.slides.length) : around(staying, moved, op.to)

	if (isRefused(order)) return order

	const sections = sectionsAfterMove(deck.sections, order, moving)
	// Each moved slide back at its index (in deck order, so ascending): one pass, where a move per slide is quadratic
	// in a many-slide undo. Sections go back as they were (the inverse's own move may change them).
	const back: DeckOp[] = [{ family: "slide", kind: "move", slides: moved, at: moved.map(ref => positions.get(ref) as number) }]

	if (sections !== undefined || deck.sections.length > 0)
		back.push({ family: "slide", kind: "setSections", sections: clone(deck.sections) })
	deck.slides = order

	if (sections !== undefined) deck.sections = sections

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op }
}

function hide(deck: Deck, op: OpOf<"slide"> & { kind: "hide" }): ApplyResult<typeof op> {
	const shown: SlideRef[] = []
	const hidden: SlideRef[] = []

	const missing = listed(deck, op.slides)

	if (isRefused(missing)) return missing

	for (const ref of op.slides) if (deck.nodes.get(ref)?.kind !== "slide") return refused("notFound", `slide ${String(ref)} is not parsed`)

	for (const ref of op.slides) {
		const node = deck.nodes.get(ref) as SlideNode

		if (node.hidden) hidden.push(ref)
		else shown.push(ref)

		node.hidden = op.hidden
		node.revision++
	}

	const back: DeckOp[] = []

	if (shown.length > 0) back.push({ family: "slide", kind: "hide", slides: shown, hidden: false })
	if (hidden.length > 0) back.push({ family: "slide", kind: "hide", slides: hidden, hidden: true })

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op }
}

// The idx a placeholder takes on `layout` when that layout has no placeholder of its idx but one of its type.
function renumbers(layout: SlideNode, shape: ShapeNode): number | undefined {
	if (shape.ph === undefined) return undefined

	const match = layoutPlaceholder(layout, { ...shape, ph: { ...shape.ph, idxWritten: undefined } as ShapeNode["ph"] & object })

	if (match.shape?.ph === undefined || match.shape.ph.idx === shape.ph.idx || layoutPlaceholder(layout, shape).match === "idx")
		return undefined

	return match.shape.ph.idx
}

// A slide's placeholders with the locked ones first: written as their source, those cannot make room for the others.
function lockedFirst(shapes: readonly ShapeNode[]): ShapeNode[] {
	const placeholders = shapes.filter(shape => shape.ph !== undefined)

	return [...placeholders.filter(shape => shape.lock !== undefined), ...placeholders.filter(shape => shape.lock === undefined)]
}

type PlaceholderIndex = Pick<Placeholder, "idx" | "idxWritten">

// What putting a slide with `shapes` on `layout` changes in its placeholders: the idx each takes, and which are left
// without one of their own there and would lie on another (stackedPlaceholders). ODF numbers no slide placeholder
// (each has its own box): there every one takes its type's.
function onLayout(
	deck: Deck,
	layout: SlideNode,
	shapes: readonly ShapeNode[]
): { readonly idx: ReadonlyMap<ShapeNode, PlaceholderIndex>; readonly stacked: ReadonlySet<ShapeNode> } {
	const idx = new Map<ShapeNode, PlaceholderIndex>()

	if (deck.format !== "pptx") {
		for (const shape of shapes) {
			const taken = shape.lock === undefined ? renumbers(layout, shape) : undefined

			if (taken !== undefined) idx.set(shape, { idx: taken, idxWritten: true })
		}

		return { idx, stacked: new Set() }
	}

	// By index only within a class: a slide number does not take the picture placeholder that has its number. A locked
	// one keeps its index and so has whatever that finds.
	const placeholders = lockedFirst(shapes)
	const given = placeholders.map(shape => shape.ph as Placeholder)
	const own = layout.shapes.flatMap(shape => (shape.ph === undefined ? [] : [shape.ph]))
	const locked = new Set(given.filter((_, k) => placeholders[k]?.lock !== undefined))
	const claims = claimPlaceholders(given, own, (ph, each) => (locked.has(ph) ? matchesIdx(ph, each) : sameIndex(ph, each)))
	let spare = freeIdx([...own, ...given])
	const before = new Map<ShapeNode, ShapeNode>()
	const after = placeholders.map((shape, k) => {
		if (shape.lock !== undefined || shape.ph === undefined) return shape

		// One the layout has none left for keeps its index, unless that finds a placeholder of another class.
		const claimed = claims[k]
		const taken =
			claimed !== undefined
				? claimedIndex(shape.ph, claimed, own)
				: findsOtherClass(layout, shape)
					? { idx: spare++, idxWritten: true as const }
					: undefined

		if (taken === undefined) return shape

		const renumbered = renumberedTo(shape, taken)

		idx.set(shape, taken)
		before.set(renumbered, shape)

		return renumbered
	})
	const master = layout.parent === undefined ? undefined : deck.nodes.get(layout.parent)
	const stacked = [...stackedPlaceholders(layout, master, after)].map(shape => before.get(shape) ?? shape)

	return { idx, stacked: new Set(stacked.filter(shape => shape.lock === undefined)) }
}

function findsOtherClass(layout: SlideNode, shape: ShapeNode): boolean {
	const found = layoutPlaceholder(layout, shape).shape?.ph

	return found !== undefined && shape.ph !== undefined && placeholderClass(found.type) !== placeholderClass(shape.ph.type)
}

function renumberedTo(shape: ShapeNode, index: PlaceholderIndex): ShapeNode {
	if (shape.ph === undefined) return shape

	const ph: Placeholder = { ...shape.ph, ...index }

	if (index.idxWritten === undefined) delete ph.idxWritten

	return { ...shape, ph }
}

// An op that changes the boxes a slide's placeholders show (the layout they inherit from, or their own box dropped)
// carries the connectors glued to them along (connectors.ts).
function gluedPlaceholders<O extends SlideOp>(
	deck: Deck,
	slide: SlideRef,
	context: ApplyContext,
	run: () => ApplyResult<O>
): ApplyResult<O> {
	const node = deck.nodes.get(slide)

	return node?.kind === "slide" ? withGluedEnds(deck, node, context, (shape, at) => moveLock(shape, at) === undefined, run) : run()
}

// By the inverse of a layout change: the master's footers the slide showed (none in pptx).
const FOOTERS_BACK = new WeakMap<DeckOp, HeldFooters>()

function setLayout(deck: Deck, op: OpOf<"slide"> & { kind: "setLayout" }, context: ApplyContext): ApplyResult<typeof op> {
	const node = deck.nodes.get(op.slide)
	const layout = deck.nodes.get(op.layout)

	if (node?.kind !== "slide") return refused("notFound", `slide ${String(op.slide)} is not parsed`)
	if (layout?.kind !== "layout") return refused("notFound", `layout ${String(op.layout)}`)
	if (node.parent === undefined) return refused("malformed", "a slide without a layout")

	// A placeholder the new layout has no placeholder of its idx for takes the idx of one left of its type (PowerPoint's
	// re-parenting). One the layout has none left for keeps its idx; where it would lie on another it keeps the box it
	// showed as its own (until Reset Slide, also on a layout with room for it).
	const { idx: indices, stacked } = onLayout(deck, layout, node.shapes)
	const boxes = new Map<ShapeNode, Xfrm>()

	for (const shape of stacked) {
		const box = shape.xfrm === undefined ? resolveShape(deck, op.slide, shape).xfrm : undefined

		if (box !== undefined) boxes.set(shape, { ...box })
	}

	// The inverse puts those shapes back as they were, and any other its own setLayout would change.
	const first: DeckOp = { family: "slide", kind: "setLayout", slide: op.slide, layout: node.parent }
	const back: DeckOp[] = [first]
	const previous = deck.nodes.get(node.parent)
	const after = node.shapes.map(shape => {
		const idx = indices.get(shape)
		const box = boxes.get(shape)
		const relaid = idx === undefined ? shape : renumberedTo(shape, idx)

		return box === undefined ? relaid : { ...relaid, xfrm: box }
	})
	const undone = previous?.kind === "layout" ? onLayout(deck, previous, after) : undefined

	for (const [index, shape] of node.shapes.entries()) {
		const now = after[index] as ShapeNode

		if (now === shape && undone?.idx.has(now) !== true && !(undone?.stacked.has(now) === true && now.xfrm === undefined)) continue

		const raw = shape.src === undefined ? undefined : context.sourceBytes(shape.src)

		if (isRefused(raw)) return raw

		back.push(replacingDelete(op.slide, [shape.id]), {
			family: "shape",
			kind: "insert",
			slide: op.slide,
			shape: clone(shape),
			index,
			...(raw === undefined ? {} : { raw: copyMarkup(raw) })
		})
	}

	// Changed only once nothing can refuse: a refusal above leaves the slide as it was.
	for (const [index, shape] of node.shapes.entries()) {
		const now = after[index] as ShapeNode

		if (now === shape) continue
		if (now.ph !== undefined) shape.ph = now.ph
		if (now.xfrm !== undefined) shape.xfrm = now.xfrm
	}

	const master = masterOfSlide(deck, node)
	const footers = FOOTERS_BACK.get(op)

	FOOTERS_BACK.set(first, heldFooters(node))
	node.parent = op.layout
	node.revision++

	if (footers !== undefined) restoreFooters(node, footers)
	else if (masterOfSlide(deck, node) !== master) showMasterFooters(node, context)

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op }
}

// The local names of a pptx spPr's formatting (geometry, fill, line, effects, 3-D): what Reset Slide puts back to the
// layout's.
const SOURCE_FORMATTING: ReadonlySet<string> = new Set([
	"prstGeom",
	"custGeom",
	"noFill",
	"solidFill",
	"gradFill",
	"blipFill",
	"pattFill",
	"grpFill",
	"ln",
	"effectLst",
	"effectDag",
	"scene3d",
	"sp3d"
])

// What a:bodyPr holds that Reset Slide keeps: the fit (whether and how far the text shrinks), which follows the text.
const KEPT_BODY: ReadonlySet<string> = new Set(["autofit", "fontScale", "lineSpacingReduction"])

// The a:bodyPr children Reset Slide drops with the box attributes: WordArt warp and 3-D text (emit/text.ts bodyPrXml).
const BODY_FORMATTING: ReadonlySet<string> = new Set(["prstTxWarp", "scene3d", "sp3d", "flatTx"])

// Whether a pptx placeholder, read from its source markup `raw`, carries formatting of its own its props do not hold
// (its spPr's groups, its a:bodyPr's attributes and warp or 3-D children), which Reset Slide drops for its layout's.
function ownSourceFormatting(shape: ShapeNode, raw: Uint8Array): boolean | Refused {
	if (Object.keys(shape.text?.bodyPr ?? {}).some(key => !KEPT_BODY.has(key))) return true

	let document: XmlDocument

	try {
		document = parseXml(raw)
	} catch {
		return refused("malformed", `shape ${String(shape.id)} does not read back`)
	}

	const root = document.documentElement()

	for (let child = document.firstChildElement(root); child >= 0; child = document.nextSiblingElement(child)) {
		const local = document.localName(child)

		if (local === "spPr") {
			for (let group = document.firstChildElement(child); group >= 0; group = document.nextSiblingElement(group))
				if (SOURCE_FORMATTING.has(document.localName(group))) return true
		} else if (local === "txBody") {
			for (let part = document.firstChildElement(child); part >= 0; part = document.nextSiblingElement(part)) {
				if (document.localName(part) !== "bodyPr") continue
				if (document.attributes(part).some(attribute => !attribute.name.startsWith("xmlns"))) return true

				for (let kid = document.firstChildElement(part); kid >= 0; kid = document.nextSiblingElement(kid))
					if (BODY_FORMATTING.has(document.localName(kid))) return true

				break
			}
		}
	}

	return false
}

// A body with the box attributes of `from` (none: those it inherits) for its own.
function keptBody(body: TextBody, from: Readonly<Record<string, unknown>> = {}): TextBody {
	const bodyPr: Record<string, unknown> = {}

	for (const [key, value] of Object.entries(from)) if (!KEPT_BODY.has(key)) bodyPr[key] = value
	for (const [key, value] of Object.entries(body.bodyPr)) if (KEPT_BODY.has(key)) bodyPr[key] = value

	return { ...body, bodyPr }
}

// A placeholder's text without the box attributes of its own; undefined when it has none. An ODP body states all of
// them, a frame inheriting only from its named style and not from the master's frame: it takes those of its layout's
// or master's placeholder of its type, and keeps its own without one (a subtitle's come from its named style alone).
function resetBody(deck: Deck, slide: SlideNode, shape: ShapeNode): TextBody | undefined {
	const text = shape.kind === "sp" ? shape.text : undefined

	if (text === undefined) return undefined
	if (deck.format !== "odp") return Object.keys(text.bodyPr).every(key => KEPT_BODY.has(key)) ? undefined : keptBody(text)

	const inherited: Record<string, unknown> = {}

	for (const { shape: from } of inheritLevels(deck, slide, shape).levels.slice(1).reverse()) {
		const given = { ...from.text?.bodyPr, ...from.props?.bodyPr }

		if (Object.keys(given).length > 0 && from.ph?.type !== shape.ph?.type) return undefined

		Object.assign(inherited, given)
	}

	if (Object.keys(inherited).length === 0) return undefined

	const body = keptBody(text, inherited)

	return sameDigest(body.bodyPr, text.bodyPr) ? undefined : body
}

// Reset Slide (PowerPoint's): each placeholder back to its layout's position, size and formatting. A pptx placeholder's
// own source formatting is dropped too (formatReset), undone by putting the shape back from its bytes. The box
// attributes of any other (an ODP one's, one of a slide an op made, one reset before) are its text's bodyPr. A pptx
// placeholder that would lie on another without its own box keeps it. ODF has no inherited boxes: an ODP placeholder is
// given its layout's (odpLayoutBox), or keeps its own when none fits.
function reset(deck: Deck, op: OpOf<"slide"> & { kind: "reset" }, context: ApplyContext): ApplyResult<typeof op> {
	const node = deck.nodes.get(op.slide)

	if (node?.kind !== "slide") return refused("notFound", `slide ${String(op.slide)} is not parsed`)

	const back: DeckOp[] = []
	const dropped: ShapeNode[] = []
	const bodies = new Map<ShapeNode, TextBody>()
	const layout = deck.format === "pptx" && node.parent !== undefined ? deck.nodes.get(node.parent) : undefined
	const stacked =
		layout?.kind === "layout"
			? stackedPlaceholders(layout, layout.parent === undefined ? undefined : deck.nodes.get(layout.parent), lockedFirst(node.shapes))
			: undefined
	const resetText = (shape: ShapeNode): Refused | undefined => {
		const body = resetBody(deck, node, shape)

		if (body === undefined) return undefined

		const inverse = bodyInverse({ slide: op.slide, id: shape.id }, shape, context)

		if (isRefused(inverse)) return inverse

		back.push(inverse)
		bodies.set(shape, body)

		return undefined
	}

	// Read first: a refusal leaves the slide as it was.
	for (const [index, shape] of node.shapes.entries()) {
		if (shape.ph === undefined || shape.lock !== undefined) continue

		if (shape.src?.format !== "pptx" || shape.formatReset === true) {
			const failed = resetText(shape)

			if (failed !== undefined) return failed

			continue
		}

		const raw = context.sourceBytes(shape.src)

		if (isRefused(raw)) return raw

		const own = ownSourceFormatting(shape, raw)

		if (isRefused(own)) return own
		if (!own) continue

		back.push(replacingDelete(op.slide, [shape.id]), {
			family: "shape",
			kind: "insert",
			slide: op.slide,
			shape: clone(shape),
			index,
			raw: raw.slice()
		})
		dropped.push(shape)
	}

	const replaced = new Set(dropped)

	for (const shape of node.shapes) {
		if (shape.ph === undefined || shape.lock !== undefined) continue

		const whole = replaced.has(shape)

		if (deck.format === "odp") {
			const box = odpLayoutBox(deck, node, shape)

			// One without a box of its own (a slide added this session) may be drawn at another than Reset Slide gives.
			if (box !== undefined && !sameDigest(shownBox(deck, node, shape), box)) {
				const prior = shape.xfrm === undefined ? undefined : { ...shape.xfrm }

				back.push({ family: "shape", kind: "setXfrm", target: { slide: op.slide, id: shape.id }, xfrm: prior })
				shape.xfrm = box
			}
		} else if (shape.xfrm !== undefined && stacked?.has(shape) !== true) {
			if (!whole) back.push({ family: "shape", kind: "setXfrm", target: { slide: op.slide, id: shape.id }, xfrm: { ...shape.xfrm } })
			delete shape.xfrm
		}

		if (shape.props !== undefined) {
			// An ODP placeholder's outline and a picture's image are its own: no layout gives them back.
			const { geometry, fill } = shape.props
			const kept: ShapePropsEdit =
				deck.format === "odp"
					? { ...(geometry === undefined ? {} : { geometry }), ...(shape.kind === "pic" && fill !== undefined ? { fill } : {}) }
					: {}

			if (!sameDigest(shape.props, kept)) {
				if (!whole) back.push(restoringProps({ slide: op.slide, id: shape.id }, clone(shape.props)))
				if (Object.keys(kept).length === 0) delete shape.props
				else shape.props = kept
			}
		}

		if (whole) {
			shape.formatReset = true

			if (shape.text !== undefined) shape.text = keptBody(shape.text)
		}

		const body = bodies.get(shape)

		if (body !== undefined) shape.text = body
	}

	node.revision++

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op }
}

function setSections(deck: Deck, op: OpOf<"slide"> & { kind: "setSections" }): ApplyResult<typeof op> {
	const listed = new Set(deck.slides)
	const seen = new Set<SlideRef>()

	for (const section of op.sections) {
		for (const ref of section.slides) {
			if (!listed.has(ref) || seen.has(ref)) return refused("malformed", "a section names a slide twice or one not in the deck")

			seen.add(ref)
		}
	}

	const back: DeckOp[] = [{ family: "slide", kind: "setSections", sections: clone(deck.sections) }]

	deck.sections = op.sections.map(section => ({ ...section, slides: [...section.slides] }))

	return { kind: "applied", inverse: { ops: back, bytes: 0 }, op }
}

// --- the Slide Master view: layouts ---

// The master's placeholders a new layout takes (PowerPoint's Insert Layout: the title and the footers), with the
// indices it gives them.
const NEW_LAYOUT_PLACEHOLDERS: readonly { readonly type: PlaceholderType; readonly idx?: number }[] = [{ type: "title" }, ...LAYOUT_FOOTERS]

// The part names an addLayout or duplicateLayout gave, by the op as applied (a redo gives them again while free).
const MADE_LAYOUT_PARTS = new WeakMap<object, string>()

// A paragraph with its source refs dropped (copied into another part, where those refs name nothing), the runs kept
// as the source held them only by reference left out.
function unsourced(paragraph: Paragraph): Paragraph {
	const { src: _src, ...rest } = paragraph

	return { ...clone(rest), runs: clone(paragraph.runs.filter(run => run.kind !== "opaque")) }
}

// A layout of `master` with the master's title and footer placeholders: each inherits its box and formatting from
// the master's (no xfrm, no properties of its own); the footers take the master's field text.
function newLayout(ref: SlideRef, part: string, master: SlideNode, name: string): SlideNode {
	const shapes: ShapeNode[] = []
	let id = 2

	for (const { type, idx } of NEW_LAYOUT_PLACEHOLDERS) {
		const source = master.shapes.find(shape => shape.ph?.type === type)

		if (source?.ph === undefined) continue

		const paragraphs = idx === undefined ? [] : (source.text?.paragraphs ?? []).map(unsourced)

		shapes.push({
			id,
			name: `${PLACEHOLDER_NAMES[type] ?? "Placeholder"} ${String(id - 1)}`,
			hidden: false,
			kind: "sp",
			ph: {
				type,
				idx: idx ?? 0,
				...(idx === undefined ? {} : { idxWritten: true as const }),
				...(source.ph.sz === undefined ? {} : { sz: source.ph.sz })
			},
			text: { bodyPr: {}, paragraphs: paragraphs.length === 0 ? [{ pPr: {}, runs: [] }] : paragraphs }
		})
		id++
	}

	return { ref, kind: "layout", part, name, parent: master.ref, showMasterShapes: true, hidden: false, shapes, comments: [], revision: 0 }
}

// Where a layout of `master` goes in deck.layouts (master by master): after `after`, else after the master's last,
// else before the first layout of a later master.
function layoutIndex(deck: Deck, master: SlideRef, after: SlideRef | undefined): number {
	if (after !== undefined) return deck.layouts.indexOf(after) + 1

	const last = deck.layouts.findLastIndex(ref => deck.nodes.get(ref)?.parent === master)

	if (last >= 0) return last + 1

	const later = new Set(deck.masters.slice(deck.masters.indexOf(master) + 1))
	const next = deck.layouts.findIndex(ref => {
		const parent = deck.nodes.get(ref)?.parent

		return parent !== undefined && later.has(parent)
	})

	return next < 0 ? deck.layouts.length : next
}

function layoutPart(context: SlideSourceReading, made: string | undefined, ref: SlideRef): string | Refused {
	if (made !== undefined && context.partFree?.(made, ref) === true) return made

	const reading = designReadingOf(context)

	return reading === undefined ? refused("unsupported", "new layout parts") : reading.newDesignPart("slideLayout")
}

function layoutName(name: string): string | Refused {
	const trimmed = name.trim()

	return trimmed === "" ? refused("invalidValue", "an empty layout name") : trimmed
}

function placedLayout<O extends Extract<SlideOp, { kind: "addLayout" | "duplicateLayout" }>>(
	deck: Deck,
	op: O,
	node: SlideNode,
	at: number,
	part: string
): ApplyResult<O> {
	deck.nodes.set(node.ref, node)
	deck.layouts = [...deck.layouts.slice(0, at), node.ref, ...deck.layouts.slice(at)]

	const applied = { ...op, ref: node.ref }

	MADE_LAYOUT_PARTS.set(applied, part)

	return {
		kind: "applied",
		inverse: { ops: [{ family: "slide", kind: "deleteLayout", layout: node.ref, undo: true }], bytes: 0 },
		op: applied
	}
}

function addLayout(deck: Deck, op: OpOf<"slide"> & { kind: "addLayout" }, context: SlideSourceReading): ApplyResult<typeof op> {
	if (deck.format !== "pptx") return refused("unsupported", "layouts in this format")

	const master = deck.nodes.get(op.master)

	if (master?.kind !== "master" || !deck.masters.includes(op.master)) return refused("notFound", `master ${String(op.master)}`)

	if (op.after !== undefined && (deck.nodes.get(op.after)?.parent !== op.master || !deck.layouts.includes(op.after)))
		return refused("notFound", `layout ${String(op.after)}`)

	const name = layoutName(op.name)

	if (isRefused(name)) return name

	const ref = freshRef(deck, op.ref, context)
	const part = layoutPart(context, MADE_LAYOUT_PARTS.get(op), ref)

	if (isRefused(part)) return part

	return placedLayout(deck, op, newLayout(ref, part, master, name), layoutIndex(deck, op.master, op.after), part)
}

// A copy of a layout right after it: the copy reads from its source's markup until written (as a duplicated slide).
function duplicateLayout(deck: Deck, op: OpOf<"slide"> & { kind: "duplicateLayout" }, context: SlideSourceReading): ApplyResult<typeof op> {
	if (deck.format !== "pptx") return refused("unsupported", "layouts in this format")

	const source = deck.nodes.get(op.layout)

	if (source?.kind !== "layout" || !deck.layouts.includes(op.layout) || source.parent === undefined)
		return refused("notFound", `layout ${String(op.layout)}`)

	const name = layoutName(op.name)

	if (isRefused(name)) return name

	const ref = freshRef(deck, op.ref, context)
	const part = layoutPart(context, MADE_LAYOUT_PARTS.get(op), ref)

	if (isRefused(part)) return part

	const copy = cloneSlide(source)

	copy.ref = ref
	copy.part = part
	copy.name = name
	copy.revision = 0

	const diagrams = holdDiagramCopies(deck, copy.shapes, context)

	if (diagrams !== undefined) return diagrams

	return placedLayout(deck, op, copy, deck.layouts.indexOf(op.layout) + 1, part)
}

function renameLayout(deck: Deck, op: OpOf<"slide"> & { kind: "renameLayout" }): ApplyResult<typeof op> {
	if (deck.format !== "pptx") return refused("unsupported", "layout names in this format")

	const node = deck.nodes.get(op.node)

	if (!((node?.kind === "layout" && deck.layouts.includes(op.node)) || (node?.kind === "master" && deck.masters.includes(op.node))))
		return refused("notFound", `layout ${String(op.node)}`)

	const back: DeckOp = { family: "slide", kind: "renameLayout", node: op.node, name: node.name ?? "" }
	const name = op.name.trim()

	if (name === "") delete node.name
	else node.name = name

	node.revision++

	return { kind: "applied", inverse: { ops: [back], bytes: 0 }, op }
}

// Whether any source ref in `value` is bound to another epoch than `epoch` (held across a save's rebase).
function staleSource(value: unknown, epoch: number): boolean {
	if (typeof value !== "object" || value === null || ArrayBuffer.isView(value)) return false
	if (Array.isArray(value)) return value.some(item => staleSource(item, epoch))

	for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
		if (key === "src" && typeof item === "object" && item !== null) {
			const src = item as { readonly format?: unknown; readonly epoch?: unknown }

			if (src.format === "pptx" && typeof src.epoch === "number" && src.epoch !== epoch) return true
		} else if (staleSource(item, epoch)) return true
	}

	return false
}

// A layout no slide follows, never a master's last (every master has a layout, ECMA-376 Part 1 §19.3.1.42) unless
// undoing the op that put it in. Every slide is parsed (the engine's prepare), so a slide on it is never missed.
function deleteLayout(deck: Deck, op: OpOf<"slide"> & { kind: "deleteLayout" }, context: SlideSourceReading): ApplyResult<typeof op> {
	if (deck.format !== "pptx") return refused("unsupported", "layouts in this format")

	const node = deck.nodes.get(op.layout)
	const at = deck.layouts.indexOf(op.layout)

	if (node?.kind !== "layout" || at < 0) return refused("notFound", `layout ${String(op.layout)}`)

	for (const ref of deck.slides) {
		const slide = deck.nodes.get(ref)

		if (slide === undefined) return refused("notFound", `slide ${String(ref)} is not parsed`)
		if (slide.parent === op.layout) return refused("locked", "a layout slides use")
	}

	if (op.undo !== true && !deck.layouts.some(ref => ref !== op.layout && deck.nodes.get(ref)?.parent === node.parent))
		return refused("locked", "a master's last layout")

	const removed = partRemoval(deck, op.layout, context.facts, context.partOf)
	const parts = context.rawParts(node, new Set([...removed, ...(context.leaving?.(node) ?? [])]))

	if (isRefused(parts)) return parts

	deck.nodes.delete(op.layout)
	deck.layouts = deck.layouts.filter(ref => ref !== op.layout)

	return {
		kind: "applied",
		inverse: {
			ops: [{ family: "slide", kind: "restoreLayout", layout: node, at, parts }],
			bytes: parts.reduce((sum, part) => sum + part.bytes.length + (part.rels?.length ?? 0), 0)
		},
		op
	}
}

// A deleted layout back: its typed state, bound to the package as it is now when its part is still there byte for
// byte, else read back from the parts its delete held (a save since dropped them; the next save writes them again).
function restoreLayout(deck: Deck, op: OpOf<"slide"> & { kind: "restoreLayout" }, context: SlideSourceReading): ApplyResult<typeof op> {
	const typed = cloneSlide(op.layout)
	const master = typed.parent === undefined ? undefined : deck.nodes.get(typed.parent)

	if (typed.kind !== "layout" || deck.nodes.has(typed.ref) || deck.layouts.includes(typed.ref))
		return refused("malformed", `layout ${String(typed.ref)} is in the deck`)
	if (master?.kind !== "master" || !deck.masters.includes(master.ref)) return refused("notFound", "the layout's master")

	let node = typed

	if (op.parts.length > 0) {
		if (sameRawParts(context.rawParts(typed, new Set(op.parts.map(part => part.name))), op.parts)) {
			if (context.epoch !== undefined) rebindEpoch(typed, context.epoch)

			context.restoredLive?.(typed.ref, op.parts)
		} else {
			const read = context.readLayout?.(typed.ref, op.parts) ?? refused("stale", "the deleted layout's part is gone")

			if (isRefused(read)) return read

			node = overlayNode(typed, read)
			node.part = read.part
		}
	} else if (context.epoch !== undefined && staleSource(typed, context.epoch)) {
		return refused("stale", "the deleted layout's source is gone")
	}

	deck.nodes.set(node.ref, node)
	deck.layouts = [
		...deck.layouts.slice(0, Math.min(op.at, deck.layouts.length)),
		node.ref,
		...deck.layouts.slice(Math.min(op.at, deck.layouts.length))
	]

	return { kind: "applied", inverse: { ops: [{ family: "slide", kind: "deleteLayout", layout: node.ref, undo: true }], bytes: 0 }, op }
}

function applyOne(deck: Deck, op: SlideOp, context: ApplyContext): ApplyResult<SlideOp> {
	if (deck.gate.length > 0) return refused("viewOnly", deck.gate.join(","))

	const source = reading(context)

	switch (op.kind) {
		case "add":
			return source === undefined ? refused("unsupported", "new parts") : add(deck, op, source)
		case "duplicate":
			return source === undefined ? refused("unsupported", "new parts") : duplicate(deck, op, source)
		case "delete":
			return source === undefined ? refused("unsupported", "the reference graph") : remove(deck, op, source)
		case "restore":
			return source === undefined ? refused("unsupported", "source markup cannot be read back here") : restore(deck, op, source)
		case "import":
			return source === undefined ? refused("unsupported", "slides of another deck") : importSlides(deck, op, source)
		case "move":
			return move(deck, op)
		case "hide":
			return hide(deck, op)
		case "setLayout":
			return gluedPlaceholders(deck, op.slide, context, () => setLayout(deck, op, context))
		case "reset":
			return gluedPlaceholders(deck, op.slide, context, () => reset(deck, op, context))
		case "setSections":
			return setSections(deck, op)
		case "addLayout":
			return source === undefined ? refused("unsupported", "new parts") : addLayout(deck, op, source)
		case "duplicateLayout":
			return source === undefined ? refused("unsupported", "new parts") : duplicateLayout(deck, op, source)
		case "renameLayout":
			return renameLayout(deck, op)
		case "deleteLayout":
			return source === undefined ? refused("unsupported", "the reference graph") : deleteLayout(deck, op, source)
		case "restoreLayout":
			return source === undefined ? refused("unsupported", "source markup cannot be read back here") : restoreLayout(deck, op, source)
		case "setHeaderFooter":
			return setHeaderFooter(deck, op, context)
	}
}

// The shapes `jumps` are on.
export function jumpTouches(jumps: readonly JumpRewrite[]): Touch[] {
	return jumps.map(({ site }) => ({
		kind: "shape",
		slide: site.shape.slide,
		shape: site.shape.id,
		dirt: site.kind === "shape" || site.cell !== undefined ? { kind: "node" } : { kind: "text" }
	}))
}

// What a slide op names. Shapes an op changes inside slides (reset, setLayout's re-numbered placeholders) are named
// by its inverse, which the history adds (engine: touches of the op as applied and of its inverse).
function slideTouches(op: SlideOp): readonly Touch[] {
	switch (op.kind) {
		case "add":
		case "duplicate":
			return [
				...(op.ref === undefined ? [] : [slideTouch(op.ref, { kind: "node" })]),
				presentation("customShows"),
				presentation("slideList"),
				presentation("sections")
			]
		case "delete":
			return [
				...op.slides.map(ref => slideTouch(ref, { kind: "node" })),
				presentation("slideList"),
				presentation("sections"),
				presentation("customShows")
			]
		case "restore":
			return op.slides
				.flatMap(entry => {
					const held = entry

					return [
						slideTouch(held.ref, { kind: "node" }),
						...(held.nodes ?? []).slice(1).map(node => slideTouch(node.ref, { kind: "node" })),
						...jumpTouches(held.jumps ?? [])
					]
				})
				.concat([presentation("slideList"), presentation("sections"), presentation("customShows")])
		case "import":
			return [
				...(op.refs ?? []).map(ref => slideTouch(ref, { kind: "node" })),
				...(IMPORT_NOTES.get(op) ?? []).flatMap(notes => applyNotes.touches(notes)),
				...importDesignTouches(op),
				presentation("slideList"),
				presentation("sections"),
				presentation("customShows")
			]
		case "move":
			return [presentation("slideList"), presentation("sections")]
		case "hide":
			return op.slides.map(ref => slideTouch(ref, { kind: "slidePart", part: "attributes" }))
		case "setLayout":
			return [slideTouch(op.slide, { kind: "node" })]
		case "reset":
		case "setSections":
			return op.kind === "reset" ? [] : [presentation("sections")]
		case "addLayout":
		case "duplicateLayout":
			return [...(op.ref === undefined ? [] : [slideTouch(op.ref, { kind: "node" })]), presentation("layoutList")]
		case "deleteLayout":
			return [slideTouch(op.layout, { kind: "node" }), presentation("layoutList")]
		case "restoreLayout":
			return [slideTouch(op.layout.ref, { kind: "node" }), presentation("layoutList")]
		case "renameLayout":
			return [slideTouch(op.node, { kind: "slidePart", part: "attributes" })]
		case "setHeaderFooter":
			// The placeholders it puts on, changes or takes off are named by its inverse.
			return []
	}
}

export const applySlide: ApplyFamily<SlideOp> = {
	apply: applyOne,
	touches: slideTouches
}
