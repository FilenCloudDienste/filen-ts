import type { BundledFamily } from "../fonts/substitutes"
import { PdfFontSet, type PdfFontAssets, type PdfFontFaceRequest } from "../pdfwrite/fonts"
import { PdfWriter, type PdfAbortSignal } from "../pdfwrite/writer"
import { clamp01, type PdfRgb, type PdfTextAlign, type PdfTextFont } from "./annotations"
import { breakLines, drawnText, drawShapedLine, missingGlyphs, overlayBytes, PX_PER_PT, shapeLine } from "./textLayout"
import { textFontFamily } from "./textFonts"

// Text boxes' text laid out into one PDF with a page per box, each the size of the box's inner rectangle (points), for
// the engine to graft as the boxes' appearance text (dom/pdfedit/annotations/textAppearance.ts). One writer and one font
// set for every box: each face is embedded once, as a subset of the glyphs all the boxes use, and grafting the pages
// through one graft map shares it between them. The lines are placed as MuPDF's FreeText appearance places them: the
// first baseline 0.8 em below the top padding, 1.2 em apart, wrapped to the width inside the padding.

export interface PdfTextBoxSpec {
	readonly text: string
	readonly font: PdfTextFont
	// Points per em.
	readonly size: number
	readonly color: PdfRgb
	readonly align: PdfTextAlign
	// The inner rectangle, points.
	readonly width: number
	readonly height: number
	// Left, right and top inset of the text, points.
	readonly padding: number
}

export interface PdfTextBoxLayout {
	readonly bytes: Uint8Array
	// Per box, whether its text has characters no bundled face can draw (shown as .notdef).
	readonly missing: readonly boolean[]
}

const ASCENT = 0.8
const LINE_HEIGHT = 1.2

function faceOf(spec: PdfTextBoxSpec): PdfFontFaceRequest {
	return { family: textFontFamily(spec.font), bold: false, italic: false, slot: "hAnsi" }
}

function rgba(color: PdfRgb): number {
	const byte = (value: number): number => Math.round(clamp01(value) * 255)

	return ((byte(color[0]) << 24) | (byte(color[1]) << 16) | (byte(color[2]) << 8) | 0xff) >>> 0
}

export async function layoutTextBoxes(
	boxes: readonly PdfTextBoxSpec[],
	assets: PdfFontAssets,
	signal?: PdfAbortSignal
): Promise<PdfTextBoxLayout> {
	const specs = boxes.map(box => ({ ...box, text: drawnText(box.text) }))
	const fonts = new PdfFontSet({
		assets,
		// Families are the bundled ones by id.
		resolve: request => ({ kind: "bundled", family: request.family as BundledFamily, weight: 400, italic: false }),
		...(signal === undefined ? {} : { signal })
	})

	try {
		for (const spec of specs) {
			const pending = fonts.prepare(spec.text, 0, spec.text.length, faceOf(spec))

			if (pending !== undefined) await pending
		}

		const writer = await PdfWriter.create({ deterministic: true, ...(signal === undefined ? {} : { signal }) })
		const missing: boolean[] = []

		for (const spec of specs) {
			const page = writer.beginPage(spec.width * PX_PER_PT, spec.height * PX_PER_PT)
			const face = faceOf(spec)
			const inner = spec.width - 2 * spec.padding
			const lines = breakLines(fonts, face, spec.text, spec.size, inner > 0 ? inner : null)
			const measured = missingGlyphs(fonts)
			const color = rgba(spec.color)

			lines.forEach((line, index) => {
				const shaped = shapeLine(fonts, face, spec.text, line)

				if (shaped.runs.length === 0) return

				const width = (shaped.width * spec.size) / 1000
				const rtl = (line.level & 1) === 1
				const align = spec.align === "left" && rtl ? "right" : spec.align
				const free = Math.max(0, inner - width)
				const x = spec.padding + (align === "center" ? free / 2 : align === "right" ? free : 0)
				const y = spec.padding + spec.size * (ASCENT + index * LINE_HEIGHT)

				drawShapedLine(page, shaped, spec.text.slice(line.start, line.end), {
					origin: [x, y],
					direction: [1, 0],
					size: spec.size,
					color
				})
			})

			missing.push(missingGlyphs(fonts) > measured)
			await writer.endPage(page)
		}

		return { bytes: overlayBytes(await writer.finish()), missing }
	} finally {
		fonts.close()
	}
}
