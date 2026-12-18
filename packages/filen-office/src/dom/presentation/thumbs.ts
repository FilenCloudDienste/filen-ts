import {
	canvasDrawingImages,
	canvasTextFonts,
	paintDrawingCanvas,
	paintTextPageCanvas,
	type Canvas2DLike,
	type CanvasPaintContext
} from "../../core/drawingml/canvas"
import { EMU_PER_PX, multiply, type DrawingData, type DrawingImage } from "../../core/drawingml/index"
import type { Box } from "../../core/presentation/pages"
import type { RenderEffect, RenderEffects, SlideLayer, SlideRender, TextPage } from "../../core/presentation/output"
import { PICTURE_BULLET_OBJECT, bulletImage } from "../../core/presentation/text/page"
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

function color(rgba: number): string {
	return `#${(rgba >>> 0).toString(16).padStart(8, "0")}`
}

// Effects of a layer the canvas does not draw exactly (counted per kind for the effects report).
export type UndrawnEffect = "innerShadow" | "softEdge"

// A layer-space offset (drawing px) on the slide: through the linear part of the layer's matrix.
function slideOffset(matrix: Matrix, dx: number, dy: number): [number, number] {
	const [a = 1, b = 0, c = 0, d = 1] = matrix

	return [a * dx + c * dy, b * dx + d * dy]
}

// Draws what a layer's outer effects add under it: a shadow or glow as the canvas shadow of a copy drawn far off the
// canvas (so only the shadow lands; the layer itself is drawn once, after), the reflection as a mirrored copy below at
// the mean of its opacities. Inner shadows and soft edges are not drawn (counted for the effects report). A shadow's
// offset is in the layer's drawing space (`matrix` takes it to the slide), as the SVG compositor filters the drawing.
function paintEffects(
	ctx: Canvas2DLike<RasterImage>,
	effects: RenderEffects,
	scale: number,
	paint: (extra: Matrix) => void,
	undrawn: Map<UndrawnEffect, number>,
	bottom: number,
	away: number,
	matrix: Matrix
): void {
	const cast = (shadow: string, blur: number, dx: number, dy: number): void => {
		ctx.save()
		ctx.shadowColor = shadow
		ctx.shadowBlur = Math.max(0, blur) * scale
		ctx.shadowOffsetX = (dx + away) * scale
		ctx.shadowOffsetY = dy * scale
		paint([1, 0, 0, 1, -away, 0])
		ctx.restore()
	}

	for (const effect of effects) {
		switch (effect.kind) {
			case "outerShadow":
				cast(color(effect.color), effect.blur, ...slideOffset(matrix, effect.dx, effect.dy))
				break
			case "glow":
				// The SVG compositor's drop-shadow(0 0 radius): a Gaussian of deviation radius / 2.
				cast(color(effect.color), effect.radius, 0, 0)
				break
			case "reflection": {
				const alpha = Math.min(1, Math.max(0, (effect.startAlpha + effect.endAlpha) / 2))

				if (alpha <= 0) break

				ctx.save()
				ctx.globalAlpha *= alpha
				// Mirrored about the layer's bottom edge, `distance` below it.
				paint([1, 0, 0, -1, 0, 2 * bottom + effect.distance])
				ctx.restore()
				break
			}
			case "innerShadow":
			case "softEdge":
				undrawn.set(effect.kind, (undrawn.get(effect.kind) ?? 0) + 1)
				break
			default:
				break
		}
	}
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
	// Further than any layer reaches: copies drawn this far left cast only their shadows onto the canvas.
	const away = Math.max(render.background.width, render.background.height, 1) * 4

	paintDrawingCanvas(ctx, render.background, base, images)

	for (const layer of render.layers) {
		const paint = layerPainter(ctx, layer, base, images)
		const effects = layer.effects ?? []

		if (effects.length > 0)
			paintEffects(
				ctx,
				effects,
				scale,
				extra => paint(extra, layer.effectsOnText === true),
				undrawn,
				layerBottom(layer),
				away,
				layer.matrix
			)

		paint([1, 0, 0, 1, 0, 0])
	}

	return undrawn
}

// Paints a layer under `base` (slide px → device px) and an `extra` slide-px matrix: its drawing (or `drawing` in its
// place), and its text when `text`. The effects are the drawing's, or its text's when the shape draws no fill or line
// (effectsOnText).
function layerPainter(
	ctx: Canvas2DLike<RasterImage>,
	layer: SlideLayer,
	base: Matrix,
	images: CanvasPaintContext<RasterImage>
): (extra: Matrix, text?: boolean, drawing?: DrawingData) => void {
	return (extra, text = true, drawing = layer.drawing) => {
		paintDrawingCanvas(ctx, drawing, multiply(base, multiply(extra, layer.matrix)), images)

		if (text && layer.text !== undefined) {
			const matrix = multiply(base, multiply(extra, layer.textMatrix ?? layer.matrix))

			paintTextPageCanvas(ctx, layer.text, matrix)
			paintPictureBullets(ctx, layer.text, matrix, images)
		}
	}
}

