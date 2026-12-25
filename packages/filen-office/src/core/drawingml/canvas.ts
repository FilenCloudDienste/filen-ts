import type { DecorationValue } from "../docx/layout/styles"
import type { DocxPageData, DocxTextStyle } from "../docx/layout/pageData"
import {
	DECORATION_FLOATS,
	DECORATION_INTS,
	DecorationKind,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FRAGMENT_LEVEL_SHIFT,
	FragmentFlag,
	FragmentKind,
	LINE_FLOATS,
	LINE_INTS
} from "../text/displayList"
import { caseRuns } from "../text/caseRuns"
import { TabLeader } from "../text/paragraph"
import {
	paintedEffectRuns,
	paintedItemCount,
	paintOuterEffects,
	runCastBox,
	type EffectsBox,
	type ElementEffectRun,
	type ItemRange
} from "./canvasEffects"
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
	multiply,
	pathGradientCircle,
	PATH_COMMAND_COORDS,
	PathCommand,
	type DrawingClip,
	type DrawingImage,
	type DrawingText,
	type GradientStops,
	type ImageTile,
	type Paint,
	type Rgba,
	type Shadow,
	type Stroke,
	type TextRun
} from "./displayList"
import {
	averageColor,
	blockTop,
	boundsThrough,
	clamp,
	finite,
	fontFamilyOf,
	FONT_FAMILY,
	index,
	insetOf,
	linearGradientLine,
	MAX_COORD,
	matrixOf,
	mixRgba,
	mod,
	modify,
	patternCoverage,
	presetDashes,
	PX_PER_PT,
	recolorPixels,
	recolors,
	rgbaOf,
	runPx,
	stopCount,
	type Matrix,
	type RunBudget,
	warpedBody
} from "./paintShared"
import { averageShade, shadeRaster } from "./shade"
import { layoutBlock } from "./textBlock"

// A drawing's display list (DrawingData) and a laid-out text page (DocxPageData with its paint tables) painted onto
// a 2D canvas: an OffscreenCanvas in a worker, an HTMLCanvasElement on a page. What it draws follows the SVG painter
// (react/docx/paint/drawing.ts and page.ts) item for item, so a thumbnail, an exported PNG and a show layer look like
// the slide on screen: paths with every paint kind (solid, linear and path gradients, preset patterns, pictures
// stretched or tiled, Gouraud-shaded meshes rasterised at the drawn resolution, metafile gradients with their spread),
// strokes with caps, joins, dashes and compound or inset lines, clips and boolean clip regions, pictures cropped and
// recoloured, shadows, nested elements' outer effects (canvasEffects.ts), and text drawn with fillText in the faces
// the worker registered.
//
// The canvas is typed structurally (Canvas2DLike), so the module needs no DOM and runs against a recorder in tests.
// The data crossed a thread boundary: every number is checked before it reaches the context. Nothing is fetched or
// decoded here: the caller hands in decoded pictures (`images`) and, for patterns, recolouring and shaded meshes,
// scratch canvases (`surface`); without a scratch canvas those draw their mean colour.

// --- The canvas, structurally ---

export interface CanvasGradientLike {
	addColorStop(offset: number, color: string): void
}

export interface CanvasPatternLike {
	setTransform?(transform: { a: number; b: number; c: number; d: number; e: number; f: number }): void
}

export interface ImageDataLike {
	readonly width: number
	readonly height: number
	readonly data: Uint8ClampedArray
}

// The decoded pictures and scratch canvases a context draws (`I`: ImageBitmap, OffscreenCanvas…).
export interface CanvasSized {
	readonly width: number
	readonly height: number
}

export interface Canvas2DLike<I = unknown> {
	globalAlpha: number
	globalCompositeOperation: string
	fillStyle: unknown
	strokeStyle: unknown
	lineWidth: number
	lineCap: string
	lineJoin: string
	miterLimit: number
	font: string
	textAlign: string
	textBaseline: string
	direction?: string | undefined
	// Absent where the browser lacks the property (letter and word spacing are then placed by hand).
	letterSpacing?: string | undefined
	wordSpacing?: string | undefined
	fontKerning?: string | undefined
	fontVariantCaps?: string | undefined
	shadowColor: string
	shadowBlur: number
	shadowOffsetX: number
	shadowOffsetY: number
	imageSmoothingEnabled?: boolean | undefined
	save(): void
	restore(): void
	setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void
	beginPath(): void
	moveTo(x: number, y: number): void
	lineTo(x: number, y: number): void
	bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void
	quadraticCurveTo(cx: number, cy: number, x: number, y: number): void
	closePath(): void
	rect(x: number, y: number, width: number, height: number): void
	fill(rule?: "nonzero" | "evenodd"): void
	stroke(): void
	clip(rule?: "nonzero" | "evenodd"): void
	fillRect(x: number, y: number, width: number, height: number): void
	clearRect(x: number, y: number, width: number, height: number): void
	setLineDash(segments: number[]): void
	createLinearGradient(x0: number, y0: number, x1: number, y1: number): CanvasGradientLike
	createRadialGradient(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): CanvasGradientLike
	createPattern(image: I, repetition: "repeat" | "no-repeat"): CanvasPatternLike | null
	drawImage(image: I, dx: number, dy: number, dw: number, dh: number): void
	drawImage(image: I, sx: number, sy: number, sw: number, sh: number, dx: number, dy: number, dw: number, dh: number): void
	fillText(text: string, x: number, y: number): void
	strokeText(text: string, x: number, y: number): void
	measureText(text: string): { readonly width: number }
	createImageData(width: number, height: number): ImageDataLike
	getImageData(x: number, y: number, width: number, height: number): ImageDataLike
	putImageData(data: ImageDataLike, x: number, y: number): void
}

// A scratch canvas and its context.
export interface CanvasSurface<I> {
	readonly canvas: I
	readonly context: Canvas2DLike<I>
}

export interface CanvasPaintContext<I extends CanvasSized> {
	// The decoded picture of a drawing image, or undefined when it cannot be shown (a placeholder is drawn).
	image(image: DrawingImage): I | undefined
	// A scratch canvas of `width` x `height` pixels, or undefined (patterns, recolouring and meshes then draw their
	// mean colour).
	surface?(width: number, height: number): CanvasSurface<I> | undefined
}

// The faces text is drawn in: the CSS font set on the context for a style's font (an internal alias the worker
// registered), undefined to keep it.
export interface CanvasTextFaces {
	font?(css: string): string | undefined
}

// --- Numbers ---

const MAX_ITEMS = 200_000
const MAX_DASHES = 32
const MAX_RUNS = 50_000
// Items redrawn for element effects, in all.
const MAX_EFFECT_COPIES = 200_000
const MAX_CLIP_SHAPES = 4096
const MAX_GLYPHS = 20_000
// Gradient periods drawn for a reflected or repeated metafile gradient.
const MAX_PERIODS = 64
// A scratch canvas's side and pixel count (recoloured pictures, tiles, meshes).
const MAX_SURFACE_SIDE = 4096
const MAX_SURFACE_PIXELS = 4096 * 2048
// Rows recoloured at a time.
const RECOLOR_BAND = 128
// A text style's CSS font (page.ts's rule).
const CSS_FONT =
	/^(?:italic )?\d{1,4} \d{1,5}(?:\.\d{1,3})? ?px (?:"[A-Za-z0-9_-]{1,128}", )?(?:serif|sans-serif|monospace|cursive|fantasy|system-ui)$/
const FALLBACK_FONT = "400 16px serif"
const HEX = /^[0-9A-Fa-f]{6}$/
const AUTO_TEXT = "#000000"
const PLACEHOLDER_FILL = "#f1f1f1"
const PLACEHOLDER_STROKE = "#c8c8c8"

const IDENTITY_MATRIX: Matrix = [1, 0, 0, 1, 0, 0]

const cssColors = new Map<number, string>()

// 0xRRGGBBAA as CSS (#rrggbbaa), memoised: colours repeat across items and slides.
export function canvasColor(color: Rgba): string {
	const value = rgbaOf(color)
	let css = cssColors.get(value)

	if (css === undefined) {
		css = `#${value.toString(16).padStart(8, "0")}`

		if (cssColors.size < 4096) cssColors.set(value, css)
	}

	return css
}

// Device pixels per unit of `m` (the square root of its area scale).
function scaleOf(m: Matrix): number {
	return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]))
}

// A picture recoloured for its effects: `from` the decode it was made from, `canvas` the result (null when no scratch
// canvas could be had, the decode then drawn as it is).
interface Recolored<I> {
	readonly from: I
	readonly canvas: I | null
}

// Recoloured pictures, by paint context and image: a context lives as long as its decodes (a slide's thumbnail, its
// effect copies and its show layers all paint through one), so a picture is recoloured once for all of them, not on
// every paint. Both keys are weak: an entry goes with its context or its drawing.
const recoloredPictures = new WeakMap<CanvasPaintContext<CanvasSized>, WeakMap<DrawingImage, Recolored<CanvasSized>>>()

function recoloredOf<I extends CanvasSized>(context: CanvasPaintContext<I>): WeakMap<DrawingImage, Recolored<I>> {
	let cache = recoloredPictures.get(context)

	if (cache === undefined) {
		cache = new WeakMap()
		recoloredPictures.set(context, cache)
	}

	// Only this context's pictures are ever stored under it, so they are its own I.
	return cache as WeakMap<DrawingImage, Recolored<I>>
}

function px3(value: number): string {
	return String(Math.round(clamp(value, -10_000, 10_000, 0) * 1000) / 1000)
}

// --- Preset patterns (ST_PresetPatternVal, §20.1.10.51) as 8x8 foreground masks ---

const BAYER = [
	0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11,
	43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21
]

function percent(value: number): (x: number, y: number) => boolean {
	const threshold = Math.round((value / 100) * 64)

	return (x, y) => (BAYER[y * 8 + x] ?? 64) < threshold
}

const SMALL_CONFETTI = [0x80, 0x10, 0x02, 0x40, 0x04, 0x20, 0x01, 0x08]
const LARGE_CONFETTI = [0xc1, 0x0c, 0x30, 0xc3, 0x18, 0x60, 0x86, 0x03]

function bitmap(rows: readonly number[], x: number, y: number): boolean {
	return (((rows[y] ?? 0) >> (7 - x)) & 1) === 1
}

// The 8x8 GDI+ hatch bitmaps the DrawingML presets of the same names reproduce: rows top first, bit 7 the left column.
const WAVE = [0x00, 0x18, 0x25, 0xc0, 0x00, 0x18, 0x25, 0xc0]
const WEAVE = [0x88, 0x54, 0x22, 0x45, 0x88, 0x14, 0x22, 0x51]
const PLAID = [0xaa, 0x55, 0xaa, 0x55, 0xf0, 0xf0, 0xf0, 0xf0]
const DIVOT = [0x00, 0x10, 0x08, 0x10, 0x00, 0x80, 0x01, 0x80]
const SHINGLE = [0x03, 0x84, 0x48, 0x30, 0x0c, 0x02, 0x01, 0x01]
const SPHERE = [0x77, 0x89, 0x8f, 0x8f, 0x77, 0x98, 0xf8, 0xf8]

const PATTERN_RULES = new Map<string, (x: number, y: number) => boolean>([
	["pct5", percent(5)],
	["pct10", percent(10)],
	["pct20", percent(20)],
	["pct25", percent(25)],
	["pct30", percent(30)],
	["pct40", percent(40)],
	["pct50", percent(50)],
	["pct60", percent(60)],
	["pct70", percent(70)],
	["pct75", percent(75)],
	["pct80", percent(80)],
	["pct90", percent(90)],
	["ltHorz", (_x, y) => y === 0],
	["horz", (_x, y) => y % 4 === 0],
	["narHorz", (_x, y) => y % 2 === 0],
	["dkHorz", (_x, y) => y % 4 < 2],
	["ltVert", x => x === 0],
	["vert", x => x % 4 === 0],
	["narVert", x => x % 2 === 0],
	["dkVert", x => x % 4 < 2],
	["dashHorz", (x, y) => (y === 0 && x < 4) || (y === 4 && x >= 4)],
	["dashVert", (x, y) => (x === 0 && y < 4) || (x === 4 && y >= 4)],
	["ltDnDiag", (x, y) => mod(x - y, 8) === 0],
	["dnDiag", (x, y) => mod(x - y, 4) === 0],
	["dkDnDiag", (x, y) => mod(x - y, 4) < 2],
	["wdDnDiag", (x, y) => mod(x - y, 8) < 3],
	["dashDnDiag", (x, y) => mod(x - y, 4) === 0 && y % 4 < 2],
	["ltUpDiag", (x, y) => mod(x + y, 8) === 7],
	["upDiag", (x, y) => mod(x + y, 4) === 3],
	["dkUpDiag", (x, y) => mod(x + y, 4) >= 2],
	["wdUpDiag", (x, y) => mod(x + y, 8) >= 5],
	["dashUpDiag", (x, y) => mod(x + y, 4) === 3 && y % 4 < 2],
	["cross", (x, y) => x === 0 || y === 0],
	["lgGrid", (x, y) => x === 0 || y === 0],
	["smGrid", (x, y) => x % 4 === 0 || y % 4 === 0],
	["dotGrid", (x, y) => (y === 0 && x % 2 === 0) || (x === 0 && y % 2 === 0)],
	["diagCross", (x, y) => mod(x - y, 4) === 0 || mod(x + y, 4) === 3],
	["smCheck", (x, y) => ((x >> 1) + (y >> 1)) % 2 === 0],
	["lgCheck", (x, y) => ((x >> 2) + (y >> 2)) % 2 === 0],
	["horzBrick", (x, y) => y % 4 === 0 || (y < 4 ? x === 0 : x === 4)],
	["diagBrick", (x, y) => mod(x + y, 8) === 7 || (y > 3 && mod(x - y, 8) === 4)],
	["solidDmnd", (x, y) => Math.abs(x - 3.5) + Math.abs(y - 3.5) <= 3],
	["openDmnd", (x, y) => Math.abs(x - 3.5) + Math.abs(y - 3.5) === 3],
	["dotDmnd", (x, y) => (x + y) % 2 === 0 && Math.abs(x - 3.5) + Math.abs(y - 3.5) === 3],
	["zigZag", (x, y) => y % 4 === Math.abs((x % 4) - 2) || y % 4 === Math.abs((x % 4) - 2) + 1],
	["trellis", (x, y) => (y % 2 === 0 ? x % 4 !== 3 : x % 4 === 1)],
	["smConfetti", (x, y) => bitmap(SMALL_CONFETTI, x, y)],
	["lgConfetti", (x, y) => bitmap(LARGE_CONFETTI, x, y)],
	["wave", (x, y) => bitmap(WAVE, x, y)],
	["weave", (x, y) => bitmap(WEAVE, x, y)],
	["plaid", (x, y) => bitmap(PLAID, x, y)],
	["divot", (x, y) => bitmap(DIVOT, x, y)],
	["shingle", (x, y) => bitmap(SHINGLE, x, y)],
	["sphere", (x, y) => bitmap(SPHERE, x, y)]
])

