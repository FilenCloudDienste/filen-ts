import { readOdpTiming } from "../../anim/odf"
import { OdfNs, OdfStyleResolver, OdfStyleSheet } from "../../odf/index"
import { nextShapeId } from "../../presentation/ids"
import { masterOfSlide, textScaleOf, type DesignReading } from "../../presentation/edit/apply/design"
import { ContentScaler } from "../../presentation/edit/apply/designScale"
import type { MasterFooterReading } from "../../presentation/edit/apply/masterFooters"
import type { ComparingReading } from "../../presentation/edit/apply/table"
import type { SlideSourceReading } from "../../presentation/edit/apply/slide"
import type { ReferenceFacts } from "../../presentation/edit/integrity"
import {
	refused,
	type Deck,
	type OdpHeaderFooter,
	type Refused,
	type ShapeNode,
	type SlideNode,
	type SlideRef
} from "../../presentation/model"
import { XmlError, decodeUtf8, encodeUtf8, parseXml } from "../../xml/index"
import { concatBytes } from "../../xml/bytes"
import { Fragment, type OdpContext } from "../read/context"
import type { FooterFrames } from "../read/document"
import { fillOf } from "../read/fills"
import { readShapeElements, readShapes, type ShapeScope } from "../read/shapes"
import { masterMoveRefusal } from "./emit/design"
import { isBoxWritable } from "./proof"
import type { OdpWriteSource } from "./source"

// What the edit session reads an ODP deck's source through, for the apply families (ApplyContext and the slide
// family's SlideSourceReading): source markup an inverse holds as bytes, a held shape or page read back as the ODP
// reader reads it (into fragments the source keeps under "raw:" names, which the writer copies from), new shape ids
// and refs. A page is one "part" of its own here (content.xml holds them all): `/content.xml#<ref>`, so a delete
// plans per page and a refused save reverts only the steps of the pages it names. A page's notes are a part of their
// own the same way. ODF has no relationships: the reference graph is empty (jumps are found in the model).

const PAGE_TYPE = "application/vnd.oasis.opendocument.presentation-page"
const NO_FACTS: ReferenceFacts = { references: () => undefined, parts: () => [] }

// The model part of a page or notes page of content.xml.
export function odpPagePart(ref: SlideRef): string {
	return `/content.xml#${String(ref)}`
}

export interface OdpSessionRefs {
	// A slide reference never used in the session.
	next(): SlideRef
}

// Master page names design ops gave out in a session (each deck's), so two unsaved gallery masters never share one.
const DESIGN_NAMES = new WeakMap<Deck, Set<string>>()

// A master page name for a gallery theme: "Filen<n>", with no style, master page or resource of styles.xml named by it
// or starting with it and a separator, and not given out before in the session.
function newMasterName(deck: Deck, styles: Uint8Array | undefined): string {
	let given = DESIGN_NAMES.get(deck)

	if (given === undefined) {
		given = new Set()
		DESIGN_NAMES.set(deck, given)
	}

	const used = new Set<number>()

	if (styles !== undefined)
		for (const match of decodeUtf8(styles, 0, styles.length).matchAll(/="Filen(\d+)(?:[_"-])/gu)) used.add(Number(match[1]))

	let n = 1

	while (used.has(n) || given.has(`Filen${String(n)}`)) n++

	const name = `Filen${String(n)}`

	given.add(name)

	return name
}

// The footer frames of each master page readDesignMaster read, by the master's node.
const DESIGN_FOOTERS = new WeakMap<SlideNode, FooterFrames>()

