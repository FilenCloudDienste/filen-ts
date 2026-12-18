import { afterEach, describe, expect, it, vi } from "vitest"
import { DrawingList, ItemKind, type DrawingImage, type ImageTile } from "../core/drawingml/displayList"
import { paintDrawingPdf, pictureSource, type PdfDrawingData } from "../core/drawingml/pdf"
import { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import { PdfWriter } from "../core/pdfwrite"
import { ByteSource, platformImageDecoder, readPng, reducedSize, splitAlpha } from "../core/pdfwrite/images"
import { encodePng, JPEG_32x24, latin1, ScalingDecoder, TestDecoder } from "./pdfWriteFixtures"
import { nodeFontAssets } from "./sheetPdfFixtures"

// Pictures are written with the pixels their drawn size needs at the writer's resolution (300 ppi by default), not
// every pixel of the source: decoded pictures are scaled down in the decode, far oversized JPEGs encoded again.

async function bytesOf(writer: PdfWriter): Promise<Uint8Array> {
	const output = await writer.finish()
	const chunks: Uint8Array[] = []

	for (const part of output.parts) chunks.push(part instanceof Uint8Array ? part : new Uint8Array(await part.arrayBuffer()))

	return Buffer.concat(chunks)
}

const PICTURE = encodePng({ width: 400, height: 300, colorType: 6, pixel: (x, y) => [x & 255, y & 255, 9, 200] })
// Opaque RGB: a PNG the writer can pass through as it is.
const SCREENSHOT = encodePng({ width: 400, height: 300, colorType: 2, pixel: (x, y) => [x & 255, y & 255, 9] })

describe("image resolution", () => {
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	it("scales down only when a real share of the pixels goes, keeping the target on both axes", () => {
		expect(reducedSize(400, 300, { width: 150, height: 113 })).toEqual({ width: 151, height: 113 })
		// 80% of the width: not worth a resampling blur.
		expect(reducedSize(400, 300, { width: 320, height: 240 })).toBeUndefined()
		expect(reducedSize(400, 300, { width: 800, height: 10 })).toBeUndefined()
		expect(reducedSize(400, 300, { width: 0, height: 10 })).toBeUndefined()
	})

	it("splits alpha into the RGBA buffer itself when asked", () => {
		const rgba = Uint8Array.from([1, 2, 3, 255, 4, 5, 6, 128, 7, 8, 9, 0])
		const copy = splitAlpha(rgba.slice(), 3)
		const packed = splitAlpha(rgba, 3, true)

		expect([...packed.rgb]).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
		expect(packed.rgb.buffer).toBe(rgba.buffer)
		expect([...(packed.alpha ?? [])]).toEqual([255, 128, 0])
		expect([...copy.rgb]).toEqual([...packed.rgb])
	})

	it("measures a box on the page through every transform", async () => {
		const writer = await PdfWriter.create({ deflate: null })
		const page = writer.beginPage(200, 200)

		expect(page.placedSize(100, 50)).toEqual([100, 50])
		page.saveState()
		page.concat([2, 0, 0, 3, 5, 5])
		expect(page.placedSize(10, 10)).toEqual([20, 30])
		// A quarter turn first: the box's width runs along the axis scaled by 3, its height along the one scaled by 2.
		expect(page.placedSize(10, 20, [0, 1, -1, 0, 0, 0]).map(Math.round)).toEqual([30, 40])
		page.restoreState()
		await writer.endPage(page)
	})

	it("decodes a picture at its drawn size and writes it again only when drawn much larger", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		// Half an inch by three eighths: 150 × 113 pixels at 300 ppi.
		const small = await writer.image({ data: PICTURE, key: "a", size: [48, 36] })

		expect(decoder.targets).toEqual([{ width: 150, height: 113 }])
		expect([small.width, small.height]).toEqual([151, 113])

		// A little larger: the same image.
		expect((await writer.image({ data: PICTURE, key: "a", size: [56, 40] })).ref).toBe(small.ref)

		// Twice the size: written again for it, and that one serves the small size too.
		const large = await writer.image({ data: PICTURE, key: "a", size: [96, 72] })

		expect(large.ref).not.toBe(small.ref)
		expect([large.width, large.height]).toEqual([300, 225])
		expect((await writer.image({ data: PICTURE, key: "a", size: [48, 36] })).ref).toBe(large.ref)

		// Without a size: every pixel.
		const full = await writer.image({ data: PICTURE, key: "a" })

		expect([full.width, full.height]).toEqual([400, 300])
		expect((await writer.image({ data: PICTURE, key: "a", size: [500, 500] })).ref).toBe(full.ref)
		expect(decoder.targets).toHaveLength(3)

		const text = latin1(await bytesOf(writer))

		expect(text).toContain("/Width 151 /Height 113")
		expect(text).toContain("/Width 300 /Height 225")
		expect(text).toContain("/Width 400 /Height 300")
	})

	it("matches identical bytes in another object at a larger size by writing them again", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		const small = await writer.image({ data: PICTURE, size: [48, 36] })
		const again = await writer.image({ data: PICTURE.slice(), size: [48, 36] })
		const large = await writer.image({ data: PICTURE.slice(), size: [96, 72] })

		expect(again.ref).toBe(small.ref)
		expect(large.ref).not.toBe(small.ref)
		expect(large.width).toBeGreaterThan(small.width)
	})

	it("tracks an identical-bytes match at the size its image was written for", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })

		await writer.image({ data: PICTURE, size: [48, 36] })

		// Written again for the larger size; this source's entry holds that image.
		const large = await writer.image({ data: PICTURE.slice(), size: [96, 72] })
		const smaller = PICTURE.slice()

		expect((await writer.image({ data: smaller, size: [24, 18] })).ref).toBe(large.ref)
		// Drawn within reach of the image the entry holds (not of the 24 × 18 it was first drawn at): no new image.
		expect((await writer.image({ data: smaller, size: [96, 72] })).ref).toBe(large.ref)
		expect(decoder.targets).toHaveLength(2)
	})

	it("decodes an opaque passthrough PNG at its drawn size and passes it through without one", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		const small = await writer.image({ data: SCREENSHOT, key: "s", size: [48, 36] })

		expect(decoder.targets).toEqual([{ width: 150, height: 113 }])
		expect([small.width, small.height]).toEqual([151, 113])

		// Near its drawn size: little to gain, passed through untouched.
		const near = await writer.image({ data: SCREENSHOT, key: "n", size: [120, 90] })

		expect([near.width, near.height]).toEqual([400, 300])

		// Without a size: every pixel, passed through.
		const full = await writer.image({ data: SCREENSHOT, key: "s" })

		expect([full.width, full.height]).toEqual([400, 300])
		expect(decoder.targets).toHaveLength(1)

		const text = latin1(await bytesOf(writer))

		expect(text).toContain("/Width 151 /Height 113")
		expect(text).toContain("/DecodeParms <</Predictor 15 /Colors 3 /BitsPerComponent 8 /Columns 400>>")
	})

	it("passes grey and palette PNGs through whatever size they are drawn at", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		const gray = encodePng({ width: 400, height: 300, colorType: 0, pixel: x => [x < 200 ? 0 : 255] })
		const palette = encodePng({ width: 400, height: 300, colorType: 3, palette: [0, 0, 0, 255, 255, 255], pixel: x => [x & 1] })
		const grayImage = await writer.image({ data: gray, size: [48, 36] })
		const paletteImage = await writer.image({ data: palette, size: [48, 36] })

		// 8-bit RGB at a fraction of the pixels would still be more bytes than one sample (or one bit) a pixel.
		expect(decoder.targets).toEqual([])
		expect([grayImage.width, grayImage.height, paletteImage.width, paletteImage.height]).toEqual([400, 300, 400, 300])

		const text = latin1(await bytesOf(writer))

		expect(text).toContain("/DecodeParms <</Predictor 15 /Colors 1 /BitsPerComponent 8 /Columns 400>>")
		expect(text).toContain("/ColorSpace [/Indexed /DeviceRGB 1")
	})

	it("reads a PNG's eXIf orientation and decodes a turned one at its stored size", async () => {
		const turned = encodePng({ width: 400, height: 300, colorType: 2, orientation: 6, pixel: (x, y) => [x & 255, y & 255, 9] })
		const turnedPicture = encodePng({
			width: 400,
			height: 300,
			colorType: 6,
			orientation: 6,
			pixel: (x, y) => [x & 255, y & 255, 9, 200]
		})

		expect((await readPng(new ByteSource(turned)))?.orientation).toBe(6)
		expect((await readPng(new ByteSource(SCREENSHOT)))?.orientation).toBe(1)

		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })

		// Passed through as stored, not reduced by a decoder that might turn it.
		expect(await writer.image({ data: turned, size: [48, 36] })).toMatchObject({ width: 400, height: 300 })
		expect(decoder.targets).toEqual([])

		// Decoded without the header size, so the platform never resizes across the turn.
		await writer.image({ data: turnedPicture, size: [36, 48] })
		await writer.image({ data: PICTURE, size: [48, 36] })
		expect(decoder.uprights).toEqual([undefined, { width: 400, height: 300 }])
	})

	it("passes a PNG through when no decoder can scale it", async () => {
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder: new TestDecoder() })
		const image = await writer.image({ data: SCREENSHOT, size: [48, 36] })

		expect([image.width, image.height]).toEqual([400, 300])
	})

	it("reuses a picture that kept every pixel whatever size it is drawn at later", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		const first = await writer.image({ data: PICTURE, key: "a", size: [400, 300] })

		expect([first.width, first.height]).toEqual([400, 300])
		expect((await writer.image({ data: PICTURE, key: "a", size: [4000, 3000] })).ref).toBe(first.ref)
		expect(decoder.targets).toHaveLength(1)
	})

	it("keeps every pixel at resolution 0", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder, imageResolution: 0 })
		const image = await writer.image({ data: PICTURE, size: [4, 3] })

		expect(decoder.targets).toEqual([undefined])
		expect([image.width, image.height]).toEqual([400, 300])
	})

	it("encodes a far oversized JPEG again, upright, and passes one near its drawn size through", async () => {
		const decoder = new ScalingDecoder()
		const writer = await PdfWriter.create({ deterministic: true, deflate: null, decoder })
		// 32 × 24 drawn at 2 px: 7 × 7 pixels at 300 ppi.
		const tiny = await writer.image({ data: JPEG_32x24, key: "tiny", size: [2, 2] })

		expect(decoder.reencoded).toEqual([{ width: 7, height: 7 }])
		expect(tiny).toMatchObject({ width: 10, height: 7, orientation: 1 })

		const near = await writer.image({ data: JPEG_32x24, key: "near", size: [8, 6] })

		expect(decoder.reencoded).toHaveLength(1)
		expect([near.width, near.height]).toEqual([32, 24])

		const text = latin1(await bytesOf(writer))

		expect(text).toContain("/Width 10 /Height 7 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode")
		expect(text).toContain("/Width 32 /Height 24")
	})

	it("draws the platform decode on a canvas of the reduced size and encodes JPEG from it", async () => {
		const canvases: { width: number; height: number; drawn: number[]; quality?: number }[] = []

		class FakeCanvas {
			width: number
			height: number
			private readonly record: (typeof canvases)[number]

			constructor(width: number, height: number) {
				this.width = width
				this.height = height
				this.record = { width, height, drawn: [] }
				canvases.push(this.record)
			}

			getContext(): object {
				const record = this.record

				return {
					imageSmoothingEnabled: false,
					imageSmoothingQuality: "low",
					drawImage(_image: unknown, x: number, y: number, width: number, height: number) {
						record.drawn.push(x, y, width, height)
					},
					getImageData(_x: number, _y: number, width: number, height: number) {
						return { data: new Uint8ClampedArray(width * height * 4).fill(255) }
					}
				}
			}

			async convertToBlob(options: { type: string; quality: number }): Promise<Blob> {
				this.record.quality = options.quality

				return new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: options.type })
			}
		}

		vi.stubGlobal("OffscreenCanvas", FakeCanvas)
		const bitmaps: object[] = []

		vi.stubGlobal("createImageBitmap", async (_blob: unknown, options: { resizeWidth?: number; resizeHeight?: number }) => {
			bitmaps.push(options)

			// A platform that honours the resize decodes straight to it.
			return { width: options.resizeWidth ?? 1000, height: options.resizeHeight ?? 800, close() {} }
		})

		const decoder = platformImageDecoder()

		expect(decoder).toBeDefined()

		const decoded = await decoder?.decode(new Uint8Array(8), "webp", 50_000_000, { width: 250, height: 200 })

		expect(decoded).toMatchObject({ width: 250, height: 200, reduced: true, oriented: true })
		expect(decoded?.rgba.length).toBe(250 * 200 * 4)
		expect(canvases[0]).toMatchObject({ width: 250, height: 200, drawn: [0, 0, 250, 200] })

		const full = await decoder?.decode(new Uint8Array(8), "webp", 50_000_000)

		expect(full).toMatchObject({ width: 1000, height: 800, reduced: false })

		const jpeg = await decoder?.reencodeJpeg?.(new Uint8Array(8), { width: 250, height: 200 }, 0.8, 50_000_000)

		expect(jpeg).toMatchObject({ width: 250, height: 200 })
		expect([...(jpeg?.bytes ?? [])]).toEqual([0xff, 0xd8, 0xff, 0xd9])
		expect(canvases[2]?.quality).toBe(0.8)
		expect(bitmaps.every(options => !("resizeWidth" in options))).toBe(true)

		// With the size the header declares, the bitmap itself is decoded at the reduced size.
		const straight = await decoder?.decode(
			new Uint8Array(8),
			"png",
			50_000_000,
			{ width: 250, height: 200 },
			{ width: 1000, height: 800 }
		)

		expect(bitmaps.at(-1)).toMatchObject({ resizeWidth: 250, resizeHeight: 200, resizeQuality: "high" })
		expect(straight).toMatchObject({ width: 250, height: 200, reduced: true })
		expect(canvases.at(-1)).toMatchObject({ width: 250, height: 200, drawn: [0, 0, 250, 200] })

		await expect(
			decoder?.decode(new Uint8Array(8), "png", 1000, { width: 250, height: 200 }, { width: 1000, height: 800 })
		).rejects.toMatchObject({ reason: "imageTooLarge" })
	})

	it("carries the drawn size from a drawing picture to its image source", async () => {
		const image: DrawingImage = {
			partName: "/word/media/image1.png",
			format: "png",
			handling: "native",
			svgPartName: undefined,
			crop: { left: 0.25, top: 0, right: 0.25, bottom: 0 },
			alpha: 1,
			grayscale: false,
			biLevel: -1,
			duotone: null,
			brightness: 0,
			contrast: 0,
			colorChange: null
		}

		expect(pictureSource(image, PICTURE, "k", [10, 20]).size).toEqual([10, 20])
		expect("size" in pictureSource(image, PICTURE, "k")).toBe(false)

		// A 100 × 50 box drawn at twice its size: the cropped picture behind it is 400 × 100 on the page; a tile of
		// 10 × 10 units (the same crop) 40 × 20.
		const sizes = async (tile?: ImageTile): Promise<unknown[]> => {
			const list = new DrawingList()

			list.width = 100
			list.height = 50

			const firstCommand = list.commandCount
			const firstCoord = list.coordCount

			list.moveTo(0, 0)
			list.lineTo(100, 0)
			list.lineTo(100, 50)
			list.lineTo(0, 50)
			list.close()

			const paint = list.paint({ kind: "image", image: list.image(image), stretch: undefined, tile })

			list.addItem(ItemKind.PATH, [1, 0, 0, 1, 0, 0], 0, 0, 100, 50, firstCommand, firstCoord, paint, -1, -1, -1, 0, 0)

			const writer = await PdfWriter.create({ deterministic: true, deflate: null })
			const fonts = new PdfFontSet({ assets: nodeFontAssets })
			const page = writer.beginPage(400, 400)
			const seen: unknown[] = []
			const data: PdfDrawingData = {
				width: list.width,
				height: list.height,
				commands: list.commands,
				coords: list.coords,
				itemCount: list.itemCount,
				itemFloats: list.itemFloats,
				itemInts: list.itemInts,
				paints: list.paints,
				strokes: list.strokes,
				images: list.images,
				texts: list.texts
			}

			await paintDrawingPdf(
				{
					page,
					fonts,
					image: (_image, size) => {
						seen.push(size?.map(Math.round))

						return Promise.resolve(undefined)
					},
					defaultFamily: "Calibri"
				},
				data,
				[2, 0, 0, 2, 0, 0]
			)
			fonts.close()

			return seen
		}

		expect(await sizes()).toEqual([[400, 100]])
		expect(
			await sizes({ tx: 0, ty: 0, sx: 1, sy: 1, flip: "none", align: "tl", width: 10, height: 10, matrix: [1, 0, 0, 1, 0, 0] })
		).toEqual([[40, 20]])
	})
})
