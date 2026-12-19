import { paintDrawingCanvas, type Canvas2DLike, type CanvasSized } from "../../core/drawingml/canvas"
import { drawingTheme } from "../../core/drawingml/color"
import { drawingDataOf } from "../../core/drawingml/data"
import { DrawingList } from "../../core/drawingml/displayList"
import { EMU_PER_PX } from "../../core/drawingml/reader"
import { convertSmartArt } from "../../core/drawingml/smartart"
import { newDiagramParts, smartArtSampleOutline } from "../../core/docx/objects/smartart"
import {
	SMARTART_PREVIEW_BOX as PREVIEW_BOX,
	SMARTART_PREVIEW_MAX_WIDTH as MAX_WIDTH,
	SMARTART_PREVIEW_MIN_WIDTH as MIN_WIDTH
} from "../../core/smartart/gallery/index"
import { OFFICE_THEME } from "../../core/docx/theme/index"
import { parseXml } from "../../core/xml/index"

// A gallery layout's preview for a document's Insert ▸ SmartArt menu: laid out over the layout's sample text exactly as
// the smartArt.insert command lays a new graphic out, drawn in the default Office theme's colours on a canvas of this
// realm. Answers what a presentation session's smartArtPreview does, so the presentation gallery's preview cache and
// canvas show it.

export interface SmartArtPreviewLayout {
	readonly uniqueId: string
	readonly source: "gallery" | "deck"
}

export interface SmartArtPreviewBitmap {
	readonly width: number
	readonly height: number
	close(): void
}

function surface(
	width: number,
	height: number
): { canvas: OffscreenCanvas | HTMLCanvasElement; context: Canvas2DLike<CanvasSized> } | undefined {
	if (typeof OffscreenCanvas !== "undefined") {
		const canvas = new OffscreenCanvas(width, height)
		const context = canvas.getContext("2d")

		return context === null ? undefined : { canvas, context: context as unknown as Canvas2DLike<CanvasSized> }
	}

	if (typeof document === "undefined") return undefined

	const canvas = document.createElement("canvas")

	canvas.width = width
	canvas.height = height

	const context = canvas.getContext("2d")

	return context === null ? undefined : { canvas, context: context as unknown as Canvas2DLike<CanvasSized> }
}

export async function docxSmartArtPreview(
	layout: SmartArtPreviewLayout,
	options: { readonly widthPx: number }
): Promise<SmartArtPreviewBitmap> {
	const width = Math.round(options.widthPx)

	if (!(width >= MIN_WIDTH && width <= MAX_WIDTH)) throw new RangeError("SmartArt preview width")

	const outline = layout.source === "gallery" ? smartArtSampleOutline(layout.uniqueId) : undefined
	const parts = outline === undefined ? undefined : newDiagramParts(layout.uniqueId, outline, PREVIEW_BOX.w, PREVIEW_BOX.h)

	if (parts === undefined) throw new RangeError("SmartArt layout")

	const list = new DrawingList()

	list.width = PREVIEW_BOX.w / EMU_PER_PX
	list.height = PREVIEW_BOX.h / EMU_PER_PX

	convertSmartArt(
		{ list, theme: drawingTheme(undefined, name => OFFICE_THEME.schemeColor(name)), images: () => undefined, effects: true },
		parseXml(parts.drawing),
		PREVIEW_BOX.w,
		PREVIEW_BOX.h
	)

	const height = Math.max(1, Math.round((width * PREVIEW_BOX.h) / PREVIEW_BOX.w))
	const target = surface(width, height)

	if (target === undefined) throw new RangeError("SmartArt preview canvas")

	const scale = width / list.width

	target.context.fillStyle = "#ffffff"
	target.context.fillRect(0, 0, width, height)
	paintDrawingCanvas(target.context, drawingDataOf(list), [scale, 0, 0, scale, 0, 0], { image: () => undefined })

	const canvas = target.canvas

	return "transferToImageBitmap" in canvas ? canvas.transferToImageBitmap() : createImageBitmap(canvas)
}
