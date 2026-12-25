import { unzlibSync } from "fflate"
import { describe, expect, it } from "vitest"
import { recolorPixels } from "../core/drawingml/paintShared"
import { rampColor, shadeRaster } from "../core/drawingml/shade"
import {
	DrawingList,
	IDENTITY,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	PathCommand,
	type DrawingImage,
	type DrawingText,
	type Paint,
	type ShadeRamp,
	type Stroke
} from "../core/drawingml/displayList"
import { encodePng, passThrough } from "../core/metafile/dib"
import { effectImage, pictureEffect } from "../core/metafile/effects"
import { Gdi } from "../core/metafile/gdi"
import { expandMetafiles } from "../core/metafile/index"
import { Output } from "../core/metafile/output"
import { combineRects, normalizeRects } from "../core/metafile/region"
import {
	ByteWriter,
	EmfBuilder,
	WmfBuilder,
	bounds,
	brush,
	converted,
	dib24,
	emf,
	glyphs,
	plusHeader,
	plusRecord,
	rectangle,
	wmf,
	wmfFontParams,
	wmfTextParams
} from "./metafileFixtures"

const free = (): void => undefined

function paintOf(list: DrawingList, item: number): Paint | undefined {
	return list.paints[list.itemInt(item, ItemInt.FILL)]
}

function stretchDibits(
	info: Uint8Array,
	bits: Uint8Array,
	rop: number,
	width: number = 500,
	height: number = 500
): (writer: ByteWriter) => void {
	return writer =>
		writer
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(0)
			.i32(2)
			.i32(2)
			.u32(80)
			.u32(info.length)
			.u32(80 + info.length)
			.u32(bits.length)
			.u32(0)
			.u32(rop)
			.i32(width)
			.i32(height)
			.raw(info)
			.raw(bits)
}

function blendOf(list: DrawingList, item: number): number {
	return list.itemInt(item, ItemInt.FLAGS) & ItemFlag.BLEND_MASK
}

describe("rectangle regions", () => {
	it("normalises overlapping rectangles into disjoint bands and combines them exactly", () => {
		const a = normalizeRects([0, 0, 10, 10, 5, 5, 15, 15], free)

		// Three bands: the top of the first, the overlap row, the bottom of the second.
		expect(Array.from(a)).toEqual([0, 0, 10, 5, 0, 5, 15, 10, 5, 10, 15, 15])

		const b = normalizeRects([5, 0, 20, 10], free)

		expect(Array.from(combineRects(a, b, "and", free))).toEqual([5, 0, 10, 5, 5, 5, 15, 10])
		expect(Array.from(combineRects(a, b, "diff", free))).toEqual([0, 0, 5, 10, 5, 10, 15, 15])
		expect(Array.from(combineRects(a, b, "xor", free))).toEqual([0, 0, 5, 5, 10, 0, 20, 5, 0, 5, 5, 10, 15, 5, 20, 10, 5, 10, 15, 15])
		expect(Array.from(combineRects(normalizeRects([0, 0, 10, 10], free), normalizeRects([10, 0, 20, 10], free), "or", free))).toEqual([
			0, 0, 20, 10
		])
	})
})

describe("clip regions", () => {
	it("subtracts rectangles exactly (ExcludeClipRect) and unites regions (EXTSELECTCLIPRGN OR)", () => {
		const builder = brush(emf(), 1, 0x0000ff)
			.record(30, writer => writer.i32(0).i32(0).i32(1000).i32(1000))
			.record(29, writer => writer.i32(0).i32(0).i32(500).i32(1000))

		rectangle(builder, 0, 0, 1000, 1000)

		const list = converted(builder.build()).list
		const clip = list.clips[list.itemClip(0)]

		// The right half: one rectangle region, no even-odd trick.
		expect(clip?.add).toBeUndefined()
		expect(clip?.evenOdd).toBe(false)
		expect(bounds(list, 0)).toEqual([48, 0, 96, 96])
	})

	it("keeps a path region minus a rectangle exact as a boolean region", () => {
		const builder = brush(emf(), 1, 0x0000ff)
			.record(59)
			.record(42, writer => writer.i32(0).i32(0).i32(1000).i32(1000))
			.record(60)
			.record(67, writer => writer.u32(5))
			.record(29, writer => writer.i32(0).i32(0).i32(500).i32(1000))

		rectangle(builder, 0, 0, 1000, 1000)

		const list = converted(builder.build()).list
		const clip = list.clips[list.itemClip(0)]

		expect(clip?.add).toHaveLength(1)
		expect(clip?.subtract).toHaveLength(1)
	})

	it("moves clips with OffsetClipRgn", () => {
		const builder = brush(emf(), 1, 0x0000ff)
			.record(30, writer => writer.i32(0).i32(0).i32(500).i32(500))
			.record(26, writer => writer.i32(500).i32(0))

		rectangle(builder, 0, 0, 1000, 1000)

		expect(bounds(converted(builder.build()).list, 0)).toEqual([48, 0, 96, 48])
	})

	it("builds an EMF+ path's clip geometry once for repeated SetClipPath", () => {
		const path = plusRecord(0x4008, 0x0300, writer =>
			writer.u32(0xdbc01002).u32(3).u32(0).f32(0).f32(0).f32(10).f32(0).f32(10).f32(10).u8(0).u8(1).u8(0x81).pad(4)
		)
		const fill = plusRecord(0x400a, 0x8000, writer => writer.u32(0xff000000).u32(1).f32(0).f32(0).f32(48).f32(48))
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([path, plusRecord(0x4033, 0), fill, plusRecord(0x4031, 0), plusRecord(0x4033, 0), fill])
				.build()
		).list
		const first = list.clips[list.itemClip(0)]
		const second = list.clips[list.itemClip(1)]

		expect(first?.firstCommand).toBe(second?.firstCommand)
		expect(list.itemClip(0)).not.toBe(list.itemClip(1))
	})
})

