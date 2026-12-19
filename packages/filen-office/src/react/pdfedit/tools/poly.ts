import { PDF_MAX_VERTICES, type PdfPoint } from "../../../core/pdfedit/annotations"
import { placementKey, startPlacement, type Placement } from "./placement"
import { snapAngle } from "./rectTools"
import { clampPoint, distance, TOOL_CLICK_SLOP, type ToolKey, type ToolPage, type ToolPointer, type ToolStep } from "./types"

// The vertex tools: polygons, clouds, polylines and the perimeter and area measurements. Each click adds a vertex (Shift
// snaps the edge from the previous one to 45°); a click on the last vertex again (a double click) or Enter finishes;
// on a closed path, a click on the first vertex closes it. Backspace drops the last vertex, Escape the whole path.
// With no path, Enter starts a keyboard placement of a default path (placement.ts: arrows move it, Alt+arrows resize
// it, Enter places it, Escape cancels).

export interface PolyPath {
	readonly page: number
	readonly points: readonly PdfPoint[]
	// Where the next vertex would go (the pointer), drawn as a rubber band.
	readonly hover: PdfPoint | null
}

export interface PolyState {
	readonly closed: boolean
	readonly path: PolyPath | null
	readonly placement: Placement | null
}

export interface PolyCommit {
	readonly page: number
	readonly points: readonly PdfPoint[]
}

// The default path's size (points) from the keyboard.
const POLY_SIZE = { width: 120, height: 80 } as const

export function polyTool(closed: boolean): PolyState {
	return { closed, path: null, placement: null }
}

function polyMinPoints(closed: boolean): number {
	return closed ? 3 : 2
}

function finish(state: PolyState): ToolStep<PolyState, PolyCommit> {
	const path = state.path

	if (path === null || path.points.length < polyMinPoints(state.closed)) return { state }

	return { state: { ...state, path: null }, commit: { page: path.page, points: path.points } }
}

// The point a pointer event puts a vertex at: inside the page, snapped from the last vertex while Shift is held.
function vertexAt(path: PolyPath | null, event: ToolPointer): PdfPoint {
	const point = clampPoint(event.point, event.box)
	const last = path?.points[path.points.length - 1]

	return event.shift === true && last !== undefined ? clampPoint(snapAngle(last, point), event.box) : point
}

// `slop`: how near (points) a click must land to a vertex to finish or close on it.
export function polyPointer(state: PolyState, event: ToolPointer, slop = TOOL_CLICK_SLOP): ToolStep<PolyState, PolyCommit> {
	const path = state.path

	if (path !== null && event.page !== path.page) return { state }

	switch (event.type) {
		case "down":
		case "cancel":
			return { state }
		case "move":
			return path === null ? { state } : { state: { ...state, path: { ...path, hover: vertexAt(path, event) } } }
		case "up": {
			const point = vertexAt(path, event)

			// A click drops a keyboard placement in progress and starts a path.
			if (path === null) return { state: { ...state, placement: null, path: { page: event.page, points: [point], hover: null } } }

			const first = path.points[0]
			const last = path.points[path.points.length - 1]

			if (state.closed && first !== undefined && path.points.length >= 3 && distance(first, point) <= slop) return finish(state)
			if (last !== undefined && distance(last, point) <= slop)
				return path.points.length >= polyMinPoints(state.closed) ? finish(state) : { state }
			if (path.points.length >= PDF_MAX_VERTICES) return finish(state)

			return { state: { ...state, path: { ...path, points: [...path.points, point], hover: point } } }
		}
	}
}

// The default path in `rect`: a triangle (closed) or a zigzag (open) spanning it.
export function defaultPolyPoints(closed: boolean, rect: readonly [number, number, number, number]): PdfPoint[] {
	const [x0, y0, x1, y1] = rect
	const middle = (x0 + x1) / 2

	return closed
		? [
				[middle, y0],
				[x1, y1],
				[x0, y1]
			]
		: [
				[x0, y1],
				[middle, y0],
				[x1, y1]
			]
}

export function polyKey(state: PolyState, key: ToolKey, target: ToolPage, at?: PdfPoint): ToolStep<PolyState, PolyCommit> {
	const path = state.path

	if (path === null) {
		const placement = state.placement

		if (placement === null)
			return key.key === "Enter" ? { state: { ...state, placement: startPlacement(target, POLY_SIZE, at) } } : { state }

		const step = placementKey(placement, key)

		if (step.state === placement && step.commit === undefined) return { state }

		return {
			state: { ...state, placement: step.state },
			...(step.commit === undefined ? {} : { commit: { page: placement.page, points: defaultPolyPoints(state.closed, step.commit) } })
		}
	}

	switch (key.key) {
		case "Enter":
			return finish(state)
		case "Escape":
			return { state: { ...state, path: null } }
		case "Backspace":
		case "Delete":
			return {
				state: { ...state, path: path.points.length <= 1 ? null : { ...path, points: path.points.slice(0, -1) } }
			}
		default:
			return { state }
	}
}

// The path as drawn: its vertices, then the pointer while it is somewhere else.
export function polyDraftPoints(path: PolyPath): readonly PdfPoint[] {
	const last = path.points[path.points.length - 1]

	return path.hover === null || (last !== undefined && last[0] === path.hover[0] && last[1] === path.hover[1])
		? path.points
		: [...path.points, path.hover]
}
