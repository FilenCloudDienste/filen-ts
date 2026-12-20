import type * as Mupdf from "mupdf"
import { concatMatrix, IDENTITY_MATRIX, invertMatrix, type PdfMatrix } from "../../core/pdfedit/matrix"
import type { MupdfModule } from "./protocol"

// Grafts page 0 of a separately produced one-page PDF (an overlay) onto a page of the open document as a Form XObject
// drawn over the page's content. Producers: office pdfwrite (edited and added text, core/pdfedit/textLayout.ts) and
// Tesseract's text-only PDF renderer (OCR). Mutates the document; the caller wraps the call in one journal operation.
//
// Spaces (MuPDF's): a page's "display space" is points, y down, origin at the top-left of the page as shown, i.e.
// after /Rotate, from the CropBox origin, scaled by /UserUnit (PDFPage.getTransform() maps the page's content space
// into it). `toDisplay` maps the overlay page's display space into the target page's display space, so producers
// never see /Rotate, /UserUnit or CropBox origins:
// - text layout makes the overlay the size of the target's display box: `toDisplay` = identity;
// - an overlay of another size is stretched over the target's display box by a scale passed as `toDisplay`;
// - OCR knows its overlay → page content matrix from the render (core/pdfedit/ocrGeometry.ts) and passes it as
//   `toPage`, used as it is.
//
// Content: the target's content streams are wrapped in q … Q (whatever state they leave behind cannot shift the
// overlay), then `q /<name> Do Q` is appended. The Form XObject keeps the overlay page's own resources (grafted
// through ONE graft map per call, so shared objects are copied once) under a new, unused XObject name in a copy of
// the page's resources: names never clash and resources shared with other pages are never changed. Nothing else of
// the overlay page (annotations, actions, metadata) is carried over.

export interface GraftOverlayOptions {
	// Overlay display space → target display space; default identity.
	readonly toDisplay?: PdfMatrix
	// Instead: overlay content space → target content space, as it is (OCR's matrix, core/pdfedit/ocrGeometry.ts).
	readonly toPage?: PdfMatrix
}

export interface GraftedOverlay {
	// The XObject's name in the page's /Resources /XObject.
	readonly name: string
	// The Form XObject (indirect).
	readonly xobject: Mupdf.PDFObject
}

export class PdfOverlayError extends Error {}

// The inverse of a page's transform (its display space back to its content space).
function pageInverse(page: Mupdf.PDFPage): PdfMatrix {
	const inverse = invertMatrix(page.getTransform())

	if (inverse === null) throw new PdfOverlayError("The matrix cannot be inverted")

	return inverse
}

// Grafts page 0 of `overlay` (PDF bytes, copied into MuPDF's heap and freed before returning) onto page `pageIndex`.
// Throws PdfOverlayError when the overlay has no page; the document is then unchanged.
export function graftOverlay(
	mupdf: MupdfModule,
	document: Mupdf.PDFDocument,
	pageIndex: number,
	overlay: Uint8Array,
	options: GraftOverlayOptions = {}
): GraftedOverlay {
	const source = new mupdf.PDFDocument(overlay)

	try {
		if (source.countPages() < 1) throw new PdfOverlayError("The overlay has no page")

		const overlayPage = source.loadPage(0)
		const map = document.newGraftMap()

		try {
			return graftPage(document, map, overlayPage, pageIndex, options)
		} finally {
			map.destroy()
			overlayPage.destroy()
		}
	} finally {
		source.destroy()
	}
}

// Marked content (§14.8.2.2) an overlay is drawn in: it is pagination (a header, footer or watermark), not content.
export interface OverlayArtifact {
	readonly subtype?: "Header" | "Footer" | "Watermark"
}

// The display sizes of a page and its overlay page may differ by this much (points): rounding, not another layout.
const SIZE_TOLERANCE = 0.5

// Grafts page k of `overlay` onto page `targets[k]`, each overlay page the size of its target's display box (drawn
// with the identity), through ONE graft map: what the overlay pages share (their fonts) is copied once. Every size is
// checked before anything changes; throws PdfOverlayError when the overlay's pages do not match the targets (then the
// document is unchanged).
export function graftOverlayPages(
	mupdf: MupdfModule,
	document: Mupdf.PDFDocument,
	targets: readonly number[],
	overlay: Uint8Array,
	artifact?: OverlayArtifact
): void {
	const source = new mupdf.PDFDocument(overlay)

	try {
		if (source.countPages() !== targets.length) throw new PdfOverlayError("The overlay's pages do not match the pages")

		targets.forEach((target, index) => {
			const overlayPage = source.loadPage(index)
			const page = document.loadPage(target)
			const [ox0 = 0, oy0 = 0, ox1 = 0, oy1 = 0] = overlayPage.getBounds()
			const [px0 = 0, py0 = 0, px1 = 0, py1 = 0] = page.getBounds()

			overlayPage.destroy()
			page.destroy()

			if (Math.abs(ox1 - ox0 - (px1 - px0)) > SIZE_TOLERANCE || Math.abs(oy1 - oy0 - (py1 - py0)) > SIZE_TOLERANCE)
				throw new PdfOverlayError("An overlay page does not fit its page")
		})

		const map = document.newGraftMap()

		try {
			targets.forEach((target, index) => {
				const overlayPage = source.loadPage(index)

				try {
					graftPage(document, map, overlayPage, target, {}, artifact)
				} finally {
					overlayPage.destroy()
				}
			})
		} finally {
			map.destroy()
		}
	} finally {
		source.destroy()
	}
}

