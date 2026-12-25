import { BidiResolver, type BidiDirection } from "../text/bidi"
import { BREAK_ALLOWED, BREAK_MANDATORY, BreakFinder } from "../text/lineBreak"
import {
	FAUX_ITALIC,
	PdfFontSet,
	fauxStroke,
	runGroups,
	type PdfFontAssets,
	type PdfFontFaceRequest,
	type PdfShapedText
} from "../pdfwrite/fonts"
import type { PdfPage } from "../pdfwrite/page"
import { PdfWriter, type PdfAbortSignal, type PdfOutput } from "../pdfwrite/writer"
import type { PdfFontMatch } from "./fontMatch"

// New text for a PDF page, laid out into a one-page PDF of its own (the overlay that dom/pdfedit/overlay.ts grafts):
// shaped with the bundled fonts (GSUB/GPOS, Indic), per-script Noto fallback, bidi per line, wrapped at UAX #14
// opportunities to a width. Coordinates are the target page's display space (points, y down, origin at the top-left
// of the page as shown, after /Rotate): the overlay page has the display size, so it grafts with the identity.

export interface TextOverlayFrame {
	// The first line's baseline at the frame's start edge (left edge of the frame for left-to-right text, also for
	// right-to-left text, which is aligned to the far edge when the frame has a width).
	readonly origin: readonly [number, number]
	// Unit vector along the baseline (1, 0 for horizontal text).
	readonly direction: readonly [number, number]
	// Wrap width along the baseline; null: no wrapping, only the text's own line breaks.
	readonly width: number | null
	// Where lines set from the right end, along the baseline from the origin. Absent: at the width; without a width they
	// start at the origin.
	readonly end?: number
	// The base direction of text that is part of a line; absent: each paragraph's, from its first strong character.
	readonly rightToLeft?: boolean | undefined
	// Baseline to baseline.
	readonly lineHeight: number
}

export interface TextOverlayStyle {
	readonly font: PdfFontMatch
	// Points per em.
	readonly size: number
	// 0xRRGGBB.
	readonly color: number
	// BCP 47; picks the CJK fallback face and the OpenType language system.
	readonly language?: string
}

export interface TextOverlayRequest {
	// The target page's display size, points.
	readonly pageWidth: number
	readonly pageHeight: number
	readonly frame: TextOverlayFrame
	readonly style: TextOverlayStyle
	// Line feeds are hard breaks.
	readonly text: string
	readonly assets: PdfFontAssets
	readonly signal?: PdfAbortSignal
}

export interface TextOverlay {
	readonly bytes: Uint8Array
	readonly lines: number
	// The widest line, points.
	readonly width: number
	// Where each line starts and ends along the baseline from the frame's origin, points; an empty one ends where it starts.
	readonly extents: readonly (readonly [number, number])[]
	// Above zero: the text has characters no bundled face can draw (shown as .notdef).
	readonly missing: number
}

// pdfwrite pages are in CSS px (96 per inch, y down); PDF points are 3/4 px.
export const PX_PER_PT = 4 / 3

export interface TextLine {
	readonly start: number
	readonly end: number
	readonly level: number
}

export async function layoutTextOverlay(request: TextOverlayRequest): Promise<TextOverlay> {
	const { frame, style } = request
	const text = drawnText(request.text)
	const fonts = new PdfFontSet({
		assets: request.assets,
		// Boxes in place of a script's letters would stay in the page, a signature's for good.
		requireFallbacks: true,
		...(request.signal === undefined ? {} : { signal: request.signal })
	})

	try {
		const face: PdfFontFaceRequest = {
			family: style.font.label,
			bold: style.font.bold,
			italic: style.font.italic,
			slot: "hAnsi",
			...(style.language === undefined ? {} : { language: style.language })
		}
		const pending = fonts.prepare(text, 0, text.length, face)

		if (pending !== undefined) await pending

		const lines = breakLines(fonts, face, text, style.size, frame.width, baseDirection(frame))
		const measured = missingGlyphs(fonts)
		const writer = await PdfWriter.create({ deterministic: true, ...(request.signal === undefined ? {} : { signal: request.signal }) })
		const page = writer.beginPage(request.pageWidth * PX_PER_PT, request.pageHeight * PX_PER_PT)
		const [dx, dy] = frame.direction
		const extents: [number, number][] = []
		let widest = 0

		lines.forEach((line, index) => {
			const shaped = shapeLine(fonts, face, text, line)
			const width = (shaped.width * style.size) / 1000

			widest = Math.max(widest, width)

			// Right-to-left paragraphs align to the frame's far edge when there is one.
			const along =
				frame.width === null
					? frame.end === undefined
						? 0
						: frame.end - width
					: (line.level & 1) === 1
						? Math.max(0, (frame.end ?? frame.width) - width)
						: 0

			extents.push([along, along + width])

			if (shaped.runs.length === 0) return

			const across = index * frame.lineHeight
			const x = frame.origin[0] + along * dx - across * dy
			const y = frame.origin[1] + along * dy + across * dx

			drawShapedLine(page, shaped, text.slice(line.start, line.end), {
				origin: [x, y],
				direction: frame.direction,
				size: style.size,
				color: ((style.color & 0xffffff) * 256 + 255) >>> 0
			})
		})

		await writer.endPage(page)

		const bytes = overlayBytes(await writer.finish())

		return { bytes, lines: lines.length, width: widest, extents, missing: missingGlyphs(fonts) - measured }
	} finally {
		fonts.close()
	}
}

