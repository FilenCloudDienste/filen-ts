import interCyrillicExt from "@fontsource-variable/inter/files/inter-cyrillic-ext-wght-normal.woff2?url"
import interCyrillic from "@fontsource-variable/inter/files/inter-cyrillic-wght-normal.woff2?url"
import interGreekExt from "@fontsource-variable/inter/files/inter-greek-ext-wght-normal.woff2?url"
import interGreek from "@fontsource-variable/inter/files/inter-greek-wght-normal.woff2?url"
import interVietnamese from "@fontsource-variable/inter/files/inter-vietnamese-wght-normal.woff2?url"
import interLatinExt from "@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2?url"
import interLatin from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url"
import type { MarkupItem } from "@/features/preview/imageEdit/types"
import { matrixScale, multiplyMatrix3, transformPoint, type Matrix3 } from "@/features/preview/imageEdit/lib/recipe"
import {
	drawArrow,
	MARKUP_FONT_FAMILY,
	MARKUP_TEXT_BASELINE,
	MARKUP_TEXT_LINE_HEIGHT,
	markupFontSpec
} from "@/features/preview/imageEdit/components/markupStyle"

// Markup rasterised on a 2D canvas for the GPU passes to composite. Strokes and arrows are drawn in SOURCE pixel
// space through the full source→canvas map (turns, flips, straighten and zoom included), so widths scale with
// the picture and no point is mapped in JS; text is drawn upright, at its anchor's mapped position.

// The app's own face, so exported text matches the editor's. These are the very files index.css's
// @fontsource-variable/inter import emits (same content hash, so the page's cached copy answers), with that
// package's unicode-range per subset: a face is fetched only once text needs one of its characters.
const INTER_FACES: readonly (readonly [string, string])[] = [
	[interCyrillicExt, "U+0460-052F,U+1C80-1C8A,U+20B4,U+2DE0-2DFF,U+A640-A69F,U+FE2E-FE2F"],
	[interCyrillic, "U+0301,U+0400-045F,U+0490-0491,U+04B0-04B1,U+2116"],
	[interGreekExt, "U+1F00-1FFF"],
	[interGreek, "U+0370-0377,U+037A-037F,U+0384-038A,U+038C,U+038E-03A1,U+03A3-03FF"],
	[
		interVietnamese,
		"U+0102-0103,U+0110-0111,U+0128-0129,U+0168-0169,U+01A0-01A1,U+01AF-01B0,U+0300-0301,U+0303-0304,U+0308-0309,U+0323,U+0329,U+1EA0-1EF9,U+20AB"
	],
	[
		interLatinExt,
		"U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF"
	],
	[
		interLatin,
		"U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD"
	]
]

// Workers expose a FontFaceSet as `self.fonts` (CSS Font Loading §2.4); an engine without it draws text in its
// default sans-serif.
const scope: { fonts?: FontFaceSet } = globalThis
const faces: FontFace[] = []
// Redraws the preview; set while its text misses a face.
let onFaceSettled: (() => void) | null = null

function workerFonts(): FontFaceSet | null {
	const fonts = scope.fonts ?? null

	if (fonts !== null && faces.length === 0) {
		const settled = (): void => {
			onFaceSettled?.()
		}

		for (const [url, unicodeRange] of INTER_FACES) {
			const face = new FontFace(MARKUP_FONT_FAMILY, `url(${url}) format("woff2")`, { weight: "100 900", unicodeRange })

			// Follows the face's load however late it settles, without starting one.
			void face.loaded.then(settled, settled)
			faces.push(face)
			fonts.add(face)
		}
	}

	return fonts
}

function textItems(items: readonly MarkupItem[]): string {
	let text = ""

	for (const item of items) {
		if (item.kind === "text") {
			text += item.text
		}
	}

	return text
}

// How many faces have settled. Chromium keeps resolving a font string to the faces loaded when it was first used, so text
// is drawn under a new string once another face is in, and a preview raster from before is stale.
export function markupFontGeneration(): number {
	return faces.filter(({ status }) => status === "loaded" || status === "error").length
}

// WebKit leaves a worker's face pending for good when its request is answered with an HTTP error; an export waits for no
// face longer than this.
const FACE_WAIT_LIMIT_MS = 10_000

interface FaceLoad {
	text: string
	// An export waited for it up to the limit: later ones don't.
	overdue: boolean
	done: Promise<unknown>
}

// The faces last asked for. Kept once settled: after a failed load the check stays false on every frame.
let faceLoad: FaceLoad | null = null

