import type * as Mupdf from "mupdf"
import {
	coveredWords,
	hiddenTerms,
	quadBounds,
	rectsOverlap,
	type RedactionRegion,
	type RedactRect
} from "../../../core/pdfedit/redactVerify"
import { popupsOf, referenceAnnotations, removeFromAnnots } from "../annotations/shared"
import { MAX_FIELD_DEPTH } from "../fields"
import { fieldOf } from "../fillSign/fields"
import { removeXfa } from "../fillSign/forms"
import { removeReference } from "../formDesign"
import type { MupdfModule } from "../protocol"
import { appearanceStreams, discardScratch, removeAlternates, removeShadings } from "./content"
import { RedactionIndex } from "./documentIndex"
import { pageText, structuredText, type PageText } from "./find"
import { isRedaction, markOf } from "./marks"
import { dropUnusedPatterns, pageDrawing, stripRedrawn } from "./redactedForms"
import { GONE, retagRedacted, retagUndrawn, termsNotSpelled } from "./redactedTags"
import { startFormsInitial } from "./inheritedState"
import { splitGlyphs } from "./singleGlyphs"
import { drawSoftMasks, redactSoftMasks } from "./softMasks"
import { stripObjectStructText, stripPageStructText } from "./structure"

// Applying a page's redaction marks (one journal operation). Text marks remove the text under their quads, image
// pixels under them, and drawings they fully cover; area and page marks remove every drawing they touch. Links and
// form fields over any mark go with their values; other annotations over a mark go when asked (the default). Text
// alternatives of redacted tagged content, thumbnails and alternate images go too, and a form's XFA packet, which may
// repeat anything the pages show. What is removed is emptied, not only taken off the page: a structure tree, a
// calculation order or resources other pages have too may still refer to it. The marks are consumed.

export interface ApplyRedactionOptions {
	// Remove annotations and comments over a mark (links and form fields over a mark always go).
	readonly removeAnnotations: boolean
}

export interface AppliedRedactions {
	// What was redacted on the page, for the verifier's manifest.
	readonly regions: readonly RedactionRegion[]
	// Pages that changed: the page, and pages showing another widget of a form field whose value was removed.
	readonly pages: readonly number[]
	// The words of the page's text the marks covered (coveredWords), for the verifier's manifest: without those a text
	// alternative keeps that describes none of the redacted content.
	readonly hidden: readonly string[]
}

function overlapsAny(rect: RedactRect, regions: readonly RedactionRegion[]): boolean {
	return regions.some(region => rectsOverlap(rect, region.rect))
}

// What a field holds of its value. A rich text value (RV) and a choice's selected indices (I) repeat /V.
const VALUE_KEYS: readonly string[] = ["V", "DV", "RV", "I"]

function dropValues(node: Mupdf.PDFObject): void {
	for (const key of VALUE_KEYS) if (!node.get(key).isNull()) node.delete(key)
}

// Removes a form field's value (in every field of its name, and up their parent chains), and the appearances and button
// states that still show it: those of all the field's widgets, and of the fields that inherited a value from a field above
// it. The tags of those widgets lose their text alternatives and let go of the appearances. Returns the pages of those
// widgets.
export function clearField(document: Mupdf.PDFDocument, widget: Mupdf.PDFObject, index: RedactionIndex): number[] {
	const pages = new Set<number>()
	const field = fieldOf(widget)
	const tagged = document.getTrailer().get("Root", "StructTreeRoot").isDictionary()
	// By object number.
	const widgets = new Set<number>()
	const appearances = new Set<number>()
	const undraw = (node: Mupdf.PDFObject): void => {
		const state = node.get("AS")
		const on = state.isName() && state.asName() !== "Off"

		if (!on && node.get("AP").isNull()) return
		if (on) node.put("AS", document.newName("Off"))
		if (tagged) {
			widgets.add(node.asIndirect())

			for (const stream of appearanceStreams(node)) appearances.add(stream.asIndirect())

			stripObjectStructText(document, node)
		}

		node.delete("AP")

		const page = node.get("P")
		const at = page.isIndirect() ? index.pages().get(page.asIndirect()) : undefined

		if (at !== undefined) pages.add(at)
	}
	// The widgets below a node whose value went. A named kid is a field of its own, showing that value only when it
	// inherited it; `own`: a nameless one is part of the field.
	const undrawBelow = (node: Mupdf.PDFObject, inherited: boolean, own: boolean, depth: number): void => {
		const kids = node.get("Kids")

		if (depth > MAX_FIELD_DEPTH) return
		if (!kids.isArray()) {
			undraw(node)

			return
		}

		kids.forEach(kid => {
			// A null entry answers no read.
			if (!kid.isDictionary()) return

			const part = own && kid.get("T").isNull()

			if (part) dropValues(kid)
			else if (!inherited || !kid.get("V").isNull()) return

			undrawBelow(kid, inherited, part, depth + 1)
		})
	}

	// Unless it was with another of its widgets.
	const terminals = index.cleared.has(field.asIndirect())
		? []
		: [field, ...index.sameNamed(field).filter(other => other.asIndirect() !== field.asIndirect())]

	for (const terminal of terminals) {
		let node = terminal

		if (terminal.isIndirect()) index.cleared.add(terminal.asIndirect())

		for (let depth = 0; depth < MAX_FIELD_DEPTH && node.isDictionary(); depth++) {
			const held = !node.get("V").isNull() || !node.get("DV").isNull()

			dropValues(node)

			if (depth === 0 || held) undrawBelow(node, held, depth === 0, 0)

			node = node.get("Parent")
		}
	}

	// A field may not list it.
	dropValues(widget)
	undraw(widget)

	if (widgets.size > 0) for (const element of retagUndrawn(document, index.tags, widgets, appearances)) index.undrawn.add(element)

	const form = document.getTrailer().get("Root", "AcroForm")

	if (form.isDictionary()) form.put("NeedAppearances", true)

	return [...pages]
}

