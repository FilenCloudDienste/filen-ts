import type { PDFAnnotation, PDFDocument, PDFObject, PDFPage, Quad } from "mupdf"
import { normalizeRect, rgbOf, type PdfAnnotationRef, type PdfRect, type PdfRgb } from "../../../core/pdfedit/annotations"

// What every annotation function shares: finding an annotation by its ref, stamping who changed it and when, and the
// flag bits. Pages are loaded per call (MuPDF hands back the page it already holds open), never cached across calls:
// a JS page wrapper caches its annotation list, which an undo or redo would leave stale.

// Annotation flags (ISO 32000-2 §12.5.3, table 167).
export const FLAG_HIDDEN = 1 << 1
export const FLAG_PRINT = 1 << 2
export const FLAG_NO_ZOOM = 1 << 3
export const FLAG_NO_ROTATE = 1 << 4
export const FLAG_NO_VIEW = 1 << 5
export const FLAG_READ_ONLY = 1 << 6
export const FLAG_LOCKED = 1 << 7

// Types whose geometry is a rect the select tool moves and resizes.
export const RECT_TYPES = new Set(["FreeText", "Square", "Circle", "Stamp", "Text", "Redact", "Caret"])
// Types whose geometry is points (moved by translating them, resized by scaling them).
export const POINT_TYPES = new Set(["Ink", "Line", "Polygon", "PolyLine"])
// Types that are never a comment thread's root.
export const NOT_COMMENTABLE = new Set([
	"Popup",
	"Link",
	"Widget",
	"Redact",
	"PrinterMark",
	"TrapNet",
	"Watermark",
	"Screen",
	"3D",
	"Projection"
])

export class PdfAnnotationError extends Error {
	readonly reason: "notFound" | "locked" | "unsupported" | "invalid"

	constructor(reason: "notFound" | "locked" | "unsupported" | "invalid", message: string) {
		super(message)
		this.name = "PdfAnnotationError"
		this.reason = reason
	}
}

// The pages loaded inside withPageScope, closed when it ends.
let scope: { readonly document: PDFDocument; readonly pages: Map<number, PDFPage> }[] = []

// Runs `run` with the pages it loads of `document` shared and closed at its end. MuPDF keeps a page open while any
// wrapper of it lives, and an open page's annotation list does not follow a change made beside it (a flatten): an
// engine runs every call in a scope so no page stays open between its requests.
export function withPageScope<T>(document: PDFDocument, run: () => T): T {
	const entry = { document, pages: new Map<number, PDFPage>() }

	scope = [...scope, entry]

	try {
		return run()
	} finally {
		scope = scope.filter(other => other !== entry)

		for (const page of entry.pages.values()) page.destroy()
	}
}

export function loadPage(document: PDFDocument, index: number): PDFPage {
	if (!Number.isInteger(index) || index < 0 || index >= document.countPages()) {
		throw new PdfAnnotationError("notFound", `no page ${String(index)}`)
	}

	const open = scope.findLast(entry => entry.document === document)

	if (open === undefined) return document.loadPage(index)

	let page = open.pages.get(index)

	if (page === undefined) {
		page = document.loadPage(index)
		open.pages.set(index, page)
	}

	return page
}

// The annotation's object number, 0 for one written inline in /Annots: every inline annotation has it, so it names
// none. They are drawn, but not listed (only a file attachment's file is) and never a command's target.
export function annotationId(annotation: PDFAnnotation): number {
	return annotation.getObject().asIndirect()
}

// The annotation `ref` names, or null.
export function findAnnotation(page: PDFPage, id: number): PDFAnnotation | null {
	if (id === 0) return null

	for (const annotation of page.getAnnotations()) if (annotationId(annotation) === id) return annotation

	return null
}

export function requireAnnotation(document: PDFDocument, ref: PdfAnnotationRef): { page: PDFPage; annotation: PDFAnnotation } {
	const page = loadPage(document, ref.page)
	const annotation = findAnnotation(page, ref.id)

	if (annotation === null) throw new PdfAnnotationError("notFound", `no annotation ${String(ref.id)} on page ${String(ref.page)}`)

	return { page, annotation }
}

