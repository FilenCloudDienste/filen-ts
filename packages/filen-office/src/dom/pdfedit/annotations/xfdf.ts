import type { Image, PDFAnnotation, PDFAnnotationBorderStyle, PDFDocument, PDFObject, PDFPage } from "mupdf"
import {
	rgbOf,
	type PdfAnnotationRef,
	type PdfRect,
	type PdfRgb,
	type PdfTextAlign,
	type PdfTextFont
} from "../../../core/pdfedit/annotations"
import { transformPoint, type PdfMatrix } from "../../../core/pdfedit/matrix"
import { needsTextLayout, textFontOfResource, textFontResource } from "../../../core/pdfedit/textFonts"
import {
	XFDF_MARKUPS,
	XFDF_MAX_APPEARANCE_DEPTH,
	XFDF_MAX_APPEARANCE_OBJECTS,
	XFDF_MAX_FORMATS,
	XFDF_SUBTYPES,
	type XfdfAnnotation,
	type XfdfBorderStyle,
	type XfdfMeasure,
	type XfdfNumberFormat,
	type XfdfObject,
	type XfdfSubtype
} from "../../../core/pdfedit/xfdf"
import { isFatalEngineError } from "../context"
import { pageRotation } from "../sign"
import { REPLY_FLAGS, STATE_FLAGS, dropPopup } from "./comments"
import { fontSize, setStampImageOf, TEXT_ALIGN } from "./create"
import { plainTextOf } from "./read"
import { annotationId, dateOf, FLAG_NO_ROTATE, loadPage, mutableRgb, readDefaultAppearance, textOf } from "./shared"
import { quarterTurn, updateTurned } from "./stampTurn"

// Comments to and from XFDF (core/pdfedit/xfdf.ts). XFDF geometry is the page's user space; MuPDF's annotation calls
// take page space, so each page's transform maps one to the other. An import is one command: replies follow their
// parents (by name), and an annotation the page already has is not imported again.

const SUBTYPES: ReadonlySet<string> = new Set(XFDF_SUBTYPES)
const ALIGNS: readonly PdfTextAlign[] = ["left", "center", "right"]
// An icon or stamp name as a PDF name may carry it.
const ICON_NAME = /^[A-Za-z0-9#_.-]{1,64}$/
// Border styles: /BS /S names to XFDF's and XFDF's to MuPDF's (ISO 32000-2 §12.5.4, table 168).
const BORDER_STYLE_NAMES: ReadonlyMap<string, XfdfBorderStyle> = new Map([
	["S", "solid"],
	["D", "dash"],
	["B", "bevelled"],
	["I", "inset"],
	["U", "underline"]
])
const MUPDF_BORDER_STYLES: Readonly<Record<XfdfBorderStyle, PDFAnnotationBorderStyle>> = {
	solid: "Solid",
	dash: "Dashed",
	bevelled: "Beveled",
	inset: "Inset",
	underline: "Underline"
}
// The keys of a /Measure and of its number formats XFDF carries; a measure with others is not exported (its value
// stays in its text).
const MEASURE_KEYS: ReadonlySet<string> = new Set(["Type", "Subtype", "R", "X", "Y", "D", "A"])
const FORMAT_KEYS: ReadonlySet<string> = new Set(["Type", "U", "C", "D", "F"])
const MEASURED: ReadonlySet<string> = new Set(["Line", "Polygon", "PolyLine"])
// The shapes that enclose their interior colour: visible by it alone.
const CLOSED: ReadonlySet<string> = new Set(["Square", "Circle", "Polygon"])

function transform(page: PDFPage): PdfMatrix {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = page.getTransform()

	return [a, b, c, d, e, f]
}

function mapRect(matrix: PdfMatrix, rect: PdfRect): [number, number, number, number] {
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

function mapPoints(matrix: PdfMatrix, values: readonly number[]): [number, number][] {
	const out: [number, number][] = []

	for (let index = 0; index + 1 < values.length; index += 2) {
		const [x, y] = transformPoint(matrix, values[index] ?? 0, values[index + 1] ?? 0)

		out.push([x, y])
	}

	return out
}

// --- Export ---

function numbersOf(object: PDFObject): number[] {
	const out: number[] = []

	if (!object.isArray()) return out

	for (let index = 0; index < object.length; index++) {
		const entry = object.get(index)

		if (entry.isNumber() && Number.isFinite(entry.asNumber())) out.push(entry.asNumber())
	}

	return out
}

function stringOf(object: PDFObject): string | null {
	return object.isString() ? object.asString() : null
}

function ownName(object: PDFObject): string | null {
	const name = stringOf(object.get("NM"))

	return name === "" ? null : name
}

// The name an annotation goes by in the file: its /NM, else one made of its object number (unique in the document).
function nameOf(object: PDFObject, id: number): string {
	return ownName(object) ?? `annot-${String(id)}`
}

// Earlier exports named every annotation written inline in its page (it has no object number) alike, and an import wrote
// that name as its /NM.
const INLINE_NAME = "annot-0"

// Names for one page's inline annotations, made of their kind and place: the same for every export of the file, and for
// an earlier export's entries as they are imported, but not for another file's.
function inlineNamer(): (kind: string, rect: PdfRect | null) => string {
	const repeats = new Map<string, number>()

	return (kind, rect) => {
		// Rounded as the file writes a rect.
		const base = [INLINE_NAME, kind, ...(rect ?? []).map(value => Math.round(value * 1000) / 1000)].join(" ")
		const repeat = repeats.get(base) ?? 0

		repeats.set(base, repeat + 1)

		return repeat === 0 ? base : `${base} #${String(repeat)}`
	}
}

// A page's annotations with the names they go by.
function namedAnnotations(page: PDFPage): { readonly annotation: PDFAnnotation; readonly name: string }[] {
	const inlineName = inlineNamer()

	return page.getAnnotations().map(annotation => {
		const object = annotation.getObject()
		const id = annotationId(annotation)

		return {
			annotation,
			name: id === 0 ? (ownName(object) ?? inlineName(annotation.getType(), rectOfObject(object))) : nameOf(object, id)
		}
	})
}

function rectOfObject(object: PDFObject): PdfRect | null {
	const values = numbersOf(object.get("Rect"))

	if (values.length !== 4) return null

	const [a = 0, b = 0, c = 0, d = 0] = values

	return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)]
}

