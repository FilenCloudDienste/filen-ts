import {
	LAYER_PAINTS,
	type AnimTarget,
	type Behavior,
	type CompiledTimegraph,
	type LayerIndex,
	type TimeNode,
	type TimegraphSource,
	type TimingTree,
	type Transition
} from "../../../core/anim/model"
import { attributeEntry, colorFields, isMediaBehavior, type ColorField } from "../../../core/anim/attributes"
import {
	DRAWING_RUN,
	RUN_INTS,
	RunInt,
	forEachIterated,
	paragraphElements,
	paragraphStarts,
	paragraphText,
	type IterateUnit,
	type ParagraphElements
} from "../../../core/anim/runs"
import { compileSource } from "../../../core/anim/timegraph"
import { elementEffectsBounds, reflectionAlpha } from "../../../core/drawingml/canvasEffects"
import {
	DrawingList,
	EMU_PER_PX,
	ITEM_FILL_MODIFIER_MASK,
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	drawingDataOf,
	measurePath,
	multiply,
	rgba,
	type DrawingData,
	type Paint,
	type Rgba
} from "../../../core/drawingml/index"
import { clamp, invert, MAX_COORD, type Matrix } from "../../../core/drawingml/paintShared"
import { findShape } from "../../../core/presentation/edit/changes"
import { DEFAULT_THEME_COLORS } from "../../../core/presentation/edit/ops"
import { PresentationError, type ColorModel, type ShapeNode, type SlideNode, type SlideRef } from "../../../core/presentation/model"
import type { RenderEffects, SlideLayer, SlideRender, TextPage } from "../../../core/presentation/output"
import { fileFallback } from "../../../core/pptx/read/transition"
import { playableTransition, transitionOption } from "../../../core/anim/presets/transitions/catalog"
import { deckWebglTransitions, morphShapes, pptxGeometry } from "../../../core/anim/morphShapes"
import { pptxParts } from "./open/pptx"
import { effectiveClrMap, resolveColor, themeOf, themeSlot, toRgba, type ColorContext } from "../../../core/presentation/theme"
import { OBJECT_FLOATS, OBJECT_INTS, ObjectInt } from "../../../core/docx/layout/output"
import { MATH_OBJECT } from "../../../core/presentation/text/page"
import { sliceClock } from "../../../core/slicing"
import {
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	FRAGMENT_KIND_MASK,
	FRAGMENT_LEVEL_SHIFT,
	FragmentFlag,
	FragmentFloat,
	FragmentInt,
	FragmentKind,
	LINE_FLOATS,
	LINE_INTS,
	LineFlag,
	LineFloat,
	LineInt
} from "../../../core/text/displayList"
import type { CallContext, EngineSession, ShowCapability } from "../engine"
import type { BitmapLike, LayerPlan, ShowLayer } from "../protocol"
import { packAtlas } from "../../../core/anim/morph"
import { MAX_CANVAS_SIDE, presentationRealm, type RasterCanvas } from "../services"
import { prepareSlideMedia } from "../media"
import { awayFrom, decodeSlidePictures, paintLayerEffects, paintLayerText, paintSlideCanvas, reflectionMatrix } from "../thumbs"
import { parsedForStamp, sessionPictures, thumbStampOf } from "./thumbs"
import { readPart, renderSlideFor, viewParts } from "./view"

// The slide show's side of the worker. timegraph(): the slide's timing compiled once against its layers (the budgets
// refuse a hostile tree here, before the page plays it) and answered with the source the page compiles its own
// instance from (compile() output holds closures and never crosses a realm): the timing, the layer index, the
// shapes' boxes as rendered, the theme colours of its colour values and the colours a colour animation without a start
// begins from. layers(): the slide drawn as bitmaps the stage
// composites: each animated shape (and each paragraph range built on its own) on a canvas cropped to its bounds plus
// effect extents, the static drawing between them as runs (shape -1; the first run carries the background), all in
// z-order. A shape inside an animated group is its own layer when the timing names it; the page composes it with the
// group's state, as it composes a paragraph layer with its shape's.

// The shape id of a static run in layers().
export const STATIC_LAYER = -1
// The backdrop: the background with the master and layout art shown under the slide's own shapes, drawn apart only
// for a slide a content-only transition enters or leaves (the page keeps it still while the content moves).
export const BACKDROP_LAYER = -2
const CONTENT_ONLY: ReadonlySet<string> = new Set(["window", "ferris", "conveyor", "flythrough", "pan"])
// Bitmap bytes of one slide's layers (the page holds the slide on stage and the next one).
export const SHOW_LAYER_BYTES = 128 * 1024 * 1024
// Stage widths served (px, before the device pixel ratio).
const MIN_STAGE_WIDTH = 16
const MAX_STAGE_WIDTH = 8192
// How far past the slide a layer is kept (a fly-in starts off the slide): one slide size on each side.
const REACH = 1
// Text paints a little outside its lines (overhangs, accents): this share of the line height around them.
const TEXT_BLEED = 0.25
// A run reaching a line's end extends this far past it (text px).
const BAND_REACH = 1_000_000
// How far above and below its page a run's line is cut across (text px; further off than any layer reaches).
const LINE_REACH = 1 << 14

type Range = { readonly target: "para" | "char"; readonly range: readonly [number, number] }
type Box = [number, number, number, number]

// --- Layer index (the timing's targets) ---

function targetOf(behavior: Behavior): AnimTarget {
	return isMediaBehavior(behavior) ? behavior.target : behavior.common.target
}

// Every behaviour of the timing, its p:subTnLst members included; `iterated` when it plays in a by-letter or by-word
// build (those play on the runs, not on a paragraph layer).
function forEachBehavior(timing: TimingTree | undefined, visit: (behavior: Behavior, iterated: boolean) => void): void {
	if (timing === undefined) return

	const stack: { node: TimeNode; iterated: boolean }[] = [{ node: timing.root, iterated: false }]

	for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
		const node = item.node
		const type = node.ctn.iterate?.type
		const iterated = item.iterated || type === "lt" || type === "wd"

		if (node.kind === "behavior") visit(node.behavior, iterated)

		for (const child of node.ctn.children) stack.push({ node: child, iterated })
		for (const child of node.ctn.subTnLst ?? []) stack.push({ node: child, iterated })
	}
}

// The layers a slide's timing animates: per shape it names, the whole shape, then each paragraph range targeted on its
// own split at every range boundary (so a target covers whole layers), keeping only the pieces some target covers,
// then the runs of its by-letter and by-word builds (`runs`, from planRuns). Other character targets play on the
// whole shape.
export function showLayerIndex(timing: TimingTree | undefined, runs: readonly ShapeRuns[] = []): LayerIndex {
	const shapes = new Set<number>()
	const ranges = new Map<number, [number, number][]>()

	forEachBehavior(timing, (behavior, iterated) => {
		const target = targetOf(behavior)

		if (target.kind === "sound" || target.kind === "slide") return

		shapes.add(target.shape)

		if (iterated || target.kind !== "text" || target.unit !== "para" || target.end < target.start) return

		const list = ranges.get(target.shape)

		if (list === undefined) ranges.set(target.shape, [[target.start, target.end]])
		else list.push([target.start, target.end])
	})

	const runsOf = new Map(runs.map(entry => [entry.shape, entry]))
	const outShapes: number[] = []
	const outRanges: ({ readonly unit: "para" | "char"; readonly start: number; readonly end: number } | undefined)[] = []
	const outRuns: number[] = []
	const plain = (): void => {
		outRuns.push(-1, -1, -1, -1, -1)
	}

	for (const shape of [...shapes].sort((a, b) => a - b)) {
		outShapes.push(shape)
		outRanges.push(undefined)
		plain()

		const targeted = ranges.get(shape)
		const cuts = [...new Set((targeted ?? []).flatMap(([start, end]) => [start, end + 1]))].sort((a, b) => a - b)

		for (let k = 0; k + 1 < cuts.length; k++) {
			const start = cuts[k] ?? 0
			const end = (cuts[k + 1] ?? 0) - 1

			if (!(targeted ?? []).some(([from, to]) => from <= start && end <= to)) continue

			outShapes.push(shape)
			outRanges.push({ unit: "para", start, end })
			plain()
		}

		const built = runsOf.get(shape)

		if (built === undefined) continue

		if (built.drawing) {
			outShapes.push(shape)
			outRanges.push({ unit: "char", start: DRAWING_RUN, end: DRAWING_RUN })
			outRuns.push(DRAWING_RUN, 0, 0, 0, 0)
		}

		for (const run of built.runs) {
			outShapes.push(shape)
			outRanges.push({ unit: "char", start: run.start, end: run.end })
			outRuns.push(run.paragraph, run.letter, run.letters, run.word, run.words)
		}
	}

	if (!outRanges.some(range => range !== undefined)) return { shapes: Int32Array.from(outShapes) }

	return outRanges.some(range => range?.unit === "char")
		? { shapes: Int32Array.from(outShapes), ranges: outRanges, runs: Int32Array.from(outRuns) }
		: { shapes: Int32Array.from(outShapes), ranges: outRanges }
}

// --- Runs (by-letter and by-word builds) ---

// Run layers a slide holds at most: a longer build groups neighbouring letters or words into one run, so a dense
// body costs at most this many small bitmaps (their area stays about the text's).
export const MAX_RUN_LAYERS = 256

// One run of a built body: charRg offsets (inclusive) and its RunInt fields.
export interface PlannedRun {
	readonly paragraph: number
	readonly start: number
	readonly end: number
	readonly letter: number
	readonly letters: number
	readonly word: number
	readonly words: number
}

