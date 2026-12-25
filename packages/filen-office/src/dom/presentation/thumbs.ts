import {
	canvasDrawingImages,
	canvasTextFonts,
	paintDrawingCanvas,
	paintTextPageCanvas,
	type Canvas2DLike,
	type CanvasPaintContext
} from "../../core/drawingml/canvas"
import {
	elementEffectCounts,
	elementEffectsBounds,
	elementEffectsSpan,
	isOuterEffect,
	paintedBox,
	paintOuterEffects,
	STROKE_SLACK,
	type ItemRange,
	type UndrawnEffect
} from "../../core/drawingml/canvasEffects"
import { EMU_PER_PX, IDENTITY, multiply, type DrawingData, type DrawingImage } from "../../core/drawingml/index"
import { invert } from "../../core/drawingml/paintShared"
import type { Box } from "../../core/presentation/pages"
import type { RenderEffects, SlideLayer, SlideRender, TextPage } from "../../core/presentation/output"
import { MATH_OBJECT, PICTURE_BULLET_OBJECT, bulletImage } from "../../core/presentation/text/page"
import { mathLayout } from "../../core/docx/layout/math"
import { realmSurface, type RasterImage, type RealmCanvas } from "./services"

// Slides drawn on a canvas: the raster path of thumbnails, PNG/JPEG export, show layers and handout previews. A
// slide is its background, then each layer's drawing placed by its matrix and its text page by its text matrix, as
// the SVG compositor stacks them (white paper under everything). Pictures are decoded at the size they can be drawn
// at, a few at a time; with a DecodedPictures cache they are shared by the slides that show them (a layout's or a
// master's picture is decoded once for the deck), without one they are closed after the slide.

// Thumbnail widths served (px).
export const MIN_THUMB_WIDTH = 16
export const MAX_THUMB_WIDTH = 2048
// The thumbnail cache of a session (bitmap bytes, width x height x 4).
export const THUMB_CACHE_BYTES = 64 * 1024 * 1024

type Matrix = readonly number[]

// Effects of a layer the canvas does not draw exactly (counted per kind for the effects report).
export type { UndrawnEffect }

// The effects drawn around a layer, under it, rather than on it.
export { isOuterEffect }

// What a layer's effects are drawn from: a slide layer, or another host's drawing placed as one (a sheet's object, its
// effects around the whole drawing).
export type EffectsLayer = Pick<SlideLayer, "drawing" | "matrix" | "text" | "textMatrix" | "textClip" | "effects" | "effectsOnText">

// A shape's outer effects are drawn into a PDF at 2 pixels per px of the page they land on, as its SVG pictures.
export const EFFECTS_PIXELS_PER_PX = 2

// What a PDF, whose vectors draw no shadow or blur, places under a layer, counted: `outer`, what its first effects
// raster draws (the layer's own outer effects, the shadow its drawing carries, its nested elements' opening before
// item `split`); `other`, what no raster draws (inner shadows, soft edges, blurs, every nested element's). Nested
// elements' outer effects opening at or past `split` go with the split's raster (rasterizeLayerEffects with items).
export function layerEffectCounts(layer: EffectsLayer, split?: number): { readonly outer: number; readonly other: number } {
	const effects = layer.effects ?? []
	const carried = layer.drawing.shadows.length > 0 ? 1 : 0
	const nested = elementEffectCounts(layer.drawing)
	const later = split === undefined ? 0 : elementEffectCounts(layer.drawing, { start: split, end: layer.drawing.itemCount }).outer
	const own = effects.filter(isOuterEffect).length

	return { outer: own + carried + nested.outer - later, other: effects.length - own + nested.other }
}

// A digest of RGBA pixels (cyrb53 over 32-bit words, 53 bits as hex), undefined when every pixel is transparent: an
// effects raster that shows nothing is not placed, equal ones are written once.
export function visibleDigest(rgba: Uint8Array): string | undefined {
	const words = rgba.byteOffset % 4 === 0 ? new Uint32Array(rgba.buffer, rgba.byteOffset, rgba.byteLength >>> 2) : undefined
	let h1 = 0xdeadbeef
	let h2 = 0x41c6ce57
	let visible = false

	for (let k = 0, count = rgba.byteLength >>> 2; k < count; k++) {
		const word =
			words?.[k] ??
			((rgba[k * 4] ?? 0) | ((rgba[k * 4 + 1] ?? 0) << 8) | ((rgba[k * 4 + 2] ?? 0) << 16) | ((rgba[k * 4 + 3] ?? 0) << 24)) >>> 0

		if (!visible && (rgba[k * 4 + 3] ?? 0) !== 0) visible = true

		h1 = Math.imul(h1 ^ word, 2654435761)
		h2 = Math.imul(h2 ^ word, 1597334677)
	}

	return visible ? finishDigest(h1, h2) : undefined
}