function onlyKeys(object: PDFObject, keys: ReadonlySet<string>): boolean {
	let only = true

	object.forEach((_, key) => {
		if (typeof key !== "string" || !keys.has(key)) only = false
	})

	return only
}

// A /Measure number format array as XFDF carries it; null when it holds anything XFDF does not.
function formatsOf(object: PDFObject): XfdfNumberFormat[] | null {
	if (object.isNull()) return []
	if (!object.isArray() || object.length > XFDF_MAX_FORMATS) return null

	const out: XfdfNumberFormat[] = []

	for (let index = 0; index < object.length; index++) {
		const entry = object.get(index)

		if (!entry.isDictionary() || !onlyKeys(entry, FORMAT_KEYS)) return null

		const factor = entry.get("C")
		const unit = textOf(entry.get("U"))
		const precision = entry.get("D")
		const display = textOf(entry.get("F"))

		if (!factor.isNumber() || !Number.isFinite(factor.asNumber())) return null
		if (!(precision.isNull() || (precision.isNumber() && precision.asNumber() > 0))) return null
		if (!(display === null || display === "D" || display === "F" || display === "R" || display === "T")) return null

		out.push({ unit: unit ?? "", factor: factor.asNumber(), precision: precision.isNumber() ? precision.asNumber() : null, display })
	}

	return out
}

// A rectilinear /Measure as XFDF carries it, or null.
function measureOf(object: PDFObject): XfdfMeasure | null {
	const measure = object.get("Measure")

	if (!measure.isDictionary() || !onlyKeys(measure, MEASURE_KEYS)) return null

	const subtype = measure.get("Subtype")

	if (!(subtype.isNull() || textOf(subtype) === "RL")) return null

	const axis = formatsOf(measure.get("X"))
	const yAxis = formatsOf(measure.get("Y"))
	const distance = formatsOf(measure.get("D"))
	const area = formatsOf(measure.get("A"))

	if (axis === null || axis.length === 0 || yAxis === null || distance === null || area === null) return null

	return { rate: textOf(measure.get("R")) ?? "", axis, yAxis, distance, area }
}

// The image XObject an image stamp's normal appearance draws (MuPDF's form: one image, nothing else), or null.
function pictureOf(object: PDFObject): PDFObject | null {
	const normal = object.get("AP").get("N")

	if (!normal.isStream()) return null

	const xobjects = normal.get("Resources").get("XObject")
	const found: PDFObject[] = []

	if (xobjects.isDictionary())
		xobjects.forEach(value => {
			found.push(value)
		})

	const [only] = found

	return found.length === 1 && only !== undefined && textOf(only.get("Subtype")) === "Image" ? only : null
}

// A PDF object as XFDF's appearance element carries it: references followed (a cycle, or more than the caps allow,
// gives null), streams with their data as the file holds it.
class AppearanceWriter {
	private count = 0
	private readonly path = new Set<number>()

	private entries(object: PDFObject, depth: number): [string, XfdfObject][] | null {
		const out: [string, XfdfObject][] = []
		let failed = false

		object.forEach((value, key) => {
			if (failed || typeof key !== "string" || key === "Length") return

			const entry = this.object(value, depth + 1)

			if (entry === null) failed = true
			else if (entry.type !== "null") out.push([key, entry])
		})

		return failed ? null : out
	}

	object(object: PDFObject, depth: number): XfdfObject | null {
		if (depth > XFDF_MAX_APPEARANCE_DEPTH || ++this.count > XFDF_MAX_APPEARANCE_OBJECTS) return null

		const reference = object.isIndirect() ? object.asIndirect() : null

		if (reference !== null) {
			if (this.path.has(reference)) return null

			this.path.add(reference)
		}

		try {
			return this.direct(object, depth)
		} finally {
			if (reference !== null) this.path.delete(reference)
		}
	}

	// The colour table of an Indexed colour space held as a string: bytes, which XFDF's string (text) would change. As a
	// stream, the table's other form (ISO 32000-2 §8.6.6.3), they stay as they are.
	private palette(table: PDFObject): XfdfObject | null {
		if (++this.count > XFDF_MAX_APPEARANCE_OBJECTS) return null

		return { type: "stream", entries: [], data: table.asByteString(), raw: true }
	}

