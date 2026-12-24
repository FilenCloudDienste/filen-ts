import { ByteWriter } from "../pdfwrite/bytes"
import { ContentBuilder, type Matrix } from "../pdfwrite/content"
import type { PdfFontFaceRequest, PdfFontSet, PdfShapedText } from "../pdfwrite/fonts/fontSet"
import { smallCapsPieces, type CapsPiece } from "../pdfwrite/fonts/smallCaps"
import type { PdfGradient } from "../pdfwrite/shading"
import type { PdfImageData } from "../pdfwrite/images"
import type { PdfImage, PdfPage } from "../pdfwrite/page"
import type { PdfImageSource, PlacedSize } from "../pdfwrite/writer"
import { hasRightToLeft } from "../text/bidi"
import type { ItemRange } from "./canvasEffects"
import { addedClip, clipSetOf, type ClipSet } from "./clipSet"
import { closedCommands, commandBounds, compoundMask, openLineSide, type CompoundMask } from "./compoundLine"
import type { DrawingData } from "./data"
import {
	ITEM_FILL_MODIFIER_MASK,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	pathGradientCircle,
	type DrawingClip,
	type DrawingImage,
	type DrawingText,
	type GradientStops,
	type ImageTile,
	type Paint,
	type Stroke,
	type TextRun
} from "./displayList"
import {
	averageColor,
	blockTop,
	boundsThrough,
	clamp,
	ELLIPSIS,
	finite,
	index,
	insetOf,
	bulletRunOf,
	bulletShown,
	linearGradientLine,
	MAX_COORD,
	matrixOf,
	mixRgba,
	modify,
	patternCoverage,
	presetDashes,
	PX_PER_PT,
	recolorPixels,
	recolors,
	rgbaFrom,
	runPx,
	runShown,
	stopCount,
	type RunBudget,
	warpedBody
} from "./paintShared"
import { averageShade } from "./shade"
import { layoutBlock } from "./textBlock"

// A drawing's display list painted onto a PDF page as vectors: paths with their fills (solid, linear and path
// gradients as shadings, patterns as the blend of their colours, pictures clipped by the path), strokes with
// widths, caps, joins, dashes and compound or inset lines (soft-masked), clips (and their parents), pictures with
// their crop and opacity, and text shaped by the export's fonts. What it draws matches the SVG painter
// (react/docx/paint/drawing.ts) item for item; shadows and a clip group's opacity as one group are not drawn (each
// item takes the group's opacity).
//
// Coordinates are the drawing's px; `placement` maps them onto the page's px (see core/pdfwrite/page.ts). The
// caller opens the marked content (a Figure, or an artifact) around it.

// Shadows are not drawn, and text takes the export's fonts.
export type PdfDrawingData = Omit<DrawingData, "shadows" | "textFonts" | "runFonts">

export interface PdfDrawingContext {
	readonly page: PdfPage
	readonly fonts: PdfFontSet
	// The picture of a drawing image as drawn (recoloured, and grey where `gray` is: see pictureSource), written once
	// per export (undefined: it does not draw). `size` is where it is about to be drawn (PdfImageSource.size), for pictureSource.
	image(image: DrawingImage, size?: PlacedSize): Promise<PdfImage | undefined>
	// The family text without a typeface of its own is drawn in.
	readonly defaultFamily: string
	// Every colour drawn as its grey (a sheet printed in black and white).
	readonly gray?: boolean
}

// A picture's dedupe key: its part (or other key) plus the recolouring it is drawn with (`gray` as pictureSource takes
// it).
export function pictureKey(image: DrawingImage, key: string, gray: boolean = false): string {
	const base = gray ? `${key}|gray` : key

	if (!recolors(image)) return base

	return `${base}|${image.grayscale ? 1 : 0}|${String(image.biLevel)}|${String(image.brightness)}|${String(image.contrast)}|${String(image.duotone)}|${String(image.colorChange)}`
}

// The image source for a drawing image's bytes: recoloured as the screen draws it (decoded, then written as pixels),
// at most the pixels its drawn `size` needs. `gray` turns what that gives to its grey (a sheet printed in black and
// white).
export function pictureSource(
	image: DrawingImage,
	data: PdfImageData,
	key: string | undefined,
	size?: PlacedSize,
	gray: boolean = false
): PdfImageSource {
	const sized = size === undefined ? {} : { size }
	const recolored = recolors(image)

	if (!recolored && !gray) return key === undefined ? { data, ...sized } : { data, key, ...sized }

	return {
		data,
		...(key === undefined ? {} : { key: pictureKey(image, key, gray) }),
		...sized,
		transform: rgba => {
			if (recolored) recolorPixels(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), image)
			if (gray) grayPixels(rgba)
		}
	}
}

const MAX_ITEMS = 200_000
const MAX_RUNS = 50_000
// Synthetic italic: the slant of a face drawn in place of an italic one.
const FAUX_ITALIC = 0.21

// The grey of a colour as SVG's saturate(0) gives it (Filter Effects 1 §feColorMatrix).
export function grayRgba(color: number): number {
	const r = (color >>> 24) & 255
	const g = (color >>> 16) & 255
	const b = (color >>> 8) & 255
	const y = 0.213 * r + 0.715 * g + 0.072 * b

	return rgbaFrom(y, y, y, color & 255)
}

