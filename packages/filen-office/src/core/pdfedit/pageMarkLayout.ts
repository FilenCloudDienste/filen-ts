import { PdfFontSet, type PdfFontAssets, type PdfFontFaceRequest } from "../pdfwrite/fonts"
import { PdfWriter, type PdfAbortSignal } from "../pdfwrite/writer"
import { markCharacters, markColor, markFont, pageMarkTexts, placeMarkLines, type PdfPageMarks } from "./pageMarks"
import { breakLines, drawnText, drawShapedLine, missingGlyphs, overlayBytes, PX_PER_PT, shapeLine } from "./textLayout"

// Page marks laid out into one overlay PDF with a page per marked page, each the size of its page's display box (so it
// grafts with the identity). One writer and one font set for every page: the faces are embedded once, and grafting the
// pages through one graft map copies them once into the document.

export interface PageMarksLayoutRequest {
	// The marked pages' display sizes (points), in the order the overlay's pages follow.
	readonly pages: readonly { readonly width: number; readonly height: number }[]
	readonly spec: PdfPageMarks
	readonly assets: PdfFontAssets
	readonly signal?: PdfAbortSignal
}

export interface PageMarksLayout {
	readonly bytes: Uint8Array
	// Above zero: the marks have characters no bundled face can draw (shown as .notdef).
	readonly missing: number
}

export async function layoutPageMarks(request: PageMarksLayoutRequest): Promise<PageMarksLayout> {
	const { spec } = request
	const { style } = spec
	const signal = request.signal === undefined ? {} : { signal: request.signal }
	const fonts = new PdfFontSet({ assets: request.assets, ...signal })

	try {
		const font = markFont(style)
		const face: PdfFontFaceRequest = { family: font.label, bold: font.bold, italic: font.italic, slot: "hAnsi" }
		const characters = drawnText(markCharacters(spec))
		const pending = fonts.prepare(characters, 0, characters.length, face)

		if (pending !== undefined) await pending

		const writer = await PdfWriter.create({ deterministic: true, ...signal })
		const color = markColor(style)
		const margin = spec.kind === "watermark" ? { x: 0, y: 0 } : spec.margin
		const angle = spec.kind === "watermark" ? spec.angle : 0
		const count = request.pages.length

		for (let ordinal = 0; ordinal < count; ordinal++) {
			const size = request.pages[ordinal] ?? { width: 0, height: 0 }
			const page = writer.beginPage(size.width * PX_PER_PT, size.height * PX_PER_PT)

			for (const { slot, text: written } of pageMarkTexts(spec, ordinal, count)) {
				const text = drawnText(written)
				const lines = breakLines(fonts, face, text, style.size, null)
				const shaped = lines.map(line => shapeLine(fonts, face, text, line))
				const placements = placeMarkLines(
					slot,
					shaped.map(line => (line.width * style.size) / 1000),
					size,
					style.size,
					margin,
					angle
				)

				shaped.forEach((line, index) => {
					const placement = placements[index]
					const range = lines[index]

					if (placement !== undefined && range !== undefined)
						drawShapedLine(page, line, text.slice(range.start, range.end), { ...placement, size: style.size, color })
				})
			}

			await writer.endPage(page)
		}

		return { bytes: overlayBytes(await writer.finish()), missing: missingGlyphs(fonts) }
	} finally {
		fonts.close()
	}
}