	private direct(object: PDFObject, depth: number): XfdfObject | null {
		if (object.isStream()) {
			const entries = this.entries(object, depth)

			return entries === null ? null : { type: "stream", entries, data: object.readRawStream().asUint8Array().slice(), raw: true }
		}

		if (object.isDictionary()) {
			const entries = this.entries(object, depth)

			return entries === null ? null : { type: "dict", entries }
		}

		if (object.isArray()) {
			const items: XfdfObject[] = []
			const indexed = object.length === 4 && ["Indexed", "I"].includes(textOf(object.get(0)) ?? "")

			for (let index = 0; index < object.length; index++) {
				const value = object.get(index)
				const item = indexed && index === 3 && value.isString() ? this.palette(value) : this.object(value, depth + 1)

				if (item === null) return null

				items.push(item)
			}

			return { type: "array", items }
		}

		if (object.isBoolean()) return { type: "bool", value: object.asBoolean() }
		if (object.isInteger()) return { type: "int", value: object.asNumber() }
		if (object.isNumber()) return Number.isFinite(object.asNumber()) ? { type: "fixed", value: object.asNumber() } : null
		if (object.isName()) return { type: "name", value: object.asName() }
		if (object.isString()) return { type: "string", value: object.asString() }

		return { type: "null" }
	}
}

// An image stamp's normal appearance as XFDF carries it; null when it cannot be read (the stamp is then not exported:
// no stamp name says what it shows).
function stampAppearance(object: PDFObject): XfdfObject | null {
	try {
		const normal = new AppearanceWriter().object(object.get("AP").get("N"), 0)

		return normal?.type === "stream" ? normal : null
	} catch (error) {
		if (isFatalEngineError(error)) throw error

		return null
	}
}

// How far a point is from the edge of `box`, inside or out.
function edgeDistance(box: PdfRect, x: number, y: number): number {
	const [x0, y0, x1, y1] = box
	const outside = Math.hypot(Math.max(x0 - x, 0, x - x1), Math.max(y0 - y, 0, y - y1))

	return outside > 0 ? outside : Math.min(x - x0, x1 - x, y - y0, y1 - y)
}

// /RD as XFDF's fringe: left, top, right, bottom, the order ISO 32000-1 (§12.5.6.8, §12.5.6.6) gives /RD. MuPDF
// writes and reads it as a rect's corners instead (left, bottom, right, top), which for a callout it makes is uneven
// at top and bottom: the order whose text box the callout line ends on is taken. Null without /RD.
function fringeOf(rd: readonly number[], rect: PdfRect, callout: readonly number[]): readonly [number, number, number, number] | null {
	if (rd.length !== 4) return null

	const [left = 0, top = 0, right = 0, bottom = 0] = rd
	const spec = [left, top, right, bottom] as const
	const x = callout.at(-2)
	const y = callout.at(-1)

	if (top === bottom || x === undefined || y === undefined) return spec

	const [x0, y0, x1, y1] = rect
	const box = (fringe: readonly [number, number, number, number]): PdfRect => [
		x0 + fringe[0],
		y0 + fringe[3],
		x1 - fringe[2],
		y1 - fringe[1]
	]
	const swapped = [left, bottom, right, top] as const

	return edgeDistance(box(swapped), x, y) < edgeDistance(box(spec), x, y) ? swapped : spec
}

function exported(annotation: PDFAnnotation, name: string, page: number): XfdfAnnotation | null {
	const type = annotation.getType()

	if (!SUBTYPES.has(type)) return null

	const subtype = type as XfdfSubtype
	const object = annotation.getObject()
	const rect = rectOfObject(object)

	if (rect === null) return null

	const intent = object.get("IT")
	// An image stamp: so marked, or drawn as one picture (MuPDF also names it /Draft, which is not what it shows).
	const imageStamp = subtype === "Stamp" && ((intent.isName() && intent.asName() === "StampImage") || pictureOf(object) !== null)
	const appearance = imageStamp ? stampAppearance(object) : null

	if (imageStamp && appearance === null) return null

	const markup = annotation.hasAuthor()
	const parent = object.get("IRT")
	const opacity = object.get("CA")
	const line = numbersOf(object.get("L"))
	const ink = object.get("InkList")
	const strokes: number[][] = []

	if (ink.isArray()) for (let index = 0; index < ink.length; index++) strokes.push(numbersOf(ink.get(index)))

	const endings = annotation.hasLineEndingStyles() ? annotation.getLineEndingStyles() : null
	const freeText = subtype === "FreeText"
	const border = object.get("BS")
	const borderStyle = border.isDictionary() ? (BORDER_STYLE_NAMES.get(textOf(border.get("S")) ?? "") ?? null) : null
	const effect = object.get("BE")
	const cloudy = effect.isDictionary() && textOf(effect.get("S")) === "C"
	const intensity = cloudy ? effect.get("I") : null
	const callout = freeText ? numbersOf(object.get("CL")) : []
	const hasCallout = callout.length === 4 || callout.length === 6
	const fringe = fringeOf(numbersOf(object.get("RD")), rect, hasCallout ? callout : [])
	const caption = object.get("Cap")

	return {
		subtype,
		page,
		rect,
		fringe,
		name,
		author: markup ? annotation.getAuthor() : "",
		subject: annotation.hasSubject() ? annotation.getSubject() : "",
		contents: plainTextOf(annotation),
		created: markup ? dateOf(() => annotation.getCreationDate()) : null,
		modified: markup ? dateOf(() => annotation.getModificationDate()) : null,
		color: rgbOf(annotation.getColor()),
		interiorColor: annotation.hasInteriorColor() ? rgbOf(annotation.getInteriorColor()) : null,
		opacity: opacity.isNumber() ? Math.min(1, Math.max(0, opacity.asNumber())) : null,
		width: annotation.hasBorder() ? annotation.getBorderWidth() : null,
		flags: annotation.getFlags(),
		inReplyTo: parent.isIndirect() ? nameOf(parent, parent.asIndirect()) : null,
		replyType: parent.isIndirect() ? (textOf(object.get("RT")) === "Group" ? "group" : "reply") : null,
		stateModel: textOf(object.get("StateModel")),
		state: textOf(object.get("State")),
		icon: !imageStamp && annotation.hasIcon() ? annotation.getIcon() : null,
		quads: XFDF_MARKUPS.has(subtype) ? numbersOf(object.get("QuadPoints")) : [],
		ink: subtype === "Ink" ? strokes.filter(stroke => stroke.length >= 2) : [],
		vertices: subtype === "Polygon" || subtype === "PolyLine" ? numbersOf(object.get("Vertices")) : [],
		line: subtype === "Line" && line.length === 4 ? [line[0] ?? 0, line[1] ?? 0, line[2] ?? 0, line[3] ?? 0] : null,
		lineEndings: endings === null || (subtype !== "Line" && subtype !== "PolyLine") ? null : [endings.start, endings.end],
		defaultAppearance: freeText ? stringOf(object.get("DA")) : null,
		align: freeText ? (ALIGNS[annotation.getQuadding()] ?? "left") : null,
		intent: imageStamp ? "StampImage" : intent.isName() ? intent.asName() : null,
		borderStyle,
		dashes: borderStyle === "dash" ? numbersOf(border.get("D")) : [],
		cloudy: intensity === null ? null : intensity.isNumber() ? Math.min(2, Math.max(0, intensity.asNumber())) : 0,
		callout: hasCallout ? callout : [],
		calloutEnding: hasCallout ? annotation.getCalloutStyle() : null,
		caption: subtype === "Line" && caption.isBoolean() ? caption.asBoolean() : null,
		measure: MEASURED.has(subtype) ? measureOf(object) : null,
		appearance
	}
}

