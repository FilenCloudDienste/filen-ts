import type { Link, PDFAnnotation, PDFDocument, PDFObject, PDFPage } from "mupdf"
import { classifyLink } from "@filen/shared/linkPolicy"
import {
	attachmentDisplayName,
	type PdfAnnotationRef,
	type PdfAttachmentInfo,
	type PdfLinkDestination,
	type PdfLinkInfo,
	type PdfLinkTarget,
	type PdfRect
} from "../../../core/pdfedit/annotations"
import { invertMatrix, transformPoint, type PdfMatrix } from "../../../core/pdfedit/matrix"
import { at, deref } from "../fields"
import { OutlineEditError, outlineItemDest, pageDest } from "../pages/outline"
import {
	annotationId,
	checkRect,
	FLAG_LOCKED,
	FLAG_READ_ONLY,
	loadPage,
	PdfAnnotationError,
	rectOf,
	removeFromAnnots,
	requireAnnotation
} from "./shared"
import type { PdfCreated } from "./create"

// Links and attachments. Reading follows nothing; attachments are only ever handed out as bytes for a download. Links
// are made, changed and removed through the page's /Annots: MuPDF's own link calls neither transform a changed rect
// into user space nor drop a deleted link from /Annots.

// The longest URL a link takes (UTF-16 code units).
export const PDF_LINK_URI_MAX = 32_768

// How far apart (points) a link's rect and MuPDF's bounds of it may be and still be the same link.
const SAME_RECT = 0.01

interface LinkEntry {
	readonly id: number
	readonly object: PDFObject
}

// The page's link annotations in /Annots order (MuPDF's links keep it, skipping those it cannot read).
function linkEntries(page: PDFPage): LinkEntry[] {
	const annots = page.getObject().get("Annots")
	const out: LinkEntry[] = []

	if (!annots.isArray()) return out

	for (let index = 0; index < annots.length; index++) {
		const entry = annots.get(index)

		if (!entry.isIndirect()) continue

		const object = entry.resolve()

		// A reference to a missing object.
		if (!object.isDictionary()) continue

		const subtype = object.get("Subtype")

		if (subtype.isName() && subtype.asName() === "Link") out.push({ id: entry.asIndirect(), object })
	}

	return out
}

function transform(page: PDFPage): PdfMatrix {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = page.getTransform()

	return [a, b, c, d, e, f]
}

