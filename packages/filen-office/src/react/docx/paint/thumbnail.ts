import {
	GRAPHIC_FLOATS,
	GRAPHIC_INTS,
	OBJECT_FLOATS,
	PageGraphic,
	TurnInt,
	turnMatrixAt,
	turnRect,
	turnsOf,
	type PageDisplayList,
	type TurnMatrix,
	type TurnedRect
} from "../../../core/docx/layout/index"
import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FragmentFloat,
	FragmentInt,
	FragmentKind,
	LINE_FLOATS,
	LINE_INTS,
	LineFloat,
	LineInt
} from "../../../core/text/index"

// A page's thumbnail (Word's navigation pane, Pages), painted on a canvas from the page's display list: each run
// of text a bar along its line, objects and shading as boxes. No text, fonts or media are drawn, so a page costs
// one pass over its lines, in the colour the caller gives (the canvas's own, so it follows the theme).

// Of a line's height, where a text bar starts and how much of it it covers (an x-height's band).
const BAR_TOP = 0.35
const BAR_HEIGHT = 0.4
const TEXT_ALPHA = 0.55
const BOX_ALPHA = 0.15
// The tallest a thumbnail gets, in widths: a page far taller than wide (Word allows 0.1 by 22 inches) is drawn
// smaller in it rather than given a canvas hundreds of widths tall.
const MAX_ASPECT = 8

// What is painted on: a canvas element (or an offscreen one), as far as the painter uses it.
export interface ThumbnailContext {
	setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
	clearRect(x: number, y: number, width: number, height: number): void
	fillRect(x: number, y: number, width: number, height: number): void
	fillStyle: unknown
	globalAlpha: number
}

export interface ThumbnailCanvas {
	width: number
	height: number
	getContext(id: "2d"): ThumbnailContext | null
}

// Paints `page` in `color` scaled to `width` CSS px wide on `canvas` (sized here, for `dpr` device pixels per px).
export function paintThumbnail(canvas: ThumbnailCanvas, page: PageDisplayList, width: number, dpr: number, color: string): void {
	const height = thumbnailHeight(page.width, page.height, width)
	const scale = Math.min(width / page.width, (width * MAX_ASPECT) / page.height)
	const pixelWidth = Math.max(1, Math.round(width * dpr))
	const pixelHeight = Math.max(1, Math.round(height * dpr))

	if (canvas.width !== pixelWidth) canvas.width = pixelWidth
	if (canvas.height !== pixelHeight) canvas.height = pixelHeight

	const context = canvas.getContext("2d")

	if (context === null) return

	context.setTransform(1, 0, 0, 1, 0, 0)
	context.clearRect(0, 0, pixelWidth, pixelHeight)
	context.setTransform(scale * dpr, 0, 0, scale * dpr, 0, 0)
	context.fillStyle = color
	context.globalAlpha = BOX_ALPHA

	const text = page.text
	// Sideways text (layout/turns.ts): what each graphic, object and line is drawn through; undefined for a page without.
	const graphicTurns = turnsOf(page.turnCount, page.turnInts, page.graphicCount, TurnInt.GRAPHIC_FROM)
	const objectTurns = turnsOf(page.turnCount, page.turnInts, page.objectCount, TurnInt.OBJECT_FROM)
	const lineTurns = turnsOf(page.turnCount, page.turnInts, text.lineCount, TurnInt.LINE_FROM)
	const matrices: TurnMatrix[] = []
	const turned: TurnedRect = { x: 0, y: 0, width: 0, height: 0 }

	for (let turn = 0; turn < page.turnCount; turn++) matrices.push(turnMatrixAt(page.turnFloats, page.turnInts, turn))

	const fill = (turn: number, x: number, y: number, width: number, height: number): void => {
		const matrix = matrices[turn]

		if (matrix === undefined) {
			context.fillRect(x, y, width, height)

			return
		}

		turnRect(matrix, x, y, width, height, turned)
		context.fillRect(turned.x, turned.y, turned.width, turned.height)
	}

	for (let graphic = 0; graphic < page.graphicCount; graphic++) {
		if (page.graphicInts[graphic * GRAPHIC_INTS] !== PageGraphic.SHADING) continue

		const f = graphic * GRAPHIC_FLOATS

		fill(
			graphicTurns?.[graphic] ?? -1,
			page.graphicFloats[f] ?? 0,
			page.graphicFloats[f + 1] ?? 0,
			page.graphicFloats[f + 2] ?? 0,
			page.graphicFloats[f + 3] ?? 0
		)
	}

	for (let object = 0; object < page.objectCount; object++) {
		const f = object * OBJECT_FLOATS

		fill(
			objectTurns?.[object] ?? -1,
			page.objectFloats[f] ?? 0,
			page.objectFloats[f + 1] ?? 0,
			page.objectFloats[f + 2] ?? 0,
			page.objectFloats[f + 3] ?? 0
		)
	}

	context.globalAlpha = TEXT_ALPHA

	for (let line = 0; line < text.lineCount; line++) {
		const lf = line * LINE_FLOATS
		const li = line * LINE_INTS
		const lineHeight = text.lineFloats[lf + LineFloat.HEIGHT] ?? 0
		const top = (text.lineFloats[lf + LineFloat.TOP] ?? 0) + lineHeight * BAR_TOP
		const barHeight = Math.max(1 / scale, lineHeight * BAR_HEIGHT)
		const first = text.lineInts[li + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[li + LineInt.FRAGMENT_COUNT] ?? 0
		const turn = lineTurns?.[line] ?? -1

		for (let fragment = first; fragment < first + count; fragment++) {
			const ff = fragment * FRAGMENT_FLOATS
			const fi = fragment * FRAGMENT_INTS

			if (((text.fragmentInts[fi + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT) continue
			if ((text.fragmentInts[fi + FragmentInt.TEXT_END] ?? 0) <= (text.fragmentInts[fi + FragmentInt.TEXT_START] ?? 0)) continue

			fill(turn, text.fragmentFloats[ff + FragmentFloat.X] ?? 0, top, text.fragmentFloats[ff + FragmentFloat.WIDTH] ?? 0, barHeight)
		}
	}

	context.globalAlpha = 1
}

// The height of a thumbnail `width` px wide of a page `pageWidth` by `pageHeight`.
export function thumbnailHeight(pageWidth: number, pageHeight: number, width: number): number {
	return Math.round(Math.min((pageHeight * width) / pageWidth, width * MAX_ASPECT))
}
