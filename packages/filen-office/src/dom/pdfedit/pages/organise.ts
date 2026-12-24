import type { Image, PDFDocument, PDFObject } from "mupdf"
import { deleteOrder, isIdentityOrder, isPermutation, movedPlaces, selectionPages } from "../../../core/pdfedit/pageOrder"
import { imageOrientation, orientationMatrix } from "../../../core/pdfwrite/images"
import { collectFields, type FieldRecord } from "../fields"
import {
	buttonGroup,
	holdsWidget,
	onStates,
	putButtonOption,
	setButtonKids,
	splitMergedWidget,
	type ButtonGroup,
	type FieldSlot
} from "../formDesign"
import type { MupdfModule } from "../protocol"
import { copyPages } from "./copy"
import { keepInheritance, NO_INHERITANCE, pageInheritance } from "./inherit"
import { at, catalog, deref, ensureArray, items, MAX_DEPTH, nameOf, numOf, pageAnnots, ref, shallowCopy } from "./objects"
import { copyAnnotation, copyDirect } from "./ownCopies"
import { collectRemoved, pruneReferences } from "./references"

// Page organisation on a live (journaled) document. Each function is one journal operation's worth of change: the
// caller wraps it in beginOperation/endOperation (abandonOperation when it throws) and reads the result to update its
// page list. Nothing here calls rearrangePages: it rewrites the catalog outside the journal (see references.ts).

export interface PageOpResult {
	// Per page of the result, the 0-based page it was before the operation, or -1 for a new page: the session keeps its
	// page ids and thumbnails across the change.
	readonly from: readonly number[]
	// Pages of the result (0-based) whose appearance changed.
	readonly touched: readonly number[]
	// The document carries accessibility tags (/MarkInfo /Marked and a structure tree): the "tags may be incomplete"
	// notice is due after deletes, inserts and duplicates.
	readonly tagged: boolean
}

export type PageOpRefusal = "lastPage" | "badOrder" | "badPages" | "badImage"

export class PageOpError extends Error {
	readonly reason: PageOpRefusal

	constructor(reason: PageOpRefusal) {
		super(`page operation refused: ${reason}`)
		this.name = "PageOpError"
		this.reason = reason
	}
}

// True for a tagged PDF: /MarkInfo /Marked true and a /StructTreeRoot.
export function isTaggedPdf(doc: PDFDocument): boolean {
	const root = catalog(doc)
	const marked = at(root, "MarkInfo", "Marked")

	return marked.isBoolean() && marked.asBoolean() && at(root, "StructTreeRoot").isDictionary()
}

function identityFrom(count: number): number[] {
	return Array.from({ length: count }, (_, index) => index)
}

// The /PageLabels number tree as key/label pairs, so a reorder (whose deletes and inserts shift MuPDF's label ranges)
// can put the ranges back where they were: labels belong to positions, not to pages.
function readLabels(doc: PDFDocument): PDFObject[] | null {
	const tree = at(catalog(doc), "PageLabels")

	if (!tree.isDictionary()) return null

	const pairs: PDFObject[] = []
	const walk = (node: PDFObject, depth: number): void => {
		if (depth > MAX_DEPTH) return

		for (const kid of items(ref(node, "Kids"))) walk(deref(kid), depth + 1)

		const nums = items(ref(node, "Nums"))

		for (const entry of nums) pairs.push(entry)
	}

	walk(tree, 0)

	return pairs
}

function writeLabels(doc: PDFDocument, pairs: readonly PDFObject[] | null): void {
	const root = catalog(doc)

	if (pairs === null) {
		root.delete("PageLabels")

		return
	}

	const nums = doc.newArray()

	for (const entry of pairs) nums.push(entry)

	const tree = doc.newDictionary()

	tree.put("Nums", nums)
	root.put("PageLabels", tree)
}

// Reorders the pages: `order` lists every old page index once, in the new order. Page objects move, so links,
// outlines, fields and tags (all pointing at page objects) follow their pages; page labels stay with positions. Only
// the pages outside the longest run left in order are read and moved: each move walks the page tree, and reading a page
// object of a scan opened by range fetches a block of it.
export function reorderPages(doc: PDFDocument, order: readonly number[]): PageOpResult {
	const count = doc.countPages()

	if (!isPermutation(order, count)) throw new PageOpError("badOrder")

	const tagged = isTaggedPdf(doc)

	if (isIdentityOrder(order)) return { from: identityFrom(count), touched: [], tagged }

	const labels = readLabels(doc)
	const moves = movedPlaces(order).map(place => {
		const from = order[place] ?? 0
		const page = doc.findPage(from)

		return { place, from, page, inheritance: pageInheritance(page) }
	})

	for (const from of moves.map(move => move.from).sort((a, b) => b - a)) doc.deletePage(from)

	// Ascending: every page before a place already stands there.
	for (const { place, page, inheritance } of moves) {
		doc.insertPage(place, page)
		keepInheritance(doc, page, inheritance)
	}

	writeLabels(doc, labels)

	return { from: [...order], touched: [], tagged }
}