// Gives the annotations written inline in page `index`'s /Annots objects of their own (links are removed as they are).
// MuPDF looks an inline annotation it deletes up by its value, so one it drew an appearance for keeps its entry in the
// file. Whatever removes annotations for good calls this before it loads the page, as an open page keeps the annotations
// it read.
export function referenceAnnotations(document: PDFDocument, index: number): void {
	const annots = document.findPage(index).get("Annots")

	if (!annots.isArray()) return

	for (let at = 0; at < annots.length; at++) {
		const entry = annots.get(at)

		if (!entry.isIndirect() && entry.isDictionary() && textOf(entry.get("Subtype")) !== "Link")
			annots.put(at, document.addObject(entry))
	}
}

// The quads of a redaction mark over text; empty for an area or page mark (only a rect) and for any other annotation.
// MuPDF derives such a mark's rect from its quads, so setting the rect changes nothing.
export function redactionQuads(annotation: PDFAnnotation): Quad[] {
	return annotation.getType() === "Redact" ? annotation.getQuadPoints() : []
}

// Refuses a redaction mark over text: it follows its text, as a text markup does.
export function refuseTextRedaction(document: PDFDocument, ref: PdfAnnotationRef): void {
	if (redactionQuads(requireAnnotation(document, ref).annotation).length > 0)
		throw new PdfAnnotationError("unsupported", "a redaction mark over text can't be moved or resized")
}

// Popups are not in MuPDF's annotation list: they are found and removed through the page's /Annots array.

// Removes the annotations whose object numbers are in `ids` from the page's /Annots array.
export function removeFromAnnots(page: PDFPage, ids: ReadonlySet<number>): void {
	const annots = page.getObject().get("Annots")

	if (!annots.isArray()) return

	for (let index = annots.length - 1; index >= 0; index--) {
		const entry = annots.get(index)

		if (entry.isIndirect() && ids.has(entry.asIndirect())) annots.delete(index)
	}
}

// The popups (by object number) of the annotations in `owners`, from the page's /Annots array.
export function popupsOf(page: PDFPage, owners: ReadonlySet<number>): Set<number> {
	const out = new Set<number>()
	const annots = page.getObject().get("Annots")

	if (!annots.isArray()) return out

	for (let index = 0; index < annots.length; index++) {
		const entry = annots.get(index)

		// A null entry answers no read.
		if (!entry.isIndirect() || textOf(entry.get("Subtype")) !== "Popup") continue

		const parent = entry.get("Parent")

		if (parent.isIndirect() && owners.has(parent.asIndirect())) out.add(entry.asIndirect())
	}

	return out
}

// A delta in page space as a delta in the PDF's own user space (the page transform's linear part inverted).
export function userDelta(page: PDFPage, dx: number, dy: number): [number, number] {
	const [a, b, c, d] = page.getTransform()
	const det = a * d - b * c

	if (det === 0) return [dx, dy]

	return [(dx * d - dy * c) / det, (dy * a - dx * b) / det]
}

// A name or text string's value (writers disagree on which /State, /StateModel and /RT are), else null.
export function textOf(value: PDFObject): string | null {
	return value.isName() ? value.asName() : value.isString() ? value.asString() : null
}

export function isLocked(annotation: PDFAnnotation): boolean {
	return (annotation.getFlags() & (FLAG_LOCKED | FLAG_READ_ONLY)) !== 0
}

export function requireUnlocked(annotation: PDFAnnotation): void {
	if (isLocked(annotation)) throw new PdfAnnotationError("locked", "the annotation is locked")
}

// Who made it and when: /T, /CreationDate and /M (the modification date also goes on every later change).
export function stampCreated(annotation: PDFAnnotation, author: string, now: Date): void {
	if (author !== "") annotation.setAuthor(author)

	annotation.setCreationDate(now)
	annotation.setModificationDate(now)
}