// The slide y of a layer's bottom edge: what its reflection mirrors about.
function layerBottom(layer: SlideLayer): number {
	const [, , , d = 1, , f = 0] = layer.matrix

	return f + d * layer.drawing.height
}

// The effects drawn around a layer, under it, rather than on it.
export function isOuterEffect(effect: RenderEffect): boolean {
	return effect.kind === "outerShadow" || effect.kind === "glow" || effect.kind === "reflection"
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
// Strokes, caps and arrowheads past a drawing's box (slide px).
const STROKE_SLACK = 4

// What a layer covers (slide px): its drawing, and its text where its effects are drawn on it.
function layerBox(layer: SlideLayer): Box {
	const drawing = mappedBox(layer.matrix, layer.drawing.width, layer.drawing.height)
	const text = layer.text

	return grown(
		text === undefined ? drawing : union(drawing, mappedBox(layer.textMatrix ?? layer.matrix, text.page.width, text.page.height)),
		STROKE_SLACK
	)
}

// Where a layer's outer effects land (slide px), within the slide: its own (glow, reflection, shadows past the first)
// and the outer shadow its drawing carries; undefined when nothing of them can show.
export function outerEffectsBox(layer: SlideLayer, slide: { readonly width: number; readonly height: number }): Box | undefined {
	const own = layerBox(layer)
	const bottom = layerBottom(layer)
	const [a = 1, b = 0, c = 0, d = 1] = layer.matrix
	const linear = Math.max(Math.hypot(a, b), Math.hypot(c, d))
	let box: Box | undefined

	for (const shadow of layer.drawing.shadows) {
		const [dx, dy] = slideOffset(layer.matrix, shadow.dx, shadow.dy)

		box = union(box, grown({ ...own, x: own.x + dx, y: own.y + dy }, Math.max(0, shadow.blur) * linear * BLUR_REACH))
	}

	for (const effect of layer.effects ?? []) {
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
					box = union(box, { ...own, y: 2 * bottom + effect.distance - (own.y + own.height) })
				break
			default:
				break
		}
	}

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
// blur of its own, places under the layer's vectors. Undefined where nothing shows (outerEffectsBox: a caller tells
// that apart first) or the realm cannot draw it.
export async function rasterizeLayerEffects(
	layer: SlideLayer,
	slide: { readonly width: number; readonly height: number },
	pixelsPerPx: number,
	options: PictureSource
): Promise<LayerEffectsRaster | undefined> {
	const box = outerEffectsBox(layer, slide)

	if (box === undefined) return undefined

	const scale = Math.min(pixelsPerPx, EFFECTS_MAX_SIDE / Math.max(box.width, box.height))
	const width = Math.max(1, Math.ceil(box.width * scale))
	const height = Math.max(1, Math.ceil(box.height * scale))
	const canvas = options.canvas.canvas(width, height)
	const ctx = canvas?.getContext("2d") ?? null

	if (ctx === null) return undefined

	const effects = (layer.effects ?? []).filter(isOuterEffect)
	const onText = layer.effectsOnText === true && layer.text !== undefined
	const own = layerBox(layer)
	// Copies drawn this far left land wholly left of the raster: only their shadows reach it.
	const away = Math.max(box.width, own.x + own.width - box.x) + 1
	const carried = carriedShadowsAway(layer, away)

	if (carried === undefined) return undefined

	const pictures = await decodePictures(
		layerImages(layer),
		onText && layer.text !== undefined ? canvasTextFonts(layer.text) : [],
		options,
		// The raster's own side: what lands on it is blurred or a copy at its size.
		Math.min(4096, Math.max(width, height))
	)

	try {
		const paint = layerPainter(ctx, layer, [scale, 0, 0, scale, -box.x * scale, -box.y * scale], pictures.images)

		// In the raster path's order: the layer's effects first, cast by copies without the drawing's shadows (drawn
		// next), then the drawing's own shadows over them, offset back by as much as its copy is moved away.
		if (effects.length > 0) {
			const plain = layer.drawing.shadows.length > 0 ? { ...layer.drawing, shadows: [] } : layer.drawing

			paintEffects(ctx, effects, scale, extra => paint(extra, onText, plain), new Map(), layerBottom(layer), away, layer.matrix)
		}

		if (carried !== null) paint([1, 0, 0, 1, -away, 0], false, carried)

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
function carriedShadowsAway(layer: SlideLayer, away: number): DrawingData | null | undefined {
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

// Every picture a slide shows, once each (a picture bullet's too).
export function slideImages(render: SlideRender): DrawingImage[] {
	return picturesOf([render.background, ...render.layers.map(layer => layer.drawing)], render.layers)
}

function layerImages(layer: SlideLayer): DrawingImage[] {
	return picturesOf([layer.drawing], [layer])
}

function picturesOf(drawings: readonly DrawingData[], layers: readonly SlideLayer[]): DrawingImage[] {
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
