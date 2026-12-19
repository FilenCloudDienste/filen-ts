// A page drawn as an image file (Export as images): PNG or JPEG at a resolution, lowered when the page would pass the
// pixel budget (a poster-sized page at 300 ppi).

export type PdfPageImageFormat = "png" | "jpeg"

export const PDF_PAGE_IMAGE_FORMATS: readonly PdfPageImageFormat[] = ["png", "jpeg"]

export const PDF_PAGE_IMAGE_MIN_DPI = 36
export const PDF_PAGE_IMAGE_MAX_DPI = 600

// The JPEG quality pages are written with.
export const PDF_PAGE_IMAGE_JPEG_QUALITY = 90

// The heap a drawn page costs per pixel: its RGB pixels, the encoded file and the page's own images decoded, with the
// memory's growth steps. The budget's share for one page is the heap budget over this.
export const PDF_PAGE_IMAGE_BYTES_PER_PIXEL = 24

export function isPdfPageImageFormat(value: unknown): value is PdfPageImageFormat {
	return value === "png" || value === "jpeg"
}

// Pixels per point for a page of `width` × `height` points drawn at `dpi`, lowered so the image holds at most
// `maxPixels`.
export function pageImageScale(width: number, height: number, dpi: number, maxPixels: number): number {
	const scale = dpi / 72
	const area = width * height

	if (!(area > 0)) return scale

	return Math.min(scale, Math.sqrt(maxPixels / area))
}
