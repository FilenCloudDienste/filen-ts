import type { PDFAnnotation, PDFDocument, PDFObject, PDFPage } from "mupdf"
import {
	normalizeRect,
	rgbOf,
	type PdfAnnotationRef,
	type PdfEmbeddedTextFont,
	type PdfTextAlign,
	type PdfTextFont
} from "../../../core/pdfedit/annotations"
import type { PdfTextBoxSpec } from "../../../core/pdfedit/textBoxLayout"
import { isEmbeddedTextFont, needsTextLayout, textFontLabel, textFontOfResource, textFontResource } from "../../../core/pdfedit/textFonts"
import { graftPageForm } from "../overlay"
import type { MupdfModule } from "../protocol"
import { pageRotation } from "../sign"
import {
	annotationId,
	appearanceFontName,
	appearanceFontNameOf,
	findAnnotation,
	loadPage,
	PdfAnnotationError,
	requireAnnotation
} from "./shared"

// Text boxes (FreeText) whose text is set in embedded fonts: a bundled face, or text a standard face cannot show (a
// Noto face draws what the chosen face lacks). MuPDF's appearance synthesis only knows the standard faces, so the text
// is laid out by the office PDF writer (core/pdfedit/textBoxLayout.ts) ahead of the command, and each box's appearance
// is MuPDF's own drawn without text (frame, callout leader, clip) with the laid-out text as a Form XObject under
// TEXT_FORM. A box is laid out with every other laid-out box whose /DA names the same bundled face, so that face is one
// subset font shared by all their appearances, and the AcroForm /DR holds it under the name /DA gives (ISO 32000-1
// §12.7.3.3): a change re-subsets it to the glyphs all of them use. Boxes in other faces keep their appearances. A move,
// an anchor or an opacity change that leaves the text's layout as it was keeps the laid-out text, and a box never laid
// out here (a standard face's text from another writer or an earlier release) keeps the appearance MuPDF gives it.
//
// The laid-out text reads upright on the page as turned (/Rotate) when it is laid out: the layout takes the inner
// rectangle's sides as shown, and the text form's /Matrix turns it into user space (none on an unturned page). A form
// kept, or laid out again only for the font it shares, keeps its turn whatever the page's became since.

// The appearance's resource name of the laid-out text; its presence marks a box laid out here.
export const TEXT_FORM = "FoTx"
// Refusals: the layout no longer matches the boxes it was made for, or a box needs one and none came.
export const TEXT_LAYOUT_STALE = "annotations.textLayoutStale"
export const TEXT_LAYOUT_NEEDED = "annotations.textLayoutNeeded"
// Refusal: the box's text is longer than a layout takes.
export const TEXT_LAYOUT_TOO_LONG = "annotations.textLayoutTooLong"

// A laid-out page's box: the command's own annotation, or another laid-out box by its place in its page's /Annots
// (the same steps on the same file build the same arrays, so a run again finds it there). `key` is its text and
// geometry as laid out (textSpecKey), checked before anything is drawn.
export type PdfTextLayoutEntry =
	| { readonly self: true; readonly key: string }
	| { readonly self?: undefined; readonly page: number; readonly at: number; readonly key: string }

export interface PdfTextLayout {
	// One page per entry, in order.
	readonly bytes: Uint8Array
	readonly entries: readonly PdfTextLayoutEntry[]
}

// A layout request's dry run takes the boxes a command makes or changes instead of their text being drawn: `self`,
// the command's own box; else the boxes it made (collectTextLayout).
export type PdfTextProbe = (refs: readonly PdfAnnotationRef[], self: boolean) => void

// The most boxes one layout takes.
export const PDF_TEXT_LAYOUT_MAX_ENTRIES = 10_000
// The longest text of one box a layout takes, and of all its boxes together (UTF-16 code units). Other boxes past
// either keep the appearance they have.
export const PDF_TEXT_LAYOUT_MAX_TEXT = 100_000
export const PDF_TEXT_LAYOUT_MAX_CHARS = 1_000_000
// The longest entry key: textSpecKey writes a character as at most six (JSON's \u escape), the rest stays short.
export const PDF_TEXT_LAYOUT_MAX_KEY = 6 * PDF_TEXT_LAYOUT_MAX_TEXT + 1024
// The size of a box and its page may differ by this much (points).
const SIZE_TOLERANCE = 0.5
// A box whose sides and sizes changed by at most this much (points) keeps its laid-out text.
const KEEP_TOLERANCE = 0.01