// A master page a design op made (a styles document of its own: themes/odp.ts odpGalleryMaster), read as the reader
// reads styles.xml's: against a style sheet of the document's own styles and the deck's default styles, its shapes
// referring into the held document.
function readDesignMaster(source: OdpWriteSource, bytes: Uint8Array, ref: SlideRef): SlideNode | Refused {
	const parts = source.parts
	let document

	try {
		document = parseXml(bytes)
	} catch (error) {
		if (error instanceof XmlError) return refused("malformed", "a generated master page")

		throw error
	}

	const sheet = new OdfStyleSheet(document, undefined)

	for (const [family, style] of parts.sheet.defaults) if (!sheet.defaults.has(family)) sheet.defaults.set(family, style)

	const context = Object.create(parts.context) as OdpContext

	Object.defineProperty(context, "sheet", { value: sheet })
	Object.defineProperty(context, "resolver", { value: new OdfStyleResolver(sheet) })
	Object.defineProperty(context, "owned", { value: new Map() })

	const name = sheet.masterOrder[0]
	const page = name === undefined ? undefined : sheet.masterPages.get(name)

	if (name === undefined || page === undefined) return refused("malformed", "a generated styles document without its master page")

	const fragment = source.hold(document, "styles")
	let next = 1
	const scope: ShapeScope = {
		fragment,
		text: {},
		masterBoxes: new Map(),
		nextId: () => ++next,
		images: new Set(),
		charts: new Set(),
		clips: [],
		unread: 0,
		masterName: name
	}
	const shapes = readShapes(context, scope, page.node)
	const background =
		page.drawStyle === undefined
			? undefined
			: fillOf(context.resolver.resolve("drawing-page", page.drawStyle, "styles").properties("drawing-page"), sheet.drawResources)

	const elements = new Map<string, number>()

	for (const { src } of shapes) {
		const presentationClass = src?.format === "odp" ? fragment.attributes(src.node).get("presentation:class") : undefined

		if (src?.format === "odp" && presentationClass !== undefined) elements.set(presentationClass, src.node)
	}

	const master: SlideNode = {
		ref,
		kind: "master",
		part: "/styles.xml",
		src: fragment.src(page.node),
		name: page.displayName ?? name,
		...(background === undefined || background === "none" ? {} : { background: { kind: "fill" as const, fill: background } }),
		showMasterShapes: true,
		hidden: false,
		shapes,
		comments: [],
		revision: 0
	}

	DESIGN_FOOTERS.set(master, { context, fragment, elements, masterName: name })

	return master
}