// Text as it is drawn, every character in its place: no face has a glyph for a tab (a space stands for it) or for the
// other line breaks (UAX #14 BK, NL and a carriage return of its own; a line feed stands for them).
export function drawnText(text: string): string {
	return text.replaceAll("\t", " ").replace(/\r(?!\n)|[\v\f\u0085\u2028\u2029]/gu, "\n")
}

// How often `fonts` shaped a character no face has, so far: also when only to measure it (breakLines), with the spaces
// that hang past a line's end and are never drawn.
export function missingGlyphs(fonts: PdfFontSet): number {
	let missing = 0

	for (const count of fonts.missing().values()) missing += count

	return missing
}

function baseDirection({ rightToLeft }: TextOverlayFrame): BidiDirection {
	return rightToLeft === undefined ? "auto" : rightToLeft ? "rtl" : "ltr"
}

// Draws a shaped line on an overlay page: its baseline from `origin` along `direction` (display space, points),
// `size` points per em, `color` 0xRRGGBBAA; synthetic italic shears it, synthetic bold strokes it too.
export function drawShapedLine(
	page: PdfPage,
	shaped: PdfShapedText,
	text: string,
	line: {
		readonly origin: readonly [number, number]
		readonly direction: readonly [number, number]
		readonly size: number
		readonly color: number
	}
): void {
	const [dx, dy] = line.direction
	const size = line.size * PX_PER_PT

	for (const { runs, offset, fauxBold, fauxItalic } of runGroups(shaped.runs)) {
		const along = (offset * size) / 1000
		const shear = fauxItalic ? FAUX_ITALIC : 0

		page.text(runs, {
			x: line.origin[0] * PX_PER_PT + along * dx,
			y: line.origin[1] * PX_PER_PT + along * dy,
			size,
			color: line.color,
			text,
			...(dx !== 1 || shear !== 0 ? { transform: [dx, dy, -shear * dx - dy, dx - shear * dy] as const } : {}),
			...(fauxBold ? { render: "fillStroke" as const, strokeWidth: fauxStroke(size) } : {})
		})
	}
}

// The writer's output as one buffer (an overlay is small: written in memory).
export function overlayBytes(output: PdfOutput): Uint8Array {
	const bytes = new Uint8Array(output.size)
	let at = 0

	for (const part of output.parts) {
		if (!(part instanceof Uint8Array)) throw new Error("The text overlay has a part that is not bytes")

		bytes.set(part, at)
		at += part.length
	}

	return bytes
}

export function shapeLine(fonts: PdfFontSet, face: PdfFontFaceRequest, text: string, line: TextLine): PdfShapedText {
	return fonts.shape(text, line.start, line.end, face, { level: line.level, flags: 0, bidi: true })
}

// Hard breaks at line feeds; within a paragraph, greedy filling at UAX #14 opportunities, trailing spaces hanging.
// A piece wider than the frame gets a line of its own.
export function breakLines(
	fonts: PdfFontSet,
	face: PdfFontFaceRequest,
	text: string,
	size: number,
	width: number | null,
	direction: BidiDirection = "auto"
): TextLine[] {
	const lines: TextLine[] = []
	const finder = new BreakFinder()
	const bidi = new BidiResolver()
	let paragraphStart = 0

	while (paragraphStart <= text.length) {
		const newline = text.indexOf("\n", paragraphStart)
		const paragraphEnd = newline === -1 ? text.length : newline
		const end = paragraphEnd > paragraphStart && text.charCodeAt(paragraphEnd - 1) === 0x0d ? paragraphEnd - 1 : paragraphEnd
		const count = end - paragraphStart
		const level = count === 0 ? 0 : bidi.resolve(text, paragraphStart, end, direction, new Uint8Array(count))

		if (width === null || count === 0) {
			lines.push({ start: paragraphStart, end, level })
		} else {
			const breaks = new Uint8Array(count + 1)

			finder.find(text, paragraphStart, end, breaks)

			let lineStart = paragraphStart
			let pieceStart = paragraphStart
			let lineWidth = 0

			for (let k = 1; k <= count; k++) {
				const kind = breaks[k] ?? 0

				if (kind !== BREAK_ALLOWED && kind !== BREAK_MANDATORY) continue

				const pieceEnd = paragraphStart + k
				const visibleEnd = trimEnd(text, pieceStart, pieceEnd)
				const pieceWidth = measure(fonts, face, text, pieceStart, pieceEnd, level, size)
				const visibleWidth = visibleEnd === pieceEnd ? pieceWidth : measure(fonts, face, text, pieceStart, visibleEnd, level, size)

				if (lineWidth + visibleWidth > width && lineStart < pieceStart) {
					lines.push({ start: lineStart, end: trimEnd(text, lineStart, pieceStart), level })
					lineStart = pieceStart
					lineWidth = 0
				}

				lineWidth += pieceWidth
				pieceStart = pieceEnd
			}

			lines.push({ start: lineStart, end: trimEnd(text, lineStart, end), level })
		}

		if (newline === -1) break

		paragraphStart = newline + 1
	}

	return lines
}

function measure(
	fonts: PdfFontSet,
	face: PdfFontFaceRequest,
	text: string,
	start: number,
	end: number,
	level: number,
	size: number
): number {
	return end <= start ? 0 : (fonts.shape(text, start, end, face, { level, flags: 0, bidi: true }).width * size) / 1000
}

function trimEnd(text: string, start: number, end: number): number {
	let at = end

	while (at > start && /\s/u.test(text.charAt(at - 1))) at--

	return at
}