// Removes the widget from its field's Kids or the form's Fields and from the calculation order, and a field left
// without widgets with it, to be emptied.
function detachWidget(document: Mupdf.PDFDocument, widget: Mupdf.PDFObject, index: RedactionIndex): void {
	const number = widget.asIndirect()
	const form = document.getTrailer().get("Root", "AcroForm")

	if (form.isDictionary() && number !== 0) removeReference(form.get("CO"), number)

	const remove = (list: Mupdf.PDFObject, target: number): boolean => {
		if (!list.isArray()) return false

		for (let at = 0; at < list.length; at++) {
			if (list.get(at).asIndirect() === target) {
				list.delete(at)

				return true
			}
		}

		return false
	}
	const parent = widget.get("Parent")

	if (parent.isDictionary() && remove(parent.get("Kids"), number)) {
		let left = false

		parent.get("Kids").forEach(kid => {
			if (kid.isDictionary()) left = true
		})

		if (!left) {
			detachWidget(document, parent, index)
			index.removed.push(parent)
		}

		return
	}

	if (form.isDictionary()) remove(form.get("Fields"), number)
}

// Annotations emptied whatever page lists them: a field goes with its value, and a mark is on the page it was applied to.
const OWN_PAGE_ONLY: ReadonlySet<string> = new Set(["Widget", "Redact"])

// Has an annotation taken off `page` emptied, and its popup; one another page lists as well is still shown there.
function discard(document: Mupdf.PDFDocument, page: Mupdf.PDFPage, object: Mupdf.PDFObject, index: RedactionIndex): void {
	const popup = object.get("Popup")

	stripObjectStructText(document, object)

	if (!OWN_PAGE_ONLY.has(object.get("Subtype").asName()) && index.isListedElsewhere(page.getObject(), object.asIndirect())) return

	if (popup.isDictionary() && popup.get("Subtype").asName() === "Popup") index.removed.push(popup)

	index.removed.push(object)
}

// Removes an annotation of the page's list with its popup and replies (and theirs). Returns the annotations removed.
export function removeAnnotationTree(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFPage,
	root: Mupdf.PDFAnnotation,
	index: RedactionIndex
): ReadonlySet<Mupdf.PDFAnnotation> {
	// A copy: deleting an annotation splices MuPDF's cached list.
	const annotations = [...page.getAnnotations()]
	const doomed = new Set<Mupdf.PDFAnnotation>()
	// Their object numbers. An annotation written inline in /Annots has none (0), so nothing refers to it.
	const numbers = new Set<number>()
	const doom = (annotation: Mupdf.PDFAnnotation): void => {
		const number = annotation.getObject().asIndirect()

		doomed.add(annotation)

		if (number !== 0) numbers.add(number)
	}

	doom(root)

	for (let grew = true; grew;) {
		grew = false

		for (const annotation of annotations) {
			if (doomed.has(annotation)) continue

			const object = annotation.getObject()
			const parent = object.get("Parent").asIndirect() || object.get("IRT").asIndirect()

			if (numbers.has(parent)) {
				doom(annotation)
				grew = true
			}
		}
	}

	// A popup its annotation does not name back stays listed.
	const popups = popupsOf(page, numbers)

	for (const annotation of annotations) if (doomed.has(annotation)) page.deleteAnnotation(annotation)

	removeFromAnnots(page, popups)

	for (const annotation of doomed) discard(document, page, annotation.getObject(), index)
	for (const popup of popups) index.removed.push(document.newIndirect(popup))

	return doomed
}

