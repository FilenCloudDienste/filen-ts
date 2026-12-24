import type { GeoView } from "@/features/preview/lib/geo/project.logic"

// The plot's level-of-detail pyramid, built once at load: level k keeps, of every bucket of 4^k consecutive points of a
// line, its first and last points and the ones at its extremes (min and max x and y), so a zoomed-out frame draws about
// as many points as it has pixels while keeping every corner a pixel would show. Level 0 is every point.

export const LOD_LEVELS = 4
const BUCKET_BASE = 4

export interface LodLevel {
	// Kept point indices, ascending; a line's points stay contiguous.
	readonly indices: Uint32Array
	// Each line's first position in `indices`, then indices.length.
	readonly segments: Uint32Array
}

export function bucketSize(level: number): number {
	return BUCKET_BASE ** level
}

// Levels 1..LOD_LEVELS over projected x/y and the line starts (a GeoPoints' `segments`).
export function buildLod(x: Float64Array, y: Float64Array, segments: Uint32Array): LodLevel[] {
	const levels: LodLevel[] = []
	// A bucket's six kept candidates, sorted in place (a typed array sorts numerically).
	const scratch = new Uint32Array(6)

	for (let level = 1; level <= LOD_LEVELS; level++) {
		const size = bucketSize(level)
		const kept: number[] = []
		const starts: number[] = []

		for (let s = 0; s + 1 < segments.length; s++) {
			const first = segments[s] ?? 0
			const end = segments[s + 1] ?? 0

			starts.push(kept.length)

			for (let start = first; start < end; start += size) {
				const stop = Math.min(end, start + size)
				let minX = start
				let maxX = start
				let minY = start
				let maxY = start

				for (let i = start + 1; i < stop; i++) {
					if ((x[i] ?? 0) < (x[minX] ?? 0)) minX = i
					if ((x[i] ?? 0) > (x[maxX] ?? 0)) maxX = i
					if ((y[i] ?? 0) < (y[minY] ?? 0)) minY = i
					if ((y[i] ?? 0) > (y[maxY] ?? 0)) maxY = i
				}

				scratch[0] = start
				scratch[1] = minX
				scratch[2] = maxX
				scratch[3] = minY
				scratch[4] = maxY
				scratch[5] = stop - 1
				scratch.sort()

				for (let k = 0; k < scratch.length; k++) {
					if (k === 0 || scratch[k] !== scratch[k - 1]) kept.push(scratch[k] ?? 0)
				}
			}
		}

		starts.push(kept.length)
		levels.push({ indices: Uint32Array.from(kept), segments: Uint32Array.from(starts) })
	}

	return levels
}

// The level to draw: the coarsest whose buckets still span at most `maxPixels` on screen, given the typical distance
// between consecutive points in canvas pixels. 0 (every point) when points are already far apart.
export function lodLevel(pointSpacingPixels: number, maxPixels = 2): number {
	let level = 0

	for (let candidate = 1; candidate <= LOD_LEVELS; candidate++) {
		if (bucketSize(candidate) * pointSpacingPixels <= maxPixels) level = candidate
	}

	return level
}

// Steps sampled for the typical one: enough for a stable percentile, cheap to sort at any point count.
const SPACING_SAMPLES = 4096
// High enough that dense stretches (a stop's jitter) do not hide the moving steps, low enough to leave out a few long
// jumps.
const SPACING_PERCENTILE = 0.8

// Calls `visit` with the index of each point placed elsewhere than the one before it on its line.
function eachMove(x: Float64Array, y: Float64Array, segments: Uint32Array, visit: (index: number) => void): void {
	for (let s = 0; s + 1 < segments.length; s++) {
		for (let i = (segments[s] ?? 0) + 1; i < (segments[s + 1] ?? 0); i++) {
			if (x[i] !== x[i - 1] || y[i] !== y[i - 1]) visit(i)
		}
	}
}

// The 80th percentile distance between consecutive points of a line, from an even sample of the steps that move: what
// the level of detail is picked by. A mean would be pulled up by a few long jumps (two dense clusters far apart) and
// draw every point; repeated points (a parked logger) counted in would pull it down to 0 and never refine.
export function typicalStep(x: Float64Array, y: Float64Array, segments: Uint32Array): number {
	const steps: number[] = []
	let moves = 0

	eachMove(x, y, segments, () => {
		moves++
	})

	const stride = Math.max(1, Math.floor(moves / SPACING_SAMPLES))
	let move = 0

	eachMove(x, y, segments, i => {
		if (move++ % stride === 0) steps.push(Math.hypot((x[i] ?? 0) - (x[i - 1] ?? 0), (y[i] ?? 0) - (y[i - 1] ?? 0)))
	})

	steps.sort((a, b) => a - b)

	return steps[Math.floor(steps.length * SPACING_PERCENTILE)] ?? 0
}