export interface ShapeRuns {
	readonly shape: number
	// A whole-shape build plays the drawing without its text as its first element.
	readonly drawing: boolean
	readonly runs: readonly PlannedRun[]
}

// The runs of a slide's by-letter and by-word builds: per shape, every paragraph a build targets split into letters
// (any by-letter build there) or words, grouped evenly once the slide passes MAX_RUN_LAYERS.
export function planRuns(timing: TimingTree | undefined, shapes: readonly ShapeNode[]): ShapeRuns[] {
	const wanted = new Map<number, { drawing: boolean; units: Map<number, IterateUnit> }>()

	forEachIterated(timing, (target, unit) => {
		if (target.kind !== "shape" && target.kind !== "text") return

		const body = findShape(shapes, target.shape)?.shape.text

		if (body === undefined || body.paragraphs.length === 0) return

		const entry = wanted.get(target.shape) ?? { drawing: false, units: new Map<number, IterateUnit>() }
		const starts = paragraphStarts(body)
		let from = 0
		let to = body.paragraphs.length - 1

		wanted.set(target.shape, entry)

		if (target.kind === "shape") entry.drawing = true
		else if (target.unit === "para") {
			from = Math.max(0, target.start)
			to = Math.min(to, target.end)
		} else {
			while (from < to && (starts[from + 1] ?? 0) <= target.start) from++
			while (to > from && (starts[to] ?? 0) > target.end) to--
		}

		for (let p = from; p <= to; p++) if (entry.units.get(p) !== "lt") entry.units.set(p, unit)
	})

	// Per shape and paragraph its units: [first letter, letters, first word, words].
	const units: { shape: number; paragraph: number; start: number; elements: ParagraphElements; list: number[] }[] = []
	let total = 0

	for (const [shape, entry] of [...wanted].sort((a, b) => a[0] - b[0])) {
		const body = findShape(shapes, shape)?.shape.text

		if (body === undefined) continue

		const starts = paragraphStarts(body)

		for (const [paragraph, unit] of [...entry.units].sort((a, b) => a[0] - b[0])) {
			const p = body.paragraphs[paragraph]

			if (p === undefined) continue

			const elements = paragraphElements(paragraphText(p))
			const letterCount = elements.letters.length - 1
			const list: number[] = []
			let word = -1

			for (let letter = 0; letter < letterCount; letter++) {
				const opens = elements.wordStart[letter] === 1

				if (opens) word++
				if (unit === "lt" || opens) list.push(letter, 1, word, opens ? 1 : 0)
				else {
					list[list.length - 3] = (list[list.length - 3] ?? 0) + 1
				}
			}

			total += list.length / 4
			units.push({ shape, paragraph, start: starts[paragraph] ?? 0, elements, list })
		}
	}

	const group = Math.max(1, Math.ceil(total / MAX_RUN_LAYERS))
	const out = new Map<number, ShapeRuns>()

	for (const [shape, entry] of wanted) if (entry.units.size > 0) out.set(shape, { shape, drawing: entry.drawing, runs: [] })

	for (const { shape, paragraph, start, elements, list } of units) {
		const runs = out.get(shape)?.runs as PlannedRun[] | undefined

		if (runs === undefined) continue

		for (let k = 0; k < list.length; k += 4 * group) {
			const last = Math.min(list.length, k + 4 * group)
			const letter = list[k] ?? 0
			let letters = 0
			let words = 0

			for (let at = k; at < last; at += 4) {
				letters += list[at + 1] ?? 0
				words += list[at + 3] ?? 0
			}

			runs.push({
				paragraph,
				start: start + (elements.letters[letter] ?? 0),
				end: start + (elements.letters[letter + letters] ?? 0) - 1,
				letter,
				letters,
				word: list[k + 2] ?? 0,
				words
			})
		}
	}

	return [...out.values()]
}

// A text's width in a CSS font (px); absent, runs split fragments in proportion to their characters.
export type TextMeasure = (font: string, text: string) => number

// The realm's canvas text measure.
function canvasMeasure(): TextMeasure {
	let ctx: ReturnType<RasterCanvas["getContext"]> | undefined

	return (font, text) => {
		// Made at the first measure (a slide without runs makes none); 0 without a canvas: runs split in proportion.
		ctx ??= presentationRealm()?.canvas.canvas(1, 1)?.getContext("2d") ?? null

		if (ctx === null) return 0
		if (ctx.font !== font) ctx.font = font

		return ctx.measureText(text).width
	}
}

// One line of a run: the line's index on its text page and the run's extent across it (text px, x0 < x1).
export type RunClip = readonly [line: number, x0: number, x1: number]

// The text layer a shape's runs are cut from.
function textLayerOf(render: SlideRender, shape: number): SlideLayer | undefined {
	return render.layers.find(layer => layer.shape.slide === render.ref && layer.shape.id === shape && layer.text !== undefined)
}

// x (text px) of text offset `offset` on line `line`: inside a fragment, its measured prefix scaled to the fragment's
// laid-out width (letter spacing, justification and scaling are spread as the measured widths are).
function lineOffsetX(page: TextPage, line: number, offset: number, measure: TextMeasure | undefined): number {
	const data = page.page
	const first = data.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const count = data.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
	const text = data.sourceTexts[data.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1] ?? ""
	let x = data.lineFloats[line * LINE_FLOATS + LineFloat.X] ?? 0

	for (let k = first; k < first + count; k++) {
		const start = data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_START] ?? 0
		const end = data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.TEXT_END] ?? 0
		const left = data.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0
		const width = data.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0
		const rtl = ((data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) >> FRAGMENT_LEVEL_SHIFT) % 2 === 1

		if (offset <= start) return rtl ? left + width : left

		x = rtl ? left : left + width

		if (offset >= end) continue

		const font = page.styles[data.fragmentInts[k * FRAGMENT_INTS + FragmentInt.STYLE] ?? -1]?.font
		const whole = measure === undefined || font === undefined ? 0 : measure(font, text.slice(start, end))
		const share =
			whole > 0 && measure !== undefined && font !== undefined
				? measure(font, text.slice(start, offset)) / whole
				: (offset - start) / Math.max(1, end - start)
		const along = width * Math.min(1, Math.max(0, share))

		return rtl ? left + width - along : left + along
	}

	return x
}

// The source of a text page a run (charRg offsets, inclusive) lies in, and the run's extent [from, to) in its text. A
// paragraph's generated marker (bullet or number) belongs to its first letter.
function runSpan(
	data: TextPage["page"],
	starts: Int32Array,
	range: readonly [number, number]
): { readonly paragraph: number; readonly from: number; readonly to: number } {
	let paragraph = 0

	while (paragraph + 2 < starts.length && (starts[paragraph + 1] ?? 0) <= range[0]) paragraph++

	const begin = starts[paragraph] ?? 0
	const length = (starts[paragraph + 1] ?? begin + 1) - begin - 1
	const marker = Math.max(0, (data.sourceTexts[paragraph] ?? "").length - length)

	return {
		paragraph,
		from: range[0] - begin <= 0 ? 0 : marker + range[0] - begin,
		to: range[1] - begin + 1 >= length ? Number.POSITIVE_INFINITY : marker + range[1] - begin + 1
	}
}

// The lines of a run (charRg offsets, inclusive) on its shape's text page: per line its extent; a run that reaches a
// line's start or end extends BAND_REACH past it, so neighbouring runs share every glyph exactly once.
export function runClips(
	layer: SlideLayer,
	starts: Int32Array,
	range: readonly [number, number],
	measure: TextMeasure | undefined
): RunClip[] {
	const page = layer.text

	if (page === undefined) return []

	const data = page.page
	const { paragraph, from, to } = runSpan(data, starts, range)
	const out: RunClip[] = []

	for (let line = 0; line < data.lineCount; line++) {
		const li = line * LINE_INTS

		if ((data.lineInts[li + LineInt.SOURCE] ?? -1) !== paragraph) continue

		const start = data.lineInts[li + LineInt.TEXT_START] ?? 0
		const end = data.lineInts[li + LineInt.TEXT_END] ?? 0

		if (to <= start || (from >= end && end > start)) continue

		const rtl = ((data.lineInts[li + LineInt.FLAGS] ?? 0) & LineFlag.RTL) !== 0
		const a = from <= start ? (rtl ? BAND_REACH : -BAND_REACH) : lineOffsetX(page, line, from, measure)
		const b = to >= end ? (rtl ? -BAND_REACH : BAND_REACH) : lineOffsetX(page, line, to, measure)

		out.push([line, Math.min(a, b), Math.max(a, b)])
	}

	return out
}

// What a run paints (slide px), its lines widened by their bleed and effects; without bleed, the glyph box.
function clipBounds(layer: SlideLayer, clips: readonly RunClip[], bleed: boolean): Box | undefined {
	const text = layer.text

	if (text === undefined) return undefined

	const standing = bleed ? objectLines(text.page) : undefined
	let effects = 0

	if (bleed) for (const list of text.textEffects) effects = Math.max(effects, effectReach(list))

	let box: Box | undefined

	for (const [line, x0, x1] of clips) {
		const ink = bleed ? lineInk(text, line) : undefined
		let content = ink?.box ?? lineBox(text.page, line)

		for (const k of standing === undefined ? [] : objectsAcross(text.page, standing, line, x0, x1))
			content = union(content, objectBox(text.page, k))

		const reach = ink === undefined ? 0 : Math.max(ink.height * TEXT_BLEED, effects)
		const a = Math.max(x0, content[0] - reach)
		const b = Math.min(x1, Math.max(content[2] + reach, ink?.mirrored?.[2] ?? Number.NEGATIVE_INFINITY))

		if (b <= a) continue

		box = union(
			box,
			transformRect(
				layer.textMatrix ?? layer.matrix,
				a,
				content[1] - reach,
				b,
				Math.max(content[3] + reach, ink?.mirrored?.[3] ?? Number.NEGATIVE_INFINITY)
			)
		)
	}

	return box
}