// `holdsMedia`: false for a deck a flat document opened, whose saves hold no medium's stream (ApplyContext).
export function odpSourceReading(
	deck: Deck,
	source: OdpWriteSource,
	refs: OdpSessionRefs,
	holdsMedia = true
): SlideSourceReading & DesignReading & ComparingReading & MasterFooterReading {
	const parts = source.parts
	const content = parts.content
	// A held fragment: markup an inverse held, parsed under the content root (so it reads with content.xml's scope).
	// `keep`: held for the session (what is read goes into the deck), else read once and let go.
	const hold = (markup: Uint8Array, wrap: boolean, keep = true): Fragment | Refused => {
		let document

		try {
			document = parseXml(
				concatBytes([
					content.rootOpen,
					wrap ? encodeUtf8(`<draw:page xmlns:draw="${OdfNs.draw}">`) : new Uint8Array(0),
					markup,
					wrap ? encodeUtf8("</draw:page>") : new Uint8Array(0),
					content.rootClose
				])
			)
		} catch (error) {
			if (error instanceof XmlError) return refused("malformed", "held markup")

			throw error
		}

		return keep ? source.hold(document, "content", source.markupScale(markup)) : source.transient(document)
	}
	const shapesOf = (fragment: Fragment, container: number, fields: ShapeScope["text"]["fields"]): ShapeNode[] => {
		let next = 1
		const scope: ShapeScope = {
			fragment,
			text: fields === undefined ? {} : { fields },
			masterBoxes: new Map(),
			nextId: () => ++next,
			images: new Set(),
			charts: new Set(),
			clips: [],
			unread: 0
		}
		const nodes: number[] = []

		for (let child = fragment.document.firstChildElement(container); child >= 0; child = fragment.document.nextSiblingElement(child))
			nodes.push(child)

		const shapes = parts.tally.apart(() => readShapeElements(source.heldReading(), scope, nodes))

		parts.showUndrawn(shapes)

		return shapes
	}

	const shapeOf = (slide: SlideNode, raw: Uint8Array, keep: boolean): ShapeNode | Refused => {
		const fragment = hold(raw, true, keep)

		if (!(fragment instanceof Fragment)) return fragment

		const page = fragment.document.firstChildElement(fragment.document.documentElement())
		const shape = shapesOf(fragment, page, parts.declFields(settingsOf(slide.ref)))[0]

		return shape === undefined ? refused("malformed", "held shape markup") : shape
	}

	// A page an op made holds its own header and footer settings; a source page's (parsed or not, or restored) are its
	// head's.
	const settingsOf = (ref: SlideRef): OdpHeaderFooter | undefined => {
		const node = deck.nodes.get(ref)

		return node?.odpHeaderFooter ?? (node !== undefined && node.src === undefined ? undefined : parts.headerFooter(ref))
	}
	const footersOf = (slide: SlideNode, settings: OdpHeaderFooter | undefined): ShapeNode[] => {
		const ref = masterOfSlide(deck, slide)
		const master = ref === undefined ? undefined : deck.nodes.get(ref)

		if (master === undefined || settings === undefined) return []

		const made = DESIGN_FOOTERS.get(master)
		let next = nextShapeId(slide.shapes) - 1
		const footers = parts.masterFooters(master.ref, settings, () => ++next, made)

		// A size change since the last save moved and scaled a master of the file, not its source (one made here is made
		// again at the new size).
		if (made === undefined) {
			const scale = textScaleOf(deck)

			for (const footer of footers) {
				const frame = master.shapes.find(shape => shape.ph?.type === footer.ph?.type)

				if (frame?.xfrm !== undefined) footer.xfrm = { ...frame.xfrm }
				if (footer.text !== undefined && scale !== 1) footer.text = new ContentScaler(scale).body(footer.text)
			}
		}

		return footers
	}

	return {
		sourceBytes: src => source.sourceBytes(src),
		newShapeId: slide => nextShapeId(deck.nodes.get(slide)?.shapes ?? []),
		newSlideRef: () => refs.next(),
		holdsMedia,
		movable: shape => isBoxWritable(shape, src => source.fragmentOf(src)),
		readShape: (slide, raw) => shapeOf(slide, raw, true),
		compareShape: (slide, raw) => shapeOf(slide, raw, false),
		rawParts(slide) {
			const src = slide.src

			if (src === undefined) return []

			const bytes = source.pageMarkup(src) ?? source.sourceBytes(src)

			if (bytes instanceof Uint8Array) return [{ name: `/content.xml#${String(slide.ref)}`, contentType: PAGE_TYPE, bytes }]

			return bytes
		},
		readSlides(ref, held) {
			const part = held[0]

			if (part === undefined) return refused("malformed", "a restore without its page")

			const fragment = hold(part.bytes, false)

			if (!(fragment instanceof Fragment)) return fragment

			const document = fragment.document
			const page = document.firstChildElement(document.documentElement())
			const node: SlideNode = {
				ref,
				kind: "slide",
				part: odpPagePart(ref),
				src: fragment.src(page),
				showMasterShapes: true,
				hidden: false,
				shapes: shapesOf(fragment, page, parts.pageTextFields(fragment, page)),
				comments: [],
				revision: 0
			}
			const timing = readOdpTiming(fragment, page, node.shapes, parts.budgets.timing)

			if (timing !== undefined) node.timing = timing

			for (let child = document.firstChildElement(page); child >= 0; child = document.nextSiblingElement(child)) {
				if (fragment.name(child) !== "presentation:notes") continue

				const notesRef = refs.next()
				const notes: SlideNode = {
					ref: notesRef,
					kind: "notes",
					part: odpPagePart(notesRef),
					src: fragment.src(child),
					showMasterShapes: true,
					hidden: false,
					shapes: shapesOf(fragment, child, undefined),
					comments: [],
					revision: 0
				}

				node.notes = notes.ref

				return [node, notes]
			}

			return [node]
		},
		// A new page (an add or a duplicate) is a part of its own under a ref nothing else names.
		newPart: () => odpPagePart(refs.next()),
		headerFooterFrom(slide, neighbour) {
			const settings = settingsOf(neighbour)

			if (settings === undefined) return

			slide.odpHeaderFooter = settings
			slide.shapes.push(...footersOf(slide, settings))
		},
		masterFooters: slide => footersOf(slide, settingsOf(slide.ref)),
		facts: NO_FACTS,
		partOf: ref => deck.nodes.get(ref)?.part ?? (deck.slides.includes(ref) ? odpPagePart(ref) : undefined),
		// A gallery theme is a master page of styles.xml: only a master is held (ODP has no theme or layout parts; layouts
		// are synthesized per master and page layout).
		holdDesign(part, ref) {
			if (part.kind !== "slideMaster") return refused("unsupported", `an ODP deck's ${part.kind} part`)

			return readDesignMaster(source, part.bytes, ref ?? refs.next())
		},
		newDesignPart: kind => (kind === "slideMaster" ? newMasterName(deck, parts.stylesFragment?.document.bytes) : ""),
		stylesBytes: () => parts.stylesFragment?.document.bytes,
		masterMoveRefusal: deck => (parts.stylesFragment === undefined ? undefined : masterMoveRefusal(deck, parts.stylesFragment))
	}
}