const ALIGNS: readonly PdfTextAlign[] = ["left", "center", "right"]

export function textAlignOf(annotation: PDFAnnotation): PdfTextAlign {
	return ALIGNS[annotation.getQuadding()] ?? "left"
}

function numbers(value: PDFObject, length: number): number[] | null {
	if (!value.isArray() || value.length !== length) return null

	const out: number[] = []

	for (let index = 0; index < length; index++) {
		const entry = value.get(index)

		if (!entry.isNumber() || !Number.isFinite(entry.asNumber())) return null

		out.push(entry.asNumber())
	}

	return out
}

// The inner rectangle in user space: /Rect less /RD, which MuPDF writes and reads in /Rect's order (x0, y0, x1, y1).
function innerRect(object: PDFObject): [number, number, number, number] | null {
	const rect = numbers(object.get("Rect"), 4)

	if (rect === null) return null

	const [x0, y0, x1, y1] = normalizeRect([rect[0] ?? 0, rect[1] ?? 0, rect[2] ?? 0, rect[3] ?? 0])
	const [l = 0, b = 0, r = 0, t = 0] = numbers(object.get("RD"), 4) ?? []

	return [x0 + l, y0 + b, x1 - r, y1 - t]
}

// A box's layout and the turn (clockwise degrees, a multiple of 90) of the page it reads upright on.
export interface TurnedTextSpec extends PdfTextBoxSpec {
	readonly rotation: number
}

// What laying out a text box for a page turned by `rotation` takes, from the annotation as it stands; null for anything
// but a text box whose /DA names one of the faces offered.
export function textSpecOf(annotation: PDFAnnotation, rotation: number): TurnedTextSpec | null {
	if (annotation.getType() !== "FreeText") return null

	const appearance = annotation.getDefaultAppearance()
	const font = textFontOfResource(appearanceFontName(annotation))
	const inner = innerRect(annotation.getObject())

	if (font === null || inner === null || !(appearance.size > 0)) return null

	const quarter = rotation % 180 !== 0
	const across = inner[2] - inner[0]
	const up = inner[3] - inner[1]
	const width = quarter ? up : across
	const height = quarter ? across : up

	if (!(width > 0) || !(height > 0)) return null

	return {
		text: annotation.getContents(),
		font,
		size: appearance.size,
		color: rgbOf(appearance.color) ?? [0, 0, 0],
		align: textAlignOf(annotation),
		width,
		height,
		// MuPDF pads the text twice the border width.
		padding: 2 * Math.max(0, annotation.getBorderWidth()),
		rotation
	}
}

// Whether text laid out for `a` fits `b` as it is. A move rewrites /Rect in single precision, which shifts its sides
// by a rounding error.
function sameLayout(a: TurnedTextSpec, b: TurnedTextSpec): boolean {
	const near = (x: number, y: number): boolean => Math.abs(x - y) <= KEEP_TOLERANCE

	return (
		a.text === b.text &&
		a.font === b.font &&
		a.align === b.align &&
		a.rotation === b.rotation &&
		a.color.every((value, index) => value === b.color[index]) &&
		near(a.size, b.size) &&
		near(a.width, b.width) &&
		near(a.height, b.height) &&
		near(a.padding, b.padding)
	)
}

function round(value: number): number {
	return Math.round(value * 1000) / 1000
}

export function textSpecKey(spec: TurnedTextSpec): string {
	return JSON.stringify([
		spec.text,
		spec.font,
		round(spec.size),
		spec.color.map(round),
		spec.align,
		round(spec.width),
		round(spec.height),
		round(spec.padding),
		spec.rotation
	])
}

// A text form's /Matrix on a page turned by `rotation`: from the layout, upright and `width` by `height`, into the
// inner rectangle's user space from its origin. Null for an unturned page.
function turnMatrix({ rotation, width, height }: TurnedTextSpec): number[] | null {
	switch (rotation) {
		case 90:
			return [0, 1, -1, 0, height, 0]
		case 180:
			return [-1, 0, 0, -1, width, height]
		case 270:
			return [0, -1, 1, 0, 0, width]
		default:
			return null
	}
}