describe("bitmaps and raster operations", () => {
	it("composites AND, OR and XOR blits and inverts for NOTSRCCOPY", () => {
		const { info, bits } = dib24(2, 2, 0x00ff00)
		const builder = emf()

		for (const rop of [0x008800c6, 0x00ee0086, 0x00660046, 0x00330008]) builder.record(81, stretchDibits(info, bits, rop))

		const list = converted(builder.build()).list

		expect([0, 1, 2, 3].map(item => blendOf(list, item))).toEqual([
			ItemFlag.BLEND_MULTIPLY,
			ItemFlag.BLEND_LIGHTEN,
			ItemFlag.BLEND_DIFFERENCE,
			0
		])
		// The inverted copy is decoded and re-encoded.
		expect(list.images[list.itemInt(3, ItemInt.REF)]?.format).toBe("png")
	})

	it("inverts the destination for DSTINVERT and before SRCERASE", () => {
		const { info, bits } = dib24(2, 2, 0x00ff00)
		const builder = emf()
			.record(76, writer => {
				writer.i32(0).i32(0).i32(0).i32(0).i32(0).i32(0).i32(1000).i32(1000).u32(0x00550009).i32(0).i32(0)

				for (let k = 0; k < 6; k++) writer.f32(k === 0 || k === 3 ? 1 : 0)

				writer.u32(0).u32(0).u32(0).u32(0).u32(0).u32(0)
			})
			.record(81, stretchDibits(info, bits, 0x00440328))
		const list = converted(builder.build()).list

		expect(list.kind(0)).toBe(ItemKind.PATH)
		expect(blendOf(list, 0)).toBe(ItemFlag.BLEND_DIFFERENCE)
		expect(paintOf(list, 0)).toEqual({ kind: "solid", color: 0xffffffff })
		expect(blendOf(list, 1)).toBe(ItemFlag.BLEND_DIFFERENCE)
		expect(list.kind(2)).toBe(ItemKind.IMAGE)
		expect(blendOf(list, 2)).toBe(ItemFlag.BLEND_MULTIPLY)
	})

	it("reads a passed-through image's size as decoders do: JPEG fill bytes, no WebP", () => {
		const budget = { spend: () => true }
		const frame = (height: number, width: number): number[] => [
			0xff,
			0xc0,
			0x00,
			0x11,
			0x08,
			height >> 8,
			height & 255,
			width >> 8,
			width & 255
		]
		const filled = Uint8Array.from([0xff, 0xd8, 0xff, ...frame(10, 10), ...new Array<number>(16).fill(0)])
		// A fill byte, then a frame far over the per-image bound; a walk that reads the fill byte as a marker
		// lands on the small frame planted where the frame's bytes, read as a length, point.
		const planted = new Uint8Array(4 + 0xc000 + 32)

		planted.set([0xff, 0xd8, 0xff, ...frame(8000, 8000)])
		planted.set(frame(10, 10), 4 + 0xc000)

		const webp = new Uint8Array(32)

		webp.set(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8X"))
		webp.set([9, 0, 0, 9, 0, 0], 24)

		expect(passThrough(filled, budget)?.format).toBe("jpeg")
		expect(passThrough(planted, budget)).toBeUndefined()
		expect(passThrough(webp, budget)).toBeUndefined()
	})

	it("passes PNG bitmaps through without a colour table and refuses dimension bombs", () => {
		const png = encodePng(new Uint8Array(4).fill(255), 1, 1)
		const pngInfo = new ByteWriter().u32(40).i32(1).i32(1).u16(1).u16(0).u32(5).u32(png.length).u32(0).u32(0).u32(0).u32(0).done()
		const bomb = new ByteWriter()
			.u32(40)
			.i32(40_000)
			.i32(40_000)
			.u16(1)
			.u16(8)
			.u32(1)
			.u32(4)
			.u32(0)
			.u32(0)
			.u32(2)
			.u32(0)
			.u32(0xff0000)
			.u32(0xff00)
			.done()
		const result = converted(
			emf()
				.record(81, stretchDibits(pngInfo, png, 0x00cc0020))
				.record(81, stretchDibits(bomb, Uint8Array.of(0, 1), 0x00cc0020))
				.build()
		)

		expect(result.list.itemCount).toBe(1)
		expect(result.list.images.every(image => image.format === "png")).toBe(true)
		expect(result.unsupported).toBe(1)
	})

	it("tiles DIB pattern brushes in device pixels and draws mono brushes in the text and background colours", () => {
		const { info, bits } = dib24(4, 2, 0x112233)
		const mono = new ByteWriter()
			.u32(40)
			.i32(8)
			.i32(1)
			.u16(1)
			.u16(1)
			.u32(0)
			.u32(4)
			.u32(0)
			.u32(0)
			.u32(2)
			.u32(0)
			.u32(0)
			.u32(0xffffff)
			.done()
		const builder = emf()
			.record(94, writer =>
				writer
					.u32(1)
					.u32(0)
					.u32(32)
					.u32(info.length)
					.u32(32 + info.length)
					.u32(bits.length)
					.raw(info)
					.raw(bits)
			)
			.record(37, writer => writer.u32(1))
			.record(37, writer => writer.u32(0x80000008))

		rectangle(builder, 0, 0, 1000, 1000)
		builder
			.record(93, writer =>
				writer
					.u32(2)
					.u32(0)
					.u32(32)
					.u32(mono.length)
					.u32(32 + mono.length)
					.u32(4)
					.raw(mono)
					.raw([0xf0, 0, 0, 0])
			)
			.record(37, writer => writer.u32(2))
			.record(24, writer => writer.u32(0x0000ff))
		rectangle(builder, 0, 0, 1000, 1000)

		const list = converted(builder.build()).list
		const dib = paintOf(list, 0)
		const monoPaint = paintOf(list, 1)

		expect(dib?.kind === "image" && dib.tile).toMatchObject({ width: 4, height: 2, matrix: [1, 0, 0, 1, 0, 0] })
		expect(monoPaint?.kind === "image" && monoPaint.tile).toMatchObject({ width: 8, height: 1 })
		expect(list.images.map(image => image.format)).toEqual(["bmp", "png"])
	})

	it("shades gradient rectangles as linear gradients and triangles as shaded paints", () => {
		const builder = emf().record(118, writer => {
			writer.i32(0).i32(0).i32(0).i32(0).u32(2).u32(1).u32(0)
			writer.i32(0).i32(0).u16(0xff00).u16(0).u16(0).u16(0)
			writer.i32(1000).i32(500).u16(0).u16(0).u16(0xff00).u16(0)
			writer.u32(0).u32(1)
		})

		builder.record(118, writer => {
			writer.i32(0).i32(0).i32(0).i32(0).u32(3).u32(1).u32(2)
			writer.i32(0).i32(0).u16(0xff00).u16(0).u16(0).u16(0)
			writer.i32(1000).i32(0).u16(0).u16(0xff00).u16(0).u16(0)
			writer.i32(0).i32(1000).u16(0).u16(0).u16(0xff00).u16(0)
			writer.u32(0).u32(1).u32(2)
		})

		const list = converted(builder.build()).list
		const linear = paintOf(list, 0)
		const tile = paintOf(list, 1)

		expect(linear).toMatchObject({ kind: "gradient", type: "linear", matrix: [96, 0, 0, 48, 0, 0] })
		// A shaded paint the renderer rasterises: three vertices with their colours, in output space.
		expect(tile?.kind).toBe("shaded")
		expect(tile?.kind === "shaded" && Array.from(tile.points)).toEqual([0, 0, 96, 0, 0, 96])
		expect(tile?.kind === "shaded" && Array.from(tile.colors)).toEqual([0xff0000ff, 0x00ff00ff, 0x0000ffff])
		expect(bounds(list, 1)).toEqual([0, 0, 96, 96])
	})
})

describe("WMF specifics", () => {
	it("maps the window onto a viewport the records may replace", () => {
		const builder = wmf()
			.record(0x103, [8])
			.record(0x20e, [24, 48])
			.recordBytes(0x2fc, new ByteWriter().u16(0).u32(0xff).u16(0).done())
			.record(0x12d, [0])
			.record(0x41b, [720, 1440, 0, 0])

		expect(bounds(converted(builder.build([0, 0, 1440, 720])).list, 0)).toEqual([-0.5, -0.5, 48.5, 24.5])
	})

	it("draws the EMF a WMF carries in its comments instead of the WMF records", () => {
		const inner = rectangle(brush(emf(), 1, 0x00ff00), 0, 0, 500, 500).build()
		const half = Math.ceil(inner.length / 2)
		const chunk = (part: Uint8Array): Uint8Array =>
			new ByteWriter()
				.u16(0x000f)
				.u16(34 + part.length)
				.u32(0x43464d57)
				.u32(1)
				.u32(0x10000)
				.u16(0)
				.u32(0)
				.u32(2)
				.u32(part.length)
				.u32(inner.length - part.length)
				.u32(inner.length)
				.raw(part)
				.done()
		const bytes = wmf()
			.recordBytes(0x626, chunk(inner.subarray(0, half)))
			.recordBytes(0x626, chunk(inner.subarray(half)))
			.record(0x41b, [720, 1440, 0, 0])
			.build([0, 0, 1440, 720])
		const result = converted(bytes)

		expect(result.format).toBe("emf")
		expect(result.list.paints[result.list.itemInt(0, ItemInt.FILL)]).toEqual({ kind: "solid", color: 0x00ff00ff })
	})

	it("draws monochrome Bitmap16 pattern brushes", () => {
		const params = new ByteWriter().i16(0).i16(8).i16(2).i16(2).u8(1).u8(1).raw(new Uint8Array(22)).raw([0xaa, 0, 0x55, 0]).done()
		const list = converted(
			wmf().recordBytes(0x1f9, params).record(0x12d, [0]).record(0x41b, [720, 1440, 0, 0]).build([0, 0, 1440, 720])
		).list
		const paint = paintOf(list, 0)

		expect(paint?.kind === "image" && paint.tile).toMatchObject({ width: 8, height: 2 })
	})
})

function brushObject(id: number, body: (writer: ByteWriter) => void): Uint8Array {
	return plusRecord(0x4008, 0x0100 | id, writer => {
		writer.u32(0xdbc01002)
		body(writer)
	})
}

function fillRect(brushId: number, x: number, y: number, w: number, h: number): Uint8Array {
	return plusRecord(0x400a, 0, writer => writer.u32(brushId).u32(1).f32(x).f32(y).f32(w).f32(h))
}

describe("EMF+ paints, pens and text", () => {
	it("draws linear gradients in drawing space with their wrap mode", () => {
		const gradient = brushObject(0, writer =>
			writer.u32(4).u32(0).u32(0).f32(0).f32(0).f32(10).f32(10).u32(0xffff0000).u32(0xff0000ff).u32(0).u32(0)
		)
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([gradient, fillRect(0, 0, 0, 20, 10)])
				.build()
		).list

		expect(paintOf(list, 0)).toMatchObject({ kind: "gradient", type: "linear", spread: "repeat", matrix: [10, 0, 0, 10, 0, 0] })
	})

	it("draws elliptical path gradients as focused radial gradients and polygons as shaded tiles", () => {
		const k = 0.5523
		const ellipse = (writer: ByteWriter): void => {
			const points = [
				10,
				5,
				10,
				5 + 5 * k,
				5 + 5 * k,
				10,
				5,
				10,
				5 - 5 * k,
				10,
				0,
				5 + 5 * k,
				0,
				5,
				0,
				5 - 5 * k,
				5 - 5 * k,
				0,
				5,
				0,
				5 + 5 * k,
				0,
				10,
				5 - 5 * k,
				10,
				5
			]
			const path = new ByteWriter().u32(0xdbc01002).u32(13).u32(0)

			for (const value of points) path.f32(value)

			path.u8(0)

			for (let n = 0; n < 12; n++) path.u8(n === 11 ? 0x83 : 3)

			path.pad(4)

			const bytes = path.done()

			writer.u32(bytes.length).raw(bytes)
		}
		const radial = brushObject(0, writer => {
			writer.u32(3).u32(1).u32(0).u32(0xffffffff).f32(7).f32(5).u32(1).u32(0xff000000)
			ellipse(writer)
		})
		const polygon = brushObject(1, writer => {
			writer.u32(3).u32(0).u32(0).u32(0xffffffff).f32(5).f32(5).u32(3).u32(0xffff0000).u32(0xff00ff00).u32(0xff0000ff)
			writer.u32(3).f32(0).f32(0).f32(10).f32(0).f32(5).f32(10)
		})
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([radial, polygon, fillRect(0, 0, 0, 10, 10), fillRect(1, 0, 0, 10, 10)])
				.build()
		).list
		const first = paintOf(list, 0)
		const second = paintOf(list, 1)

		expect(first).toMatchObject({ kind: "gradient", type: "radial", matrix: [5, 0, 0, 5, 5, 5] })
		expect(first?.kind === "gradient" && first.focus?.[0]).toBeCloseTo(0.4)
		expect(first?.kind === "gradient" && Array.from(first.stops.colors)).toEqual([0xffffffff, 0x000000ff])
		// A fan of three triangles from the centre point, the centre colour first.
		expect(second?.kind === "shaded" && second.points.length).toBe(18)
		expect(second?.kind === "shaded" && second.colors[0]).toBe(0xffffffff)
		expect(second?.kind === "shaded" && second.ramp?.center).toBe(0xffffffff)
	})

	it("tiles texture brushes with their wrap mode's mirroring", () => {
		const texture = brushObject(0, writer =>
			writer.u32(2).u32(0).u32(3).u32(0xdbc01002).u32(1).i32(2).i32(1).i32(8).u32(0x0026200a).u32(0).raw(new Uint8Array(8).fill(200))
		)
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([texture, fillRect(0, 0, 0, 10, 10)])
				.build()
		).list
		const paint = paintOf(list, 0)

		expect(paint?.kind === "image" && paint.tile).toMatchObject({ flip: "xy", width: 2, height: 1 })
	})

	it("sizes compressed bitmaps from their encoded stream: texture brushes and cropped DrawImage", () => {
		// Width, Height, Stride and PixelFormat left zero, as writers do for a compressed bitmap.
		const png = encodePng(new Uint8Array(4 * 2 * 4).fill(255), 4, 2)
		const bitmap = (writer: ByteWriter): ByteWriter => writer.u32(0xdbc01002).u32(1).i32(0).i32(0).i32(0).u32(0).u32(1).raw(png)
		const texture = brushObject(0, writer => bitmap(writer.u32(2).u32(0).u32(0)))
		const textured = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([texture, fillRect(0, 0, 0, 10, 10)])
				.build()
		)
		const paint = paintOf(textured.list, 0)

		expect(textured.unsupported).toBe(0)
		expect(paint?.kind === "image" && paint.tile).toMatchObject({ width: 4, height: 2 })

		const image = plusRecord(0x4008, 0x0500, writer => bitmap(writer))
		const draw = plusRecord(0x401a, 0x0000, writer => writer.u32(1).u32(2).f32(0).f32(0).f32(2).f32(2).f32(0).f32(0).f32(20).f32(20))
		const drawn = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([image, draw])
				.build()
		).list

		expect(drawn.kind(0)).toBe(ItemKind.IMAGE)
		expect(drawn.images[drawn.itemInt(0, ItemInt.REF)]?.crop).toEqual({ left: 0, top: 0, right: 0.5, bottom: 0 })
	})

	it("expands anchor caps into filled geometry", () => {
		// A pen with an arrow anchor at its start and a round end, then a line.
		const pen = plusRecord(0x4008, 0x0200, writer =>
			writer.u32(0xdbc01002).u32(0).u32(0x06).u32(0).f32(2).u32(0x14).u32(2).u32(0xdbc01002).u32(0).u32(0xff000000)
		)
		const line = plusRecord(0x400d, 0, writer => writer.u32(2).f32(10).f32(10).f32(40).f32(10))
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([pen, line])
				.build()
		).list

		expect(list.itemCount).toBe(2)
		expect(list.strokes[list.itemInt(0, ItemInt.STROKE)]?.cap).toBe("flat")
		expect(list.itemInt(1, ItemInt.FILL)).toBeGreaterThanOrEqual(0)
		// The arrow is 4/sqrt(3) widths across, the round cap reaches half a width past the end.
		expect(bounds(list, 1)).toEqual([10, 7.69, 41, 12.31])
	})

	it("lays DrawString out as block text per its string format", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(10).u32(2).i32(1).u32(0).u32(5).utf16("Arial"))
		const format = plusRecord(0x4008, 0x0703, writer => {
			writer.u32(0xdbc01002).u32(0x2000).u32(0).u32(1).u32(2)

			for (let k = 0; k < 7; k++) writer.u32(0)

			writer.u32(4).u32(0).u32(0)
		})
		const text = plusRecord(0x401c, 0x8002, writer =>
			writer.u32(0xff000000).u32(3).u32(11).f32(5).f32(5).f32(40).f32(20).utf16("Hello world")
		)
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([font, format, text])
				.build()
		).list
		const block = list.texts[0]

		expect(block).toMatchObject({
			kind: "block",
			width: 40,
			height: 20,
			align: "middle",
			lineAlign: "end",
			wrap: true,
			clip: true,
			lineLimit: true,
			trimming: "ellipsisWord"
		})
		expect(block?.kind === "block" && block.run).toMatchObject({ text: "Hello world", bold: true })
	})

	it("pads DrawString without a format by 1/6 em per side and clips at the full layout rectangle", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(12).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
		// Format id 9 names no object: GDI+ falls back to its generic default format.
		const text = plusRecord(0x401c, 0x8002, writer => writer.u32(0xff000000).u32(9).u32(2).f32(5).f32(5).f32(40).f32(20).utf16("Hi"))
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([font, text])
				.build()
		).list
		const block = list.texts[0]

		expect(block).toMatchObject({ kind: "block", width: 36, height: 20, clip: false })
		expect(list.itemFloat(0, ItemFloat.E)).toBeCloseTo(7)
		expect(list.itemFloat(0, ItemFloat.F)).toBeCloseTo(5)
		expect(list.itemClip(0)).toBeGreaterThanOrEqual(0)
	})

	it("reads DrawString margins from the string format and lays vertical text down the layout rectangle", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(12).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
		const format = (flags: number, leading: number, trailing: number): Uint8Array =>
			plusRecord(0x4008, 0x0703, writer => {
				writer.u32(0xdbc01002).u32(flags).u32(0).u32(0).u32(0).u32(0).u32(0).f32(0).u32(0).f32(leading).f32(trailing).f32(1)
				writer.u32(0).u32(0).u32(0)
			})
		const text = plusRecord(0x401c, 0x8002, writer => writer.u32(0xff000000).u32(3).u32(2).f32(5).f32(5).f32(40).f32(20).utf16("Hi"))
		const draw = (records: Uint8Array): ReturnType<typeof converted>["list"] =>
			converted(
				new EmfBuilder()
					.plus([plusHeader(false)])
					.plus([font, records, text])
					.build()
			).list
		// RTL puts the leading margin on the right.
		const rtl = draw(format(0x1, 0.5, 0.25))

		expect(rtl.texts[0]).toMatchObject({ kind: "block", width: 31, rtl: true })
		expect(rtl.itemFloat(0, ItemFloat.E)).toBeCloseTo(8)

		const vertical = draw(format(0x2, 0, 0))

		expect(vertical.texts[0]).toMatchObject({ kind: "block", width: 20, height: 40, clip: true })
		expect([0, 1, 2, 3, 4, 5].map(field => vertical.itemFloat(0, field))).toEqual([0, 1, -1, 0, 45, 5])
	})

	it("aligns right-to-left DrawString text from the right side of the layout rectangle", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(12).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
		// StringFormatFlags, StringAlignment, margins of 1/2 em (leading) and 1/4 em.
		const draw = (flags: number, align: number, width: number): readonly [string | undefined, number] => {
			const format = plusRecord(0x4008, 0x0703, writer => {
				writer.u32(0xdbc01002).u32(flags).u32(0).u32(align).u32(0).u32(0).u32(0).f32(0).u32(0).f32(0.5).f32(0.25).f32(1)
				writer.u32(0).u32(0).u32(0)
			})
			const text = plusRecord(0x401c, 0x8002, writer =>
				writer.u32(0xff000000).u32(3).u32(2).f32(5).f32(5).f32(width).f32(20).utf16("Hi")
			)
			const list = converted(
				new EmfBuilder()
					.plus([plusHeader(false)])
					.plus([font, format, text])
					.build()
			).list
			const block = list.texts[0]

			return [block?.kind === "block" ? block.align : undefined, list.itemFloat(0, ItemFloat.E)]
		}

		expect([0, 1, 2].map(align => draw(0, align, 40)[0])).toEqual(["start", "middle", "end"])
		expect([0, 1, 2].map(align => draw(1, align, 40)[0])).toEqual(["end", "middle", "start"])
		// Without a width the line runs from the origin, its margin on the side it starts from.
		expect(draw(0, 0, 0)).toEqual(["start", 11])
		expect(draw(1, 0, 0)).toEqual(["end", -1])
	})

	it("starts vertical DrawString lines at the top when their columns run right to left", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(12).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
		const draw = (align: number): ReturnType<typeof converted>["list"] => {
			// Both direction flags, margins of 1/2 em (leading) and 1/4 em.
			const format = plusRecord(0x4008, 0x0703, writer => {
				writer.u32(0xdbc01002).u32(0x3).u32(0).u32(align).u32(0).u32(0).u32(0).f32(0).u32(0).f32(0.5).f32(0.25).f32(1)
				writer.u32(0).u32(0).u32(0)
			})
			const text = plusRecord(0x401c, 0x8002, writer =>
				writer.u32(0xff000000).u32(3).u32(2).f32(5).f32(5).f32(20).f32(80).utf16("Hi")
			)

			return converted(
				new EmfBuilder()
					.plus([plusHeader(false)])
					.plus([font, format, text])
					.build()
			).list
		}

		expect([0, 1, 2].map(align => draw(align).texts[0])).toMatchObject(
			["start", "middle", "end"].map(align => ({ kind: "block", width: 71, align, rtl: false }))
		)
		// The first column at the right edge, the leading margin above it.
		expect([0, 1, 2, 3, 4, 5].map(field => draw(0).itemFloat(0, field))).toEqual([0, 1, -1, 0, 25, 11])
	})

	it("strokes only DrawCurve's segments from Offset, shaped by the hidden points", () => {
		const pen = plusRecord(0x4008, 0x0200, writer =>
			writer.u32(0xdbc01002).u32(0).u32(0).u32(0).f32(1).u32(0xdbc01002).u32(0).u32(0xff000000)
		)
		const curve = (offset: number, segments: number): Uint8Array =>
			plusRecord(0x4018, 0, writer =>
				writer.f32(0.5).u32(offset).u32(segments).u32(4).f32(0).f32(0).f32(10).f32(0).f32(20).f32(0).f32(30).f32(0)
			)
		const draw = (record: Uint8Array): ReturnType<typeof converted>["list"] =>
			converted(
				new EmfBuilder()
					.plus([plusHeader(false)])
					.plus([pen, record])
					.build()
			).list
		const list = draw(curve(1, 1))
		const first = list.itemInt(0, ItemInt.FIRST_COORD)

		expect(list.itemInt(0, ItemInt.COMMAND_COUNT)).toBe(2)
		// Tangents at 10 and 20 come from the hidden end points 0 and 30.
		expect(Array.from(list.coords.subarray(first, first + 8), value => Math.round(value * 100) / 100)).toEqual([
			10, 0, 13.33, 0, 16.67, 0, 20, 0
		])
		expect(draw(curve(1, 0)).itemCount).toBe(0)
	})

	it("fills text drawn with a gradient brush with that gradient in the text's space", () => {
		const font = plusRecord(0x4008, 0x0602, writer => writer.u32(0xdbc01002).f32(10).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
		const gradient = brushObject(0, writer =>
			writer.u32(4).u32(0).u32(4).f32(0).f32(0).f32(10).f32(10).u32(0xffff0000).u32(0xff0000ff).u32(0).u32(0)
		)
		const text = plusRecord(0x4036, 0x0002, writer => writer.u32(0).u32(1).u32(0).u32(1).u16(0x41).f32(10).f32(20))
		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([font, gradient, text])
				.build()
		).list
		const [run] = glyphs(list)
		const fill = run?.fill === undefined ? undefined : list.paints[run.fill]

		expect(fill).toMatchObject({ kind: "gradient", spread: "pad" })
		// The gradient's origin lies at (-10, -20) of the text, which sits at (10, 20).
		expect(fill?.kind === "gradient" && fill.matrix.slice(4)).toEqual([-10, -20])
	})

	it("tiles or clamps DrawImage where its source leaves the image, per the image attributes", () => {
		const image = plusRecord(0x4008, 0x0500, writer =>
			writer.u32(0xdbc01002).u32(1).i32(2).i32(2).i32(8).u32(0x0026200a).u32(0).raw(new Uint8Array(16).fill(255))
		)
		const attributes = (wrap: number, clamp: number): Uint8Array =>
			plusRecord(0x4008, 0x0801, writer => writer.u32(0xdbc01002).u32(0).u32(wrap).u32(clamp).u32(0).u32(0))
		const draw = plusRecord(0x401a, 0x0000, writer => writer.u32(1).u32(2).f32(0).f32(0).f32(4).f32(4).f32(0).f32(0).f32(20).f32(20))
		const tiled = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([image, attributes(0, 0), draw])
				.build()
		).list
		const clamped = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([image, attributes(4, 0xff00ff00), draw])
				.build()
		).list
		const tile = paintOf(tiled, 0)

		expect(tiled.itemCount).toBe(1)
		expect(tile?.kind === "image" && tile.tile).toMatchObject({ width: 2, height: 2 })
		expect(clamped.itemCount).toBe(2)
		expect(paintOf(clamped, 0)).toEqual({ kind: "solid", color: 0x00ff00ff })
		expect(clamped.kind(1)).toBe(ItemKind.IMAGE)
	})

	it("prefers the rendition that misses less when a dual picture's EMF+ records are not all drawn", () => {
		const glyphIndexText = (writer: ByteWriter): void => {
			writer
				.i32(0)
				.i32(0)
				.i32(0)
				.i32(0)
				.u32(1)
				.f32(0)
				.f32(0)
				.i32(0)
				.i32(0)
				.u32(1)
				.u32(76)
				.u32(0x10)
				.i32(0)
				.i32(0)
				.i32(0)
				.i32(0)
				.u32(0)
				.utf16("A")
		}
		const builder = new EmfBuilder()
			.plus([plusHeader(true)])
			.plus([
				plusRecord(0x400a, 0x8000, writer => writer.u32(0xff112233).u32(1).f32(0).f32(0).f32(48).f32(48)),
				plusRecord(0x40ff, 0)
			])
			.record(84, glyphIndexText)
			.record(84, glyphIndexText)
		const result = converted(builder.build())

		expect(result.format).toBe("emf+")
	})
})

