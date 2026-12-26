import { openOdp, type OdpParts } from "../read/document"
import type { TimeNode } from "../../anim/model"
import { readOdpTiming } from "../../anim/odf"
import { Fragment, type OdpContext } from "../read/context"
import { OdfStyleResolver, OdfStyleSheet, readContentPrologue, type StyleScope } from "../../odf/index"
import { pageFragment, type PageSpan } from "../read/scan"
import { cropToClip, readShapeElements, type ShapeScope } from "../read/shapes"
import {
	PresentationError,
	refused,
	type Action,
	type Deck,
	type Geometry,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type SlideRef,
	type SourceRef,
	type Xfrm
} from "../../presentation/model"
import { Namespaces, decodeUtf8, encodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { concatBytes } from "../../xml/bytes"
import { contentScaleOf, heldStyles, textScaleOf, whole } from "../../presentation/edit/apply/design"
import { sourcePictureSize } from "../../presentation/edit/apply/picture"
import { withDeclarations } from "../../presentation/edit/canonical"
import { isIssuedName } from "../../presentation/issuedNames"
import { markupScaleOf, noteMarkupScale } from "../../presentation/edit/markupScale"
import { RAW_PART_PREFIX } from "../../presentation/edit/ops"
import { digestOf, sameDigest } from "../../presentation/edit/changes"
import { cellsOf, forEachShape } from "../../presentation/shapes"
import { addSessionResources, missingSessionResources, odpMasterName } from "./emit/design"

// The source an ODP save writes from: the package the deck was read from, its pages in content order with their byte
// spans, each page parsed again on demand as the fragment its nodes' refs index into, and a pristine reading of any
// page (the reader's own, from the same bytes, never edited) that the writer compares the session's slides with.
// Also what the edit session reads source markup through for its inverses (sourceBytes).

// Held markup names are unique in the worker: refs into one source's held markup stay distinct from another's.
let heldNames = 0

// A page's element in its fragment (pageFragment parses the root's start tag, then the page): node 2, after the
// document and the root.
export const PAGE_NODE = 2

// Page fragments kept parsed at once (the touched pages of a save, the slides an inverse reads): the rest are parsed
// again when asked for.
const FRAGMENTS = 64

const HASH = 0x23
const QUOTE = 0x22

// A page of the file as a save wrote or copied it: the slide node and its notes node it was saved from, at the
// revisions that save read. The same nodes at the same revisions are the page as the file holds it; a node put back by
// an undo is another object, so it has no baseline.
export interface PageBaseline {
	readonly node: SlideNode
	readonly revision: number
	readonly notes: SlideNode | undefined
	readonly notesRevision: number
}

// A text body as a snapshot had it, with where each paragraph was read from.
export interface TextOutline {
	readonly text: ShapeNode["text"]
	readonly paragraphs: readonly (SourceRef | undefined)[]
}

// A shape as a snapshot had it: where it was read from, its text, its outline, its frame, the image it showed (imageOf), its
// click action, its table's cells row by row, and its members.
export interface ShapeOutline extends TextOutline {
	readonly id: number
	readonly src: SourceRef | undefined
	readonly outline: Geometry | undefined
	readonly frame: ShapeNode["frame"]
	readonly image: string | undefined
	readonly click: Action | undefined
	readonly cells: readonly (TextOutline & { readonly src: SourceRef | undefined })[]
	readonly children: readonly ShapeOutline[]
}

function textOutline(text: ShapeNode["text"]): TextOutline {
	return { text, paragraphs: text?.paragraphs.map(paragraph => paragraph.src) ?? [] }
}

// The image a picture shows: its part or the registry id of one an edit inserted.
export function imageOf({ kind, props }: ShapeNode): string | undefined {
	const fill = kind === "pic" ? props?.fill : undefined

	return fill === undefined || fill === "none" || fill.kind !== "picture" ? undefined : `${String(fill.inserted)} ${String(fill.part)}`
}

// A shape as it is now, but for its members.
export function ownOutlineOf(shape: ShapeNode): ShapeOutline {
	return {
		id: shape.id,
		src: shape.src,
		...textOutline(shape.text),
		outline: shape.kind === "sp" ? shape.props?.geometry : undefined,
		frame: shape.frame,
		image: imageOf(shape),
		click: shape.actions?.click,
		cells: cellsOf(shape).map(cell => ({ src: cell.src, ...textOutline(cell.text) })),
		children: []
	}
}

// The shapes a save writes, as they are now.
export function outlineOf(shapes: readonly ShapeNode[]): readonly ShapeOutline[] {
	return shapes.flatMap(shape =>
		shape.synthetic === true ? [] : [{ ...ownOutlineOf(shape), children: outlineOf(shape.children ?? []) }]
	)
}

// A time node as a snapshot had it: where it was read from and how many nodes it held (`node`: itself, a new one once
// edited).
export interface TimeOutline {
	readonly node: TimeNode
	readonly id: number
	readonly kind: TimeNode["kind"]
	readonly src: SourceRef | undefined
	readonly children: number
	readonly afterEffects: number
}

// The time nodes a save writes (timeNodes), as they are now.
export function timeOutlineOf(nodes: readonly TimeNode[]): readonly TimeOutline[] {
	return nodes.map(node => ({
		node,
		id: node.ctn.id,
		kind: node.kind,
		src: node.ctn.src,
		children: node.ctn.children.length,
		afterEffects: node.ctn.subTnLst?.length ?? 0
	}))
}

// A page's baseline with the markup, the background, the shapes and the timing the save wrote it (and its notes) from.
export interface SavedPage extends PageBaseline {
	readonly src: SourceRef
	readonly background: SlideNode["background"]
	readonly shapes: readonly ShapeOutline[]
	readonly notesShapes: readonly ShapeOutline[]
	readonly timing: readonly TimeOutline[]
}

export class OdpWriteSource {
	readonly parts: OdpParts
	private readonly fragments = new Map<number, Fragment>()
	// Markup an inverse held, read back (a deleted page restored after a rebase, a re-inserted shape): "raw:N".
	private readonly held = new Map<string, Fragment>()
	// The text scale each held fragment's markup is at (edit/markupScale.ts).
	private readonly heldScales = new WeakMap<Fragment, number>()
	// Automatic styles of content.xml a save took out once nothing referenced them (a deleted shape's), by name, as
	// markup: an undo can put back markup that names them, so the session keeps them across saves and a page written
	// with such markup gets them back.
	readonly retired = new Map<string, string>()
	// Of each retired style, the style it followed in office:automatic-styles (null: the first), where it goes back.
	readonly retiredAfter = new Map<string, string | null>()
	// The box the file had each presentation object at that a save moved, by page and shape (and whether it was marked
	// presentation:user-transformed there): moved back to it (an undo), it is marked as it was again.
	readonly placeholderBoxes = new Map<string, Xfrm>()
	// The mirror attributes a save first changed (draw:mirror-*, a picture's style:mirror), by page, shape and name, with
	// the value the file had (undefined: none): turned back to it (an undo), the source's own spelling is written again.
	readonly mirrorValues = new Map<string, string | undefined>()
	// Of an outline a save kept the markup of, by its digest, what that reads as on the box it was written with: ODF's
	// formulas give the text area and points of that box, the session keeps those of the box it was read with.
	private readonly outlines = new Map<string, Set<string>>()
	// The custom outlines saves of this source wrote new, by digest: never noted there, each is written again for its box.
	readonly newOutlines = new Set<string>()
	// Of each page, the nodes the save that made this file saved it from (rebase.ts sets them from the snapshot that
	// landed): a page edited since is one whose nodes moved past them. A first reading has none.
	readonly baselines = new Map<SlideRef, PageBaseline>()
	private heldContextCache:
		| { readonly size: number; readonly resources: number; readonly styles: Uint8Array | undefined; readonly context: OdpContext }
		| undefined
	private shadow:
		| {
				readonly lands: ReadonlyMap<string, SlideRef> | undefined
				readonly reading: Promise<{ readonly deck: Deck; readonly parts: OdpParts }>
		  }
		| undefined

	constructor(parts: OdpParts) {
		this.parts = parts
	}

	get epoch(): number {
		return this.parts.epoch
	}

	// A second reading of the same bytes, never edited: what each page said before the session's edits, its jumps to the
	// deck's slides by the page names they hold (`lands`, the source's pages when not given).
	private pristineReading(lands?: ReadonlyMap<string, SlideRef>): Promise<{ readonly deck: Deck; readonly parts: OdpParts }> {
		if (this.shadow !== undefined && this.shadow.lands === lands) return this.shadow.reading

		const { odf, epoch, budgets, context } = this.parts
		const reading = openOdp(odf.archive.source, { epoch, budgets }).then(opened => {
			if (opened.kind !== "opened") throw new PresentationError(opened.reason, opened.detail ?? "the source reads differently now")

			const pageNamed = (name: string): SlideRef | undefined => (lands === undefined ? context.pageNamed(name) : lands.get(name))

			Object.defineProperty(opened.parts.context, "pageNamed", { value: pageNamed })

			return opened
		})

		this.shadow = { lands, reading }
		reading.catch(() => {
			if (this.shadow?.reading === reading) this.shadow = undefined
		})

		return reading
	}

	// The package's pages in content order, by the refs the deck names them with.
	async pages(): Promise<readonly SlideRef[]> {
		return this.parts.pageRefs()
	}

	// The span starting at a byte offset of content.xml (a fragment offset of a SourceRef).
	spanAt(offset: number): PageSpan | undefined {
		const pages = this.parts.content.pages
		let low = 0
		let high = pages.length - 1

		while (low <= high) {
			const middle = (low + high) >>> 1
			const span = pages[middle] as PageSpan

			if (span.start === offset) return span
			if (span.start < offset) low = middle + 1
			else high = middle - 1
		}

		return undefined
	}

	// A page parsed as the fragment its nodes' refs index into (the reader's pageFragment, so node indexes agree).
	fragment(span: PageSpan): Fragment {
		const held = this.fragments.get(span.start)

		if (held !== undefined) return held

		const document = pageFragment(this.parts.content, span)
		const fragment = new Fragment(
			document,
			new Namespaces(document, { lenient: true }),
			"content.xml",
			span.start,
			"content",
			this.parts.epoch
		)

		if (this.fragments.size >= FRAGMENTS) this.fragments.delete(this.fragments.keys().next().value as number)

		this.fragments.set(span.start, fragment)

		return fragment
	}

	// The context held markup is read with: the deck's, its automatic styles grown by the retired ones, its drawing
	// resources by the session's (what a save writes for markup naming them), and its styles.xml the one an undo put back
	// (apply/design.ts heldStyles: what the save writes, and what a page held from that file means).
	heldContext(): OdpContext {
		const parts = this.parts
		const styles = heldStyles(parts.deck)
		const resources = missingSessionResources(parts.deck, parts.sheet)
		const held = this.heldContextCache

		if (this.retired.size === 0 && resources === 0 && styles === undefined) return parts.context
		if (held?.size === this.retired.size && held.resources === resources && held.styles === styles) return held.context

		const content = parts.content.bytes
		const prologue = readContentPrologue(content)
		const head = content.subarray(0, prologue.bodyStart)
		const marker = encodeUtf8(`<office:automatic-styles>${[...this.retired.values()].join("")}</office:automatic-styles>`)
		const sheet = new OdfStyleSheet(
			styles === undefined ? parts.sheet.stylesDocument : parseXml(styles),
			readContentPrologue(concatBytes([head, marker, encodeUtf8("<office:body/>"), parts.content.rootClose]))
		)

		addSessionResources(parts.deck, sheet)

		// The deck's context in all but its styles (pages, package facts, tallies).
		const context = Object.create(parts.context) as OdpContext

		Object.defineProperty(context, "sheet", { value: sheet })
		Object.defineProperty(context, "resolver", { value: new OdfStyleResolver(sheet) })
		Object.defineProperty(context, "owned", { value: new Map() })
		Object.defineProperty(context, "styleless", { value: new Map() })
		Object.defineProperty(context, "builtins", { value: new Map() })
		this.heldContextCache = { size: this.retired.size, resources, styles, context }

		return context
	}

	// heldContext for reading held shapes: a picture whose image a save has let go of since reads as the picture it was.
	// `lands` (pristine) in place of the package's page names.
	heldReading(lands?: ReadonlyMap<string, SlideRef>): OdpContext {
		const context = this.heldContext()
		const { deck } = this.parts
		const reading = Object.create(context) as OdpContext

		Object.defineProperty(reading, "hasPart", { value: (part: string) => context.hasPart(part) || isIssuedName(deck, part) })
		if (lands !== undefined) Object.defineProperty(reading, "pageNamed", { value: (name: string) => lands.get(name) })

		return reading
	}

	// Held markup as a fragment of its own (refs into it name "raw:N"; it is never stale: the inverse holds its bytes).
	// `scope`: the stream whose styles it names (a master page a design op made names styles.xml's); `scale`: the text
	// scale the markup is at (scaleOf).
	hold(document: XmlDocument, scope: StyleScope = "content", scale = this.baseScale()): Fragment {
		const name = `${RAW_PART_PREFIX}${String(++heldNames)}`
		const fragment = new Fragment(document, new Namespaces(document, { lenient: true }), name, -1, scope, this.parts.epoch)

		this.held.set(name, fragment)
		this.heldScales.set(fragment, scale)

		return fragment
	}

	// The text scale the content was at in the file this source reads.
	private baseScale(): number {
		const { deck } = this.parts

		return contentScaleOf(deck) / textScaleOf(deck)
	}

	// The text scale the content was at when the markup of `fragment` was a page of the file.
	scaleOf(fragment: Fragment | undefined): number {
		return (fragment === undefined ? undefined : this.heldScales.get(fragment)) ?? this.baseScale()
	}

	// The text scale of markup an inverse holds; markup from elsewhere (a clipboard) is taken for the file's.
	markupScale(markup: Uint8Array): number {
		const known = markupScaleOf(markup) ?? this.baseScale()

		noteMarkupScale(markup, known)

		return known
	}

	// The text scale the content took since the markup of `fragment` was a page of the file.
	textScale(fragment: Fragment | undefined): number {
		const { deck } = this.parts
		const held = fragment === undefined ? undefined : this.heldScales.get(fragment)

		return held === undefined ? textScaleOf(deck) : whole(contentScaleOf(deck) / held)
	}

	// Markup read once to compare (an inverse checking a shape against its source): a fragment of its own that no ref
	// reaches, so it goes once the read does.
	transient(document: XmlDocument, scope: StyleScope = "content"): Fragment {
		return new Fragment(
			document,
			new Namespaces(document, { lenient: true }),
			`${RAW_PART_PREFIX}${String(++heldNames)}`,
			-1,
			scope,
			this.parts.epoch
		)
	}

	// How many fragments of held markup the source keeps.
	get heldCount(): number {
		return this.held.size
	}

	// Held markup another source of the same deck kept (the one before a rebase): its refs still read.
	adoptHeld(from: OdpWriteSource): void {
		for (const [name, fragment] of from.held) {
			if (this.held.has(name)) continue

			this.held.set(name, fragment)
			this.heldScales.set(fragment, from.scaleOf(fragment))
		}
	}

	// The notes of the source saved before.
	adoptOutlines(from: OdpWriteSource): void {
		for (const [wrote, read] of from.outlines) this.outlines.set(wrote, read)
	}

	// The outline a save of `from` wrote a shape with, and what its file reads there.
	noteOutline(wrote: Geometry | undefined, read: Geometry | undefined, from: OdpWriteSource): void {
		if (wrote?.kind !== "custom" || read?.kind !== "custom" || sameDigest(wrote, read)) return

		const key = digestOf(wrote)

		if (from.newOutlines.has(key)) return

		const known = this.outlines.get(key)

		if (known === undefined) this.outlines.set(key, new Set([digestOf(read)]))
		else known.add(digestOf(read))
	}

	// Whether markup reading as `read` is what a save kept for `outline`.
	holdsOutline(outline: Geometry | undefined, read: Geometry | undefined): boolean {
		if (this.outlines.size === 0 || outline?.kind !== "custom" || read?.kind !== "custom") return false

		return this.outlines.get(digestOf(outline))?.has(digestOf(read)) === true
	}

	// The fragment a source ref indexes into (a page of content.xml, styles.xml whole, or held markup), or undefined.
	fragmentOf(src: SourceRef): Fragment | undefined {
		if (src.format !== "odp") return undefined

		const held = this.held.get(src.part)

		if (held !== undefined) return held
		if (src.epoch !== this.parts.epoch) return undefined
		if (src.part === "styles.xml") return this.parts.stylesFragment

		const span = this.spanAt(src.fragment)

		return span === undefined ? undefined : this.fragment(span)
	}

	// A held page read as the reader reads its shapes (the pristine side of a page an undo restored). `lands` as for
	// pristine; `fields`: the field texts of the page a held shape is on (its markup is held without the page's).
	readHeld(
		fragment: Fragment,
		lands?: ReadonlyMap<string, SlideRef>,
		fields?: ShapeScope["text"]["fields"]
	): { readonly slide: SlideNode; readonly notes: SlideNode | undefined } {
		const document = fragment.document
		const page = document.firstChildElement(document.documentElement())
		const read = (container: number, kind: "slide" | "notes"): SlideNode => {
			let next = 1
			const scope: ShapeScope = {
				fragment,
				text: kind === "slide" ? { fields: { ...fields, ...this.parts.pageTextFields(fragment, container) } } : {},
				masterBoxes: new Map(),
				nextId: () => ++next,
				images: new Set(),
				charts: new Set(),
				clips: [],
				unread: 0
			}
			const nodes: number[] = []

			for (let child = document.firstChildElement(container); child >= 0; child = document.nextSiblingElement(child))
				nodes.push(child)

			const shapes = this.parts.tally.apart(() => readShapeElements(this.heldReading(lands), scope, nodes))

			this.parts.showUndrawn(shapes)

			forEachShape(shapes, shape => {
				gluedAsWritten(shape, fragment)
			})

			// A crop whose image's size the session read before (a crop edited): compared with the model's as the reader's.
			for (const clip of scope.clips) cropToClip(clip, sourcePictureSize(this.parts.deck, clip.part))

			return {
				ref: -1 as SlideRef,
				kind,
				part: "/content.xml",
				src: fragment.src(container),
				name: fragment.attributes(container).get("draw:name") ?? "",
				showMasterShapes: true,
				hidden: false,
				shapes,
				comments: [],
				revision: 0
			}
		}
		let notes: SlideNode | undefined

		for (let child = document.firstChildElement(page); child >= 0; child = document.nextSiblingElement(child))
			if (fragment.name(child) === "presentation:notes") notes = read(child, "notes")

		return { slide: read(page, "slide"), notes }
	}

	// A held page (an undo put back after a save took it out) as the reader reads it, page fields and all: what the
	// writer compares the restored slide with. `lands` as for pristine.
	readHeldPage(
		fragment: Fragment,
		lands: ReadonlyMap<string, SlideRef>
	): { readonly slide: SlideNode; readonly notes: SlideNode | undefined } {
		const held = this.readHeld(fragment, lands)
		const document = fragment.document
		const page = document.firstChildElement(document.documentElement())
		const attributes = fragment.attributes(page)
		// The page's styles may be ones a save retired (the deleted page's own): read with them.
		const context = this.heldContext()
		const style = this.parts.pageStyle(attributes.get("draw:style-name"), "content", context).attributes
		const { background, transition } = this.parts.pageFields(fragment, page, context)
		const timing = readOdpTiming(fragment, page, held.slide.shapes, this.parts.budgets.timing)
		const parent = this.layoutOf(
			attributes.get("draw:master-page-name") ?? "",
			attributes.get("presentation:presentation-page-layout-name")
		)
		const { background: _background, transition: _transition, timing: _timing, parent: _parent, ...base } = held.slide
		const slide: SlideNode = {
			...base,
			name: attributes.get("draw:name") ?? "",
			hidden: style.get("presentation:visibility") === "hidden",
			showMasterShapes: style.get("presentation:background-objects-visible") !== "false",
			...(parent === undefined ? {} : { parent }),
			...(background === undefined ? {} : { background }),
			...(transition === undefined ? {} : { transition }),
			...(timing === undefined ? {} : { timing })
		}

		return { slide, notes: held.notes }
	}

	// The deck's layout for a page naming a master page and a presentation page layout; none for a master page the deck
	// has not (a theme undone since the markup was written): the page is then written with its slide's.
	private layoutOf(master: string, pageLayout: string | undefined): SlideRef | undefined {
		const { deck, stylesFragment } = this.parts
		const masterRef = deck.masters.find(ref => (odpMasterName(deck, ref, stylesFragment) ?? "") === master)

		return deck.layouts.find(ref => {
			const layout = deck.nodes.get(ref)

			return layout !== undefined && layout.parent === masterRef && (layout.layoutType ?? "") === (pageLayout ?? "")
		})
	}

	// A page as the reader reads it from the source, untouched by edits (its notes with it, under the reading's refs).
	// `lands`: the slide a jump copied as it is lands on, by the page name it holds (-1: no slide any more);
	// the source's page when not given.
	async pristine(
		ref: SlideRef,
		lands?: ReadonlyMap<string, SlideRef>
	): Promise<{ readonly slide: SlideNode; readonly notes: SlideNode | undefined } | undefined> {
		const index = (await this.pages()).indexOf(ref)

		if (index < 0) return undefined

		const reading = await this.pristineReading(lands)
		const shadowRef = reading.deck.slides[index]

		if (shadowRef === undefined) return undefined

		const slide = await reading.parts.slide(shadowRef)
		const notes = slide.notes === undefined ? undefined : reading.deck.nodes.get(slide.notes)
		// The second reading numbers its layouts itself.
		const { parent: _parent, ...page } = slide
		const parent = this.parts.pageLayout(ref)

		return { slide: { ...page, ...(parent === undefined ? {} : { parent }) }, notes }
	}

	// The source pages that link to any of `targets` by name ("#name" in an xlink:href, §19.910): what a delete of
	// those pages parses, and what a save that writes them under other names writes, so their jumps are rewritten. Found by
	// one byte search of each page's span, no parse.
	async linkingTo(targets: readonly SlideRef[], deck: Deck): Promise<SlideRef[]> {
		const names = new Set(
			targets
				// (A page the file names by another name than the deck: the copy that has it was deleted.)
				.flatMap(ref => [this.parts.pageName(ref), deck.nodes.get(ref)?.name])
				.filter((name): name is string => name !== undefined && name !== "")
				// As it is, percent-encoded whole, or as a save writes it (only its percent signs encoded).
				.flatMap(name => [name, encodeURIComponent(name), name.replace(/%/gu, "%25")])
				.map(name => escapeAttribute(name))
		)

		if (names.size === 0) return []

		const out: SlideRef[] = []
		const deleted = new Set(targets)
		const pages = await this.pages()
		const bytes = this.parts.content.bytes

		for (const [index, ref] of pages.entries()) {
			const span = this.parts.content.pages[index]

			if (span !== undefined && !deleted.has(ref) && namesOne(bytes.subarray(span.start, span.end), names)) out.push(ref)
		}

		return out
	}

	// A page's markup as content.xml has it, without a parse: the bytes between the root's tags that pageFragment reads
	// (with the declarations a scan injected), so held under the root they read with the same node indexes, and written
	// back they are the file's own. Undefined for a ref that is not a page of this source.
	pageMarkup(src: SourceRef): Uint8Array | undefined {
		if (src.format !== "odp" || src.part !== "content.xml" || src.epoch !== this.parts.epoch || src.node !== PAGE_NODE) return undefined

		const span = this.spanAt(src.fragment)

		if (span === undefined) return undefined

		const bytes = this.parts.content.bytes
		const markup =
			span.inject === undefined
				? bytes.slice(span.start, span.end)
				: concatBytes([bytes.subarray(span.start, span.insertAt), span.inject, bytes.subarray(span.insertAt, span.end)])

		noteMarkupScale(markup, this.baseScale())

		return markup
	}

	// The markup a source ref names, with the namespace declarations it needs to be read on its own (an inverse holds
	// it as bytes, so it survives a rebase).
	sourceBytes(src: SourceRef): Uint8Array | Refused {
		if (src.format !== "odp") return refused("unsupported", `${src.format} source in an ODP deck`)
		if (src.epoch !== this.parts.epoch && !this.held.has(src.part)) return refused("stale", src.part)

		const fragment = this.fragmentOf(src)

		if (fragment === undefined) return refused("notFound", `${src.part} at ${String(src.fragment)}`)

		const document = fragment.document

		if (src.node <= 0 || src.node >= document.count) return refused("notFound", src.part)

		const markup = withDeclarations(document, src.node)

		noteMarkupScale(markup, this.scaleOf(fragment))

		return markup
	}
}

// The ends of a connector of held markup its element glues: to no shape there is (the ids they name are the page's), so
// they are written as the slide has them, also where it has them glued to nothing.
function gluedAsWritten(shape: ShapeNode, fragment: Fragment): void {
	if (shape.kind !== "cxnSp" || shape.src?.format !== "odp") return

	const attributes = fragment.attributes(shape.src.node)

	for (const end of ["start", "end"] as const)
		if (attributes.has(`draw:${end}-shape`)) shape.connection = { ...shape.connection, [end]: { id: NO_SHAPE, idx: 0 } }
}

const NO_SHAPE = -1

// Whether an attribute of a page's bytes is "#" and one of `names`.
function namesOne(page: Uint8Array, names: ReadonlySet<string>): boolean {
	for (let at = page.indexOf(HASH); at >= 0; at = page.indexOf(HASH, at + 1)) {
		if (page[at - 1] !== QUOTE) continue

		const end = page.indexOf(QUOTE, at + 1)

		if (end >= 0 && names.has(decodeUtf8(page, at + 1, end))) return true
	}

	return false
}

// One source per reading of a deck (the engine's session and the writer share it; a rebase makes a new one).
const sources = new WeakMap<OdpParts, OdpWriteSource>()

export function odpWriteSource(parts: OdpParts): OdpWriteSource {
	let source = sources.get(parts)

	if (source === undefined) {
		source = new OdpWriteSource(parts)
		sources.set(parts, source)
	}

	return source
}