// Rotates pages by a multiple of 90 degrees (positive: clockwise), on top of their current (possibly inherited)
// /Rotate.
export function rotatePages(doc: PDFDocument, pages: Iterable<number>, degrees: number): PageOpResult {
	const count = doc.countPages()
	const touched = selectionPages(count, pages)

	if (degrees % 90 !== 0) throw new PageOpError("badPages")

	for (const index of touched) {
		const page = deref(doc.findPage(index))
		const inherited = deref(page.getInheritable("Rotate"))
		const current = inherited.isNumber() ? inherited.asNumber() : 0
		const next = (((Math.round(current / 90) * 90 + degrees) % 360) + 360) % 360

		page.put("Rotate", next)
	}

	return { from: identityFrom(count), touched, tagged: isTaggedPdf(doc) }
}

// Deletes pages, then everything that pointed at them (references.ts). At least one page must stay.
export function deletePages(doc: PDFDocument, pages: Iterable<number>): PageOpResult {
	const count = doc.countPages()
	const doomed = selectionPages(count, pages)

	if (doomed.length === 0) return { from: identityFrom(count), touched: [], tagged: isTaggedPdf(doc) }
	if (doomed.length >= count) throw new PageOpError("lastPage")

	const removed = collectRemoved(doc, doomed)
	const groups = buttonGroups(doc, doomed)

	for (let index = doomed.length - 1; index >= 0; index--) doc.deletePage(doomed[index] ?? 0)

	pruneReferences(doc, removed)

	for (const { field, group } of groups) {
		const kids = items(ref(field, "Kids"))

		if (kids.length === 0 || kids.length === group.count) continue

		setButtonKids(
			doc,
			field,
			group,
			kids.map(widget => ({ widget, place: group.places.get(numOf(widget) ?? -1) ?? -1 })),
			option => option
		)
	}

	return { from: deleteOrder(count, doomed), touched: [], tagged: isTaggedPdf(doc) }
}

// The button fields with an /Opt that have widgets on `pages`, as they stand.
function buttonGroups(doc: PDFDocument, pages: readonly number[]): { readonly field: PDFObject; readonly group: ButtonGroup }[] {
	const groups: { readonly field: PDFObject; readonly group: ButtonGroup }[] = []
	const seen = new Set<number>()

	for (const page of pages) {
		for (const annot of pageAnnots(doc.findPage(page))) {
			const field = ref(annot, "Parent")
			const num = numOf(field)

			if (num === null || seen.has(num) || nameOf(ref(annot, "Subtype")) !== "Widget" || !ref(annot, "T").isNull()) continue

			seen.add(num)

			const group = buttonGroup(field)

			if (group !== null) groups.push({ field, group })
		}
	}

	return groups
}

const PAGE_COPY_SKIP = new Set(["Annots", "StructParents", "Parent", "B"])
const ANNOT_COPY_SKIP = new Set(["P", "Popup", "IRT", "Parent", "StructParent"])

// The field a widget copy joins: the /Parent of a widget without a name, or (a merged field and widget) a new field the
// original's field entries move into, put where the original stood. `records`: the form's fields by object number. A
// named widget the form's tree does not list joins its /Parent.
function widgetField(doc: PDFDocument, widget: PDFObject, records: () => ReadonlyMap<number, FieldRecord>): PDFObject {
	const dict = deref(widget)
	const parent = ref(dict, "Parent")

	if (ref(dict, "T").isNull() && !parent.isNull()) return parent

	const num = numOf(widget)
	const record = num === null ? undefined : records().get(num)

	if (record !== undefined) {
		// The list as it is now: earlier copies changed the form.
		const slot: FieldSlot = {
			listing: record.above === null ? at(catalog(doc), "AcroForm", "Fields") : at(record.above, "Kids"),
			index: record.index,
			above: record.above
		}

		if (holdsWidget(slot, widget)) return splitMergedWidget(doc, widget, slot)
	}

	return parent.isNull() ? splitMergedWidget(doc, widget, null) : parent
}

// Adds a copy of `widget` to the widgets of `field`; one of a button field with an /Opt gets the original's entry.
function joinField(doc: PDFDocument, field: PDFObject, widget: PDFObject, copy: PDFObject): void {
	const group = buttonGroup(field)
	const kids = ensureArray(doc, deref(field), "Kids")

	copy.put("Parent", field)
	kids.push(copy)

	if (group === null) return

	const option = group.options[group.places.get(numOf(widget) ?? -1) ?? -1]
	const exported = option === undefined ? null : deref(option)

	putButtonOption(doc, field, kids.length - 1, exported?.isString() === true ? exported.asString() : (onStates(widget)[0] ?? "Off"))
}