// cyrb53's finish: two 32-bit states as 53 bits of hex.
export function finishDigest(h1: number, h2: number): string {
	const a = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
	const b = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)

	return (4294967296 * (2097151 & b) + (a >>> 0)).toString(16)
}

// A layer-space offset (drawing px) on the slide: through the linear part of the layer's matrix.
function slideOffset(matrix: Matrix, dx: number, dy: number): [number, number] {
	const [a = 1, b = 0, c = 0, d = 1] = matrix

	return [a * dx + c * dy, b * dx + d * dy]
}

// The slide-px matrix a layer's reflection is drawn under: mirrored about its drawing's bottom edge, `distance` (drawing
// px) below it, in the drawing's own space, as the SVG compositor mirrors it (a turned shape's turns with it).
export function reflectionMatrix(layer: Pick<EffectsLayer, "drawing" | "matrix">, distance: number): Matrix {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = layer.matrix
	const height = layer.drawing.height
	const inverse = invert([a, b, c, d, e, f])

	// A layer seen edge on: about the slide y of its bottom edge.
	if (inverse === null) return [1, 0, 0, -1, 0, 2 * (f + d * height) + distance]

	return multiply(multiply(layer.matrix, [1, 0, 0, -1, 0, 2 * height + distance]), inverse)
}

// Further than any layer of a slide reaches (slide px): copies drawn this far left cast only their shadows onto a canvas.
export function awayFrom(slide: { readonly width: number; readonly height: number }): number {
	return Math.max(slide.width, slide.height, 1) * 4
}

// Draws what a layer's outer `effects` add under it (paintOuterEffects): `paint` draws the layer under an extra slide-px
// matrix, as `silhouettes` where only its shadow lands (`away` slide px to the left). A shadow's offset is in the
// layer's drawing space, as the SVG compositor filters the drawing.
export function paintLayerEffects(
	ctx: Canvas2DLike<RasterImage>,
	layer: Pick<EffectsLayer, "drawing" | "matrix">,
	effects: RenderEffects,
	scale: number,
	away: number,
	paint: (extra: Matrix, silhouettes: boolean) => void,
	undrawn: Map<UndrawnEffect, number> = new Map()
): void {
	paintOuterEffects(
		ctx,
		effects,
		{
			offset: (dx, dy) => {
				const [x, y] = slideOffset(layer.matrix, dx, dy)

				return [x * scale, y * scale]
			},
			blurScale: scale,
			away: () => away * scale
		},
		{
			away: () => paint([1, 0, 0, 1, -away, 0], true),
			mirrored: (distance, alpha) => {
				ctx.save()
				ctx.globalAlpha *= alpha
				paint(reflectionMatrix(layer, distance), false)
				ctx.restore()
			}
		},
		undrawn
	)
}

// Paints a rendered slide onto `ctx` at `scale` device px per slide px, slide point `origin` (slide px) at the canvas
// origin; the effects it could not draw, by kind.
export function paintSlideCanvas(
	ctx: Canvas2DLike<RasterImage>,
	render: SlideRender,
	scale: number,
	images: CanvasPaintContext<RasterImage>,
	origin: { readonly x: number; readonly y: number } = { x: 0, y: 0 }
): Map<UndrawnEffect, number> {
	const undrawn = new Map<UndrawnEffect, number>()
	const base = [scale, 0, 0, scale, -origin.x * scale, -origin.y * scale]
	const away = awayFrom(render.background)

	paintDrawingCanvas(ctx, render.background, base, images)

	for (const layer of render.layers) {
		if (layer.effectsOnly === true) {
			paintDrawingCanvas(ctx, layer.drawing, multiply(base, layer.matrix), images, { elementEffectsOnly: true })

			continue
		}

		const paint = layerPainter(ctx, layer, base, images)
		const effects = layer.effects ?? []

		if (effects.length > 0)
			paintLayerEffects(
				ctx,
				layer,
				effects,
				scale,
				away,
				(extra, silhouettes) => paint(extra, layer.effectsOnText === true, layer.drawing, silhouettes),
				undrawn
			)

		paint([1, 0, 0, 1, 0, 0])
	}

	return undrawn
}

// Paints a layer under `base` (slide px → device px) and an `extra` slide-px matrix: its drawing (or `drawing` in its
// place; its items' silhouettes for a copy whose shadow alone lands), and its text when `text`. The effects are the
// drawing's, or its text's when the shape draws no fill or line (effectsOnText); a text clip moves with a far-off copy and
// cuts the shadow it casts, so a clipped text casts none.
function layerPainter(
	ctx: Canvas2DLike<RasterImage>,
	layer: EffectsLayer,
	base: Matrix,
	images: CanvasPaintContext<RasterImage>
): (extra: Matrix, text?: boolean, drawing?: DrawingData, silhouettes?: boolean) => void {
	return (extra, text = true, drawing = layer.drawing, silhouettes = false) => {
		paintDrawingCanvas(ctx, drawing, multiply(base, multiply(extra, layer.matrix)), images, { silhouettes })

		if (text) paintLayerText(ctx, layer, multiply(base, extra), images)
	}
}