// The annotations of page `index` XFDF exchanges (every comment kind with its replies and review states; links,
// widgets, popups, file attachments and others are not comments).
export function readXfdfPage(document: PDFDocument, index: number): XfdfAnnotation[] {
	const out: XfdfAnnotation[] = []

	for (const { annotation, name } of namedAnnotations(loadPage(document, index))) {
		const entry = exported(annotation, name, index)

		if (entry !== null) out.push(entry)
	}

	return out
}

// --- Import ---

// A FreeText default appearance's face, size and colour ("/Helv 12 Tf 1 0 0 rg"): one of the faces a text box offers
// (any other as Helvetica), black when no colour is given.
function appearanceOf(da: string | null): { font: PdfTextFont; size: number; color: PdfRgb } {
	const read = readDefaultAppearance(da ?? "")
	const size = read.size ?? 12
	const color = read.color === null ? null : rgbOf(read.color)

	return {
		font: textFontOfResource(read.font) ?? "Helv",
		size: Number.isFinite(size) && size > 0 ? size : 12,
		color: color ?? [0, 0, 0]
	}
}

// Whether `entry` is drawn as itself: a thread's first annotation, or a member of a group (/RT /Group: the strikeout
// of a replaced text, a grouped shape), which is part of its parent's look. Replies and review states are notes.
function drawnAsIs(entry: XfdfAnnotation): boolean {
	return entry.inReplyTo === null || (entry.replyType === "group" && (entry.stateModel === null || entry.state === null))
}

// Whether importing `entry` makes a text box whose text takes a layout in embedded fonts (textAppearance.ts): a
// bundled face, or text its face cannot show.
export function xfdfNeedsTextLayout(entry: XfdfAnnotation): boolean {
	return entry.subtype === "FreeText" && drawnAsIs(entry) && needsTextLayout(appearanceOf(entry.defaultAppearance).font, entry.contents)
}

// A page's annotations by name: by /NM (and those this import made), and those without one by the name an export gives
// them (nameOf), which only an annotation of the same kind at the same place answers (the name is an object number,
// which another file gives some other annotation).
interface PageNames {
	readonly named: Map<string, PDFAnnotation>
	readonly unnamed: Map<string, PDFAnnotation>
	// Those an entry named INLINE_NAME may be: each stands for one entry, and is taken out once found.
	readonly inline: PDFAnnotation[]
}

function pageNames(page: PDFPage): PageNames {
	const named = new Map<string, PDFAnnotation>()
	const unnamed = new Map<string, PDFAnnotation>()
	const inline: PDFAnnotation[] = []

	for (const { annotation, name } of namedAnnotations(page)) {
		const own = ownName(annotation.getObject()) !== null

		if (own) named.set(name, annotation)
		else unnamed.set(name, annotation)

		if (own ? name === INLINE_NAME : annotationId(annotation) === 0) inline.push(annotation)
	}

	return { named, unnamed, inline }
}

// `entries` with a name of its own (inlineNamer) for each one named INLINE_NAME. A reply to that name goes to the page's
// last thread under it: only an annotation an import gave the name can have replies, and it was added after the page's
// own.
function withInlineNames(entries: readonly XfdfAnnotation[]): readonly XfdfAnnotation[] {
	if (!entries.some(entry => entry.name === INLINE_NAME)) return entries

	const namers = new Map<number, ReturnType<typeof inlineNamer>>()
	const parents = new Map<number, string>()
	const renamed = entries.map(entry => {
		if (entry.name !== INLINE_NAME) return entry

		const inlineName = namers.get(entry.page) ?? inlineNamer()
		const name = inlineName(entry.subtype, entry.rect)

		namers.set(entry.page, inlineName)

		if (entry.inReplyTo === null || !parents.has(entry.page)) parents.set(entry.page, name)

		return { ...entry, name }
	})

	return renamed.map(entry => (entry.inReplyTo === INLINE_NAME ? { ...entry, inReplyTo: parents.get(entry.page) ?? INLINE_NAME } : entry))
}

