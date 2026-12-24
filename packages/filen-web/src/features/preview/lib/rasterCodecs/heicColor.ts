import { log } from "@/lib/log"
import { isWideGamutIcc } from "@/features/preview/imageEdit/lib/icc"
import { heifIcc } from "@/features/preview/imageEdit/lib/heifMeta"
import type { DecodedRaster } from "@/features/preview/lib/rasterCodecs/raster"

// libheif hands a HEIC's samples back in the file's own colour space (Display P3 on an iPhone), and an ImageData is sRGB
// unless told otherwise. Apart from heic.ts, whose decoder bundle a page never loads.

// The canvas colour space nearest to a HEIC's own, from its ICC profile. sRGB for a file without one, or one that cannot
// be read: the picture is still shown.
export function heicColorSpace(bytes: Uint8Array): PredefinedColorSpace {
	try {
		return isWideGamutIcc(heifIcc(bytes)) ? "display-p3" : "srgb"
	} catch (e) {
		log.warn("heic-metadata", e)

		return "srgb"
	}
}

// A decoded frame as ImageData in `colorSpace`; sRGB is what one is without settings.
export function rasterImageData(
	{ data, width, height }: Pick<DecodedRaster, "data" | "width" | "height">,
	colorSpace: PredefinedColorSpace
): ImageData {
	return colorSpace === "srgb" ? new ImageData(data, width, height) : new ImageData(data, width, height, { colorSpace })
}
