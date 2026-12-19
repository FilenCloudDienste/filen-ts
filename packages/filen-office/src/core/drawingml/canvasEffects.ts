import type { Canvas2DLike } from "./canvas"
import type { DrawingData } from "./data"
import { ITEM_FLOATS, ITEM_INTS, ItemFlag, ItemFloat, ItemInt, ItemKind, PATH_COMMAND_COORDS, type ElementEffects } from "./displayList"
import type { ShapeEffect } from "./fill"
import { index, MAX_COORD } from "./paintShared"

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
// Strokes, caps and arrowheads past an element's frame (px).
const STROKE_SLACK = 4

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

	const made: ElementEffectsIndex = { runs, splits: mergedSplits(data, runs, splits) }

	indexes.set(data, made)

	return made
}

// Whether two boxes share any area.
function overlaps(a: EffectsBox, b: EffectsBox): boolean {
	return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

// Where an item's vectors can reach in drawing space: a path's coordinates (control points bound its curves) widened by
// its stroke and joins, an image's box; undefined for a hidden item, null where it cannot be bounded (text, whose glyphs
// may overflow its box, or malformed data).
function itemReach(data: DrawingData, item: number): EffectsBox | null | undefined {
	const ints = data.itemInts
	const floats = data.itemFloats
	const i = item * ITEM_INTS
	const f = item * ITEM_FLOATS
	const flags = ints[i + ItemInt.FLAGS] ?? 0

	if ((flags & ItemFlag.HIDDEN) !== 0) return undefined

	const kind = ints[i + ItemInt.KIND]
	const [a = 1, b = 0, c = 0, d = 1, e = 0, ff = 0] = floats.subarray(f, f + 6)
	let minX = Infinity
	let minY = Infinity
	let maxX = -Infinity
	let maxY = -Infinity
	const add = (x: number, y: number): void => {
		const tx = a * x + c * y + e
		const ty = b * x + d * y + ff

		minX = Math.min(minX, tx)
		maxX = Math.max(maxX, tx)
		minY = Math.min(minY, ty)
		maxY = Math.max(maxY, ty)
	}

	if (kind === ItemKind.IMAGE) {
		const x = floats[f + ItemFloat.X] ?? 0
		const y = floats[f + ItemFloat.Y] ?? 0
		const w = floats[f + ItemFloat.WIDTH] ?? 0
		const h = floats[f + ItemFloat.HEIGHT] ?? 0

		add(x, y)
		add(x + w, y)
		add(x, y + h)
		add(x + w, y + h)
	} else if (kind === ItemKind.PATH) {
		const first = index(ints[i + ItemInt.FIRST_COMMAND])
		const count = index(ints[i + ItemInt.COMMAND_COUNT])
		let at = index(ints[i + ItemInt.FIRST_COORD])

		if (first < 0 || count < 0 || at < 0 || first + count > data.commands.length) return null

		for (let command = first; command < first + count; command++) {
			const coords = PATH_COMMAND_COORDS[data.commands[command] ?? -1]

			if (coords === undefined || at + coords > data.coords.length) return null

			for (let k = 0; k < coords; k += 2) add(data.coords[at + k] ?? 0, data.coords[at + k + 1] ?? 0)

			at += coords
		}
	} else {
		return null
	}

	if (minX === Infinity) return undefined

	const stroke = data.strokes[index(ints[i + ItemInt.STROKE])]
	const width = stroke === undefined || stroke === null ? 0 : (extent(stroke.width, 0) ?? MAX_EXTENT)
	// A miter join reaches its limit times the half width (a square cap half the width, within that).
	const join = stroke?.join === "miter" ? Math.max(1, extent(stroke.miterLimit, 0) ?? MAX_EXTENT) : 1
	const box = grown(
		{ x: minX, y: minY, width: maxX - minX, height: maxY - minY },
		(width / 2) * join * Math.SQRT2 * Math.max(Math.hypot(a, b), Math.hypot(c, d)) + STROKE_SLACK
	)

	return Number.isFinite(box.x + box.y + box.width + box.height) ? box : null
}

// The splits a PDF keeps of `splits`: one whose effects fall on none of the vectors drawn since the split kept before
// it (or the drawing's start) joins that split's raster, drawn under those vectors as it would be over them. A group
// whose shadows fall on nothing earlier needs one raster. One pass over the items.
function mergedSplits(data: DrawingData, runs: readonly ElementEffectRun[], splits: readonly number[]): readonly number[] {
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
			else if (reach !== undefined) drawn = union(drawn, reach)
		}

		const [from, to] = runsIn(runs, { start: split, end: splits[k + 1] ?? count })
		let effects: EffectsBox | undefined

		for (let r = from; r < to; r++) effects = entryBounds(entries[runs[r]?.entry ?? -1], effects)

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

function entryBounds(entry: ElementEffects | undefined, box: EffectsBox | undefined): EffectsBox | undefined {
	if (typeof entry !== "object" || entry === null || !Array.isArray(entry.effects)) return box

	const x = coord(entry.x, -MAX_COORD)
	const y = coord(entry.y, -MAX_COORD)
	const width = coord(entry.width, 0)
	const height = coord(entry.height, 0)

	if (x === undefined || y === undefined || width === undefined || height === undefined) return box

	const frame = grown({ x, y, width, height }, STROKE_SLACK)
	let out = box

	for (const effect of entry.effects as readonly ShapeEffect[]) {
		if (typeof effect !== "object" || effect === null) continue

		switch (effect.kind) {
			case "outerShadow":
				out = union(
					out,
					grown(
						{
							...frame,
							x: frame.x + (extent(effect.dx, -MAX_EXTENT) ?? 0),
							y: frame.y + (extent(effect.dy, -MAX_EXTENT) ?? 0)
						},
						(extent(effect.blur, 0) ?? 0) * BLUR_REACH
					)
				)
				break
			case "glow":
				out = union(out, grown(frame, (extent(effect.radius, 0) ?? 0) * BLUR_REACH))
				break
			case "reflection":
				if (reflectionAlpha(effect) > 0)
					out = union(out, { ...frame, y: y + height + (extent(effect.distance, -MAX_EXTENT) ?? 0) - STROKE_SLACK })
				break
			default:
				break
		}
	}

	return out
}

// Where the outer effects of a drawing's nested elements land, in drawing space; undefined for none. Each element's
// frame (ElementEffects) stands for what it paints. Only the elements a painter opens a run of (an element with no
// item drawn casts nothing); with `items`, the runs opening there.
export function elementEffectsBounds(data: DrawingData, items?: ItemRange): EffectsBox | undefined {
	const index = indexOf(data)

	if (items === undefined && index.bounds !== undefined) return index.bounds ?? undefined

	const entries = Array.isArray(data.elementEffects) ? data.elementEffects : []
	const runs = index.runs
	const [from, to] = runsIn(runs, items)
	let box: EffectsBox | undefined

	for (let k = from; k < to; k++) box = entryBounds(entries[runs[k]?.entry ?? -1], box)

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