const patternMasks = new Map<string, Uint8Array>()

// The 8x8 foreground mask of a preset pattern (1 = foreground, row-major), undefined for a name outside
// ST_PresetPatternVal (drawn as the blend of its colours).
export function patternMask(preset: string): Uint8Array | undefined {
	const cached = patternMasks.get(preset)

	if (cached !== undefined) return cached

	const rule = PATTERN_RULES.get(preset)

	if (rule === undefined) return undefined

	const mask = new Uint8Array(64)

	for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) mask[y * 8 + x] = rule(x, y) ? 1 : 0

	patternMasks.set(preset, mask)

	return mask
}

// Picture recolouring lives with the other painters' shared helpers; its importers read it here too.
export { recolorPixels } from "./paintShared"

// --- The drawing painter ---

type Box = readonly [number, number, number, number]

// Whether a picture is padded by a negative crop (drawn clipped to its box).
function paddedCrop(image: DrawingImage | null | undefined): boolean {
	return image !== undefined && image !== null && insetOf(image.crop, -10, 1).some(side => side < 0)
}

// Whether every pixel of a decoded picture's box is opaque, by its encoding alone (its own opacity aside).
function opaquePicture(image: DrawingImage): boolean {
	return image.format === "jpeg" && (image.colorChange === null || image.colorChange === undefined) && !paddedCrop(image)
}

function opaqueStops(stops: GradientStops): boolean {
	for (let k = 0; k < stopCount(stops); k++) if ((rgbaOf(stops.colors[k]) & 255) !== 255) return false

	return true
}