export function stampModified(annotation: PDFAnnotation, now: Date): void {
	annotation.setModificationDate(now)
}

// MuPDF answers a missing date with a time before the epoch.
export function dateOf(read: () => Date): number | null {
	const time = read().getTime()

	return Number.isFinite(time) && time > 0 ? time : null
}

export function colorOf(components: readonly number[]): PdfRgb | null {
	return rgbOf(components)
}

export function rectOf(rect: readonly [number, number, number, number]): PdfRect {
	return normalizeRect(rect)
}

export function mutableRect(rect: PdfRect): [number, number, number, number] {
	return [rect[0], rect[1], rect[2], rect[3]]
}

export function mutableRgb(rgb: PdfRgb): [number, number, number] {
	return [rgb[0], rgb[1], rgb[2]]
}

export function finite(value: number, name: string): number {
	if (!Number.isFinite(value)) throw new PdfAnnotationError("invalid", `${name} is not a number`)

	return value
}

export function checkRect(rect: PdfRect): PdfRect {
	for (const value of rect) finite(value, "rect")

	const out = normalizeRect(rect)

	if (out[2] - out[0] <= 0 || out[3] - out[1] <= 0) throw new PdfAnnotationError("invalid", "empty rect")

	return out
}

// The font resource name /DA names (MuPDF's getDefaultAppearance reports any name but the standard ones as "Helv"); ""
// when it names none.
export function appearanceFontName(annotation: PDFAnnotation): string {
	return appearanceFontNameOf(annotation.getObject())
}

// The longest /DA read: a default appearance is a few operators, and the file's text is untrusted.
const MAX_APPEARANCE = 1024
// A content token (ISO 32000-1 7.2): a name, a run of regular characters, or one delimiter. Each alternative matches
// one way only and the scan never steps back, so a /DA of any shape is read in linear time.
const APPEARANCE_TOKEN = /\/[^\s/[\]()<>{}%]*|[^\s/[\]()<>{}%]+|[[\]()<>{}%]/gu
// A whole token as a number: anchored, each part matching one way only.
const APPEARANCE_NUMBER = /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/u

// What a default appearance string sets: the font resource name of its first Tf ("" when none), that Tf's size, and
// the colour of its first rg, else of its first g (null when neither).
export interface PdfDefaultAppearance {
	readonly font: string
	readonly size: number | null
	readonly color: readonly number[] | null
}

// The `count` operands before the operator at `end` as numbers, or null when one is not a number.
function operands(tokens: readonly string[], end: number, count: number): number[] | null {
	if (end < count) return null

	const out: number[] = []

	for (let index = end - count; index < end; index++) {
		const token = tokens[index]

		if (token === undefined || !APPEARANCE_NUMBER.test(token)) return null

		out.push(Number(token))
	}

	return out
}

// A /DA string's font, size and colour (its first 1024 characters).
export function readDefaultAppearance(da: string): PdfDefaultAppearance {
	const tokens = da.slice(0, MAX_APPEARANCE).match(APPEARANCE_TOKEN) ?? []
	let font = ""
	let size: number | null = null
	let rgb: number[] | null = null
	let gray: number[] | null = null

	for (const [index, token] of tokens.entries()) {
		if (token === "Tf" && font === "") {
			const name = tokens[index - 2]
			const sized = operands(tokens, index, 1)

			if (name !== undefined && name.length > 1 && name.startsWith("/") && sized !== null) {
				font = name.slice(1)
				size = sized[0] ?? null
			}
		} else if (token === "rg" && rgb === null) {
			rgb = operands(tokens, index, 3)
		} else if (token === "g" && gray === null) {
			gray = operands(tokens, index, 1)
		}
	}

	return { font, size, color: rgb ?? gray }
}

// appearanceFontName of an annotation's object.
export function appearanceFontNameOf(object: PDFObject): string {
	const da = object.get("DA")

	return da.isString() ? readDefaultAppearance(da.asString()).font : ""
}