// Paints a layer's text alone under `base` (slide px → device px), its picture bullets and equations with it.
export function paintLayerText(
	ctx: Canvas2DLike<RasterImage>,
	layer: EffectsLayer,
	base: Matrix,
	images: CanvasPaintContext<RasterImage>
): void {
	if (layer.text === undefined) return

	const matrix = multiply(base, layer.textMatrix ?? layer.matrix)

	if (layer.textClip !== undefined) {
		ctx.save()
		clipText(ctx, layer.textClip, matrix)
	}

	paintTextPageCanvas(ctx, layer.text, matrix)
	paintPictureBullets(ctx, layer.text, matrix, images)
	paintEquations(ctx, layer.text, matrix)

	if (layer.textClip !== undefined) ctx.restore()
}

// Intersects the clip with a layer's text clip (SlideLayer.textClip, TextPage px under `matrix`); the caller saves and
// restores the state around it.
function clipText(ctx: Canvas2DLike<RasterImage>, [x0, y0, x1, y1]: readonly [number, number, number, number], matrix: Matrix): void {
	ctx.setTransform(matrix[0] ?? 1, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 1, matrix[4] ?? 0, matrix[5] ?? 0)
	ctx.beginPath()
	ctx.rect(x0, y0, x1 - x0, y1 - y0)
	ctx.clip()
}

// The slide box of `width` x `height` under `matrix`.
function mappedBox(matrix: readonly number[], width: number, height: number): Box {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
	const xs = [e, a * width + e, c * height + e, a * width + c * height + e]
	const ys = [f, b * width + f, d * height + f, b * width + d * height + f]
	const x = Math.min(...xs)
	const y = Math.min(...ys)

	return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y }
}

function union(into: Box | undefined, box: Box): Box {
	if (into === undefined) return box

	const x = Math.min(into.x, box.x)
	const y = Math.min(into.y, box.y)

	return {
		x,
		y,
		width: Math.max(into.x + into.width, box.x + box.width) - x,
		height: Math.max(into.y + into.height, box.y + box.height) - y
	}
}

function grown(box: Box, by: number): Box {
	return { x: box.x - by, y: box.y - by, width: box.width + 2 * by, height: box.height + 2 * by }
}

// How far a canvas blur of `radius` reaches: shadowBlur is a Gaussian of deviation radius / 2, three deviations out.
const BLUR_REACH = 1.5

// What a layer covers (slide px): what its drawing paints, and its text where its effects are drawn on it.
function layerBox(layer: EffectsLayer): Box {
	const drawing = nestedBox(layer, paintedBox(layer.drawing))
	const text = layer.text

	return grown(
		text === undefined ? drawing : union(drawing, mappedBox(layer.textMatrix ?? layer.matrix, text.page.width, text.page.height)),
		STROKE_SLACK
	)
}

// A box in the layer's drawing space on the slide.
function nestedBox(layer: EffectsLayer, box: Box): Box {
	return mappedBox(multiply(layer.matrix, [1, 0, 0, 1, box.x, box.y]), box.width, box.height)
}

// What a layer's own effects are cast from (slide px): the layer, and what its nested elements' effects add past it.
function contentBox(layer: EffectsLayer): Box {
	const own = layerBox(layer)
	const nested = elementEffectsBounds(layer.drawing)

	return nested === undefined ? own : union(own, nestedBox(layer, nested))
}