// Points per culling chunk: a chunk whose box is outside the view is skipped whole.
const CHUNK = 256

export interface GeoTrack {
	readonly x: Float64Array
	readonly y: Float64Array
	// Line starts (a GeoPoints' `segments`).
	readonly segments: Uint32Array
	// chunkBoxes over x and y.
	readonly chunks: Float64Array
}

// Per CHUNK points: min x, min y, max x, max y, of its points and the next chunk's first, so the step between the two is
// in a box.
export function chunkBoxes(x: Float64Array, y: Float64Array): Float64Array {
	const count = x.length
	const boxes = new Float64Array(Math.ceil(count / CHUNK) * 4)

	for (let c = 0; c * CHUNK < count; c++) {
		let minX = Number.POSITIVE_INFINITY
		let minY = Number.POSITIVE_INFINITY
		let maxX = Number.NEGATIVE_INFINITY
		let maxY = Number.NEGATIVE_INFINITY

		for (let i = c * CHUNK; i < Math.min(count, (c + 1) * CHUNK + 1); i++) {
			minX = Math.min(minX, x[i] ?? 0)
			minY = Math.min(minY, y[i] ?? 0)
			maxX = Math.max(maxX, x[i] ?? 0)
			maxY = Math.max(maxY, y[i] ?? 0)
		}

		boxes.set([minX, minY, maxX, maxY], c * 4)
	}

	return boxes
}

// Whether a chunk's box meets the view (its edges in projected metres).
function chunkVisible(chunks: Float64Array, chunk: number, left: number, top: number, right: number, bottom: number): boolean {
	const at = chunk * 4

	return !((chunks[at + 2] ?? 0) < left || (chunks[at] ?? 0) > right || (chunks[at + 3] ?? 0) < top || (chunks[at + 1] ?? 0) > bottom)
}

// The track's lines added to `path` in canvas pixels, at `lod` (null: every point), without the chunks `view` does not
// show.
export function traceTrack(
	path: Pick<OffscreenCanvasRenderingContext2D, "moveTo" | "lineTo">,
	track: GeoTrack,
	lod: LodLevel | null,
	view: GeoView,
	width: number,
	height: number
): void {
	// Room for the line's width.
	const margin = 4 / view.scale
	const left = view.x - width / 2 / view.scale - margin
	const right = view.x + width / 2 / view.scale + margin
	const top = view.y - height / 2 / view.scale - margin
	const bottom = view.y + height / 2 / view.scale + margin
	const segments = lod?.segments ?? track.segments

	for (let s = 0; s + 1 < segments.length; s++) {
		const first = segments[s] ?? 0
		const end = segments[s + 1] ?? 0
		let pen = false
		let chunk = -1
		let visible = true

		for (let k = first; k < end; k++) {
			const i = lod === null ? k : (lod.indices[k] ?? 0)
			const inChunk = Math.floor(i / CHUNK)

			if (inChunk !== chunk) {
				chunk = inChunk
				visible = chunkVisible(track.chunks, chunk, left, top, right, bottom)
			}

			// A chunk off screen is skipped whole but for the steps into and out of it: a view may show no more than those.
			// toCanvas is inlined: no object per point.
			if (visible || pen) {
				if (!pen && k > first) {
					const before = lod === null ? k - 1 : (lod.indices[k - 1] ?? 0)

					path.moveTo(
						((track.x[before] ?? 0) - view.x) * view.scale + width / 2,
						((track.y[before] ?? 0) - view.y) * view.scale + height / 2
					)
					pen = true
				}

				const px = ((track.x[i] ?? 0) - view.x) * view.scale + width / 2
				const py = ((track.y[i] ?? 0) - view.y) * view.scale + height / 2

				if (pen) path.lineTo(px, py)
				else path.moveTo(px, py)

				pen = visible
			}

			// Every point at level 0: jump to the next chunk.
			if (!visible && lod === null) k = Math.min(end, (chunk + 1) * CHUNK) - 1
		}
	}
}