function graftPage(
	document: Mupdf.PDFDocument,
	map: Mupdf.PDFGraftMap,
	overlayPage: Mupdf.PDFPage,
	pageIndex: number,
	options: GraftOverlayOptions,
	artifact?: OverlayArtifact
): GraftedOverlay {
	const page = document.loadPage(pageIndex)

	try {
		const pageObject = page.getObject()
		// Overlay content space → overlay display → target display → target content space.
		const matrix =
			options.toPage ??
			concatMatrix(concatMatrix(overlayPage.getTransform(), options.toDisplay ?? IDENTITY_MATRIX), pageInverse(page))
		const xobject = graftPageForm(document, map, overlayPage)

		xobject.put("Matrix", [...matrix])

		const name = attachXObject(document, pageObject, xobject)
		const draw = `q /${name} Do Q`

		appendContent(
			document,
			pageObject,
			artifact === undefined
				? `${draw}\n`
				: `/Artifact <</Type /Pagination${artifact.subtype === undefined ? "" : ` /Subtype /${artifact.subtype}`}>> BDC ${draw} EMC\n`
		)

		return { name, xobject }
	} finally {
		page.destroy()
	}
}

// Page `overlayPage` of another document as a Form XObject of `document` (indirect): its content, its MediaBox as the
// BBox, its resources and transparency group grafted through `map` (what pages share is copied once per map). Throws
// PdfOverlayError when the page has no MediaBox.
export function graftPageForm(document: Mupdf.PDFDocument, map: Mupdf.PDFGraftMap, overlayPage: Mupdf.PDFPage): Mupdf.PDFObject {
	const overlayObject = overlayPage.getObject()
	const box = overlayObject.getInheritable("MediaBox")

	if (!box.isArray() || box.length !== 4) throw new PdfOverlayError("The overlay page has no MediaBox")

	const contents = overlayObject.get("Contents")
	// One content stream is copied as stored (still compressed); a content array is decoded and joined.
	const xobject = contents.isStream() ? map.graftObject(contents) : document.addStream(joinedContent(contents), {})

	xobject.put("Type", document.newName("XObject"))
	xobject.put("Subtype", document.newName("Form"))
	xobject.put("BBox", [box.get(0).asNumber(), box.get(1).asNumber(), box.get(2).asNumber(), box.get(3).asNumber()])

	const resources = overlayObject.getInheritable("Resources")

	if (resources.isDictionary()) xobject.put("Resources", map.graftObject(resources))

	const group = overlayObject.get("Group")

	if (group.isDictionary()) xobject.put("Group", map.graftObject(group))

	return xobject
}

// A content array is one stream split anywhere (§7.8.2): its parts decoded and joined with line breaks.
function joinedContent(contents: Mupdf.PDFObject): Uint8Array {
	const parts: Uint8Array[] = []

	if (contents.isArray()) {
		for (let index = 0; index < contents.length; index++) {
			const part = contents.get(index)

			if (part.isStream()) parts.push(part.readStream().asUint8Array().slice(), NEWLINE)
		}
	}

	const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
	let at = 0

	for (const part of parts) {
		joined.set(part, at)
		at += part.length
	}

	return joined
}

const NEWLINE = Uint8Array.of(0x0a)

// Adds the XObject under a fresh name to a copy of the page's (possibly inherited or shared) resources.
function attachXObject(document: Mupdf.PDFDocument, pageObject: Mupdf.PDFObject, xobject: Mupdf.PDFObject): string {
	const inherited = pageObject.getInheritable("Resources")
	const resources = copyDictionary(document, inherited.isDictionary() ? inherited : null)
	const existing = resources.get("XObject")
	const xobjects = copyDictionary(document, existing.isDictionary() ? existing : null)
	let index = 1

	while (!xobjects.get(`FoOv${String(index)}`).isNull()) index++

	const name = `FoOv${String(index)}`

	xobjects.put(name, xobject)
	resources.put("XObject", xobjects)
	pageObject.put("Resources", resources)

	return name
}

function copyDictionary(document: Mupdf.PDFDocument, source: Mupdf.PDFObject | null): Mupdf.PDFObject {
	const copy = document.newDictionary()

	source?.resolve().forEach((value, key) => {
		copy.put(key, value)
	})

	return copy
}

// Contents becomes [q, …existing, Q + tail]: the existing streams are kept as they are (never decoded or rewritten).
function appendContent(document: Mupdf.PDFDocument, pageObject: Mupdf.PDFObject, tail: string): void {
	const contents = pageObject.get("Contents")
	const list = document.newArray()

	list.push(document.addStream("q\n", {}))

	if (contents.isArray()) {
		for (let index = 0; index < contents.length; index++) list.push(contents.get(index))
	} else if (!contents.isNull()) {
		list.push(contents)
	}

	list.push(document.addStream(`Q\n${tail}`, {}))
	pageObject.put("Contents", list)
}