// A copy of a page as a new page object: content and resources shared, annotations copied with their appearances (form
// widgets join their field, so the copy shows and edits the same value), tags left out.
function copyPageObject(doc: PDFDocument, page: PDFObject, records: () => ReadonlyMap<number, FieldRecord>): PDFObject {
	const copy = doc.addObject(copyDirect(doc, shallowCopy(doc, page, PAGE_COPY_SKIP)))
	const streams = new Map<number, PDFObject>()
	const annots = doc.newArray()
	const copies = new Map<number, PDFObject>()
	const pairs: { readonly source: PDFObject; readonly copy: PDFObject }[] = []

	for (const annot of pageAnnots(page)) {
		const source = deref(annot)

		if (!source.isDictionary()) continue

		// A merged field/widget first gives its field keys to a new field, so the copy is a plain widget.
		const field = nameOf(ref(source, "Subtype")) === "Widget" ? widgetField(doc, annot, records) : null
		const made = doc.addObject(copyAnnotation(doc, source, ANNOT_COPY_SKIP, streams))

		made.put("P", copy)

		if (field !== null) joinField(doc, field, annot, made)

		const num = numOf(annot)

		if (num !== null) copies.set(num, made)

		pairs.push({ source, copy: made })
		annots.push(made)
	}

	for (const { source, copy: made } of pairs) {
		for (const key of ["Popup", "IRT"] as const) {
			const linked = numOf(ref(source, key))
			const target = linked === null ? undefined : copies.get(linked)

			if (target !== undefined) made.put(key, target)
		}

		if (nameOf(ref(source, "Subtype")) === "Popup") {
			const owner = numOf(ref(source, "Parent"))
			const target = owner === null ? undefined : copies.get(owner)

			if (target !== undefined) made.put("Parent", target)
		}
	}

	if (annots.length > 0) copy.put("Annots", annots)

	return copy
}

// Duplicates pages: each copy right after its original.
export function duplicatePages(doc: PDFDocument, pages: Iterable<number>): PageOpResult {
	const count = doc.countPages()
	const sources = selectionPages(count, pages)
	const from: number[] = []
	const touched: number[] = []
	let fields: Map<number, FieldRecord> | null = null
	const records = (): ReadonlyMap<number, FieldRecord> =>
		(fields ??= new Map(collectFields(doc).fields.flatMap(record => (record.num === null ? [] : [[record.num, record] as const]))))

	for (let index = sources.length - 1; index >= 0; index--) {
		const page = sources[index] ?? 0
		const original = doc.findPage(page)
		const copy = copyPageObject(doc, original, records)

		doc.insertPage(page + 1, copy)
		keepInheritance(doc, copy, pageInheritance(original))
	}

	const duplicated = new Set(sources)
	let added = 0

	for (let page = 0; page < count; page++) {
		from.push(page)

		if (duplicated.has(page)) {
			added++
			from.push(-1)
			touched.push(page + added)
		}
	}

	return { from, touched, tagged: isTaggedPdf(doc) }
}

// The size (points, as shown) of the page a new page joins: the one before `at`, or the first page.
function neighbourSize(doc: PDFDocument, at_: number): readonly [number, number] {
	const count = doc.countPages()

	if (count === 0) return [595.28, 841.89]

	const page = doc.loadPage(Math.max(0, Math.min(count - 1, at_ - 1)))
	const [x0, y0, x1, y1] = page.getBounds()

	page.destroy()

	return [Math.max(1, x1 - x0), Math.max(1, y1 - y0)]
}

function insertedResult(doc: PDFDocument, count: number, at_: number, added: number): PageOpResult {
	const from = identityFrom(count)
	const touched = Array.from({ length: added }, (_, offset) => at_ + offset)

	from.splice(at_, 0, ...touched.map(() => -1))

	return { from, touched, tagged: isTaggedPdf(doc) }
}

// Inserts a page made by addPage before page `at`, taking nothing from the /Pages node it joins.
function insertNewPage(doc: PDFDocument, at_: number, page: PDFObject): void {
	doc.insertPage(at_, page)
	keepInheritance(doc, page, NO_INHERITANCE)
}

// Inserts `count` blank pages before page `at` (0..pages), sized like the page before them (the first page at 0).
export function insertBlankPages(doc: PDFDocument, at_: number, count = 1): PageOpResult {
	const pages = doc.countPages()
	const start = Math.max(0, Math.min(pages, Math.trunc(at_)))
	const [width, height] = neighbourSize(doc, start)

	for (let offset = 0; offset < count; offset++) {
		insertNewPage(doc, start + offset, doc.addPage([0, 0, width, height], 0, doc.newDictionary(), ""))
	}

	return insertedResult(doc, pages, start, count)
}