function mapRect(matrix: PdfMatrix, rect: readonly [number, number, number, number]): PdfRect {
	const corners = [
		transformPoint(matrix, rect[0], rect[1]),
		transformPoint(matrix, rect[2], rect[1]),
		transformPoint(matrix, rect[0], rect[3]),
		transformPoint(matrix, rect[2], rect[3])
	]
	const xs = corners.map(point => point[0])
	const ys = corners.map(point => point[1])

	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

// A link's /Rect in page space, null when it is not four numbers.
function pageRectOf(matrix: PdfMatrix, object: PDFObject): PdfRect | null {
	const rect = object.get("Rect")

	if (!rect.isArray() || rect.length !== 4) return null

	const values: number[] = []

	for (let index = 0; index < 4; index++) {
		const value = rect.get(index)

		if (!value.isNumber() || !Number.isFinite(value.asNumber())) return null

		values.push(value.asNumber())
	}

	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = values

	return mapRect(matrix, [x0, y0, x1, y1])
}

function sameRect(a: PdfRect, b: PdfRect): boolean {
	return a.every((value, index) => Math.abs(value - (b[index] ?? Number.NaN)) <= SAME_RECT)
}

function isLinkLocked(object: PDFObject): boolean {
	const flags = object.get("F")

	return flags.isNumber() && (flags.asNumber() & (FLAG_LOCKED | FLAG_READ_ONLY)) !== 0
}

// An external URI is judged by the shared link policy (classifyLink, as dom/pdf/links.ts judges pdf.js's links) and
// only a URL it allows is returned, as it normalised it; javascript:, data:, file: (MuPDF's form of GoToR and Launch
// actions) and every other refused or unparsable target is "none". An internal link names its page when the
// destination resolves.
function targetOf(document: PDFDocument, link: Link): PdfLinkTarget {
	const uri = link.getURI()

	if (link.isExternal()) {
		const verdict = classifyLink(uri)

		return verdict.kind === "external" ? { kind: "uri", uri: verdict.url } : { kind: "none" }
	}

	const page = uri === "" ? -1 : document.resolveLink(link)

	return page >= 0 && page < document.countPages() ? { kind: "page", page } : { kind: "none" }
}

// Grid cell size of the rect index: twice SAME_RECT, so a coordinate within SAME_RECT of another lies in the same cell
// or the neighbouring one on the side nearer to it.
const RECT_CELL = 2 * SAME_RECT

interface RectBucket {
	// Indices into MuPDF's link list, ascending.
	readonly indices: number[]
	// Entries before this one are below the search start and never needed again.
	start: number
}

function rectKey(a: number, b: number, c: number, d: number): string {
	return `${a},${b},${c},${d}`
}

function indexRects(bounds: readonly PdfRect[]): Map<string, RectBucket> {
	const buckets = new Map<string, RectBucket>()

	for (let index = 0; index < bounds.length; index++) {
		const rect = bounds[index]

		if (rect === undefined) continue

		const key = rectKey(
			Math.floor(rect[0] / RECT_CELL),
			Math.floor(rect[1] / RECT_CELL),
			Math.floor(rect[2] / RECT_CELL),
			Math.floor(rect[3] / RECT_CELL)
		)
		const bucket = buckets.get(key)

		if (bucket === undefined) buckets.set(key, { indices: [index], start: 0 })
		else bucket.indices.push(index)
	}

	return buckets
}

// The lowest index at or after `from` whose bounds match `rect`, or -1. Up to 16 cells (two per coordinate) can hold a
// match.
function findRect(buckets: Map<string, RectBucket>, bounds: readonly PdfRect[], rect: PdfRect, from: number): number {
	const own = rect.map(value => Math.floor(value / RECT_CELL))
	const near = rect.map((value, index) => {
		const cell = own[index] ?? 0

		return value / RECT_CELL - cell < 0.5 ? cell - 1 : cell + 1
	})
	const cell = (index: number, mask: number): number => (((mask >> index) & 1) === 0 ? (own[index] ?? 0) : (near[index] ?? 0))
	let best = -1

	for (let mask = 0; mask < 16; mask++) {
		const bucket = buckets.get(rectKey(cell(0, mask), cell(1, mask), cell(2, mask), cell(3, mask)))

		if (bucket === undefined) continue

		const { indices } = bucket

		while (bucket.start < indices.length && (indices[bucket.start] ?? from) < from) bucket.start++

		for (let position = bucket.start; position < indices.length; position++) {
			const candidate = indices[position] ?? -1

			if (best !== -1 && candidate >= best) break

			const bound = bounds[candidate]

			if (bound !== undefined && sameRect(bound, rect)) {
				best = candidate

				break
			}
		}
	}

	return best
}

// The link annotations of page `index`: their object numbers, rects and targets. One MuPDF cannot read has no target.
export function listLinks(document: PDFDocument, index: number): PdfLinkInfo[] {
	const page = loadPage(document, index)
	const matrix = transform(page)
	const links = page.getLinks()
	const bounds = links.map(link => rectOf(link.getBounds()))
	const buckets = indexRects(bounds)
	const out: PdfLinkInfo[] = []
	let next = 0

	for (const entry of linkEntries(page)) {
		const rect = pageRectOf(matrix, entry.object)

		if (rect === null) continue

		// MuPDF also lists links this walk skips (direct dicts in /Annots, malformed /Rect), so the match is the first
		// one at or after the last match; the unmatched ones in between are passed over.
		const match = findRect(buckets, bounds, rect, next)
		const link = match === -1 ? undefined : links[match]
		let target: PdfLinkTarget = { kind: "none" }

		if (link !== undefined) {
			next = match + 1
			target = targetOf(document, link)
		}

		out.push({ page: index, id: entry.id, rect, target, locked: isLinkLocked(entry.object) })
	}

	return out
}

// A page-space rect in the page's user space, as /Rect holds it.
function userRect(page: PDFPage, rect: PdfRect): PdfRect {
	const inverse = invertMatrix(transform(page))

	if (inverse === null) throw new PdfAnnotationError("invalid", "the page cannot be mapped")

	return mapRect(inverse, [rect[0], rect[1], rect[2], rect[3]])
}

// The GoTo or URI action for `destination`.
function actionOf(document: PDFDocument, destination: PdfLinkDestination): PDFObject {
	const action = document.newDictionary()

	switch (destination.kind) {
		case "uri": {
			const verdict = classifyLink(destination.uri)

			if (verdict.kind !== "external" || verdict.url.length > PDF_LINK_URI_MAX) {
				throw new PdfAnnotationError("invalid", "the link's address is not allowed")
			}

			action.put("S", document.newName("URI"))
			action.put("URI", document.newString(verdict.url))

			return action
		}
		case "page":
			if (!Number.isInteger(destination.page) || destination.page < 0 || destination.page >= document.countPages()) {
				throw new PdfAnnotationError("invalid", "no such page")
			}

			action.put("S", document.newName("GoTo"))
			action.put("D", pageDest(document, destination.page))

			return action
		case "bookmark": {
			let dest: PDFObject

			try {
				dest = outlineItemDest(document, destination.path, destination.was)
			} catch (error) {
				if (error instanceof OutlineEditError) throw new PdfAnnotationError("invalid", `bookmark: ${error.reason}`)

				throw error
			}

			action.put("S", document.newName("GoTo"))
			action.put("D", dest)

			return action
		}
	}
}

function linkRect(document: PDFDocument, page: PDFPage, rect: PdfRect): PDFObject {
	const [x0, y0, x1, y1] = userRect(page, checkRect(rect))
	const array = document.newArray()

	for (const value of [x0, y0, x1, y1]) array.push(value)

	return array
}

// A new link over `rect` (page space) of page `page`, without a visible border.
export function addLink(
	document: PDFDocument,
	args: { readonly page: number; readonly rect: PdfRect; readonly destination: PdfLinkDestination }
): PdfCreated {
	const page = loadPage(document, args.page)
	const link = document.newDictionary()
	const border = document.newDictionary()

	border.put("W", 0)
	link.put("Type", document.newName("Annot"))
	link.put("Subtype", document.newName("Link"))
	link.put("Rect", linkRect(document, page, args.rect))
	link.put("BS", border)
	link.put("A", actionOf(document, args.destination))

	const object = document.addObject(link)
	const pageObject = page.getObject()
	let annots = pageObject.get("Annots")

	if (!annots.isArray()) {
		annots = document.newArray()
		pageObject.put("Annots", annots)
	}

	annots.push(object)

	return { ref: { page: args.page, id: object.asIndirect() }, pages: [args.page] }
}

// The link `ref` names on its page, refused when gone or locked.
function requireLink(document: PDFDocument, ref: PdfAnnotationRef): { readonly page: PDFPage; readonly object: PDFObject } {
	const page = loadPage(document, ref.page)
	const entry = linkEntries(page).find(candidate => candidate.id === ref.id)

	if (entry === undefined) throw new PdfAnnotationError("notFound", `no link ${String(ref.id)} on page ${String(ref.page)}`)
	if (isLinkLocked(entry.object)) throw new PdfAnnotationError("locked", "the link is locked")

	return { page, object: entry.object }
}

// Moves or resizes the link to `rect` (page space) and/or points it at `destination` (its earlier /Dest or action
// replaced).
export function setLink(
	document: PDFDocument,
	ref: PdfAnnotationRef,
	change: { readonly rect?: PdfRect; readonly destination?: PdfLinkDestination }
): number[] {
	const { page, object } = requireLink(document, ref)

	if (change.rect !== undefined) object.put("Rect", linkRect(document, page, change.rect))

	if (change.destination !== undefined) {
		const action = actionOf(document, change.destination)

		object.delete("Dest")
		object.put("A", action)
	}

	return [ref.page]
}

export function deleteLink(document: PDFDocument, ref: PdfAnnotationRef): number[] {
	const { page } = requireLink(document, ref)

	removeFromAnnots(page, new Set([ref.id]))

	return [ref.page]
}

// An embedded file's size from its stream's /Params /Size, when the writer recorded it.
function sizeOf(spec: PDFObject): number | null {
	const size = at(spec, "EF", "F", "Params", "Size")

	return size.isInteger() && size.asNumber() >= 0 ? size.asNumber() : null
}

// The file's name (without hidden or reordering characters), or `fallback` when none is left.
function nameOf(spec: PDFObject, fallback: string): string {
	for (const key of ["UF", "F"]) {
		const value = spec.get(key)
		const name = value.isString() ? attachmentDisplayName(value.asString()) : ""

		if (name !== "") return name
	}

	return fallback
}

// The document's embedded files (the EmbeddedFiles name tree).
export function listDocumentAttachments(document: PDFDocument): PdfAttachmentInfo[] {
	const out: PdfAttachmentInfo[] = []

	for (const [key, spec] of Object.entries(document.getEmbeddedFiles())) {
		const resolved = deref(spec)

		if (document.isEmbeddedFile(resolved))
			out.push({ name: nameOf(resolved, key), size: sizeOf(resolved), source: { kind: "document", key } })
	}

	return out
}

// The file attachment annotations of page `index`; one without a file is left out.
export function listAnnotationAttachments(document: PDFDocument, index: number): PdfAttachmentInfo[] {
	const out: PdfAttachmentInfo[] = []
	let inline = 0

	for (const annotation of loadPage(document, index).getAnnotations()) {
		if (annotation.getType() !== "FileAttachment") continue

		const id = annotationId(annotation)
		const place = id === 0 ? { inline: inline++ } : {}

		if (!annotation.hasFilespec()) continue

		const spec = deref(annotation.getFileSpec())

		if (!spec.isNull() && document.isEmbeddedFile(spec)) {
			out.push({
				name: nameOf(spec, "attachment"),
				size: sizeOf(spec),
				source: { kind: "annotation", ref: { page: index, id }, ...place }
			})
		}
	}

	return out
}

// The page's file attachment written inline at `place` among those (PdfAttachmentInfo's `inline`).
function requireInlineAttachment(document: PDFDocument, page: number, place: number): PDFAnnotation {
	const annotation = loadPage(document, page)
		.getAnnotations()
		.filter(candidate => annotationId(candidate) === 0 && candidate.getType() === "FileAttachment")[place]

	if (annotation === undefined) throw new PdfAnnotationError("notFound", `no inline attachment ${String(place)} on page ${String(page)}`)

	return annotation
}

// An attachment's bytes, copied out of the engine heap (to transfer), or null when it is gone or empty.
export function readAttachment(document: PDFDocument, source: PdfAttachmentInfo["source"]): Uint8Array | null {
	let spec: PDFObject | undefined

	if (source.kind === "document") {
		spec = document.getEmbeddedFiles()[source.key]?.resolve()
	} else {
		const annotation =
			source.inline === undefined
				? requireAnnotation(document, source.ref).annotation
				: requireInlineAttachment(document, source.ref.page, source.inline)

		spec = annotation.getType() === "FileAttachment" && annotation.hasFilespec() ? deref(annotation.getFileSpec()) : undefined
	}

	if (spec === undefined || spec.isNull() || !document.isEmbeddedFile(spec)) return null

	const contents = document.getEmbeddedFileContents(spec)

	if (contents === null) return null

	const bytes = contents.asUint8Array().slice()

	contents.destroy()

	return bytes
}
