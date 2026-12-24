import type * as Mupdf from "mupdf"
import {
	detectFormFields,
	PDF_DETECT_MAX_CHARS,
	type DetectChar,
	type DetectLine,
	type DetectRule,
	type DetectVertical,
	type PdfDetectedField
} from "../../core/pdfedit/formDetect"
import { fieldNameBase, fieldNameProblem, PDF_FIELD_NAME_MAX, PDF_FIELD_TOOLTIP_MAX } from "../../core/pdfedit/formDesign"
import type { PdfRect } from "../../core/pdfedit/state"
import { addFormField, type PdfFormNames } from "./formDesign"
import type { MupdfModule } from "./protocol"

// Detecting a flat form's fields on a page (core/pdfedit/formDetect.ts) from what MuPDF reads of it: its text lines
// (horizontal ones) and its line art (stroked rectangles, rules and thin filled bars), then adding them.

// The most line art one page's detection reads (a drawing or a map draws far more, and is no form).
export const PDF_DETECT_MAX_SEGMENTS = 20_000
// A filled bar at most this thick is a rule.
const BAR = 2.5
// Edges within this of horizontal or vertical count as such.
const STRAIGHT = 0.5

type Point = readonly [number, number]

function quadBounds(quad: Mupdf.Quad): PdfRect {
	const xs = [quad[0], quad[2], quad[4], quad[6]]
	const ys = [quad[1], quad[3], quad[5], quad[7]]

	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

// The page's horizontal text lines, or null when it draws more than PDF_DETECT_MAX_CHARS characters (no form).
function textLines(page: Mupdf.PDFPage): DetectLine[] | null {
	const text = page.toStructuredText("preserve-whitespace")
	const lines: DetectLine[] = []
	let chars: DetectChar[] | null = null
	let count = 0

	try {
		text.walk({
			beginLine: (_bbox, wmode, direction) => {
				// Horizontal lines only: forms are filled across. Right-to-left text has the same direction.
				chars = wmode === 0 && Math.abs(direction[1]) < 0.01 && direction[0] > 0 ? [] : null
			},
			onChar: (c, _origin, _font, _size, quad) => {
				if (chars === null || ++count > PDF_DETECT_MAX_CHARS) return

				chars.push({ c, rect: quadBounds(quad) })
			},
			endLine: () => {
				if (chars !== null && chars.length > 0) lines.push({ chars })

				chars = null
			}
		})
	} finally {
		text.destroy()
	}

	return count > PDF_DETECT_MAX_CHARS ? null : lines
}

export interface LineArt {
	readonly boxes: PdfRect[]
	readonly rules: DetectRule[]
	readonly verticals: DetectVertical[]
}

// The subpaths of a path in page space: their points (at most `limit` in all, the rest dropped), and whether one closes
// or curves.
function subpaths(path: Mupdf.Path, ctm: Mupdf.Matrix, limit: number): { readonly points: Point[]; closed: boolean; curved: boolean }[] {
	const out: { points: Point[]; closed: boolean; curved: boolean }[] = []
	let current: { points: Point[]; closed: boolean; curved: boolean } | null = null
	let left = limit
	const at = (x: number, y: number): Point => [ctm[0] * x + ctm[2] * y + ctm[4], ctm[1] * x + ctm[3] * y + ctm[5]]
	const add = (x: number, y: number): boolean => {
		if (current === null) return false

		if (left <= 0) {
			// A cut subpath neither closes nor curves on.
			current = null

			return false
		}

		left--
		current.points.push(at(x, y))

		return true
	}

	path.walk({
		moveTo: (x, y) => {
			if (left <= 0) {
				current = null

				return
			}

			left--
			current = { points: [at(x, y)], closed: false, curved: false }
			out.push(current)
		},
		lineTo: (x, y) => {
			add(x, y)
		},
		curveTo: (_ax, _ay, _bx, _by, x, y) => {
			if (current !== null && add(x, y)) current.curved = true
		},
		closePath: () => {
			if (current !== null) current.closed = true
		}
	})

	return out
}

function straight(a: Point, b: Point): "h" | "v" | null {
	if (Math.abs(a[1] - b[1]) <= STRAIGHT && Math.abs(a[0] - b[0]) > STRAIGHT) return "h"
	if (Math.abs(a[0] - b[0]) <= STRAIGHT && Math.abs(a[1] - b[1]) > STRAIGHT) return "v"

	return null
}

function near(a: Point | undefined, b: Point | undefined): boolean {
	return a !== undefined && b !== undefined && Math.abs(a[0] - b[0]) <= STRAIGHT && Math.abs(a[1] - b[1]) <= STRAIGHT
}

// The axis-aligned rectangle a subpath of four corners draws (closed, or back at its start), or null.
function rectangleOf(points: readonly Point[], closed: boolean): PdfRect | null {
	const returns = points.length === 5 && near(points[0], points[4])
	const corners = returns ? points.slice(0, 4) : points

	if (corners.length !== 4 || !(closed || returns)) return null

	for (let index = 0; index < 4; index++) {
		const a = corners[index]
		const b = corners[(index + 1) % 4]

		if (a === undefined || b === undefined || straight(a, b) === null) return null
	}

	const xs = corners.map(point => point[0])
	const ys = corners.map(point => point[1])

	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

export function lineArt(mupdf: MupdfModule, page: Mupdf.PDFPage): LineArt {
	const art: LineArt = { boxes: [], rules: [], verticals: [] }
	let segments = 0
	const segment = (a: Point, b: Point): void => {
		const direction = straight(a, b)

		if (direction === "h") art.rules.push({ x0: Math.min(a[0], b[0]), x1: Math.max(a[0], b[0]), y: (a[1] + b[1]) / 2 })
		else if (direction === "v") art.verticals.push({ x: (a[0] + b[0]) / 2, y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]) })
	}
	const visit = (path: Mupdf.Path, ctm: Mupdf.Matrix, stroked: boolean): void => {
		if (segments >= PDF_DETECT_MAX_SEGMENTS) return

		// The budget bounds every subpath's points, so one path of many points stays within it too.
		for (const sub of subpaths(path, ctm, PDF_DETECT_MAX_SEGMENTS - segments)) {
			segments += sub.points.length

			if (sub.curved) continue

			const rect = rectangleOf(sub.points, sub.closed)

			if (rect !== null) {
				const width = rect[2] - rect[0]
				const height = rect[3] - rect[1]

				if (height <= BAR && width > BAR) art.rules.push({ x0: rect[0], x1: rect[2], y: (rect[1] + rect[3]) / 2 })
				else if (width <= BAR && height > BAR) art.verticals.push({ x: (rect[0] + rect[2]) / 2, y0: rect[1], y1: rect[3] })
				else if (stroked) {
					art.boxes.push(rect)
					art.verticals.push({ x: rect[0], y0: rect[1], y1: rect[3] }, { x: rect[2], y0: rect[1], y1: rect[3] })
				}

				continue
			}

			if (!stroked) continue

			for (let index = 1; index < sub.points.length; index++) {
				const a = sub.points[index - 1]
				const b = sub.points[index]

				if (a !== undefined && b !== undefined) segment(a, b)
			}
		}
	}
	const device = new mupdf.Device({
		fillPath: (path, _evenOdd, ctm) => {
			visit(path, ctm, false)
		},
		strokePath: (path, _stroke, ctm) => {
			visit(path, ctm, true)
		}
	})

	try {
		page.runPageContents(device, mupdf.Matrix.identity)
		device.close()
	} finally {
		device.destroy()
	}

	return art
}

