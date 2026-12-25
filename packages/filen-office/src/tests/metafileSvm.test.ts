import { zlibSync } from "fflate"
import { describe, expect, it } from "vitest"
import { ItemInt, ItemKind } from "../core/drawingml/displayList"
import { Bytes } from "../core/metafile/bytes"
import { convertSvm, isSvm } from "../core/metafile/svm"
import { bounds } from "./metafileFixtures"
import { decodePng } from "./oracles/presentation/pixel"
import { budget, cpuMs } from "./timing"

// StarView metafile bytes, little-endian, written field by field.
class Writer {
	private readonly out: number[] = []

	u8(value: number): this {
		this.out.push(value & 255)

		return this
	}

	u16(value: number): this {
		return this.u8(value).u8(value >> 8)
	}

	u32(value: number): this {
		return this.u16(value & 0xffff).u16((value >>> 16) & 0xffff)
	}

	i32(value: number): this {
		return this.u32(value >>> 0)
	}

	bytes(values: Uint8Array): this {
		for (const value of values) this.out.push(value)

		return this
	}

	get length(): number {
		return this.out.length
	}

	done(): Uint8Array {
		return Uint8Array.from(this.out)
	}
}

// A VersionCompat block: version, length, then the body.
function compat(version: number, body: Writer): Uint8Array {
	const data = body.done()

	return new Writer().u16(version).u32(data.length).bytes(data).done()
}

function mapMode(unit: number, x = 0, y = 0, scale = 1): Uint8Array {
	return compat(1, new Writer().u16(unit).i32(x).i32(y).i32(scale).i32(1).i32(scale).i32(1).u8(0))
}

function action(type: number, version: number, body: Writer): Uint8Array {
	const data = body.done()

	return new Writer().u16(type).u16(version).u32(data.length).bytes(data).done()
}

// A metafile in 1/100 mm, `width` x `height`.
function svm(width: number, height: number, actions: readonly Uint8Array[]): Uint8Array {
	const header = new Writer().u32(0).bytes(mapMode(0)).i32(width).i32(height).u32(actions.length)
	const out = new Writer().bytes(new TextEncoder().encode("VCLMTF")).bytes(compat(1, header))

	for (const item of actions) out.bytes(item)

	return out.done()
}

function utf16(text: string): Writer {
	const out = new Writer()

	for (let k = 0; k < text.length; k++) out.u16(text.charCodeAt(k))

	return out
}

// A colour in the named form gradients, hatches and colour keys use: a user-colour flag, then 16-bit channels.
function namedColor(rgb: number): Uint8Array {
	const channel = (shift: number): number => ((rgb >> shift) & 255) * 257

	return new Writer().u16(0x8000).u16(channel(16)).u16(channel(8)).u16(channel(0)).done()
}

interface DibParts {
	readonly width: number
	readonly height: number
	readonly bitCount: number
	readonly compression?: number
	// Colour table or channel masks, entries of four bytes.
	readonly table?: readonly number[]
	readonly bits: readonly number[]
	// The file size the header claims.
	readonly fileSize?: number
	// Header fields as VCL writes them when the stream compresses its bitmaps: table and bits in one zlib stream.
	readonly zcodec?: boolean
}

function dibStream(parts: DibParts): Uint8Array {
	const table = parts.table ?? []
	const body = Uint8Array.from([...table, ...parts.bits])
	const compression = parts.compression ?? 0
	const offBits = 54 + table.length
	const out = new Writer()
		.u8(0x42)
		.u8(0x4d)
		.u32(parts.fileSize ?? offBits + parts.bits.length)
		.u32(0)
		.u32(offBits)
		.u32(40)
		.i32(parts.width)
		.i32(parts.height)
		.u16(1)
		.u16(parts.bitCount)
		.u32(parts.zcodec === true ? 0x01004453 : compression)
		.u32(parts.bits.length)
		.i32(0)
		.i32(0)
		.u32(parts.bitCount <= 8 ? table.length / 4 : 0)
		.u32(0)

	if (parts.zcodec !== true) return out.bytes(body).done()

	const coded = zlibSync(body)

	return out.u32(coded.length).u32(body.length).u32(compression).bytes(coded).done()
}