function metafileImage(effects: Partial<DrawingImage>): DrawingImage {
	return {
		partName: "/word/media/image1.emf",
		format: "emf",
		handling: "metafile",
		svgPartName: undefined,
		crop: { left: 0, top: 0, right: 0, bottom: 0 },
		alpha: 1,
		grayscale: false,
		biLevel: -1,
		duotone: null,
		brightness: 0,
		contrast: 0,
		colorChange: null,
		...effects
	}
}

describe("picture effects on converted metafiles", () => {
	it("recolours vector content, passes effects to embedded bitmaps and draws alpha as group opacity", async () => {
		const { info, bits } = dib24(2, 2, 0xff0000)
		const conversion = converted(
			rectangle(brush(emf(), 1, 0x0000ff), 0, 0, 500, 500)
				.record(81, stretchDibits(info, bits, 0x00cc0020))
				.build()
		)
		const host = new DrawingList()

		host.width = 96
		host.height = 96
		host.addItem(
			ItemKind.IMAGE,
			IDENTITY,
			0,
			0,
			96,
			96,
			0,
			0,
			-1,
			-1,
			host.image(metafileImage({ grayscale: true, alpha: 0.5, colorChange: [0x00ff00ff, 0x00000000] })),
			-1,
			0,
			0
		)

		const out = await expandMetafiles(host, async () => conversion)
		const fill = out.paints[out.itemInt(0, ItemInt.FILL)]
		const image = out.images[out.itemInt(1, ItemInt.REF)]
		const frame = out.clips[out.clips.length - 1]

		// Red through grey: its luminance in every channel.
		expect(fill).toEqual({ kind: "solid", color: 0x363636ff })
		expect(image?.grayscale).toBe(true)
		expect(out.clips.some(clip => clip.opacity === 0.5)).toBe(true)
		expect(frame).toBeDefined()
	})

	it("applies a colour change to vector colours", async () => {
		const conversion = converted(rectangle(brush(emf(), 1, 0x00ff00), 0, 0, 500, 500).build())
		const host = new DrawingList()

		host.addItem(
			ItemKind.IMAGE,
			IDENTITY,
			0,
			0,
			96,
			96,
			0,
			0,
			-1,
			-1,
			host.image(metafileImage({ colorChange: [0x00ff00ff, 0xff000000] })),
			-1,
			0,
			0
		)

		const out = await expandMetafiles(host, async () => conversion)
		const text: DrawingText | undefined = out.texts[0]

		expect(out.paints[out.itemInt(0, ItemInt.FILL)]).toEqual({ kind: "solid", color: 0xff000000 })
		expect(text).toBeUndefined()
	})

	it("applies brightness and contrast as the renderer does to bitmaps, Office's Washout included", () => {
		const washout = pictureEffect(metafileImage({ brightness: 0.7, contrast: -0.7 }))

		// Pale, not white.
		expect(washout?.(0x000000ff)).toBe(0xd9d9d9ff)
		expect(washout?.(0xffffff80)).toBe(0xffffff80)

		for (const [brightness, contrast] of [
			[0.7, -0.7],
			[-0.3, 0.2],
			[0.1, -0.5],
			[0, 1]
		] as const) {
			const image = metafileImage({ brightness, contrast })
			const pixels = Uint8ClampedArray.of(1, 82, 148, 255)

			recolorPixels(pixels, image)

			const color = pictureEffect(image)?.(0x015294ff) ?? 0

			expect([color >>> 24, (color >>> 16) & 255, (color >>> 8) & 255, color & 255]).toEqual(Array.from(pixels))
		}
	})
})

