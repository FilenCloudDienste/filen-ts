import type { PdfLayer } from "./layers"

// The PDF viewer's controls as serialisable commands and state, like the DOCX viewer's: an app renders its own
// toolbar from the state and sends commands back (directly on web, over the bridge from a native toolbar on
// mobile). Plus the page geometry the viewer lays pages out with, framework-free.

// Pages render at this scale at 100 % (pdf.js scale 1 is 72 dpi, small next to a 96 dpi screen's text).
export const PDF_BASE_SCALE = 1.5
export const PDF_MIN_SCALE = 0.5
// 1600 %: large drawings (A0 plans, maps) are read zoomed far in; past it a page's box outgrows what browsers lay out.
export const PDF_MAX_SCALE = 24
// Per wheel delta unit, as a factor (exp), so a wheel notch zooms by the same ratio at every scale.
export const PDF_ZOOM_WHEEL_SENSITIVITY = 0.001

// Gap between the two pages of a spread (pdf.css's .fo-pdf-column[data-spread] column gap).
export const PDF_SPREAD_GAP_PX = 8

// A page renders once it is this close to the view, and its canvas is released once it is further than the
// evict margin. The gap is hysteresis: one shared threshold would render and evict a page sitting at it again
// and again.
export const PDF_PAGE_RENDER_MARGIN_PX = 400
export const PDF_PAGE_EVICT_MARGIN_PX = 1200

export type PdfViewerCommand =
	| { readonly type: "page.previous" }
	| { readonly type: "page.next" }
	| { readonly type: "page.first" }
	| { readonly type: "page.last" }
	// 1-based. `left` and `top` (PDF user space, a resolved destination's point) go to the view's top-left
	// corner; without `top` the page's top does.
	// `instant`: jump there without a smooth scroll (a host restoring a position, not a user's step).
	| {
			readonly type: "page.goto"
			readonly page: number
			readonly left?: number | null
			readonly top?: number | null
			readonly instant?: boolean
	  }
	| { readonly type: "zoom.in" }
	| { readonly type: "zoom.out" }
	// pdf.js scale (PDF_BASE_SCALE is 100 %).
	| { readonly type: "zoom.set"; readonly scale: number }
	// Adds `delta` to the scale on screen (wheel and pinch gestures, which arrive faster than renders).
	| { readonly type: "zoom.by"; readonly delta: number }
	// The page in view fits the view's width, or all of it the view; kept as the view resizes or turns.
	| { readonly type: "zoom.fitWidth" }
	| { readonly type: "zoom.fitPage" }
	// Every page turns 90° (on top of its own /Rotate).
	| { readonly type: "rotate.clockwise" }
	| { readonly type: "rotate.counterClockwise" }
	| { readonly type: "find.open" }
	| { readonly type: "find.close" }
	| { readonly type: "find.query"; readonly query: string; readonly caseSensitive?: boolean }
	| { readonly type: "find.next" }
	| { readonly type: "find.previous" }
	// Pages side by side: "odd" spreads start on odd pages (1-2, 3-4), "even" show page 1 alone as a cover (1, 2-3).
	| { readonly type: "view.spread"; readonly mode: PdfSpreadMode }
	// Full screen, one page at a time fitted to the screen; leaving full screen (Escape) ends it.
	| { readonly type: "view.presentation" }
	// Shows or hides an optional content group (a layer), by its id in PdfViewerState.layers.
	| { readonly type: "layer.toggle"; readonly id: string }

export type PdfViewerCommandType = PdfViewerCommand["type"]

export type PdfZoomMode = "fitWidth" | "fitPage" | "custom"

export type PdfSpreadMode = "none" | "odd" | "even"

export const PDF_SPREAD_MODES: readonly PdfSpreadMode[] = ["none", "odd", "even"]

// The zoom menu's steps, in percent (those within PDF_MIN_SCALE..PDF_MAX_SCALE).
export const PDF_ZOOM_PRESETS: readonly number[] = [50, 75, 100, 125, 150, 200, 250, 400, 800, 1600]

// Room left around a fitted page: the page column's gap above and below, and a little at the sides.
export const PDF_FIT_MARGIN_PX = 16

export interface PdfViewerState {
	// 1-based page most in view.
	readonly page: number
	readonly pageCount: number
	readonly scale: number
	// Percent of PDF_BASE_SCALE.
	readonly zoom: number
	readonly zoomMode: PdfZoomMode
	// Added to every page's own /Rotate: 0, 90, 180 or 270.
	readonly rotation: number
	readonly spread: PdfSpreadMode
	// Full screen, a page at a time.
	readonly presenting: boolean
	// The document's optional content groups in its /Order (empty without any).
	readonly layers: readonly PdfLayer[]
	readonly find: {
		readonly open: boolean
		readonly query: string
		readonly caseSensitive: boolean
		// False while the query is being searched.
		readonly done: boolean
		// The matches found so far: while not `done`, a search under way adds to them.
		readonly count: number
		// There are more matches than `count` (PDF_FIND_LIMIT).
		readonly capped: boolean
		// Index of the current match, or -1.
		readonly active: number
	}
}

