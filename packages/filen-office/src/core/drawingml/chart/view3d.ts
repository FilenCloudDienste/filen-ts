import { D, type DrawingReader } from "../reader"
import type { Rect } from "./builder"
import type { Plot } from "./model"

// A 3D chart's view (c:view3D, §21.2.2.228) drawn as a parallel projection: bars are boxes swept along a depth vector
// turned by rotX and rotY, pies are discs tilted by rotX (their elevation) and turned by rotY. Perspective is not
// applied (right-angle axes).

export interface View3D {
	// Degrees.
	readonly rotX: number
	readonly rotY: number
	// The chart's depth, percent of a category's width.
	readonly depthPercent: number
	// A pie's height, percent of its default.
	readonly heightPercent: number
}

// Office's angles for a 3D chart whose c:view3D leaves them out: 15° and 20° for bars, a 30° elevation for pies.
const BAR_VIEW = { rotX: 15, rotY: 20 }
const PIE_VIEW = { rotX: 30, rotY: 0 }

// The longest depth drawn, a share of the plot's shorter side.
const MAX_DEPTH_SHARE = 1 / 3
// The lowest pie elevation drawn, degrees: flatter pies would show only their edge.
const MIN_ELEVATION = 10
// A pie's thickness at its default height, a share of its radius seen edge on.
const PIE_THICKNESS = 0.2

// The darkening of the faces a box shows beside its front: its top (or bottom) and its side, as black's alpha.
export const EDGE_SHADE = 0.15
export const SIDE_SHADE = 0.35

function value(reader: DrawingReader, view: number, local: string): number | undefined {
	const child = view < 0 ? -1 : reader.child(view, D.C, local)

	if (child < 0) return undefined

	const result = reader.number(child, "val", 0)

	return Number.isFinite(result) ? result : undefined
}

// The view of a c:chart's 3D plot `element` (bar3DChart, pie3DChart...); undefined for a flat plot.
export function readView3D(reader: DrawingReader, chart: number, element: string): View3D | undefined {
	if (element !== "bar3DChart" && element !== "pie3DChart") return undefined

	const view = reader.child(chart, D.C, "view3D")
	const fallback = element === "pie3DChart" ? PIE_VIEW : BAR_VIEW

	return {
		rotX: Math.max(-90, Math.min(90, value(reader, view, "rotX") ?? fallback.rotX)),
		rotY: (((value(reader, view, "rotY") ?? fallback.rotY) % 360) + 360) % 360,
		depthPercent: Math.max(20, Math.min(2000, value(reader, view, "depthPercent") ?? 100)),
		heightPercent: Math.max(5, Math.min(500, value(reader, view, "hPercent") ?? 100))
	}
}

// Where the back of a 3D bar plot lands relative to its front, px: the whole depth of its rows (one per series with
// standard grouping, else one), projected.
export interface BarDepth {
	readonly dx: number
	readonly dy: number
	readonly rows: number
	// Each bar's share of its row's depth (c:gapDepth spaces the rows).
	readonly fill: number
}

export function barDepth(view: View3D, plot: Plot, inner: Rect, categories: number): BarDepth | undefined {
	const rows = plot.grouping === "standard" ? Math.max(1, plot.series.length) : 1
	const band = (plot.horizontal ? inner.h : inner.w) / Math.max(1, categories)
	const total = (band * rows * view.depthPercent) / 100
	let dx = total * Math.sin((view.rotY * Math.PI) / 180)
	let dy = -total * Math.sin((view.rotX * Math.PI) / 180)
	const longest = Math.max(Math.abs(dx), Math.abs(dy))
	const limit = Math.min(inner.w, inner.h) * MAX_DEPTH_SHARE

	if (!(longest > 0.5)) return undefined
	if (longest > limit) {
		dx *= limit / longest
		dy *= limit / longest
	}

	return { dx, dy, rows, fill: 1 / (1 + Math.max(0, Math.min(500, plot.gapDepth)) / 100) }
}

// The plot rectangle left for the front of the bars once their depth is set aside.
export function depthInset(inner: Rect, depth: BarDepth): Rect {
	const w = Math.max(1, inner.w - Math.abs(depth.dx))
	const h = Math.max(1, inner.h - Math.abs(depth.dy))

	return {
		x: depth.dx < 0 ? inner.x + inner.w - w : inner.x,
		y: depth.dy < 0 ? inner.y + inner.h - h : inner.y,
		w,
		h
	}
}

// A 3D pie's tilt: its vertical squash (the sine of its elevation), its thickness as a share of its radius and its
// turn (degrees, added to the first slice's angle).
export interface PieTilt {
	readonly squash: number
	readonly thickness: number
	readonly turn: number
}

export function pieTilt(view: View3D): PieTilt {
	const elevation = (Math.max(MIN_ELEVATION, Math.abs(view.rotX)) * Math.PI) / 180

	return {
		squash: Math.sin(elevation),
		thickness: PIE_THICKNESS * Math.cos(elevation) * (view.heightPercent / 100),
		turn: view.rotY
	}
}