// The 256 greys of an alpha mask's colour table.
const GREYS = Array.from({ length: 256 }, (_, k) => [k, k, k, 0]).flat()

// A scaled BitmapEx over the frame's left half: the bitmap, and behind the magic numbers its mask.
function maskedBitmap(bitmap: Uint8Array, mask: Uint8Array): Uint8Array {
	return action(120, 1, new Writer().bytes(bitmap).u32(0x25091962).u32(0xacb20201).u8(2).bytes(mask).i32(0).i32(0).i32(1270).i32(2540))
}

function played(actions: readonly Uint8Array[]): Extract<ReturnType<typeof convertSvm>, { ok: true }> {
	const result = convertSvm(new Bytes(svm(2540, 2540, actions)))

	if (!result.ok) throw new Error(result.reason)

	return result
}

// The first embedded image's pixels as [r, g, b, a] rows, or undefined when it is no PNG.
function pngPixels(result: ReturnType<typeof played>): number[][] | undefined {
	const image = result.list.images[0]
	const decoded = image?.format === "png" ? decodePng(image.bytes ?? new Uint8Array(0)) : undefined

	return decoded === undefined
		? undefined
		: Array.from({ length: decoded.width * decoded.height }, (_, k) => Array.from(decoded.data.subarray(k * 4, k * 4 + 4)))
}

const AFTER = action(103, 1, new Writer().i32(0).i32(0).i32(100).i32(100))

const FILL_RED = action(133, 1, new Writer().u32(0x00ff0000).u8(1))
const NO_LINE = action(132, 1, new Writer().u32(0).u8(0))

