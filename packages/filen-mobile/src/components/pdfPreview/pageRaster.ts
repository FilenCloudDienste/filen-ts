import { PDF_MAX_PAGE_CANVAS_BYTES } from "@/components/pdfPreview/constants"

/**
 * Page geometry, and re-drawing a page's pixels after a zoom without touching anything else on the page.
 *
 * Kept free of pdfjs imports, and out of the viewer component, so it is testable against stubs.
 */

type Viewport = { width: number; height: number; scale: number }

/** The part of pdf.js's RenderTask this module uses. */
export type RasterTask = { promise: Promise<unknown>; cancel: () => void }

/** A re-draw in progress: `canvas` is detached until the task has finished. */
export type PendingRaster = { canvas: HTMLCanvasElement; ratio: number; task: RasterTask }

/** What a zoom needs to know about a page. */
export type RasterEntry = {
	container: HTMLElement
	canvas: HTMLCanvasElement | null
	viewport: Viewport | null
	// Set once the first drawing and both layers are done. Until then the page is left alone: cancelling
	// the drawing it waits for would leave it without its layers.
	settled: boolean
	// Backing-store pixels per CSS pixel the canvas was drawn at, or last tried to be.
	ratio: number
	pendingRaster: PendingRaster | null
}

/** The CSS scale that fits a page of `pageWidth` to the container, or `fallback` before there is a layout. */
export function pageScale(containerWidth: number, pageWidth: number, fallback: number): number {
	return containerWidth > 0 && pageWidth > 0 ? containerWidth / pageWidth : fallback
}

/**
 * Backing-store resolution. Full device pixel ratio — an earlier cap of 2 threw away a third of the
 * resolution on a 3x screen and made every page look soft — multiplied by how far the user has pinched in,
 * so zooming re-rasterises instead of stretching the bitmap it already had. Bounded by total backing-store
 * bytes, with no floor: on an extreme page the byte cap has to be allowed to pull the ratio below device
 * scale, or the cap it exists to enforce is simply ignored.
 */
export function rasterRatio(viewport: Viewport, zoom: number): number {
	const maxRatio = Math.sqrt(PDF_MAX_PAGE_CANVAS_BYTES / 4 / Math.max(viewport.width * viewport.height, 1))

	return Math.min((globalThis.devicePixelRatio || 1) * zoom, maxRatio)
}

export function createPageCanvas(viewport: Viewport, ratio: number): HTMLCanvasElement {
	const canvas = document.createElement("canvas")

	canvas.width = Math.floor(viewport.width * ratio)
	canvas.height = Math.floor(viewport.height * ratio)

	return canvas
}

/** A detached canvas keeps its full backing store until GC; zeroing it frees the bitmap now. */
export function freeCanvas(canvas: HTMLCanvasElement | null): void {
	if (canvas) {
		canvas.width = 0
		canvas.height = 0
	}
}

/** Stops a re-draw in progress and frees its canvas. The canvas on screen stays. */
export function cancelPendingRaster(entry: RasterEntry): void {
	const pending = entry.pendingRaster

	if (pending) {
		entry.pendingRaster = null
		pending.task.cancel()
		freeCanvas(pending.canvas)
	}
}

/** How far a page is from the middle of what is on screen; 0 for a page that covers it. */
function distanceFromScreenCentre({ container }: RasterEntry): number {
	const viewport = globalThis.visualViewport
	const centre = (viewport?.offsetTop ?? 0) + (viewport?.height ?? globalThis.innerHeight) / 2
	const rect = container.getBoundingClientRect()

	return Math.max(rect.top - centre, centre - rect.bottom, 0)
}

/**
 * Brings the canvases of finished pages to the resolution of the current zoom. The text and form layers do
 * not depend on the zoom and stay as they are, along with a focused field and a text selection.
 *
 * One page at a time, nearest first: old and new canvas exist together until the swap, so this bounds the
 * extra memory to a single canvas.
 */
export function createZoomRasteriser<T extends RasterEntry>({
	entries,
	zoom,
	draw,
	onError
}: {
	entries: () => Iterable<T>
	zoom: () => number
	draw: (entry: T, canvas: HTMLCanvasElement, scale: number) => RasterTask
	onError: (entry: T, error: unknown) => void
}): () => Promise<void> {
	let running = false

	const outdated = (entry: T): entry is T & { canvas: HTMLCanvasElement; viewport: Viewport } =>
		entry.settled && entry.canvas !== null && entry.viewport !== null && rasterRatio(entry.viewport, zoom()) !== entry.ratio

	const nearestOutdated = () => {
		let nearest: { entry: T & { canvas: HTMLCanvasElement; viewport: Viewport }; distance: number } | null = null

		for (const entry of entries()) {
			if (!outdated(entry)) {
				continue
			}

			const distance = distanceFromScreenCentre(entry)

			if (nearest === null || distance < nearest.distance) {
				nearest = {
					entry,
					distance
				}
			}
		}

		return nearest?.entry ?? null
	}

	return async () => {
		// Superseded by a later zoom. The run in progress picks the page up again if it still needs it.
		for (const entry of entries()) {
			if (entry.pendingRaster && entry.viewport && rasterRatio(entry.viewport, zoom()) !== entry.pendingRaster.ratio) {
				cancelPendingRaster(entry)
			}
		}

		if (running) {
			return
		}

		running = true

		try {
			for (let entry = nearestOutdated(); entry !== null; entry = nearestOutdated()) {
				const ratio = rasterRatio(entry.viewport, zoom())
				const canvas = createPageCanvas(entry.viewport, ratio)
				let pending: PendingRaster | null = null

				try {
					pending = {
						canvas,
						ratio,
						task: draw(entry, canvas, entry.viewport.scale * ratio)
					}

					entry.pendingRaster = pending

					await pending.task.promise
				} catch (error) {
					// Anything but a cancellation from here. The page keeps the canvas it has, and is not
					// tried again at this ratio.
					if (pending === null || entry.pendingRaster === pending) {
						entry.pendingRaster = null
						entry.ratio = ratio

						freeCanvas(canvas)
						onError(entry, error)
					}

					continue
				}

				// Released, or superseded, while the last frame was drawn; cancelPendingRaster freed the canvas.
				if (entry.pendingRaster !== pending) {
					continue
				}

				const previous = entry.canvas

				entry.pendingRaster = null
				entry.ratio = ratio
				entry.canvas = canvas

				previous.replaceWith(canvas)
				freeCanvas(previous)
			}
		} finally {
			running = false
		}
	}
}