// Straight RGBA turned to its grey in place, as grayRgba turns a colour.
export function grayPixels(rgba: Uint8Array): void {
	for (let k = 0; k + 3 < rgba.length; k += 4) {
		const y = Math.round(0.213 * (rgba[k] ?? 0) + 0.715 * (rgba[k + 1] ?? 0) + 0.072 * (rgba[k + 2] ?? 0))

		rgba[k] = y
		rgba[k + 1] = y
		rgba[k + 2] = y
	}
}

function identity(m: Matrix): boolean {
	return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0
}

class DrawingPainter {
	private readonly runs: RunBudget = { left: MAX_RUNS }
	private readonly clipSets = new Map<number, ClipSet | undefined>()
	// Whether a run's lower case is drawn as smaller capitals, by run.
	private readonly smallCaps = new WeakMap<TextRun, boolean>()

	private readonly data: PdfDrawingData
	private readonly context: PdfDrawingContext

	constructor(data: PdfDrawingData, context: PdfDrawingContext) {
		this.data = data
		this.context = context
	}

	private get page(): PdfPage {
		return this.context.page
	}

	private color(color: number): number {
		const value = color >>> 0

		return this.context.gray === true ? grayRgba(value) : value
	}

	async paint(placement: Matrix, items?: ItemRange): Promise<void> {
		const data = this.data
		const page = this.page
		const width = clamp(data.width, 0, MAX_COORD, 0)
		const height = clamp(data.height, 0, MAX_COORD, 0)

		page.saveState()

		if (!identity(placement)) page.concat(placement)

		try {
			if (typeof data.background === "number" && width > 0 && height > 0 && (items?.start ?? 0) <= 0) {
				page.fillColor(this.color(data.background)).rect(0, 0, width, height).fill()
			}

			const count = Math.min(
				index(data.itemCount) < 0 ? 0 : data.itemCount,
				MAX_ITEMS,
				Math.floor(data.itemFloats.length / ITEM_FLOATS),
				Math.floor(data.itemInts.length / ITEM_INTS)
			)
			const itemClips = data.itemClips instanceof Int32Array ? data.itemClips : null
			const end = Math.min(count, items?.end ?? count)

			for (let item = Math.max(0, items?.start ?? 0); item < end; item++) {
				const i = item * ITEM_INTS
				const flags = data.itemInts[i + ItemInt.FLAGS] ?? 0

				if ((flags & ItemFlag.HIDDEN) !== 0) continue

				const clips = this.clipSet(itemClips === null ? -1 : index(itemClips[item]))

				// A malformed clip hides the item rather than showing what it would have clipped away.
				if (clips === undefined) continue

				await this.item(item, flags, clips)
			}
		} finally {
			page.restoreState()
		}
	}

	// --- Clips ---

	private clips(): readonly DrawingClip[] {
		return Array.isArray(this.data.clips) ? this.data.clips : []
	}

	private clipSet(clipIndex: number): ClipSet | undefined {
		if (this.clipSets.has(clipIndex)) return this.clipSets.get(clipIndex)

		const result = clipSetOf(this.clips(), clipIndex)

		this.clipSets.set(clipIndex, result)

		return result
	}

	// Intersects the clip with one clip of a set (in drawing space): its shapes unioned. A boolean region is its added
	// clips' areas with the subtracted ones cut out even-odd (exact where they lie inside what is added and apart); one
	// that adds a single clip, itself in the set, cuts each subtracted area out of the plane.
	private applyClip(clipIndex: number): void {
		const clip = this.clips()[clipIndex]
		const page = this.page

		if (clip === undefined) return

		let any = false
		const shape = (m: ArrayLike<number>, first: number, count: number, coord: number): void => {
			if (count <= 0) return

			page.pathCommands(this.data.commands, this.data.coords, index(first), count, index(coord), matrixOf(m))
			any = true
		}
		const shapes = (from: DrawingClip): void => {
			shape(from.matrix, from.firstCommand, from.commandCount, from.firstCoord)

			for (const extra of from.shapes ?? []) shape(extra.matrix, extra.firstCommand, extra.commandCount, extra.firstCoord)
		}

		if (addedClip(clip) !== undefined) {
			const size = Math.max(clamp(this.data.width, 0, MAX_COORD, 0), clamp(this.data.height, 0, MAX_COORD, 0), 1) * 64

			for (const member of clip.subtract ?? []) {
				const other = member < clipIndex ? this.clips()[member] : undefined

				if (other === undefined || other.add !== undefined) continue

				page.rect(-size, -size, size * 2, size * 2)
				shapes(other)
				page.clip(true)
			}

			return
		}

		if (clip.add !== undefined) {
			const members = (list: readonly number[]): void => {
				for (const member of list) {
					const other = this.clips()[member]

					if (other !== undefined && other.add === undefined) shapes(other)
				}
			}

			members(clip.add)

			// Cut out of nothing, the subtracted shapes would show themselves.
			if (any) members(clip.subtract ?? [])
		} else {
			shapes(clip)
		}

		// A clip without commands hides everything it clips.
		if (!any) page.rect(0, 0, 0, 0)

		page.clip(clip.add !== undefined ? (clip.subtract?.length ?? 0) > 0 : clip.evenOdd && (clip.shapes?.length ?? 0) === 0)
	}