// The load of the faces the markup's text still misses, or null when none is missing.
function missingFaces(items: readonly MarkupItem[]): FaceLoad | null {
	const text = textItems(items)
	const fonts = text.length === 0 ? null : workerFonts()

	if (fonts === null || fonts.check(markupFontSpec(16), text)) {
		return null
	}

	if (faceLoad?.text !== text) {
		faceLoad = {
			text,
			overdue: false,
			// One failed face rejects at once; the others may still land.
			done: fonts.load(markupFontSpec(16), text).catch(() => fonts.ready)
		}
	}

	return faceLoad
}

// Whether every face the markup's text needs is loaded; when not, starts the loads and calls `onSettled` as each one
// settles, so the preview redraws with the real glyphs. Faces that failed are not asked for again: text falls back.
export function markupFontsReady(items: readonly MarkupItem[], onSettled: () => void): boolean {
	if (missingFaces(items) === null) {
		return true
	}

	onFaceSettled = onSettled

	return false
}

// Resolves once the markup's text faces are loaded, or failed to load or took too long: text then falls back.
export async function loadMarkupFonts(items: readonly MarkupItem[]): Promise<void> {
	const load = missingFaces(items)

	if (load === null || load.overdue) {
		return
	}

	let timer: ReturnType<typeof setTimeout> | undefined

	await Promise.race([
		load.done,
		new Promise<void>(resolve => {
			timer = setTimeout(() => {
				load.overdue = true
				resolve()
			}, FACE_WAIT_LIMIT_MS)
		})
	])
	clearTimeout(timer)
}

export function hasLayer(items: readonly MarkupItem[], layer: "ink" | "highlight"): boolean {
	return items.some(item => (item.kind === "highlighter") === (layer === "highlight"))
}

function setTransform(ctx: OffscreenCanvasRenderingContext2D, m: Matrix3): void {
	ctx.setTransform(m[0], m[1], m[3], m[4], m[6], m[7])
}

function strokePath(ctx: OffscreenCanvasRenderingContext2D, points: readonly number[]): void {
	ctx.beginPath()

	const x0 = points[0]
	const y0 = points[1]

	if (x0 === undefined || y0 === undefined) {
		return
	}

	ctx.moveTo(x0, y0)

	if (points.length < 4) {
		// A tap: a dot of the stroke's width.
		ctx.lineTo(x0 + 0.01, y0)
	}

	for (let i = 2; i + 1 < points.length; i += 2) {
		ctx.lineTo(points[i] ?? x0, points[i + 1] ?? y0)
	}

	ctx.stroke()
}

// Draws one layer of `items` onto `ctx` (cleared first): "highlight" takes the highlighter strokes, "ink"
// everything else, in order. `sourceToOutput` maps upright source pixels to output pixels; `outputToCanvas`
// places output pixels on this canvas (a tile's offset, or the preview's fit).
export function rasterizeMarkup(
	ctx: OffscreenCanvasRenderingContext2D,
	items: readonly MarkupItem[],
	layer: "ink" | "highlight",
	sourceToOutput: Matrix3,
	outputToCanvas: Matrix3
): void {
	const toCanvas = multiplyMatrix3(outputToCanvas, sourceToOutput)
	// The output is a similarity of the source (turns, flips, one zoom): its lengths scale by this.
	const zoom = matrixScale(sourceToOutput)
	const generation = markupFontGeneration()

	ctx.setTransform(1, 0, 0, 1, 0, 0)
	ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height)
	ctx.lineCap = "round"
	ctx.lineJoin = "round"

	for (const item of items) {
		if ((item.kind === "highlighter") !== (layer === "highlight")) {
			continue
		}

		ctx.strokeStyle = item.color
		ctx.fillStyle = item.color

		if (item.kind === "text") {
			const [x, y] = transformPoint(sourceToOutput, item.at[0], item.at[1])
			const px = item.size * zoom

			setTransform(ctx, outputToCanvas)
			// The generation as a last family no text falls back to.
			ctx.font = `${markupFontSpec(px)}, "markup-${String(generation)}"`
			ctx.textAlign = "left"
			ctx.textBaseline = "alphabetic"

			const lines = item.text.split("\n")

			for (let i = 0; i < lines.length; i++) {
				ctx.fillText(lines[i] ?? "", x, y + (i * MARKUP_TEXT_LINE_HEIGHT + MARKUP_TEXT_BASELINE) * px)
			}

			continue
		}

		setTransform(ctx, toCanvas)
		ctx.lineWidth = item.width

		if (item.kind === "arrow") {
			drawArrow(ctx, item.from, item.to, item.width)
		} else {
			strokePath(ctx, item.points)
		}
	}

	ctx.setTransform(1, 0, 0, 1, 0, 0)
}