describe("WMF fixture sanity", () => {
	it("builds a placeable WMF the converter accepts", () => {
		expect(converted(new WmfBuilder().build([0, 0, 10, 10])).format).toBe("wmf")
	})
})

describe("caches and surfaces", () => {
	it("keys a pen's cached stroke on the miter limit as well as the width", () => {
		const builder = emf()
			.record(38, writer => writer.u32(1).u32(0x2000).i32(4).i32(0).u32(0))
			.record(37, writer => writer.u32(1))

		rectangle(builder, 0, 0, 100, 100)
		builder.record(58, writer => writer.u32(3))
		rectangle(builder, 0, 0, 100, 100)

		const list = converted(builder.build()).list

		expect([0, 1].map(item => list.strokes[list.itemInt(item, ItemInt.STROKE)]?.miterLimit)).toEqual([10, 3])
	})

	it("makes a path-gradient brush's paint once however many shapes it fills", () => {
		const polygon = brushObject(1, writer => {
			writer.u32(3).u32(0).u32(0).u32(0xffffffff).f32(5).f32(5).u32(3).u32(0xffff0000).u32(0xff00ff00).u32(0xff0000ff)
			writer.u32(3).f32(0).f32(0).f32(10).f32(0).f32(5).f32(10)
		})
		const fills: Uint8Array[] = []

		for (let k = 0; k < 50; k++) fills.push(fillRect(1, 0, 0, 10, 10))

		const list = converted(
			new EmfBuilder()
				.plus([plusHeader(false)])
				.plus([polygon, ...fills])
				.build()
		).list

		expect(list.itemCount).toBe(50)
		// One paint, shared by every fill.
		expect(new Set(Array.from({ length: 50 }, (_, item) => list.itemInt(item, ItemInt.FILL))).size).toBe(1)
		expect(paintOf(list, 0)?.kind).toBe("shaded")
	})

	it("starts pictures with raster operations on a white surface, under the picture when placed", async () => {
		const { info, bits } = dib24(2, 2, 0x00ff00)
		const conversion = converted(
			emf()
				.record(81, stretchDibits(info, bits, 0x00660046))
				.build()
		)

		expect(conversion.list.background).toBe(0xffffffff)

		const host = new DrawingList()

		host.addItem(ItemKind.IMAGE, IDENTITY, 10, 10, 96, 96, 0, 0, -1, -1, host.image(metafileImage({})), -1, 0, 0)

		const out = await expandMetafiles(host, async () => conversion)

		expect(out.kind(0)).toBe(ItemKind.PATH)
		expect(out.paints[out.itemInt(0, ItemInt.FILL)]).toEqual({ kind: "solid", color: 0xffffffff })
		expect(bounds(out, 0)).toEqual([10, 10, 106, 106])
		expect(blendOf(out, 1)).toBe(ItemFlag.BLEND_DIFFERENCE)
		expect(converted(rectangle(brush(emf(), 1, 0xff), 0, 0, 10, 10).build()).list.background).toBeUndefined()
	})

	it("recolours an embedded bitmap once per colour change, within the pixel budget", () => {
		const bytes = encodePng(new Uint8Array(16).fill(255), 2, 2)
		const image: DrawingImage = { ...metafileImage({}), partName: undefined, format: "png", handling: "native", bytes }
		const picture = metafileImage({ colorChange: [0xffffffff, 0x00000000] })
		let spent = 0
		const budget = {
			spend: (pixels: number): boolean => {
				spent += pixels

				return true
			}
		}
		const first = effectImage(image, picture, budget)
		const second = effectImage(image, picture, budget)

		expect(first.bytes).not.toBe(bytes)
		expect(second.bytes).toBe(first.bytes)
		expect(spent).toBe(4)
		expect(effectImage({ ...image, bytes: encodePng(new Uint8Array(16), 2, 2) }, picture, { spend: () => false }).format).toBe("png")
	})
})

