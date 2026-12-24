import type { GeoBounds } from "@/features/preview/lib/geo/stats.logic"
import type { GeoPoints, GeoWaypointBounds } from "@/features/preview/lib/geo/extract.logic"
import { IMAGE_WHEEL_SENSITIVITY } from "@/features/preview/components/imageViewer.logic"

// The plot's projection and view: equirectangular in metres around the bounds' centre, scaled by cos(φ₀) so distances
// read true near it; a view is a centre and a scale (canvas pixels per metre) that pans and zooms toward the pointer.

const METRES_PER_DEGREE = 111_320
// The fitted track leaves this much of the canvas as margin on each side.
const FIT_MARGIN = 0.08
// How far a view zooms out and in from the fitted one.
const MIN_ZOOM = 0.25
const MAX_ZOOM = 4096
// Degrees of longitude a plot continues past 180° for. A track around the world is one line; one of many turns (a
// satellite's ground track) stays on a single world.
const MAX_WRAPPED_SPAN = 540
// Lines and waypoints move by full turns only for a plot at most this share of the width it has without: a few degrees
// gained are not worth places shown far from their neighbours.
const NARROWER = 0.8

export interface Projection {
	readonly lon0: number
	readonly lat0: number
	readonly cosLat0: number
}

export function projection(bounds: GeoBounds): Projection {
	const lat0 = (bounds.minLat + bounds.maxLat) / 2

	return { lon0: (bounds.minLon + bounds.maxLon) / 2, lat0, cosLat0: Math.cos((lat0 * Math.PI) / 180) }
}

// Metres east of the centre.
export function projectX(p: Projection, lon: number): number {
	return (lon - p.lon0) * p.cosLat0 * METRES_PER_DEGREE
}

// Metres south of the centre (canvas y grows down).
export function projectY(p: Projection, lat: number): number {
	return (p.lat0 - lat) * METRES_PER_DEGREE
}

interface LonSpan {
	readonly min: number
	readonly max: number
	// Whether a line crosses 180° between its own points.
	readonly crosses: boolean
}

// Whether a line's step to point `i` runs along the map's border from one side to the other (a map's frame, a shape
// closed over a pole) instead of crossing 180°: the line is on ±180 both before and after it.
function alongBorder(lon: Float64Array, i: number, first: number, end: number): boolean {
	return (
		Math.abs((lon[i] ?? 0) - (lon[i - 1] ?? 0)) === 360 &&
		(i - 1 === first || Math.abs(lon[i - 2] ?? 0) === 180) &&
		(i + 1 === end || Math.abs(lon[i + 1] ?? 0) === 180)
	)
}

// Writes each point's longitude into `out`, a line's step over 180° taken the short way round: past ±180 rather than
// back across the world. A ring keeps its shape: its edges may span the map. `join` continues from a line's end into the
// next one; otherwise each line starts where it is.
function wrapLines({ lon, segments, rings }: GeoPoints, join: boolean, out: Float64Array): LonSpan | null {
	let previous = lon[0] ?? 0
	let offset = 0
	let min = Number.POSITIVE_INFINITY
	let max = Number.NEGATIVE_INFINITY
	let crosses = false

	for (let s = 0; s + 1 < segments.length; s++) {
		const first = segments[s] ?? 0
		const end = segments[s + 1] ?? 0
		const ring = rings[s] === 1

		if (!join) {
			previous = lon[first] ?? 0
			offset = 0
		}

		for (let i = first; i < end; i++) {
			const at = lon[i] ?? 0

			if (Math.abs(at - previous) > 180 && (i === first || !(ring || alongBorder(lon, i, first, end)))) {
				offset += at < previous ? 360 : -360
				crosses ||= i !== first
			}

			const placed = at + offset

			previous = at
			out[i] = placed
			min = Math.min(min, placed)
			max = Math.max(max, placed)
		}
	}

	return min <= max ? { min, max, crosses } : null
}

// Where a plot puts its longitudes: the bounds they cover, and the degrees added to a waypoint at a negative (`west`) or
// any other (`east`) longitude.
export interface PlotLayout {
	readonly bounds: GeoBounds
	readonly west: number
	readonly east: number
}

interface PlotCandidate {
	readonly min: number
	readonly max: number
	readonly west: number
	readonly east: number
	readonly join: boolean
}