// Where a layer's outer effects land (slide px), within the slide: its own (glow, reflection, shadows past the first),
// the outer shadow its drawing carries and its nested elements' (a grouped shape's); undefined when nothing of them
// can show. With `items`, the nested elements' whose effects open there, the layer's own with the first item.
export function outerEffectsBox(
	layer: EffectsLayer,
	slide: { readonly width: number; readonly height: number },
	items?: ItemRange
): Box | undefined {
	const own = contentBox(layer)
	const [a = 1, b = 0, c = 0, d = 1] = layer.matrix
	const linear = Math.max(Math.hypot(a, b), Math.hypot(c, d))
	const first = (items?.start ?? 0) <= 0
	let box: Box | undefined

	for (const shadow of first ? layer.drawing.shadows : []) {
		const [dx, dy] = slideOffset(layer.matrix, shadow.dx, shadow.dy)

		box = union(box, grown({ ...own, x: own.x + dx, y: own.y + dy }, Math.max(0, shadow.blur) * linear * BLUR_REACH))
	}

	for (const effect of first ? (layer.effects ?? []) : []) {
		switch (effect.kind) {
			case "outerShadow": {
				const [dx, dy] = slideOffset(layer.matrix, effect.dx, effect.dy)

				box = union(box, grown({ ...own, x: own.x + dx, y: own.y + dy }, Math.max(0, effect.blur) * BLUR_REACH))
				break
			}
			case "glow":
				box = union(box, grown(own, Math.max(0, effect.radius) * BLUR_REACH))
				break
			case "reflection":
				if ((effect.startAlpha + effect.endAlpha) / 2 > 0)
					box = union(
						box,
						mappedBox(multiply(reflectionMatrix(layer, effect.distance), [1, 0, 0, 1, own.x, own.y]), own.width, own.height)
					)
				break
			default:
				break
		}
	}

	const nested = elementEffectsBounds(layer.drawing, items)

	if (nested !== undefined) box = union(box, nestedBox(layer, nested))

	if (box === undefined) return undefined

	const x = Math.max(0, box.x)
	const y = Math.max(0, box.y)
	const width = Math.min(slide.width, box.x + box.width) - x
	const height = Math.min(slide.height, box.y + box.height) - y

	return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { x, y, width, height } : undefined
}

// A layer's outer effects as straight RGBA over `box` (slide px).
export interface LayerEffectsRaster {
	readonly box: Box
	readonly width: number
	readonly height: number
	readonly rgba: Uint8Array
}

// The longest side of a layer's effects raster (the PDF's: 16 MB of RGBA at most).
export const EFFECTS_MAX_SIDE = 2048

// A layer's outer effects (shadow, glow, reflection) drawn alone on a transparent canvas as the raster path draws them
// under the layer, at most `pixelsPerPx` pixels per slide px and EFFECTS_MAX_SIDE a side: what a PDF, which has no
// blur of its own, places under the layer's vectors. With `items`, only the nested elements' whose effects open
// there, the layer's own with the first item (a PDF places each between the vectors before and after it). Undefined
// where nothing shows (outerEffectsBox: a caller tells that apart first) or the realm cannot draw it.
export async function rasterizeLayerEffects(
	layer: EffectsLayer,
	slide: { readonly width: number; readonly height: number },
	pixelsPerPx: number,
	options: PictureSource,
	items?: ItemRange
): Promise<LayerEffectsRaster | undefined> {
	const box = outerEffectsBox(layer, slide, items)

	if (box === undefined) return undefined

	const scale = Math.min(pixelsPerPx, EFFECTS_MAX_SIDE / Math.max(box.width, box.height))
	const width = Math.max(1, Math.ceil(box.width * scale))
	const height = Math.max(1, Math.ceil(box.height * scale))
	const canvas = options.canvas.canvas(width, height)
	const ctx = canvas?.getContext("2d") ?? null

	if (ctx === null) return undefined

	const first = (items?.start ?? 0) <= 0
	const effects = first ? (layer.effects ?? []).filter(isOuterEffect) : []
	const onText = layer.effectsOnText === true && layer.text !== undefined
	const own = contentBox(layer)
	// Copies drawn this far left land wholly left of the raster: only their shadows reach it.
	const away = Math.max(box.width, own.x + own.width - box.x) + 1
	const carried = first ? carriedShadowsAway(layer, away) : null

	if (carried === undefined) return undefined

	// Past the first range only the copies of the runs opening there are drawn: their pictures alone.
	const span = first ? undefined : elementEffectsSpan(layer.drawing, items)
	const pictures = await decodePictures(
		first ? layerImages(layer) : span === undefined ? [] : canvasDrawingImages(layer.drawing, span),
		first && onText && layer.text !== undefined ? canvasTextFonts(layer.text) : [],
		options,
		// The raster's own side: what lands on it is blurred or a copy at its size.
		Math.min(4096, Math.max(width, height))
	)

	try {
		const base = [scale, 0, 0, scale, -box.x * scale, -box.y * scale]
		const paint = layerPainter(ctx, layer, base, pictures.images)

		// In the raster path's order: the layer's effects first, cast by copies without the drawing's shadows (drawn
		// next), then the drawing's own shadows over them, offset back by as much as its copy is moved away.
		if (effects.length > 0) {
			const plain = layer.drawing.shadows.length > 0 ? { ...layer.drawing, shadows: [] } : layer.drawing

			paintLayerEffects(ctx, layer, effects, scale, away, (extra, silhouettes) => paint(extra, onText, plain, silhouettes))
		}

		if (carried !== null) paint([1, 0, 0, 1, -away, 0], false, carried)

		// Then the outer effects of the elements nested in the drawing (a grouped shape's), which are part of its content.
		if (elementEffectsBounds(layer.drawing, items) !== undefined)
			paintDrawingCanvas(ctx, layer.drawing, multiply(base, layer.matrix), pictures.images, {
				elementEffectsOnly: true,
				...(items === undefined ? {} : { elementEffectsItems: items })
			})

		const data = ctx.getImageData(0, 0, width, height).data

		return { box, width, height, rgba: new Uint8Array(data.buffer, data.byteOffset, data.byteLength) }
	} catch {
		// A raster the engine marked unreadable (an SVG picture taints it).
		return undefined
	} finally {
		pictures.release()
	}
}