describe("shading", () => {
	it("rasterises shaded triangles at the requested scale, within the pixel bound, with ramps from the centre", () => {
		const points = Float32Array.of(0, 0, 10, 0, 0, 10, 10, 0, 10, 10, 0, 10)
		const colors = Uint32Array.of(0xff0000ff, 0xff0000ff, 0xff0000ff, 0x0000ffff, 0x0000ffff, 0x0000ffff)
		const raster = shadeRaster(points, colors, null, 4, 1_000_000)

		expect([raster?.width, raster?.height]).toEqual([40, 40])
		expect(Array.from(raster?.rgba.subarray(0, 4) ?? [])).toEqual([255, 0, 0, 255])
		expect(Array.from(raster?.rgba.subarray((39 * 40 + 39) * 4, (39 * 40 + 39) * 4 + 4) ?? [])).toEqual([0, 0, 255, 255])

		const small = shadeRaster(points, colors, null, 100, 400)

		expect((small?.width ?? 0) * (small?.height ?? 0)).toBeLessThanOrEqual(441)

		const ramp: ShadeRamp = { center: 0xffffffff, offsets: null, colors: null, positions: null, factors: null, focus: 0.5 }

		// Inside the focus scale the centre colour is solid; at the edge the edge colour shows.
		expect(rampColor(ramp, 0.6, 0x000000ff)).toBe(0xffffffff)
		expect(rampColor(ramp, 0, 0x000000ff)).toBe(0x000000ff)
	})
})