// Per layer of an index, its run's glyph box (EMU) where it is a run of text; NaN otherwise.
export function runBoxes(layers: LayerIndex, render: SlideRender, shapes: readonly ShapeNode[], measure?: TextMeasure): Float64Array {
	const out = new Float64Array(layers.shapes.length * 4).fill(Number.NaN)
	const starts = new Map<number, Int32Array | undefined>()

	layers.shapes.forEach((shape, k) => {
		const range = layers.ranges?.[k]

		if (range?.unit !== "char" || range.start < 0) return

		if (!starts.has(shape)) {
			const body = findShape(shapes, shape)?.shape.text

			starts.set(shape, body === undefined ? undefined : paragraphStarts(body))
		}

		const layer = textLayerOf(render, shape)
		const offsets = starts.get(shape)

		if (layer === undefined || offsets === undefined) return

		const box = clipBounds(layer, runClips(layer, offsets, [range.start, range.end], measure), false)

		if (box !== undefined)
			out.set([box[0] * EMU_PER_PX, box[1] * EMU_PER_PX, (box[2] - box[0]) * EMU_PER_PX, (box[3] - box[1]) * EMU_PER_PX], k * 4)
	})

	return out
}

// --- Geometry and colours ---

// The axis-aligned bounds of the rect (x0, y0)–(x1, y1) under `matrix`.
function transformRect(matrix: readonly number[], x0: number, y0: number, x1: number, y1: number): Box {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = matrix
	let minX = Number.POSITIVE_INFINITY
	let minY = Number.POSITIVE_INFINITY
	let maxX = Number.NEGATIVE_INFINITY
	let maxY = Number.NEGATIVE_INFINITY

	for (const [x, y] of [
		[x0, y0],
		[x1, y0],
		[x0, y1],
		[x1, y1]
	] as const) {
		const px = a * x + c * y + e
		const py = b * x + d * y + f

		minX = Math.min(minX, px)
		minY = Math.min(minY, py)
		maxX = Math.max(maxX, px)
		maxY = Math.max(maxY, py)
	}

	return [minX, minY, maxX, maxY]
}

function union(a: Box | undefined, b: Box): Box {
	return a === undefined ? b : [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])]
}

// The boxes (EMU) of the shapes `ids` as the slide renders them: a top-level shape's resolved box, a group child's
// drawn extent; flat id, x, y, cx, cy quintuples.
export function shapeGeometry(render: SlideRender, ids: Iterable<number>): Float64Array {
	const out: number[] = []

	for (const id of ids) {
		const own = render.layers.find(layer => layer.shape.slide === render.ref && layer.box?.id === id)

		if (own?.box !== undefined) {
			out.push(id, own.box.xfrm.x, own.box.xfrm.y, own.box.xfrm.cx, own.box.xfrm.cy)

			continue
		}

		let box: Box | undefined

		for (const layer of render.layers) {
			if (layer.shape.slide === render.ref && layer.shape.id === id)
				box = union(box, transformRect(layer.matrix, 0, 0, layer.drawing.width, layer.drawing.height))
		}

		if (box !== undefined)
			out.push(id, box[0] * EMU_PER_PX, box[1] * EMU_PER_PX, (box[2] - box[0]) * EMU_PER_PX, (box[3] - box[1]) * EMU_PER_PX)
	}

	return Float64Array.from(out)
}

function isColor(value: unknown): value is ColorModel {
	return typeof value === "object" && value !== null && "kind" in value && typeof value.kind === "string"
}

// Every colour value of the timing (animClr from/to/by, set to, anim values).
function timingColors(timing: TimingTree | undefined): ColorModel[] {
	const out: ColorModel[] = []

	forEachBehavior(timing, behavior => {
		switch (behavior.type) {
			case "animClr":
				for (const value of [behavior.from, behavior.to, behavior.by]) if (isColor(value)) out.push(value)
				break
			case "set":
				if (isColor(behavior.to)) out.push(behavior.to)
				break
			case "anim":
				for (const tav of behavior.tavLst) if (isColor(tav.val)) out.push(tav.val)
				break
			default:
				break
		}
	})

	return out
}

// One colour out of all it is given; NaN for none, for several, and once it was given a paint that is no colour.
class OneColor {
	value = Number.NaN
	private mixed = false

	add(color: Rgba | undefined): void {
		if (color === undefined || (!Number.isNaN(this.value) && this.value !== color)) this.mixed = true

		this.value = this.mixed ? Number.NaN : (color ?? Number.NaN)
	}
}

function solidColor(paint: Paint | undefined): Rgba | undefined {
	return paint?.kind === "solid" ? paint.color : undefined
}

function opaqueColor(paint: Paint | undefined): Rgba | undefined {
	const color = solidColor(paint)

	return color === undefined ? undefined : (color | 255) >>> 0
}

// The colours of what the show's fill and stroke animations paint over: a drawing's paths. Opaque: the page draws a
// path's transparency beside its colour (fill-opacity, stroke-opacity), and the animated colour leaves it there.
function drawingColors(drawing: DrawingData, fill: OneColor, stroke: OneColor): void {
	const { itemInts: ints, paints, strokes } = drawing

	for (let i = 0; i < drawing.itemCount * ITEM_INTS; i += ITEM_INTS) {
		const flags = ints[i + ItemInt.FLAGS] ?? 0

		if (ints[i + ItemInt.KIND] !== ItemKind.PATH || (flags & ItemFlag.HIDDEN) !== 0) continue

		const filled = ints[i + ItemInt.FILL] ?? -1
		const stroked = ints[i + ItemInt.STROKE] ?? -1

		// A path lightened or darkened (a cube's sides) is one of several tones.
		if (filled >= 0) fill.add((flags & ITEM_FILL_MODIFIER_MASK) === 0 ? opaqueColor(paints[filled]) : undefined)
		if (stroked >= 0) stroke.add(opaqueColor(paints[strokes[stroked]?.paint ?? -1]))
	}
}