// The farthest offset (drawing units) the canvas painter takes for a shadow (canvas.ts).
const MAX_SHADOW_OFFSET = 4096

// The layer's drawing with its shadows offset by `away` slide px to the right (in its own units), so a copy drawn
// `away` to the left casts them where the layer would; null when it carries none, undefined when they cannot be offset
// that far.
function carriedShadowsAway(layer: EffectsLayer, away: number): DrawingData | null | undefined {
	const drawing = layer.drawing

	if (drawing.shadows.length === 0) return null

	const [a = 1, b = 0, c = 0, d = 1] = layer.matrix
	const det = a * d - b * c

	if (!(Math.abs(det) > 1e-9)) return undefined

	// (away, 0) in slide px, in the drawing's units.
	const ax = (d * away) / det
	const ay = (-b * away) / det
	const shadows = drawing.shadows.map(shadow => ({ ...shadow, dx: shadow.dx + ax, dy: shadow.dy + ay }))

	if (shadows.some(shadow => Math.abs(shadow.dx) > MAX_SHADOW_OFFSET || Math.abs(shadow.dy) > MAX_SHADOW_OFFSET)) return undefined

	return { ...drawing, shadows }
}

// A text page's picture bullets drawn over their places (the page's objects of PICTURE_BULLET_OBJECT).
function paintPictureBullets(
	ctx: Canvas2DLike<RasterImage>,
	text: TextPage,
	matrix: Matrix,
	images: CanvasPaintContext<RasterImage>
): void {
	const page = text.page

	for (let k = 0; k < page.objectCount; k++) {
		const part = page.objectKinds[k] === PICTURE_BULLET_OBJECT ? text.images?.[page.objectInts[k * 3] ?? -1] : undefined
		const bitmap = part === undefined ? undefined : images.image(bulletImage(part))

		if (bitmap === undefined) continue

		const [x = 0, y = 0, w = 0, h = 0] = page.objectFloats.subarray(k * 4, k * 4 + 4)

		ctx.save()
		ctx.setTransform(matrix[0] ?? 1, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 1, matrix[4] ?? 0, matrix[5] ?? 0)
		ctx.drawImage(bitmap, x, y, w, h)
		ctx.restore()
	}
}

const MATH_FONTS = '"Cambria Math", "STIX Two Math", "Latin Modern Math", serif'

// A text page's equations drawn over their boxes (the page's objects of MATH_OBJECT): the layout the PDF draws,
// its tokens in a math face measured on this canvas, fitted to the box the text layout reserved.
function paintEquations(ctx: Canvas2DLike<RasterImage>, text: TextPage, matrix: Matrix): void {
	const page = text.page
	const maths = text.maths

	if (maths === undefined) return

	for (let k = 0; k < page.objectCount; k++) {
		const math = page.objectKinds[k] === MATH_OBJECT ? maths[page.objectInts[k * 3] ?? -1] : undefined

		if (math === undefined || math.color === "") continue

		const [x = 0, y = 0, w = 0, h = 0] = page.objectFloats.subarray(k * 4, k * 4 + 4)
		const font = (size: number, italic: boolean): string => `${italic ? "italic " : ""}${String(size)}px ${MATH_FONTS}`

		ctx.save()
		ctx.setTransform(matrix[0] ?? 1, matrix[1] ?? 0, matrix[2] ?? 0, matrix[3] ?? 1, matrix[4] ?? 0, matrix[5] ?? 0)

		const layout = mathLayout(math.tree, math.size, math.display, (token, size) => {
			ctx.font = font(size, false)

			return ctx.measureText(token).width
		})
		const box = layout.box
		const sx = box.width > 0 ? w / box.width : 1
		const sy = box.ascent + box.descent > 0 ? h / (box.ascent + box.descent) : 1
		const color = `#${math.color}`
		const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
		// The box's own space: its left edge on the baseline, scaled onto the box.
		const place = (inner: Matrix): void => {
			const [ia = 1, ib = 0, ic = 0, id = 1, ie = 0, iff = 0] = multiply(
				[a, b, c, d, e, f],
				multiply([sx, 0, 0, sy, x, y + box.ascent * sy], inner)
			)

			ctx.setTransform(ia, ib, ic, id, ie, iff)
		}

		ctx.textAlign = "left"
		ctx.textBaseline = "alphabetic"

		for (const item of layout.items) {
			const ink = item.color === undefined ? color : `#${item.color}`

			ctx.fillStyle = ink
			ctx.strokeStyle = ink

			if (item.kind === "text") {
				const scaleX = item.scaleX ?? 1
				const scaleY = item.scaleY ?? 1

				ctx.font = font(item.size, item.italic)

				const natural = ctx.measureText(item.text).width
				// A stretched glyph, and every token fitted to the width layout measured (upright), scaled about its origin.
				const fitted = scaleX * (natural > 0 ? item.width / natural : 1)

				place([fitted, 0, 0, scaleY, item.x * (1 - fitted), item.y * (1 - scaleY)])
				ctx.fillText(item.text, item.x, item.y)
			} else if (item.kind === "rule") {
				place(IDENTITY)
				ctx.fillRect(item.x, item.y, item.width, item.height)
			} else if (item.points.length >= 4) {
				place(IDENTITY)
				ctx.lineWidth = item.width
				ctx.lineCap = "round"
				ctx.lineJoin = "round"
				ctx.beginPath()
				ctx.moveTo(item.points[0] ?? 0, item.points[1] ?? 0)

				for (let p = 2; p + 1 < item.points.length; p += 2) ctx.lineTo(item.points[p] ?? 0, item.points[p + 1] ?? 0)

				ctx.stroke()
			}
		}

		ctx.restore()
	}
}