describe("EMF region frames, inversions and small text", () => {
	// The record's fields, then RGNDATA: header (size, type, count, buffer size, bounds) and the rectangles in
	// logical units.
	const region =
		(fields: readonly number[], rects: readonly number[]): ((writer: ByteWriter) => void) =>
		writer => {
			for (const value of [...fields, 32, 1, rects.length / 4, rects.length * 4, 0, 0, 0, 0, ...rects]) writer.i32(value)
		}
	const coordsOf = (list: DrawingList): number[] => Array.from(list.coords.subarray(0, list.coordCount), value => Math.round(value))

	it("frames a region with its brush, Width across and Height down (EMR_FRAMERGN)", () => {
		// Bounds, RgnDataSize, ihBrush, Width, Height.
		const builder = brush(emf(), 1, 0x0000ff).record(72, region([0, 0, 0, 0, 48, 1, 250, 125], [0, 0, 1000, 1000]))
		const result = converted(builder.build())
		const list = result.list

		expect(result.unsupported).toBe(0)
		expect(list.itemCount).toBe(1)
		expect(paintOf(list, 0)).toEqual({ kind: "solid", color: 0xff0000ff })
		expect(bounds(list, 0)).toEqual([0, 0, 96, 96])

		// 250 logical units are 24 pixels, 125 are 12: the region minus its inside [24, 12, 72, 84].
		const coords = coordsOf(list)

		expect(coords).toContain(24)
		expect(coords).toContain(72)
		expect(coords).toContain(12)
		expect(coords).toContain(84)
		expect(coords).not.toContain(48)
	})

	it("frames the inner corner of an L-shaped region as well as its outline", () => {
		// An L: the top band full width, the bottom band only its left half.
		const builder = brush(emf(), 1, 0x0000ff).record(72, region([0, 0, 0, 0, 64, 1, 125, 125], [0, 0, 1000, 500, 0, 500, 500, 1000]))
		const list = converted(builder.build()).list
		const coords = coordsOf(list)

		// The inside of the L (12 pixels in) leaves a frame along the inner edges x = 48 and y = 48 too.
		expect(list.itemCount).toBe(1)
		expect(coords).toContain(36)
		expect(coords).toContain(84)
	})

	it("inverts a region as white differenced with the destination (EMR_INVERTRGN)", () => {
		// Bounds, RgnDataSize.
		const builder = emf().record(73, region([0, 0, 0, 0, 48], [0, 0, 500, 500]))
		const result = converted(builder.build())
		const list = result.list

		expect(result.unsupported).toBe(0)
		expect(list.itemCount).toBe(1)
		expect(blendOf(list, 0)).toBe(ItemFlag.BLEND_DIFFERENCE)
		expect(paintOf(list, 0)).toEqual({ kind: "solid", color: 0xffffffff })
		expect(bounds(list, 0)).toEqual([0, 0, 48, 48])
	})

	it("maps filled, painted and inverted regions like the shapes around them", () => {
		const builder = brush(emf(), 1, 0x0000ff).record(10, writer => writer.i32(-100).i32(-200))
		const rects = [0, 0, 500, 500]

		rectangle(builder, 0, 0, 500, 500)
			// Bounds, RgnDataSize and, for EMR_FILLRGN, ihBrush.
			.record(71, region([0, 0, 0, 0, 48, 1], rects))
			.record(74, region([0, 0, 0, 0, 48], rects))
			.record(73, region([0, 0, 0, 0, 48], rects))
			.record(72, region([0, 0, 0, 0, 48, 1, 50, 50], rects))

		const list = converted(builder.build()).list

		expect(bounds(list, 0)).toEqual([9.6, 19.2, 57.6, 67.2])

		for (const item of [1, 2, 3, 4]) expect(bounds(list, item)).toEqual(bounds(list, 0))
	})

	it("turns framed and inverted regions with a rotated world transform", () => {
		const builder = brush(emf(), 1, 0x0000ff)
			// 45 degrees about the origin, then to the middle.
			.record(35, writer => {
				for (const value of [Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, Math.SQRT1_2, 500, 0]) writer.f32(value)
			})
			.record(72, region([0, 0, 0, 0, 48, 1, 50, 50], [0, 0, 500, 500]))
			.record(73, region([0, 0, 0, 0, 48], [0, 0, 500, 500]))
		const list = converted(builder.build()).list

		for (const item of [0, 1]) expect(bounds(list, item)).toEqual([14.06, 0, 81.94, 67.88])
	})

	// x, y, cChars, fuOptions (with ETO_SMALL_CHARS), iGraphicsMode, exScale, eyScale, Bounds unless ETO_NO_RECT.
	const smallText =
		(options: number, text: string = "Hi"): ((writer: ByteWriter) => void) =>
		writer => {
			const rect = (options & 0x100) === 0 ? [0, 0, 500, 500] : []

			for (const value of [0, 0, text.length, options | 0x200, 1, 0, 0, ...rect]) writer.i32(value)

			writer.ascii(text).pad(4)
		}

	it("fills EMR_SMALLTEXTOUT's Bounds with the background colour for ETO_OPAQUE", () => {
		const list = converted(
			emf()
				.record(25, writer => writer.u32(0x00ff00))
				.record(108, smallText(0x2))
				.build()
		).list

		expect(paintOf(list, 0)).toEqual({ kind: "solid", color: 0x00ff00ff })
		expect(bounds(list, 0)).toEqual([0, 0, 48, 48])
		expect(glyphs(list)[0]?.run.text).toBe("Hi")
	})

	it("clips EMR_SMALLTEXTOUT to its Bounds for ETO_CLIPPED and reads no Bounds with ETO_NO_RECT", () => {
		const clipped = converted(emf().record(108, smallText(0x4)).build()).list
		// ETO_CLIPPED | ETO_NO_RECT.
		const unclipped = converted(emf().record(108, smallText(0x104)).build()).list

		expect(clipped.itemClip(0)).toBeGreaterThanOrEqual(0)
		expect(unclipped.itemClip(0)).toBe(-1)
		expect(glyphs(unclipped)[0]?.run.text).toBe("Hi")
	})

	it("counts glyph-index and overlong EMR_SMALLTEXTOUT strings without drawing them", () => {
		const glyphIndex = converted(emf().record(108, smallText(0x10)).build())
		const overlong = converted(
			emf()
				.record(108, writer => writer.i32(0).i32(0).u32(400).u32(0x300).u32(1).f32(0).f32(0).ascii("Hi").pad(4))
				.build()
		)

		expect(glyphIndex.list.itemCount).toBe(0)
		expect(glyphIndex.unsupported).toBe(1)
		expect(overlong.list.itemCount).toBe(0)
	})

	it("fills EMR_SMALLTEXTOUT's Bounds without characters to show, only for ETO_OPAQUE", () => {
		const empty = converted(emf().record(108, smallText(0x2, "")).build())
		const glyphIndex = converted(emf().record(108, smallText(0x12)).build())

		expect([empty.list.itemCount, empty.unsupported]).toEqual([1, 0])
		expect(bounds(empty.list, 0)).toEqual([0, 0, 48, 48])
		expect([glyphIndex.list.itemCount, glyphIndex.unsupported]).toEqual([1, 1])

		for (const options of [0, 0x4, 0x102]) expect(converted(emf().record(108, smallText(options, "")).build()).list.itemCount).toBe(0)
	})
})

// An EMR_EXTTEXTOUTW body: Bounds, iGraphicsMode, exScale, eyScale, then the EmrText and its string.
function textOut(
	text: string,
	{
		mode = 1,
		options = 0,
		at = [0, 0],
		rect = [0, 0, -1, -1],
		offset = 76
	}: { mode?: number; options?: number; at?: readonly number[]; rect?: readonly number[]; offset?: number }
): (writer: ByteWriter) => void {
	return writer => {
		for (const value of [0, 0, 0, 0, mode, 0, 0, ...at, text.length, offset, options, ...rect, 0]) writer.i32(value)

		writer.utf16(text)
	}
}

describe("EMF text records", () => {
	const red = (): EmfBuilder => emf().record(25, writer => writer.u32(0x0000ff))
	const rect = [0, 0, 500, 500]

	it("fills the ETO_OPAQUE rectangle of a string without characters to show", () => {
		// An empty string's offset names nothing.
		for (const offset of [0, 76, 5000]) {
			const result = converted(
				red()
					.record(84, textOut("", { options: 0x2, rect, offset }))
					.build()
			)

			expect([result.list.itemCount, result.unsupported]).toEqual([1, 0])
			expect(paintOf(result.list, 0)).toEqual({ kind: "solid", color: 0xff0000ff })
			expect(bounds(result.list, 0)).toEqual([0, 0, 48, 48])
		}

		const glyphIndex = converted(
			red()
				.record(84, textOut("Hi", { options: 0x12, rect }))
				.build()
		)

		expect([glyphIndex.list.itemCount, glyphIndex.unsupported]).toEqual([1, 1])
	})

	it("draws nothing for an empty string without a rectangle to fill, or an overlong one", () => {
		const bodies = [
			textOut("", { rect }),
			textOut("", { options: 0x4, rect }),
			// ETO_NO_RECT, and the rectangle recorders write for none.
			textOut("", { options: 0x102, rect }),
			textOut("", { options: 0x2 }),
			textOut("Hi", { options: 0x2, rect, offset: 5000 })
		]

		for (const body of bodies) expect(converted(red().record(84, body).build()).list.itemCount).toBe(0)
	})

	const matrixOf = (list: DrawingList, item: number): number[] =>
		Array.from({ length: 6 }, (_, k) => Math.round(list.itemFloat(item, ItemFloat.A + k) * 100) / 100 + 0)
	const world =
		(values: readonly number[]): ((writer: ByteWriter) => void) =>
		writer => {
			for (const value of values) writer.f32(value)
		}
	const placed = (values: readonly number[], mode: number, builder: EmfBuilder = emf()): number[] =>
		matrixOf(
			converted(
				builder
					.record(35, world(values))
					.record(84, textOut("Hello", { mode, at: [100, 200] }))
					.build()
			).list,
			0
		).slice(0, 4)

	it("turns text with the world transform in the advanced graphics mode only", () => {
		// 90 degrees.
		const quarter = [0, 1, -1, 0, 0, 0]

		expect(placed(quarter, 2)).toEqual([0, 1, -1, 0])
		expect(placed(quarter, 1)).toEqual([1, 0, 0, 1])
		expect(placed(quarter, 0)).toEqual([1, 0, 0, 1])
	})

	it("keeps text readable under mirrored axes in the advanced graphics mode", () => {
		const up = (): EmfBuilder => emf().record(11, writer => writer.i32(96).i32(-96))
		const left = (): EmfBuilder => emf().record(11, writer => writer.i32(-96).i32(96))
		const identity = [1, 0, 0, 1, 0, 0]

		expect(placed([1, 0, 0, -1, 0, 0], 2)).toEqual([1, 0, 0, 1])
		expect(placed([-1, 0, 0, 1, 0, 0], 2)).toEqual([1, 0, 0, 1])
		expect(placed(identity, 2, up())).toEqual([1, 0, 0, 1])
		expect(placed(identity, 2, left())).toEqual([1, 0, 0, 1])
		// Counter-clockwise by 135 degrees where y points up.
		expect(placed([-Math.SQRT1_2, Math.SQRT1_2, -Math.SQRT1_2, -Math.SQRT1_2, 0, 0], 2, up())).toEqual([-0.71, -0.71, 0.71, -0.71])
	})

	it("sizes a font without a height alike in both graphics modes", () => {
		const sizes = [1, 2].map(mode => glyphs(converted(emf().record(84, textOut("Hello", { mode })).build()).list)[0]?.run.size)

		expect(sizes[0]).toBeCloseTo(9, 5)
		expect(sizes[1]).toBeCloseTo(9, 5)
	})

	it("leaves arcs their direction after advanced text", () => {
		const arc = (builder: EmfBuilder): number[] => {
			const list = converted(
				builder.record(45, writer => writer.i32(0).i32(0).i32(500).i32(500).i32(500).i32(250).i32(250).i32(0)).build()
			).list

			return bounds(list, list.itemCount - 1)
		}
		const flipped = (): EmfBuilder => emf().record(11, writer => writer.i32(96).i32(-96))

		expect(arc(flipped().record(84, textOut("Hello", { mode: 2 })))).toEqual(arc(flipped()))
	})
})

function strokeOf(list: DrawingList, item: number = 0): Stroke | undefined {
	return list.strokes[list.itemInt(item, ItemInt.STROKE)]
}