// The turn a text form was laid out for (turnMatrix), 0 without a /Matrix.
function formRotation(form: PDFObject): number {
	const [a = 1, b = 0] = numbers(form.get("Matrix"), 6) ?? []

	return b === 1 ? 90 : a === -1 ? 180 : b === -1 ? 270 : 0
}

function textFormIn(object: PDFObject): PDFObject | null {
	const form = object.get("AP", "N", "Resources", "XObject", TEXT_FORM)

	return form.isStream() ? form : null
}

// The laid-out text of a box laid out here, null for any other annotation.
export function textFormOf(annotation: PDFAnnotation): PDFObject | null {
	return annotation.getType() === "FreeText" ? textFormIn(annotation.getObject()) : null
}

function fixed(value: number): string {
	return String(round(value))
}

// Gives the box the appearance MuPDF draws for it without text, with `form` drawn at its inner rectangle's origin
// (inside MuPDF's clip). /Contents is put back as it was without marking the annotation for MuPDF to draw again.
export function attachTextForm(document: PDFDocument, annotation: PDFAnnotation, form: PDFObject): void {
	const object = annotation.getObject()
	const text = annotation.getContents()

	annotation.setContents("")
	annotation.update()

	const normal = object.get("AP", "N")
	const bbox = numbers(normal.get("BBox"), 4)
	const inner = innerRect(object)

	if (!normal.isStream() || bbox === null || inner === null) throw new PdfAnnotationError("invalid", "no appearance")

	const matrix = numbers(normal.get("Matrix"), 6) ?? [1, 0, 0, 1, 0, 0]
	const resources = document.newDictionary()
	const xobjects = document.newDictionary()

	const own = normal.get("Resources")
	const ownXObjects = normal.get("Resources", "XObject")

	if (own.isDictionary())
		own.forEach((value, key) => {
			resources.put(key, value)
		})

	if (ownXObjects.isDictionary())
		ownXObjects.forEach((value, key) => {
			xobjects.put(key, value)
		})
	xobjects.put(TEXT_FORM, form)
	resources.put("XObject", xobjects)

	const base = normal.readStream().asString()
	const content = `${base}\nq 1 0 0 1 ${fixed(inner[0])} ${fixed(inner[1])} cm /${TEXT_FORM} Do Q\n`

	annotation.setAppearance(
		null,
		null,
		[matrix[0] ?? 1, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 1, matrix[4] ?? 0, matrix[5] ?? 0],
		[bbox[0] ?? 0, bbox[1] ?? 0, bbox[2] ?? 0, bbox[3] ?? 0],
		resources,
		content
	)
	object.put("Contents", document.newString(text))
}

interface Member {
	readonly page: number
	readonly at: number
	readonly id: number
}

// The place of annotation `id` in its page's /Annots, -1 when it is not there.
function annotsIndex(document: PDFDocument, page: number, id: number): number {
	const annots = document.findPage(page).get("Annots")

	if (!annots.isArray()) return -1

	for (let at = 0; at < annots.length; at++) {
		const entry = annots.get(at)

		if (entry.isIndirect() && entry.asIndirect() === id) return at
	}

	return -1
}

// The turn a box is laid out for as another box's member: its text's.
function memberSpecOf(annotation: PDFAnnotation): TurnedTextSpec | null {
	const form = textFormOf(annotation)

	return form === null ? null : textSpecOf(annotation, formRotation(form))
}

// Where a document's laid-out boxes are, so that finding them reads no other page: in a scan, page objects lie between
// the images, and reading them all reads the whole file.
interface LaidOutPages {
	readonly pageCount: number
	// Per bundled face the AcroForm's /DR did not hold when a box here was first laid out in it: the pages (index
	// by object number) that got one since. A box stays on the page it was made on, wherever that page moves.
	readonly faces: Map<PdfTextFont, Map<number, number>>
	// Every page was read once: MuPDF holds their objects, so reading them again costs little.
	walked: boolean
}

const laidOutPages = new WeakMap<PDFDocument, LaidOutPages>()

function laidOutPagesOf(document: PDFDocument): LaidOutPages {
	let known = laidOutPages.get(document)

	if (known === undefined) {
		known = { pageCount: document.countPages(), faces: new Map(), walked: false }
		laidOutPages.set(document, known)
	}

	return known
}

// Whether the AcroForm's /DR holds a font for `face`.
function isShared(document: PDFDocument, face: PdfTextFont): boolean {
	return !document.getTrailer().get("Root", "AcroForm", "DR", "Font", textFontResource(face)).isNull()
}