// Every picture a slide shows, once each (a picture bullet's too).
export function slideImages(render: SlideRender): DrawingImage[] {
	return picturesOf([render.background, ...render.layers.map(layer => layer.drawing)], render.layers)
}

function layerImages(layer: EffectsLayer): DrawingImage[] {
	return picturesOf([layer.drawing], [layer])
}

function picturesOf(drawings: readonly DrawingData[], layers: readonly EffectsLayer[]): DrawingImage[] {
	const seen = new Set<string>()
	const out: DrawingImage[] = []

	for (const layer of layers) {
		for (const part of layer.text?.images ?? []) {
			if (seen.has(part)) continue

			seen.add(part)
			out.push(bulletImage(part))
		}
	}

	for (const drawing of drawings) {
		for (const image of canvasDrawingImages(drawing)) {
			const key = image.partName ?? ""

			if (key === "" && image.bytes === undefined) continue
			if (key !== "" && seen.has(key)) continue

			if (key !== "") seen.add(key)

			out.push(image)
		}
	}

	return out
}

// The CSS fonts a slide's text draws in.
export function slideFonts(render: SlideRender): string[] {
	const fonts = new Set<string>()

	for (const layer of render.layers) if (layer.text !== undefined) for (const font of canvasTextFonts(layer.text)) fonts.add(font)

	return [...fonts]
}

const NATIVE: ReadonlySet<string> = new Set(["png", "jpeg", "gif", "bmp", "webp"])
const MIME: Readonly<Record<string, string>> = {
	png: "image/png",
	jpeg: "image/jpeg",
	gif: "image/gif",
	bmp: "image/bmp",
	webp: "image/webp"
}

export interface RasterizeOptions {
	readonly canvas: RealmCanvas
	// Deck size (EMU).
	readonly size: { readonly cx: number; readonly cy: number }
	readonly widthPx: number
	// A picture part's bytes; null when the package has none.
	readonly read: (part: string) => Promise<Uint8Array | null>
	// Decoded pictures shared across slides (the session's); absent: each slide decodes its own and closes them.
	readonly pictures?: DecodedPictures
}

// Decodes running at once for one slide (each can hold up to maxSide² pixels while it runs).
const DECODE_CONCURRENCY = 4

// Runs `jobs` at most `limit` at a time; every job settles before this does, and the first failure is thrown then.
async function settleAll(jobs: readonly (() => Promise<void>)[], limit: number): Promise<void> {
	let next = 0
	let failure: { readonly error: unknown } | undefined
	const lane = async (): Promise<void> => {
		while (next < jobs.length) {
			const job = jobs[next++] as () => Promise<void>

			try {
				await job()
			} catch (error) {
				failure ??= { error }
			}
		}
	}

	await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, lane))

	if (failure !== undefined) throw failure.error
}

export interface RasterizedSlide {
	readonly bitmap: RasterImage
	readonly width: number
	readonly height: number
	readonly undrawn: ReadonlyMap<UndrawnEffect, number>
}

// A slide's pictures decoded for the canvas painter (at most `maxSide` px a side) and its faces loaded; release()
// closes the decodes it owns and gives back the shared ones it holds. On a failure everything is released first.
export interface SlidePictures {
	readonly images: CanvasPaintContext<RasterImage>
	release(): void
}

