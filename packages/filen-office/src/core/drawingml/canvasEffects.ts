import type { Canvas2DLike } from "./canvas"
import type { DrawingData } from "./data"
import {
	ITEM_FLOATS,
	ITEM_INTS,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	PATH_COMMAND_COORDS,
	PathCommand,
	multiply,
	type ElementEffects
} from "./displayList"
import type { ShapeEffect } from "./fill"
import { index, invert, matrixOf, MAX_COORD } from "./paintShared"

// DrawingML outer effects (ECMA-376 §20.1.8: outer shadows, glows, reflections) on a 2D canvas, for every canvas path
// that draws them: around a slide layer, and around an element nested in a drawing (a grouped shape, picture or
// group). A shadow or glow is the canvas shadow of a copy of the content drawn far off the canvas, so only the shadow
// lands (the content itself is drawn once, after); a reflection is a mirrored copy below the content's frame at the
// mean of its opacities. Inner shadows and soft edges have no canvas form: counted for the caller's report. Values
// cross a thread boundary: anything not finite or out of range is skipped.

// Effects a canvas does not draw, by kind.
export type UndrawnEffect = "innerShadow" | "softEdge"

// The farthest offset, blur or radius drawn (px of the effects' space), as the canvas painter bounds its shadows.
const MAX_EXTENT = 4096

// How far a canvas blur of `radius` reaches: shadowBlur is a Gaussian of deviation radius / 2, three deviations out.
const BLUR_REACH = 1.5
// Antialiasing, and what an element or drawing paints past its measured items (px).
export const STROKE_SLACK = 4

// The copies of the content its effects are cast from.
export interface EffectCopies {
	// Draws the content `away` device px left of where it is (EffectsPlacement.away).
	away(): void
	// Draws the content mirrored about its frame's bottom edge, `distance` below it, at `alpha` of its opacity.
	mirrored(distance: number, alpha: number): void
}

export interface EffectsPlacement {
	// An offset in the effects' space as device px (the canvas takes shadow offsets untransformed).
	offset(dx: number, dy: number): readonly [number, number]
	// Device px per px of a blur or radius.
	readonly blurScale: number
	// How far left (device px) a copy is drawn to land wholly off the canvas; undefined when the content has no
	// finite extent (shadows and glows are then not drawn). Asked once, only when a shadow or glow is cast.
	away(): number | undefined
}

function extent(value: unknown, min: number): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= min && Math.abs(value) <= MAX_EXTENT ? value : undefined
}

function coord(value: unknown, min: number): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value >= min && Math.abs(value) <= MAX_COORD ? value : undefined
}

function unit(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0
}

// 0xRRGGBBAA as CSS, undefined for an invalid or fully transparent colour.
function cssColor(color: unknown): string | undefined {
	if (typeof color !== "number" || !Number.isInteger(color) || (color & 255) === 0) return undefined

	return `#${(color >>> 0).toString(16).padStart(8, "0")}`
}

// The effects drawn around the content, under it, rather than on it.
export function isOuterEffect(effect: ShapeEffect): boolean {
	return effect.kind === "outerShadow" || effect.kind === "glow" || effect.kind === "reflection"
}

// The mean opacity a reflection is drawn at; 0 when it shows nothing.
export function reflectionAlpha(effect: Extract<ShapeEffect, { kind: "reflection" }>): number {
	return Math.min(1, Math.max(0, (unit(effect.startAlpha) + unit(effect.endAlpha)) / 2))
}

