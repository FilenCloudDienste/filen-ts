import { describe, expect, it } from "vitest"
import { bytesSource, imageDimensions, ZipArchive } from "../core/opc/index"
import { entryPictureSize, pictureSize, type PictureSize } from "../core/opc/pictureSize"
import { buildZip } from "./zipBuilder"

// A picture's size in points from its header, whole and streamed from a zip entry, for the header forms the formats
// allow besides the common ones.

const SOI = [0xff, 0xd8]
const APP0 = [0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 1, 0, 96, 0, 96, 0, 0]
const SOF0 = [0xff, 0xc0, 0, 11, 8, 0, 50, 0, 100, 1, 1, 0x11, 0]
const EOI = [0xff, 0xd9]
const JPEG = Uint8Array.from([...SOI, ...APP0, ...SOF0, ...EOI])
// 100 × 50 pixels at 96 per inch.
const POINTS: PictureSize = { width: 75, height: 37.5 }

// A 100 × 50 bitmap under a 12-byte BITMAPCOREHEADER, its pixels (from offset 26) all `pixel`.
function coreBmp(pixel: number): Uint8Array {
	const bytes = new Uint8Array(26 + 300 * 50).fill(pixel)

	bytes.fill(0, 0, 26)
	bytes.set([0x42, 0x4d])
	bytes.set([26, 0, 0, 0, 12, 0, 0, 0, 100, 0, 50, 0, 1, 0, 24, 0], 10)

	return bytes
}

async function streamed(data: Uint8Array, type: string | undefined, stored = false): Promise<PictureSize | undefined> {
	const archive = await ZipArchive.open(bytesSource(buildZip([{ name: "picture", data, method: stored ? 0 : 8 }])))
	const entry = archive.get("picture")

	if (entry === undefined) throw new Error("no entry")

	return entryPictureSize(archive, entry, type)
}

describe("picture sizes from headers", () => {
	it.each<[string, readonly number[]]>([
		["a fill byte before APP0", [...SOI, 0xff, ...APP0, ...SOF0, ...EOI]],
		["fill bytes before SOF0", [...SOI, ...APP0, 0xff, 0xff, 0xff, ...SOF0, ...EOI]],
		["standalone markers", [...SOI, ...APP0, 0xff, 0x01, 0xff, 0xd0, 0xff, 0xd7, ...SOF0, ...EOI]]
	])("sizes a JPEG with %s", async (_, header) => {
		const jpeg = Uint8Array.from(header)

		expect(imageDimensions(jpeg)).toEqual({ width: 100, height: 50 })
		expect(pictureSize(jpeg)).toEqual(POINTS)
		expect(await streamed(jpeg, "image/jpeg")).toEqual(POINTS)
	})

	it("sizes a JPEG whose run of fill bytes crosses stream chunks", async () => {
		const jpeg = new Uint8Array(1_500_000).fill(0xff)

		jpeg.set(SOI)
		jpeg.set([...APP0.slice(1), ...SOF0, ...EOI], jpeg.length - APP0.length + 1 - SOF0.length - EOI.length)

		expect(await streamed(jpeg, "image/jpeg", true)).toEqual(POINTS)
	})

	it.each<[string, readonly number[]]>([
		["the scan", [0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0]],
		["the end of the image", EOI],
		["a stuffed zero", [0xff, 0x00, 0, 2]],
		["a reserved marker", [0xff, 0x02, 0, 2]],
		["a length under 2", [0xff, 0xe1, 0, 0]]
	])("states no size past %s", (_, segment) => {
		expect(pictureSize(Uint8Array.from([...SOI, ...APP0, ...segment, ...SOF0, ...EOI]))).toBeUndefined()
	})

	it.each([0x00, 0xff])("sizes a BMP with a 12-byte header, whatever its pixels (%i)", async pixel => {
		const bmp = coreBmp(pixel)

		expect(imageDimensions(bmp)).toEqual({ width: 100, height: 50 })
		expect(pictureSize(bmp)).toEqual(POINTS)
		expect(await streamed(bmp, "image/bmp")).toEqual(POINTS)
	})

	it("reads the media type's aliases, letter case and parameters as the format they name", async () => {
		for (const type of ["image/jpeg", "image/jpg", "image/pjpeg", "IMAGE/JPEG", "image/jpeg; charset=binary", undefined]) {
			expect(await streamed(JPEG, type), String(type)).toEqual(POINTS)
		}

		for (const type of ["image/bmp", "image/x-bmp", "image/x-ms-bmp"]) expect(await streamed(coreBmp(0), type), type).toEqual(POINTS)

		for (const type of ["image/x-emf", "image/svg+xml", "image/tiff"]) expect(await streamed(JPEG, type), type).toBeUndefined()
	})
})