	// --- Items ---

	private async item(item: number, flags: number, { clips, opacity }: ClipSet): Promise<void> {
		const data = this.data
		const page = this.page
		const i = item * ITEM_INTS
		const f = item * ITEM_FLOATS
		const kind = data.itemInts[i + ItemInt.KIND]

		page.saveState()

		try {
			for (const clip of clips) this.applyClip(clip)

			const blend = flags & ItemFlag.BLEND_MASK

			if (blend !== 0)
				page.graphicsState({
					blend: blend === ItemFlag.BLEND_MULTIPLY ? "Multiply" : blend === ItemFlag.BLEND_LIGHTEN ? "Lighten" : "Difference"
				})

			const m = matrixOf(data.itemFloats, f)

			if (!identity(m)) page.concat(m)

			switch (kind) {
				case ItemKind.PATH:
					await this.pathItem(i, f, flags, opacity)
					break
				case ItemKind.IMAGE:
					await this.imageItem(i, f, opacity)
					break
				case ItemKind.TEXT:
					await this.textItem(i, f, opacity)
					break
				default:
					break
			}
		} finally {
			page.restoreState()
		}
	}

	private box(f: number): [number, number, number, number] {
		const m = this.data.itemFloats

		return [
			clamp(m[f + ItemFloat.X], -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.Y], -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.WIDTH], 0, MAX_COORD, 0),
			clamp(m[f + ItemFloat.HEIGHT], 0, MAX_COORD, 0)
		]
	}

	// Whether the item has a path of its own. State operators go before one is built (none inside a path object, §8.2).
	private hasPath(i: number): boolean {
		const ints = this.data.itemInts

		return (
			index(ints[i + ItemInt.FIRST_COMMAND]) >= 0 &&
			index(ints[i + ItemInt.COMMAND_COUNT]) > 0 &&
			index(ints[i + ItemInt.FIRST_COORD]) >= 0
		)
	}

	// Appends the item's own path; false when it has none.
	private path(i: number): boolean {
		const ints = this.data.itemInts
		const first = index(ints[i + ItemInt.FIRST_COMMAND])
		const count = index(ints[i + ItemInt.COMMAND_COUNT])
		const coord = index(ints[i + ItemInt.FIRST_COORD])

		if (!this.hasPath(i)) return false

		this.page.pathCommands(this.data.commands, this.data.coords, first, Math.min(count, this.data.commands.length - first), coord)

		return true
	}

	private alpha(color: number, opacity: number): number {
		if (opacity >= 1) return color

		return ((color & 0xffffff00) | Math.round((color & 255) * opacity)) >>> 0
	}

	// A mesh's corner colours as drawn.
	private meshColors(colors: Uint32Array, opacity: number): Uint32Array {
		return opacity >= 1 && this.context.gray !== true ? colors : colors.map(color => this.alpha(this.color(color), opacity))
	}

	private async pathItem(i: number, f: number, flags: number, opacity: number): Promise<void> {
		const ints = this.data.itemInts
		const page = this.page
		const evenOdd = (flags & ItemFlag.EVEN_ODD) !== 0
		const box = this.box(f)
		const fill = index(ints[i + ItemInt.FILL])
		const stroke = index(ints[i + ItemInt.STROKE])
		const paint = fill < 0 ? undefined : this.data.paints[fill]

		if (paint !== undefined) {
			const solid = this.solidOf(paint, box, flags & ITEM_FILL_MODIFIER_MASK)

			if (solid === undefined && paint.kind === "shaded") {
				// A plain mesh's outline is its triangles (a 3D scene's, a gradient triangle's), which the shading paints
				// exactly: no clip path is written. One the writer refuses fills the outline in its mean colour.
				if (!(await page.mesh({ points: paint.points, colors: this.meshColors(paint.colors, opacity) })) && this.hasPath(i)) {
					page.fillColor(this.alpha(this.color(averageShade(paint.colors)), opacity))
					this.path(i)
					page.fill(evenOdd)
				}
			} else if (solid !== undefined) {
				if ((solid & 255) > 0 && this.hasPath(i)) {
					page.fillColor(this.alpha(this.color(solid), opacity))
					this.path(i)
					page.fill(evenOdd)
				}
			} else if (this.hasPath(i)) {
				page.saveState()
				this.path(i)
				page.clip(evenOdd)
				await this.paintArea(paint, box, opacity)
				page.restoreState()
			}
		}

		const line: Stroke | undefined = stroke < 0 ? undefined : this.data.strokes[stroke]

		if (line !== undefined) await this.strokePath(i, line, box, opacity, evenOdd)
	}

	// A paint as one colour when it is one (or is drawn as one: a pattern, a flat box's gradient, a shaded mesh);
	// undefined for what paints an area (gradients, pictures).
	private solidOf(paint: Paint, box: readonly [number, number, number, number], modifier: number): number | undefined {
		const flat = !(box[2] > 0 && box[3] > 0)

		switch (paint.kind) {
			case "solid":
				return modify(paint.color >>> 0, modifier)
			case "linear":
			case "path":
				return flat || stopCount(paint.stops) === 0 ? averageColor(paint.stops) : undefined
			case "gradient":
				return stopCount(paint.stops) === 0 ? 0 : undefined
			case "pattern":
				return mixRgba(paint.background >>> 0, paint.foreground >>> 0, patternCoverage(paint.pattern))
			case "shaded":
				// A plain Gouraud mesh paints its area (a type 4 shading); one with a centre ramp, its mean colour.
				return paint.ramp === null &&
					paint.points instanceof Float32Array &&
					paint.colors instanceof Uint32Array &&
					paint.colors.length >= 3
					? undefined
					: paint.colors instanceof Uint32Array
						? averageShade(paint.colors)
						: 0
			case "image":
				return flat ? 0 : undefined
		}
	}

	// Paints the current clip with a gradient or picture paint over the item's box (local space).
	private async paintArea(paint: Paint, box: readonly [number, number, number, number], opacity: number): Promise<void> {
		const [x, y, width, height] = box
		const page = this.page

		switch (paint.kind) {
			case "linear": {
				await page.gradient(
					this.gradient(
						"axial",
						linearGradientLine(paint.angle, paint.scaled, x, y, width, height),
						paint.stops,
						0,
						"pad",
						[x, y, x + width, y + height],
						opacity
					)
				)
				break
			}
			case "path": {
				const { cx, cy, rx, ry, inner } = pathGradientCircle(paint, width, height)

				// The unit circle placed as the gradient's ellipse, as the canvas painter draws it; bounds are the box there.
				page.saveState()
				page.concat([rx * width, 0, 0, ry * height, x + cx * width, y + cy * height])
				await page.gradient(
					this.gradient(
						"radial",
						[0, 0, 0, 0, 0, 1],
						paint.stops,
						inner,
						"pad",
						[-cx / rx, -cy / ry, (1 - cx) / rx, (1 - cy) / ry],
						opacity
					)
				)
				page.restoreState()
				break
			}
			case "gradient": {
				const m = matrixOf(paint.matrix)
				const bounds = boundsThrough(m, x, y, width, height)
				const focus = paint.focus ?? [0, 0]

				page.saveState()
				page.concat(m)
				await page.gradient(
					this.gradient(
						paint.type === "linear" ? "axial" : "radial",
						paint.type === "linear" ? [0, 0, 1, 0] : [finite(focus[0], 0), finite(focus[1], 0), 0, 0, 0, 1],
						paint.stops,
						0,
						paint.spread,
						bounds,
						opacity
					)
				)
				page.restoreState()
				break
			}
			case "shaded": {
				// A mesh the writer refuses (bounds that are no page geometry) shows its mean colour.
				if (!(await page.mesh({ points: paint.points, colors: this.meshColors(paint.colors, opacity) })))
					page.fillColor(this.alpha(this.color(averageShade(paint.colors)), opacity))
						.rect(x, y, width, height)
						.fill()

				break
			}
			case "image": {
				const image = this.data.images[index(paint.image)]

				if (image === undefined) break

				const tile = paint.tile ?? undefined

				// An explicit tile repeats through a tiling pattern; an implicit one is stretched, as on screen.
				if (tile !== undefined && tile.width !== undefined) {
					await this.tile(image, tile, box, opacity)
					break
				}

				const [left, top, right, bottom] = insetOf(paint.stretch, -10, 10)
				// An implicit tile's plane (its matrix) is where the stretched picture lands.
				const plane = tile !== undefined && Array.isArray(tile.matrix) ? matrixOf(tile.matrix) : undefined

				if (plane !== undefined) {
					page.saveState()
					page.concat(plane)
				}

				await this.drawPicture(
					image,
					x + left * width,
					y + top * height,
					width * (1 - left - right),
					height * (1 - top - bottom),
					opacity
				)

				if (plane !== undefined) page.restoreState()
				break
			}
			default:
				break
		}
	}

	private gradient(
		type: "axial" | "radial",
		coords: readonly number[],
		stops: GradientStops,
		inner: number,
		spread: "pad" | "reflect" | "repeat",
		bounds: readonly [number, number, number, number],
		opacity: number
	): PdfGradient {
		const count = stopCount(stops)
		const offsets: number[] = []
		const colors: number[] = []
		let previous = 0

		for (let k = 0; k < count; k++) {
			const offset = Math.max(previous, clamp(stops.offsets[k], 0, 1, 0))

			previous = offset
			offsets.push(inner + offset * (1 - inner))
			colors.push(this.alpha(this.color((stops.colors[k] ?? 0) >>> 0), opacity))
		}

		// A radial gradient's inner stop: solid inside it, as SVG pads below the first offset.
		return { type, coords, offsets, colors, spread, bounds }
	}

	private async strokePath(
		i: number,
		stroke: Stroke,
		box: readonly [number, number, number, number],
		opacity: number,
		evenOdd: boolean
	): Promise<void> {
		const page = this.page
		const paint = this.data.paints[index(stroke.paint)]
		const ints = this.data.itemInts
		const first = index(ints[i + ItemInt.FIRST_COMMAND])
		const count = index(ints[i + ItemInt.COMMAND_COUNT])

		if (paint === undefined || !this.hasPath(i)) return

		// A gradient or picture outline is drawn in its mean colour.
		const color =
			this.solidOf(paint, box, 0) ??
			(paint.kind === "linear" || paint.kind === "path" || paint.kind === "gradient" ? averageColor(paint.stops) : 0x000000ff)

		if ((color & 255) === 0) return

		const width = clamp(stroke.width, 0, 10_000, 1) || 1
		const cap = stroke.cap === "round" ? "round" : stroke.cap === "square" ? "square" : "butt"
		const join = stroke.join === "round" ? "round" : stroke.join === "bevel" ? "bevel" : "miter"
		const miterLimit = clamp(stroke.miterLimit, 1, 100, 8)
		const mask = compoundMask(stroke.compound, width, stroke.inset && closedCommands(this.data.commands, first, count))

		if (mask !== undefined) {
			page.saveState()
			await this.strokeMask(i, mask, cap, join, miterLimit, evenOdd)
		}

		page.strokeColor(this.alpha(this.color(color), opacity)).lineWidth(mask?.pen ?? width)
		page.lineCap(cap)
		page.lineJoin(join)

		if (join === "miter") page.miterLimit(miterLimit)

		const custom = stroke.customDash
		const dashes = custom !== null && custom.length > 0 ? Array.from(custom).slice(0, 32) : presetDashes(stroke.dash)

		if (dashes !== undefined && dashes.some(length => length > 0)) page.dash(dashes.map(length => clamp(length, 0, 1000, 0) * width))

		this.path(i)
		page.stroke()

		if (mask !== undefined) page.restoreState()
	}

	// A compound or inset outline's mask (core/drawingml/compoundLine) as a soft mask on the stroke that follows: the
	// keeping strokes white, the clearing ones and the cleared interior black.
	private async strokeMask(
		i: number,
		mask: CompoundMask,
		cap: "butt" | "round" | "square",
		join: "miter" | "round" | "bevel",
		miterLimit: number,
		evenOdd: boolean
	): Promise<void> {
		const { commands, coords, itemInts: ints } = this.data
		const first = index(ints[i + ItemInt.FIRST_COMMAND])
		const count = Math.min(index(ints[i + ItemInt.COMMAND_COUNT]), commands.length - first)
		const coord = index(ints[i + ItemInt.FIRST_COORD])
		const bounds = commandBounds(commands, coords, first, count, coord)

		if (bounds === undefined) return

		const content = new ContentBuilder(new ByteWriter(1024))
		const outline = (): void => {
			content.pathCommands(commands, coords, first, count, coord)
		}
		const strokes = (list: CompoundMask["outer"]): void => {
			for (const step of list) {
				content.op(step.keep ? "1 G" : "0 G").lineWidth(step.width)
				outline()
				content.stroke()
			}
		}
		// Miter joins reach out miterLimit half pens, square caps √2.
		const reach = (mask.pen / 2) * Math.max(join === "miter" ? miterLimit : 1, Math.SQRT2) + 1

		content.lineCap(cap).lineJoin(join)

		if (join === "miter") content.miterLimit(miterLimit)

		strokes(mask.outer)

		if (mask.inner !== null) {
			const side = openLineSide(commands, coords, first, count, coord, mask.pen)
			const interior = (): void => {
				if (side === undefined) {
					outline()

					return
				}

				const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = side

				content.moveTo(x0, y0).lineTo(x1, y1).lineTo(x2, y2).lineTo(x3, y3).closePath()
			}

			content.saveState()
			interior()
			content.clip(evenOdd)
			content.op("0 g")
			interior()
			content.fill(evenOdd)
			strokes(mask.inner)
			content.restoreState()
		}

		await this.page.softMask(content.out.view().slice(), [bounds[0] - reach, bounds[1] - reach, bounds[2] + reach, bounds[3] + reach])
	}

	// --- Pictures ---

	private async tile(
		image: DrawingImage,
		tile: ImageTile,
		box: readonly [number, number, number, number],
		opacity: number
	): Promise<void> {
		const width = clamp(tile.width, 0, MAX_COORD, 0)
		const height = clamp(tile.height, 0, MAX_COORD, 0)
		const m = matrixOf(Array.isArray(tile.matrix) ? tile.matrix : [])
		const page = this.page

		if (!(width > 0 && height > 0)) return

		if (tile.clamp === true) {
			page.saveState()
			page.concat(m)
			await this.drawPicture(image, 0, 0, width, height, opacity)
			page.restoreState()

			return
		}

		const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
		// The whole picture behind one cell, its crop included.
		const picture = await this.context.image(
			image,
			page.placedSize(width / Math.max(0.0001, 1 - left - right), height / Math.max(0.0001, 1 - top - bottom), m)
		)

		if (picture === undefined) return

		const alpha = clamp(image.alpha, 0, 1, 1) * opacity

		page.saveState()

		if (alpha < 1) page.graphicsState({ fillAlpha: alpha })

		await page.tile(
			picture,
			{
				width,
				height,
				matrix: m,
				flipX: tile.flip === "x" || tile.flip === "xy",
				flipY: tile.flip === "y" || tile.flip === "xy",
				crop: insetOf(image.crop, -10, 1)
			},
			box[0],
			box[1],
			box[2],
			box[3]
		)
		page.restoreState()
	}

	private async drawPicture(image: DrawingImage, x: number, y: number, width: number, height: number, opacity: number): Promise<void> {
		if (!(width > 0 && height > 0)) return

		const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
		const cropWidth = 1 - left - right
		const cropHeight = 1 - top - bottom

		if (!(cropWidth > 0.0001 && cropHeight > 0.0001)) return

		const page = this.page
		const picture = await this.context.image(image, page.placedSize(width / cropWidth, height / cropHeight))

		if (picture === undefined) return

		const alpha = clamp(image.alpha, 0, 1, 1) * opacity
		const cropped = left !== 0 || top !== 0 || right !== 0 || bottom !== 0

		page.saveState()

		if (alpha < 1) page.graphicsState({ fillAlpha: alpha })

		if (cropped) {
			page.rect(x, y, width, height).clip()

			const fullWidth = width / cropWidth
			const fullHeight = height / cropHeight

			page.drawImage(picture, x - left * fullWidth, y - top * fullHeight, fullWidth, fullHeight)
		} else {
			page.drawImage(picture, x, y, width, height)
		}

		page.restoreState()
	}

	private async imageItem(i: number, f: number, opacity: number): Promise<void> {
		const [x, y, width, height] = this.box(f)

		if (!(width > 0 && height > 0)) return

		const image = this.data.images[index(this.data.itemInts[i + ItemInt.REF])]

		if (this.path(i)) this.page.clip()

		if (image !== undefined) {
			await this.drawPicture(image, x, y, width, height, opacity)

			return
		}

		// A picture that cannot be shown: the placeholder the SVG painter draws.
		this.page.fillColor(this.color(0xf0f0f0ff)).rect(x, y, width, height).fill()
	}

	// --- Text ---

	private request(run: TextRun): PdfFontFaceRequest {
		return {
			family: run.font === "" ? this.context.defaultFamily : run.font,
			bold: run.bold,
			italic: run.italic,
			slot: "hAnsi"
		}
	}

	private async shape(raw: string, run: TextRun, rtl: boolean): Promise<PdfShapedText> {
		const text = spaced(raw)
		const fonts = this.context.fonts
		const request = this.request(run)
		const pending = fonts.prepare(text, 0, text.length, request)

		if (pending !== undefined) await pending

		return fonts.shape(text, 0, text.length, request, { level: rtl ? 1 : 0, flags: 0, bidi: true })
	}

	// The pieces a body run's text (whitespace controls as spaces) is shaped in: one, or its small capitals apart. A run
	// with right-to-left text stays whole, as its pieces do not follow each other left to right.
	private capsPieces(text: string, run: TextRun): readonly CapsPiece[] {
		let split = this.smallCaps.get(run)

		if (split === undefined) {
			split = run.caps === "small" && !hasRightToLeft(run.text, 0, run.text.length)
			this.smallCaps.set(run, split)
		}

		return split ? smallCapsPieces(text, 0, text.length) : [{ from: 0, to: text.length, flags: 0, scale: 1 }]
	}

	// A body run's text (whitespace controls as spaces) shaped in its pieces, their faces loaded by prepare().
	private shapeBody(text: string, run: TextRun, rtl: boolean): ShapedPiece[] {
		const request = this.request(run)

		return this.capsPieces(text, run).map(({ from, to, flags, scale }) => ({
			shaped: this.context.fonts.shape(text, from, to, request, { level: rtl ? 1 : 0, flags, bidi: true }),
			text: text.slice(from, to),
			scale
		}))
	}

	// Draws text shaped in pieces, set one after another, with its pen at (x, y) on the baseline.
	private show(pieces: readonly ShapedPiece[], run: TextRun, x: number, y: number, size: number, opacity: number, color?: number): void {
		const page = this.page
		const fill = this.alpha(this.color(color ?? run.color >>> 0), opacity)
		// The glyph outline (a:rPr a:ln), its width scaled with the run's size as drawn.
		const outline = typeof run.outline === "object" && run.outline !== null ? run.outline : undefined
		const stroke = outline === undefined ? 0 : this.alpha(this.color(outline.color >>> 0), opacity)
		const filled = (fill & 255) !== 0
		const stroked = outline !== undefined && (stroke & 255) !== 0

		if ((!filled && !stroked) || pieces.every(({ shaped }) => shaped.runs.length === 0)) return

		const letter = letterSpacing(run)
		let natural = 0

		for (const piece of pieces) {
			const { runs } = piece.shaped
			const faux = runs[0]
			const pieceSize = size * piece.scale

			if (runs.length > 0)
				page.text(runs, {
					x: x + natural,
					y,
					size: pieceSize,
					color: fill,
					text: piece.text,
					...(letter !== 0 && { letterSpacing: letter }),
					...(faux?.fauxItalic === true && { transform: [1, 0, -FAUX_ITALIC, 1] }),
					...(stroked
						? {
								render: filled ? "fillStroke" : "stroke",
								strokeColor: stroke,
								strokeWidth: Math.max(0.1, (clamp(outline.width, 0, 100, 0.75) * size) / clamp(run.size, 1, 1000, 11))
							}
						: faux?.fauxBold === true && { render: "fillStroke", strokeWidth: pieceSize / 30 })
				})

			natural += pieceWidth(piece, size, letter)
		}

		if (!filled) return

		const thickness = Math.max(0.5, size / 14)

		if (run.underline !== "none") {
			page.fillColor(fill)
				.rect(x, y + size * 0.12, natural, thickness)
				.fill()

			if (run.underline === "dbl") page.rect(x, y + size * 0.12 + thickness * 2, natural, thickness).fill()
		}

		if (run.strike !== "noStrike") {
			page.fillColor(fill)
				.rect(x, y - size * 0.3, natural, thickness)
				.fill()

			if (run.strike === "dblStrike") page.rect(x, y - size * 0.3 - thickness * 2, natural, thickness).fill()
		}
	}

	private async textItem(i: number, f: number, opacity: number): Promise<void> {
		const text: DrawingText | undefined = this.data.texts[index(this.data.itemInts[i + ItemInt.REF])]

		if (text === undefined) return

		switch (text.kind) {
			case "glyphs":
				await this.glyphItem(text, opacity)
				return
			case "block":
				await this.blockItem(text, opacity)
				return
			case "body":
				await this.bodyItem(text, f, opacity)
				return
			default:
				// A story is a text box the page layout draws itself.
				return
		}
	}

	private fillOf(fill: number | undefined): number | undefined {
		const paint = fill === undefined ? undefined : this.data.paints[index(fill)]

		if (paint === undefined) return undefined

		return (
			this.solidOf(paint, [0, 0, 1, 1], 0) ??
			(paint.kind === "linear" || paint.kind === "path" || paint.kind === "gradient" ? averageColor(paint.stops) : undefined)
		)
	}

	private async glyphItem(text: Extract<DrawingText, { kind: "glyphs" }>, opacity: number): Promise<void> {
		const run = text.run

		if (run.text === "" || this.runs.left <= 0) return

		this.runs.left--

		const size = runPx(run, 1)
		const color = this.fillOf(text.fill)
		const positions = text.positions

		if (positions !== null && positions.length > 0) {
			// Each character at its own position, the anchor applied to each.
			const characters = Array.from(run.text).slice(0, Math.min(positions.length, 20_000))

			for (let k = 0; k < characters.length; k++) {
				const character = characters[k] ?? ""
				const shaped = await this.shape(character, run, false)
				const width = (shaped.width * size) / 1000
				const at = (positions[k] ?? 0) - (text.anchor === "middle" ? width / 2 : text.anchor === "end" ? width : 0)

				this.show([{ shaped, text: character, scale: 1 }], run, at, 0, size, opacity, color)
			}

			return
		}

		const shaped = await this.shape(run.text, run, false)
		const width = (shaped.width * size) / 1000

		this.show(
			[{ shaped, text: run.text, scale: 1 }],
			run,
			text.anchor === "middle" ? -width / 2 : text.anchor === "end" ? -width : 0,
			0,
			size,
			opacity,
			color
		)
	}

	private async blockItem(text: Extract<DrawingText, { kind: "block" }>, opacity: number): Promise<void> {
		const run = text.run

		if (run.text === "" || this.runs.left <= 0) return

		this.runs.left--

		const size = runPx(run, 1)
		const fonts = this.context.fonts
		const request = this.request(run)
		const source = run.text.slice(0, 20_000)
		const pending = fonts.prepare(source, 0, source.length, request)

		if (pending !== undefined) await pending

		const measure = (value: string): number =>
			(fonts.shape(value, 0, value.length, request, { level: text.rtl ? 1 : 0, flags: 0, bidi: true }).width * size) / 1000
		let width = clamp(text.width, 0, MAX_COORD, 0)
		const height = clamp(text.height, 0, MAX_COORD, 0)
		const lineHeight = clamp(text.lineHeight, 0.01, MAX_COORD, size * 1.2)
		const lines = layoutBlock(source, width, height, lineHeight, text.wrap, text.lineLimit, text.trimming, measure)

		if (lines.length === 0) return

		let stretch = 1

		if (text.stretch === true && width > 0) {
			let widest = 0

			for (const line of lines) widest = Math.max(widest, measure(line))

			if (widest > 0) {
				// Laid out at the natural width, then scaled on x to the rectangle's.
				stretch = width / widest
				width = widest
			}
		}

		const total = lines.length * lineHeight
		const top = blockTop(text.lineAlign, height, total)
		const ascent = clamp(text.ascent, 0, 3, 0.9) * size
		const color = this.fillOf(text.fill)
		const page = this.page

		page.saveState()

		if (stretch !== 1) page.concat([stretch, 0, 0, 1, 0, 0])
		if (text.clip && width > 0 && height > 0) page.rect(0, 0, width, height).clip()

		for (let k = 0; k < lines.length; k++) {
			const line = lines[k] ?? ""

			if (line === "") continue

			const shaped = await this.shape(line, run, text.rtl)
			const lineWidth = (shaped.width * size) / 1000
			const x = text.align === "middle" ? width / 2 - lineWidth / 2 : text.align === "end" ? width - lineWidth : 0

			this.show([{ shaped, text: line, scale: 1 }], run, x, top + k * lineHeight + ascent, size, opacity, color)
		}

		page.restoreState()
	}

	// Rich text wrapped at the text rectangle's width (or a column's), anchored in the box (rotated with the body
	// and its vertical direction).
	private async bodyItem(text: Extract<DrawingText, { kind: "body" }>, f: number, opacity: number): Promise<void> {
		const body = text.body

		if (typeof body !== "object" || body === null || !Array.isArray(text.paragraphs)) return

		// The faces the runs (and bullets) need, loaded first, so the wrap measures synchronously. The same paragraphs
		// and runs bodyLines skips are skipped here.
		let budget = this.runs.left

		for (const paragraph of text.paragraphs) {
			if (budget <= 0) break
			if (paragraph === undefined || paragraph === null || !Array.isArray(paragraph.runs)) continue

			const runs = paragraph.runs
			const count = Math.min(runs.length, budget)
			const bulletRun = bulletRunOf(paragraph)

			if (bulletRun !== undefined) await this.prepare(bulletShown(paragraph), bulletRun)

			for (let r = 0; r < count; r++) {
				const run = runs[r]

				if (run !== undefined && run !== null) {
					await this.prepare(runShown(run), run)

					// A body cut short by vertOverflow ellipsis may end any of its runs with one.
					if (body.verticalOverflow === "ellipsis") await this.prepare(ELLIPSIS, run)
				}
			}

			budget -= count
		}

		const measure = (value: string, run: TextRun, px: number): number => {
			const letter = letterSpacing(run)
			let width = 0

			for (const piece of this.shapeBody(spaced(value), run, false)) width += pieceWidth(piece, px, letter)

			return width
		}
		const box = this.box(f)
		const warped = warpedBody(body, text.paragraphs, text.warp, box, this.runs, measure)

		if (warped === null) return

		const { frame, lines, warp } = warped
		const { rotation, cx, cy, scale } = frame
		const page = this.page

		page.saveState()

		if (rotation !== 0) {
			const radians = (rotation * Math.PI) / 180
			const cos = Math.cos(radians)
			const sin = Math.sin(radians)

			page.concat([cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy])
		}

		if (warp !== undefined) page.concat(warp)
		else if (frame.clip !== undefined) {
			const [left, top, right, bottom] = frame.clip

			page.rect(left, top, right - left, bottom - top).clip()
		}

		for (const { baseline, pieces } of lines) {
			for (const piece of pieces) {
				const run = piece.run
				const raise = clamp(run.baseline, -1, 1, 0) * clamp(run.size, 1, 1000, 11) * PX_PER_PT * scale
				const shown = spaced(piece.text)

				await this.prepare(shown, run)
				this.show(this.shapeBody(shown, run, piece.rtl === true), run, piece.x, baseline - raise, runPx(run, scale), opacity)
			}
		}

		page.restoreState()
	}

	// Loads the faces `raw` needs in a body run's font.
	private async prepare(raw: string, run: TextRun): Promise<void> {
		const text = spaced(raw)

		if (text === "") return

		for (const { from, to, flags } of this.capsPieces(text, run)) {
			const pending = this.context.fonts.prepare(text, from, to, this.request(run), flags)

			if (pending !== undefined) await pending
		}
	}
}

// A stretch of a run's text and its glyphs, drawn at `scale` of the run's size.
interface ShapedPiece {
	readonly shaped: PdfShapedText
	readonly text: string
	readonly scale: number
}

// A piece's width in px at the run's size `px`, `letter` px of letter spacing included.
function pieceWidth(piece: ShapedPiece, px: number, letter: number): number {
	return (piece.shaped.width * px * piece.scale) / 1000 + letter * piece.text.length
}

// A run's letter spacing, px.
function letterSpacing(run: TextRun): number {
	return clamp(run.spacing, -100, 100, 0) * PX_PER_PT
}

// Whitespace controls show as spaces, as SVG text with xml:space="preserve" shows them.
function spaced(raw: string): string {
	return /[\t\n\f\r]/.test(raw) ? raw.replace(/[\t\n\f\r]/g, " ") : raw
}

// Paints `data` onto the context's page through `placement` (drawing px to page px): its items in `items` (the
// background with the first), all without.
export async function paintDrawingPdf(
	context: PdfDrawingContext,
	data: PdfDrawingData,
	placement: Matrix,
	items?: ItemRange
): Promise<void> {
	await new DrawingPainter(data, context).paint(placement, items)
}