// Draws what `effects` add under the content (`copies`), in list order; inner shadows and soft edges are counted in
// `undrawn`, blurs skipped.
export function paintOuterEffects<I>(
	ctx: Canvas2DLike<I>,
	effects: readonly ShapeEffect[],
	placement: EffectsPlacement,
	copies: EffectCopies,
	undrawn?: Map<UndrawnEffect, number>
): void {
	let away: number | undefined | null = null
	const cast = (color: string, blur: number, dx: number, dy: number): void => {
		if (away === null) away = placement.away()
		if (away === undefined) return

		const [x, y] = placement.offset(dx, dy)

		if (!Number.isFinite(x) || !Number.isFinite(y)) return

		ctx.save()

		try {
			ctx.shadowColor = color
			ctx.shadowBlur = blur * placement.blurScale
			ctx.shadowOffsetX = x + away
			ctx.shadowOffsetY = y
			copies.away()
		} finally {
			ctx.restore()
		}
	}

	for (const effect of effects) {
		if (typeof effect !== "object" || effect === null) continue

		switch (effect.kind) {
			case "outerShadow": {
				const color = cssColor(effect.color)
				const blur = extent(effect.blur, 0)
				const dx = extent(effect.dx, -MAX_EXTENT)
				const dy = extent(effect.dy, -MAX_EXTENT)

				if (color !== undefined && blur !== undefined && dx !== undefined && dy !== undefined) cast(color, blur, dx, dy)
				break
			}
			case "glow": {
				const color = cssColor(effect.color)
				const radius = extent(effect.radius, 0)

				// As the SVG painter's drop-shadow(0 0 radius): a Gaussian of deviation radius / 2.
				if (color !== undefined && radius !== undefined && radius > 0) cast(color, radius, 0, 0)
				break
			}
			case "reflection": {
				const alpha = reflectionAlpha(effect)

				if (alpha > 0) copies.mirrored(extent(effect.distance, -MAX_EXTENT) ?? 0, alpha)
				break
			}
			case "innerShadow":
			case "softEdge":
				undrawn?.set(effect.kind, (undrawn.get(effect.kind) ?? 0) + 1)
				break
			default:
				break
		}
	}
}

export interface EffectsBox {
	readonly x: number
	readonly y: number
	readonly width: number
	readonly height: number
}