// The pages that can have boxes laid out here in `faces`: those known to, else (a face the file came with, or pages
// that changed since) every page.
function pagesWith(document: PDFDocument, faces: ReadonlySet<PdfTextFont>): number[] {
	const known = laidOutPagesOf(document)
	const count = document.countPages()
	const pages = new Set<number>()

	for (const face of faces) {
		const at = known.faces.get(face)

		if (at === undefined) known.walked ||= isShared(document, face)
		else {
			// A page noted while the document was longer can lie past its end.
			known.walked ||=
				count !== known.pageCount || [...at].some(([id, page]) => page >= count || document.findPage(page).asIndirect() !== id)

			for (const page of at.values()) pages.add(page)
		}
	}

	return known.walked ? Array.from({ length: count }, (_, page) => page) : [...pages].sort((a, b) => a - b)
}

// The boxes laid out here whose /DA names one of `faces`, by page and place in its /Annots, read from the page objects
// (no page is loaded), `except` left out.
function laidOutBoxes(document: PDFDocument, faces: ReadonlySet<PdfTextFont>, except: readonly PdfAnnotationRef[]): Member[] {
	const out: Member[] = []

	for (const page of pagesWith(document, faces)) {
		const annots = document.findPage(page).get("Annots")

		if (!annots.isArray()) continue

		for (let at = 0; at < annots.length; at++) {
			const entry = annots.get(at)

			if (!entry.isIndirect()) continue

			const subtype = entry.get("Subtype")

			if (!subtype.isName() || subtype.asName() !== "FreeText" || textFormIn(entry) === null) continue

			const face = textFontOfResource(appearanceFontNameOf(entry))
			const id = entry.asIndirect()

			if (face === null || !faces.has(face) || except.some(ref => ref.page === page && ref.id === id)) continue

			out.push({ page, at, id })
		}
	}

	return out
}

// What a layout for the boxes `refs` (as they stand now) takes: their specs first, then, when `shareFonts` (the face
// goes into /DR, see installTextLayout), every other box laid out here in a bundled face one of them uses; without it
// each box keeps the subset it has. `self`: `refs` is the command's own box (a `self` entry); else they are boxes the
// command made, named by their place in /Annots. Null when none of them needs a layout.
export function collectTextLayout(
	document: PDFDocument,
	refs: readonly PdfAnnotationRef[],
	self: boolean,
	shareFonts: boolean
): { readonly specs: readonly PdfTextBoxSpec[]; readonly entries: readonly PdfTextLayoutEntry[] } | null {
	const specs: PdfTextBoxSpec[] = []
	const entries: PdfTextLayoutEntry[] = []
	const faces = new Set<PdfTextFont>()
	let chars = 0

	for (const ref of refs) {
		const { page, annotation } = requireAnnotation(document, ref)
		const spec = textSpecOf(annotation, pageRotation(page))

		if (spec === null || !needsTextLayout(spec.font, spec.text)) continue

		chars += spec.text.length

		if (spec.text.length > PDF_TEXT_LAYOUT_MAX_TEXT || chars > PDF_TEXT_LAYOUT_MAX_CHARS || specs.length >= PDF_TEXT_LAYOUT_MAX_ENTRIES)
			throw new PdfAnnotationError("invalid", TEXT_LAYOUT_TOO_LONG)

		const key = textSpecKey(spec)
		const at = self ? 0 : annotsIndex(document, ref.page, ref.id)

		if (at < 0) throw new PdfAnnotationError("notFound", `no annotation ${String(ref.id)} on page ${String(ref.page)}`)

		specs.push(spec)
		entries.push(self ? { self: true, key } : { page: ref.page, at, key })

		if (isEmbeddedTextFont(spec.font)) faces.add(spec.font)
	}

	if (specs.length === 0) return null
	if (faces.size === 0 || !shareFonts) return { specs, entries }

	for (const member of laidOutBoxes(document, faces, refs)) {
		if (specs.length >= PDF_TEXT_LAYOUT_MAX_ENTRIES) break

		const annotation = findAnnotation(loadPage(document, member.page), member.id)
		const other = annotation === null ? null : memberSpecOf(annotation)

		if (other === null || !needsTextLayout(other.font, other.text) || other.text.length > PDF_TEXT_LAYOUT_MAX_TEXT) continue
		if (chars + other.text.length > PDF_TEXT_LAYOUT_MAX_CHARS) continue

		chars += other.text.length
		specs.push(other)
		entries.push({ page: member.page, at: member.at, key: textSpecKey(other) })
	}

	return { specs, entries }
}