function repliesTo(annotation: PDFAnnotation, parent: PDFAnnotation): boolean {
	const irt = annotation.getObject().get("IRT")

	return irt.isIndirect() && irt.asIndirect() === annotationId(parent)
}

// `rect` less its fringe (left, top, right, bottom, as XFDF orders it), or `rect` when nothing would be left.
function withinFringe(rect: PdfRect, fringe: XfdfAnnotation["fringe"]): PdfRect {
	const [x0, y0, x1, y1] = rect
	const [left, top, right, bottom] = fringe ?? [0, 0, 0, 0]

	return x1 - x0 > left + right && y1 - y0 > top + bottom ? [x0 + left, y0 + bottom, x1 - right, y1 - top] : rect
}

// Whether two rects are the same, to the rounding of a written one.
function sameRect(a: PdfRect, b: PdfRect): boolean {
	return a.every((value, index) => Math.abs(value - (b[index] ?? Number.NaN)) < 0.01)
}

// Whether `annotation` is the one `entry` was exported from, or made from it: same kind, same /Rect (a shape that was
// imported has a wider fringe, about the same shape), and for a reply the same parent.
function sameAnnotation(annotation: PDFAnnotation, entry: XfdfAnnotation, parent: PDFAnnotation | null): boolean {
	if (annotation.getType() !== entry.subtype) return false

	const object = annotation.getObject()
	const rect = rectOfObject(object)

	if (rect === null) return false

	if (!sameRect(rect, entry.rect)) {
		const drawn = withinFringe(rect, fringeOf(numbersOf(object.get("RD")), rect, []))

		if (!sameRect(drawn, withinFringe(entry.rect, entry.fringe))) return false
	}

	return parent === null || repliesTo(annotation, parent)
}

function applyCommon(document: PDFDocument, annotation: PDFAnnotation, entry: XfdfAnnotation, now: Date): void {
	const object = annotation.getObject()

	if (entry.color !== null) annotation.setColor(mutableRgb(entry.color))
	// A filled shape without a border colour has no border: MuPDF starts every shape with a red one.
	else if (entry.interiorColor !== null && CLOSED.has(entry.subtype)) annotation.setColor([])

	if (entry.interiorColor !== null && annotation.hasInteriorColor()) annotation.setInteriorColor(mutableRgb(entry.interiorColor))
	if (entry.width !== null && annotation.hasBorder() && entry.subtype !== "FreeText") annotation.setBorderWidth(entry.width)
	if (entry.opacity !== null) annotation.setOpacity(entry.opacity)
	if (entry.contents !== "") annotation.setContents(entry.contents)
	if (entry.author !== "") annotation.setAuthor(entry.author)
	if (entry.subject !== "" && annotation.hasSubject()) annotation.setSubject(entry.subject)
	if (entry.name !== null) object.put("NM", document.newString(entry.name))

	annotation.setCreationDate(new Date(entry.created ?? entry.modified ?? now.getTime()))
	annotation.setModificationDate(new Date(entry.modified ?? entry.created ?? now.getTime()))
}

// A /Measure dictionary from its XFDF form.
function measureDictionary(document: PDFDocument, measure: XfdfMeasure): PDFObject {
	const formats = (list: readonly XfdfNumberFormat[]): PDFObject => {
		const array = document.newArray()

		for (const format of list) {
			const entry = document.newDictionary()

			entry.put("Type", document.newName("NumberFormat"))
			entry.put("U", document.newString(format.unit))
			entry.put("C", format.factor)

			if (format.precision !== null) entry.put("D", format.precision)
			if (format.display !== null) entry.put("F", document.newName(format.display))

			array.push(entry)
		}

		return array
	}
	const object = document.newDictionary()

	object.put("Type", document.newName("Measure"))
	object.put("Subtype", document.newName("RL"))
	object.put("R", document.newString(measure.rate))
	object.put("X", formats(measure.axis))

	if (measure.yAxis.length > 0) object.put("Y", formats(measure.yAxis))
	if (measure.distance.length > 0) object.put("D", formats(measure.distance))
	if (measure.area.length > 0) object.put("A", formats(measure.area))

	return object
}

// What the annotation is for and how its border is drawn: intent, border style and dashes, cloudy effect, a callout's
// leader, a line's caption and a measurement's scale.
function applyStructure(document: PDFDocument, annotation: PDFAnnotation, entry: XfdfAnnotation, matrix: PdfMatrix): void {
	const object = annotation.getObject()

	// Written as a name: the binding's intent list has no PolyLineDimension.
	if (entry.intent !== null) object.put("IT", document.newName(entry.intent))

	if (annotation.hasBorder()) {
		if (entry.borderStyle !== null) annotation.setBorderStyle(MUPDF_BORDER_STYLES[entry.borderStyle])
		if (entry.borderStyle === "dash" && entry.dashes.length > 0) annotation.setBorderDashPattern([...entry.dashes])
	}

	if (entry.cloudy !== null && annotation.hasBorderEffect()) {
		annotation.setBorderEffect("Cloudy")
		annotation.setBorderEffectIntensity(entry.cloudy)
	}

	if (entry.subtype === "FreeText" && entry.callout.length > 0) {
		annotation.setCalloutLine(mapPoints(matrix, entry.callout))
		annotation.setCalloutStyle(entry.calloutEnding ?? "None")
	}

	if (entry.subtype === "Line" && entry.caption !== null) annotation.setLineCaption(entry.caption)
	if (entry.measure !== null && MEASURED.has(entry.subtype)) object.put("Measure", measureDictionary(document, entry.measure))
}

