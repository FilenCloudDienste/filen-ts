import type * as Mupdf from "mupdf"
import type { PdfMemoryProfile } from "../../core/pdfedit/budget"
import {
	isPdfPageImageFormat,
	PDF_PAGE_IMAGE_BYTES_PER_PIXEL,
	PDF_PAGE_IMAGE_JPEG_QUALITY,
	PDF_PAGE_IMAGE_MAX_DPI,
	PDF_PAGE_IMAGE_MIN_DPI,
	pageImageScale,
	type PdfPageImageFormat
} from "../../core/pdfedit/pageImage"
import { checkPage } from "./commands/types"
import { PdfEngineRefusal } from "./context"
import { withShownPage } from "./fillSign/shownPage"
import { drawPendingRedactions } from "./redact/print"
import type { PdfRequestHandler } from "./requests"

// A page of the document as it now stands drawn as an image file (Export as images): its crop box with its
// annotations and form fields as shown, except redaction marks not yet applied, which are filled as in print, at `dpi`
// (lowered to the memory budget's pixels), written as PNG or JPEG. The file carries its resolution. Only with owner
// access (an unencrypted document has it): the image files are written unencrypted, so they would carry the pages past
// the password and the author's print restriction.

export interface PdfPageImageArgs {
	// 0-based.
	readonly page: number
	readonly format: PdfPageImageFormat
	readonly dpi: number
	readonly memory: PdfMemoryProfile
}

export interface PdfPageImage {
	// The file's bytes (transferred).
	readonly bytes: Uint8Array<ArrayBuffer>
	readonly width: number
	readonly height: number
	// The resolution drawn at: `dpi`, or lower for a page past the budget.
	readonly dpi: number
}

export const PAGE_IMAGE_REQUESTS: { readonly pageImage: PdfRequestHandler<"pageImage"> } = {
	pageImage: (context, { page, format, dpi, memory }) => {
		const { mupdf } = context
		const { document, edit } = context.open()

		if (edit === null) throw new PdfEngineRefusal("badRequest", "the document is not open for editing")
		if (!edit.restrictions.owner) throw new PdfEngineRefusal("notAllowed", "page images need owner access")

		checkPage(document, page, "no such page")

		if (
			!isPdfPageImageFormat(format) ||
			typeof dpi !== "number" ||
			!(dpi >= PDF_PAGE_IMAGE_MIN_DPI && dpi <= PDF_PAGE_IMAGE_MAX_DPI) ||
			typeof memory.heapBudget !== "number" ||
			!(memory.heapBudget > 0)
		)
			throw new PdfEngineRefusal("badRequest")

		try {
			return withShownPage(document, page, ({ page: loaded, runAnnotations }) => {
				const [x0 = 0, y0 = 0, x1 = 0, y1 = 0] = loaded.getBounds()
				const scale = pageImageScale(x1 - x0, y1 - y0, dpi, Math.floor(memory.heapBudget / PDF_PAGE_IMAGE_BYTES_PER_PIXEL))
				const ctm: Mupdf.Matrix = [scale, 0, 0, scale, 0, 0]
				const pixmap = loaded.toPixmap(ctm, mupdf.ColorSpace.DeviceRGB, false, false)

				try {
					const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap)

					try {
						runAnnotations(device, ctm)
						drawPendingRedactions(mupdf, loaded, device, ctm)
						device.close()
					} finally {
						device.destroy()
					}

					const drawn = Math.round(scale * 72)

					pixmap.setResolution(drawn, drawn)

					const bytes = (format === "png" ? pixmap.asPNG() : pixmap.asJPEG(PDF_PAGE_IMAGE_JPEG_QUALITY, false)).slice()

					return {
						value: { bytes, width: pixmap.getWidth(), height: pixmap.getHeight(), dpi: drawn },
						transfer: [bytes.buffer]
					}
				} finally {
					pixmap.destroy()
				}
			})
		} finally {
			// The page's decoded images are not needed for the next page.
			mupdf.shrinkStore(50)
		}
	}
}