export interface PlacedBox {
	// The page's, 0-based.
	readonly index: number
	readonly page: PDFPage
	readonly annotation: PDFAnnotation
}

function placed(document: PDFDocument, ref: PdfAnnotationRef): PlacedBox {
	return { index: ref.page, ...requireAnnotation(document, ref) }
}

function entryBox(document: PDFDocument, entry: PdfTextLayoutEntry, self: PlacedBox | null): PlacedBox {
	if (entry.self === true) {
		if (self === null) throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

		return self
	}

	if (!Number.isInteger(entry.page) || entry.page < 0 || entry.page >= document.countPages())
		throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

	const annots = document.findPage(entry.page).get("Annots")
	const object = annots.isArray() && entry.at < annots.length ? annots.get(entry.at) : null
	const page = object?.isIndirect() === true ? loadPage(document, entry.page) : null
	const annotation = page === null || object === null ? null : findAnnotation(page, object.asIndirect())

	if (page === null || annotation === null) throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

	return { index: entry.page, page, annotation }
}

// The font of `form`'s resources whose /BaseFont is a subset of the face labelled `label`.
function faceFont(form: PDFObject, label: string): PDFObject | null {
	let found: PDFObject | null = null

	const fonts = form.get("Resources", "Font")

	if (!fonts.isDictionary()) return null

	fonts.forEach(value => {
		const base = value.get("BaseFont")
		const name = base.isName() ? base.asName().replace(/^[A-Z]{6}\+/u, "") : ""

		if (found === null && name.startsWith(`${label}-`)) found = value
	})

	return found
}

// The AcroForm's /DR /Font, made when missing.
function resourceFonts(document: PDFDocument): PDFObject {
	const root = document.getTrailer().get("Root")
	let form = root.get("AcroForm")

	if (!form.isDictionary()) {
		form = document.addObject(document.newDictionary())
		form.put("Fields", document.newArray())
		root.put("AcroForm", form)
	}

	let resources = form.get("DR")

	if (!resources.isDictionary()) {
		resources = document.newDictionary()
		form.put("DR", resources)
	}

	let fonts = resources.get("Font")

	if (!fonts.isDictionary()) {
		fonts = document.newDictionary()
		resources.put("Font", fonts)
	}

	return fonts
}

// Draws `layout` into the boxes it was made for, after checking each still stands as laid out. `self` is the command's
// own box (null for a command whose boxes are all named by place). `shareFonts`: the embedded faces /DA names go into
// the AcroForm's /DR (left out of a signed document, whose form dictionary a change must not touch).
export function installTextLayout(
	mupdf: MupdfModule,
	document: PDFDocument,
	layout: PdfTextLayout,
	self: PlacedBox | null,
	shareFonts: boolean
): void {
	const targets = layout.entries.map(entry => {
		const { index, page, annotation } = entryBox(document, entry, self)
		// A box named by place is one the command made, not laid out yet, or a member (collectTextLayout).
		const spec = (entry.self === true ? null : memberSpecOf(annotation)) ?? textSpecOf(annotation, pageRotation(page))

		if (spec === null || textSpecKey(spec) !== entry.key) throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

		return { index, annotation, spec }
	})

	if (new Set(targets.map(target => annotationId(target.annotation))).size !== targets.length)
		throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

	const source = new mupdf.PDFDocument(layout.bytes)

	try {
		if (source.countPages() !== targets.length) throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)

		// Every page fits its box before anything changes.
		targets.forEach(({ spec }, index) => {
			const page = source.loadPage(index)
			const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = page.getBounds()

			page.destroy()

			if (Math.abs(x1 - x0 - spec.width) > SIZE_TOLERANCE || Math.abs(y1 - y0 - spec.height) > SIZE_TOLERANCE)
				throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)
		})

		const map = document.newGraftMap()
		const shared = new Map<PdfEmbeddedTextFont, PDFObject>()

		try {
			targets.forEach(({ annotation, spec }, index) => {
				const page = source.loadPage(index)

				try {
					const form = graftPageForm(document, map, page)
					const matrix = turnMatrix(spec)

					if (matrix !== null) form.put("Matrix", matrix)

					attachTextForm(document, annotation, form)

					if (isEmbeddedTextFont(spec.font) && !shared.has(spec.font)) {
						const font = faceFont(form, textFontLabel(spec.font))

						if (font !== null) shared.set(spec.font, font)
					}
				} finally {
					page.destroy()
				}
			})
		} finally {
			map.destroy()
		}

		const known = laidOutPagesOf(document)

		for (const { index, spec } of targets) {
			if (!isEmbeddedTextFont(spec.font)) continue

			let pages = known.faces.get(spec.font)

			if (pages === undefined && !isShared(document, spec.font)) {
				pages = new Map()
				known.faces.set(spec.font, pages)
			}

			pages?.set(document.findPage(index).asIndirect(), index)
		}

		if (shareFonts && shared.size > 0) {
			const fonts = resourceFonts(document)

			for (const [face, font] of shared) fonts.put(textFontResource(face), font)
		}
	} finally {
		source.destroy()
	}
}