function iconOf(entry: XfdfAnnotation, fallback: string): string {
	return entry.icon !== null && ICON_NAME.test(entry.icon) ? entry.icon : fallback
}

// The rect an annotation is drawn in: its rect less its fringe (MuPDF adds that back as it draws). A framed text
// box is set half its border smaller: MuPDF grows it by that once as it draws (as addCallout does).
function innerRect(entry: XfdfAnnotation): PdfRect {
	const inner = withinFringe(entry.rect, entry.fringe)

	if (entry.subtype !== "FreeText" || entry.width === null || entry.width <= 0) return inner

	const inset = Math.min(entry.width / 2, (inner[2] - inner[0]) / 4, (inner[3] - inner[1]) / 4)

	return [inner[0] + inset, inner[1] + inset, inner[2] - inset, inner[3] - inset]
}

function entryOf(entries: readonly (readonly [string, XfdfObject])[], key: string): XfdfObject | undefined {
	return entries.find(([name]) => name === key)?.[1]
}

// The image an image stamp's appearance draws (one image XObject, nothing else, as pictureOf reads a stamp; a form
// that draws one form, as other editors nest it, is looked through), or null: an appearance MuPDF cannot keep (it draws
// a stamp's appearance anew from its name or picture).
function appearancePicture(normal: XfdfObject): XfdfObject | null {
	for (let form: XfdfObject = normal; form.type === "stream";) {
		const resources = entryOf(form.entries, "Resources")
		const xobjects = resources?.type === "dict" ? entryOf(resources.entries, "XObject") : undefined
		const only = xobjects?.type === "dict" && xobjects.entries.length === 1 ? xobjects.entries[0]?.[1] : undefined

		if (only?.type !== "stream") return null

		const subtype = entryOf(only.entries, "Subtype")

		if (subtype?.type !== "name") return null
		if (subtype.value === "Image") return only
		if (subtype.value !== "Form") return null

		form = only
	}

	return null
}

// `object` built in `document`; each stream is a new object, its number added to `made`. Decoded data loses the
// filters it no longer has.
function pdfObjectOf(document: PDFDocument, object: XfdfObject, made: number[]): PDFObject {
	const dictionary = (entries: readonly (readonly [string, XfdfObject])[], decoded: boolean): PDFObject => {
		const out = document.newDictionary()

		for (const [key, value] of entries)
			if (!(decoded && (key === "Filter" || key === "DecodeParms"))) out.put(key, pdfObjectOf(document, value, made))

		return out
	}

	switch (object.type) {
		case "null":
			return document.newNull()
		case "bool":
			return document.newBoolean(object.value)
		case "int":
			return document.newInteger(object.value)
		case "fixed":
			return document.newReal(object.value)
		case "name":
			return document.newName(object.value)
		case "string":
			return document.newString(object.value)
		case "array": {
			const out = document.newArray()

			for (const item of object.items) out.push(pdfObjectOf(document, item, made))

			return out
		}
		case "dict":
			return dictionary(object.entries, false)
		case "stream": {
			const stream = document.addRawStream(object.data, dictionary(object.entries, !object.raw))

			made.push(stream.asIndirect())

			return stream
		}
	}
}

// Draws the picture `normal` (an image stamp's appearance) holds as the stamp's own; throws when it does not decode.
// The objects built to read it are dropped again: MuPDF stores the picture anew.
function placePicture(document: PDFDocument, annotation: PDFAnnotation, normal: XfdfObject): void {
	const picture = appearancePicture(normal)
	const made: number[] = []
	let image: Image | null = null

	if (picture === null) throw new Error("no picture")

	try {
		image = document.loadImage(pdfObjectOf(document, picture, made))
		setStampImageOf(document, annotation, image)
	} finally {
		image?.destroy()

		for (const number of made) document.deleteObject(number)
	}
}

// The quarter turn an imported stamp is drawn with: its appearance's own, or for a stamp drawn from its name the
// page's, upright. One whose rect lies across the page as the reader sees it was placed before the page was turned. On
// a page at 0 or 180 only a rect of exactly the shape MuPDF gives a named stamp (190 by 50), on end, shows that; which
// way it was turned is not known, so it is taken as placed at 90, which keeps its size.
// One flagged NoRotate stays unturned: viewers undo the page's turn for it (ISO 32000-2 §12.5.3).
function stampTurn(page: PDFPage, entry: XfdfAnnotation): number {
	if (entry.appearance?.type === "stream" && appearancePicture(entry.appearance) !== null) {
		const matrix = entryOf(entry.appearance.entries, "Matrix")
		const items = matrix?.type === "array" ? matrix.items : []

		return quarterTurn(items.map(item => (item.type === "int" || item.type === "fixed" ? item.value : 0)))
	}

	if (((entry.flags ?? 0) & FLAG_NO_ROTATE) !== 0) return 0

	const rotation = pageRotation(page)
	const [x0, y0, x1, y1] = entry.rect
	const width = x1 - x0
	const height = y1 - y0

	if (rotation % 180 !== 0) return width > height ? 0 : rotation

	return height > 0 && Math.abs((width / height) * (190 / 50) - 1) < 0.01 ? 90 : rotation
}

