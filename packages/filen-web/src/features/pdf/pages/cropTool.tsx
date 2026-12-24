import { useEffect } from "react"
import type { CropRect } from "@filen/office/core/pdfedit/crop"
import type { PdfViewport } from "@filen/office/dom/pdf"
import { PdfCropBar, type PdfCropApply } from "@/features/pdf/pages/cropBar"
import { PdfCropOverlay } from "@/features/pdf/pages/cropOverlay"
import { usePagesView, usePdfPagesSurface, type PdfPagesSurfaceValue } from "@/features/pdf/pages/pagesSurfaceContext"
import { cropMargins, cropPages, hasMargins, pageCrop, sameBox, unrotateMargins } from "@/features/pdf/pages/pagesSurface.logic"
import { pdfAnnouncer } from "@/features/pdf/tools/liveRegion"
import type { PdfToolOverlayProps, PdfToolPanelProps } from "@/features/pdf/tools/registry"

// The crop tool's surfaces: handles on the current page (drag them, or Tab to them and use the arrows; Enter applies
// what the bar has chosen, like its Apply button, and does nothing while that is no page; Escape leaves) and the scope
// bar (this page, the selected pages, all, odd, even, a range; Remove white margins; delete what lies outside). The
// crop drawn on the page as the view shows it applies to each chosen page as margins off its box. It holds only for
// that page in that turn, is not applied while the pages change, and goes with the bar's choices when the tool closes.

// The page's box as the view shows it (points, the view's turn applied) and CSS px per point. The box counts the page's
// UserUnit in, as the engine's does; pdf.js's viewBox leaves it out.
function viewBounds(viewport: PdfViewport): { readonly bounds: CropRect; readonly scale: number } {
	const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = viewport.viewBox
	const quarter = Math.abs(viewport.rotation) % 180 === 90
	const width = Math.max(1, (quarter ? y1 - y0 : x1 - x0) * viewport.userUnit)
	const height = Math.max(1, (quarter ? x1 - x0 : y1 - y0) * viewport.userUnit)

	return { bounds: [0, 0, width, height], scale: viewport.width / width }
}

// Whether the editor has not answered every change yet: an undo or redo among them, which the controller does not see.
function editorBusy(snapshot: PdfPagesSurfaceValue["snapshot"]): boolean {
	return snapshot !== null && snapshot.pending > 0
}

// Whether the crop drawn on the current page was applied.
function apply({ controller, viewRotation, snapshot }: PdfPagesSurfaceValue, { pages, removeOutside }: PdfCropApply): boolean {
	const view = controller.getSnapshot()
	const crop = pageCrop(view.crop, view.current, viewRotation)

	// It would run after the changes still waiting, on pages other than the ones it was drawn on.
	if (view.changing || editorBusy(snapshot) || crop === null || pages.length === 0) return false

	const margins = cropMargins(crop.bounds, crop.rect)

	if (!hasMargins(margins)) return false

	controller.crop(pages, unrotateMargins(margins, viewRotation), removeOutside)

	return true
}

export function PdfCropToolOverlay({ context, page, viewport }: PdfToolOverlayProps) {
	const surface = usePdfPagesSurface()
	const view = usePagesView(surface.controller)
	const { controller } = surface
	const { bounds, scale } = viewBounds(viewport)
	const crop = pageCrop(view.crop, page, surface.viewRotation)
	// Drawn while the page read before a change still showed.
	const stale = crop !== null && !sameBox(crop.bounds, bounds)

	useEffect(() => {
		if (stale) controller.setCrop(null)
	}, [controller, stale])

	if (page !== view.current) return null

	return (
		<PdfCropOverlay
			bounds={bounds}
			scale={scale}
			rect={crop === null || stale ? bounds : crop.rect}
			onChange={next => {
				controller.setCrop({ page, bounds, rect: next, viewRotation: surface.viewRotation })
			}}
			onCommit={() => {
				const { cropOptions } = view
				const pages = cropPages(cropOptions, surface.document.numPages, page, [...view.selected])

				if (!stale && pages !== null && apply(surface, { pages, removeOutside: cropOptions.removeOutside })) context.finish()
			}}
			onCancel={() => {
				context.finish()
			}}
			onAnnounce={text => {
				pdfAnnouncer(context.swap).set(text)
			}}
		/>
	)
}

export function PdfCropToolPanel({ context }: PdfToolPanelProps) {
	const surface = usePdfPagesSurface()
	const view = usePagesView(surface.controller)
	const { controller, snapshot } = surface
	const crop = pageCrop(view.crop, view.current, surface.viewRotation)
	const drawn = crop !== null && hasMargins(cropMargins(crop.bounds, crop.rect))
	const touched = snapshot?.touched
	const canRedo = snapshot?.state.canRedo === true

	useEffect(
		() => () => {
			controller.endCrop()
		},
		[controller]
	)

	// An undo or redo turns and moves pages without the controller, and nothing in the page's box says so (a half turn
	// keeps it). Either one shows as a new revision with a redo to make before or after it.
	useEffect(() => {
		if (!canRedo) return

		controller.setCrop(null)

		return () => {
			controller.setCrop(null)
		}
	}, [controller, canRedo, touched])

	return (
		<PdfCropBar
			pageCount={surface.document.numPages}
			current={view.current}
			selected={[...view.selected].sort((a, b) => a - b)}
			options={view.cropOptions}
			onOptions={options => {
				controller.setCropOptions(options)
			}}
			canApply={drawn && !view.changing && !editorBusy(snapshot)}
			onRemoveMargins={pages => {
				controller.cropToContent(pages)
				context.finish()
			}}
			onApply={request => {
				if (apply(surface, request)) context.finish()
			}}
			onCancel={() => {
				context.finish()
			}}
		/>
	)
}
