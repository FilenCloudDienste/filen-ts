import { EMU_PER_PX } from "../../../core/drawingml/reader"
import type { Xfrm } from "../../../core/presentation/model"
import { boundsOf, unionBounds } from "./selection"

// How far a span (px from the view's start) scrolls to come into a view of `size`: to its nearest edge, not at all
// once it lies inside the view or covers it, so a span longer than the view never flips between its two ends.
export function nearestScroll(start: number, end: number, size: number): number {
	if ((start >= 0 && end <= size) || (start <= 0 && end >= size)) return 0

	return start < 0 === end - start <= size ? start : end - size
}

// Scrolls a zoomed slide's view (SlideView's [data-fo-zoomed]; at Fit there is none) just enough to show `boxes`, with
// `margin` px around them for their handles. `layer` is in the view, the slide's corner `inset` px inside its own.
// Only the view scrolls, never what holds it.
export function revealBoxes(layer: Element | null, boxes: readonly Xfrm[], scale: number, inset: number, margin: number): void {
	const view = layer?.closest("[data-fo-zoomed]")

	if (layer === null || view === null || view === undefined || !(scale > 0)) return

	const bounds = unionBounds(boxes.map(boundsOf))

	if (bounds === undefined) return

	const k = scale / EMU_PER_PX
	const from = view.getBoundingClientRect()
	const at = layer.getBoundingClientRect()
	const x = at.left + inset - from.left - view.clientLeft
	const y = at.top + inset - from.top - view.clientTop
	const dx = nearestScroll(x + bounds.x * k - margin, x + bounds.r * k + margin, view.clientWidth)
	const dy = nearestScroll(y + bounds.y * k - margin, y + bounds.b * k + margin, view.clientHeight)

	if (dx !== 0) view.scrollLeft += dx
	if (dy !== 0) view.scrollTop += dy
}
