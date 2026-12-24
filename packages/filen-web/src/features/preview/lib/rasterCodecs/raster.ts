// What the raster decode pool's own decoders give: the whole image as RGBA (straight alpha), and whether it carries
// alpha, which picks an edited copy's format. `data` is a fresh ArrayBuffer, never shared memory, so it transfers.
export interface DecodedRaster {
	width: number
	height: number
	data: Uint8ClampedArray<ArrayBuffer>
	hasAlpha: boolean
}

// The formats the pool decodes itself: HEIC (libheif), QOI (in-house), JPEG XL (libjxl, where the browser has no
// decoder of its own), an EPS file's EPSI preview (in-house).
export type RasterFormat = "heic" | "qoi" | "jxl" | "epsi"

// Whether any pixel is less than opaque: a decoder that hands back RGBA whatever the file holds says no more.
export function anyTranslucent(data: Uint8ClampedArray): boolean {
	for (let i = 3; i < data.length; i += 4) {
		if (data[i] !== 255) {
			return true
		}
	}

	return false
}

// A header naming more pixels than the decode's budget: refused before anything is allocated, so the decoder that
// refused it is as good as before. Told apart by name, which survives the worker boundary.
export class RasterBudgetError extends Error {
	override readonly name = "RasterBudgetError"
}

export function isRasterBudgetError(error: unknown): boolean {
	return error instanceof Error && error.name === "RasterBudgetError"
}

// A picture with transparency that was to become a JPEG, which holds none: nothing failed, the decoder is as good as
// before. Told apart by name as well.
export class TranslucentImageError extends Error {
	override readonly name = "TranslucentImageError"
}

export function isTranslucentImageError(error: unknown): boolean {
	return error instanceof Error && error.name === "TranslucentImageError"
}