export function decodeSlidePictures(render: SlideRender, options: RasterizeOptions, maxSide: number): Promise<SlidePictures> {
	return decodePictures(slideImages(render), slideFonts(render), options, maxSide)
}

// Where pictures are read and decoded from (RasterizeOptions' own).
export type PictureSource = Pick<RasterizeOptions, "canvas" | "read" | "pictures">

async function decodePictures(
	images: readonly DrawingImage[],
	fonts: readonly string[],
	options: PictureSource,
	maxSide: number
): Promise<SlidePictures> {
	const decoded = new Map<DrawingImage, RasterImage>()
	const byPart = new Map<string, RasterImage | undefined>()
	const pictures = options.pictures
	// Decodes this slide owns (closed after), and the shared ones it holds (released after).
	const owned: RasterImage[] = []
	const held: string[] = []
	const jobs: (() => Promise<void>)[] = []
	const release = (): void => {
		for (const bitmap of owned) bitmap.close()

		for (const key of held) pictures?.release(key)

		owned.length = 0
		held.length = 0
	}

	for (const image of images) {
		// An SVG picture without a raster fallback (asvg:svgBlip alone) is rasterised where SVG can be decoded.
		const svg = image.format === "svg" && image.partName !== undefined

		if (!NATIVE.has(image.format) && !svg) continue

		const part = image.partName

		if (part !== undefined) {
			if (byPart.has(part)) continue

			byPart.set(part, undefined)

			const load = async (): Promise<RasterImage | undefined> => {
				const bytes = await options.read(part)

				if (bytes === null) return undefined

				return svg ? options.canvas.svg?.(bytes, maxSide) : options.canvas.decode(bytes, MIME[image.format] ?? "", maxSide)
			}

			if (pictures === undefined) {
				jobs.push(async () => {
					const bitmap = await load()

					if (bitmap !== undefined) owned.push(bitmap)

					byPart.set(part, bitmap)
				})
			} else {
				const key = DecodedPictures.key(part, svg, maxSide)

				held.push(key)
				jobs.push(async () => {
					byPart.set(part, await pictures.acquire(key, load))
				})
			}
		} else if (image.bytes !== undefined && !svg) {
			const bytes = image.bytes

			jobs.push(async () => {
				const bitmap = await options.canvas.decode(bytes, MIME[image.format] ?? "", maxSide)

				if (bitmap === undefined) return

				owned.push(bitmap)
				decoded.set(image, bitmap)
			})
		}
	}

	try {
		await settleAll(jobs, DECODE_CONCURRENCY)
		await options.canvas.fontsReady(fonts)
	} catch (error) {
		release()

		throw error
	}

	const lookup = (image: DrawingImage): RasterImage | undefined =>
		decoded.get(image) ?? (image.partName === undefined ? undefined : byPart.get(image.partName))

	return { images: { image: lookup, surface: realmSurface(options.canvas) }, release }
}

// A slide as a bitmap `widthPx` wide (its height from the deck's aspect): pictures decoded at most twice the width
// (a cropped picture shows more of its pixels than its box), faces loaded, painted, the canvas handed off as the
// bitmap. Undefined when the realm has no canvas of that size.
export async function rasterizeSlide(render: SlideRender, options: RasterizeOptions): Promise<RasterizedSlide | undefined> {
	const slideWidth = Math.max(1, options.size.cx / EMU_PER_PX)
	const slideHeight = Math.max(1, options.size.cy / EMU_PER_PX)
	const width = Math.max(1, Math.round(options.widthPx))
	const height = Math.max(1, Math.round((width * slideHeight) / slideWidth))
	const canvas = options.canvas.canvas(width, height)
	const ctx = canvas?.getContext("2d") ?? null

	if (canvas === undefined || ctx === null) return undefined

	const pictures = await decodeSlidePictures(render, options, Math.min(4096, width * 2))

	try {
		ctx.fillStyle = "#ffffff"
		ctx.fillRect(0, 0, width, height)

		const undrawn = paintSlideCanvas(ctx, render, width / slideWidth, pictures.images)

		return { bitmap: canvas.transferToImageBitmap(), width, height, undrawn }
	} finally {
		pictures.release()
	}
}

// Decoded pictures shared by the slides of a session (thumbnails, show layers), by part and decode size: in use they
// stay, idle ones are kept up to a byte budget (least recently used closed first) and all are closed by clear().
export const DECODED_PICTURE_BYTES = 32 * 1024 * 1024
// Entries kept at most (parts that did not decode are remembered too, at no bytes).
const MAX_DECODED_PICTURES = 1024

interface DecodedPicture {
	readonly loaded: Promise<RasterImage | undefined>
	bitmap: RasterImage | undefined
	bytes: number
	users: number
}

