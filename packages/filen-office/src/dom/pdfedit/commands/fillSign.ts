import {
	PDF_SIGNATURE_MAX_POINTS,
	PDF_SIGNATURE_MAX_STROKES,
	type PdfPageRect,
	type PdfSignatureRole,
	type PdfVisualSignature
} from "../../../core/pdfedit/visualSignature"
import { PdfEngineRefusal } from "../context"
import { insertedImageBytes } from "../pages/organise"
import { fillTextFont, isFillFont, needsTextLayout } from "../../../core/pdfedit/textFonts"
import { addFillMark, addFillText, placeVisualSignature, type PdfFillFont, type PdfFillMark, type PdfRgb } from "../fillSign"
import { annotationId } from "../annotations/shared"
import type { PdfTextLayout } from "../annotations/textAppearance"
import { guarded, laidOut, MAX_AUTHOR, parseLayout } from "./annotations"
import {
	isFiniteNumber,
	isIndex,
	isRecord,
	isText,
	parseRect,
	parseRgb,
	requirePage,
	type PdfCommandContext,
	type PdfCommandTable
} from "./types"

// Fill & Sign marks on a page through the Fill & Sign block (fillSign/annotations.ts): typed text, a check mark /
// cross / dot, and a visual signature or initials (a picture of a signature, not a certificate signature). Each is one
// journal operation adding one annotation with the user's author name (empty: none) and the time. Boxes are MuPDF page
// space (points, origin at the top left of the page box, y down), clamped to the page.

export interface PdfFillPlacement {
	// 0-based page.
	readonly page: number
	readonly box: PdfPageRect
	// The annotation's author; "" writes none.
	readonly author: string
}

export interface PdfFillSignCommands {
	"fillSign.text": PdfFillPlacement & {
		readonly text: string
		readonly font: PdfFillFont
		readonly size: number
		readonly color: PdfRgb
		// Laid out ahead for a bundled face, or text a standard face cannot show (annotations/textAppearance.ts).
		readonly layout?: PdfTextLayout
	}
	"fillSign.mark": PdfFillPlacement & { readonly mark: PdfFillMark; readonly color: PdfRgb }
	"fillSign.signature": PdfFillPlacement & { readonly role: PdfSignatureRole; readonly signature: PdfVisualSignature }
}

const MAX_TEXT = 100_000
// Points: the largest page side PDF allows (14,400 user units).
const MAX_COORDINATE = 14_400
const MIN_SIZE = 1
const MAX_FONT_SIZE = 1000
// A signature picture is a small PNG (the dialog makes at most a few hundred KiB).
const MAX_PNG_BYTES = 4 * 1024 * 1024
const MAX_SIGNATURE_SIDE = 100_000
const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const MARKS: readonly PdfFillMark[] = ["check", "cross", "dot"]

function isFiniteIn(value: unknown, min: number, max: number): value is number {
	return isFiniteNumber(value) && value >= min && value <= max
}

function parseBox(value: unknown): PdfPageRect | null {
	const box = parseRect(value, -MAX_COORDINATE, MAX_COORDINATE)

	return box !== null && box[2] - box[0] >= MIN_SIZE && box[3] - box[1] >= MIN_SIZE ? box : null
}

function parsePlacement(args: unknown): PdfFillPlacement | null {
	if (!isRecord(args) || !isIndex(args["page"]) || !isText(args["author"], MAX_AUTHOR)) return null

	const box = parseBox(args["box"])

	return box === null ? null : { page: args["page"], box, author: args["author"] }
}

function isPng(bytes: Uint8Array): boolean {
	return PNG_MAGIC.every((byte, index) => bytes[index] === byte)
}

function parseSignature(value: unknown): PdfVisualSignature | null {
	if (!isRecord(value)) return null

	const width = value["width"]
	const height = value["height"]

	if (!isFiniteIn(width, Number.MIN_VALUE, MAX_SIGNATURE_SIDE) || !isFiniteIn(height, Number.MIN_VALUE, MAX_SIGNATURE_SIDE)) return null

	if (value["kind"] === "image") {
		const png = value["png"]

		return png instanceof Uint8Array && png.length <= MAX_PNG_BYTES && isPng(png) ? { kind: "image", png, width, height } : null
	}

	const strokes = value["strokes"]

	if (value["kind"] !== "strokes" || !Array.isArray(strokes) || strokes.length === 0 || strokes.length > PDF_SIGNATURE_MAX_STROKES)
		return null

	const valid = strokes.every(
		(stroke: unknown) =>
			Array.isArray(stroke) &&
			stroke.length >= 2 &&
			stroke.length % 2 === 0 &&
			// One point more than strokes are thinned to: saved signatures may hold it.
			stroke.length <= (PDF_SIGNATURE_MAX_POINTS + 1) * 2 &&
			stroke.every(coordinate => isFiniteIn(coordinate, -MAX_SIGNATURE_SIDE, MAX_SIGNATURE_SIDE))
	)

	return valid ? { kind: "strokes", width, height, strokes: strokes as number[][] } : null
}