export function isPdfCommandEnabled(state: PdfViewerState, type: PdfViewerCommandType): boolean {
	switch (type) {
		case "page.previous":
		case "page.first":
			return state.page > 1
		case "page.next":
		case "page.last":
			return state.page < state.pageCount
		case "zoom.in":
			return state.scale < PDF_MAX_SCALE
		case "zoom.out":
			return state.scale > PDF_MIN_SCALE
		case "find.next":
		case "find.previous":
			return state.find.open && state.find.count > 0
		case "layer.toggle":
			return state.layers.length > 0
		default:
			return true
	}
}

export function clampPdfScale(scale: number): number {
	return Math.min(PDF_MAX_SCALE, Math.max(PDF_MIN_SCALE, scale))
}

// The +/- steps walk PDF_ZOOM_PRESETS (the next preset strictly that way from wherever a wheel zoom left the
// scale), then the end of the range.
export function pdfStepZoomScale(current: number, direction: 1 | -1): number {
	const percent = (current / PDF_BASE_SCALE) * 100
	const epsilon = 1e-6

	if (direction > 0) {
		for (const preset of PDF_ZOOM_PRESETS) {
			if (preset > percent + epsilon) return pdfPercentScale(preset)
		}

		return PDF_MAX_SCALE
	}

	for (let i = PDF_ZOOM_PRESETS.length - 1; i >= 0; i--) {
		const preset = PDF_ZOOM_PRESETS[i]

		if (preset !== undefined && preset < percent - epsilon) return pdfPercentScale(preset)
	}

	return PDF_MIN_SCALE
}

export function pdfWheelZoomScale(current: number, deltaY: number): number {
	return clampPdfScale(current * Math.exp(-deltaY * PDF_ZOOM_WHEEL_SENSITIVITY))
}

// A zoom menu percent as a scale.
export function pdfPercentScale(percent: number): number {
	return clampPdfScale((percent / 100) * PDF_BASE_SCALE)
}

// The scale that fits a page (`width` × `height` at scale 1, already turned) into the view: its width, or all of
// it. "auto", a document's opening zoom, fits a portrait page's width or all of a landscape page, and never
// enlarges past 100 % (PDF_BASE_SCALE). A view not laid out yet keeps the current scale. `across` pages share the
// width (a spread's two, PDF_SPREAD_GAP_PX apart).
export function pdfFitScale(
	mode: "fitWidth" | "fitPage" | "auto",
	width: number,
	height: number,
	viewWidth: number,
	viewHeight: number,
	current: number,
	across: 1 | 2 = 1
): number {
	const room = viewWidth - 2 * PDF_FIT_MARGIN_PX - (across - 1) * PDF_SPREAD_GAP_PX

	if (width <= 0 || height <= 0 || room <= 0) return current

	if (mode === "auto") {
		const fitted = pdfFitScale(across * width > height ? "fitPage" : "fitWidth", width, height, viewWidth, viewHeight, current, across)

		return clampPdfScale(Math.min(fitted, PDF_BASE_SCALE))
	}

	const byWidth = room / (across * width)

	if (mode === "fitWidth") return clampPdfScale(byWidth)

	const roomY = viewHeight - 2 * PDF_FIT_MARGIN_PX

	return roomY <= 0 ? clampPdfScale(byWidth) : clampPdfScale(Math.min(byWidth, roomY / height))
}

// The first page of the spread `page` is in (1-based).
export function pdfSpreadStart(page: number, mode: PdfSpreadMode): number {
	if (mode === "none") return page

	if (mode === "odd") return page - ((page - 1) % 2)

	return page === 1 ? 1 : page - (page % 2)
}

// The page a Next or Previous goes to from `page`: the first page of the next or previous spread (a page in single
// view), within 1..count.
export function pdfStepPage(page: number, direction: 1 | -1, mode: PdfSpreadMode, count: number): number {
	const start = pdfSpreadStart(page, mode)
	let target: number

	if (direction > 0) target = mode === "none" ? page + 1 : mode === "even" && start === 1 ? 2 : start + 2
	else target = mode === "none" ? page - 1 : pdfSpreadStart(Math.max(1, start - 1), mode)

	return Math.min(Math.max(1, target), Math.max(1, count))
}

// The view's turn after a 90° step, in 0..270.
export function pdfRotate(rotation: number, direction: 1 | -1): number {
	return (((rotation + direction * 90) % 360) + 360) % 360
}

// A page's rotation on screen: its own /Rotate plus the view's turn.
export function pdfPageRotation(own: number, rotation: number): number {
	return (((own + rotation) % 360) + 360) % 360
}

export function pdfZoomPercent(scale: number): number {
	return Math.round((scale / PDF_BASE_SCALE) * 100)
}

// A page whose painted canvas went stale on a zoom keeps showing it, stretched, and renders again this long after
// the last zoom step: a pinch or a Ctrl+wheel sends steps far faster than a page renders.
export const PDF_ZOOM_RENDER_DELAY_MS = 120

