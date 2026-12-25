import { hitAxis, type AxisView } from "./view"

// A pointer drag (a selection, the fill handle, a touch handle, the selection's border) past the edge of the grid's
// scrolled part, on one axis. Past the end the grid scrolls on. Before the start (over the frozen panes, the headers,
// or off the grid) it scrolls back only for a drag that began in the scrolled part, and only while some of it is
// scrolled away; else the drag takes the line under the pointer, the frozen ones included.

// Whether the scrolled part holds the start of a drag, on each axis.
export interface DragStart {
	readonly rows: boolean
	readonly cols: boolean
}

// `index`: the line the drag begins on, with its pointer `at`. A split's panes may both show it: the pointer tells.
export function startsScrolled(view: AxisView, at: number, index: number): boolean {
	return view.split ? at >= view.header + view.frozenSize : index >= view.frozenEnd
}

// How far past the edge, in pixels, the drag scrolls towards; 0: not at all.
export function dragOvershoot(view: AxisView, at: number, scrolled: boolean): number {
	const start = view.header + view.frozenSize

	return at > view.view ? at - view.view : at < start && scrolled && view.scroll > 0 ? at - start : 0
}

// The line the drag reaches outside the scrolled part; null inside it, where that is the one under the pointer.
export function dragEdge(view: AxisView, at: number, scrolled: boolean): number | null {
	if (at > view.view) return view.last
	if (at >= view.header + view.frozenSize) return null
	if (scrolled && view.scroll > 0) return view.first

	const hit = hitAxis(view, at)

	if (hit?.part === "frozen") return hit.index
	if (view.frozen === 0) return view.first

	// A split's leading pane may start past the first line of the trailing one.
	return scrolled ? Math.min(view.frozenFirst, view.first) : view.frozenFirst
}