export class DecodedPictures {
	private readonly entries = new Map<string, DecodedPicture>()
	private idleBytes = 0
	private readonly limit: number
	private cleared = false
	decodes = 0
	closed = 0

	constructor(limit: number = DECODED_PICTURE_BYTES) {
		this.limit = limit
	}

	static key(part: string, svg: boolean, maxSide: number): string {
		return `${svg ? "svg" : "raster"}\u0000${String(maxSide)}\u0000${part}`
	}

	get size(): number {
		return this.entries.size
	}

	// The picture, decoded once by `load` and held until release(key).
	acquire(key: string, load: () => Promise<RasterImage | undefined>): Promise<RasterImage | undefined> {
		let entry = this.entries.get(key)

		if (entry === undefined) {
			this.decodes++

			const created: DecodedPicture = {
				bitmap: undefined,
				bytes: 0,
				users: 0,
				loaded: load().then(
					bitmap => {
						if (bitmap === undefined) return undefined

						// Cleared or evicted while it decoded: nobody can release it later, so the slide waiting gets none.
						if (this.cleared || this.entries.get(key) !== created) {
							bitmap.close()
							this.closed++

							return undefined
						}

						created.bitmap = bitmap
						created.bytes = bitmap.width * bitmap.height * 4

						if (created.users === 0) this.idle(created.bytes)

						return bitmap
					},
					(error: unknown) => {
						// Not remembered: the next slide that shows it tries again.
						if (this.entries.get(key) === created) this.entries.delete(key)

						throw error
					}
				)
			}

			entry = created
		} else {
			this.entries.delete(key)

			if (entry.users === 0) this.idleBytes -= entry.bytes
		}

		entry.users++
		this.entries.set(key, entry)

		return entry.loaded
	}

	release(key: string): void {
		const entry = this.entries.get(key)

		if (entry === undefined || entry.users === 0) return

		entry.users--

		if (entry.users === 0) this.idle(entry.bytes)
	}

	private idle(bytes: number): void {
		this.idleBytes += bytes

		for (const [key, entry] of this.entries) {
			if (this.idleBytes <= this.limit && this.entries.size <= MAX_DECODED_PICTURES) break
			if (entry.users > 0) continue

			this.drop(key, entry)
		}
	}

	private drop(key: string, entry: DecodedPicture): void {
		this.entries.delete(key)

		if (entry.users === 0) this.idleBytes -= entry.bytes

		if (entry.bitmap !== undefined) {
			entry.bitmap.close()
			this.closed++
		}
	}

	clear(): void {
		this.cleared = true

		for (const [key, entry] of [...this.entries]) this.drop(key, entry)
	}
}

// Thumbnails by slide, revision and width, least recently used evicted first (closed as they go) beyond the byte
// budget.
export class ThumbnailCache {
	private readonly entries = new Map<string, { readonly bitmap: RasterImage; readonly bytes: number }>()
	private used = 0
	private readonly limit: number
	closed = 0

	constructor(limit: number = THUMB_CACHE_BYTES) {
		this.limit = limit
	}

	get bytes(): number {
		return this.used
	}

	get size(): number {
		return this.entries.size
	}

	// `revision`: the slide's, or a stamp of it and the levels it is drawn on ("3.1.0": slide, layout, master).
	static key(slide: number, revision: number | string, width: number): string {
		return `${String(slide)}:${String(revision)}:${String(width)}`
	}

	get(key: string): RasterImage | undefined {
		const entry = this.entries.get(key)

		if (entry === undefined) return undefined

		// Most recent last.
		this.entries.delete(key)
		this.entries.set(key, entry)

		return entry.bitmap
	}

	put(key: string, bitmap: RasterImage): void {
		const bytes = bitmap.width * bitmap.height * 4
		const old = this.entries.get(key)

		if (old !== undefined) this.drop(key, old)

		// One larger than the whole budget is not kept.
		if (bytes > this.limit) {
			bitmap.close()
			this.closed++

			return
		}

		this.entries.set(key, { bitmap, bytes })
		this.used += bytes

		for (const [oldest, entry] of this.entries) {
			if (this.used <= this.limit) break

			this.drop(oldest, entry)
		}
	}

	// Drops every entry of a slide whose revision (or stamp) is no longer `current`.
	invalidate(slide: number, current: number | string): void {
		const prefix = `${String(slide)}:`

		for (const [key, entry] of [...this.entries])
			if (key.startsWith(prefix) && !key.startsWith(`${prefix}${String(current)}:`)) this.drop(key, entry)
	}

	clear(): void {
		for (const [key, entry] of [...this.entries]) this.drop(key, entry)
	}

	private drop(key: string, entry: { readonly bitmap: RasterImage; readonly bytes: number }): void {
		this.entries.delete(key)
		this.used -= entry.bytes
		entry.bitmap.close()
		this.closed++
	}
}