// The device bounds of a box under `m`: left, top, right, bottom.
function deviceBounds(m: Matrix, { x, y, width, height }: EffectsBox): [number, number, number, number] {
	const xs: number[] = []
	const ys: number[] = []

	for (const [px, py] of [
		[x, y],
		[x + width, y],
		[x, y + height],
		[x + width, y + height]
	] as const) {
		xs.push(clamp(m[0] * px + m[2] * py + m[4], -MAX_COORD, MAX_COORD, 0))
		ys.push(clamp(m[1] * px + m[3] * py + m[5], -MAX_COORD, MAX_COORD, 0))
	}

	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

// The one colour that stands for an area paint: a gradient's or mesh's mean, black for a picture.
function meanColor(paint: Paint): string {
	return canvasColor(
		paint.kind === "path" || paint.kind === "gradient"
			? averageColor(paint.stops)
			: paint.kind === "shaded"
				? averageShade(paint.colors)
				: 0x000000ff
	)
}

// How far past its path an outline paints at most: miter joins miterLimit half pens, an inset pen twice the width.
function penReach(line: Stroke): number {
	const pen = (clamp(line.width, 0, 10_000, 1) || 1) * (line.inset === true ? 2 : 1)

	return (pen / 2) * Math.max(clamp(line.miterLimit, 1, 100, 8), Math.SQRT2) + 1
}

// Copies a raster's last column, last row and corner one pixel outwards on a larger (reused) scratch, so a filtered,
// scaled draw of the used rect samples its edge colour there (as clamp-to-edge did on a surface of its own size).
function edgeGutter<I extends CanvasSized>(surface: CanvasSurface<I>, rgba: Uint8Array, width: number, height: number): void {
	const wider = surface.canvas.width > width
	const taller = surface.canvas.height > height

	if (wider) {
		const column = surface.context.createImageData(1, height)

		for (let row = 0; row < height; row++)
			column.data.set(rgba.subarray((row * width + width - 1) * 4, (row * width + width) * 4), row * 4)

		surface.context.putImageData(column, width, 0)
	}

	if (taller) {
		const last = (height - 1) * width * 4
		const row = surface.context.createImageData(wider ? width + 1 : width, 1)

		row.data.set(rgba.subarray(last, last + width * 4))

		if (wider) row.data.set(rgba.subarray(last + (width - 1) * 4, last + width * 4), width * 4)

		surface.context.putImageData(row, 0, height)
	}
}

class CanvasDrawingPainter<I extends CanvasSized> {
	private readonly runs: RunBudget = { left: MAX_RUNS }
	private readonly clipSets = new Map<number, ClipSet | undefined>()
	private readonly patterns = new Map<number, CanvasPatternLike | null>()
	// The scratch canvas masked outlines, meshes and clipped items' and elements' shadows draw on, grown as they need
	// (never tiles or recoloured pictures, which stay referenced).
	private scratchSurface: CanvasSurface<I> | undefined = undefined
	// The context drawn on: a scratch layer's while an item or an element is drawn on one (onLayer).
	private ctx: Canvas2DLike<I>
	private readonly data: DrawingData
	private readonly context: CanvasPaintContext<I>
	private readonly recolored: WeakMap<DrawingImage, Recolored<I>>
	// Drawing space → device (moved or mirrored while an element's effects are cast from a copy of its items).
	private base: Matrix
	// The item being drawn: its local space → device.
	private local: Matrix = IDENTITY_MATRIX
	// A shadow's silhouette is being drawn (castShadow), or a far-off copy whose shadow alone lands
	// (PaintDrawingOptions.silhouettes, an element's shadow or glow).
	private casting: boolean
	// The opacity items are drawn at (the context's when painting starts, times a reflection's).
	private alpha = 1
	// Copies of items are being drawn for effects around them: without the items' own shadows.
	private copying: boolean
	// Items left to redraw for element effects.
	private copies = MAX_EFFECT_COPIES
	// Only the nested elements' outer effects are drawn, not the items (PaintDrawingOptions.elementEffectsOnly), those
	// opening in `effectItems` (PaintDrawingOptions.elementEffectsItems).
	private readonly effectsOnly: boolean
	private readonly effectItems: ItemRange | undefined

	constructor(ctx: Canvas2DLike<I>, data: DrawingData, base: Matrix, context: CanvasPaintContext<I>, options: PaintDrawingOptions) {
		this.ctx = ctx
		this.data = data
		this.base = base
		this.context = context
		this.recolored = recoloredOf(context)
		this.effectsOnly = options.elementEffectsOnly === true
		this.effectItems = this.effectsOnly ? options.elementEffectsItems : undefined
		this.casting = options.silhouettes === true
		this.copying = this.casting
	}

	private place(m: Matrix): void {
		this.ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5])
	}

	// The held scratch canvas when it is at least `width` x `height`, else a larger one in its place (the union of both
	// sizes within the budget, the size asked for beyond it). Only its top-left `width` x `height` is in use.
	private scratch(width: number, height: number): CanvasSurface<I> | undefined {
		const held = this.scratchSurface

		if (held !== undefined && held.canvas.width >= width && held.canvas.height >= height) return held

		const wide = Math.max(width, held?.canvas.width ?? 0)
		const high = Math.max(height, held?.canvas.height ?? 0)
		const grown = wide <= MAX_SURFACE_SIDE && high <= MAX_SURFACE_SIDE && wide * high <= MAX_SURFACE_PIXELS
		const surface = grown ? this.context.surface?.(wide, high) : this.context.surface?.(width, height)

		if (surface !== undefined) this.scratchSurface = surface

		return surface
	}

	paint(): void {
		const { ctx, data } = this
		const width = clamp(data.width, 0, MAX_COORD, 0)
		const height = clamp(data.height, 0, MAX_COORD, 0)

		ctx.save()

		try {
			this.place(this.base)

			if (!this.effectsOnly && typeof data.background === "number" && width > 0 && height > 0) {
				ctx.fillStyle = canvasColor(data.background)
				ctx.fillRect(0, 0, width, height)
			}

			const count = paintedItemCount(data)
			const runs = paintedEffectRuns(data)
			const from = this.effectItems?.start ?? 0
			const to = this.effectItems?.end ?? count
			let run = 0

			this.alpha = clamp(ctx.globalAlpha, 0, 1, 1)

			if (this.effectsOnly) {
				for (const [k, opened] of runs.entries()) if (opened.start >= from && opened.start < to) this.elementEffects(opened, k)

				return
			}

			for (let item = 0; item < count; item++) {
				// An element's items are consecutive: its effects go under them, from its first.
				for (let next = runs[run]; next !== undefined && next.start === item; next = runs[++run]) this.elementEffects(next, run)

				this.drawItem(item)
			}
		} finally {
			ctx.restore()
		}
	}

	private drawItem(item: number): void {
		const data = this.data
		const flags = data.itemInts[item * ITEM_INTS + ItemInt.FLAGS] ?? 0

		if ((flags & ItemFlag.HIDDEN) !== 0) return

		const clips = this.clipSet(data.itemClips instanceof Int32Array ? index(data.itemClips[item]) : -1)

		// A malformed clip hides the item rather than showing what it would have clipped away.
		if (clips === undefined) return

		this.item(item, flags, clips)
	}

	// --- Element effects ---

	// The outer effects of a nested element (an elementEffects entry, the drawing's run at `run`) whose items are
	// [start, end), cast from copies of them as paintOuterEffects draws a layer's: its own copies leave out the items'
	// shadows and the effects of elements nested in it. A clip of its items would move with a far-off copy and cut the
	// shadow it casts: an element with one is cast from a scratch layer it is drawn on, clipped, in one draw.
	private elementEffects({ entry: entryIndex, start, end }: ElementEffectRun, run: number): void {
		const entry = Array.isArray(this.data.elementEffects) ? this.data.elementEffects[entryIndex] : undefined

		if (entry === undefined || entry === null || typeof entry !== "object" || !Array.isArray(entry.effects)) return
		if (entry.effects.length === 0 || end - start > this.copies) return

		const { ctx } = this
		const base = this.base
		const alpha = this.alpha
		const local = this.local
		const copying = this.copying
		const casting = this.casting
		const bottom = clamp(entry.y, -MAX_COORD, MAX_COORD, 0) + clamp(entry.height, 0, MAX_COORD, 0)
		let away: number | undefined
		let layer: EffectsBox | undefined

		const copy = (placed: Matrix, opacity: number, offCanvas: boolean): void => {
			if (end - start > this.copies) return

			this.copies -= end - start
			this.base = placed
			this.alpha = opacity
			this.copying = true
			this.casting = offCanvas || casting

			try {
				for (let item = start; item < end; item++) this.drawItem(item)
			} finally {
				this.base = base
				this.alpha = alpha
				this.local = local
				this.copying = copying
				this.casting = casting
			}
		}

		paintOuterEffects(
			ctx,
			entry.effects,
			{
				offset: (dx, dy) => [base[0] * dx + base[2] * dy, base[1] * dx + base[3] * dy],
				blurScale: scaleOf(base),
				// How far right the items reach on the device, measured only for a shadow or glow the copy budget still
				// covers: no more work than the copy it places. Under a far-off copy of the whole drawing a shadow lands off
				// the canvas with it, so none is drawn.
				away: () => {
					if (casting || end - start > this.copies) return undefined

					layer = this.context.surface !== undefined && this.clipped(start, end) ? runCastBox(this.data, run) : undefined

					// A whole number of pixels, so the layer lies on the device's own.
					if (layer !== undefined) {
						away = Math.max(0, Math.ceil(deviceBounds(base, layer)[2])) + 1

						return away
					}

					let reach = -Infinity

					for (let item = start; item < end; item++) {
						const at = this.reach(
							item * ITEM_INTS,
							item * ITEM_FLOATS,
							multiply(base, matrixOf(this.data.itemFloats, item * ITEM_FLOATS))
						)

						if (at !== undefined) reach = Math.max(reach, at)
					}

					away = Number.isFinite(reach) ? Math.max(0, reach) + 1 : undefined

					return away
				}
			},
			{
				away: () => {
					const placed = multiply([1, 0, 0, 1, -(away ?? 0), 0], base)

					// The context is at the opacity the layer is placed with.
					if (layer === undefined || !this.onLayer(placed, layer, onto => copy(onto, 1, false))) copy(placed, alpha, true)
				},
				// Mirrored about the element's bottom edge, `distance` below it.
				mirrored: (distance, opacity) => copy(multiply(base, [1, 0, 0, -1, 0, 2 * bottom + distance]), alpha * opacity, false)
			}
		)
	}

	// Whether a clip of the drawing cuts an item of [start, end).
	private clipped(start: number, end: number): boolean {
		const clips = this.data.itemClips

		if (clips instanceof Int32Array) for (let item = start; item < end; item++) if (index(clips[item]) >= 0) return true

		return false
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

	// Appends path commands, each shape placed by its own matrix in drawing space; false when nothing was added.
	private appendRange(m: Matrix, first: number, count: number, firstCoord: number): boolean {
		const { ctx } = this
		const commands = this.data.commands
		const coords = this.data.coords
		let at = firstCoord

		if (first < 0 || count <= 0 || at < 0) return false

		this.place(m)

		const end = Math.min(commands.length, first + count)
		let any = false

		for (let k = first; k < end; k++) {
			const command = commands[k] ?? -1
			const needed = PATH_COMMAND_COORDS[command] ?? -1

			if (needed < 0 || at + needed > coords.length) break

			const c0 = clamp(coords[at], -MAX_COORD, MAX_COORD, 0)
			const c1 = clamp(coords[at + 1], -MAX_COORD, MAX_COORD, 0)

			switch (command) {
				case PathCommand.MOVE:
					ctx.moveTo(c0, c1)
					break
				case PathCommand.LINE:
					ctx.lineTo(c0, c1)
					break
				case PathCommand.CUBIC:
					ctx.bezierCurveTo(
						c0,
						c1,
						clamp(coords[at + 2], -MAX_COORD, MAX_COORD, 0),
						clamp(coords[at + 3], -MAX_COORD, MAX_COORD, 0),
						clamp(coords[at + 4], -MAX_COORD, MAX_COORD, 0),
						clamp(coords[at + 5], -MAX_COORD, MAX_COORD, 0)
					)
					break
				case PathCommand.QUAD:
					ctx.quadraticCurveTo(
						c0,
						c1,
						clamp(coords[at + 2], -MAX_COORD, MAX_COORD, 0),
						clamp(coords[at + 3], -MAX_COORD, MAX_COORD, 0)
					)
					break
				default:
					ctx.closePath()
					break
			}

			any = true
			at += needed
		}

		return any
	}

	private clipShapes(clip: DrawingClip): boolean {
		let any = false
		const shapes = [clip, ...(Array.isArray(clip.shapes) ? clip.shapes.slice(0, MAX_CLIP_SHAPES) : [])]

		for (const shape of shapes) {
			if (shape === undefined || shape === null) continue

			const m = multiply(this.base, matrixOf(Array.isArray(shape.matrix) ? shape.matrix : []))

			if (this.appendRange(m, index(shape.firstCommand), index(shape.commandCount), index(shape.firstCoord))) any = true
		}

		return any
	}

	// A rectangle far beyond the drawing (the plane a subtracted region is cut from), in drawing space.
	private plane(): Box {
		const size = Math.max(clamp(this.data.width, 0, MAX_COORD, 0), clamp(this.data.height, 0, MAX_COORD, 0), 1) * 64

		return [-size, -size, size * 2, size * 2]
	}

	// Intersects the canvas clip with one clip of a set.
	private applyClip(clipIndex: number): void {
		const { ctx } = this
		const clips = this.clips()
		const clip = clips[clipIndex]

		if (clip === undefined || clip === null) return

		if (Array.isArray(clip.add)) {
			// A boolean region: the union of the added clips' areas (a single one is a clip of the set itself), then each
			// subtracted area cut out of the plane. Of several added clips and the subtracted ones only the shapes count:
			// their parents, and members that are regions themselves, would need a mask.
			if (addedClip(clip) === undefined) {
				let any = false

				ctx.beginPath()

				for (const member of clip.add.slice(0, MAX_CLIP_SHAPES)) {
					const other = typeof member === "number" && member < clipIndex ? clips[member] : undefined

					if (other !== undefined && other !== null && !Array.isArray(other.add) && this.clipShapes(other)) any = true
				}

				this.place(this.base)

				if (!any) ctx.rect(0, 0, 0, 0)

				ctx.clip("nonzero")
			}

			for (const member of Array.isArray(clip.subtract) ? clip.subtract.slice(0, MAX_CLIP_SHAPES) : []) {
				const other = typeof member === "number" && member < clipIndex ? clips[member] : undefined

				if (other === undefined || other === null || Array.isArray(other.add)) continue

				const [x, y, width, height] = this.plane()

				ctx.beginPath()
				this.place(this.base)
				ctx.rect(x, y, width, height)
				this.clipShapes(other)
				this.place(this.base)
				ctx.clip("evenodd")
			}
		} else {
			ctx.beginPath()

			const any = this.clipShapes(clip)

			this.place(this.base)

			// A clip without commands hides everything it clips.
			if (!any) ctx.rect(0, 0, 0, 0)

			ctx.clip(clip.evenOdd === true && (clip.shapes?.length ?? 0) === 0 ? "evenodd" : "nonzero")
		}
	}

	// --- Items ---

	private item(item: number, flags: number, { clips, opacity }: ClipSet): void {
		const { ctx, data } = this
		const i = item * ITEM_INTS
		const f = item * ITEM_FLOATS

		// The clips' group opacity, applied to each item as the PDF painter does.
		if (opacity <= 0) return

		ctx.save()

		try {
			// A far-off copy's clips move with it and cut the shadow it casts: effects around an item with clips are cast
			// from a layer (elementEffects), its own shadow in place (castShadow).
			for (const clip of clips) this.applyClip(clip)

			ctx.globalAlpha = opacity * this.alpha

			switch (flags & ItemFlag.BLEND_MASK) {
				case ItemFlag.BLEND_MULTIPLY:
					ctx.globalCompositeOperation = "multiply"
					break
				case ItemFlag.BLEND_LIGHTEN:
					ctx.globalCompositeOperation = "lighten"
					break
				case ItemFlag.BLEND_DIFFERENCE:
					ctx.globalCompositeOperation = "difference"
					break
				default:
					break
			}

			const shadow = index(data.itemInts[i + ItemInt.SHADOW])

			this.local = multiply(this.base, matrixOf(data.itemFloats, f))

			if (!this.copying && !this.castShadow(shadow, i, f, flags)) this.shadow(shadow)

			switch (data.itemInts[i + ItemInt.KIND]) {
				case ItemKind.PATH:
					if (this.casting) this.pathSilhouette(i, f, flags)
					else this.pathItem(i, f, flags)
					break
				case ItemKind.IMAGE:
					if (this.casting) this.imageSilhouette(i, f)
					else this.imageItem(i, f)
					break
				case ItemKind.TEXT:
					this.textItem(i, f)
					break
				default:
					break
			}
		} finally {
			ctx.restore()
		}
	}

	// The drawable shadow at an index: undefined for none, or one out of range.
	private shadowAt(shadowIndex: number): Shadow | undefined {
		const shadow: Shadow | undefined = shadowIndex < 0 ? undefined : this.data.shadows[shadowIndex]

		if (shadow === undefined || shadow === null) return undefined

		const { dx, dy, blur } = shadow

		if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(blur)) return undefined
		if (Math.abs(dx) > 4096 || Math.abs(dy) > 4096 || blur < 0 || blur > 1024 || (rgbaOf(shadow.color) & 255) === 0) return undefined

		return shadow
	}

	// The context's shadow, offset (dx, dy) and blurred in drawing space, plus `away` device px along x.
	private castWith(shadow: Shadow, away: number): void {
		const m = this.base

		this.ctx.shadowColor = canvasColor(rgbaOf(shadow.color))
		this.ctx.shadowOffsetX = m[0] * shadow.dx + m[2] * shadow.dy + away
		this.ctx.shadowOffsetY = m[1] * shadow.dx + m[3] * shadow.dy
		// SVG's stdDeviation is blur / 2; a canvas shadow's σ is shadowBlur / 2.
		this.ctx.shadowBlur = shadow.blur * scaleOf(m)
	}

	// a:outerShdw as the context's shadow, offset and blurred in drawing space (the canvas takes device pixels).
	private shadow(shadowIndex: number): void {
		const shadow = this.shadowAt(shadowIndex)

		if (shadow !== undefined) this.castWith(shadow, 0)
	}

	// A shadow the context cannot cast from the item's own draws, under a path or picture item: one with its own shape
	// (scaled or skewed, Shadow.matrix), or of an item drawn in more than one draw or inside a clip (castsApart). The
	// item's silhouette is drawn through the shadow's transform wholly left of the canvas (device x < 0, wherever the
	// drawing is placed on it), its canvas shadow carried back onto it, so only the shadow lands; the item itself then
	// draws without one. False when the item's own single draw casts it.
	private castShadow(shadowIndex: number, i: number, f: number, flags: number): boolean {
		const shadow = this.shadowAt(shadowIndex)
		const kind = this.data.itemInts[i + ItemInt.KIND]

		if (shadow === undefined || (kind !== ItemKind.PATH && kind !== ItemKind.IMAGE)) return false

		const shaped = Array.isArray(shadow.matrix)

		if (!shaped && !this.castsApart(kind, i, f)) return false

		const transform = shaped ? matrixOf(shadow.matrix) : IDENTITY_MATRIX

		if (!transform.every(Number.isFinite)) return false

		const { ctx } = this
		const local = this.local
		const silhouette = multiply(this.base, multiply(matrixOf(this.data.itemFloats, f), transform))
		const reach = this.reach(i, f, silhouette)

		if (reach === undefined) return false

		const away = Math.max(0, reach)

		ctx.save()

		try {
			this.castWith(shadow, away)
			this.local = multiply([1, 0, 0, 1, -away, 0], silhouette)
			this.casting = true

			if (kind === ItemKind.PATH) this.pathSilhouette(i, f, flags)
			else this.imageSilhouette(i, f)
		} finally {
			this.casting = false
			this.local = local
			ctx.restore()
		}

		return true
	}

	// Whether an item's own draws would cast its shadow wrong: inside a clip that cuts it off (a picture's shape or
	// padding crop, an area paint), or the outline's onto the fill drawn before it.
	private castsApart(kind: number, i: number, f: number): boolean {
		const { data } = this
		const ints = data.itemInts

		if (kind === ItemKind.IMAGE)
			return index(ints[i + ItemInt.COMMAND_COUNT]) > 0 || paddedCrop(data.images[index(ints[i + ItemInt.REF])])

		const paint = data.paints[index(ints[i + ItemInt.FILL])]

		if (paint === undefined || paint === null) return false

		const [, , width, height] = this.box(f)

		if (this.areaPaint(paint, !(width > 0 && height > 0))) return true

		const line: Stroke | undefined = data.strokes[index(ints[i + ItemInt.STROKE])]
		const outline = line === undefined || line === null ? undefined : data.paints[index(line.paint)]
		const shows = (value: Paint): boolean => value.kind !== "solid" || (rgbaOf(value.color) & 255) !== 0

		return outline !== undefined && outline !== null && shows(outline) && shows(paint)
	}

	// The device x (px) an item's silhouette reaches rightmost under `m` (its local space -> device): its path's points
	// (a curve stays within its control points) or its box, widened by its outline (miter joins and line ends included)
	// and a pixel of antialiasing; undefined when it has no finite extent.
	private reach(i: number, f: number, m: Matrix): number | undefined {
		const { data } = this
		const ints = data.itemInts
		const coords = data.coords
		const first = index(ints[i + ItemInt.FIRST_COMMAND])
		const count = index(ints[i + ItemInt.COMMAND_COUNT])
		let at = index(ints[i + ItemInt.FIRST_COORD])
		let reach = -Infinity
		const point = (x: number, y: number): void => {
			reach = Math.max(reach, m[0] * x + m[2] * y + m[4])
		}

		if (first >= 0 && count > 0 && at >= 0) {
			const end = Math.min(data.commands.length, first + count)

			for (let k = first; k < end; k++) {
				const needed = PATH_COMMAND_COORDS[data.commands[k] ?? -1] ?? -1

				if (needed < 0 || at + needed > coords.length) break

				for (let c = 0; c + 1 < needed; c += 2)
					point(clamp(coords[at + c], -MAX_COORD, MAX_COORD, 0), clamp(coords[at + c + 1], -MAX_COORD, MAX_COORD, 0))

				at += needed
			}
		} else {
			const [x, y, width, height] = this.box(f)

			point(x, y)
			point(x + width, y)
			point(x, y + height)
			point(x + width, y + height)
		}

		const stroke = index(ints[i + ItemInt.STROKE])
		const line: Stroke | undefined = stroke < 0 ? undefined : data.strokes[stroke]
		// Half the width times the miter limit at a join; line ends reach a few widths.
		const outline =
			line === undefined || line === null
				? 0
				: (clamp(line.width, 0, 10_000, 1) || 1) *
					(clamp(line.miterLimit, 1, 100, 8) / 2 + 6) *
					(Math.hypot(m[0], m[1]) + Math.hypot(m[2], m[3]))
		const total = reach + outline + 1

		return Number.isFinite(total) ? total : undefined
	}

	// A path item's fill and outline as the shadow sees them. An area paint is clipped to the path, and a clip would cut
	// the far-off copy away with its shadow: the item is cast from a scratch layer where the paint may leave pixels
	// transparent, else (and without a scratch canvas) the path fills evenly. Fill and outline then cast a shadow each,
	// so a translucent one is darker along the outline's inner half.
	private pathSilhouette(i: number, f: number, flags: number): void {
		const { ctx, data } = this
		const ints = data.itemInts
		const rule = (flags & ItemFlag.EVEN_ODD) !== 0 ? "evenodd" : "nonzero"
		const box = this.box(f)
		const fill = index(ints[i + ItemInt.FILL])
		const paint = fill < 0 ? undefined : data.paints[fill]
		const stroke = index(ints[i + ItemInt.STROKE])
		const line: Stroke | undefined = stroke < 0 ? undefined : data.strokes[stroke]

		if (
			paint !== undefined &&
			paint !== null &&
			this.areaPaint(paint, !(box[2] > 0 && box[3] > 0)) &&
			!this.fillsEvenly(paint, i, box) &&
			this.layered(i, line === undefined || line === null ? 0 : penReach(line), () => this.pathItem(i, f, flags))
		)
			return

		if (!this.path(i)) return

		if (paint !== undefined && paint !== null) {
			const style = this.styleOf(fill, paint, box, flags & ITEM_FILL_MODIFIER_MASK)

			if (style !== null) {
				const alpha = ctx.globalAlpha

				ctx.fillStyle = style === undefined ? meanColor(paint) : style

				if (style === undefined && paint.kind === "image")
					ctx.globalAlpha = alpha * clamp(data.images[index(paint.image)]?.alpha, 0, 1, 1)

				ctx.fill(rule)
				ctx.globalAlpha = alpha
			}
		}

		if (line !== undefined && line !== null) this.strokePath(line, box, i, rule)
	}

	// Whether an area paint leaves no pixel of its path less opaque than the rest, so an even fill casts its shadow. A
	// picture paints the item's box alone.
	private fillsEvenly(paint: Paint, i: number, box: Box): boolean {
		switch (paint.kind) {
			case "path":
			case "gradient":
				return opaqueStops(paint.stops)
			case "image": {
				const image = this.data.images[index(paint.image)]

				return (
					(paint.tile === undefined || paint.tile === null) &&
					insetOf(paint.stretch, -10, 1).every(side => side <= 0) &&
					this.showsEvenly(image) &&
					this.pathInBox(i, box)
				)
			}
			default:
				return false
		}
	}

	// Whether an item's path stays in its box (a callout's tail leaves it), up to a tenth of a pixel of rounding.
	private pathInBox(i: number, [x, y, width, height]: Box): boolean {
		const { data } = this
		const ints = data.itemInts
		const bounds = commandBounds(
			data.commands,
			data.coords,
			index(ints[i + ItemInt.FIRST_COMMAND]),
			index(ints[i + ItemInt.COMMAND_COUNT]),
			index(ints[i + ItemInt.FIRST_COORD])
		)

		return (
			bounds === undefined ||
			(bounds[0] >= x - 0.1 && bounds[1] >= y - 0.1 && bounds[2] <= x + width + 0.1 && bounds[3] <= y + height + 0.1)
		)
	}

	// Whether a picture shows no pixel of its box transparent: an opaque one, or its placeholder.
	private showsEvenly(image: DrawingImage | null | undefined): boolean {
		return image === undefined || image === null || this.context.image(image) === undefined || opaquePicture(image)
	}

	// A picture item as the shadow sees it: the picture itself (its transparency and padding cast none), one clipped to a
	// shape from a scratch layer (pathSilhouette), or as that shape filled at the picture's opacity where the picture is
	// opaque and covers it.
	private imageSilhouette(i: number, f: number): void {
		const { ctx, data } = this
		const box = this.box(f)
		const [x, y, width, height] = box

		if (!(width > 0 && height > 0)) return

		const image = data.images[index(data.itemInts[i + ItemInt.REF])]

		ctx.fillStyle = canvasColor(0x000000ff)

		if (index(data.itemInts[i + ItemInt.COMMAND_COUNT]) > 0) {
			const evenly = this.showsEvenly(image) && this.pathInBox(i, box)

			if ((!evenly && this.layered(i, 0, () => this.imageItem(i, f))) || !this.path(i)) return

			const alpha = ctx.globalAlpha

			ctx.globalAlpha = alpha * clamp(image?.alpha, 0, 1, 1)
			ctx.fill("nonzero")
			ctx.globalAlpha = alpha

			return
		}

		this.place(this.local)

		const decoded = image === undefined || image === null ? undefined : this.source(image, this.local, width, height)

		if (image === undefined || image === null || decoded === undefined) ctx.fillRect(x, y, width, height)
		else this.pictureOn(ctx, decoded, image, x, y, width, height)
	}

	private box(f: number): Box {
		const m = this.data.itemFloats

		return [
			clamp(m[f + ItemFloat.X], -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.Y], -MAX_COORD, MAX_COORD, 0),
			clamp(m[f + ItemFloat.WIDTH], 0, MAX_COORD, 0),
			clamp(m[f + ItemFloat.HEIGHT], 0, MAX_COORD, 0)
		]
	}

	// Starts a path of the item's own commands (in its local space); false when it has none.
	private path(i: number): boolean {
		const ints = this.data.itemInts

		this.ctx.beginPath()

		return this.appendRange(
			this.local,
			index(ints[i + ItemInt.FIRST_COMMAND]),
			index(ints[i + ItemInt.COMMAND_COUNT]),
			index(ints[i + ItemInt.FIRST_COORD])
		)
	}

	private pathItem(i: number, f: number, flags: number): void {
		const { ctx, data } = this
		const ints = data.itemInts
		const rule = (flags & ItemFlag.EVEN_ODD) !== 0 ? "evenodd" : "nonzero"
		const box = this.box(f)
		const fill = index(ints[i + ItemInt.FILL])
		const paint = fill < 0 ? undefined : data.paints[fill]

		if (!this.path(i)) return

		if (paint !== undefined && paint !== null) {
			const style = this.styleOf(fill, paint, box, flags & ITEM_FILL_MODIFIER_MASK)

			if (style !== undefined) {
				if (style !== null) {
					ctx.fillStyle = style
					ctx.fill(rule)
				}
			} else {
				// An area paint (stretched radial, picture, shaded mesh, metafile gradient): drawn inside the path.
				ctx.save()
				ctx.clip(rule)
				this.paintArea(paint, box)
				ctx.restore()
				this.path(i)
			}
		}

		const stroke = index(ints[i + ItemInt.STROKE])
		const line: Stroke | undefined = stroke < 0 ? undefined : data.strokes[stroke]

		if (line !== undefined && line !== null) this.strokePath(line, box, i, rule)
	}

	// Whether a paint is drawn over the item's area inside its path (paintArea) rather than as a fill style.
	private areaPaint(paint: Paint, flat: boolean): boolean {
		switch (paint.kind) {
			case "path":
				return !flat && stopCount(paint.stops) > 0
			case "gradient":
				return stopCount(paint.stops) > 0
			case "image":
				return !flat
			case "shaded":
				return this.context.surface !== undefined
			default:
				return false
		}
	}

	// A paint as a fill or stroke style in the item's local space: a colour, a gradient or a pattern; null for one
	// that draws nothing; undefined for an area paint drawn by paintArea.
	private styleOf(paintIndex: number, paint: Paint, box: Box, modifier: number): unknown {
		const { ctx } = this
		const [x, y, width, height] = box
		const flat = !(width > 0 && height > 0)

		switch (paint.kind) {
			case "solid": {
				const color = modify(rgbaOf(paint.color), modifier)

				return (color & 255) === 0 ? null : canvasColor(color)
			}
			case "linear": {
				if (flat || stopCount(paint.stops) === 0) return canvasColor(averageColor(paint.stops))

				const [x0, y0, x1, y1] = linearGradientLine(paint.angle, paint.scaled, x, y, width, height)
				const gradient = ctx.createLinearGradient(x0, y0, x1, y1)

				this.stops(gradient, paint.stops, 0, 1, 0)

				return gradient
			}
			case "path":
				return this.areaPaint(paint, flat) ? undefined : canvasColor(averageColor(paint.stops))
			case "pattern": {
				const foreground = rgbaOf(paint.foreground)
				const background = rgbaOf(paint.background)

				if (flat) return canvasColor(mixRgba(foreground, background, 0.5))

				const pattern = this.pattern(paintIndex, paint.pattern, foreground, background)

				return pattern ?? canvasColor(mixRgba(foreground, background, 0.5))
			}
			case "gradient":
			case "image":
				return this.areaPaint(paint, flat) ? undefined : null
			case "shaded":
				return this.areaPaint(paint, flat) ? undefined : canvasColor(averageShade(paint.colors))
		}
	}

	// Appends the stops of `periods` periods; `reflect` mirrors every other one: the odd ones (1), the even ones (-1).
	private stops(gradient: CanvasGradientLike, stops: GradientStops, inner: number, periods: number, reflect: number): void {
		const count = stopCount(stops)
		const offsets: number[] = []
		let previous = 0

		for (let k = 0; k < count; k++) {
			previous = Math.max(previous, clamp(stops.offsets[k], 0, 1, 0))
			offsets.push(previous)
		}

		for (let period = 0; period < periods; period++) {
			const mirrored = reflect !== 0 && (period % 2 === 1) !== reflect < 0

			for (let k = 0; k < count; k++) {
				const at = mirrored ? count - 1 - k : k
				const offset = mirrored ? 1 - (offsets[at] ?? 0) : (offsets[at] ?? 0)

				gradient.addColorStop(
					clamp((period + inner + offset * (1 - inner)) / periods, 0, 1, 0),
					canvasColor(rgbaOf(stops.colors[at]))
				)
			}
		}
	}

	// Paints the clipped area with a paint whose space is not the item's local space (or that is not a style).
	private paintArea(paint: Paint, box: Box): void {
		const { ctx } = this
		const [x, y, width, height] = box

		switch (paint.kind) {
			case "path": {
				const { cx, cy, rx, ry, inner } = pathGradientCircle(paint, width, height)

				// The unit circle placed as the gradient's ellipse; the fill covers the box (whose sides lie within 1 / rx and
				// 1 / ry of the centre).
				this.place(multiply(this.local, [rx * width, 0, 0, ry * height, x + cx * width, y + cy * height]))

				const gradient = ctx.createRadialGradient(0, 0, 0, 0, 0, 1)
				const reach = Math.min(1e6, 2 / Math.min(rx, ry))

				this.stops(gradient, paint.stops, inner, 1, 0)
				ctx.fillStyle = gradient
				ctx.fillRect(-reach, -reach, reach * 2, reach * 2)
				break
			}
			case "gradient": {
				const m = matrixOf(Array.isArray(paint.matrix) ? paint.matrix : [])
				const [minX, minY, maxX, maxY] = boundsThrough(m, x, y, Math.max(width, 1), Math.max(height, 1))
				const spread = paint.spread === "reflect" ? 1 : paint.spread === "repeat" ? 2 : 0

				this.place(multiply(this.local, m))

				if (paint.type === "linear") {
					const from = spread === 0 ? 0 : Math.max(Math.floor(minX), -MAX_PERIODS / 2)
					const to = spread === 0 ? 1 : Math.min(Math.max(Math.ceil(maxX), from + 1), from + MAX_PERIODS)
					const gradient = ctx.createLinearGradient(from, 0, to, 0)

					// A reflected gradient starts mirrored on odd periods counted from the origin.
					this.stops(gradient, paint.stops, 0, to - from, spread === 1 ? (mod(from, 2) === 0 ? 1 : -1) : 0)
					ctx.fillStyle = gradient
				} else {
					const focus = Array.isArray(paint.focus) ? paint.focus : [0, 0]
					const reach = Math.max(Math.hypot(minX, minY), Math.hypot(maxX, minY), Math.hypot(minX, maxY), Math.hypot(maxX, maxY))
					const periods = spread === 0 ? 1 : Math.min(MAX_PERIODS, Math.max(1, Math.ceil(reach)))
					const gradient = ctx.createRadialGradient(
						clamp(focus[0], -1, 1, 0) * periods,
						clamp(focus[1], -1, 1, 0) * periods,
						0,
						0,
						0,
						periods
					)

					this.stops(gradient, paint.stops, 0, periods, spread === 1 ? 1 : 0)
					ctx.fillStyle = gradient
				}

				ctx.fillRect(minX - 1, minY - 1, maxX - minX + 2, maxY - minY + 2)
				break
			}
			case "image": {
				const image = this.data.images[index(paint.image)]

				if (image === undefined || image === null) break

				const tile: ImageTile | undefined = paint.tile ?? undefined

				if (tile !== undefined && tile.width !== undefined) {
					this.tile(image, tile)
					break
				}

				// Stretched over the box minus a:fillRect (an implicit tile is approximated the same way, in the plane its
				// matrix places).
				const [left, top, right, bottom] = insetOf(paint.stretch, -10, 1)
				const m = tile !== undefined && Array.isArray(tile.matrix) ? multiply(this.local, matrixOf(tile.matrix)) : this.local

				this.place(m)
				this.picture(image, m, x + left * width, y + top * height, width * (1 - left - right), height * (1 - top - bottom))
				break
			}
			case "shaded": {
				const raster =
					paint.points instanceof Float32Array && paint.colors instanceof Uint32Array
						? shadeRaster(paint.points, paint.colors, paint.ramp, scaleOf(this.local), MAX_SURFACE_PIXELS / 4)
						: undefined
				const surface = raster === undefined ? undefined : this.scratch(raster.width, raster.height)

				if (raster === undefined || surface === undefined) {
					this.place(this.local)
					ctx.fillStyle = canvasColor(paint.colors instanceof Uint32Array ? averageShade(paint.colors) : 0)
					ctx.fillRect(x, y, width, height)
					break
				}

				const pixels = surface.context.createImageData(raster.width, raster.height)

				// putImageData replaces the rect outright (no transform, alpha, compositing or clip apply).
				pixels.data.set(raster.rgba)
				surface.context.putImageData(pixels, 0, 0)
				edgeGutter(surface, raster.rgba, raster.width, raster.height)
				this.place(this.local)
				ctx.drawImage(
					surface.canvas,
					0,
					0,
					raster.width,
					raster.height,
					raster.bounds[0],
					raster.bounds[1],
					raster.bounds[2],
					raster.bounds[3]
				)
				break
			}
			default:
				break
		}
	}

	// An explicit image tile: placed by its matrix, mirrored per flip, repeated over the area unless clamped.
	private tile(image: DrawingImage, tile: ImageTile): void {
		const { ctx } = this
		const width = clamp(tile.width, 0, MAX_COORD, 0)
		const height = clamp(tile.height, 0, MAX_COORD, 0)
		const m = multiply(this.local, matrixOf(Array.isArray(tile.matrix) ? tile.matrix : []))

		if (!(width > 0 && height > 0)) return

		if (tile.clamp === true) {
			this.place(m)
			this.picture(image, m, 0, 0, width, height)

			return
		}

		const flipX = tile.flip === "x" || tile.flip === "xy"
		const flipY = tile.flip === "y" || tile.flip === "xy"
		const cellWidth = width * (flipX ? 2 : 1)
		const cellHeight = height * (flipY ? 2 : 1)
		// The cell rendered at the resolution it is drawn at, within the scratch budget.
		const scale = Math.min(
			scaleOf(m),
			MAX_SURFACE_SIDE / cellWidth,
			MAX_SURFACE_SIDE / cellHeight,
			Math.sqrt(MAX_SURFACE_PIXELS / (cellWidth * cellHeight))
		)
		const pixelsWide = Math.max(1, Math.round(cellWidth * scale))
		const pixelsHigh = Math.max(1, Math.round(cellHeight * scale))
		const surface = this.context.surface?.(pixelsWide, pixelsHigh)
		const sx = pixelsWide / cellWidth
		const sy = pixelsHigh / cellHeight
		const decoded = this.source(image, [sx, 0, 0, sy, 0, 0], width, height)

		if (surface === undefined || decoded === undefined) return
		const copies: readonly (readonly [number, number])[] = [
			[1, 1],
			...(flipX ? ([[-1, 1]] as const) : []),
			...(flipY ? ([[1, -1]] as const) : []),
			...(flipX && flipY ? ([[-1, -1]] as const) : [])
		]

		for (const [fx, fy] of copies) {
			surface.context.setTransform(fx * sx, 0, 0, fy * sy, fx < 0 ? width * 2 * sx : 0, fy < 0 ? height * 2 * sy : 0)
			this.pictureOn(surface.context, decoded, image, 0, 0, width, height)
		}

		const pattern = ctx.createPattern(surface.canvas, "repeat")

		if (pattern === null) return

		// The pattern's pixels back to tile units, then the tile's placement (the area is filled in device space).
		pattern.setTransform?.({ a: m[0] / sx, b: m[1] / sx, c: m[2] / sy, d: m[3] / sy, e: m[4], f: m[5] })
		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.fillStyle = pattern
		ctx.fillRect(-MAX_SURFACE_SIDE * 64, -MAX_SURFACE_SIDE * 64, MAX_SURFACE_SIDE * 128, MAX_SURFACE_SIDE * 128)
	}

	// An 8x8 preset pattern tile (its pixels in the item's local units, as the SVG painter's userSpaceOnUse pattern).
	private pattern(paintIndex: number, preset: string, foreground: number, background: number): CanvasPatternLike | undefined {
		if (this.patterns.has(paintIndex)) return this.patterns.get(paintIndex) ?? undefined

		const mask = typeof preset === "string" ? patternMask(preset) : undefined
		const surface = mask === undefined ? undefined : this.context.surface?.(8, 8)
		let pattern: CanvasPatternLike | null = null

		if (mask !== undefined && surface !== undefined) {
			const pixels = surface.context.createImageData(8, 8)

			for (let k = 0; k < 64; k++) {
				const color = mask[k] === 1 ? foreground : background

				pixels.data[k * 4] = color >>> 24
				pixels.data[k * 4 + 1] = (color >>> 16) & 255
				pixels.data[k * 4 + 2] = (color >>> 8) & 255
				pixels.data[k * 4 + 3] = color & 255
			}

			surface.context.putImageData(pixels, 0, 0)
			pattern = this.ctx.createPattern(surface.canvas, "repeat")
		}

		this.patterns.set(paintIndex, pattern)

		return pattern ?? undefined
	}

	private strokePath(stroke: Stroke, box: Box, i: number, rule: "nonzero" | "evenodd"): void {
		const { ctx } = this
		const paint = this.data.paints[index(stroke.paint)]

		if (paint === undefined || paint === null) return

		let style = this.styleOf(index(stroke.paint), paint, box, 0)

		// Area paints outline in their mean colour.
		if (style === undefined) style = meanColor(paint)
		if (style === null) return

		const width = clamp(stroke.width, 0, 10_000, 1) || 1

		this.place(this.local)
		ctx.strokeStyle = style
		ctx.lineWidth = width
		ctx.lineCap = stroke.cap === "round" ? "round" : stroke.cap === "square" ? "square" : "butt"
		ctx.lineJoin = stroke.join === "round" ? "round" : stroke.join === "bevel" ? "bevel" : "miter"
		ctx.miterLimit = clamp(stroke.miterLimit, 1, 100, 8)

		const custom = stroke.customDash
		const dashes = custom !== null && custom !== undefined && custom.length > 0 ? Array.from(custom) : presetDashes(stroke.dash)

		const dashList =
			dashes !== undefined && dashes.some(length => length > 0)
				? dashes.slice(0, MAX_DASHES).map(length => clamp(length, 0, 1000, 0) * width)
				: undefined

		if (dashList !== undefined) ctx.setLineDash(dashList)

		const ints = this.data.itemInts
		const mask = compoundMask(
			stroke.compound,
			width,
			stroke.inset === true &&
				closedCommands(this.data.commands, index(ints[i + ItemInt.FIRST_COMMAND]), index(ints[i + ItemInt.COMMAND_COUNT]))
		)

		if (mask !== undefined && this.maskedStroke(i, mask, dashList, rule)) return

		ctx.stroke()
	}

	// Draws an item with `draw` on a scratch layer over its path's device bounds, `reach` past them in its local space,
	// and places the layer with the context's alpha, blend and shadow. False, nothing drawn, without a scratch canvas or
	// a path.
	private layered(i: number, reach: number, draw: (layer: Canvas2DLike<I>) => void): boolean {
		const { data } = this
		const ints = data.itemInts
		const bounds = commandBounds(
			data.commands,
			data.coords,
			index(ints[i + ItemInt.FIRST_COMMAND]),
			index(ints[i + ItemInt.COMMAND_COUNT]),
			index(ints[i + ItemInt.FIRST_COORD])
		)

		if (bounds === undefined) return false

		const m = this.local
		const casting = this.casting
		const box = {
			x: bounds[0] - reach,
			y: bounds[1] - reach,
			width: bounds[2] - bounds[0] + 2 * reach,
			height: bounds[3] - bounds[1] + 2 * reach
		}

		return this.onLayer(m, box, (placed, layer) => {
			this.local = placed
			this.casting = false

			try {
				draw(layer)
			} finally {
				this.local = m
				this.casting = casting
			}
		})
	}

	// Draws with `draw`, under the matrix it is handed, on a scratch layer over the device bounds of `box` under `m`, and
	// places the layer with the context's alpha, blend and shadow. False, nothing drawn, without a scratch canvas.
	private onLayer(m: Matrix, box: EffectsBox, draw: (placed: Matrix, layer: Canvas2DLike<I>) => void): boolean {
		if (this.context.surface === undefined) return false

		const { ctx } = this
		const [x0, y0, right, bottom] = deviceBounds(m, box)
		const left = Math.floor(x0)
		const top = Math.floor(y0)
		const width = Math.max(1, Math.ceil(right) - left)
		const height = Math.max(1, Math.ceil(bottom) - top)
		// Device pixels, within the scratch budget.
		const scale = Math.min(1, MAX_SURFACE_SIDE / width, MAX_SURFACE_SIDE / height, Math.sqrt(MAX_SURFACE_PIXELS / (width * height)))
		const pixelsWide = Math.max(1, Math.round(width * scale))
		const pixelsHigh = Math.max(1, Math.round(height * scale))
		const surface = this.scratch(pixelsWide, pixelsHigh)

		if (surface === undefined) return false

		const layer = surface.context
		const sx = pixelsWide / width
		const sy = pixelsHigh / height

		// A reused scratch keeps the last layer's pixels. One pixel past the used rect too: a scaled draw may filter in
		// that neighbour, transparent as the old edge.
		layer.clearRect(0, 0, Math.min(surface.canvas.width, pixelsWide + 1), Math.min(surface.canvas.height, pixelsHigh + 1))
		layer.save()
		this.ctx = layer
		// A mesh or masked outline drawn on this layer needs a scratch of its own.
		this.scratchSurface = undefined

		try {
			draw(multiply([sx, 0, 0, sy, -left * sx, -top * sy], m), layer)
		} finally {
			this.ctx = ctx
			this.scratchSurface = surface
			layer.restore()
		}

		ctx.setTransform(1, 0, 0, 1, 0, 0)
		ctx.drawImage(surface.canvas, 0, 0, pixelsWide, pixelsHigh, left, top, width, height)

		return true
	}

	// A compound or inset outline: core/drawingml/compoundLine's mask, then the pen kept only where it is (source-in),
	// on a scratch layer. False without a scratch canvas (the line is then drawn as one pen).
	private maskedStroke(i: number, mask: CompoundMask, dashes: number[] | undefined, rule: "nonzero" | "evenodd"): boolean {
		const { ctx, data } = this
		const ints = data.itemInts

		// Miter joins reach out miterLimit half pens, square caps √2.
		return this.layered(i, (mask.pen / 2) * Math.max(ctx.miterLimit, Math.SQRT2) + 1, layer => {
			const bands = (strokes: CompoundMask["outer"]): void => {
				for (const step of strokes) {
					layer.globalCompositeOperation = step.keep ? "source-over" : "destination-out"
					layer.lineWidth = step.width
					layer.stroke()
				}
			}

			this.path(i)
			layer.lineCap = ctx.lineCap
			layer.lineJoin = ctx.lineJoin
			layer.miterLimit = ctx.miterLimit
			layer.strokeStyle = "#000"
			bands(mask.outer)

			if (mask.inner !== null) {
				const side = openLineSide(
					data.commands,
					data.coords,
					index(ints[i + ItemInt.FIRST_COMMAND]),
					index(ints[i + ItemInt.COMMAND_COUNT]),
					index(ints[i + ItemInt.FIRST_COORD]),
					mask.pen
				)

				layer.save()

				if (side !== undefined) {
					const [x0 = 0, y0 = 0, x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0] = side

					layer.beginPath()
					layer.moveTo(x0, y0)
					layer.lineTo(x1, y1)
					layer.lineTo(x2, y2)
					layer.lineTo(x3, y3)
					layer.closePath()
				}

				layer.clip(rule)
				layer.globalCompositeOperation = "destination-out"
				layer.fill(rule)

				if (side !== undefined) this.path(i)

				bands(mask.inner)
				layer.restore()
			}

			layer.globalCompositeOperation = "source-in"
			layer.strokeStyle = ctx.strokeStyle
			layer.lineWidth = mask.pen

			if (dashes !== undefined) layer.setLineDash(dashes)

			layer.stroke()
		})
	}

	// --- Pictures ---

	// The decoded picture to draw for an image, recoloured when its effects ask for it. The picture is drawn into
	// (width, height) of `m`'s space (its crop's part of it, as pictureOn draws), so it is recoloured at the pixels that
	// box shows at most, never past its decode or the scratch budget. The recoloured canvas is kept with the paint
	// context and grows when a later paint shows the picture larger.
	private source(image: DrawingImage, m: Matrix, width: number, height: number): I | undefined {
		const decoded = this.context.image(image)

		if (decoded === undefined || !recolors(image)) return decoded

		const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
		const cropWidth = Math.max(1 - left - right, 0.0001)
		const cropHeight = Math.max(1 - top - bottom, 0.0001)
		// The whole picture's device pixels along each of its axes.
		const shownWidth = Math.ceil((Math.hypot(m[0], m[1]) * Math.abs(width)) / cropWidth)
		const shownHeight = Math.ceil((Math.hypot(m[2], m[3]) * Math.abs(height)) / cropHeight)
		const known = this.recolored.get(image)
		// The surface for (w, h) device pixels: never past the decode, then within the scratch budget.
		const capped = (w: number, h: number): readonly [number, number] => {
			const wide = clamp(w, 1, Math.max(decoded.width, 1), 1)
			const high = clamp(h, 1, Math.max(decoded.height, 1), 1)
			const scale = Math.min(1, MAX_SURFACE_SIDE / wide, MAX_SURFACE_SIDE / high, Math.sqrt(MAX_SURFACE_PIXELS / (wide * high)))

			return [Math.max(1, Math.floor(wide * scale)), Math.max(1, Math.floor(high * scale))]
		}

		const need = capped(shownWidth, shownHeight)
		const held = known?.from === decoded ? known.canvas : undefined

		if (held === null) return decoded
		if (held !== undefined && held.width >= need[0] && held.height >= need[1]) return held

		// Grown to cover what it held too, unless the budget would then cut it below what this paint needs.
		const grown = held === undefined ? need : capped(Math.max(shownWidth, held.width), Math.max(shownHeight, held.height))
		const [surfaceWidth, surfaceHeight] = grown[0] >= need[0] && grown[1] >= need[1] ? grown : need
		const surface = this.context.surface?.(surfaceWidth, surfaceHeight)

		if (surface === undefined) {
			this.recolored.set(image, { from: decoded, canvas: null })

			return decoded
		}

		surface.context.drawImage(decoded, 0, 0, surfaceWidth, surfaceHeight)

		// In bands, so the pixels held at once stay bounded.
		for (let top = 0; top < surfaceHeight; top += RECOLOR_BAND) {
			const rows = Math.min(RECOLOR_BAND, surfaceHeight - top)
			const band = surface.context.getImageData(0, top, surfaceWidth, rows)

			recolorPixels(band.data, image)
			surface.context.putImageData(band, 0, top)
		}

		this.recolored.set(image, { from: decoded, canvas: surface.canvas })

		return surface.canvas
	}

	// Draws `image` into (x, y, width, height) of the current space with its crop and opacity.
	private picture(image: DrawingImage, m: Matrix, x: number, y: number, width: number, height: number): void {
		const decoded = this.source(image, m, width, height)

		if (decoded === undefined) {
			this.placeholder(x, y, width, height)

			return
		}

		this.pictureOn(this.ctx, decoded, image, x, y, width, height)
	}

	private pictureOn(ctx: Canvas2DLike<I>, decoded: I, image: DrawingImage, x: number, y: number, width: number, height: number): void {
		if (!(width > 0 && height > 0)) return

		const [left, top, right, bottom] = insetOf(image.crop, -10, 1)
		const cropWidth = 1 - left - right
		const cropHeight = 1 - top - bottom

		if (!(cropWidth > 0.0001 && cropHeight > 0.0001)) return

		const alpha = clamp(image.alpha, 0, 1, 1)
		const natural = [Math.max(decoded.width, 1), Math.max(decoded.height, 1)] as const

		ctx.save()
		ctx.globalAlpha *= alpha

		if (left === 0 && top === 0 && right === 0 && bottom === 0) {
			ctx.drawImage(decoded, x, y, width, height)
		} else if (left >= 0 && top >= 0 && right >= 0 && bottom >= 0) {
			// A plain crop: only the source rectangle is drawn.
			ctx.drawImage(
				decoded,
				left * natural[0],
				top * natural[1],
				cropWidth * natural[0],
				cropHeight * natural[1],
				x,
				y,
				width,
				height
			)
		} else {
			// A negative inset pads: the whole picture placed so its crop fills the box, clipped to it.
			const fullWidth = width / cropWidth
			const fullHeight = height / cropHeight

			if (this.casting) {
				// The clip would cut a far-off copy's shadow away with it: only the part of the picture in the box is drawn.
				const fromX = Math.max(left, 0)
				const fromY = Math.max(top, 0)
				const shownWidth = 1 - Math.max(right, 0) - fromX
				const shownHeight = 1 - Math.max(bottom, 0) - fromY

				if (shownWidth > 0 && shownHeight > 0)
					ctx.drawImage(
						decoded,
						fromX * natural[0],
						fromY * natural[1],
						shownWidth * natural[0],
						shownHeight * natural[1],
						x + (fromX - left) * fullWidth,
						y + (fromY - top) * fullHeight,
						shownWidth * fullWidth,
						shownHeight * fullHeight
					)
			} else {
				ctx.beginPath()
				ctx.rect(x, y, width, height)
				ctx.clip()
				ctx.drawImage(decoded, x - left * fullWidth, y - top * fullHeight, fullWidth, fullHeight)
			}
		}

		ctx.restore()
	}

	private placeholder(x: number, y: number, width: number, height: number): void {
		const { ctx } = this

		if (!(width > 0 && height > 0)) return

		ctx.fillStyle = PLACEHOLDER_FILL
		ctx.fillRect(x, y, width, height)
		ctx.strokeStyle = PLACEHOLDER_STROKE
		// One device pixel, as the SVG painter's non-scaling stroke.
		ctx.lineWidth = 1 / Math.max(scaleOf(this.local), 1e-6)
		ctx.beginPath()
		ctx.rect(x, y, width, height)
		ctx.stroke()
	}

	private imageItem(i: number, f: number): void {
		const [x, y, width, height] = this.box(f)

		if (!(width > 0 && height > 0)) return

		const image = this.data.images[index(this.data.itemInts[i + ItemInt.REF])]
		const ints = this.data.itemInts

		if (index(ints[i + ItemInt.COMMAND_COUNT]) > 0 && this.path(i)) this.ctx.clip()

		this.place(this.local)

		if (image === undefined || image === null) this.placeholder(x, y, width, height)
		else this.picture(image, this.local, x, y, width, height)
	}

	// --- Text ---

	private family(textIndex: number, font: string): string {
		const resolved = Array.isArray(this.data.textFonts) ? this.data.textFonts[textIndex] : undefined

		return typeof resolved === "string" && FONT_FAMILY.test(resolved) ? resolved : fontFamilyOf(this.data.runFonts, font)
	}

	private runFont(run: TextRun, size: number, family: string): string {
		return `${run.italic === true ? "italic " : ""}${run.bold === true ? 700 : 400} ${px3(size)}px ${family}`
	}

	// A text's paint instead of its colour (in the item's local box), or the run's colour; a picture's is the run's
	// colour, as in the PDF painter.
	// `stretch`: the x scale the text is drawn under, which a linear gradient is mapped back out of so it lies
	// over the item's box as it would unstretched.
	private textStyle(run: TextRun, fill: number | undefined, f: number, stretch: number = 1): unknown {
		const paintIndex = index(fill)
		const paint = paintIndex < 0 ? undefined : this.data.paints[paintIndex]

		if (paint !== undefined && paint !== null && paint.kind !== "image") {
			const box = this.box(f)

			if (stretch !== 1 && paint.kind === "linear" && box[2] > 0 && box[3] > 0 && stopCount(paint.stops) > 0) {
				// Gradient value at p is (p - p0)·d / |d|²; under x scale s that is (u - p0')·d' / |d|² with
				// p0' = (x0 / s, y0) and d' = (s dx, dy), so the end is p0' + d' |d|² / |d'|².
				const [x0, y0, x1, y1] = linearGradientLine(paint.angle, paint.scaled, box[0], box[1], box[2], box[3])
				const dx = x1 - x0
				const dy = y1 - y0
				const sdx = dx * stretch
				const k = (dx * dx + dy * dy) / (sdx * sdx + dy * dy)
				const gradient = this.ctx.createLinearGradient(x0 / stretch, y0, x0 / stretch + sdx * k, y0 + dy * k)

				this.stops(gradient, paint.stops, 0, 1, 0)

				return gradient
			}

			const style = this.styleOf(paintIndex, paint, box, 0)

			return style === undefined ? meanColor(paint) : style
		}

		const color = rgbaOf(run.color)

		return (color & 255) === 0 ? null : canvasColor(color)
	}

	// Draws `text` with the pen at (x, y) on the baseline in the current font; underline and strike as bars.
	private show(text: string, run: TextRun, x: number, y: number, size: number, style: unknown): number {
		const { ctx } = this
		// measureText applies the context's letter spacing as fillText does; without it the glyphs are drawn unspaced.
		const width = ctx.measureText(text).width

		if (style === null) return width

		ctx.fillStyle = style
		ctx.fillText(text, x, y)

		const thickness = Math.max(0.5, size / 14)
		const left = ctx.textAlign === "center" ? x - width / 2 : ctx.textAlign === "right" ? x - width : x

		if (typeof run.underline === "string" && run.underline !== "none") {
			ctx.fillRect(left, y + size * 0.12, width, thickness)

			if (run.underline === "dbl") ctx.fillRect(left, y + size * 0.12 + thickness * 2, width, thickness)
		}

		if (run.strike === "sngStrike" || run.strike === "dblStrike") {
			ctx.fillRect(left, y - size * 0.3, width, thickness)

			if (run.strike === "dblStrike") ctx.fillRect(left, y - size * 0.3 - thickness * 2, width, thickness)
		}

		return width
	}

	// Strokes a run's glyph outline (a:rPr a:ln) over its fill, in the current font; `scale` is the autofit scale.
	private outline(text: string, run: TextRun, x: number, y: number, scale: number): void {
		const outline = run.outline

		if (typeof outline !== "object" || outline === null) return

		const color = rgbaOf(outline.color)

		if ((color & 255) === 0) return

		const { ctx } = this

		ctx.save()
		ctx.strokeStyle = canvasColor(color)
		ctx.lineWidth = Math.max(0.1, clamp(outline.width, 0, 100, 0.75) * PX_PER_PT * scale)
		ctx.lineJoin = "round"
		ctx.strokeText(text, x, y)
		ctx.restore()
	}

	private runState(run: TextRun, size: number, family: string): void {
		const { ctx } = this

		ctx.font = this.runFont(run, size, family)
		ctx.textBaseline = "alphabetic"

		if (ctx.letterSpacing !== undefined) ctx.letterSpacing = `${px3(clamp(run.spacing, -100, 100, 0) * PX_PER_PT)}px`
		if (ctx.fontVariantCaps !== undefined) ctx.fontVariantCaps = run.caps === "small" ? "small-caps" : "normal"
	}

	private textItem(i: number, f: number): void {
		const textIndex = index(this.data.itemInts[i + ItemInt.REF])
		const text: DrawingText | undefined = this.data.texts[textIndex]

		if (text === undefined || text === null) return

		this.place(this.local)

		switch (text.kind) {
			case "glyphs":
				this.glyphItem(text, textIndex, f)
				return
			case "block":
				this.blockItem(text, textIndex, f)
				return
			case "body":
				this.bodyItem(text, f)
				return
			default:
				// A story is a text box the host lays out and paints itself.
				return
		}
	}

	private glyphItem(text: Extract<DrawingText, { kind: "glyphs" }>, textIndex: number, f: number): void {
		const { ctx } = this
		const run = text.run

		if (typeof run !== "object" || run === null || typeof run.text !== "string" || run.text === "" || this.runs.left <= 0) return

		this.runs.left--

		const size = runPx(run, 1)
		const style = this.textStyle(run, text.fill, f)
		const positions = text.positions instanceof Float32Array ? text.positions : null
		const align = text.anchor === "middle" ? "center" : text.anchor === "end" ? "right" : "left"

		this.runState(run, size, this.family(textIndex, run.font))
		ctx.textAlign = align

		if (positions !== null && positions.length > 0) {
			// Each character at its own position, the anchor applied to each.
			const characters = Array.from(run.text.slice(0, MAX_GLYPHS * 2)).slice(0, Math.min(positions.length, MAX_GLYPHS))

			for (let k = 0; k < characters.length; k++)
				this.show(characters[k] ?? "", run, clamp(positions[k], -MAX_COORD, MAX_COORD, 0), 0, size, style)

			return
		}

		const characters = run.text.slice(0, MAX_GLYPHS)

		ctx.textAlign = "left"

		const width = ctx.measureText(characters).width

		this.show(characters, run, text.anchor === "middle" ? -width / 2 : text.anchor === "end" ? -width : 0, 0, size, style)
	}

	private blockItem(text: Extract<DrawingText, { kind: "block" }>, textIndex: number, f: number): void {
		const { ctx } = this
		const run = text.run

		if (typeof run !== "object" || run === null || typeof run.text !== "string" || run.text === "" || this.runs.left <= 0) return

		this.runs.left--

		const size = runPx(run, 1)

		this.runState(run, size, this.family(textIndex, run.font))
		ctx.textAlign = "left"
		ctx.direction = text.rtl === true ? "rtl" : "ltr"

		let width = clamp(text.width, 0, MAX_COORD, 0)
		const height = clamp(text.height, 0, MAX_COORD, 0)
		const lineHeight = clamp(text.lineHeight, 0.01, MAX_COORD, size * 1.2)
		const trimming = typeof text.trimming === "string" ? text.trimming : "none"
		const lines = layoutBlock(
			run.text.slice(0, MAX_GLYPHS),
			width,
			height,
			lineHeight,
			text.wrap === true,
			text.lineLimit === true,
			trimming,
			value => ctx.measureText(value).width
		)

		if (lines.length === 0) return

		let stretch = 1

		if (text.stretch === true && width > 0) {
			let widest = 0

			for (const line of lines) widest = Math.max(widest, ctx.measureText(line).width)

			if (widest > 0) {
				// Laid out at the natural width, then scaled on x to the rectangle's.
				stretch = width / widest
				width = widest
				this.place(multiply(this.local, [stretch, 0, 0, 1, 0, 0]))
			}
		}

		const total = lines.length * lineHeight
		const top = blockTop(text.lineAlign, height, total)
		const ascent = clamp(text.ascent, 0, 3, 0.9) * size
		const style = this.textStyle(run, text.fill, f, stretch)

		if (text.clip === true && width > 0 && height > 0) {
			ctx.beginPath()
			ctx.rect(0, 0, width, height)
			ctx.clip()
		}

		for (let k = 0; k < lines.length; k++) {
			const line = lines[k] ?? ""

			if (line === "") continue

			const lineWidth = ctx.measureText(line).width
			const x = text.align === "middle" ? width / 2 - lineWidth / 2 : text.align === "end" ? width - lineWidth : 0

			this.show(line, run, x, top + k * lineHeight + ascent, size, style)
		}
	}

	// Rich text wrapped at the text rectangle's width (or a column's), anchored in the box (rotated with the body and
	// its vertical direction).
	private bodyItem(text: Extract<DrawingText, { kind: "body" }>, f: number): void {
		const body = text.body

		if (typeof body !== "object" || body === null || !Array.isArray(text.paragraphs)) return

		const { ctx } = this
		// The context's font changes only when the run (or its size) does.
		let stateRun: TextRun | undefined
		let statePx = 0
		const use = (run: TextRun, px: number): void => {
			if (run === stateRun && px === statePx) return

			this.runState(run, px, fontFamilyOf(this.data.runFonts, run.font))
			stateRun = run
			statePx = px
		}
		const measure = (value: string, run: TextRun, px: number): number => {
			use(run, px)

			return ctx.measureText(value).width
		}
		const box = this.box(f)
		const warped = warpedBody(body, text.paragraphs, text.warp, box, this.runs, measure)

		if (warped === null) return

		const { frame, lines, warp } = warped
		const { rotation, cx, cy, scale } = frame
		let placed = this.local

		if (rotation !== 0) {
			const radians = (rotation * Math.PI) / 180
			const cos = Math.cos(radians)
			const sin = Math.sin(radians)

			placed = multiply(placed, [cos, sin, -sin, cos, cx - cos * cx + sin * cy, cy - sin * cx - cos * cy])
		}

		if (warp !== undefined) placed = multiply(placed, warp)
		if (placed !== this.local) this.place(placed)

		// A warped body is fitted to its shape; vertOverflow and horzOverflow clip the unwarped text rectangle.
		if (frame.clip !== undefined && warp === undefined) {
			const [left, top, right, bottom] = frame.clip

			ctx.beginPath()
			ctx.rect(left, top, right - left, bottom - top)
			ctx.clip()
		}

		ctx.textAlign = "left"

		for (const { baseline, pieces } of lines) {
			for (const piece of pieces) {
				const run = piece.run

				// The way the piece reads, for its neutral characters; `x` is its left edge either way.
				ctx.direction = piece.rtl === true ? "rtl" : "ltr"

				const size = runPx(run, scale)
				const raise = clamp(run.baseline, -1, 1, 0) * clamp(run.size, 1, 1000, 11) * PX_PER_PT * scale
				const color = rgbaOf(run.color)

				use(run, size)
				this.show(piece.text, run, piece.x, baseline - raise, size, (color & 255) === 0 ? null : canvasColor(color))
				this.outline(piece.text, run, piece.x, baseline - raise, scale)
			}
		}
	}
}