// The page taking the most of the view's height, or null when none is in view (keep the current one). Pages 1..count
// stack top to bottom; `edges` gives a page's top and bottom on the view's axis (null: not laid out). A binary
// search finds the first page ending below the view's top, so a scroll reads O(log n + pages in view) boxes. A tie
// keeps the upper page.
export function pdfPageInView(
	count: number,
	edges: (page: number) => readonly [number, number] | null,
	viewTop: number,
	viewBottom: number
): number | null {
	let low = 1
	let high = count

	while (low < high) {
		const middle = (low + high) >>> 1
		const box = edges(middle)

		if (box === null) return null

		if (box[1] <= viewTop) low = middle + 1
		else high = middle
	}

	let best: number | null = null
	let bestHeight = 0

	for (let page = low; page <= count; page++) {
		const box = edges(page)

		if (box === null || box[0] >= viewBottom) break

		const height = Math.min(box[1], viewBottom) - Math.max(box[0], viewTop)

		if (height > bestHeight) {
			best = page
			bestHeight = height
		}
	}

	return best
}

export interface PdfCanvasDims {
	readonly bufferWidth: number
	readonly bufferHeight: number
	readonly cssWidth: number
	readonly cssHeight: number
}

// The canvas's backing store scales with the device pixel ratio for a sharp bitmap; its CSS box stays the
// viewport's size. Whole pixels: a fractional buffer leaves a transparent 1px gutter in some browsers.
export function pdfCanvasDims(viewportWidth: number, viewportHeight: number, devicePixelRatio: number): PdfCanvasDims {
	const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1

	return {
		bufferWidth: Math.floor(viewportWidth * ratio),
		bufferHeight: Math.floor(viewportHeight * ratio),
		cssWidth: Math.floor(viewportWidth),
		cssHeight: Math.floor(viewportHeight)
	}
}

// The ratio to render at: the device pixel ratio, lowered so the canvas stays within `maxBytes` (4 bytes a
// pixel). A large page zoomed in on a high-density screen would otherwise allocate hundreds of megabytes.
export function pdfRenderRatio(viewportWidth: number, viewportHeight: number, devicePixelRatio: number, maxBytes: number): number {
	const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1
	const bytes = viewportWidth * viewportHeight * ratio * ratio * 4

	if (!(bytes > maxBytes) || viewportWidth <= 0 || viewportHeight <= 0) return ratio

	return Math.sqrt(maxBytes / (viewportWidth * viewportHeight * 4))
}

// The part of a page (its CSS box from 0,0) a detail canvas covers: the part in view, `PDF_DETAIL_MARGIN` of its
// size more on every side within the page, so a small scroll stays covered. Whole pixels. Null when none of the page
// is in view. A margin that would pass `maxBytes` at `ratio` is dropped (the part in view alone renders, at a lower
// ratio if need be: pdfRenderRatio).
export const PDF_DETAIL_MARGIN = 0.5

export function pdfDetailRegion(pageWidth: number, pageHeight: number, visible: PdfBox, ratio: number, maxBytes: number): PdfBox | null {
	const left = Math.max(0, visible.left)
	const top = Math.max(0, visible.top)
	const right = Math.min(pageWidth, visible.left + visible.width)
	const bottom = Math.min(pageHeight, visible.top + visible.height)

	if (!(right > left) || !(bottom > top)) return null

	const padX = (right - left) * PDF_DETAIL_MARGIN
	const padY = (bottom - top) * PDF_DETAIL_MARGIN
	const wide = {
		left: Math.floor(Math.max(0, left - padX)),
		top: Math.floor(Math.max(0, top - padY)),
		right: Math.ceil(Math.min(pageWidth, right + padX)),
		bottom: Math.ceil(Math.min(pageHeight, bottom + padY))
	}
	const r = ratio > 0 ? ratio : 1
	const box =
		(wide.right - wide.left) * (wide.bottom - wide.top) * r * r * 4 <= maxBytes
			? wide
			: {
					left: Math.floor(left),
					top: Math.floor(top),
					right: Math.ceil(right),
					bottom: Math.ceil(bottom)
				}

	return { left: box.left, top: box.top, width: box.right - box.left, height: box.bottom - box.top }
}

// `outer` holds all of `inner`.
export function pdfBoxCovers(outer: PdfBox, inner: PdfBox): boolean {
	return (
		inner.left >= outer.left &&
		inner.top >= outer.top &&
		inner.left + inner.width <= outer.left + outer.width &&
		inner.top + inner.height <= outer.top + outer.height
	)
}

// The render transform for pdfCanvasDims' buffer scale.
export function pdfRenderTransform(devicePixelRatio: number): [number, number, number, number, number, number] {
	const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1

	return [ratio, 0, 0, ratio, 0, 0]
}

export interface PdfBox {
	readonly left: number
	readonly top: number
	readonly width: number
	readonly height: number
}

// convertToViewportPoint returns the corners in no set order (the y axis flips).
export function pdfBox(x1: number, y1: number, x2: number, y2: number): PdfBox {
	return { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) }
}