// Runs a command's change of text box `target` (null: it makes one, `created` names it afterwards) and gives the box
// its laid-out text: from `layout`, else the text it had when its layout stays as it was (a box never laid out here
// keeps MuPDF's appearance then). A box that needs a layout and got none is refused (TEXT_LAYOUT_NEEDED). `probe`
// instead hands the box to the layout request (nothing drawn).
export function withTextLayout<T>(
	context: {
		readonly mupdf: MupdfModule
		readonly document: PDFDocument
		readonly shareFonts: boolean
		readonly probe?: PdfTextProbe | undefined
	},
	target: PdfAnnotationRef | null,
	layout: PdfTextLayout | undefined,
	change: () => T,
	created: (outcome: T) => PdfAnnotationRef | null
): T {
	const { document } = context
	let before: { readonly form: PDFObject | null; readonly spec: TurnedTextSpec } | null = null

	if (target !== null) {
		const { page, annotation } = requireAnnotation(document, target)
		const spec = textSpecOf(annotation, pageRotation(page))

		if (spec !== null) before = { form: textFormOf(annotation), spec }
	}

	const outcome = change()
	const ref = created(outcome) ?? target

	if (ref === null) return outcome

	if (context.probe !== undefined) {
		context.probe([ref], true)

		return outcome
	}

	const box = placed(document, ref)

	if (layout !== undefined) {
		installTextLayout(context.mupdf, document, layout, box, context.shareFonts)

		return outcome
	}

	const spec = textSpecOf(box.annotation, pageRotation(box.page))

	if (spec === null || !needsTextLayout(spec.font, spec.text)) return outcome

	if (before !== null && sameLayout(before.spec, spec)) {
		// A box never laid out here keeps the appearance MuPDF gives it until its text, style or size changes.
		if (before.form !== null) attachTextForm(document, box.annotation, before.form)

		return outcome
	}

	throw new PdfAnnotationError("invalid", TEXT_LAYOUT_NEEDED)
}

// Gives the text boxes a command made (`made`, several at once: an import) their laid-out text from `layout`. Refused
// (TEXT_LAYOUT_NEEDED) when one needs a layout and none came, or (TEXT_LAYOUT_STALE) when the layout leaves one out.
// `probe` instead hands them to the layout request (nothing drawn).
export function layOutMade(
	context: {
		readonly mupdf: MupdfModule
		readonly document: PDFDocument
		readonly shareFonts: boolean
		readonly probe?: PdfTextProbe | undefined
	},
	made: readonly PdfAnnotationRef[],
	layout: PdfTextLayout | undefined
): void {
	const { document } = context

	if (context.probe !== undefined) {
		context.probe(made, false)

		return
	}

	const needing = made.filter(ref => {
		const { page, annotation } = requireAnnotation(document, ref)
		const spec = textSpecOf(annotation, pageRotation(page))

		return spec !== null && needsTextLayout(spec.font, spec.text)
	})

	if (layout === undefined) {
		if (needing.length > 0) throw new PdfAnnotationError("invalid", TEXT_LAYOUT_NEEDED)

		return
	}

	installTextLayout(context.mupdf, document, layout, null, context.shareFonts)

	if (needing.some(ref => textFormOf(requireAnnotation(document, ref).annotation) === null))
		throw new PdfAnnotationError("invalid", TEXT_LAYOUT_STALE)
}