// The colours of a text page's letters in `span` (all of it without one).
function textColors(text: TextPage, out: OneColor, span?: (source: number, start: number, end: number) => boolean): void {
	const data = text.page

	for (let line = 0; line < data.lineCount; line++) {
		const li = line * LINE_INTS
		const source = data.lineInts[li + LineInt.SOURCE] ?? -1
		const letters = data.sourceTexts[source] ?? ""
		const first = data.lineInts[li + LineInt.FIRST_FRAGMENT] ?? 0
		const end = first + (data.lineInts[li + LineInt.FRAGMENT_COUNT] ?? 0)

		for (let f = first * FRAGMENT_INTS; f < end * FRAGMENT_INTS; f += FRAGMENT_INTS) {
			if (((data.fragmentInts[f + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.TEXT) continue

			const start = data.fragmentInts[f + FragmentInt.TEXT_START] ?? 0
			const stop = data.fragmentInts[f + FragmentInt.TEXT_END] ?? 0

			if (span?.(source, start, stop) === false || letters.slice(start, stop).trim() === "") continue

			const style = text.styles[data.fragmentInts[f + FragmentInt.STYLE] ?? -1]

			out.add(
				style === undefined || style.color === ""
					? undefined
					: style.paint === undefined
						? rgba(style.color, style.alpha ?? 1)
						: solidColor(text.paints[style.paint])
			)
		}
	}
}

// TimegraphSource.paints: the colours the layers of the shapes a colour animation without a start names are drawn in, as
// the page paints them (a shape with what its group draws of it, a paragraph or run its own text).
export function layerPaints(
	timing: TimingTree | undefined,
	layers: LayerIndex,
	render: SlideRender,
	shapes: readonly ShapeNode[]
): Float64Array | undefined {
	const wanted = new Map<number, Set<ColorField>>()

	forEachBehavior(timing, behavior => {
		if (behavior.type !== "animClr" || behavior.from !== undefined) return

		const { target, attrNames } = behavior.common

		if (target.kind === "slide" || target.kind === "sound") return

		for (const field of colorFields(attributeEntry(attrNames[0] ?? ""), target.kind)) {
			const fields = wanted.get(target.shape)

			if (fields === undefined) wanted.set(target.shape, new Set([field]))
			else fields.add(field)
		}
	})

	if (wanted.size === 0) return undefined

	const whole = new Map<number, number>()
	const out = new Float64Array(layers.shapes.length * LAYER_PAINTS).fill(Number.NaN)

	layers.shapes.forEach((shape, k) => {
		if (layers.ranges?.[k] === undefined && !whole.has(shape)) whole.set(shape, k)
	})

	for (const [shape, fields] of wanted) {
		const own = whole.get(shape)

		if (own === undefined) continue

		const fill = new OneColor()
		const stroke = new OneColor()
		const text = new OneColor()

		for (const layer of render.layers) {
			if (layer.shape.slide !== render.ref || layer.effectsOnly === true) continue
			if ((whole.get(layer.shape.id) ?? whole.get(layer.box?.id ?? -1)) !== own) continue

			drawingColors(layer.drawing, fill, stroke)

			if (layer.text !== undefined) textColors(layer.text, text)
		}

		out.set(
			[
				fields.has("fill") ? fill.value : Number.NaN,
				fields.has("stroke") ? stroke.value : Number.NaN,
				fields.has("textColor") ? text.value : Number.NaN
			],
			own * LAYER_PAINTS
		)

		const page = fields.has("textColor") ? textLayerOf(render, shape)?.text : undefined
		const body = page === undefined ? undefined : findShape(shapes, shape)?.shape.text

		if (page === undefined || body === undefined) continue

		const starts = paragraphStarts(body)

		layers.shapes.forEach((other, k) => {
			const range = layers.ranges?.[k]

			// A shape's drawing without its text has none.
			if (other !== shape || range === undefined || range.start < 0) return

			const letters = new OneColor()
			const run = range.unit === "char" ? runSpan(page.page, starts, [range.start, range.end]) : undefined

			textColors(page, letters, (source, start, end) =>
				run === undefined
					? source >= range.start && source <= range.end
					: source === run.paragraph && end > run.from && start < run.to
			)
			out[k * LAYER_PAINTS + 2] = letters.value
		})
	}

	return out
}

// Per layer, the layer it moves with: a paragraph range its shape's whole layer, a shape the whole layer of its nearest
// ancestor the timing animates; -1 for none.
export function layerParents(layers: LayerIndex, shapes: readonly ShapeNode[]): Int32Array {
	const chains = ancestry(shapes)
	const whole = new Map<number, number>()
	const out = new Int32Array(layers.shapes.length).fill(-1)

	layers.shapes.forEach((shape, k) => {
		if (layers.ranges?.[k] === undefined && !whole.has(shape)) whole.set(shape, k)
	})
	layers.shapes.forEach((shape, k) => {
		const range = layers.ranges?.[k]

		if (range !== undefined) {
			out[k] = whole.get(shape) ?? -1

			// A run moves with the paragraph layer that holds it.
			const paragraph = layers.runs?.[k * RUN_INTS + RunInt.PARAGRAPH] ?? -1

			if (range.unit === "char" && paragraph >= 0) {
				layers.shapes.forEach((other, j) => {
					const held = layers.ranges?.[j]

					if (other === shape && held?.unit === "para" && held.start <= paragraph && paragraph <= held.end) out[k] = j
				})
			}

			return
		}

		const chain = chains.get(shape) ?? []

		for (let at = chain.length - 2; at >= 0; at--) {
			const parent = whole.get(chain[at] ?? -1)

			if (parent !== undefined) {
				out[k] = parent

				return
			}
		}
	})

	return out
}

// --- Transitions of pptx slides (the model reads them with the slide; these say which kinds the stage draws) ---

// The 21 ECMA-376 Part 1 §19.7 transitions the stage draws; any other (p14, p15) plays the file's mc:Fallback.
const ECMA_TRANSITIONS: ReadonlySet<string> = new Set([
	"blinds",
	"checker",
	"circle",
	"comb",
	"cover",
	"cut",
	"diamond",
	"dissolve",
	"fade",
	"newsflash",
	"plus",
	"pull",
	"push",
	"random",
	"randomBar",
	"split",
	"strips",
	"wedge",
	"wheel",
	"wipe",
	"zoom"
])
// Whether the stage draws a transition kind itself (others play their fallback): the ECMA ones and p14:flash (a
// fade through white, whose Fallback is a plain fade).
export function stageDraws(kind: string, namespace: Transition["namespace"]): boolean {
	return namespace === "p" ? ECMA_TRANSITIONS.has(kind) : namespace === "p14" && kind === "flash"
}

// --- Renders, kept for the timegraph and layers calls of a slide the page is about to show ---

interface HeldRender {
	readonly ref: SlideRef
	readonly key: string
	readonly render: SlideRender
}

// Renders kept per session (never sent: a sent render's arrays are transferred).
const KEPT_RENDERS = 2
const renders = new WeakMap<EngineSession, HeldRender[]>()

// The WebGL transitions the deck's slides use, on each call (a transition set in the session counts): parsed slides
// from their model, the others' parts each scanned once per session.
const scannedKinds = new WeakMap<EngineSession, Map<SlideRef, readonly string[]>>()

function transitionKinds(context: CallContext): Promise<readonly string[]> | undefined {
	const session = context.session
	const deck = session.deck
	const pptx = pptxParts(deck)

	if (pptx === undefined) return undefined

	let scanned = scannedKinds.get(session)

	if (scanned === undefined) {
		scanned = new Map()
		scannedKinds.set(session, scanned)
	}

	return deckWebglTransitions(pptx, deck.slides, context.slicing, deck.nodes, scanned).catch(() => [])
}

// Whether a slide of the deck is entered with morph: the scanned kinds where the deck has them (parsed slides'
// transitions included), else a parsed slide's transition (a deck the worker does not scan morphs only by an edit,
// which parses the slide).
function deckMorphs(nodes: ReadonlyMap<SlideRef, SlideNode>, kinds: readonly string[] | undefined): boolean {
	if (kinds !== undefined) return kinds.includes("morph")

	for (const node of nodes.values()) if (node.transition?.kind === "morph") return true

	return false
}

async function slideRender(context: CallContext, ref: SlideRef): Promise<{ readonly node: SlideNode; readonly render: SlideRender }> {
	const session = context.session
	const parts = viewParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "show")
	if (!session.deck.slides.includes(ref)) throw new PresentationError("notFound", "slide")

	const parsed = await parsedForStamp(parts, ref, context.slicing)

	// A show reaches slides the editor never rendered: their deflated media start preparing here.
	prepareSlideMedia(session, ref)

	const held = renders.get(session)
	const key = (node: SlideNode): string => `${String(session.deck.revision)}:${thumbStampOf(session.deck, node)}`
	const before = key(parsed)
	const found = held?.find(entry => entry.ref === ref && entry.key === before)

	if (found !== undefined) return { node: parsed, render: found.render }

	const render = await renderSlideFor(context, ref)
	const node = session.deck.nodes.get(ref) ?? parsed

	// The slide or what it is drawn on was edited while it was rendered: it may show it before the edit, and is not kept.
	if (key(node) !== before) return { node, render }

	if (held === undefined) session.onClose(() => renders.delete(session))

	renders.set(session, [{ ref, key: before, render }, ...(held ?? []).filter(entry => entry.ref !== ref)].slice(0, KEPT_RENDERS))

	return { node, render }
}

// --- timegraph ---

const THEMELESS: ReadonlyMap<string, string> = new Map(Object.entries(DEFAULT_THEME_COLORS))

// A colour value of a timing as the show plays it. Without a theme (an ODP deck has none) a slot is our own theme's, as
// the ODF writer has it.
export function timingColor(color: ColorModel, context: ColorContext): Rgba | undefined {
	const slot = context.theme === undefined && color.kind === "scheme" ? themeSlot(color.slot, context.clrMap) : undefined
	const own = THEMELESS.get(slot ?? "")
	const resolved = resolveColor(
		own === undefined ? color : { kind: "srgb", rgb: own, ...(color.mods === undefined ? {} : { mods: color.mods }) },
		context
	)

	return resolved === undefined ? undefined : toRgba(resolved)
}

async function timegraph(context: CallContext, ref: SlideRef): Promise<CompiledTimegraph> {
	const session = context.session
	const parts = viewParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "show")

	const { node, render } = await slideRender(context, ref)
	const timing = node.timing
	const runs = planRuns(timing, node.shapes)
	const index = showLayerIndex(timing, runs)
	// A run's own box: by-letter formulas (#ppt_x, #ppt_w) and scale or spin centres are the letter's.
	const layers = runs.length === 0 ? index : { ...index, boxes: runBoxes(index, render, node.shapes, canvasMeasure()) }
	const theme = themeOf(session.deck.nodes, node)
	const colorContext = {
		theme: theme === undefined ? undefined : parts.theme(theme.part),
		clrMap: effectiveClrMap(session.deck.nodes, node)
	}
	const colors = new Map<string, Rgba>()

	for (const color of timingColors(timing)) {
		const key = JSON.stringify(color)

		if (colors.has(key)) continue

		const resolved = timingColor(color, colorContext)

		if (resolved !== undefined) colors.set(key, resolved)
	}

	const authored = node.transition
	const pptx = pptxParts(session.deck)
	const document = pptx === undefined ? undefined : parts.document(node.part)
	const fallback =
		authored === undefined || document === undefined || pptx === undefined ? undefined : fileFallback(authored, document, pptx.epoch)
	const transition = authored === undefined ? undefined : playableTransition(authored, stageDraws, fallback)
	const paints = layerPaints(timing, layers, render, node.shapes)
	const kinds = await transitionKinds(context)
	// Any slide's morph may start from this one (a show can go to any slide), so the objects are described whenever
	// the deck morphs anywhere, and never otherwise.
	const morph = deckMorphs(session.deck.nodes, kinds)
		? morphShapes(node.shapes, render, document === undefined || pptx === undefined ? undefined : pptxGeometry(document, pptx.epoch))
		: undefined
	const source: TimegraphSource = {
		timing,
		layers,
		parents: layerParents(layers, node.shapes),
		slideSize: { cx: session.deck.size.cx, cy: session.deck.size.cy },
		geometry: shapeGeometry(render, new Set(layers.shapes)),
		colors: [...colors],
		...(paints === undefined ? {} : { paints }),
		...(transition === undefined ? {} : { transition }),
		...(authored === undefined || authored === transition ? {} : { authored }),
		...(morph === undefined ? {} : { morph }),
		...(kinds === undefined ? {} : { transitionKinds: kinds })
	}
	// Compiled here once so a hostile tree is refused before the page plays it.
	const graph = compileSource(ref, source, parts.budgets.timing)

	return { slide: graph.slide, mainSteps: graph.mainSteps, interactive: graph.interactive, tracks: graph.tracks, source }
}

// --- layers ---

// One thing painted into an output layer: a render layer whole, or its text alone.
export interface LayerPiece {
	readonly layer: SlideLayer
	// Only the layer's text paints (paragraphPages: the paragraphs of this piece).
	readonly textOnly?: true
	// A run's lines, each painted alone and clipped to the run's extent across it.
	readonly clips?: readonly RunClip[]
	// Only what the layer's effects cast from its text paints, not the text.
	readonly castOnly?: true
}

export interface PlannedLayer {
	readonly shape: number
	readonly range?: Range
	// ShowLayer.untinted.
	readonly untinted?: true
	// Paints the slide's background first (the first static run).
	readonly background: boolean
	readonly pieces: LayerPiece[]
	// Slide px: x0, y0, x1, y1.
	bounds: Box
	// A run's glyph box (slide px), the same whatever its effects reach.
	frame?: Box
}

// Per shape id, its ancestors' ids then its own (outermost first).
function ancestry(shapes: readonly ShapeNode[]): Map<number, number[]> {
	const out = new Map<number, number[]>()
	const stack: { shape: ShapeNode; chain: readonly number[] }[] = shapes.map(shape => ({ shape, chain: [] }))

	for (let item = stack.pop(); item !== undefined; item = stack.pop()) {
		const chain = [...item.chain, item.shape.id]

		out.set(item.shape.id, chain)

		for (const child of item.shape.children ?? []) stack.push({ shape: child, chain })
	}

	return out
}

// Lines [from, to) of a text page as a page of their own: their decorations with them, every index as it was.
function linesOf(text: TextPage, from: number, to: number): TextPage {
	const data = text.page

	return {
		...text,
		page: {
			...data,
			lineCount: to - from,
			lineFloats: data.lineFloats.subarray(from * LINE_FLOATS, to * LINE_FLOATS),
			lineInts: data.lineInts.subarray(from * LINE_INTS, to * LINE_INTS),
			decorationCount: to < data.lineCount ? (data.lineInts[to * LINE_INTS + LineInt.FIRST_DECORATION] ?? 0) : data.decorationCount
		}
	}
}

// The objects `kept` (picture bullets, equations; indices) of a text page.
function objectsOf(page: TextPage["page"], kept: readonly number[]): Partial<TextPage["page"]> {
	if (page.objectCount === 0) return {}

	return {
		objectCount: kept.length,
		objectFloats: Float32Array.from(kept.flatMap(k => [...page.objectFloats.subarray(k * OBJECT_FLOATS, (k + 1) * OBJECT_FLOATS)])),
		objectInts: Int32Array.from(kept.flatMap(k => [...page.objectInts.subarray(k * OBJECT_INTS, (k + 1) * OBJECT_INTS)])),
		objectKinds: Uint8Array.from(kept, k => page.objectKinds[k] ?? 0)
	}
}

// The shapes with a behaviour that changes their text's colour.
function recoloured(timing: TimingTree | undefined): Set<number> {
	const out = new Set<number>()

	forEachBehavior(timing, behavior => {
		if (isMediaBehavior(behavior)) return

		const { target, attrNames } = behavior.common

		if (
			(target.kind === "shape" || target.kind === "text") &&
			attrNames.some(name => colorFields(attributeEntry(name), target.kind).includes("textColor"))
		)
			out.add(target.shape)
	})

	return out
}

// A text piece of a shape whose text colour animates, cut into what the colour is not put on (the shadow and glow it
// casts, its picture bullets) and its glyphs and equations, each part with its own mirror image; undefined when it has
// nothing of the former.
function untintedParts(piece: LayerPiece): { readonly under: readonly LayerPiece[]; readonly glyphs: LayerPiece } | undefined {
	const { layer } = piece
	const text = layer.text

	if (text === undefined) return undefined

	const page = text.page
	const effects = layer.effectsOnText === true ? (layer.effects ?? []) : []
	const casts = effects.filter(effect => effect.kind === "outerShadow" || effect.kind === "glow")
	const mirrors = effects.filter(effect => effect.kind === "reflection")
	const standing = objectLines(page)
	const pictures: number[] = []
	const equations: number[] = []

	for (let k = 0; k < page.objectCount; k++) (page.objectKinds[k] === MATH_OBJECT ? equations : pictures).push(k)

	const bulleted =
		piece.clips === undefined || standing === undefined
			? pictures.length > 0
			: piece.clips.some(([line, x0, x1]) =>
					objectsAcross(page, standing, line, x0, x1).some(k => page.objectKinds[k] !== MATH_OBJECT)
				)

	if (casts.length === 0 && !bulleted) return undefined

	const part = (changed: Partial<TextPage["page"]>): LayerPiece => ({
		...piece,
		layer: { ...layer, effects: mirrors, text: { ...text, page: { ...page, ...changed } } }
	})

	return {
		under: [
			...(casts.length > 0 ? [{ ...piece, layer: { ...layer, effects: casts }, castOnly: true as const }] : []),
			...(bulleted ? [part({ ...objectsOf(page, pictures), ...withoutFragments(page) })] : [])
		],
		glyphs: part(objectsOf(page, equations))
	}
}

// A text page's lines with nothing written on them.
function withoutFragments(page: TextPage["page"]): Partial<TextPage["page"]> {
	const lineInts = page.lineInts.slice()

	for (let line = 0; line < page.lineCount; line++) {
		lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] = 0
		lineInts[line * LINE_INTS + LineInt.FIRST_DECORATION] = 0
	}

	return { lineInts, decorationCount: 0 }
}

