// Bringing what a page shows into view sideways, where the pages are wider than their view.

const MARGIN = 40

// What scrollSideways reads of a scroll container; structural, as ScrollBox (viewport.ts) is.
export interface SidewaysBox {
	readonly scrollLeft: number
	readonly clientWidth: number
}

// The scrollLeft that shows [from, to] (px in the scrolled content, `contentWidth` wide; `from` is where reading starts,
// so the greater one in right to left text): the current one while the range is in view or everything fits, else `edge`
// (the page's left edge) where the range is in view from there, else just far enough. A range wider than the view shows
// its start.
export function scrollSideways(view: SidewaysBox, contentWidth: number, edge: number, from: number, to: number): number {
	const { scrollLeft, clientWidth } = view

	if (clientWidth <= 0 || contentWidth <= clientWidth) return scrollLeft

	const left = Math.min(from, to)
	const right = Math.max(from, to)

	if (left >= scrollLeft && right < scrollLeft + clientWidth) return scrollLeft

	const margin = Math.min(MARGIN, clientWidth / 4)
	const atLeft = left - margin
	const atRight = right - clientWidth + margin
	let next = left < scrollLeft ? atLeft : atRight

	if (left >= edge && right <= edge + clientWidth - margin) next = edge
	else if (right - left > clientWidth - 2 * margin) next = from <= to ? atLeft : atRight

	return Math.max(0, Math.min(contentWidth - clientWidth, next))
}