// Removes what lies over the marks before the content is redacted. Returns other pages that changed.
function removeOverlying(
	document: Mupdf.PDFDocument,
	page: Mupdf.PDFPage,
	regions: readonly RedactionRegion[],
	options: ApplyRedactionOptions,
	index: RedactionIndex
): number[] {
	const pages: number[] = []

	for (const link of page.getLinks()) {
		if (overlapsAny(link.getBounds(), regions)) page.deleteLink(link)
	}

	for (const widget of page.getWidgets()) {
		if (!overlapsAny(widget.getBounds(), regions)) continue

		const object = widget.getObject()

		pages.push(...clearField(document, object, index))
		detachWidget(document, object, index)
		page.deleteAnnotation(widget)
		discard(document, page, object, index)
	}

	if (options.removeAnnotations) {
		// Annotations already removed with an earlier one's replies.
		const removed = new Set<Mupdf.PDFAnnotation>()

		for (const annotation of [...page.getAnnotations()]) {
			// A removed annotation no longer answers getType.
			if (removed.has(annotation)) continue

			const type = annotation.getType()

			if (type === "Redact" || type === "Popup") continue
			if (!overlapsAny(annotation.getBounds(), regions)) continue

			for (const other of removeAnnotationTree(document, page, annotation, index)) removed.add(other)
		}
	}

	return pages
}

// The page's annotations with an object of their own, by its number.
function listedAnnotations(page: Mupdf.PDFObject): Map<number, Mupdf.PDFObject> {
	const listed = new Map<number, Mupdf.PDFObject>()

	page.get("Annots").forEach(entry => {
		if (entry.isIndirect() && entry.isDictionary()) listed.set(entry.asIndirect(), entry)
	})

	return listed
}

// The appearance streams of annotations, by object number.
function appearancesOf(annotations: Iterable<Mupdf.PDFObject>): Map<number, Mupdf.PDFObject> {
	const streams = new Map<number, Mupdf.PDFObject>()

	for (const annotation of annotations) for (const stream of appearanceStreams(annotation)) streams.set(stream.asIndirect(), stream)

	return streams
}

// The regions with text under them, or so close that a glyph may reach out of its quad into them. `text`: the page's, read
// again with what a clip hides and tags spell otherwise where that has none for a region.
function overText(page: Mupdf.PDFPage, regions: readonly RedactRect[], text: PageText): RedactRect[] {
	const found = overQuads(regions, text)

	return found.length === regions.length ? found : overQuads(regions, structuredText(page.toStructuredText("clip=no,ignore-actualtext")))
}

function overQuads(regions: readonly RedactRect[], { quads }: PageText): RedactRect[] {
	const boxes = quads.flatMap(quad => {
		if (quad === null) return []

		const [x0, y0, x1, y1] = quadBounds(quad)
		const margin = Math.max(x1 - x0, y1 - y0) / 2

		return [[x0 - margin, y0 - margin, x1 + margin, y1 + margin] as const]
	})

	return regions.filter(region => boxes.some(box => rectsOverlap(region, box)))
}