function normalised(rect: Mupdf.Rect): PdfRect {
	return [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3]), Math.max(rect[0], rect[2]), Math.max(rect[1], rect[3])]
}

// The fields a page's drawing asks for (page space), none over a field it has.
export function detectPageFields(mupdf: MupdfModule, page: Mupdf.PDFPage): PdfDetectedField[] {
	const lines = textLines(page)

	if (lines === null) return []

	const art = lineArt(mupdf, page)

	return detectFormFields({
		box: normalised(page.getBounds()),
		lines,
		boxes: art.boxes,
		rules: art.rules,
		verticals: art.verticals,
		existing: page.getWidgets().map(widget => normalised(widget.getRect()))
	})
}

// A detected field's name: its label as a field name (periods and runs of spaces dropped), numbered when taken ("Name
// 2"); without a label, the next "Text<n>" or "Check Box<n>".
export function detectedFieldName(field: PdfDetectedField, taken: PdfFormNames): string {
	const kind = field.kind === "text" ? "text" : "checkbox"
	const base = field.label
		.replace(/\./gu, " ")
		.replace(/\s+/gu, " ")
		.trim()
		.slice(0, PDF_FIELD_NAME_MAX - 8)
		.trim()

	if (base.length === 0 || fieldNameProblem(base) !== null) return taken.numbered(fieldNameBase(kind), 1)
	if (!taken.clashes(base)) return base

	return taken.numbered(`${base} `, 2)
}

// Detects and adds the fields of one page; how many were added. `taken`: the form's names, kept current.
export function addDetectedFields(mupdf: MupdfModule, document: Mupdf.PDFDocument, page: Mupdf.PDFPage, taken: PdfFormNames): number {
	const found = detectPageFields(mupdf, page)

	for (const field of found) {
		addFormField(
			document,
			page,
			{
				kind: field.kind,
				rect: field.rect,
				name: detectedFieldName(field, taken),
				group: null,
				tooltip: field.label.slice(0, PDF_FIELD_TOOLTIP_MAX)
			},
			taken
		)
	}

	return found.length
}