// The line each object of a text page stands on: an equation its own fragment's (they come in the lines' order), a picture
// bullet its paragraph's first; undefined for a page without any.
function objectLines(page: TextPage["page"]): Int32Array | undefined {
	if (page.objectCount === 0) return undefined

	const out = new Int32Array(page.objectCount).fill(-1)
	const first = new Map<number, number>()
	let math = 0

	for (let line = 0; line < page.lineCount; line++) {
		const source = page.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? -1
		const from = page.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
		const to = from + (page.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0)

		if (!first.has(source)) first.set(source, line)

		for (let k = from; k < to; k++) {
			if (((page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & FRAGMENT_KIND_MASK) !== FragmentKind.OBJECT) continue

			while (math < page.objectCount && page.objectKinds[math] !== MATH_OBJECT) math++

			if (math < page.objectCount) out[math++] = line
		}
	}

	for (let k = 0; k < page.objectCount; k++) {
		if (page.objectKinds[k] !== MATH_OBJECT) out[k] = first.get(page.objectInts[k * OBJECT_INTS + ObjectInt.SOURCE] ?? -1) ?? -1
	}

	return out
}

function objectBox(page: TextPage["page"], k: number): Box {
	const [x = 0, y = 0, width = 0, height = 0] = page.objectFloats.subarray(k * OBJECT_FLOATS, (k + 1) * OBJECT_FLOATS)

	return [x, y, x + width, y + height]
}

// The objects of a line (`standing`: objectLines) whose middle lies between x0 and x1: each in one run of the line.
function objectsAcross(page: TextPage["page"], standing: Int32Array, line: number, x0: number, x1: number): number[] {
	const out: number[] = []

	standing.forEach((at, k) => {
		const [left, , right] = objectBox(page, k)
		const middle = (left + right) / 2

		if (at === line && middle >= x0 && middle < x1) out.push(k)
	})

	return out
}

// The text of the paragraphs `wanted` as pages of their own, one per run of neighbouring ones; none for a run that
// paints nothing (empty lines, and the spaces ending a paragraph). Each paints whole wherever its lines stand: in
// several columns, or in the columns of stacked text, which may stand among another paragraph's.
export function paragraphPages(text: TextPage, wanted: (paragraph: number) => boolean): TextPage[] {
	const page = text.page
	const out: TextPage[] = []
	const sourceOf = (line: number): number => page.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0
	const paints = (line: number): boolean =>
		(page.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0) > 0 &&
		((page.lineInts[line * LINE_INTS + LineInt.FLAGS] ?? 0) & LineFlag.HANGING) === 0

	for (let line = 0; line < page.lineCount; line++) {
		if (!wanted(sourceOf(line))) continue

		const from = line
		let painted = false

		for (; line < page.lineCount && wanted(sourceOf(line)); line++) painted ||= paints(line)

		if (!painted) continue

		const lines = linesOf(text, from, line)
		const first = sourceOf(from)
		const last = sourceOf(line - 1)
		const kept: number[] = []

		for (let k = 0; k < page.objectCount; k++) {
			const paragraph = page.objectInts[k * OBJECT_INTS + ObjectInt.SOURCE] ?? -1

			if (paragraph >= first && paragraph <= last) kept.push(k)
		}

		out.push({ ...lines, page: { ...lines.page, ...objectsOf(page, kept) } })
	}

	return out
}

function effectReach(effects: RenderEffects | undefined): number {
	let reach = 0

	for (const effect of effects ?? []) {
		if (effect.kind === "outerShadow") reach = Math.max(reach, Math.abs(effect.dx) + Math.abs(effect.dy) + 2 * effect.blur)
		else if (effect.kind === "glow" || effect.kind === "blur") reach = Math.max(reach, 2 * effect.radius)
	}

	return reach
}

// How far below its box a text's reflection reaches (`height`: its style's ascent and descent), as the canvas painter
// draws it; 0 for none.
function reflectionReach(effects: RenderEffects | undefined, height: number): number {
	const effect = effects?.find(candidate => candidate.kind === "reflection")

	if (effect === undefined) return 0

	const endPos = clamp(effect.endPos, 0, 1, 0)

	return clamp(effect.startAlpha, 0, 1, 0) === 0 || endPos === 0 ? 0 : clamp(effect.distance, 0, MAX_COORD, 0) + endPos * height
}

// A line's own box (text px).
function lineBox(page: TextPage["page"], line: number): Box {
	const lf = line * LINE_FLOATS
	const x = page.lineFloats[lf + LineFloat.X] ?? 0
	const top = page.lineFloats[lf + LineFloat.TOP] ?? 0

	return [x, top, x + (page.lineFloats[lf + LineFloat.WIDTH] ?? 0), top + (page.lineFloats[lf + LineFloat.HEIGHT] ?? 0)]
}

// What a line paints (text px).
interface LineInk {
	// Its box with its glyphs, which stand out of lines set closer than their size.
	readonly box: Box
	// The tallest of the line and its glyphs.
	readonly height: number
	// Where its glyphs' reflections land, with the glyphs.
	readonly mirrored: Box | undefined
}

function lineInk(text: TextPage, line: number): LineInk {
	const page = text.page
	const baseline = page.lineFloats[line * LINE_FLOATS + LineFloat.BASELINE] ?? 0
	const first = page.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
	const end = first + (page.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0)
	let box = lineBox(page, line)
	let height = box[3] - box[1]
	let mirrored: Box | undefined

	for (let k = first; k < end; k++) {
		const style = text.styles[page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.STYLE] ?? -1]
		const ascent = style?.ascent ?? 0
		const descent = style?.descent ?? 0
		const left = page.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.X] ?? 0
		const right = left + (page.fragmentFloats[k * FRAGMENT_FLOATS + FragmentFloat.WIDTH] ?? 0)
		const y = baseline - (style?.shift ?? 0)
		const below = reflectionReach(text.textEffects[style?.effects ?? -1], ascent + descent)

		box = union(box, [left, y - ascent, right, y + descent])
		height = Math.max(height, ascent + descent)

		if (below === 0) continue

		// An upright cluster of sideways text is drawn turned counter-clockwise: below it is to its right.
		mirrored = union(
			mirrored,
			((page.fragmentInts[k * FRAGMENT_INTS + FragmentInt.INFO] ?? 0) & FragmentFlag.UPRIGHT) === 0
				? [left, y - ascent, right, y + descent + below]
				: [left, y - ascent, (left + right + ascent + descent) / 2 + below, y + descent]
		)
	}

	return { box, height, mirrored }
}