// Applies the marks on `pageIndex`. Returns the redacted regions and the pages that changed (none when the page has
// no marks). `shared`: the index of a redaction of many pages, which its owner has empty what was removed at the end.
export function applyPageRedactions(
	mupdf: MupdfModule,
	document: Mupdf.PDFDocument,
	pageIndex: number,
	options: ApplyRedactionOptions,
	shared?: RedactionIndex
): AppliedRedactions {
	const index = shared ?? new RedactionIndex(document)

	referenceAnnotations(document, pageIndex)

	const page = document.loadPage(pageIndex)
	const marks = page.getAnnotations().filter(isRedaction)

	if (marks.length === 0) {
		page.destroy()

		return { regions: [], pages: [], hidden: [] }
	}

	const regions: RedactionRegion[] = []
	const textMarks: Mupdf.PDFAnnotation[] = []
	const areaMarks: Mupdf.PDFAnnotation[] = []

	for (const annotation of marks) {
		const mark = markOf(page, pageIndex, annotation)

		if (mark.kind === "text") {
			textMarks.push(annotation)

			for (const quad of mark.quads) regions.push({ page: pageIndex, kind: "text", rect: quadBounds(quad) })
		} else {
			areaMarks.push(annotation)
			regions.push({ page: pageIndex, kind: mark.kind, rect: mark.rect })
		}
	}

	removeXfa(document)

	const text = pageText(page)
	const covered = coveredWords(
		text.text,
		text.quads.map(quad => quad !== null && overlapsAny(quadBounds(quad), regions))
	)
	const pageObject = page.getObject()
	const listed = listedAnnotations(pageObject)
	// Read before what is removed is emptied, and only where tags may refer to them.
	const appearances = document.getTrailer().get("Root", "StructTreeRoot").isDictionary()
		? appearancesOf(listed.values())
		: new Map<number, Mupdf.PDFObject>()
	const before = pageDrawing(pageObject)
	const emptyOriginals = index.originals.watch(pageObject)
	const others = removeOverlying(document, page, regions, options, index)

	// Pages showing another widget of a field that lost its appearances.
	for (const other of others) index.originals.changed(document.findPage(other))

	const { PDFPage } = mupdf
	const scratch: Mupdf.PDFObject[] = []
	const rects = regions.map(region => region.rect)
	const areas = regions.filter(region => region.kind !== "text").map(region => region.rect)
	const masks = drawSoftMasks(document, page, areas, scratch)
	// The text of a mask and of a hidden layer is not in the page's.
	const unread = masks.size > 0 || !document.getTrailer().get("Root", "OCProperties").isNull()

	splitGlyphs(document, page, unread ? rects : overText(page, rects, text), scratch)

	if (areaMarks.length > 0) {
		// MuPDF applies every Redact annotation of a page with one method, so the text marks sit this pass out
		// under another subtype.
		for (const mark of textMarks) mark.getObject().put("Subtype", document.newName("Square"))

		page.applyRedactions(true, PDFPage.REDACT_IMAGE_PIXELS, PDFPage.REDACT_LINE_ART_REMOVE_IF_TOUCHED, PDFPage.REDACT_TEXT_REMOVE)

		for (const mark of textMarks) mark.getObject().put("Subtype", document.newName("Redact"))
	}

	if (textMarks.length > 0) {
		page.applyRedactions(true, PDFPage.REDACT_IMAGE_PIXELS, PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED, PDFPage.REDACT_TEXT_REMOVE)
	}

	discardScratch(document, scratch)
	removeShadings(document, page, areas)
	redactSoftMasks(document, pageObject, masks)
	startFormsInitial(pageObject)

	const { mcids, redrawn } = stripRedrawn(document, pageObject, before)

	dropUnusedPatterns(document, pageObject)

	// What left the list: links and what MuPDF deletes itself (free text under a mark, the marks) are not empty yet.
	const left = listedAnnotations(pageObject)

	for (const number of left.keys()) listed.delete(number)
	for (const object of listed.values()) discard(document, page, object, index)

	if (appearances.size > 0) for (const number of appearancesOf(left.values()).keys()) appearances.delete(number)

	// Appearances the page no longer shows.
	for (const [number, stream] of appearances) {
		if (redrawn.has(number)) continue

		stripPageStructText(document, stream, "all")
		redrawn.set(number, GONE)
	}

	const owners = retagRedacted(document, index.tags, {
		page: pageObject.asIndirect(),
		mcids,
		removed: new Set(listed.keys()),
		redrawn
	})

	for (const element of index.undrawn) owners.add(element)

	const hidden = covered.length === 0 ? [] : termsNotSpelled(document, index.tags, owners, hiddenTerms(covered))

	removeAlternates(pageObject)
	emptyOriginals()

	if (shared === undefined) index.emptyAllRemoved()

	page.destroy()

	return {
		regions,
		pages: [...new Set([pageIndex, ...others])].sort((left, right) => left - right),
		hidden: hidden.map(term => term.text)
	}
}

// Applies the marks of every page that has some; one operation per page in a session, this loop for a batch.
export function applyAllRedactions(mupdf: MupdfModule, document: Mupdf.PDFDocument, options: ApplyRedactionOptions): AppliedRedactions {
	const regions: RedactionRegion[] = []
	const pages = new Set<number>()
	const hidden = new Set<string>()
	const index = new RedactionIndex(document)

	for (let page = 0; page < document.countPages(); page++) {
		const applied = applyPageRedactions(mupdf, document, page, options, index)

		regions.push(...applied.regions)

		for (const changed of applied.pages) pages.add(changed)
		for (const word of applied.hidden) hidden.add(word)
	}

	index.emptyAllRemoved()

	return { regions, pages: [...pages].sort((left, right) => left - right), hidden: [...hidden] }
}