// Lays a file out for the plot, writing the points' longitudes into `lon`. With `wraps`, a line that crosses 180° goes on
// past it, even where that is wider than the world (a track around it that overlaps itself), and whole lines, rings and
// the waypoints move by full turns only where that makes the plot clearly narrower. `bounds` covers the points and waypoints
// as the file has them.
export function layoutPlot(
	points: GeoPoints,
	waypoints: GeoWaypointBounds | null,
	bounds: GeoBounds,
	wraps: boolean,
	lon: Float64Array
): PlotLayout {
	const flat = { bounds, west: 0, east: 0 }

	// Within half a world nothing crosses, and no turn narrows it.
	if (!wraps || bounds.maxLon - bounds.minLon <= 180) {
		lon.set(points.lon)

		return flat
	}

	const waypointSpans =
		waypoints === null
			? [null]
			: [
					{ min: waypoints.minLon, max: waypoints.maxLon, west: 0 },
					{ min: waypoints.minEast, max: waypoints.maxEast, west: 360 }
				]
	// Nothing moved but the lines' steps over 180°: every line where it starts, the waypoints as the file has them.
	let kept: PlotCandidate | null = null
	let best: PlotCandidate = { min: Number.NEGATIVE_INFINITY, max: Number.POSITIVE_INFINITY, west: 0, east: 0, join: false }
	let crosses = false

	for (const join of [false, true]) {
		const track = wrapLines(points, join, lon)

		crosses ||= track?.crosses === true
		kept ??= {
			min: Math.min(track?.min ?? Number.POSITIVE_INFINITY, waypoints?.minLon ?? Number.POSITIVE_INFINITY),
			max: Math.max(track?.max ?? Number.NEGATIVE_INFINITY, waypoints?.maxLon ?? Number.NEGATIVE_INFINITY),
			west: 0,
			east: 0,
			join
		}

		for (const places of waypointSpans) {
			// The turns that bring the waypoints nearest the track.
			const turn = track === null || places === null ? 0 : 360 * Math.round((track.min + track.max - places.min - places.max) / 720)
			const min = Math.min(track?.min ?? Number.POSITIVE_INFINITY, (places?.min ?? Number.POSITIVE_INFINITY) + turn)
			const max = Math.max(track?.max ?? Number.NEGATIVE_INFINITY, (places?.max ?? Number.NEGATIVE_INFINITY) + turn)
			const candidate = { min, max, west: turn + (places?.west ?? 0), east: turn, join }

			if (max - min < best.max - best.min) best = candidate
		}
	}

	const width = best.max - best.min
	const keptWidth = kept === null ? Number.POSITIVE_INFINITY : kept.max - kept.min

	if (crosses && kept !== null && keptWidth <= MAX_WRAPPED_SPAN && width > NARROWER * keptWidth) {
		best = kept
	} else if (width > (crosses ? MAX_WRAPPED_SPAN : NARROWER * (bounds.maxLon - bounds.minLon))) {
		lon.set(points.lon)

		return flat
	}

	// `lon` holds the joined lines.
	if (!best.join) wrapLines(points, false, lon)

	return { bounds: { ...bounds, minLon: best.min, maxLon: best.max }, west: best.west, east: best.east }
}

export interface GeoView {
	// The canvas centre, in projected metres.
	readonly x: number
	readonly y: number
	// Canvas pixels per metre.
	readonly scale: number
}

// The view that fits the bounds into a canvas of `width` × `height` pixels.
export function fitView(p: Projection, bounds: GeoBounds, width: number, height: number): GeoView {
	const spanX = Math.max(1, projectX(p, bounds.maxLon) - projectX(p, bounds.minLon))
	const spanY = Math.max(1, projectY(p, bounds.minLat) - projectY(p, bounds.maxLat))
	const usable = 1 - 2 * FIT_MARGIN

	return { x: 0, y: 0, scale: Math.min((width * usable) / spanX, (height * usable) / spanY) }
}

// A canvas point's projected position.
export function toWorld(view: GeoView, width: number, height: number, px: number, py: number): { x: number; y: number } {
	return { x: view.x + (px - width / 2) / view.scale, y: view.y + (py - height / 2) / view.scale }
}

export function toCanvas(view: GeoView, width: number, height: number, x: number, y: number): { x: number; y: number } {
	return { x: (x - view.x) * view.scale + width / 2, y: (y - view.y) * view.scale + height / 2 }
}

// The image viewer's pan and zoom (imageViewer.logic.ts) do not fit a plot: they clamp the scale to 0.25–8× of an image
// contained in its box (or up to its actual size, if larger) and its pan to the image's edges, in CSS pixels; a plot
// zooms 0.25–4096× of the fitted track and pans freely over world metres. Only the wheel's sensitivity is shared.

// Panned by a drag of (dx, dy) canvas pixels.
export function panView(view: GeoView, dx: number, dy: number): GeoView {
	return { ...view, x: view.x - dx / view.scale, y: view.y - dy / view.scale }
}

// Zoomed by `factor` keeping the world point under (px, py) fixed, within MIN_ZOOM..MAX_ZOOM of `fitted`.
export function zoomView(view: GeoView, fitted: GeoView, factor: number, width: number, height: number, px: number, py: number): GeoView {
	const scale = Math.min(fitted.scale * MAX_ZOOM, Math.max(fitted.scale * MIN_ZOOM, view.scale * factor))
	const anchor = toWorld(view, width, height, px, py)

	return { scale, x: anchor.x - (px - width / 2) / scale, y: anchor.y - (py - height / 2) / scale }
}

// A wheel turn's zoom factor, at the image viewer's sensitivity: about 15 % a notch.
export function wheelFactor(deltaY: number): number {
	return Math.exp(-deltaY * IMAGE_WHEEL_SENSITIVITY)
}

const NICE = [1, 2, 5] as const

// The scale bar: a round length (1, 2 or 5 × 10ⁿ metres) about `target` pixels long at `scale`.
export function scaleBar(scale: number, target: number): { metres: number; pixels: number } {
	const raw = target / scale
	const power = 10 ** Math.floor(Math.log10(raw))
	let metres = power

	for (const step of NICE) {
		if (step * power <= raw) metres = step * power
	}

	return { metres, pixels: metres * scale }
}