// A JPEG, JP2 or raw JPEG 2000 codestream: addImage writes its file as it is (DCTDecode, JPXDecode).
function passesThrough(bytes: Uint8Array): boolean {
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return true
	if (bytes[0] === 0xff && bytes[1] === 0x4f && bytes[2] === 0xff && bytes[3] === 0x51) return true

	return bytes[0] === 0 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 0x0c && bytes[4] === 0x6a && bytes[5] === 0x50
}

// What inserting a picture adds to the document: its file, and for every other format the decoded samples, an alpha
// channel's worth included. addImage keeps those unfiltered in the document (a 160 KB flat PNG becomes a 27 MB
// stream) and an incremental save writes them as they are, so they count until the next save as well as against the
// insert: a small file of a huge, flat picture decodes to more than the heap holds. A file MuPDF cannot read counts as
// its size (insertImagePage refuses it).
export function insertedImageBytes(mupdf: MupdfModule, bytes: Uint8Array): number {
	if (passesThrough(bytes)) return bytes.length

	let image: Image

	try {
		image = new mupdf.Image(bytes)
	} catch {
		return bytes.length
	}

	try {
		const channelBytes = Math.ceil(image.getBitsPerComponent() / 8)

		return bytes.length + image.getWidth() * image.getHeight() * (image.getNumberOfComponents() + 1) * Math.max(1, channelBytes)
	} finally {
		image.destroy()
	}
}

// Inserts an image (bytes MuPDF can decode: JPEG, PNG, GIF, BMP, TIFF, JPEG 2000, JBIG2, PNM) as a new page before page
// `at`: the page is sized like its neighbour, turned to the image's orientation, the image fitted and centred. MuPDF and
// PDF readers draw the pixels as stored, so the page's matrix turns a photo upright and its file goes in as it is.
export function insertImagePage(mupdf: MupdfModule, doc: PDFDocument, bytes: Uint8Array, at_: number): PageOpResult {
	const pages = doc.countPages()
	const start = Math.max(0, Math.min(pages, Math.trunc(at_)))
	let image: Image

	try {
		image = new mupdf.Image(bytes)
	} catch {
		throw new PageOpError("badImage")
	}

	try {
		const orientation = imageOrientation(bytes)
		const turned = orientation >= 5
		const imageWidth = turned ? image.getHeight() : image.getWidth()
		const imageHeight = turned ? image.getWidth() : image.getHeight()

		if (imageWidth <= 0 || imageHeight <= 0) throw new PageOpError("badImage")

		const [neighbourWidth, neighbourHeight] = neighbourSize(doc, start)
		const landscape = imageWidth > imageHeight
		const width = landscape === neighbourWidth > neighbourHeight ? neighbourWidth : neighbourHeight
		const height = width === neighbourWidth ? neighbourHeight : neighbourWidth
		const scale = Math.min(width / imageWidth, height / imageHeight)
		const drawWidth = imageWidth * scale
		const drawHeight = imageHeight * scale
		const x = (width - drawWidth) / 2
		const y = (height - drawHeight) / 2
		const resources = doc.newDictionary()
		const xobjects = doc.newDictionary()

		xobjects.put("Im1", doc.addImage(image))
		resources.put("XObject", xobjects)

		// The matrix is y-down; the page and the image's own space are y-up.
		const [a, b, c, d, e, f] = orientationMatrix(orientation)
		const matrix = [
			drawWidth * a,
			-drawHeight * b,
			-drawWidth * c,
			drawHeight * d,
			x + drawWidth * (c + e),
			y + drawHeight * (1 - d - f)
		]
		const content = `q ${matrix.map(value => value.toFixed(4)).join(" ")} cm /Im1 Do Q`

		insertNewPage(doc, start, doc.addPage([0, 0, width, height], 0, resources, content))
	} finally {
		image.destroy()
	}

	return insertedResult(doc, pages, start, 1)
}

// Inserts pages of a second open document before page `at` through one graft map. Scripts and additional actions of
// the inserted pages are dropped, signed signature fields are drawn into their pages, form fields join this
// document's form (renamed when a name is taken), their bookmarks and layers join its own, and the inserted pages are
// untagged.
export function insertPagesFrom(doc: PDFDocument, source: PDFDocument, pages: readonly number[], at_: number): PageOpResult {
	const count = doc.countPages()
	const sourceCount = source.countPages()

	if (pages.length === 0 || pages.some(page => !Number.isInteger(page) || page < 0 || page >= sourceCount)) {
		throw new PageOpError("badPages")
	}

	const start = Math.max(0, Math.min(count, Math.trunc(at_)))

	copyPages(doc, source, pages, start, { scripts: "strip", outline: "merge" })

	return insertedResult(doc, count, start, pages.length)
}