// The page and the box clamped to its bounds; refused when the box lies outside it.
function placeOn(
	context: PdfCommandContext,
	placement: PdfFillPlacement
): { readonly page: ReturnType<PdfCommandContext["page"]>; readonly box: PdfPageRect } {
	requirePage(context, placement.page)

	const page = context.page(placement.page)
	const [bx0, by0, bx1, by1] = page.getBounds()
	const [x0, y0, x1, y1] = placement.box
	const box: PdfPageRect = [Math.max(x0, bx0), Math.max(y0, by0), Math.min(x1, bx1), Math.min(y1, by1)]

	if (box[2] - box[0] < MIN_SIZE || box[3] - box[1] < MIN_SIZE) throw new PdfEngineRefusal("badRequest", "the box is outside the page")

	return { page, box }
}

export const FILL_SIGN_COMMANDS: PdfCommandTable<PdfFillSignCommands> = {
	"fillSign.text": {
		tool: "annotate",
		parse: args => {
			const placement = parsePlacement(args)
			const color = isRecord(args) ? parseRgb(args["color"]) : null

			if (placement === null || color === null || !isRecord(args)) return null

			const text = args["text"]
			const font = args["font"]
			const size = args["size"]

			const layout = parseLayout(args)

			return isText(text, MAX_TEXT) && text.trim() !== "" && isFillFont(font) && isFiniteIn(size, 1, MAX_FONT_SIZE) && layout.ok
				? { ...placement, text, font, size, color, ...(layout.value === undefined ? {} : { layout: layout.value }) }
				: null
		},
		bytes: args => args.layout?.bytes.byteLength ?? 0,
		// The box is new: its arguments alone decide whether it needs a layout.
		mayLayOutText: args => needsTextLayout(fillTextFont(args.font), args.text),
		run: (context, args) => {
			const { page, box } = placeOn(context, args)
			let made: { readonly page: number; readonly id: number } | null = null

			return guarded(context, () =>
				laidOut(
					context,
					null,
					args.layout,
					() => {
						const annotation = addFillText(page, {
							box,
							text: args.text,
							font: args.font,
							size: args.size,
							color: args.color,
							author: args.author,
							date: context.now()
						})

						made = { page: args.page, id: annotationId(annotation) }

						return [args.page]
					},
					() => made
				)
			)
		}
	},
	"fillSign.mark": {
		tool: "annotate",
		parse: args => {
			const placement = parsePlacement(args)
			const color = isRecord(args) ? parseRgb(args["color"]) : null
			const mark = isRecord(args) ? MARKS.find(candidate => candidate === args["mark"]) : undefined

			return placement === null || color === null || mark === undefined ? null : { ...placement, mark, color }
		},
		run: (context, args) => {
			const { page, box } = placeOn(context, args)

			addFillMark(page, { box, mark: args.mark, color: args.color, author: args.author, date: context.now() })

			return [args.page]
		}
	},
	"fillSign.signature": {
		tool: "visualSign",
		parse: args => {
			const placement = parsePlacement(args)

			if (placement === null || !isRecord(args)) return null

			const role = args["role"] === "signature" || args["role"] === "initials" ? args["role"] : null
			const signature = parseSignature(args["signature"])

			return role === null || signature === null ? null : { ...placement, role, signature }
		},
		// Decoded pixels included, so a flat picture of huge dimensions is refused as over budget before it is decoded.
		bytes: ({ signature }, mupdf) => (signature.kind === "image" ? insertedImageBytes(mupdf, signature.png) : 0),
		run: (context, args) => {
			const { page, box } = placeOn(context, args)

			placeVisualSignature(context.mupdf, page, args.signature, { box, role: args.role, author: args.author, date: context.now() })

			return [args.page]
		}
	}
}
