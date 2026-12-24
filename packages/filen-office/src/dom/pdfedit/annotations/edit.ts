import type { PDFAnnotation, PDFDocument, PDFObject, PDFPage } from "mupdf"
import {
	calloutEnd,
	clamp01,
	formatMeasure,
	mapPoint,
	measureAmount,
	normalizeRect,
	translateRect,
	type PdfAnnotationRef,
	type PdfLineEnding,
	type PdfMeasureKind,
	type PdfPoint,
	type PdfRect,
	type PdfRgb,
	type PdfTextAlign,
	type PdfTextFont
} from "../../../core/pdfedit/annotations"
import { textFontResource } from "../../../core/pdfedit/textFonts"
import { fontSize, TEXT_ALIGN } from "./create"
import {
	annotationId,
	appearanceFontName,
	checkRect,
	finite,
	mutableRect,
	mutableRgb,
	PdfAnnotationError,
	POINT_TYPES,
	RECT_TYPES,
	popupsOf,
	rectOf,
	removeFromAnnots,
	requireAnnotation,
	requireUnlocked,
	stampModified,
	textOf,
	userDelta
} from "./shared"
import { updateTurned } from "./stampTurn"

// Changing existing annotations. Each function is one command (the caller wraps it in one journal operation; a drag
// is one call at its end) and returns the pages it touched. Locked or read-only annotations are refused.

// The deepest reply chain deleted with its root.
const MAX_REPLY_DEPTH = 64

function points(annotation: PDFAnnotation): PdfPoint[][] {
	switch (annotation.getType()) {
		case "Ink":
			return annotation.getInkList()
		case "Line":
			return [annotation.getLine()]
		default:
			return [annotation.getVertices()]
	}
}

function setPoints(annotation: PDFAnnotation, next: PdfPoint[][]): void {
	const mutable = next.map(stroke => stroke.map(([x, y]): [number, number] => [x, y]))

	switch (annotation.getType()) {
		case "Ink":
			annotation.setInkList(mutable)
			break
		case "Line": {
			const [a, b] = mutable[0] ?? []

			if (a === undefined || b === undefined) throw new PdfAnnotationError("invalid", "line")

			annotation.setLine(a, b)
			break
		}
		default:
			annotation.setVertices(mutable[0] ?? [])
	}
}

function boundsOfPoints(all: readonly (readonly PdfPoint[])[]): PdfRect {
	let x0 = Infinity
	let y0 = Infinity
	let x1 = -Infinity
	let y1 = -Infinity

	for (const stroke of all) {
		for (const [x, y] of stroke) {
			x0 = Math.min(x0, x)
			y0 = Math.min(y0, y)
			x1 = Math.max(x1, x)
			y1 = Math.max(y1, y)
		}
	}

	return Number.isFinite(x0) ? [x0, y0, x1, y1] : [0, 0, 0, 0]
}

function movePopup(page: PDFPage, annotation: PDFAnnotation, dx: number, dy: number): void {
	const popup = annotation.getObject().get("Popup")
	const rect = popup.isNull() ? popup : popup.get("Rect")

	if (!rect.isArray() || rect.length !== 4) return

	const [ux, uy] = userDelta(page, dx, dy)

	popup.put(
		"Rect",
		[0, 1, 2, 3].map(index => rect.get(index).asNumber() + (index % 2 === 0 ? ux : uy))
	)
}

function editable(document: PDFDocument, ref: PdfAnnotationRef): { page: PDFPage; annotation: PDFAnnotation } {
	const found = requireAnnotation(document, ref)

	requireUnlocked(found.annotation)

	return found
}

// Moves an annotation by (dx, dy) points: its rect, or its points (ink, line, polygon), and a sticky note's popup with
// it. Text markups follow their text and are refused.
export function moveAnnotation(document: PDFDocument, ref: PdfAnnotationRef, dx: number, dy: number, now: Date): readonly number[] {
	const { page, annotation } = editable(document, ref)
	const type = annotation.getType()
	const x = finite(dx, "dx")
	const y = finite(dy, "dy")

	if (RECT_TYPES.has(type)) {
		annotation.setRect(mutableRect(translateRect(rectOf(annotation.getRect()), x, y)))

		if (type === "Text") movePopup(page, annotation, x, y)
	} else if (POINT_TYPES.has(type)) {
		setPoints(
			annotation,
			points(annotation).map(stroke => stroke.map(([px, py]): PdfPoint => [px + x, py + y]))
		)
	} else {
		throw new PdfAnnotationError("unsupported", `${type} annotations can't be moved`)
	}

	stampModified(annotation, now)
	updateTurned(annotation)

	return [ref.page]
}