// What a layer's text paints (slide px): its lines, their glyphs and objects, with the text box unless `linesOnly`, widened by
// their bleed and effects.
function textBounds(layer: SlideLayer, linesOnly: boolean): Box | undefined {
	const text = layer.text

	if (text === undefined) return undefined

	const page = text.page
	let box: Box | undefined = linesOnly ? undefined : [0, 0, page.width, page.height]
	let height = 0
	let mirrored: Box | undefined

	for (let line = 0; line < page.lineCount; line++) {
		const ink = lineInk(text, line)

		box = union(box, ink.box)
		height = Math.max(height, ink.height)

		if (ink.mirrored !== undefined) mirrored = union(mirrored, ink.mirrored)
	}

	// Equations stand out of their lines too.
	for (let k = 0; k < page.objectCount; k++) box = union(box, objectBox(page, k))

	if (box === undefined) return undefined

	let reach = height * TEXT_BLEED

	for (const effects of text.textEffects) reach = Math.max(reach, effectReach(effects))

	return transformRect(
		layer.textMatrix ?? layer.matrix,
		...union(mirrored, [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach])
	)
}

// What a drawing paints (drawing px): its frame, and every item's extent past it (a callout's pointer, a line's
// arrowhead): a path's extrema widened by half its stroke, an image's or text's local box, each under its matrix, and
// the shadows they cast.
export function drawingExtent(drawing: DrawingData): Box {
	let box: Box = [0, 0, drawing.width, drawing.height]
	const count = Math.min(drawing.itemCount, Math.floor(drawing.itemInts.length / ITEM_INTS))

	for (let item = 0; item < count; item++) {
		const f = item * ITEM_FLOATS
		const i = item * ITEM_INTS
		const m = drawing.itemFloats.subarray(f, f + 6)
		const [a = 1, b = 0, c = 0, d = 1, e = 0, ff = 0] = m
		let x0 = Number.POSITIVE_INFINITY
		let y0 = Number.POSITIVE_INFINITY
		let x1 = Number.NEGATIVE_INFINITY
		let y1 = Number.NEGATIVE_INFINITY
		const add = (x: number, y: number): void => {
			const tx = a * x + c * y + e
			const ty = b * x + d * y + ff

			x0 = Math.min(x0, tx)
			y0 = Math.min(y0, ty)
			x1 = Math.max(x1, tx)
			y1 = Math.max(y1, ty)
		}
		const commands = drawing.itemInts[i + ItemInt.COMMAND_COUNT] ?? 0

		if ((drawing.itemInts[i + ItemInt.KIND] ?? 0) === ItemKind.PATH && commands > 0) {
			measurePath(
				drawing.commands,
				drawing.coords,
				drawing.itemInts[i + ItemInt.FIRST_COMMAND] ?? 0,
				commands,
				drawing.itemInts[i + ItemInt.FIRST_COORD] ?? 0,
				add
			)
		} else {
			const x = drawing.itemFloats[f + ItemFloat.X] ?? 0
			const y = drawing.itemFloats[f + ItemFloat.Y] ?? 0
			const w = drawing.itemFloats[f + ItemFloat.WIDTH] ?? 0
			const h = drawing.itemFloats[f + ItemFloat.HEIGHT] ?? 0

			add(x, y)
			add(x + w, y + h)
			add(x + w, y)
			add(x, y + h)
		}

		if (x0 > x1) continue

		const stroke = drawing.strokes[drawing.itemInts[i + ItemInt.STROKE] ?? -1]
		const half = stroke === undefined ? 0 : (stroke.width / 2) * Math.max(Math.hypot(a, b), Math.hypot(c, d))

		const painted: Box = [x0 - half, y0 - half, x1 + half, y1 + half]
		const shadow = drawing.shadows[drawing.itemInts[i + ItemInt.SHADOW] ?? -1]

		box = union(box, painted)

		if (shadow !== undefined) box = union(box, shadowExtent(shadow, painted, [a, b, c, d, e, ff]))
	}

	return box
}

// Where an item (`painted`, drawing px; its matrix `m`) casts a shadow.
function shadowExtent(shadow: DrawingData["shadows"][number], painted: Box, m: Matrix): Box {
	const inverse = shadow.matrix === undefined ? null : invert(m)
	// A scaled or skewed one: through its transform of the item's local space.
	const [x0, y0, x1, y1] =
		shadow.matrix === undefined || inverse === null ? painted : transformRect(multiply(multiply(m, shadow.matrix), inverse), ...painted)
	const blur = 2 * shadow.blur

	return [x0 + shadow.dx - blur, y0 + shadow.dy - blur, x1 + shadow.dx + blur, y1 + shadow.dy + blur]
}

// `box` (slide px) with where a layer's own effects land, cast from what paints in it.
function effectsBounds(layer: SlideLayer, box: Box): Box {
	const reach = effectReach(layer.effects)
	const out: Box = [box[0] - reach, box[1] - reach, box[2] + reach, box[3] + reach]
	const reflection = layer.effects?.find(effect => effect.kind === "reflection")

	return reflection === undefined || reflectionAlpha(reflection) === 0
		? out
		: union(out, transformRect(reflectionMatrix(layer, reflection.distance), ...out))
}

function pieceBounds(piece: LayerPiece): Box | undefined {
	const layer = piece.layer
	const text = piece.clips === undefined ? textBounds(layer, piece.textOnly === true) : clipBounds(layer, piece.clips, true)

	if (piece.textOnly === true || piece.clips !== undefined)
		return text === undefined || layer.effectsOnText !== true ? text : effectsBounds(layer, text)

	const [dx0, dy0, dx1, dy1] = drawingExtent(layer.drawing)
	const drawn = transformRect(layer.matrix, dx0, dy0, dx1, dy1)
	// The outer effects of elements nested in the drawing (a grouped shape's glow or reflection) reach past it, and
	// the layer's own effects are cast from them too, and from its text where they are drawn on it.
	const nested = elementEffectsBounds(layer.drawing)
	const content =
		nested === undefined
			? drawn
			: union(drawn, transformRect(layer.matrix, nested.x, nested.y, nested.x + nested.width, nested.y + nested.height))

	if (text === undefined) return effectsBounds(layer, content)

	return layer.effectsOnText === true ? effectsBounds(layer, union(content, text)) : union(effectsBounds(layer, content), text)
}

// Whether a slide entered with `own` or left with `next` (the next slide's transition) is drawn with its backdrop
// apart: the transitions that move only the content (MS-PPTX: p14:prism with isContent, §2.3.3.20 and Figure 13;
// p14:window, ferris, conveyor, flythrough and pan, Figures 21, 3, 1, 6 and 10).
export function backdropWanted(own: Transition | undefined, next: Transition | undefined): boolean {
	const contentOnly = (transition: Transition | undefined): boolean =>
		transition?.namespace === "p14" &&
		(CONTENT_ONLY.has(transition.kind) || (transition.kind === "prism" && transitionOption(transition, "isContent") === true))

	return contentOnly(own) || contentOnly(next)
}

