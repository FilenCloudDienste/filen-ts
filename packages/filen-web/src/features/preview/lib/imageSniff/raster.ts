import { sniffJxlUpright } from "@/features/preview/lib/imageSniff/jxl"
import { sniffQoi } from "@/features/preview/lib/imageSniff/qoi"
import { epsiSize } from "@/features/preview/lib/rasterCodecs/epsi"
import { heifSize } from "@/features/preview/imageEdit/lib/heifMeta"
import type { RasterFormat } from "@/features/preview/lib/rasterCodecs/raster"

type RasterHeader = { readonly width: number; readonly height: number } | null

const HEADERS: Readonly<Record<RasterFormat, (bytes: Uint8Array) => RasterHeader>> = {
	heic: heifSize,
	qoi: sniffQoi,
	jxl: bytes => sniffJxlUpright(bytes, bytes.length),
	epsi: epsiSize
}

// Read once per buffer: a viewer asks on every render, and a revisited slot gets the same cached buffer back. A buffer
// holds one file, so its format never changes.
const read = new WeakMap<Uint8Array, RasterHeader>()

// The size the header of an image the raster decode pool decodes names, upright as it is drawn, from the bytes in hand;
// null when it is not that format (or names no size).
export function rasterHeader(format: RasterFormat, bytes: Uint8Array): RasterHeader {
	const known = read.get(bytes)

	if (known !== undefined) {
		return known
	}

	const header = HEADERS[format](bytes)

	read.set(bytes, header)

	return header
}