// Points a callout's leader at `anchor`: its line runs from there to the middle of the box's side facing it, as
// addCallout draws it. Anything but a callout is refused.
export function setCalloutAnchor(document: PDFDocument, ref: PdfAnnotationRef, anchor: PdfPoint, now: Date): readonly number[] {
	const { annotation } = editable(document, ref)
	const line = annotation.getType() === "FreeText" ? annotation.getObject().get("CL") : null

	if (line === null || !line.isArray() || (line.length !== 4 && line.length !== 6))
		throw new PdfAnnotationError("unsupported", "only a callout has an anchor")

	const at: [number, number] = [finite(anchor[0], "anchor"), finite(anchor[1], "anchor")]
	const [endX, endY] = calloutEnd(rectOf(annotation.getRect()), at)

	annotation.setCalloutLine([at, [endX, endY]])
	stampModified(annotation, now)
	annotation.update()

	return [ref.page]
}

const MEASURE_KINDS: ReadonlyMap<string, PdfMeasureKind> = new Map([
	["LineDimension", "distance"],
	["PolyLineDimension", "perimeter"],
	["PolygonDimension", "area"]
])

// The keys of a number format formatMeasure reproduces (ISO 32000-2 §12.9.2, table 268): a unit, a factor, decimal
// display at the default precision of two places.
const PLAIN_FORMAT_KEYS: ReadonlySet<string> = new Set(["Type", "U", "C", "F", "D"])
const DEFAULT_PRECISION = 100

// The conversion factor and unit label of a /Measure array holding one plain decimal number format (as addMeasure
// writes). Null for anything formatMeasure would show differently: chained formats (feet then inches), fractions,
// another precision, separators, prefixes or suffixes, or an unreadable entry.
function numberFormat(formats: PDFObject): { readonly factor: number; readonly unit: string } | null {
	const only = formats.isArray() && formats.length === 1 ? formats.get(0) : null

	if (only === null || !only.isDictionary()) return null

	let plain = true

	only.forEach((_, key) => {
		if (typeof key !== "string" || !PLAIN_FORMAT_KEYS.has(key)) plain = false
	})

	const factor = only.get("C")
	const unit = textOf(only.get("U"))
	const display = only.get("F")
	const precision = only.get("D")

	if (
		!plain ||
		!factor.isNumber() ||
		!Number.isFinite(factor.asNumber()) ||
		unit === null ||
		!(display.isNull() || (display.isName() && display.asName() === "D")) ||
		!(precision.isNull() || (precision.isNumber() && precision.asNumber() === DEFAULT_PRECISION))
	)
		return null

	return { factor: factor.asNumber(), unit }
}

// A measurement's text measured again after its points changed (a resize), from its own rectilinear /Measure: the
// x-axis factor converts points, the distance or area format's factor and unit finish it. A measure with its own
// y-axis scale (/Y), or formats formatMeasure can't reproduce, keeps its text rather than lose its precision.
function remeasure(annotation: PDFAnnotation, all: readonly (readonly PdfPoint[])[]): void {
	const object = annotation.getObject()
	const intent = object.get("IT")
	const kind = intent.isName() ? MEASURE_KINDS.get(intent.asName()) : undefined
	const measure = object.get("Measure")

	if (kind === undefined || !measure.isDictionary() || textOf(measure.get("Subtype")) !== "RL" || !measure.get("Y").isNull()) return

	const axis = numberFormat(measure.get("X"))
	const shown = numberFormat(measure.get(kind === "area" ? "A" : "D"))

	if (axis === null || shown === null) return

	const value = measureAmount(kind, all[0] ?? [], axis.factor) * shown.factor

	annotation.setContents(formatMeasure(value, shown.unit))
}

// Gives an annotation the bounds `rect` (as listAnnotations reports them): a rect type takes it as its rect; a points
// type has its points scaled into it, keeping the margin its stroke adds around them. Sticky notes keep their icon
// size and only move.
export function resizeAnnotation(document: PDFDocument, ref: PdfAnnotationRef, rect: PdfRect, now: Date): readonly number[] {
	const { annotation } = editable(document, ref)
	const type = annotation.getType()
	const target = checkRect(rect)

	if (type === "Text") {
		const current = rectOf(annotation.getRect())

		return moveAnnotation(document, ref, target[0] - current[0], target[1] - current[1], now)
	}

	if (RECT_TYPES.has(type)) {
		annotation.setRect(mutableRect(target))
	} else if (POINT_TYPES.has(type)) {
		const all = points(annotation)
		const inner = boundsOfPoints(all)
		const outer = rectOf(annotation.getBounds())
		const to = normalizeRect([
			target[0] + (inner[0] - outer[0]),
			target[1] + (inner[1] - outer[1]),
			target[2] - (outer[2] - inner[2]),
			target[3] - (outer[3] - inner[3])
		])

		const next = all.map(stroke => stroke.map(point => mapPoint(point, inner, to)))

		setPoints(annotation, next)
		remeasure(annotation, next)
	} else {
		throw new PdfAnnotationError("unsupported", `${type} annotations can't be resized`)
	}

	stampModified(annotation, now)
	updateTurned(annotation)

	return [ref.page]
}