// The output layers of a render for a plan, in z-order: static runs (shape -1, the first with the background) and the
// planned shapes' layers, each with its bounds (slide px, kept within one slide size around the slide). With
// `backdrop`, the background and the master and layout art before the slide's own shapes are a layer of their own
// (shape -2) under the first static run. A text range of a shape in `recoloured` has what its colour is not put on in a
// layer of its own under its glyphs.
export function planShowLayers(
	render: SlideRender,
	node: SlideNode,
	plan: LayerPlan,
	slide: { readonly w: number; readonly h: number },
	measure?: TextMeasure,
	options: { readonly backdrop?: boolean; readonly recoloured?: ReadonlySet<number> } = {}
): PlannedLayer[] {
	const planned = new Set(plan.shapes)
	const rangesOf = new Map<number, readonly Range[]>()

	plan.shapes.forEach((shape, k) => {
		const ranges = plan.ranges?.[k]

		if (ranges !== undefined && ranges.length > 0) rangesOf.set(shape, ranges)
	})

	const chains = ancestry(node.shapes)
	const out: PlannedLayer[] = [
		{ shape: options.backdrop === true ? BACKDROP_LAYER : STATIC_LAYER, background: true, pieces: [], bounds: [0, 0, 0, 0] }
	]
	// Master and layout art reach the backdrop until the slide's own first shape.
	let backdrop = options.backdrop === true
	const output = (shape: number, range: Range | undefined, untinted = false): PlannedLayer => {
		const last = out[out.length - 1]

		if (
			last !== undefined &&
			last.shape === shape &&
			(last.untinted === true) === untinted &&
			last.range?.target === range?.target &&
			last.range?.range[0] === range?.range[0] &&
			last.range?.range[1] === range?.range[1]
		)
			return last

		const made: PlannedLayer = {
			shape,
			...(range === undefined ? {} : { range }),
			...(untinted ? { untinted } : {}),
			background: false,
			pieces: [],
			bounds: [0, 0, 0, 0]
		}

		out.push(made)

		return made
	}
	// The text of a range built on its own.
	const outputText = (shape: number, range: Range, pieces: readonly LayerPiece[]): void => {
		const cut = pieces.map(piece => (options.recoloured?.has(shape) === true ? untintedParts(piece) : undefined))
		const under = cut.flatMap(parts => parts?.under ?? [])

		if (under.length > 0) output(shape, range, true).pieces.push(...under)
		if (pieces.length > 0) output(shape, range).pieces.push(...pieces.map((piece, k) => cut[k]?.glyphs ?? piece))
	}

	for (const layer of render.layers) {
		if (backdrop && layer.shape.slide !== render.ref) {
			out[0]?.pieces.push({ layer })

			continue
		}

		backdrop = false

		const chain =
			layer.shape.slide === render.ref ? (chains.get(layer.shape.id) ?? [layer.box?.id ?? layer.shape.id, layer.shape.id]) : []
		let owner = STATIC_LAYER

		// The innermost planned shape the layer is part of.
		for (const id of chain) if (planned.has(id)) owner = id

		const ranges = owner === layer.shape.id && layer.text !== undefined ? rangesOf.get(owner) : undefined

		if (ranges === undefined) {
			output(owner, undefined).pieces.push({ layer })

			continue
		}

		const paragraphs = ranges.filter(range => range.target === "para")
		const runs = ranges.filter(range => range.target === "char" && range.range[0] >= 0)
		const drawingRun = ranges.find(range => range.target === "char" && range.range[0] < 0)
		const body = runs.length === 0 ? undefined : findShape(node.shapes, owner)?.shape.text
		const starts = body === undefined ? undefined : paragraphStarts(body)
		// Paragraphs laid out as runs: their text paints only in the runs.
		const split = new Set<number>()

		if (starts !== undefined) {
			for (const { range } of runs) {
				let paragraph = 0

				while (paragraph + 2 < starts.length && (starts[paragraph + 1] ?? 0) <= range[0]) paragraph++

				split.add(paragraph)
			}
		}

		const covered = (paragraph: number): boolean =>
			split.has(paragraph) || paragraphs.some(({ range }) => paragraph >= range[0] && paragraph <= range[1])
		const { text, ...untexted } = layer
		// Effects drawn on the text go with it.
		const drawing: SlideLayer = layer.effectsOnText === true ? { ...untexted, effects: [] } : untexted
		// The text of the paragraphs `wanted`, each run of them a piece.
		const textOf = (wanted: (paragraph: number) => boolean): LayerPiece[] =>
			text === undefined ? [] : paragraphPages(text, wanted).map(page => ({ layer: { ...layer, text: page }, textOnly: true }))

		// The drawing under every text layer of its shape.
		if (drawingRun !== undefined) output(owner, drawingRun).pieces.push({ layer: drawing })

		const whole = output(owner, undefined)

		if (drawingRun === undefined) whole.pieces.push({ layer: drawing })

		whole.pieces.push(...textOf(paragraph => !covered(paragraph)))

		for (const range of paragraphs)
			outputText(
				owner,
				range,
				textOf(paragraph => paragraph >= range.range[0] && paragraph <= range.range[1] && !split.has(paragraph))
			)

		if (starts === undefined) continue

		for (const range of runs) {
			const clips = runClips(layer, starts, range.range, measure)

			if (clips.length > 0) outputText(owner, range, [{ layer, clips }])
		}
	}

	const reachX = slide.w * REACH
	const reachY = slide.h * REACH

	for (const layer of out) {
		let box: Box | undefined = layer.background ? [0, 0, slide.w, slide.h] : undefined

		for (const piece of layer.pieces) {
			const bounds = pieceBounds(piece)

			if (bounds !== undefined) box = union(box, bounds)

			const glyphs = piece.clips === undefined ? undefined : clipBounds(piece.layer, piece.clips, false)

			if (glyphs !== undefined) layer.frame = union(layer.frame, glyphs)
		}

		const [x0, y0, x1, y1] = box ?? [0, 0, 0, 0]

		layer.bounds = [
			Math.floor(Math.max(-reachX, x0)),
			Math.floor(Math.max(-reachY, y0)),
			Math.ceil(Math.min(slide.w + reachX, x1)),
			Math.ceil(Math.min(slide.h + reachY, y1))
		]
	}

	return out
}

// The device px per slide px each layer is drawn at: `scale`, lowered for all when their bitmaps would pass the byte
// budget, and for one whose side would pass the canvas limit.
export function layerScales(layers: readonly PlannedLayer[], scale: number, budget: number = SHOW_LAYER_BYTES): number[] {
	let bytes = 0

	for (const layer of layers)
		bytes += Math.max(0, layer.bounds[2] - layer.bounds[0]) * Math.max(0, layer.bounds[3] - layer.bounds[1]) * scale * scale * 4

	const shared = bytes > budget ? scale * Math.sqrt(budget / bytes) : scale

	return layers.map(layer =>
		Math.min(shared, MAX_CANVAS_SIDE / Math.max(layer.bounds[2] - layer.bounds[0], layer.bounds[3] - layer.bounds[1], 1))
	)
}

const EMPTY = drawingDataOf(new DrawingList())

type LayerImages = Parameters<typeof paintSlideCanvas>[3]

function paintLayer(
	ctx: Parameters<typeof paintSlideCanvas>[0],
	render: SlideRender,
	layer: PlannedLayer,
	scale: number,
	images: LayerImages,
	// Where in the canvas the layer's top left goes (device px; an atlas page's slot).
	at: { readonly x: number; readonly y: number } = { x: 0, y: 0 }
): void {
	const origin = { x: layer.bounds[0] - at.x / scale, y: layer.bounds[1] - at.y / scale }
	const base = [scale, 0, 0, scale, -origin.x * scale, -origin.y * scale]
	// Nothing painted, of the slide's size (what a layer's effects are cast from is drawn off it).
	const blank = { ...EMPTY, width: render.background.width, height: render.background.height }

	if (layer.background) paintSlideCanvas(ctx, { ...render, layers: [] }, scale, images, origin)

	for (const { layer: own, textOnly, clips, castOnly } of layer.pieces) {
		const effects = own.effectsOnText === true ? (own.effects ?? []) : []

		if (clips !== undefined) {
			if (effects.length > 0) paintRunEffects(ctx, own, clips, effects, scale, base, layer.bounds, awayFrom(blank), images)
			if (castOnly !== true) paintRun(ctx, own, clips, base, images)
		} else if (textOnly === true) {
			if (effects.length > 0)
				paintLayerEffects(ctx, own, effects, scale, awayFrom(blank), extra =>
					paintLayerText(ctx, own, multiply(base, extra), images)
				)

			if (castOnly !== true) paintLayerText(ctx, own, base, images)
		} else paintSlideCanvas(ctx, { ...render, background: blank, layers: [own] }, scale, images, origin)
	}
}