describe("StarView metafiles", () => {
	it("draws rectangles and polygons in the fill colour, mapped from the metafile's units to px", () => {
		const bytes = svm(2540, 2540, [
			FILL_RED,
			NO_LINE,
			action(103, 1, new Writer().i32(0).i32(0).i32(1270).i32(1270)),
			action(111, 2, new Writer().u16(1).u16(3).i32(0).i32(2540).i32(2540).i32(2540).i32(1270).i32(1270).u16(0))
		])

		expect(isSvm(new Bytes(bytes))).toBe(true)

		const result = convertSvm(new Bytes(bytes))

		if (!result.ok) throw new Error(result.reason)

		// One inch (2540 hundredths of a millimetre) is 96 px.
		expect(result.frame).toEqual([0, 0, 96, 96])
		expect(result.list.itemCount).toBe(2)
		expect(result.list.paints[result.list.itemInt(0, ItemInt.FILL)]).toMatchObject({ kind: "solid", color: 0xff0000ff })
		expect(result.unsupported).toBe(0)
		expect(result.truncated).toBe(false)
	})

	it("draws text array actions in their font, the Unicode form whichever way the stream wrote its text", () => {
		const font = action(
			138,
			1,
			new Writer().bytes(
				compat(
					1,
					new Writer()
						.u16(5)
						.bytes(new TextEncoder().encode("Arial"))
						.u16(0)
						.i32(0)
						.i32(494)
						.u16(0)
						.u16(0)
						.u16(2)
						.u16(8)
						.u16(0)
						.u16(0)
						.u16(0)
						.u16(0x0409)
						.u16(0)
						.u16(0)
						.u8(0)
						.u8(0)
						.u8(0)
						.u8(0)
				)
			)
		)
		// "Hi" as UTF-16 with a 32-bit length, then index, length, the character ends, and the Unicode copy.
		const text = action(
			113,
			2,
			new Writer()
				.i32(100)
				.i32(500)
				.u32(2)
				.bytes(utf16("Hi").done())
				.u16(0)
				.u16(2)
				.u32(2)
				.i32(200)
				.i32(400)
				.u16(2)
				.bytes(utf16("Hi").done())
		)
		const result = convertSvm(new Bytes(svm(2540, 1000, [font, action(136, 1, new Writer().u16(1)), text])))

		if (!result.ok) throw new Error(result.reason)

		const texts = Array.from({ length: result.list.itemCount }, (_, item) => item).filter(
			item => result.list.kind(item) === ItemKind.TEXT
		)

		expect(texts.length).toBe(1)
		const drawnText = result.list.texts[0]

		expect(drawnText?.kind === "glyphs" ? drawnText.run.text : undefined).toBe("Hi")
	})

	it("clips to an intersected rectangle and restores the clip a push saved", () => {
		const result = convertSvm(
			new Bytes(
				svm(2540, 2540, [
					action(139, 1, new Writer().u16(0x20)),
					action(129, 1, new Writer().i32(0).i32(0).i32(1270).i32(1270)),
					FILL_RED,
					action(103, 1, new Writer().i32(0).i32(0).i32(2540).i32(2540)),
					action(140, 1, new Writer()),
					action(103, 1, new Writer().i32(0).i32(0).i32(2540).i32(2540))
				])
			)
		)

		if (!result.ok) throw new Error(result.reason)

		expect(result.list.itemClip(0)).toBeGreaterThanOrEqual(0)
		expect(result.list.itemClip(1)).toBe(-1)
	})

	it("skips actions it does not know by their length, and ends a truncated metafile with what it drew", () => {
		const unknown = action(999, 1, new Writer().u32(1).u32(2))
		const rect = action(103, 1, new Writer().i32(0).i32(0).i32(100).i32(100))
		const whole = svm(2540, 2540, [FILL_RED, unknown, rect, rect])
		const result = convertSvm(new Bytes(whole.subarray(0, whole.length - 10)))

		if (!result.ok) throw new Error(result.reason)

		expect(result.list.itemCount).toBe(1)
		expect(result.truncated).toBe(true)
	})

	it("plays a nested picture (EPS substitute) within its own action, whatever count its header claims", () => {
		// The substitute's header claims every action after it; played to the file's end, each EPS would replay all the
		// later ones (and their EPS actions, to the nesting limit).
		const nested = new Writer()
			.bytes(new TextEncoder().encode("VCLMTF"))
			.bytes(compat(1, new Writer().u32(0).bytes(mapMode(0)).i32(2540).i32(2540).u32(0xffffffff)))
			.done()
		const eps = action(
			143,
			1,
			new Writer()
				.bytes(compat(1, new Writer().u16(0).u32(0)))
				.i32(0)
				.i32(0)
				.i32(100)
				.i32(100)
				.bytes(nested)
		)
		const xor = action(141, 1, new Writer().u16(1))
		const polygon = new Writer().u16(65535)

		for (let k = 0; k < 65535; k++) polygon.i32(k).i32(k)

		const line = action(109, 1, polygon)
		const actions: Uint8Array[] = []

		for (let k = 0; k < 24; k++) actions.push(eps, xor, line)

		const bytes = svm(2540, 2540, actions)
		const start = cpuMs()
		const result = convertSvm(new Bytes(bytes))

		expect(result.ok).toBe(true)
		// One pass over 12.6 MB of points.
		expect(cpuMs() - start).toBeLessThan(budget(1000))
	}, 120_000)

	it("refuses an EPS whose PostScript runs past its action, and counts it", () => {
		const eps = action(
			143,
			1,
			new Writer()
				.bytes(compat(1, new Writer().u16(0).u32(0x7fffffff)))
				.i32(0)
				.i32(0)
				.i32(100)
				.i32(100)
		)
		const result = convertSvm(new Bytes(svm(2540, 2540, [FILL_RED, eps, action(103, 1, new Writer().i32(0).i32(0).i32(100).i32(100))])))

		if (!result.ok) throw new Error(result.reason)

		expect(result.unsupported).toBe(1)
		expect(result.list.itemCount).toBe(1)
	})

	it("reads a complex (Bézier) polygon after its own version header, bounded by its length", () => {
		// A PolyPolygon (version 2) whose one polygon is replaced by a complex one: a curve from (0, 0) through two
		// control points to (2540, 0), then a line back down, its points flagged 0 1 1 0 0.
		const curve = new Writer()
			.u16(5)
			.i32(0)
			.i32(0)
			.i32(800)
			.i32(2540)
			.i32(1700)
			.i32(2540)
			.i32(2540)
			.i32(0)
			.i32(1270)
			.i32(1270)
			.u8(1)
			.bytes(Uint8Array.of(0, 1, 1, 0, 0))
		const shape = new Writer().u16(1).u16(2).i32(0).i32(0).i32(10).i32(10).u16(1).u16(0).bytes(compat(1, curve))
		const result = convertSvm(new Bytes(svm(2540, 2540, [FILL_RED, NO_LINE, action(111, 2, shape)])))

		if (!result.ok) throw new Error(result.reason)

		const list = result.list
		let maxX = 0
		let maxY = 0

		for (let k = 0; k < list.coordCount; k += 2) {
			maxX = Math.max(maxX, list.coords[k] ?? 0)
			maxY = Math.max(maxY, list.coords[k + 1] ?? 0)
		}

		// The curve's end at the frame's right edge, its control points within the frame, a cubic among the commands.
		expect(maxX).toBeCloseTo(96, 3)
		expect(maxY).toBeLessThanOrEqual(96)
		expect(Array.from(list.commands.subarray(0, list.commandCount))).toContain(2)
	})

	it("draws a bitmap whose pixels the stream compressed (a ZCodec DIB)", () => {
		// 2 x 1, 24-bit, bottom-up: a red and a blue pixel (BGR), the row padded to 8 bytes.
		const pixels = Uint8Array.of(0, 0, 255, 255, 0, 0, 0, 0)
		const coded = zlibSync(pixels)
		const info = new Writer().u32(40).i32(2).i32(1).u16(1).u16(24).u32(0x01004453).u32(pixels.length).i32(0).i32(0).u32(0).u32(0)
		const dib = new Writer()
			.u8(0x42)
			.u8(0x4d)
			// The file size VCL writes is the uncompressed one; the stream ends after the coded bytes.
			.u32(14 + 40 + pixels.length + 4096)
			.u32(0)
			.u32(54)
			.bytes(info.done())
			.u32(coded.length)
			.u32(pixels.length)
			.u32(0)
			.bytes(coded)
		const bitmap = action(117, 1, new Writer().bytes(dib.done()).i32(0).i32(0).i32(2540).i32(1270))
		const after = action(103, 1, new Writer().i32(0).i32(0).i32(2540).i32(1270))
		const result = convertSvm(new Bytes(svm(2540, 1270, [bitmap, after])))

		if (!result.ok) throw new Error(result.reason)

		expect(result.unsupported).toBe(0)
		expect(result.list.images.length).toBe(1)
		// The destination after the bitmap is read from where the coded bytes end: the bitmap and the rectangle.
		expect(result.list.itemCount).toBe(2)

		const image = result.list.images[0]
		const bmp = new Bytes(image?.bytes ?? new Uint8Array(0))

		// Wrapped as a plain BMP: the compression the stream named, then the inflated rows.
		expect(image?.format).toBe("bmp")
		expect(bmp.u32(30)).toBe(0)
		expect(Array.from(bmp.sub(bmp.u32(10), 8))).toEqual(Array.from(pixels))
	})

	it("ends a bitmap where its pixels end, whatever file size its header claims", () => {
		// 3 x 2 at 24 bits: rows of 9 bytes padded to 12, a file size counting them unpadded; then an RLE8 mask (all opaque)
		// whose file size is the uncompressed one.
		const rows = Array.from({ length: 24 }, (_, k) => k)
		const bitmap = dibStream({ width: 3, height: 2, bitCount: 24, bits: rows, fileSize: 54 + 18 })
		const mask = dibStream({
			width: 3,
			height: 2,
			bitCount: 8,
			compression: 1,
			table: GREYS,
			bits: [3, 0, 0, 0, 3, 0, 0, 0, 0, 1],
			fileSize: 54 + 1024 + 4096
		})
		const result = played([maskedBitmap(bitmap, mask), AFTER])

		expect(result.unsupported).toBe(0)
		expect(result.list.itemCount).toBe(2)
		expect(bounds(result.list, 0)).toEqual([0, 0, 48, 96])
		// A mask without a transparent pixel leaves the bitmap as stored.
		expect(result.list.images[0]?.format).toBe("bmp")

		// A file size past the pixels (a 32-bit device scanline) does not run into the fields behind them.
		const long = dibStream({ width: 1, height: 1, bitCount: 24, bits: [1, 2, 3, 0], fileSize: 54 + 12 })
		const scaled = played([action(117, 1, new Writer().bytes(long).i32(0).i32(0).i32(1270).i32(2540))])

		expect(bounds(scaled.list, 0)).toEqual([0, 0, 48, 96])
	})

	it("reads a mask as transparency: black opaque, white transparent, greys between", () => {
		const bitmap = dibStream({ width: 2, height: 1, bitCount: 24, bits: [0, 0, 255, 255, 0, 0, 0, 0] })
		const mono = dibStream({ width: 2, height: 1, bitCount: 1, table: [0, 0, 0, 0, 255, 255, 255, 0], bits: [0x40, 0, 0, 0] })
		const grey = dibStream({ width: 2, height: 1, bitCount: 8, compression: 1, table: GREYS, bits: [1, 0, 1, 128, 0, 1] })
		const plainGrey = dibStream({ width: 2, height: 1, bitCount: 8, table: GREYS, bits: [0, 128, 0, 0] })

		expect(pngPixels(played([maskedBitmap(bitmap, mono)]))).toEqual([
			[255, 0, 0, 255],
			[0, 0, 255, 0]
		])

		for (const mask of [grey, plainGrey]) {
			const result = played([maskedBitmap(bitmap, mask)])

			expect(result.unsupported).toBe(0)
			expect(pngPixels(result)).toEqual([
				[255, 0, 0, 255],
				[0, 0, 255, 127]
			])
		}
	})

	it("applies a mask to a run-length coded bitmap", () => {
		// Five pixels a row: a run and a literal (padded), then a skip over two pixels and a run.
		const table = [0, 0, 0, 0, 0, 0, 255, 0, 0, 255, 0, 0, 255, 0, 0, 0]
		const mask = dibStream({ width: 5, height: 2, bitCount: 8, compression: 1, table: GREYS, bits: [4, 0, 1, 255, 0, 0, 5, 0, 0, 1] })
		const black = [0, 0, 0, 255]
		const red = [255, 0, 0, 255]
		const green = [0, 255, 0, 255]
		const blue = [0, 0, 255, 255]
		const expected = [black, black, red, red, red, red, red, green, blue, [255, 0, 0, 0]]
		const rle8 = [2, 1, 0, 3, 2, 3, 1, 0, 0, 0, 0, 2, 2, 0, 9, 1, 0, 1]
		const rle4 = [2, 0x11, 0, 3, 0x23, 0x10, 0, 0, 0, 2, 2, 0, 9, 0x11, 0, 1]

		for (const [bitCount, compression, bits] of [
			[8, 1, rle8],
			[4, 2, rle4]
		] as const) {
			const result = played([maskedBitmap(dibStream({ width: 5, height: 2, bitCount, compression, table, bits }), mask), AFTER])

			expect(result.unsupported).toBe(0)
			expect(result.list.itemCount).toBe(2)
			expect(pngPixels(result)).toEqual(expected)
		}
	})

	it("draws a bitmap opaque and counts it when its mask cannot be read", () => {
		const bitmap = dibStream({ width: 1, height: 1, bitCount: 24, bits: [1, 2, 3, 0] })
		const mask = dibStream({ width: 1, height: 1, bitCount: 24, bits: [9, 9, 9, 0] })
		const result = played([maskedBitmap(bitmap, mask), AFTER])

		expect(result.unsupported).toBe(1)
		expect(result.list.itemCount).toBe(2)
		expect(result.list.images[0]?.format).toBe("bmp")

		// A mask whose zlib stream is damaged, and one of an unknown bit depth.
		const damaged = dibStream({ width: 1, height: 1, bitCount: 8, table: GREYS, bits: [0, 0, 0, 0], zcodec: true })

		damaged.fill(0xff, 66)

		for (const unread of [damaged, dibStream({ width: 1, height: 1, bitCount: 12, bits: [0, 0, 0, 0] })]) {
			const opaque = played([maskedBitmap(bitmap, unread), AFTER])

			expect(opaque.unsupported).toBe(1)
			expect(opaque.list.itemCount).toBe(2)
			expect(opaque.list.images[0]?.format).toBe("bmp")
		}
	})

	it("finds the colour table and channel masks of a compressed bitmap inside its zlib stream", () => {
		const table = [0, 0, 255, 0, 255, 0, 0, 0]
		const scaled = (dib: Uint8Array): Uint8Array => action(117, 1, new Writer().bytes(dib).i32(0).i32(0).i32(1270).i32(2540))
		const indexed = played([scaled(dibStream({ width: 2, height: 1, bitCount: 8, table, bits: [0, 1, 0, 0], zcodec: true })), AFTER])
		const bmp = new Bytes(indexed.list.images[0]?.bytes ?? new Uint8Array(0))

		expect(indexed.unsupported).toBe(0)
		expect(indexed.list.itemCount).toBe(2)
		expect(bounds(indexed.list, 0)).toEqual([0, 0, 48, 96])
		expect(Array.from(bmp.sub(54, 8))).toEqual(table)
		expect(Array.from(bmp.sub(62, 4))).toEqual([0, 1, 0, 0])

		// 32 bits with channel masks (red in the low byte).
		const fields = played([
			scaled(
				dibStream({
					width: 1,
					height: 1,
					bitCount: 32,
					compression: 3,
					table: [255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0],
					bits: [10, 20, 30, 0],
					zcodec: true
				})
			)
		])

		expect(pngPixels(fields)).toEqual([[10, 20, 30, 255]])
	})

	it("inflates run-length code longer than the rows it stands for", () => {
		// Single-pixel runs take two bytes a pixel, and every row ends with two more. The last coded row is the top one.
		const width = 8
		const height = 4
		const bits: number[] = []

		for (let y = 0; y < height; y++) {
			for (let x = 0; x < width; x++) bits.push(1, y * width + x)

			bits.push(0, 0)
		}

		bits.push(0, 1)

		const bitmap = dibStream({ width, height, bitCount: 8, compression: 1, table: GREYS, bits, zcodec: true })
		const mask = dibStream({ width: 2, height: 1, bitCount: 8, table: GREYS, bits: [0, 255, 0, 0], zcodec: true })
		const pixels = pngPixels(played([maskedBitmap(bitmap, mask)]))

		expect(pixels?.map(pixel => pixel[0])).toEqual(
			Array.from({ length: width * height }, (_, k) => (height - 1 - Math.floor(k / width)) * width + (k % width))
		)
		expect(pixels?.slice(0, width).map(pixel => pixel[3])).toEqual([255, 255, 255, 255, 0, 0, 0, 0])
	})

	it("reads gradient, hatch and key colours in their named form, behind a plain polygon set", () => {
		const gradient = compat(
			1,
			new Writer()
				.u16(0)
				.bytes(namedColor(0xff0000))
				.bytes(namedColor(0x00ff00))
				.u16(0)
				.u16(0)
				.u16(50)
				.u16(50)
				.u16(100)
				.u16(100)
				.u16(0)
		)
		const square = new Writer().u16(1).u16(4).i32(0).i32(0).i32(2540).i32(0).i32(2540).i32(2540).i32(0).i32(2540).done()

		for (const item of [
			action(125, 1, new Writer().i32(0).i32(0).i32(2540).i32(2540).bytes(gradient)),
			action(148, 1, new Writer().bytes(square).bytes(gradient))
		]) {
			const { list } = played([item])
			const paint = list.paints[list.itemInt(0, ItemInt.FILL)]

			expect(paint?.kind === "gradient" ? Array.from(paint.stops.colors) : undefined).toEqual([0xff0000ff, 0xff0000ff, 0x00ff00ff])
		}

		const hatch = compat(1, new Writer().u16(0).bytes(namedColor(0x0000ff)).i32(254).u16(-450))
		const hatched = played([action(126, 1, new Writer().bytes(square).bytes(hatch))]).list

		expect(hatched.itemCount).toBeGreaterThan(0)
		expect(hatched.paints).toContainEqual({ kind: "solid", color: 0x0000ffff })

		// The colour a bitmap leaves out, then its destination.
		const bitmap = dibStream({ width: 2, height: 1, bitCount: 24, bits: [0, 0, 255, 255, 0, 0, 0, 0] })
		const keyed = played([
			action(
				120,
				1,
				new Writer()
					.bytes(bitmap)
					.u32(0x25091962)
					.u32(0xacb20201)
					.u8(1)
					.bytes(namedColor(0x0000ff))
					.i32(0)
					.i32(0)
					.i32(1270)
					.i32(2540)
			)
		])

		expect(bounds(keyed.list, 0)).toEqual([0, 0, 48, 96])
		expect(pngPixels(keyed)?.map(pixel => pixel[3])).toEqual([255, 0])
	})

	it("draws nothing for a wallpaper, whose rectangle the format does not store", () => {
		const wallpaper = compat(3, new Writer().bytes(namedColor(0xffffff)).u16(8).bytes(new Uint8Array(6)).u32(0x00ffffff))
		const result = played([FILL_RED, AFTER, action(127, 1, new Writer().bytes(wallpaper))])

		expect(result.list.itemCount).toBe(1)
		expect(result.unsupported).toBe(1)
	})

	it("keeps the origin in place under a relative map mode's scale", () => {
		const rect = action(103, 1, new Writer().i32(0).i32(0).i32(100).i32(100))
		const left = (x: number, scale: number): number | undefined => {
			const actions = [
				FILL_RED,
				NO_LINE,
				action(137, 1, new Writer().bytes(mapMode(10, 100, 100))),
				action(137, 1, new Writer().bytes(mapMode(13, x, x, scale))),
				rect
			]

			return bounds(played(actions).list, 0)[0]
		}

		// (0 + 100 / 2 + x) * 2, the unit a pixel.
		expect(left(0, 2)).toBe(100)
		expect(left(10, 2)).toBe(120)
		// A zero scale leaves no NaN behind.
		expect(left(0, 0)).toBe(0)
	})

	it("refuses bytes without the header as malformed", () => {
		expect(convertSvm(new Bytes(new Uint8Array(40)))).toEqual({ ok: false, reason: "malformed" })
		expect(convertSvm(new Bytes(svm(0, 0, [])))).toEqual({ ok: false, reason: "malformed" })
	})
})
