import { EMU_PER_PX } from "../../../core/drawingml/reader"
import type { Xfrm } from "../../../core/presentation/model"
import { boundsOf, unionBounds } from "./selection"

// How far a span (px from the view's start) scrolls to come into a view of `size`: to its nearest edge, not at all
// once it lies inside the view or covers it, so a span longer than the view never flips between its two ends.
export function nearestScroll(start: number, end: number, size: number): number {
	if ((start >= 0 && end <= size) || (start <= 0 && end >= size)) return 0

	return start < 0 === end - start <= size ? start : end - size
}

// In client px.
export interface ClientBox {
	readonly left: number
	readonly top: number
	readonly right: number
	readonly bottom: number
}

// Scrolls `view` just enough to show `box`.
function scrollToShow(view: Element, box: ClientBox): void {
	const from = view.getBoundingClientRect()
	const x = from.left + view.clientLeft
	const y = from.top + view.clientTop
	const dx = nearestScroll(box.left - x, box.right - x, view.clientWidth)
	const dy = nearestScroll(box.top - y, box.bottom - y, view.clientHeight)

	if (dx !== 0) view.scrollLeft += dx
	if (dy !== 0) view.scrollTop += dy
}

// Scrolls what `element` scrolls in (the notes pane, a zoomed slide's view) just enough to show `box`.
// Nothing scrolls for a slide at Fit: its view shows it whole.
export function revealRect(element: Element, box: ClientBox): void {
	for (let view = element.parentElement; view !== null; view = view.parentElement) {
		const { overflowX, overflowY } = getComputedStyle(view)

		if ([overflowX, overflowY].some(overflow => overflow === "auto" || overflow === "scroll")) {
			scrollToShow(view, box)

			return
		}

		if (view.hasAttribute("data-fo-slide-view")) return
	}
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
	const at = layer.getBoundingClientRect()
	const x = at.left + inset
	const y = at.top + inset

	scrollToShow(view, {
		left: x + bounds.x * k - margin,
		top: y + bounds.y * k - margin,
		right: x + bounds.r * k + margin,
		bottom: y + bounds.b * k + margin
	})
}