// A run under `base` (slide px → device px): each of its lines painted alone (a page of that one line, its decorations
// and objects only), clipped to the run's extent across it.
function paintRun(
	ctx: Parameters<typeof paintSlideCanvas>[0],
	layer: SlideLayer,
	clips: readonly RunClip[],
	base: readonly number[],
	images: LayerImages
): void {
	const text = layer.text

	if (text === undefined) return

	const standing = objectLines(text.page)
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = multiply(base, layer.textMatrix ?? layer.matrix)

	for (const [line, x0, x1] of clips) {
		const alone = linesOf(text, line, line + 1)
		const objects = standing === undefined ? {} : objectsOf(text.page, objectsAcross(text.page, standing, line, x0, x1))

		ctx.save()
		ctx.setTransform(a, b, c, d, e, f)
		ctx.beginPath()
		ctx.rect(x0, -LINE_REACH, x1 - x0, 2 * LINE_REACH)
		ctx.clip()
		paintLayerText(ctx, { ...layer, text: { ...alone, page: { ...alone.page, ...objects } } }, base, images)
		ctx.restore()
	}
}

// The effects its shape draws on a run's text, cast from the run drawn apart on a canvas of its layer's `bounds`: under
// the run's clip a shadow would be cut, and the line's other letters would cast theirs into it.
function paintRunEffects(
	ctx: Parameters<typeof paintSlideCanvas>[0],
	layer: SlideLayer,
	clips: readonly RunClip[],
	effects: RenderEffects,
	scale: number,
	base: readonly number[],
	[x, y, right, bottom]: Box,
	away: number,
	images: LayerImages
): void {
	const width = Math.max(1, Math.ceil((right - x) * scale))
	const height = Math.max(1, Math.ceil((bottom - y) * scale))
	const surface = images.surface?.(width, height)

	if (surface === undefined) return

	paintRun(surface.context, layer, clips, [scale, 0, 0, scale, -x * scale, -y * scale], images)
	paintLayerEffects(ctx, layer, effects, scale, away, extra => {
		const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = multiply(base, multiply(extra, [1, 0, 0, 1, x, y]))

		ctx.setTransform(a, b, c, d, e, f)
		ctx.drawImage(surface.canvas, 0, 0, width / scale, height / scale)
	})
}

// The transition of the slide shown after `ref` in deck order (hidden slides skipped): the one it is left with in a
// show that runs on.
async function nextTransition(
	context: CallContext,
	parts: NonNullable<ReturnType<typeof viewParts>>,
	ref: SlideRef
): Promise<Transition | undefined> {
	const deck = context.session.deck
	const slides = deck.slides

	for (let k = slides.indexOf(ref) + 1; k > 0 && k < slides.length; k++) {
		const next = slides[k] as SlideRef

		if (deck.hiddenSlides?.has(next) === true && deck.nodes.get(next)?.hidden !== false) continue

		const node = await parts.slide(next, context.slicing)

		if (node.hidden) continue

		return node.transition
	}

	return undefined
}

async function layers(context: CallContext, ref: SlideRef, widthPx: number, plan: LayerPlan): Promise<readonly ShowLayer[]> {
	const realm = presentationRealm()

	if (realm === undefined) throw new PresentationError("notImplemented", "show layers need a canvas realm")

	const session = context.session
	const parts = viewParts(session.deck)

	if (parts === undefined) throw new PresentationError("notImplemented", "show")
	if (
		!(widthPx >= MIN_STAGE_WIDTH && widthPx <= MAX_STAGE_WIDTH) ||
		!(plan.dpr > 0 && plan.dpr <= 4) ||
		plan.shapes.length > parts.budgets.shapesPerSlide ||
		!(plan.atlas === undefined || (Number.isInteger(plan.atlas) && plan.atlas >= 64 && plan.atlas <= MAX_CANVAS_SIDE))
	)
		throw new PresentationError("tooLarge", "show layers")

	const { node, render } = await slideRender(context, ref)
	const slide = { w: session.deck.size.cx / EMU_PER_PX, h: session.deck.size.cy / EMU_PER_PX }
	const scale = Math.min((widthPx * plan.dpr) / slide.w, MAX_CANVAS_SIDE / slide.w)
	const planned = planShowLayers(render, node, plan, slide, canvasMeasure(), {
		backdrop: backdropWanted(node.transition, await nextTransition(context, parts, ref)),
		// A morph mixes its bitmaps with the other slide's and recolours nothing.
		...(plan.atlas === undefined ? { recoloured: recoloured(node.timing) } : {})
	})
	const scales = layerScales(planned, scale)
	const pictures = await decodeSlidePictures(
		render,
		{
			canvas: realm.canvas,
			size: session.deck.size,
			widthPx: slide.w * scale,
			read: part => readPart(session, part),
			pictures: sessionPictures(session)
		},
		Math.min(4096, Math.ceil(slide.w * scale * 2))
	)
	const clock = sliceClock(context.slicing)

	try {
		return plan.atlas === undefined
			? await layerBitmaps(context, render, planned, scales, scale, pictures.images, clock)
			: await atlasBitmaps(context, render, planned, scales, scale, pictures.images, clock, plan.atlas)
	} finally {
		pictures.release()
	}
}

// Where a layer goes on the slide.
function placeOf({ shape, range, untinted, bounds, frame }: PlannedLayer): Omit<ShowLayer, "bitmap" | "atlas"> {
	return {
		shape,
		...(range === undefined ? {} : { range }),
		...(untinted === undefined ? {} : { untinted }),
		x: bounds[0],
		y: bounds[1],
		width: bounds[2] - bounds[0],
		height: bounds[3] - bounds[1],
		...(frame === undefined ? {} : { frame: { x: frame[0], y: frame[1], width: frame[2] - frame[0], height: frame[3] - frame[1] } })
	}
}

// One bitmap per layer.
async function layerBitmaps(
	context: CallContext,
	render: SlideRender,
	planned: readonly PlannedLayer[],
	scales: readonly number[],
	scale: number,
	images: LayerImages,
	clock: ReturnType<typeof sliceClock>
): Promise<ShowLayer[]> {
	const realm = presentationRealm()
	const out: ShowLayer[] = []

	try {
		for (let k = 0; k < planned.length; k++) {
			if (context.signal.aborted) throw new PresentationError("aborted", "show layers")

			const layer = planned[k] as PlannedLayer
			const layerScale = scales[k] ?? scale
			const width = layer.bounds[2] - layer.bounds[0]
			const height = layer.bounds[3] - layer.bounds[1]

			if (width <= 0 || height <= 0) continue

			const canvas = realm?.canvas.canvas(Math.max(1, Math.ceil(width * layerScale)), Math.max(1, Math.ceil(height * layerScale)))
			const ctx = canvas?.getContext("2d") ?? null

			if (canvas === undefined || ctx === null) throw new PresentationError("tooLarge", "show layer canvas")

			paintLayer(ctx, render, layer, layerScale, images)
			out.push({ ...placeOf(layer), bitmap: canvas.transferToImageBitmap() })

			if (clock.due) await clock.pause()
		}
	} catch (error) {
		for (const layer of out) layer.bitmap.close()

		throw error
	}

	return out
}

// The layers packed into pages of at most `side` px (core/anim/morph packAtlas), each painted at its place, clipped
// to it; a page's layers share its bitmap.
async function atlasBitmaps(
	context: CallContext,
	render: SlideRender,
	planned: readonly PlannedLayer[],
	scales: readonly number[],
	scale: number,
	images: LayerImages,
	clock: ReturnType<typeof sliceClock>,
	side: number
): Promise<ShowLayer[]> {
	const realm = presentationRealm()
	const sizes = planned.map((layer, k) => {
		const width = layer.bounds[2] - layer.bounds[0]
		const height = layer.bounds[3] - layer.bounds[1]
		const layerScale = scales[k] ?? scale

		return width <= 0 || height <= 0
			? { w: 0, h: 0 }
			: { w: Math.max(1, Math.ceil(width * layerScale)), h: Math.max(1, Math.ceil(height * layerScale)) }
	})
	const packed = packAtlas(sizes, side)
	const byPage: number[][] = packed.pages.map(() => [])

	packed.slots.forEach((slot, k) => {
		if (slot !== undefined) byPage[slot.page]?.push(k)
	})

	const placed: (ShowLayer | undefined)[] = planned.map(() => undefined)
	const pages: BitmapLike[] = []

	try {
		for (let page = 0; page < packed.pages.length; page++) {
			const size = packed.pages[page] ?? { w: 1, h: 1 }
			const canvas = realm?.canvas.canvas(size.w, size.h)
			const ctx = canvas?.getContext("2d") ?? null

			if (canvas === undefined || ctx === null) throw new PresentationError("tooLarge", "show layer canvas")

			const members = byPage[page] ?? []

			for (const k of members) {
				if (context.signal.aborted) throw new PresentationError("aborted", "show layers")

				const layer = planned[k] as PlannedLayer
				const slot = packed.slots[k]
				const pixels = sizes[k]
				const layerScale = scales[k] ?? scale

				if (slot === undefined || pixels === undefined) continue

				ctx.save()
				ctx.beginPath()
				ctx.rect(slot.x, slot.y, pixels.w, pixels.h)
				ctx.clip()
				paintLayer(ctx, render, layer, layerScale, images, slot)
				ctx.restore()

				if (clock.due) await clock.pause()
			}

			const bitmap = canvas.transferToImageBitmap()

			pages.push(bitmap)

			for (const k of members) {
				const layer = planned[k] as PlannedLayer
				const slot = packed.slots[k]
				const pixels = sizes[k]

				if (slot === undefined || pixels === undefined) continue

				placed[k] = { ...placeOf(layer), bitmap, atlas: { x: slot.x, y: slot.y, width: pixels.w, height: pixels.h } }
			}
		}
	} catch (error) {
		for (const page of pages) page.close()

		throw error
	}

	// In plan order, as one bitmap each would come.
	return placed.filter(layer => layer !== undefined)
}

export const showCapability: ShowCapability = { timegraph, layers }