export interface PaintDrawingOptions {
	// Draws only the outer effects of the drawing's nested elements (DrawingData.elementEffects), not the drawing: what
	// a PDF, which has no blur of its own, places under the drawing's vectors.
	readonly elementEffectsOnly?: boolean
	// With elementEffectsOnly: only the elements whose effects open in these items (a PDF places each split's raster
	// between the vectors drawn before and after it: elementEffectSplits).
	readonly elementEffectsItems?: ItemRange
	// The drawing is a copy placed off the canvas whose context shadow alone lands on it: paths and pictures as their
	// silhouettes, not inside a clip of their own (which would cut that shadow off), and no item with the shadow it
	// carries. An item under a clip of the drawing (DrawingData.itemClips), and a text that clips itself, still cast
	// nothing: that clip moves with the copy.
	readonly silhouettes?: boolean
}

// Paints `data` onto `ctx` through `matrix` (drawing px → the context's pixels, a b c d e f), its nested elements'
// outer effects (shadows, glows, reflections) under their items. The context's own transform is replaced while
// painting and restored after; its opacity applies to everything drawn.
export function paintDrawingCanvas<I extends CanvasSized>(
	ctx: Canvas2DLike<I>,
	data: DrawingData,
	matrix: readonly number[],
	images: CanvasPaintContext<I>,
	options: PaintDrawingOptions = {}
): void {
	new CanvasDrawingPainter(ctx, data, matrixOf(matrix), images, options).paint()
}