describe("dashed GDI pens", () => {
	// EMR_CREATEPEN (style, width) drawing a line at `extent` device pixels to 1000 logical units.
	const line = (style: number, width: number, extent: number = 96): Stroke | undefined =>
		strokeOf(
			converted(
				emf()
					.record(11, writer => writer.i32(extent).i32(extent))
					.record(38, writer => writer.u32(1).u32(style).i32(width).i32(0).u32(0x808080))
					.record(37, writer => writer.u32(1))
					.record(54, writer => writer.i32(1000).i32(0))
					.build()
			).list
		)
	const wmfLine = (style: number, width: number): Stroke | undefined =>
		strokeOf(
			converted(wmf().record(0x2fa, [style, width, 0, 0, 0]).record(0x12d, [0]).record(0x213, [0, 1440]).build([0, 0, 1440, 720]))
				.list
		)

	it("draws CreatePen's patterns in device pixels with open gaps up to one pixel wide", () => {
		const patterns = [
			[18, 6],
			[3, 3],
			[9, 6, 3, 6],
			[9, 3, 3, 3, 3, 3]
		]

		patterns.forEach((pattern, k) => {
			for (const stroke of [
				line(k + 1, 0),
				line(k + 1, 1),
				line(k + 1, 1, 1000),
				line(k + 1, 1, 1003),
				wmfLine(k + 1, 1),
				wmfLine(k + 1, 15)
			]) {
				expect(stroke?.cap).toBe("flat")
				expect(Array.from(stroke?.customDash ?? [], length => Math.round(length * (stroke?.width ?? 0)))).toEqual(pattern)
			}
		})
	})

	it("draws wider CreatePen pens and solid ones solid with round caps", () => {
		for (const stroke of [line(1, 5, 1000), line(4, 50), line(0, 1), wmfLine(2, 60)])
			expect(stroke).toMatchObject({ dash: "solid", customDash: null, cap: "round" })
	})

	// EMR_EXTCREATEPEN, 50 wide in a solid brush, with PS_USERSTYLE lengths.
	const extLine = (style: number, dashes: readonly number[] = []): Stroke | undefined =>
		strokeOf(
			converted(
				emf()
					.record(95, writer => {
						for (const value of [1, 0, 0, 0, 0, style, 50, 0, 0x808080, 0, dashes.length, ...dashes]) writer.u32(value)
					})
					.record(37, writer => writer.u32(1))
					.record(54, writer => writer.i32(1000).i32(0))
					.build()
			).list
		)

	it("keeps the dashes of wide geometric pens, their gaps open", () => {
		// PS_GEOMETRIC | PS_DASH.
		expect(extLine(0x10001)).toMatchObject({ dash: "sysDash", customDash: null, cap: "flat" })
	})

	it("keeps the caps of geometric pens with their own dash lengths, which draw the dots of empty dashes", () => {
		// PS_GEOMETRIC | PS_USERSTYLE with PS_ENDCAP_ROUND, SQUARE and FLAT.
		for (const [style, cap] of [
			[0x10007, "round"],
			[0x10107, "square"],
			[0x10207, "flat"]
		] as const) {
			const stroke = extLine(style, [0, 100])

			expect(stroke?.cap).toBe(cap)
			expect(Array.from(stroke?.customDash ?? [])).toEqual([0, 2])
		}

		// PS_COSMETIC lines have no caps.
		expect(extLine(7, [3, 3])?.cap).toBe("flat")
	})
})

describe("binary raster operations of shapes", () => {
	const WHITE = { kind: "solid", color: 0xffffffff }
	const pen = (builder: EmfBuilder, index: number, color: number, width: number = 100): EmfBuilder =>
		builder.record(38, writer => writer.u32(index).u32(0).i32(width).i32(0).u32(color)).record(37, writer => writer.u32(index))
	const rop2 = (builder: EmfBuilder, mode: number): EmfBuilder => builder.record(20, writer => writer.u32(mode))
	// A filled square under a raster operation, its COLORREF 0x00bbggrr.
	const square = (mode: number, color: number): ReturnType<typeof converted> =>
		converted(rectangle(rop2(brush(emf(), 1, color), mode), 0, 0, 500, 500).build())
	const drawn = ({ list, unsupported }: ReturnType<typeof converted>): unknown[] =>
		Array.from({ length: list.itemCount }, (_, item) => [paintOf(list, item), blendOf(list, item)]).concat([[unsupported]])

	it("composites the operations blends reproduce", () => {
		const solid = (color: number): Paint => ({ kind: "solid", color })

		expect(drawn(square(13, 0x3399cc))).toEqual([[solid(0xcc9933ff), 0], [0]])
		// R2_NOT, whatever the brush; R2_NOTCOPYPEN; R2_MASKPEN; R2_MERGEPEN.
		expect(drawn(square(6, 0x3399cc))).toEqual([[WHITE, ItemFlag.BLEND_DIFFERENCE], [0]])
		expect(drawn(square(4, 0x3399cc))).toEqual([[solid(0x3366ccff), 0], [0]])
		expect(drawn(square(9, 0x3399cc))).toEqual([[solid(0xcc9933ff), ItemFlag.BLEND_MULTIPLY], [0]])
		expect(drawn(square(15, 0x3399cc))).toEqual([[solid(0xcc9933ff), ItemFlag.BLEND_LIGHTEN], [0]])
		// R2_XORPEN and R2_NOTXORPEN in primary colours.
		expect(drawn(square(7, 0x00ffff))).toEqual([[solid(0xffff00ff), ItemFlag.BLEND_DIFFERENCE], [0]])
		expect(drawn(square(10, 0x00ffff))).toEqual([[solid(0x0000ffff), ItemFlag.BLEND_DIFFERENCE], [0]])
	})

	it("copies and counts the operations no blend reproduces", () => {
		const copy = [{ kind: "solid", color: 0xcc9933ff }, 0]

		for (const mode of [2, 3, 5, 7, 8, 10, 12, 14]) expect(drawn(square(mode, 0x3399cc))).toEqual([copy, [1]])
	})

	it("draws nothing for a shape that leaves the destination as it is", () => {
		for (const [mode, color] of [
			[9, 0xffffff],
			[15, 0],
			[7, 0],
			[10, 0xffffff]
		] as const) {
			const result = square(mode, color)

			expect([result.list.itemCount, result.list.background, result.unsupported]).toEqual([0, undefined, 0])
		}
	})

	it("copies black under AND and white under OR, which leaves the picture transparent", () => {
		const result = ({ list, unsupported }: ReturnType<typeof converted>): unknown[] => [
			Array.from({ length: list.itemCount }, (_, item) => blendOf(list, item)),
			list.background,
			unsupported
		]

		for (const [mode, color, other] of [
			[9, 0, 0xffffff],
			[15, 0xffffff, 0]
		] as const) {
			expect(result(square(mode, color))).toEqual([[0], undefined, 0])

			// A fill and an outline, a line, and hatching on a clear and on an opaque background.
			const shape = pen(brush(rop2(emf(), mode), 1, color), 2, color)

			rectangle(shape, 0, 0, 500, 500)
			shape.record(54, writer => writer.i32(1000).i32(1000))
			expect(result(converted(shape.build()))).toEqual([[0, 0], undefined, 0])

			const hatched = (bkMode: number, bkColor: number): ReturnType<typeof converted> => {
				const builder = rop2(emf(), mode)
					.record(18, writer => writer.u32(bkMode))
					.record(25, writer => writer.u32(bkColor))
					.record(39, writer => writer.u32(1).u32(2).u32(color).u32(0))
					.record(37, writer => writer.u32(1))
					.record(37, writer => writer.u32(0x80000008))

				return converted(rectangle(builder, 0, 0, 500, 500).build())
			}
			const blend = mode === 9 ? ItemFlag.BLEND_MULTIPLY : ItemFlag.BLEND_LIGHTEN

			expect(result(hatched(1, other))).toEqual([[0], undefined, 0])
			expect(result(hatched(2, other))).toEqual([[blend], 0xffffffff, 0])

			// An outline in another colour still blends.
			const mixed = pen(brush(rop2(emf(), mode), 1, color), 2, 0x3399cc)

			expect(result(converted(rectangle(mixed, 0, 0, 500, 500).build()))).toEqual([[blend], 0xffffffff, 0])
		}
	})

	it("inverts the outline and the fill once where they overlap", () => {
		const builder = brush(emf(), 1, 0)

		rectangle(rop2(pen(builder, 2, 0x0000ff), 6), 250, 250, 750, 750)
		builder.record(37, writer => writer.u32(0x80000005))
		rectangle(builder, 250, 250, 750, 750)

		const list = converted(builder.build()).list

		// The fill, then the outline outside it; without a brush the whole outline.
		expect(list.itemCount).toBe(3)
		expect([0, 1, 2].map(item => blendOf(list, item))).toEqual(new Array(3).fill(ItemFlag.BLEND_DIFFERENCE))
		expect([strokeOf(list, 0), paintOf(list, 1), paintOf(list, 2)]).toEqual([undefined, undefined, undefined])
		expect(list.clips[list.itemClip(1)]?.subtract).toHaveLength(1)
		expect(list.itemClip(2)).toBe(-1)
		expect(list.paints[strokeOf(list, 2)?.paint ?? -1]).toEqual(WHITE)
	})

	it("keeps a pen's own colour across raster operations", () => {
		const builder = pen(emf(), 1, 0x3399cc)

		for (const mode of [13, 6, 4, 13]) rop2(builder, mode).record(54, writer => writer.i32(1000).i32(1000))

		const list = converted(builder.build()).list

		expect([0, 1, 2, 3].map(item => list.paints[strokeOf(list, item)?.paint ?? -1])).toEqual(
			[0xcc9933ff, 0xffffffff, 0x3366ccff, 0xcc9933ff].map(color => ({ kind: "solid", color }))
		)
	})

	it("inverts hatched and bitmap brushes as tiles of their own", () => {
		const { info, bits } = dib24(4, 2, 0x112233)
		const builder = emf()
			.record(39, writer => writer.u32(1).u32(2).u32(0x3399cc).u32(0))
			.record(37, writer => writer.u32(1))
			.record(37, writer => writer.u32(0x80000008))

		rectangle(rop2(builder, 13), 0, 0, 500, 500)
		rectangle(rop2(builder, 4), 0, 0, 500, 500)
		builder
			.record(94, writer =>
				writer
					.u32(2)
					.u32(0)
					.u32(32)
					.u32(info.length)
					.u32(32 + info.length)
					.u32(bits.length)
					.raw(info)
					.raw(bits)
			)
			.record(37, writer => writer.u32(2))
		rectangle(rop2(builder, 13), 0, 0, 500, 500)
		rectangle(rop2(builder, 4), 0, 0, 500, 500)

		const list = converted(builder.build()).list
		const images = [0, 1, 2, 3].map(item => {
			const paint = paintOf(list, item)

			return paint?.kind === "image" ? paint.image : -1
		})

		expect(new Set(images).size).toBe(4)
		// The decoded, inverted copy of a bitmap shown as stored.
		expect(images.slice(2).map(image => list.images[image]?.format)).toEqual(["bmp", "png"])
	})

	// A WMF fill of XOR, an AND with a 2 x 1 black and white pattern one unit larger, and XOR again.
	const stipple = (color: readonly number[], last: readonly number[] = color): WmfBuilder => {
		const pattern = new ByteWriter()
			.u16(5)
			.u16(0)
			.u32(40)
			.i32(2)
			.i32(1)
			.u16(1)
			.u16(1)
			.u32(0)
			.u32(4)
			.u32(0)
			.u32(0)
			.u32(2)
			.u32(0)
			.u32(0)
			.u32(0xffffff)
			.raw([0x40, 0, 0, 0])
			.done()
		const polygon = [4, 100, 100, 700, 100, 700, 400, 100, 400]

		return wmf()
			.record(0x2fa, [5, 0, 0, 0, 0])
			.record(0x12d, [0])
			.record(0x104, [7])
			.record(0x2fc, [0, ...color, 0])
			.record(0x12d, [1])
			.record(0x324, polygon)
			.record(0x104, [11])
			.record(0x324, polygon)
			.record(0x104, [9])
			.recordBytes(0x142, pattern)
			.record(0x12d, [2])
			.record(0x41b, [401, 701, 100, 100])
			.record(0x104, [7])
			.record(0x2fc, [0, ...last, 0])
			.record(0x12d, [3])
			.record(0x324, polygon)
	}

	it("draws XOR, a stippled AND and XOR as the stipple in the colour, clear between its dots", () => {
		// Mid grey.
		const result = converted(stipple([0x8080 - 0x10000, 0x80]).build([0, 0, 1440, 720]))
		const list = result.list
		const paint = paintOf(list, 0)
		const image = paint?.kind === "image" ? list.images[paint.image] : undefined
		const png = image?.bytes ?? new Uint8Array()

		expect([list.itemCount, result.unsupported, list.background, blendOf(list, 0)]).toEqual([1, 0, undefined, 0])
		expect(bounds(list, 0)).toEqual([6.67, 6.67, 46.67, 26.67])
		// Scanline filter byte, then a grey dot and a clear one.
		expect(image?.format).toBe("png")
		expect(Array.from(unzlibSync(png.subarray(41, png.length - 16))).slice(1)).toEqual([0x80, 0x80, 0x80, 0xff, 0x80, 0x80, 0x80, 0])
	})

	it("keeps the three fills of an XOR sequence in different colours", () => {
		const result = converted(stipple([0x8080 - 0x10000, 0x80], [0x4040, 0x40]).build([0, 0, 1440, 720]))

		expect(result.list.itemCount).toBe(3)
		expect(result.unsupported).toBe(2)
	})
})

