import type { Image, PDFAnnotation, PDFDocument, PDFObject } from "mupdf"
import type { MupdfModule } from "../protocol"
import {
	calloutEnd,
	clamp01,
	measureLabel,
	measureMinPoints,
	measureUnitLabel,
	PDF_MAX_VERTICES,
	unitsPerPoint,
	type PdfAnnotationRef,
	type PdfLineEnding,
	type PdfMeasureKind,
	type PdfMeasureUnit,
	type PdfMarkupKind,
	type PdfPoint,
	type PdfPresetStamp,
	type PdfQuad,
	type PdfRect,
	type PdfRgb,
	type PdfTextAlign,
	type PdfTextFont
} from "../../../core/pdfedit/annotations"
import { textFontResource } from "../../../core/pdfedit/textFonts"
import { pageRotation } from "../sign"
import {
	annotationId,
	checkRect,
	finite,
	loadPage,
	mutableRect,
	mutableRgb,
	PdfAnnotationError,
	requireAnnotation,
	requireUnlocked,
	stampCreated,
	stampModified
} from "./shared"
import { updateTurned } from "./stampTurn"

// Creating annotations. Each function is one command: it mutates the document (the caller wraps it in one journal
// operation), regenerates the new annotation's appearance, and returns the created ref and the pages it touched.

export interface PdfCreated {
	readonly ref: PdfAnnotationRef
	readonly pages: readonly number[]
}

// Who and when, for every created annotation.
export interface PdfAuthored {
	readonly page: number
	readonly author: string
	readonly now: Date
}

export const TEXT_ALIGN: Readonly<Record<PdfTextAlign, number>> = { left: 0, center: 1, right: 2 }

const DEFAULT_HIGHLIGHT: PdfRgb = [1, 0.85, 0]
const DEFAULT_INK: PdfRgb = [0, 0, 0]
const DEFAULT_NOTE: PdfRgb = [1, 0.85, 0]
const DEFAULT_SHAPE: PdfRgb = [0.9, 0, 0]
const DEFAULT_MEASURE: PdfRgb = [0, 0.35, 0.8]
// A sticky note's icon is drawn this size whatever its rect.
const NOTE_SIDE = 20
// A text box's text size bounds (points).
const MIN_FONT_SIZE = 4
const MAX_FONT_SIZE = 144
const MAX_STROKES = 1000

function created(annotation: PDFAnnotation, page: number, turn = 0): PdfCreated {
	updateTurned(annotation, turn)

	return { ref: { page, id: annotationId(annotation) }, pages: [page] }
}

function checkPoints(points: readonly PdfPoint[]): [number, number][] {
	if (points.length === 0 || points.length > PDF_MAX_VERTICES) throw new PdfAnnotationError("invalid", "stroke size")

	return points.map(([x, y]) => [finite(x, "point"), finite(y, "point")])
}

function strokesOf(strokes: readonly (readonly PdfPoint[])[]): [number, number][][] {
	if (strokes.length === 0 || strokes.length > MAX_STROKES) throw new PdfAnnotationError("invalid", "stroke count")

	return strokes.map(checkPoints)
}

export interface PdfTextBoxStyle {
	readonly font: PdfTextFont
	readonly size: number
	readonly color: PdfRgb
	readonly align: PdfTextAlign
}

export function fontSize(size: number): number {
	return Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, finite(size, "size")))
}