function union(into: EffectsBox | undefined, box: EffectsBox): EffectsBox {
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

// The axis-aligned bounds of `box` placed by `m`.
function placed(box: EffectsBox, m: ArrayLike<number>): EffectsBox {
	const [a, b, c, d, e, f] = [m[0] ?? 1, m[1] ?? 0, m[2] ?? 0, m[3] ?? 1, m[4] ?? 0, m[5] ?? 0]
	const x = a * box.x + c * box.y + e
	const y = b * box.x + d * box.y + f
	const [ax, ay, cx, cy] = [a * box.width, b * box.width, c * box.height, d * box.height]

	return {
		x: x + Math.min(0, ax) + Math.min(0, cx),
		y: y + Math.min(0, ay) + Math.min(0, cy),
		width: Math.abs(ax) + Math.abs(cx),
		height: Math.abs(ay) + Math.abs(cy)
	}
}

function finiteBox(box: EffectsBox): boolean {
	return Number.isFinite(box.x + box.y + box.width + box.height)
}

function grown(box: EffectsBox, by: number): EffectsBox {
	return { x: box.x - by, y: box.y - by, width: box.width + 2 * by, height: box.height + 2 * by }
}

// Items a painter draws at most; element nesting it follows.
const MAX_ITEMS = 200_000
const MAX_EFFECT_CHAIN = 1024

// A range of a drawing's items [start, end).
export interface ItemRange {
	readonly start: number
	readonly end: number
}

// The items a painter draws of a drawing.
export function paintedItemCount(data: DrawingData): number {
	return Math.min(
		index(data.itemCount) < 0 ? 0 : data.itemCount,
		MAX_ITEMS,
		Math.floor(data.itemFloats.length / ITEM_FLOATS),
		Math.floor(data.itemInts.length / ITEM_INTS)
	)
}

// An element's entry and its enclosing elements', outermost first; [] for none or a malformed chain (its items then
// draw without them). `cache` holds a drawing's chains by entry.
export function effectChain(
	entries: readonly ElementEffects[] | undefined,
	entryIndex: number,
	cache: Map<number, readonly number[]>
): readonly number[] {
	if (entryIndex < 0) return []

	const cached = cache.get(entryIndex)

	if (cached !== undefined) return cached

	const list = Array.isArray(entries) ? entries : []
	let chain: number[] = []

	for (let at = entryIndex; at >= 0;) {
		const entry = list[at]

		if (entry === undefined || entry === null || typeof entry !== "object" || chain.length >= MAX_EFFECT_CHAIN) {
			chain = []
			break
		}

		chain.push(at)

		const parent = index(entry.parent)

		// Parents come first: anything else is a cycle.
		if (parent >= at) {
			chain = []
			break
		}

		at = parent
	}

	chain.reverse()
	cache.set(entryIndex, chain)

	return chain
}

// A run of a nested element's items: its effects go under them, cast from copies of items [start, end).
export interface ElementEffectRun {
	readonly entry: number
	readonly start: number
	readonly end: number
}

// The runs of a drawing's nested elements in the order a painter opens them (by first item, outermost first): an
// element's items are consecutive, so a run is open while its items' chains share it. One pass over `count` items.
export function elementEffectRuns(
	data: DrawingData,
	count: number = paintedItemCount(data),
	cache: Map<number, readonly number[]> = new Map()
): ElementEffectRun[] {
	const itemEffects = data.itemEffects instanceof Int32Array ? data.itemEffects : null

	if (itemEffects === null) return []

	const runs: { entry: number; start: number; end: number }[] = []
	const open: { entry: number; start: number; end: number }[] = []
	let previous = -2

	for (let item = 0; item < count; item++) {
		const at = index(itemEffects[item])

		if (at === previous) continue

		previous = at

		const chain = effectChain(data.elementEffects, at, cache)
		let shared = 0

		while (shared < open.length && shared < chain.length && open[shared]?.entry === chain[shared]) shared++

		while (open.length > shared) {
			const closed = open.pop()

			if (closed !== undefined) closed.end = item
		}

		for (let k = shared; k < chain.length; k++) {
			const run = { entry: chain[k] ?? -1, start: item, end: count }

			open.push(run)
			runs.push(run)
		}
	}

	return runs
}

function carriesOuter(entry: ElementEffects | undefined): boolean {
	return typeof entry === "object" && entry !== null && Array.isArray(entry.effects) && entry.effects.some(isOuterEffect)
}

// A drawing's element runs and what is asked of them, made once per drawing (its painters, bounds and counts, and a
// PDF's splits read the same runs).
interface ElementEffectsIndex {
	readonly runs: readonly ElementEffectRun[]
	readonly splits: readonly number[]
	// What each run's items paint (runBoxes).
	readonly painted: readonly (EffectsBox | undefined)[]
	// Of every run, made on first ask; null for none.
	bounds?: EffectsBox | null
	counts?: { readonly outer: number; readonly other: number }
}

const indexes = new WeakMap<DrawingData, ElementEffectsIndex>()

function indexOf(data: DrawingData): ElementEffectsIndex {
	const held = indexes.get(data)

	if (held !== undefined) return held

	const runs = elementEffectRuns(data)
	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const splits: number[] = []

	for (const run of runs) {
		if (run.start > 0 && run.start !== splits[splits.length - 1] && carriesOuter(entries[run.entry])) splits.push(run.start)
	}

	const painted = runs.some(run => carriesOuter(entries[run.entry])) ? runBoxes(data, runs) : []
	const made: ElementEffectsIndex = { runs, painted, splits: mergedSplits(data, runs, painted, splits) }

	indexes.set(data, made)

	return made
}

// Whether two boxes share any area.
function overlaps(a: EffectsBox, b: EffectsBox): boolean {
	return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

// How far a mitred outline's corners reach, in half widths: 1 / sin(θ / 2) of the sharpest angle θ whose miter is within
// `limit` (a sharper one is bevelled); 1 for none.
export function miterReach(
	commands: Uint8Array,
	coords: Float32Array,
	first: number,
	count: number,
	firstCoord: number,
	limit: number
): number {
	let at = firstCoord
	let reach = 1
	// The subpath's start and first direction, the pen, and the direction it arrived in.
	let [startX, startY, firstX, firstY, x, y, inX, inY] = [0, 0, 0, 0, 0, 0, 0, 0]
	const join = (outX: number, outY: number): void => {
		const length = Math.hypot(inX, inY) * Math.hypot(outX, outY)

		if (!(length > 0)) return

		const half = Math.sqrt(Math.max(0, (1 + (inX * outX + inY * outY) / length) / 2))

		if (half * limit >= 1) reach = Math.max(reach, 1 / half)
	}

	for (let command = first; command < first + count; command++) {
		const kind = commands[command] ?? -1
		const needed = PATH_COMMAND_COORDS[kind] ?? 0

		if (kind === PathCommand.MOVE) {
			startX = x = coords[at] ?? 0
			startY = y = coords[at + 1] ?? 0
			firstX = firstY = inX = inY = 0
		} else {
			// The legs through a curve's control points: the first and last that go anywhere are its end tangents. A close
			// is the leg back to the start, joined to the first direction.
			const close = kind === PathCommand.CLOSE
			let entered = false

			for (let k = 0; k < (close ? 2 : needed); k += 2) {
				const nextX = close ? startX : (coords[at + k] ?? 0)
				const nextY = close ? startY : (coords[at + k + 1] ?? 0)
				const dx = nextX - x
				const dy = nextY - y

				if (dx === 0 && dy === 0) continue

				if (!entered) join(dx, dy)
				if (firstX === 0 && firstY === 0) [firstX, firstY] = [dx, dy]

				entered = true
				;[x, y, inX, inY] = [nextX, nextY, dx, dy]
			}

			if (close) {
				join(firstX, firstY)
				firstX = firstY = inX = inY = 0
			}
		}

		at += needed
	}

	return reach
}

// The bounds of a path placed by `m` (control points bound its curves): undefined for one without coordinates, null for
// malformed data.
function pathReach(
	data: DrawingData,
	m: ArrayLike<number>,
	first: number,
	count: number,
	firstCoord: number
): EffectsBox | null | undefined {
	const [a, b, c, d, e, f] = [m[0] ?? 1, m[1] ?? 0, m[2] ?? 0, m[3] ?? 1, m[4] ?? 0, m[5] ?? 0]
	let at = firstCoord
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity

	if (first < 0 || count < 0 || at < 0 || first + count > data.commands.length) return null

	for (let command = first; command < first + count; command++) {
		const coords = PATH_COMMAND_COORDS[data.commands[command] ?? -1]

		if (coords === undefined || at + coords > data.coords.length) return null

		for (let k = 0; k < coords; k += 2) {
			const x = data.coords[at + k] ?? 0
			const y = data.coords[at + k + 1] ?? 0
			const tx = a * x + c * y + e
			const ty = b * x + d * y + f

			minX = Math.min(minX, tx)
			maxX = Math.max(maxX, tx)
			minY = Math.min(minY, ty)
			maxY = Math.max(maxY, ty)
		}

		at += coords
	}

	return minX === Infinity ? undefined : { x: minX, y: minY, width: maxX - minX, height: maxY - minY }
}

// An item's local box (an image's destination, a text's rectangle) in drawing space.
function boxReach(data: DrawingData, item: number): EffectsBox {
	const f = item * ITEM_FLOATS
	const floats = data.itemFloats

	return placed(
		{
			x: floats[f + ItemFloat.X] ?? 0,
			y: floats[f + ItemFloat.Y] ?? 0,
			width: floats[f + ItemFloat.WIDTH] ?? 0,
			height: floats[f + ItemFloat.HEIGHT] ?? 0
		},
		floats.subarray(f, f + 6)
	)
}

// What an item's vectors paint in drawing space: a path's coordinates widened by its stroke, joins and caps included, an
// image's box; undefined for a hidden item, null where it cannot be bounded (text, whose glyphs may overflow its box, or
// malformed data).
function itemReach(data: DrawingData, item: number): EffectsBox | null | undefined {
	const ints = data.itemInts
	const i = item * ITEM_INTS

	if (((ints[i + ItemInt.FLAGS] ?? 0) & ItemFlag.HIDDEN) !== 0) return undefined

	const kind = ints[i + ItemInt.KIND]
	const first = index(ints[i + ItemInt.FIRST_COMMAND])
	const count = index(ints[i + ItemInt.COMMAND_COUNT])
	const firstCoord = index(ints[i + ItemInt.FIRST_COORD])
	const matrix = data.itemFloats.subarray(item * ITEM_FLOATS, item * ITEM_FLOATS + 6)
	const reach =
		kind === ItemKind.IMAGE ? boxReach(data, item) : kind === ItemKind.PATH ? pathReach(data, matrix, first, count, firstCoord) : null

	if (reach === null || reach === undefined) return reach

	const stroke = data.strokes[index(ints[i + ItemInt.STROKE])]
	const width = stroke === undefined || stroke === null ? 0 : (extent(stroke.width, 0) ?? MAX_EXTENT)
	const join =
		stroke?.join === "miter" && kind === ItemKind.PATH
			? miterReach(data.commands, data.coords, first, count, firstCoord, Math.max(1, extent(stroke.miterLimit, 0) ?? MAX_EXTENT))
			: 1
	const [a = 1, b = 0, c = 0, d = 1] = matrix
	const box = grown(
		reach,
		(width / 2) * Math.max(join, stroke?.cap === "square" ? Math.SQRT2 : 1) * Math.max(Math.hypot(a, b), Math.hypot(c, d))
	)

	return finiteBox(box) ? box : null
}

const clipFrames = new WeakMap<DrawingData, readonly (EffectsBox | undefined)[]>()

// Per clip, the bounds of its outermost one (the frame of the picture a metafile's items are drawn in, however far their
// own coordinates go); undefined where it cannot be bounded. Measured once per drawing.
function clipFramesOf(data: DrawingData): readonly (EffectsBox | undefined)[] {
	const held = clipFrames.get(data)

	if (held !== undefined) return held

	const frames: (EffectsBox | undefined)[] = []

	for (const clip of Array.isArray(data.clips) ? data.clips : []) {
		const parent = index(clip?.parent)
		let frame = parent < frames.length ? frames[parent] : undefined

		if (frame === undefined && clip !== undefined && clip !== null) {
			for (const shape of [clip, ...(Array.isArray(clip.shapes) ? clip.shapes : [])]) {
				const box = Array.isArray(shape?.matrix)
					? pathReach(data, shape.matrix, index(shape.firstCommand), index(shape.commandCount), index(shape.firstCoord))
					: undefined

				if (box !== undefined && box !== null && finiteBox(box)) frame = union(frame, box)
			}
		}

		frames.push(frame)
	}

	clipFrames.set(data, frames)

	return frames
}

// What an item adds to the box its effects are cast from: its vectors, a text's rectangle, or the frame of the clip it
// lies under; undefined where it cannot be bounded (the frame around it stands for it then).
function paintedReach(data: DrawingData, item: number): EffectsBox | undefined {
	const clip = index(data.itemClips?.[item])

	if (clip >= 0) return clipFramesOf(data)[clip]

	const reach = itemReach(data, item)

	if (reach !== null || data.itemInts[item * ITEM_INTS + ItemInt.KIND] !== ItemKind.TEXT) return reach ?? undefined

	const box = boxReach(data, item)

	return finiteBox(box) ? box : undefined
}

// paintedReach with the outer shadow the item carries (a clipped item's stays under the clip).
function shadowedReach(data: DrawingData, item: number): EffectsBox | undefined {
	const reach = paintedReach(data, item)
	const shadow = data.shadows[index(data.itemInts[item * ITEM_INTS + ItemInt.SHADOW])]

	if (reach === undefined || shadow === undefined || shadow === null || index(data.itemClips?.[item]) >= 0) return reach

	let cast = reach

	if (Array.isArray(shadow.matrix)) {
		const matrix = matrixOf(data.itemFloats, item * ITEM_FLOATS)
		const inverse = invert(matrix)

		// The shadow's own shape is a transform of the item's local space.
		if (inverse !== null) cast = placed(reach, multiply(multiply(matrix, shadow.matrix), inverse))
	}

	const offset = { ...cast, x: cast.x + (extent(shadow.dx, -MAX_EXTENT) ?? 0), y: cast.y + (extent(shadow.dy, -MAX_EXTENT) ?? 0) }
	const box = union(reach, grown(offset, (extent(shadow.blur, 0) ?? 0) * BLUR_REACH))

	return finiteBox(box) ? box : reach
}

// What each run's items paint, its nested runs' among them; undefined where nothing of them is bounded. One pass over
// the items: runs nest, and open in item order.
function runBoxes(
	data: DrawingData,
	runs: readonly ElementEffectRun[],
	reachOf: (data: DrawingData, item: number) => EffectsBox | undefined = paintedReach
): (EffectsBox | undefined)[] {
	const boxes: (EffectsBox | undefined)[] = runs.map(() => undefined)
	const open: number[] = []
	const add = (box: EffectsBox | undefined): void => {
		const run = open[open.length - 1]

		if (run !== undefined && box !== undefined) boxes[run] = union(boxes[run], box)
	}
	const close = (before: number): void => {
		while (open.length > 0 && (runs[open[open.length - 1] ?? -1]?.end ?? 0) <= before) add(boxes[open.pop() ?? -1])
	}
	let next = 0

	for (let item = runs[0]?.start ?? 0; next < runs.length || open.length > 0; item++) {
		close(item)

		while (runs[next]?.start === item) open.push(next++)

		if (open.length > 0) add(reachOf(data, item))
	}

	return boxes
}

const paintedBoxes = new WeakMap<DrawingData, EffectsBox>()

// What a drawing paints, in its own space: its frame and what its items paint past it (a callout's tail, a thick line,
// an arrowhead), measured once per drawing.
export function paintedBox(data: DrawingData): EffectsBox {
	const held = paintedBoxes.get(data)

	if (held !== undefined) return held

	let box: EffectsBox = { x: 0, y: 0, width: coord(data.width, 0) ?? 0, height: coord(data.height, 0) ?? 0 }

	for (let item = 0, count = paintedItemCount(data); item < count; item++) {
		const reach = paintedReach(data, item)

		if (reach !== undefined) box = union(box, reach)
	}

	paintedBoxes.set(data, box)

	return box
}

// The splits a PDF keeps of `splits`: one whose effects fall on none of the vectors drawn since the split kept before
// it (or the drawing's start) joins that split's raster, drawn under those vectors as it would be over them. A group
// whose shadows fall on nothing earlier needs one raster. One pass over the items.
function mergedSplits(
	data: DrawingData,
	runs: readonly ElementEffectRun[],
	painted: readonly (EffectsBox | undefined)[],
	splits: readonly number[]
): readonly number[] {
	if (splits.length === 0) return splits

	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const count = paintedItemCount(data)
	const kept: number[] = []
	let drawn: EffectsBox | undefined
	let unbounded = false
	let item = 0

	for (let k = 0; k < splits.length; k++) {
		const split = splits[k] ?? count

		for (; item < split && item < count && !unbounded; item++) {
			const reach = itemReach(data, item)

			if (reach === null) unbounded = true
			else if (reach !== undefined) drawn = union(drawn, grown(reach, STROKE_SLACK))
		}

		const [from, to] = runsIn(runs, { start: split, end: splits[k + 1] ?? count })
		let effects: EffectsBox | undefined

		for (let r = from; r < to; r++) effects = entryBounds(entries[runs[r]?.entry ?? -1], painted[r], effects)

		if (!unbounded && (drawn === undefined || effects === undefined || !overlaps(drawn, effects))) continue

		kept.push(split)
		drawn = undefined
		unbounded = false
		item = split
	}

	return kept
}

// elementEffectRuns of the items a painter draws, made once per drawing.
export function paintedEffectRuns(data: DrawingData): readonly ElementEffectRun[] {
	return indexOf(data).runs
}

// The items, past the first, where a painter opens a run whose element casts outer effects, ascending and once each:
// where a PDF, which places the effects as a raster under vectors, splits the drawing so they stay over what precedes
// them.
export function elementEffectSplits(data: DrawingData): readonly number[] {
	return indexOf(data).splits
}

// The runs opening in `items` (all without), as [from, to) of the drawing's runs: they open in item order.
function runsIn(runs: readonly ElementEffectRun[], items: ItemRange | undefined): readonly [number, number] {
	if (items === undefined) return [0, runs.length]

	let low = 0
	let high = runs.length

	while (low < high) {
		const middle = (low + high) >>> 1

		if ((runs[middle]?.start ?? 0) < items.start) low = middle + 1
		else high = middle
	}

	let to = low

	while (to < runs.length && (runs[to]?.start ?? 0) < items.end) to++

	return [low, to]
}

// The items the runs opening in `items` draw copies of, [first start, last end); undefined for none.
export function elementEffectsSpan(data: DrawingData, items?: ItemRange): ItemRange | undefined {
	const runs = indexOf(data).runs
	const [from, to] = runsIn(runs, items)
	let start = Infinity
	let end = -Infinity

	for (let k = from; k < to; k++) {
		const run = runs[k]

		if (run === undefined) continue

		start = Math.min(start, run.start)
		end = Math.max(end, run.end)
	}

	return end > start ? { start, end } : undefined
}

// An element's frame, undefined for a malformed one.
function frameOf(entry: ElementEffects): EffectsBox | undefined {
	const x = coord(entry.x, -MAX_COORD)
	const y = coord(entry.y, -MAX_COORD)
	const width = coord(entry.width, 0)
	const height = coord(entry.height, 0)

	return x === undefined || y === undefined || width === undefined || height === undefined ? undefined : { x, y, width, height }
}

// What an element's outer effects are cast from: its frame and what its items paint past it (`painted`).
function castBox(frame: EffectsBox, painted: EffectsBox | undefined): EffectsBox {
	return grown(painted === undefined ? frame : union(frame, painted), STROKE_SLACK)
}

// castBox of the drawing's run at `run` (of paintedEffectRuns), in drawing space; undefined for a malformed frame.
export function runCastBox(data: DrawingData, run: number): EffectsBox | undefined {
	const { runs, painted } = indexOf(data)
	const entry = data.elementEffects?.[runs[run]?.entry ?? -1]
	const frame = entry === undefined ? undefined : frameOf(entry)

	return frame === undefined ? undefined : castBox(frame, painted[run])
}

// `box` with where an element's outer effects land: cast from its frame and what its items paint past it (`painted`).
function entryBounds(
	entry: ElementEffects | undefined,
	painted: EffectsBox | undefined,
	box: EffectsBox | undefined
): EffectsBox | undefined {
	if (typeof entry !== "object" || entry === null || !Array.isArray(entry.effects)) return box

	const frame = frameOf(entry)

	if (frame === undefined) return box

	const own = castBox(frame, painted)
	let out = box

	for (const effect of entry.effects as readonly ShapeEffect[]) {
		if (typeof effect !== "object" || effect === null) continue

		switch (effect.kind) {
			case "outerShadow":
				out = union(
					out,
					grown(
						{
							...own,
							x: own.x + (extent(effect.dx, -MAX_EXTENT) ?? 0),
							y: own.y + (extent(effect.dy, -MAX_EXTENT) ?? 0)
						},
						(extent(effect.blur, 0) ?? 0) * BLUR_REACH
					)
				)
				break
			case "glow":
				out = union(out, grown(own, (extent(effect.radius, 0) ?? 0) * BLUR_REACH))
				break
			case "reflection":
				// Mirrored about the frame's bottom edge.
				if (reflectionAlpha(effect) > 0)
					out = union(out, {
						...own,
						y: 2 * (frame.y + frame.height) + (extent(effect.distance, -MAX_EXTENT) ?? 0) - (own.y + own.height)
					})
				break
			default:
				break
		}
	}

	return out
}

// `box`, what an element's items paint, with what the element's own blur spreads past it.
function blurredBox(entry: ElementEffects | undefined, box: EffectsBox | undefined): EffectsBox | undefined {
	if (box === undefined || typeof entry !== "object" || entry === null || !Array.isArray(entry.effects)) return box

	let radius = 0

	for (const effect of entry.effects as readonly ShapeEffect[])
		if (effect?.kind === "blur") radius = Math.max(radius, extent(effect.radius, 0) ?? 0)

	// As CSS blur(radius): a deviation of the radius, where a shadow's is half of it.
	return radius > 0 ? grown(box, radius * 2 * BLUR_REACH) : box
}

export interface EffectContents {
	readonly drawing: EffectsBox
	// By entry of elementEffects; none for an element nothing of which is bounded.
	readonly elements: ReadonlyMap<number, EffectsBox>
}

// What a filter around a drawing, or around one of its nested elements, is applied to, in drawing space: what its items
// paint, the shadows they carry, and the blur and outer effects of the elements nested in it.
export function effectContents(data: DrawingData): EffectContents {
	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const count = paintedItemCount(data)
	const runs = elementEffectRuns(data, count)
	const painted = runBoxes(data, runs, shadowedReach)
	const elements = new Map<number, EffectsBox>()
	let drawing: EffectsBox = { x: 0, y: 0, width: coord(data.width, 0) ?? 0, height: coord(data.height, 0) ?? 0 }

	for (let item = 0; item < count; item++) {
		const reach = shadowedReach(data, item)

		if (reach !== undefined) drawing = union(drawing, reach)
	}

	// Enclosing elements' runs come first: from the last on, each is whole before it adds to the one around it.
	for (let k = runs.length - 1; k >= 0; k--) {
		const at = runs[k]?.entry ?? -1
		const entry = entries[at]
		const own = painted[k]

		if (own !== undefined) elements.set(at, union(elements.get(at), own))

		const inside = elements.get(at)
		// What the element shows, with where its effects land.
		const lands = entryBounds(entry, inside, blurredBox(entry, inside))

		if (lands === undefined) continue

		const parent = index(entry?.parent)

		if (parent >= 0) elements.set(parent, union(elements.get(parent), lands))
		else drawing = union(drawing, lands)
	}

	return { drawing, elements }
}

// Where the outer effects of a drawing's nested elements land, in drawing space, cast from each element's frame and what
// its items paint past it; undefined for none. Only the elements a painter opens a run of (an element with no item drawn
// casts nothing); with `items`, the runs opening there.
export function elementEffectsBounds(data: DrawingData, items?: ItemRange): EffectsBox | undefined {
	const index = indexOf(data)

	if (items === undefined && index.bounds !== undefined) return index.bounds ?? undefined

	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const { runs, painted } = index
	const [from, to] = runsIn(runs, items)
	let box: EffectsBox | undefined

	for (let k = from; k < to; k++) box = entryBounds(entries[runs[k]?.entry ?? -1], painted[k], box)

	if (items === undefined) index.bounds = box ?? null

	return box
}

// The effects of a drawing's nested elements as a painter draws them (per run), counted: the outer ones a canvas
// draws, and the rest. With `items`, the runs opening there.
export function elementEffectCounts(data: DrawingData, items?: ItemRange): { readonly outer: number; readonly other: number } {
	const index = indexOf(data)

	if (items === undefined && index.counts !== undefined) return index.counts

	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const runs = index.runs
	const [from, to] = runsIn(runs, items)
	let outer = 0
	let other = 0

	for (let k = from; k < to; k++) {
		const entry = entries[runs[k]?.entry ?? -1]

		if (typeof entry !== "object" || entry === null || !Array.isArray(entry.effects)) continue

		for (const effect of entry.effects as readonly ShapeEffect[]) {
			if (isOuterEffect(effect)) outer++
			else other++
		}
	}

	const counts = { outer, other }

	if (items === undefined) index.counts = counts

	return counts
}