describe("path brackets", () => {
	const bracket = (draw: number, points: readonly (readonly [number, number, number])[]): number[] => {
		const builder = emf()
			.record(38, writer => writer.u32(1).u32(0).i32(20).i32(0).u32(0))
			.record(37, writer => writer.u32(1))
			.record(59)

		// MoveToEx 27, LineTo 54, CloseFigure 61.
		for (const [type, x, y] of points) builder.record(type, writer => (type === 61 ? undefined : writer.i32(x).i32(y)))

		const list = converted(
			builder
				.record(60)
				.record(draw, writer => writer.i32(0).i32(0).i32(0).i32(0))
				.build()
		).list

		expect(list.itemCount).toBe(1)

		return Array.from(list.commands.subarray(0, list.commandCount))
	}
	const { MOVE, LINE, CLOSE } = PathCommand
	const corner = [
		[27, 0, 0],
		[54, 900, 0],
		[54, 900, 900]
	] as const

	it("closes the open figures of StrokeAndFillPath", () => {
		expect(bracket(63, corner)).toEqual([MOVE, LINE, LINE, CLOSE])
		expect(bracket(63, [...corner, ...corner])).toEqual([MOVE, LINE, LINE, CLOSE, MOVE, LINE, LINE, CLOSE])
		// A closed figure and moves without a segment stay as they are.
		expect(bracket(63, [[27, 5, 5], ...corner, [61, 0, 0], [27, 5, 5]])).toEqual([MOVE, MOVE, LINE, LINE, CLOSE, MOVE])
	})

	it("leaves the figures of StrokePath open", () => {
		expect(bracket(64, corner)).toEqual([MOVE, LINE, LINE])
	})
})

describe("WMF text without advances", () => {
	const text = (builder: WmfBuilder, value: string, dx: readonly number[] | null = null): WmfBuilder =>
		builder.recordBytes(0xa32, wmfTextParams(300, 300, value, dx))
	const build = (builder: WmfBuilder): DrawingList => converted(builder.build([0, 0, 1440, 720])).list
	// 30 units of character spacing are 2 px, 1.5 pt.
	const spaced = (align: number): WmfBuilder =>
		wmf().recordBytes(0x2fb, wmfFontParams(-240, "Arial")).record(0x12d, [0]).record(0x12e, [align]).record(0x108, [30])

	it("carries SetTextCharExtra as letter spacing instead of placing characters", () => {
		for (const [align, anchor] of [
			[0, "start"],
			[2, "end"],
			[6, "middle"]
		] as const) {
			const list = build(text(spaced(align), "Hello!"))

			expect(glyphs(list)[0]).toMatchObject({ positions: null, anchor })
			expect(glyphs(list)[0]?.run.spacing).toBeCloseTo(1.5, 5)
			// 16 px type, estimated at 0.55 em per character, and the spacing.
			expect(list.itemFloat(0, ItemFloat.WIDTH)).toBeCloseTo(6 * (16 * 0.55 + 2), 3)
		}
	})

	it("adds SetTextCharExtra to the advances of text that has them", () => {
		const [glyph] = glyphs(build(text(spaced(0), "Hi", [150, 150])))

		expect(glyph?.run.spacing).toBe(0)
		expect(Array.from(glyph?.positions ?? [])).toEqual([5, 17])
	})

	it("scales the letter spacing of advanced text with its size", () => {
		const out = new Output(96, 96)
		const gdi = new Gdi(out, { kind: "wmf", frameWidth: 96, frameHeight: 96 }, [1, 0, 0, 1, 0, 0], [0, 0], [960, 960])

		gdi.setCharExtra(20)
		gdi.text(0, 0, "Hi", null, 1, 0, null, true)

		expect(glyphs(out.list)[0]?.run.spacing).toBeCloseTo(1.5, 5)
	})

	it("moves the current position past the text", () => {
		// TA_UPDATECP with left, right and centred alignment.
		const origins = (align: number, dx: readonly number[] | null = null): number[] => {
			const builder = wmf()
				.recordBytes(0x2fb, wmfFontParams(-240, "Arial"))
				.record(0x12d, [0])
				.record(0x12e, [align | 1])
				.record(0x214, [300, 600])
			const list = build(text(text(builder, "Hello ", dx), "world"))

			return [0, 1].map(item => Math.round(list.itemFloat(item, ItemFloat.A + 4) * 100) / 100)
		}

		// Six characters of 16 px type at 0.55 em.
		expect(origins(0)).toEqual([40, 92.8])
		expect(origins(2)).toEqual([40, -12.8])
		expect(origins(6)).toEqual([40, 40])
		expect(origins(0, [15, 15, 15, 15, 15, 15])).toEqual([40, 46])
	})
})