// A text box (FreeText) of plain text in `rect`, without border or fill. MuPDF draws text a standard face shows; any
// other text, or a bundled face, is drawn from a layout made ahead (textAppearance.ts).
export function addTextBox(
	document: PDFDocument,
	input: PdfAuthored & PdfTextBoxStyle & { readonly rect: PdfRect; readonly text: string; readonly opacity?: number }
): PdfCreated {
	const annotation = loadPage(document, input.page).createAnnotation("FreeText")

	annotation.setRect(mutableRect(checkRect(input.rect)))
	annotation.setContents(input.text)
	annotation.setDefaultAppearance(textFontResource(input.font), fontSize(input.size), mutableRgb(input.color))
	annotation.setQuadding(TEXT_ALIGN[input.align])
	annotation.setBorderWidth(0)

	if (input.opacity !== undefined) annotation.setOpacity(clamp01(input.opacity))

	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

export interface PdfStrokeStyle {
	readonly color?: PdfRgb
	readonly width?: number
	readonly opacity?: number
}

function applyStroke(annotation: PDFAnnotation, style: PdfStrokeStyle, fallback: PdfRgb): void {
	annotation.setColor(mutableRgb(style.color ?? fallback))
	annotation.setBorderWidth(Math.max(0, finite(style.width ?? 1, "width")))

	if (style.opacity !== undefined) annotation.setOpacity(clamp01(style.opacity))
}

// A freehand drawing (Ink) of one or more strokes, each a polyline in page space (already smoothed by the tool).
export function addInk(
	document: PDFDocument,
	input: PdfAuthored & PdfStrokeStyle & { readonly strokes: readonly (readonly PdfPoint[])[] }
): PdfCreated {
	const annotation = loadPage(document, input.page).createAnnotation("Ink")

	annotation.setInkList(strokesOf(input.strokes))
	applyStroke(annotation, { ...input, width: input.width ?? 2 }, DEFAULT_INK)
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

// One more stroke on an existing drawing (the ink tool's next stroke: one journal operation per stroke).
export function addInkStroke(document: PDFDocument, ref: PdfAnnotationRef, stroke: readonly PdfPoint[], now: Date): readonly number[] {
	const { annotation } = requireAnnotation(document, ref)

	if (annotation.getType() !== "Ink") throw new PdfAnnotationError("unsupported", "not an ink annotation")

	requireUnlocked(annotation)

	const strokes = annotation.getInkList()

	if (strokes.length >= MAX_STROKES) throw new PdfAnnotationError("invalid", "stroke count")

	annotation.setInkList([...strokes, checkPoints(stroke)])
	stampModified(annotation, now)
	annotation.update()

	return [ref.page]
}

function quadOf(quad: PdfQuad): [number, number, number, number, number, number, number, number] {
	const [a, b, c, d, e, f, g, h] = quad

	return [
		finite(a, "quad"),
		finite(b, "quad"),
		finite(c, "quad"),
		finite(d, "quad"),
		finite(e, "quad"),
		finite(f, "quad"),
		finite(g, "quad"),
		finite(h, "quad")
	]
}

// A text markup over quads (from the structured text's highlight of a drag), with an optional note.
export function addTextMarkup(
	document: PDFDocument,
	input: PdfAuthored & {
		readonly kind: PdfMarkupKind
		readonly quads: readonly PdfQuad[]
		readonly color?: PdfRgb
		readonly opacity?: number
		readonly text?: string
	}
): PdfCreated {
	if (input.quads.length === 0) throw new PdfAnnotationError("invalid", "no quads")

	const annotation = loadPage(document, input.page).createAnnotation(input.kind)

	annotation.setQuadPoints(input.quads.map(quadOf))
	annotation.setColor(mutableRgb(input.color ?? DEFAULT_HIGHLIGHT))

	if (input.opacity !== undefined) annotation.setOpacity(clamp01(input.opacity))
	if (input.text !== undefined && input.text !== "") annotation.setContents(input.text)

	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

// A callout's frame width (points).
const CALLOUT_BORDER = 1

// A callout: a text box (as addTextBox, framed) with a leader line from `anchor`, the spot it points at, to the middle
// of the box's side nearest that spot (FreeText intent FreeTextCallout with /CL, ISO 32000-2 §12.5.6.6). Moving or
// resizing the box later keeps the anchor and re-ends the leader on the box.
export function addCallout(
	document: PDFDocument,
	input: PdfAuthored & PdfTextBoxStyle & { readonly rect: PdfRect; readonly text: string; readonly anchor: PdfPoint }
): PdfCreated {
	const rect = checkRect(input.rect)
	const [anchor] = checkPoints([input.anchor])

	if (anchor === undefined) throw new PdfAnnotationError("invalid", "anchor")

	const annotation = loadPage(document, input.page).createAnnotation("FreeText")
	// MuPDF grows a framed box by half its border once: the box is set that much smaller to end up at `rect`.
	const inset = Math.min(CALLOUT_BORDER / 2, (rect[2] - rect[0]) / 4, (rect[3] - rect[1]) / 4)

	annotation.setRect([rect[0] + inset, rect[1] + inset, rect[2] - inset, rect[3] - inset])
	annotation.setContents(input.text)
	annotation.setDefaultAppearance(textFontResource(input.font), fontSize(input.size), mutableRgb(input.color))
	annotation.setQuadding(TEXT_ALIGN[input.align])
	annotation.setIntent("FreeTextCallout")
	const [endX, endY] = calloutEnd(rect, anchor)

	annotation.setCalloutLine([anchor, [endX, endY]])
	annotation.setCalloutStyle("OpenArrow")
	annotation.setBorderWidth(CALLOUT_BORDER)
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

function verticesOf(points: readonly PdfPoint[], least: number): [number, number][] {
	if (points.length < least || points.length > PDF_MAX_VERTICES) throw new PdfAnnotationError("invalid", "vertex count")

	return checkPoints(points)
}

// A polygon (closed, filled with `fill` when given; drawn with a cloudy border when `cloud`, intent PolygonCloud) or
// a polyline (open, with line endings) through `vertices`.
export function addPolyShape(
	document: PDFDocument,
	input: PdfAuthored &
		PdfStrokeStyle & {
			readonly kind: "Polygon" | "PolyLine"
			readonly vertices: readonly PdfPoint[]
			readonly fill?: PdfRgb | null
			readonly cloud?: boolean
			readonly start?: PdfLineEnding
			readonly end?: PdfLineEnding
		}
): PdfCreated {
	const polygon = input.kind === "Polygon"
	const vertices = verticesOf(input.vertices, polygon ? 3 : 2)

	if (!polygon && (input.cloud === true || (input.fill !== undefined && input.fill !== null)))
		throw new PdfAnnotationError("invalid", "a polyline has no fill or cloud")

	const annotation = loadPage(document, input.page).createAnnotation(input.kind)

	annotation.setVertices(vertices)
	applyStroke(annotation, input, DEFAULT_SHAPE)

	if (polygon) {
		if (input.fill !== undefined && input.fill !== null) annotation.setInteriorColor(mutableRgb(input.fill))

		if (input.cloud === true) {
			annotation.setIntent("PolygonCloud")
			annotation.setBorderEffect("Cloudy")
			annotation.setBorderEffectIntensity(1)
		}
	} else {
		annotation.setLineEndingStyles(input.start ?? "None", input.end ?? "None")
	}

	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

const MEASURE_INTENT: Readonly<Record<PdfMeasureKind, string>> = {
	distance: "LineDimension",
	perimeter: "PolyLineDimension",
	area: "PolygonDimension"
}

// The /Measure dictionary of a measurement at the page's real size (ISO 32000-2 §12.9.2, a rectilinear measure): the
// x-axis number format converts points to `unit`, the distance and area formats name the unit they show.
function measureDictionary(document: PDFDocument, unit: PdfMeasureUnit): PDFObject {
	const format = (label: string, factor: number): PDFObject => {
		const entry = document.newDictionary()

		entry.put("Type", document.newName("NumberFormat"))
		entry.put("U", document.newString(label))
		entry.put("C", factor)
		entry.put("D", 100)

		return entry
	}
	const one = (label: string): PDFObject => {
		const array = document.newArray()

		array.push(format(label, 1))

		return array
	}
	const axis = document.newArray()

	axis.push(format(unit, unitsPerPoint(unit)))

	const measure = document.newDictionary()

	measure.put("Type", document.newName("Measure"))
	measure.put("Subtype", document.newName("RL"))
	measure.put("R", document.newString(`1 ${unit} = 1 ${unit}`))
	measure.put("X", axis)
	measure.put("D", one(unit))
	measure.put("A", one(measureUnitLabel("area", unit)))

	return measure
}

// A measurement: a distance (a dimension line with the length as its caption), a perimeter (a polyline) or an area (a
// polygon) through page-space `points`, measured at the page's real size in `unit`. The measured value is its text.
export function addMeasure(
	document: PDFDocument,
	input: PdfAuthored &
		PdfStrokeStyle & { readonly kind: PdfMeasureKind; readonly points: readonly PdfPoint[]; readonly unit: PdfMeasureUnit }
): PdfCreated {
	const points = verticesOf(input.points, measureMinPoints(input.kind))

	if (input.kind === "distance") {
		const [a, b] = points

		if (points.length !== 2 || a === undefined || b === undefined) throw new PdfAnnotationError("invalid", "a distance has two ends")

		if (a[0] === b[0] && a[1] === b[1]) throw new PdfAnnotationError("invalid", "a distance has two distinct ends")
	}

	const label = measureLabel(input.kind, points, input.unit)
	const page = loadPage(document, input.page)
	let annotation: PDFAnnotation

	if (input.kind === "distance") {
		const [a, b] = points

		if (a === undefined || b === undefined) throw new PdfAnnotationError("invalid", "line")

		annotation = page.createAnnotation("Line")
		annotation.setLine(a, b)
		annotation.setLineEndingStyles("OpenArrow", "OpenArrow")
		annotation.setLineCaption(true)
	} else {
		annotation = page.createAnnotation(input.kind === "area" ? "Polygon" : "PolyLine")
		annotation.setVertices(points)
	}

	applyStroke(annotation, input, DEFAULT_MEASURE)
	annotation.setContents(label)

	const object = annotation.getObject()

	// Written as names: the binding's intent list has no PolyLineDimension.
	object.put("IT", document.newName(MEASURE_INTENT[input.kind]))
	object.put("Measure", measureDictionary(document, input.unit))
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

// A rectangle or ellipse in `rect`: stroked in `color`, filled with `fill` when given.
export function addShape(
	document: PDFDocument,
	input: PdfAuthored & PdfStrokeStyle & { readonly kind: "Square" | "Circle"; readonly rect: PdfRect; readonly fill?: PdfRgb | null }
): PdfCreated {
	const annotation = loadPage(document, input.page).createAnnotation(input.kind)

	annotation.setRect(mutableRect(checkRect(input.rect)))
	applyStroke(annotation, input, DEFAULT_SHAPE)

	if (input.fill !== undefined && input.fill !== null) annotation.setInteriorColor(mutableRgb(input.fill))

	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

// A line from `from` to `to` with its line endings (an arrow: "None" → "OpenArrow").
export function addLine(
	document: PDFDocument,
	input: PdfAuthored &
		PdfStrokeStyle & { readonly from: PdfPoint; readonly to: PdfPoint; readonly start?: PdfLineEnding; readonly end?: PdfLineEnding }
): PdfCreated {
	const [a, b] = checkPoints([input.from, input.to])

	if (a === undefined || b === undefined) throw new PdfAnnotationError("invalid", "line")

	const annotation = loadPage(document, input.page).createAnnotation("Line")

	annotation.setLine(a, b)
	annotation.setLineEndingStyles(input.start ?? "None", input.end ?? "None")
	applyStroke(annotation, input, DEFAULT_SHAPE)
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}

// Image size limits for a stamp: the decoded pixmap lives in the engine heap.
const MAX_STAMP_PIXELS = 25_000_000

// Draws `bytes` (an encoded image: PNG, JPEG, …) as a stamp's picture and marks it an image stamp. /IT is written as a
// name: the binding's setIntent writes null for StampImage.
function setStampPicture(mupdf: MupdfModule, document: PDFDocument, annotation: PDFAnnotation, bytes: Uint8Array): void {
	const image = new mupdf.Image(bytes)

	try {
		setStampImageOf(document, annotation, image)
	} finally {
		image.destroy()
	}
}

// Draws `image` (the caller's to destroy) as a stamp's picture and marks it an image stamp.
export function setStampImageOf(document: PDFDocument, annotation: PDFAnnotation, image: Image): void {
	if (image.getWidth() * image.getHeight() > MAX_STAMP_PIXELS) throw new PdfAnnotationError("invalid", "image too large")

	annotation.getObject().put("IT", document.newName("StampImage"))
	annotation.setStampImage(image)
}

// An image stamp: `image` is the encoded file (PNG, JPEG, …; HEIC converted by the host first) drawn into `rect`.
// The caller keeps `rect` at the image's aspect ratio. Like every stamp, it is upright as the reader sees the page.
export function addImageStamp(
	mupdf: MupdfModule,
	document: PDFDocument,
	input: PdfAuthored & { readonly rect: PdfRect; readonly image: Uint8Array; readonly opacity?: number }
): PdfCreated {
	const page = loadPage(document, input.page)
	const annotation = page.createAnnotation("Stamp")

	try {
		annotation.setRect(mutableRect(checkRect(input.rect)))
		setStampPicture(mupdf, document, annotation, input.image)
	} catch (error) {
		page.deleteAnnotation(annotation)

		throw error
	}

	if (input.opacity !== undefined) annotation.setOpacity(clamp01(input.opacity))

	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page, pageRotation(page))
}

// A standard stamp ("Approved", "Draft", …) placed in `rect` as given (the caller keeps the stamp's aspect).
export function addPresetStamp(
	document: PDFDocument,
	input: PdfAuthored & { readonly rect: PdfRect; readonly name: PdfPresetStamp }
): PdfCreated {
	const page = loadPage(document, input.page)
	const annotation = page.createAnnotation("Stamp")

	annotation.setIcon(input.name)
	annotation.setRect(mutableRect(checkRect(input.rect)))
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page, pageRotation(page))
}

// A sticky note (Text with its popup) whose icon's top-left is `at`, carrying `text`.
export function addStickyNote(
	document: PDFDocument,
	input: PdfAuthored & { readonly at: PdfPoint; readonly text: string; readonly color?: PdfRgb }
): PdfCreated {
	const x = finite(input.at[0], "point")
	const y = finite(input.at[1], "point")
	const annotation = loadPage(document, input.page).createAnnotation("Text")

	annotation.setRect([x, y, x + NOTE_SIDE, y + NOTE_SIDE])
	annotation.setIcon("Comment")
	annotation.setColor(mutableRgb(input.color ?? DEFAULT_NOTE))
	annotation.setContents(input.text)
	stampCreated(annotation, input.author, input.now)

	return created(annotation, input.page)
}