// An annotation drawn as itself (drawnAsIs), made on `page` from `entry`.
function createDrawn(document: PDFDocument, page: PDFPage, entry: XfdfAnnotation, now: Date): PDFAnnotation | null {
	const picture = entry.subtype === "Stamp" && entry.appearance !== null && appearancePicture(entry.appearance) !== null

	// An image stamp without a picture MuPDF can draw is left out, never placed as a named stamp it is not.
	if (entry.subtype === "Stamp" && entry.intent === "StampImage" && !picture) return null

	const matrix = transform(page)
	const annotation = page.createAnnotation(entry.subtype)

	switch (entry.subtype) {
		case "Highlight":
		case "Underline":
		case "StrikeOut":
		case "Squiggly": {
			const quads: [number, number, number, number, number, number, number, number][] = []

			for (let index = 0; index + 7 < entry.quads.length; index += 8) {
				const points = mapPoints(matrix, entry.quads.slice(index, index + 8)).flat()
				const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0, g = 0, h = 0] = points

				quads.push([a, b, c, d, e, f, g, h])
			}

			annotation.setQuadPoints(quads)

			break
		}
		case "Ink":
			annotation.setInkList(entry.ink.map(stroke => mapPoints(matrix, stroke)))

			break
		case "Polygon":
		case "PolyLine":
			annotation.setVertices(mapPoints(matrix, entry.vertices))

			break
		case "Line": {
			const [a, b] = mapPoints(matrix, entry.line ?? [])

			if (a === undefined || b === undefined) {
				page.deleteAnnotation(annotation)

				return null
			}

			annotation.setLine(a, b)

			break
		}
		default:
			annotation.setRect(mapRect(matrix, innerRect(entry)))
	}

	if (entry.lineEndings !== null && annotation.hasLineEndingStyles()) annotation.setLineEndingStyles(...entry.lineEndings)

	if (entry.subtype === "FreeText") {
		const style = appearanceOf(entry.defaultAppearance)

		annotation.setDefaultAppearance(textFontResource(style.font), fontSize(style.size), mutableRgb(style.color))
		annotation.setQuadding(TEXT_ALIGN[entry.align ?? "left"])
		annotation.setBorderWidth(entry.width ?? 0)
	} else if (entry.subtype === "Text") {
		annotation.setIcon(iconOf(entry, "Comment"))
	} else if (picture && entry.appearance !== null) {
		// The picture, never the stamp name MuPDF gives an image stamp. A picture that does not decode is left out.
		try {
			placePicture(document, annotation, entry.appearance)
		} catch (error) {
			if (isFatalEngineError(error)) throw error

			page.deleteAnnotation(annotation)

			return null
		}
	} else if (entry.subtype === "Stamp") {
		annotation.setIcon(iconOf(entry, "Draft"))
	}

	applyStructure(document, annotation, entry, matrix)

	if (entry.flags !== null) annotation.setFlags(entry.flags)

	applyCommon(document, annotation, entry, now)

	return annotation
}

const REPLY_SIDE = 16

// A reply or review state to `parent` (on `page`), as the Comments panel makes them.
function createReply(document: PDFDocument, page: PDFPage, parent: PDFAnnotation, entry: XfdfAnnotation, now: Date): PDFAnnotation {
	const state = entry.stateModel !== null && entry.state !== null
	const parentRect = parent.hasRect() ? parent.getRect() : parent.getBounds()
	const x = Math.min(parentRect[0], parentRect[2])
	const y = Math.min(parentRect[1], parentRect[3])
	const reply = page.createAnnotation("Text")
	const object = reply.getObject()

	reply.setRect([x, y, x + REPLY_SIDE, y + REPLY_SIDE])
	object.put("IRT", parent.getObject())
	object.put("RT", document.newName(entry.replyType === "group" ? "Group" : "R"))
	reply.setFlags(state ? STATE_FLAGS : REPLY_FLAGS)
	dropPopup(page, reply)

	if (state) {
		object.put("StateModel", document.newString(entry.stateModel ?? ""))
		object.put("State", document.newString(entry.state ?? ""))
	}

	applyCommon(document, reply, entry, now)

	return reply
}

interface Placed {
	readonly page: number
	readonly annotation: PDFAnnotation
}

// An annotation's name on a page, and on whichever page it is: a name is unique on its page only (ISO 32000-2
// §12.5.2), so a duplicated page repeats the names of the first.
function onPage(page: number, name: string): string {
	return `${String(page)} ${name}`
}

function anywhere(name: string): string {
	return `* ${name}`
}

