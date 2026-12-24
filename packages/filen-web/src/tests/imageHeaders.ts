import { pngChunk } from "@/features/preview/imageEdit/lib/pngMeta"

// The leading bytes of an image of the given size, without any pixel data.

export function pngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
	const ihdr = new Uint8Array(13)
	const view = new DataView(ihdr.buffer)

	view.setUint32(0, width)
	view.setUint32(4, height)
	ihdr[8] = 8
	ihdr[9] = 6

	return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...pngChunk("IHDR", ihdr)])
}

export function jpegHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
	// SOI, a one-component SOF0, SOS.
	return new Uint8Array([
		...[0xff, 0xd8],
		...[0xff, 0xc0, 0, 11, 8, height >> 8, height & 0xff, width >> 8, width & 0xff, 1, 1, 0x11, 0],
		...[0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]
	])
}
