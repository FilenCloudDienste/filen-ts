import { ZipError } from "./errors"
import type { ZipArchive, ZipEntry } from "./zipReader"

export type PictureSize = { readonly width: number; readonly height: number }

// The picture types whose header states a size (pictureSize), with the aliases packages declare them under.
const SIZED_PICTURE_TYPES: ReadonlySet<string> = new Set([
	"image/png",
	"image/jpeg",
	"image/jpg",
	"image/pjpeg",
	"image/gif",
	"image/bmp",
	"image/x-bmp",
	"image/x-ms-bmp"
])
// Largest picture whose header is read for its size.
export const MAX_SIZED_PICTURE_BYTES = 64 * 1024 * 1024
// Most of a streamed picture held while looking for its header: a JPEG's SOFn follows only its metadata segments
// (each under 64 KiB), so one with no SOFn in this much states no size rather than buffering the whole entry.
const MAX_STREAMED_HEADER_BYTES = 4 * 1024 * 1024

// A raster picture's size in points from its header: PNG (IHDR, pHYs), JPEG (SOFn, JFIF APP0), GIF and BMP.
export function pictureSize(bytes: Uint8Array): PictureSize | undefined {
	const size = pictureHeader(bytes, true)

	return size === "more" ? undefined : size
}

// pictureSize of the first bytes of a picture: "more" while the header may lie past them (`complete` false).
function pictureHeader(bytes: Uint8Array, complete: boolean): PictureSize | undefined | "more" {
	const u16 = (at: number): number => ((bytes[at] ?? 0) << 8) | (bytes[at + 1] ?? 0)
	const u32 = (at: number): number =>
		(bytes[at] ?? 0) * 0x1000000 + ((bytes[at + 1] ?? 0) << 16) + ((bytes[at + 2] ?? 0) << 8) + (bytes[at + 3] ?? 0)
	const le16 = (at: number): number => (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8)
	const le32 = (at: number): number => le16(at) + le16(at + 2) * 0x10000
	const points = (pixels: number, perInch: number): number => (pixels * 72) / (perInch > 0 ? perInch : 96)

	if (!complete && bytes.length < 4) return "more"

	if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
		const width = u32(16)
		const height = u32(20)
		let dpiX = 96
		let dpiY = 96
		let at = 8

		for (; at + 12 <= bytes.length && at < 1_048_576;) {
			const length = u32(at)
			const type = String.fromCharCode(bytes[at + 4] ?? 0, bytes[at + 5] ?? 0, bytes[at + 6] ?? 0, bytes[at + 7] ?? 0)

			if (type === "pHYs" && bytes[at + 16] === 1) {
				if (!complete && at + 17 > bytes.length) return "more"

				dpiX = u32(at + 8) * 0.0254
				dpiY = u32(at + 12) * 0.0254
			}

			if (type === "IDAT" || type === "IEND") break

			at += 12 + length
		}

		if (!complete && at + 12 > bytes.length && at < 1_048_576) return "more"

		return { width: points(width, dpiX), height: points(height, dpiY) }
	}

	if (bytes[0] === 0xff && bytes[1] === 0xd8) {
		let dpiX = 96
		let dpiY = 96

		for (let at = 2; at + 9 < bytes.length;) {
			if (bytes[at] !== 0xff) return undefined

			const marker = bytes[at + 1] ?? 0

			// Fill bytes: any number of FF may precede a marker.
			if (marker === 0xff) {
				while (bytes[at + 1] === 0xff) at++

				continue
			}

			// Standalone markers (TEM, RSTn, SOI) carry no length.
			if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
				at += 2

				continue
			}

			const length = u16(at + 2)

			// Start of scan, end of image, or no segment a decoder skips by its length (ITU-T T.81 §B.1.1): no frame
			// header came first.
			if (marker === 0xda || marker === 0xd9 || marker <= 0xbf || length < 2) return undefined

			if (marker === 0xe0 && bytes[at + 4] === 0x4a && bytes[at + 5] === 0x46 && (bytes[at + 11] === 1 || bytes[at + 11] === 2)) {
				if (!complete && at + 16 > bytes.length) return "more"

				const scale = bytes[at + 11] === 2 ? 2.54 : 1

				dpiX = u16(at + 12) * scale
				dpiY = u16(at + 14) * scale
			}

			if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
				return { width: points(u16(at + 7), dpiX), height: points(u16(at + 5), dpiY) }

			at += 2 + length
		}

		return complete ? undefined : "more"
	}

	if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
		if (!complete && bytes.length < 10) return "more"

		return { width: points(le16(6), 96), height: points(le16(8), 96) }
	}

	if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
		if (!complete && bytes.length < 46) return "more"
		// A 12-byte BITMAPCOREHEADER holds 16-bit sizes and no resolution.
		if (le32(14) === 12) return { width: points(le16(18), 96), height: points(le16(20), 96) }

		const perMeterX = le32(38)
		const perMeterY = le32(42)

		return { width: points(le32(18), perMeterX * 0.0254), height: points(Math.abs(le32(22) | 0), perMeterY * 0.0254) }
	}

	return undefined
}

// What `read` makes of an entry's first bytes, streamed chunk by chunk until it has enough ("more" asks for the
// next); `end` reads what the whole entry gave when it ends first. Undefined when the entry cannot be read.
export async function entryHead<T>(
	archive: ZipArchive,
	entry: ZipEntry,
	read: (bytes: Uint8Array) => T | "more",
	end: (bytes: Uint8Array) => T | undefined
): Promise<T | undefined> {
	let held: Uint8Array | undefined
	let length = 0

	try {
		for await (const chunk of archive.stream(entry)) {
			let bytes = chunk

			// A stream's chunk is its own only until the next is asked for: a header across chunks is copied.
			if (held !== undefined) {
				if (length + chunk.length > held.length) {
					const grown = new Uint8Array(Math.max(length + chunk.length, held.length * 2))

					grown.set(held.subarray(0, length))
					held = grown
				}

				held.set(chunk, length)
				length += chunk.length
				bytes = held.subarray(0, length)
			}

			const result = read(bytes)

			if (result !== "more") return result
			if (held === undefined) {
				held = chunk.slice()
				length = chunk.length
			}
		}
	} catch (error) {
		if (!(error instanceof ZipError)) throw error

		return undefined
	}

	return end(held === undefined ? new Uint8Array(0) : held.subarray(0, length))
}

// A package picture's own size from its header (the entry is streamed only until the header is in), or undefined
// for a type, size or picture that states none. `type` is the picture's media type when the package names one.
export async function entryPictureSize(archive: ZipArchive, entry: ZipEntry, type: string | undefined): Promise<PictureSize | undefined> {
	const named = type?.toLowerCase().split(";")[0]?.trim()

	if (entry.uncompressedSize > MAX_SIZED_PICTURE_BYTES || (named !== undefined && !SIZED_PICTURE_TYPES.has(named))) return undefined

	return entryHead(
		archive,
		entry,
		bytes => (bytes.length >= MAX_STREAMED_HEADER_BYTES ? pictureSize(bytes) : pictureHeader(bytes, false)),
		bytes => pictureSize(bytes)
	)
}