// Every image a drawing shows (picture fills and image items, hidden items skipped), once each, so the caller can
// decode them before painting; with `items`, those items' alone.
export function canvasDrawingImages(data: DrawingData, items?: ItemRange): DrawingImage[] {
	const ints = data.itemInts
	const count = Math.min(
		index(data.itemCount) < 0 ? 0 : data.itemCount,
		MAX_ITEMS,
		Math.floor(ints.length / ITEM_INTS),
		items?.end ?? Infinity
	)
	const seen = new Set<DrawingImage>()
	const out: DrawingImage[] = []
	const add = (imageIndex: number): void => {
		const image = imageIndex < 0 ? undefined : data.images[imageIndex]

		if (image === undefined || image === null || seen.has(image)) return

		seen.add(image)
		out.push(image)
	}
	const addPaint = (paintIndex: number): void => {
		const paint = paintIndex < 0 ? undefined : data.paints[paintIndex]

		if (paint !== undefined && paint !== null && paint.kind === "image") add(index(paint.image))
	}

	for (let item = Math.max(0, items?.start ?? 0); item < count; item++) {
		const i = item * ITEM_INTS

		if (((ints[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0) continue

		switch (ints[i + ItemInt.KIND]) {
			case ItemKind.PATH: {
				addPaint(index(ints[i + ItemInt.FILL]))

				const stroke = data.strokes[index(ints[i + ItemInt.STROKE])]

				if (stroke !== undefined && stroke !== null) addPaint(index(stroke.paint))

				break
			}
			case ItemKind.IMAGE:
				add(index(ints[i + ItemInt.REF]))
				break
			case ItemKind.TEXT: {
				const text = data.texts[index(ints[i + ItemInt.REF])]

				if (text !== undefined && text !== null && "fill" in text && text.fill !== undefined) addPaint(index(text.fill))

				break
			}
			default:
				break
		}
	}

	return out
}

// --- The text page painter ---

// A laid-out text page as the canvas draws it: the page data with the tables its styles index (TextPage of the
// presentation engine; the docx engine's pages carry none of the optional paint tables).
export interface CanvasTextPage {
	readonly page: DocxPageData
	readonly styles: readonly DocxTextStyle[]
	readonly decorations: readonly DecorationValue[]
	readonly paints?: readonly Paint[]
	readonly strokes?: readonly Stroke[]
	readonly textEffects?: readonly CanvasTextEffects[]
}

// Text effects as drawn (presentation output's RenderEffects, structurally).
export type CanvasTextEffects = readonly (
	| {
			readonly kind: "outerShadow" | "innerShadow"
			readonly color: Rgba
			readonly blur: number
			readonly dx: number
			readonly dy: number
	  }
	| { readonly kind: "glow"; readonly color: Rgba; readonly radius: number }
	| { readonly kind: "softEdge" | "blur"; readonly radius: number }
	| { readonly kind: "reflection"; readonly distance?: number; readonly startAlpha?: number; readonly endPos?: number }
)[]

// Bands a text reflection's fade is drawn in (each a clipped copy at its own opacity).
const REFLECTION_BANDS = 8

const LEADER_DASH: Readonly<Record<number, readonly number[]>> = {
	[TabLeader.DOT]: [1, 2],
	[TabLeader.MIDDLE_DOT]: [1, 2],
	[TabLeader.HYPHEN]: [3, 2],
	[TabLeader.UNDERSCORE]: [],
	[TabLeader.HEAVY]: []
}

function cssFont(font: string): string {
	return typeof font === "string" && CSS_FONT.test(font) ? font : FALLBACK_FONT
}

function hexColor(color: string | undefined): string {
	return color !== undefined && HEX.test(color) ? `#${color}` : AUTO_TEXT
}

function decorationColor(value: DecorationValue | undefined): string | undefined {
	if (value === undefined) return undefined

	switch (value.kind) {
		case "color":
			return HEX.test(value.color) ? `#${value.color}` : undefined
		case "underline":
		case "border":
			return value.color !== undefined && HEX.test(value.color) ? `#${value.color}` : undefined
		default:
			return AUTO_TEXT
	}
}

class CanvasTextPainter<I> {
	private readonly ctx: Canvas2DLike<I>
	private readonly text: CanvasTextPage
	private readonly faces: CanvasTextFaces | undefined
	private readonly base: Matrix

	constructor(ctx: Canvas2DLike<I>, text: CanvasTextPage, base: Matrix, faces: CanvasTextFaces | undefined) {
		this.ctx = ctx
		this.text = text
		this.base = base
		this.faces = faces
	}

	private font(css: string): string {
		const font = cssFont(css)

		return this.faces?.font?.(font) ?? font
	}

	paint(): void {
		const { ctx } = this
		const page = this.text.page

		ctx.save()

		try {
			ctx.setTransform(this.base[0], this.base[1], this.base[2], this.base[3], this.base[4], this.base[5])
			ctx.textBaseline = "alphabetic"
			ctx.textAlign = "left"

			const lines = Math.min(index(page.lineCount) < 0 ? 0 : page.lineCount, Math.floor(page.lineInts.length / LINE_INTS))

			// Fills under the text, then the text, then the lines over it, as the DOM painter stacks them.
			for (let line = 0; line < lines; line++) this.decorations(line, true)
			for (let line = 0; line < lines; line++) this.line(line)
			for (let line = 0; line < lines; line++) this.decorations(line, false)
		} finally {
			ctx.restore()
		}
	}

	private styleColor(style: DocxTextStyle | undefined): string {
		return style === undefined || style.color.length === 0 ? AUTO_TEXT : hexColor(style.color)
	}

	// A style's fill as the DOM painter draws it on the fragment's span (page.ts drawingTextCss): a linear gradient
	// along the paint's angle across the span's box (CSS linear-gradient), a path gradient as a radial one from its
	// focus, a pattern in the blend of its colours, else the colour.
	private fillOf(style: DocxTextStyle | undefined, box: Box): unknown {
		const paintIndex = index(style?.paint)
		const paint = paintIndex < 0 ? undefined : this.text.paints?.[paintIndex]

		if (paint === undefined || paint === null) return this.styleColor(style)

		const [x, y, width, height] = box

		switch (paint.kind) {
			case "solid":
				return canvasColor(paint.color)
			case "linear":
			case "gradient": {
				if (stopCount(paint.stops) === 0) return null

				const radians = ((paint.kind === "linear" ? mod(finite(paint.angle, 0), 360) : 0) * Math.PI) / 180
				const dx = Math.cos(radians)
				const dy = Math.sin(radians)
				// CSS: the gradient line through the centre, as long as the box's projection onto it.
				const half = (Math.abs(width * dx) + Math.abs(height * dy)) / 2
				const cx = x + width / 2
				const cy = y + height / 2

				return this.gradientStops(
					this.ctx.createLinearGradient(cx - dx * half, cy - dy * half, cx + dx * half, cy + dy * half),
					paint.stops
				)
			}
			case "path": {
				if (stopCount(paint.stops) === 0) return null

				const fx = x + ((clamp(paint.focus.left, 0, 1, 0) + 1 - clamp(paint.focus.right, 0, 1, 0)) / 2) * width
				const fy = y + ((clamp(paint.focus.top, 0, 1, 0) + 1 - clamp(paint.focus.bottom, 0, 1, 0)) / 2) * height

				if (paint.shape === "circle") {
					// circle farthest-corner
					const radius = Math.max(
						Math.hypot(fx - x, fy - y),
						Math.hypot(x + width - fx, fy - y),
						Math.hypot(fx - x, y + height - fy),
						Math.hypot(x + width - fx, y + height - fy)
					)

					return this.gradientStops(this.ctx.createRadialGradient(fx, fy, 0, fx, fy, Math.max(radius, 0.001)), paint.stops)
				}

				// ellipse farthest-side: drawn as the circle of its larger radius (a canvas gradient has no ellipse).
				const radius = Math.max(fx - x, x + width - fx, fy - y, y + height - fy, 0.001)

				return this.gradientStops(this.ctx.createRadialGradient(fx, fy, 0, fx, fy, radius), paint.stops)
			}
			case "pattern":
				return canvasColor(mixRgba(rgbaOf(paint.background), rgbaOf(paint.foreground), patternCoverage(paint.pattern)))
			case "shaded":
				return canvasColor(averageShade(paint.colors))
			default:
				return this.styleColor(style)
		}
	}

	private gradientStops(gradient: CanvasGradientLike, stops: GradientStops): CanvasGradientLike {
		const count = stopCount(stops)

		for (let k = 0; k < count; k++) gradient.addColorStop(clamp(stops.offsets[k], 0, 1, 0), canvasColor(rgbaOf(stops.colors[k])))

		return gradient
	}

	private line(line: number): void {
		const { ctx } = this
		const page = this.text.page
		const lf = line * LINE_FLOATS
		const li = line * LINE_INTS
		const baseline = page.lineFloats[lf + 2] ?? 0
		const first = index(page.lineInts[li])
		const count = index(page.lineInts[li + 1])
		const source = page.lineInts[li + 5] ?? -1
		const text = page.sourceTexts[source] ?? ""

		if (first < 0 || count <= 0) return

		const last = Math.min(first + count, Math.floor(page.fragmentInts.length / FRAGMENT_INTS))

		for (let k = first; k < last; k++) {
			const ff = k * FRAGMENT_FLOATS
			const fi = k * FRAGMENT_INTS
			const start = page.fragmentInts[fi] ?? 0
			const end = page.fragmentInts[fi + 1] ?? 0
			const info = page.fragmentInts[fi + 3] ?? 0
			const kind = info & FRAGMENT_KIND_MASK
			const style = this.text.styles[page.fragmentInts[fi + 2] ?? -1]
			const x = page.fragmentFloats[ff] ?? 0
			const y = baseline - finite(style?.shift, 0)

			if (kind === FragmentKind.TAB) {
				this.leader(page.fragmentInts[fi + 4] ?? 0, style, x, y, page.fragmentFloats[ff + 1] ?? 0)
				continue
			}

			const hyphen = (info & FragmentFlag.HYPHEN) !== 0

			if (kind !== FragmentKind.TEXT || (end <= start && !hyphen)) continue

			let content = text.slice(start, end) + (hyphen ? "-" : "")

			if ((info & FragmentFlag.CAPS) !== 0) content = content.toUpperCase()

			const width = page.fragmentFloats[ff + 1] ?? 0
			// An upright cluster of sideways text: drawn by a painter turned 90° counter-clockwise about the centre of
			// its box, (x + width / 2, y − (ascent − descent) / 2).
			const painter =
				(info & FragmentFlag.UPRIGHT) !== 0
					? this.turned(x + width / 2, y - (finite(style?.ascent, 0) - finite(style?.descent, 0)) / 2)
					: this

			ctx.save()

			if (painter !== this)
				ctx.setTransform(painter.base[0], painter.base[1], painter.base[2], painter.base[3], painter.base[4], painter.base[5])

			painter.fragment(content, style, info, x, y, width, page.fragmentFloats[ff + 2] ?? 0, page.fragmentFloats[ff + 3] ?? 0)
			ctx.restore()
		}
	}

	// This painter turned 90° counter-clockwise about (cx, cy).
	private turned(cx: number, cy: number): CanvasTextPainter<I> {
		return new CanvasTextPainter(this.ctx, this.text, multiply(this.base, [0, -1, 1, 0, cx - cy, cy + cx]), this.faces)
	}

	private fragment(
		content: string,
		style: DocxTextStyle | undefined,
		info: number,
		x: number,
		y: number,
		width: number,
		wordSpacing: number,
		justifyLetters: number
	): void {
		const { ctx } = this
		const font = this.font(style?.font ?? FALLBACK_FONT)
		const smallFont = this.font(style?.smallCapsFont ?? FALLBACK_FONT)
		const scaleX = style !== undefined && style.scaleX > 0 && Number.isFinite(style.scaleX) ? Math.min(style.scaleX, 10) : 1
		const letterSpacing = finite(style?.letterSpacing, 0) + finite(justifyLetters, 0)
		const rtl = (info >> FRAGMENT_LEVEL_SHIFT) % 2 === 1
		const ascent = Math.max(0, finite(style?.ascent, 0))
		const box: Box = [x, y - ascent, Math.max(0, width), ascent + Math.max(0, finite(style?.descent, 0))]
		// Opacity of a fill-less style's colour, the glyph fill only (a paint's stops carry their own; outlines and
		// shadows keep theirs).
		const alpha = style?.paint === undefined ? clamp(style?.alpha, 0, 1, 1) : 1
		const painted = this.fillOf(style, box)
		const fill =
			alpha >= 1 || typeof painted !== "string"
				? painted
				: alpha <= 0
					? null
					: `${painted}${Math.round(alpha * 255)
							.toString(16)
							.padStart(2, "0")}`
		const outline = style?.outline === undefined ? undefined : this.text.strokes?.[index(style.outline)]
		const effects = style?.effects === undefined ? undefined : this.text.textEffects?.[index(style.effects)]

		ctx.font = font
		ctx.direction = rtl ? "rtl" : "ltr"

		// As the layout measured it.
		if (ctx.fontKerning !== undefined) ctx.fontKerning = style?.kerning === false ? "none" : "normal"

		// Scaled about the fragment's start, as CSS scaleX on a left-anchored span; effects place their copies under it.
		const placed = scaleX !== 1 ? multiply(this.base, [scaleX, 0, 0, 1, x - scaleX * x, 0]) : this.base

		if (scaleX !== 1) ctx.setTransform(placed[0], placed[1], placed[2], placed[3], placed[4], placed[5])

		// Pieces drawn in one font each: small capitals split out of the lower-case letters.
		const pieces: [string, string][] = []

		if ((info & FragmentFlag.SMALL_CAPS) !== 0 && !rtl) {
			for (const { from, to, lower } of caseRuns(content, 0, content.length)) {
				const piece = content.slice(from, to)

				pieces.push(lower ? [piece.toUpperCase(), smallFont] : [piece, font])
			}
		} else {
			pieces.push([content, font])
		}

		const spaced = letterSpacing !== 0 || wordSpacing !== 0
		const native = ctx.letterSpacing !== undefined && ctx.wordSpacing !== undefined

		if (native) {
			ctx.letterSpacing = `${px3(letterSpacing)}px`
			ctx.wordSpacing = `${px3(wordSpacing)}px`
		}

		const draw = (piece: string, at: number): void => {
			if (effects !== undefined) this.effects(effects, placed, piece, at, y, fill)

			if (fill !== null) {
				ctx.fillStyle = fill
				ctx.fillText(piece, at, y)
			}

			if (outline !== undefined && outline !== null) this.outline(outline, piece, at, y)
			if (effects !== undefined) this.reflection(effects, placed, style, piece, at, y, fill)
		}

		let pen = x

		for (const [piece, pieceFont] of pieces) {
			ctx.font = pieceFont

			if (!spaced || native || rtl) {
				draw(piece, pen)
				pen += ctx.measureText(piece).width
				continue
			}

			// No spacing on the context: each character placed with the spacing CSS would add.
			for (const character of piece) {
				draw(character, pen)
				pen += ctx.measureText(character).width + letterSpacing + (character === " " ? wordSpacing : 0)
			}
		}
	}

	// The glyph outline centred on the glyphs' edges, in one colour (a gradient's first stop, a pattern's blend), as
	// the DOM painter's -webkit-text-stroke draws it.
	private outline(stroke: Stroke, text: string, x: number, y: number): void {
		const { ctx } = this
		const width = clamp(stroke.width, 0, 1000, 0)
		const paint = this.text.paints?.[index(stroke.paint)]

		if (!(width > 0) || paint === undefined || paint === null) return

		const color =
			paint.kind === "solid"
				? rgbaOf(paint.color)
				: paint.kind === "pattern"
					? mixRgba(rgbaOf(paint.background), rgbaOf(paint.foreground), patternCoverage(paint.pattern))
					: paint.kind === "linear" || paint.kind === "path" || paint.kind === "gradient"
						? rgbaOf(paint.stops.colors[0] ?? 0x000000ff)
						: paint.kind === "shaded"
							? averageShade(paint.colors)
							: 0x000000ff

		if ((color & 255) === 0) return

		ctx.save()
		ctx.strokeStyle = canvasColor(color)
		ctx.lineWidth = width
		ctx.lineJoin = "round"
		ctx.strokeText(text, x, y)
		ctx.restore()
	}

	// Shadows and glows behind the glyphs, as the DOM painter's text-shadow draws them (a glow: two unoffset shadows at
	// its radius and half of it): each the canvas shadow of a copy drawn wholly left of the canvas (device x < 0,
	// wherever the page is placed on it), so only the shadow lands. `placed` is the transform the glyphs are drawn
	// under (the base with the fragment's width scale); the copy is moved `away` device px left, and the shadow offset
	// (device px) carries it back plus the shadow's own offset through the base.
	private effects(effects: CanvasTextEffects, placed: Matrix, text: string, x: number, y: number, fill: unknown): void {
		const { ctx } = this
		const m = this.base
		const scale = scaleOf(m)
		const width = clamp(ctx.measureText(text).width, 0, MAX_COORD, 0)
		// The glyphs' reach around their origin, in placed px: their advance, and the page's size for their height.
		const reach = Math.max(width, clamp(this.text.page.width, 0, MAX_COORD, 0), clamp(this.text.page.height, 0, MAX_COORD, 0), 1)
		let right = -Infinity

		for (const [px, py] of [
			[x - reach, y - reach],
			[x + width + reach, y - reach],
			[x - reach, y + reach],
			[x + width + reach, y + reach]
		] as const) {
			right = Math.max(right, placed[0] * px + placed[2] * py + placed[4])
		}

		if (!Number.isFinite(right)) return

		const away = Math.max(0, right + 1)
		const cast = (color: number, blur: number, dx: number, dy: number): void => {
			if ((color & 255) === 0) return

			ctx.save()
			ctx.setTransform(placed[0], placed[1], placed[2], placed[3], placed[4] - away, placed[5])
			ctx.shadowColor = canvasColor(color)
			ctx.shadowBlur = Math.max(0, blur) * scale
			ctx.shadowOffsetX = away + m[0] * dx + m[2] * dy
			ctx.shadowOffsetY = m[1] * dx + m[3] * dy
			ctx.fillStyle = fill === null ? "#000000" : fill
			ctx.fillText(text, x, y)
			ctx.restore()
		}

		for (const effect of effects) {
			if (effect === undefined || effect === null) continue

			if (effect.kind === "outerShadow") {
				cast(
					rgbaOf(effect.color),
					clamp(effect.blur, 0, 1024, 0),
					clamp(effect.dx, -4096, 4096, 0),
					clamp(effect.dy, -4096, 4096, 0)
				)
			} else if (effect.kind === "glow") {
				const radius = clamp(effect.radius, 0, 1024, 0)

				cast(rgbaOf(effect.color), radius, 0, 0)
				cast(rgbaOf(effect.color), radius / 2, 0, 0)
			}
		}
	}

	// A reflection as the DOM painter's -webkit-box-reflect draws it: the span's box (its line-height, the glyphs centred
	// in it by the half-leading) mirrored `distance` below its bottom, opaque by startAlpha at the edge and fading out over
	// endPos of the box's height.
	private reflection(
		effects: CanvasTextEffects,
		placed: Matrix,
		style: DocxTextStyle | undefined,
		text: string,
		x: number,
		y: number,
		fill: unknown
	): void {
		const effect = effects.find(candidate => candidate?.kind === "reflection")

		if (effect === undefined || effect.kind !== "reflection" || fill === null) return

		const startAlpha = clamp(effect.startAlpha, 0, 1, 0)
		const endPos = clamp(effect.endPos, 0, 1, 0)

		if (startAlpha === 0 || endPos === 0) return

		const ascent = Math.max(0, finite(style?.ascent, 0))
		const descent = Math.max(0, finite(style?.descent, 0))
		// The page's span line-height is ascent + descent.
		const height = ascent + descent
		const bottom = y + descent + (height - ascent - descent) / 2
		const axis = bottom + clamp(effect.distance, 0, MAX_COORD, 0) / 2
		const fade = endPos * height
		const { ctx } = this
		const m = multiply(placed, [1, 0, 0, -1, 0, 2 * axis])
		const reach = Math.max(
			clamp(this.text.page.width, 0, MAX_COORD, 0),
			Math.abs(x) + Math.abs(finite(this.ctx.measureText(text).width, 0)),
			1
		)

		for (let band = 0; band < REFLECTION_BANDS; band++) {
			// Bands from the box's bottom edge upwards in its own space, which the mirror puts nearest the glyphs.
			const from = bottom - (fade * band) / REFLECTION_BANDS
			const to = bottom - (fade * (band + 1)) / REFLECTION_BANDS

			ctx.save()
			ctx.setTransform(m[0], m[1], m[2], m[3], m[4], m[5])
			ctx.beginPath()
			ctx.rect(-reach, to, 3 * reach, from - to)
			ctx.clip()
			ctx.globalAlpha *= startAlpha * (1 - (band + 0.5) / REFLECTION_BANDS)
			ctx.fillStyle = fill
			ctx.fillText(text, x, y)
			ctx.restore()
		}
	}

	private leader(leader: number, style: DocxTextStyle | undefined, x: number, y: number, width: number): void {
		const dash = LEADER_DASH[leader]

		if (dash === undefined || !(width > 0)) return

		const { ctx } = this

		ctx.save()
		ctx.strokeStyle = this.styleColor(style)
		ctx.lineWidth = leader === TabLeader.HEAVY ? 2 : 1
		ctx.setLineDash([...dash])
		ctx.beginPath()
		ctx.moveTo(x, y)
		ctx.lineTo(x + width, y)
		ctx.stroke()
		ctx.restore()
	}

	// The style colour of the fragment under x on a line (for decorations drawn in the text's colour).
	private colorAt(line: number, x: number): string {
		const page = this.text.page
		const first = page.lineInts[line * LINE_INTS] ?? 0
		const count = page.lineInts[line * LINE_INTS + 1] ?? 0
		let style = -1

		for (let k = first; k < first + count; k++) {
			if ((page.fragmentFloats[k * FRAGMENT_FLOATS] ?? 0) > x + 0.5) break

			style = page.fragmentInts[k * FRAGMENT_INTS + 2] ?? -1
		}

		return this.styleColor(this.text.styles[style])
	}

	private decorations(line: number, under: boolean): void {
		const { ctx } = this
		const page = this.text.page
		const first = index(page.lineInts[line * LINE_INTS + 6])
		const last = line + 1 < page.lineCount ? (page.lineInts[(line + 1) * LINE_INTS + 6] ?? 0) : page.decorationCount
		const end = Math.min(last, Math.floor(page.decorationInts.length / DECORATION_INTS))

		for (let d = Math.max(0, first); d < end; d++) {
			const df = d * DECORATION_FLOATS
			const di = d * DECORATION_INTS
			const kind = page.decorationInts[di] ?? 0
			const fill = kind === DecorationKind.SHADING || kind === DecorationKind.HIGHLIGHT

			if (fill !== under) continue

			const x = page.decorationFloats[df] ?? 0
			const y = page.decorationFloats[df + 1] ?? 0
			const width = page.decorationFloats[df + 2] ?? 0
			const height = page.decorationFloats[df + 3] ?? 0
			const value = this.text.decorations[(page.decorationInts[di + 1] ?? 0) - 1]

			if (!(width > 0) && kind !== DecorationKind.BAR) continue

			switch (kind) {
				case DecorationKind.SHADING:
				case DecorationKind.HIGHLIGHT: {
					const color = decorationColor(value)

					if (color === undefined) continue

					ctx.fillStyle = color
					ctx.fillRect(x, y, width, height)
					break
				}
				case DecorationKind.UNDERLINE: {
					const color = decorationColor(value) ?? this.colorAt(line, x)
					const thickness = Math.max(1, height)

					ctx.fillStyle = color

					if (value?.kind === "underline" && (value.style === "double" || value.style === "wavyDouble")) {
						ctx.fillRect(x, y, width, thickness)
						ctx.fillRect(x, y + height + thickness, width, thickness)
					} else {
						ctx.fillRect(x, y, width, thickness)
					}

					break
				}
				case DecorationKind.STRIKE:
					ctx.fillStyle = this.colorAt(line, x)
					ctx.fillRect(x, y, width, height)
					break
				case DecorationKind.DOUBLE_STRIKE:
					ctx.fillStyle = this.colorAt(line, x)
					ctx.fillRect(x, y, width, height)
					ctx.fillRect(x, y + height * 2, width, height)
					break
				case DecorationKind.BORDER: {
					if (value?.kind !== "border" || value.style === "none" || value.style === "nil") continue

					const lineWidth = Math.max(1, clamp(value.width, 0, 1000, 1))

					ctx.strokeStyle = decorationColor(value) ?? this.colorAt(line, x)
					ctx.lineWidth = lineWidth
					ctx.beginPath()
					ctx.rect(x + lineWidth / 2, y + lineWidth / 2, width - lineWidth, height - lineWidth)
					ctx.stroke()
					break
				}
				case DecorationKind.BAR:
					ctx.fillStyle = AUTO_TEXT
					ctx.fillRect(x, y, Math.max(width, 1), height)
					break
				default:
					break
			}
		}
	}
}

// Paints a laid-out text page onto `ctx` through `matrix` (page px → the context's pixels): fills and highlights,
// the text with its paint, opacity, outline and effects, then underlines, strikes and borders. `faces` maps a style's
// CSS font onto the face registered in this realm (the worker's FontFaceSet registers the engine's aliases as they
// are, so none is needed there).
export function paintTextPageCanvas<I>(
	ctx: Canvas2DLike<I>,
	page: CanvasTextPage,
	matrix: readonly number[],
	faces?: CanvasTextFaces
): void {
	new CanvasTextPainter(ctx, page, matrixOf(matrix), faces).paint()
}

// The CSS fonts a text page draws in (each style a fragment uses, small capitals included), so the caller can load
// them before painting: fillText draws a fallback face for a font still loading.
export function canvasTextFonts(page: CanvasTextPage): string[] {
	const used = new Set<number>()
	const data = page.page
	const count = Math.min(index(data.fragmentCount) < 0 ? 0 : data.fragmentCount, Math.floor(data.fragmentInts.length / FRAGMENT_INTS))

	for (let k = 0; k < count; k++) used.add(data.fragmentInts[k * FRAGMENT_INTS + 2] ?? -1)

	const fonts = new Set<string>()

	for (const style of used) {
		const resolved = page.styles[style]

		if (resolved === undefined) continue

		fonts.add(cssFont(resolved.font))
		fonts.add(cssFont(resolved.smallCapsFont))
	}

	return [...fonts]
}