// What the popover and the text box toolbar change; omitted fields stay. `color` is a text box's text colour and
// every other type's stroke or markup colour; `fill` null removes a fill.
export interface PdfAnnotationStyle {
	readonly color?: PdfRgb
	readonly fill?: PdfRgb | null
	readonly opacity?: number
	readonly width?: number
	readonly font?: PdfTextFont
	readonly size?: number
	readonly align?: PdfTextAlign
	readonly lineEndings?: { readonly start: PdfLineEnding; readonly end: PdfLineEnding }
}

// Gives a text box the rect its changed text or style needs; only a text box takes one.
function fitRect(annotation: PDFAnnotation, rect: PdfRect | undefined): void {
	if (rect === undefined) return
	if (annotation.getType() !== "FreeText") throw new PdfAnnotationError("unsupported", "only a text box is fitted to its text")

	annotation.setRect(mutableRect(checkRect(rect)))
}

// `rect`: a text box's rect for its text in the new style.
export function setAnnotationStyle(
	document: PDFDocument,
	ref: PdfAnnotationRef,
	style: PdfAnnotationStyle,
	now: Date,
	rect?: PdfRect
): readonly number[] {
	const { annotation } = editable(document, ref)
	const type = annotation.getType()

	fitRect(annotation, rect)

	if (type === "FreeText") {
		const current = annotation.getDefaultAppearance()
		const font = style.font === undefined ? appearanceFontName(annotation) || current.font : textFontResource(style.font)
		const size = style.size === undefined ? current.size : fontSize(style.size)

		annotation.setDefaultAppearance(font, size, style.color === undefined ? current.color : mutableRgb(style.color))

		if (style.align !== undefined) annotation.setQuadding(TEXT_ALIGN[style.align])
	} else if (style.color !== undefined) {
		annotation.setColor(mutableRgb(style.color))
	}

	if (style.fill !== undefined && annotation.hasInteriorColor())
		annotation.setInteriorColor(style.fill === null ? [] : mutableRgb(style.fill))
	if (style.opacity !== undefined) annotation.setOpacity(clamp01(style.opacity))
	if (style.width !== undefined && annotation.hasBorder() && type !== "FreeText")
		annotation.setBorderWidth(Math.max(0, finite(style.width, "width")))
	if (style.lineEndings !== undefined && annotation.hasLineEndingStyles()) {
		annotation.setLineEndingStyles(style.lineEndings.start, style.lineEndings.end)
	}

	stampModified(annotation, now)
	updateTurned(annotation)

	return [ref.page]
}

// Replaces an annotation's text: a text box's shown text, or any annotation's note. Rich text is dropped (it would
// otherwise disagree with the new plain text). `rect`: a text box's rect for the new text.
export function setAnnotationText(
	document: PDFDocument,
	ref: PdfAnnotationRef,
	text: string,
	now: Date,
	rect?: PdfRect
): readonly number[] {
	const { annotation } = editable(document, ref)

	fitRect(annotation, rect)
	annotation.setContents(text)
	annotation.getObject().delete("RC")
	stampModified(annotation, now)
	updateTurned(annotation)

	return [ref.page]
}

// Deletes an annotation with every reply and review state of its thread on the page, and their popups.
export function deleteAnnotation(document: PDFDocument, ref: PdfAnnotationRef): readonly number[] {
	const { page, annotation } = editable(document, ref)
	const doomed = new Set([ref.id])
	const all = page.getAnnotations().slice()

	// Replies to anything doomed, until no new one joins (bounded by the chain depth).
	for (let depth = 0; depth < MAX_REPLY_DEPTH; depth++) {
		let grew = false

		for (const other of all) {
			const id = annotationId(other)

			// An inline reply (no object number) stays: 0 would doom every inline annotation of the page.
			if (id === 0) continue

			const parent = other.getObject().get("IRT")

			if (!doomed.has(id) && parent.isIndirect() && doomed.has(parent.asIndirect())) {
				doomed.add(id)
				grew = true
			}
		}

		if (!grew) break
	}

	const popups = popupsOf(page, doomed)

	for (const other of all) if (other !== annotation && doomed.has(annotationId(other))) page.deleteAnnotation(other)

	page.deleteAnnotation(annotation)
	removeFromAnnots(page, popups)

	return [ref.page]
}