// Imports the entries `given` into the document: every thread's first annotation, then the replies whose parent is in
// the file or already on the page, each after its parent. Entries on pages the document does not have, and those already there
// (by /NM, or for an annotation without one by the name its export gave it), are left out. Returns the pages changed;
// `onTextBox` is told of each text box made (whose text may need a layout in embedded fonts: textAppearance.ts).
export function importXfdf(
	document: PDFDocument,
	given: readonly XfdfAnnotation[],
	now: Date,
	onTextBox?: (ref: PdfAnnotationRef) => void
): number[] {
	const entries = withInlineNames(given)
	const count = document.countPages()
	const names = new Map<number, PageNames>()
	const touched = new Set<number>()
	const namesOf = (index: number): PageNames => {
		let found = names.get(index)

		if (found === undefined) {
			found = pageNames(loadPage(document, index))
			names.set(index, found)
		}

		return found
	}
	// Where each entry was made or found, by its name on its page and (the first of that name) anywhere.
	const placed = new Map<string, Placed>()
	const place = (entry: XfdfAnnotation, at: Placed): void => {
		if (entry.name === null) return

		placed.set(onPage(entry.page, entry.name), at)

		if (!placed.has(anywhere(entry.name))) placed.set(anywhere(entry.name), at)
		// A reply made on its parent's page does not take its name from that page's own.
		if (at.page === entry.page) namesOf(at.page).named.set(entry.name, at.annotation)
	}
	// The annotation `page` has under `name`; `entry` is the one exported under it, when known, and `parent` the
	// annotation that entry replies to.
	const onItsPage = (name: string, page: number, entry?: XfdfAnnotation, parent: PDFAnnotation | null = null): Placed | null => {
		if (page >= count) return null

		const { named, unnamed, inline } = namesOf(page)
		const known = named.get(name)

		if (known !== undefined) return { page, annotation: known }
		if (entry === undefined) return null

		if (name.startsWith(`${INLINE_NAME} `)) {
			const at = inline.findIndex(candidate => sameAnnotation(candidate, entry, parent))
			const [annotation] = at === -1 ? [] : inline.splice(at, 1)

			return annotation === undefined ? null : { page, annotation }
		}

		const annotation = unnamed.get(name)

		return annotation !== undefined && sameAnnotation(annotation, entry, parent) ? { page, annotation } : null
	}
	const finish = (entry: XfdfAnnotation, page: number, annotation: PDFAnnotation, turn: number): void => {
		updateTurned(annotation, turn)
		touched.add(page)

		if (annotation.getType() === "FreeText") onTextBox?.({ page, id: annotationId(annotation) })

		place(entry, { page, annotation })
	}

	for (const entry of entries) {
		if (entry.inReplyTo !== null || entry.page >= count) continue

		const existing = entry.name === null ? null : onItsPage(entry.name, entry.page, entry)

		if (existing !== null) {
			place(entry, existing)

			continue
		}

		const page = loadPage(document, entry.page)
		const annotation = createDrawn(document, page, entry, now)

		if (annotation !== null) finish(entry, entry.page, annotation, stampTurn(page, entry))
	}

	// Replies breadth-first from those whose parent is placed: each reply is visited once, its own replies queued after it.
	// A parent is the one of that name on the reply's page, else on any other.
	const inFile = new Set(entries.flatMap(entry => (entry.name === null ? [] : [onPage(entry.page, entry.name)])))
	const waiting = new Map<string, XfdfAnnotation[]>()
	const queue: XfdfAnnotation[] = []
	const parentKey = (entry: XfdfAnnotation, name: string): string => {
		const own = onPage(entry.page, name)

		return inFile.has(own) ? own : anywhere(name)
	}
	const parentOf = (entry: XfdfAnnotation): Placed | null =>
		entry.inReplyTo === null ? null : (onItsPage(entry.inReplyTo, entry.page) ?? placed.get(parentKey(entry, entry.inReplyTo)) ?? null)

	for (const entry of entries) {
		if (entry.inReplyTo === null) continue

		if (parentOf(entry) !== null) {
			queue.push(entry)

			continue
		}

		const key = parentKey(entry, entry.inReplyTo)
		const siblings = waiting.get(key)

		if (siblings === undefined) waiting.set(key, [entry])
		else siblings.push(entry)
	}

	const release = (entry: XfdfAnnotation): void => {
		if (entry.name === null) return

		for (const key of [onPage(entry.page, entry.name), anywhere(entry.name)]) {
			for (const reply of waiting.get(key) ?? []) queue.push(reply)

			waiting.delete(key)
		}
	}

	// The annotation a reply already is: on its own page, or on its parent's, where an import puts it.
	const existingReply = (entry: XfdfAnnotation, parent: Placed): Placed | null => {
		if (entry.name === null) return null

		const own = placed.get(onPage(entry.page, entry.name)) ?? onItsPage(entry.name, entry.page, entry, parent.annotation)

		if (own !== null || parent.page === entry.page) return own

		const moved = onItsPage(entry.name, parent.page)

		return moved !== null && repliesTo(moved.annotation, parent.annotation) ? moved : null
	}

	for (let next = 0; next < queue.length; next++) {
		const entry = queue[next]
		const parent = entry === undefined ? null : parentOf(entry)

		if (entry === undefined || parent === null) continue

		const existing = existingReply(entry, parent)

		if (existing !== null) {
			place(entry, existing)
			release(entry)

			continue
		}

		if (!drawnAsIs(entry)) {
			finish(entry, parent.page, createReply(document, loadPage(document, parent.page), parent.annotation, entry, now), 0)
			release(entry)

			continue
		}

		if (entry.page >= count) continue

		const page = loadPage(document, entry.page)
		const member = createDrawn(document, page, entry, now)

		if (member === null) continue

		// A group is on one page: a member of another page's stands alone where it was drawn.
		if (parent.page === entry.page) {
			member.getObject().put("IRT", parent.annotation.getObject())
			member.getObject().put("RT", document.newName("Group"))
		}

		finish(entry, entry.page, member, stampTurn(page, entry))
		release(entry)
	}

	return [...touched].sort((a, b) => a - b)
}
