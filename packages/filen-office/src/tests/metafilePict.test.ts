import { describe, expect, it } from "vitest"
import { ItemInt, ItemKind } from "../core/drawingml/displayList"
import { Bytes } from "../core/metafile/bytes"
import { convertPict, isPict } from "../core/metafile/pict"
import { SYMBOL_CHARSET, decodeAnsi } from "../core/metafile/text"
import { decodePng } from "./oracles/presentation/pixel"

// A version 2 picture (Inside Macintosh: Imaging With QuickDraw, Appendix A): big-endian words, opcodes word-aligned.
class Pict {
	private readonly out: number[] = []

	word(...values: number[]): this {
		for (const value of values) this.out.push((value >> 8) & 255, value & 255)

		return this
	}

	long(value: number): this {
		return this.word((value >>> 16) & 0xffff, value & 0xffff)
	}

	byte(...values: number[]): this {
		this.out.push(...values.map(value => value & 255))

		return this
	}

	align(): this {
		if (this.out.length % 2 === 1) this.out.push(0)

		return this
	}

	done(): Uint8Array {
		return Uint8Array.from(this.out)
	}
}

// picSize, picFrame (top, left, bottom, right), version 2 and a standard header (-1, 72 dpi frame).
function picture(width: number, height: number, body: (p: Pict) => void): Uint8Array {
	const p = new Pict().word(0, 0, 0, height, width, 0x0011, 0x02ff, 0x0c00)

	p.word(0xffff, 0xffff).word(0, 0, 0, 0, 0, height, 0, width).word(0, 0)
	body(p)
	p.align().word(0x00ff)

	return p.done()
}

// A QuickTime-compressed image (opcode 0x8200): identity matrix, a 2x2 source rectangle, no matte or mask, an empty
// image description and then `data`.
function quickTime(p: Pict, data: readonly number[]): void {
	const body = new Pict().word(0)

	for (const value of [0x10000, 0, 0, 0, 0x10000, 0, 0, 0, 0x40000000]) body.long(value)

	body.long(0)
		.word(0, 0, 0, 0)
		.word(0)
		.word(0, 0, 2, 2)
		.long(0)
		.long(0)
		.long(4)
		.byte(...data)
		.align()

	const bytes = body.done()

	p.word(0x8200)
		.long(bytes.length)
		.byte(...bytes)
}

// A PNG signature and IHDR chunk declaring `width` x `height`.
function pngHeader(width: number, height: number): number[] {
	const be = (value: number): number[] => [value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]

	return [
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...be(13),
		0x49,
		0x48,
		0x44,
		0x52,
		...be(width),
		...be(height),
		8,
		6,
		0,
		0,
		0,
		...be(0)
	]
}

// A BkPixPat (0x0012) of type 1 whose `width` x `height` pixmap has empty packed rows but the first, which is 255
// PackBits no-ops (flag 128): read as opcodes instead of stepped over, its count would end the picture (0x00FF).
function emptyPixPattern(p: Pict, width: number, height: number, rowBytes: number, pixelSize: number): void {
	p.word(0x0012, 1).word(0, 0, 0, 0)
	p.word(0x8000 | rowBytes, 0, 0, height, width)
	p.word(0, 0)
		.long(0)
		.long(0x480000)
		.long(0x480000)
		.word(0, pixelSize, pixelSize === 32 ? 3 : 1, 8)
		.long(0)
		.long(0)
		.long(0)

	if (pixelSize <= 8) p.long(0).word(0, 0).word(0, 0, 0, 0)

	p.word(255).byte(...new Array<number>(255).fill(128))

	for (let row = 1; row < height; row++) p.word(0)

	p.align()
}

// The converted picture; `body` writes its opcodes.
function converted(width: number, height: number, body: (p: Pict) => void) {
	const result = convertPict(new Bytes(picture(width, height, body)))

	if (!result.ok) throw new Error(result.reason)

	return result
}

// An item's painted bounds (x0, y0, x1, y1) in px, strokes included.
function bounds(result: ReturnType<typeof converted>, item: number): number[] {
	return Array.from(result.list.itemBounds.subarray(item * 4, item * 4 + 4))
}

// The solid colour an item is filled with, else stroked with.
function color(result: ReturnType<typeof converted>, item: number): number | undefined {
	const list = result.list
	const fill = list.itemInt(item, ItemInt.FILL)
	const paint = list.paints[fill >= 0 ? fill : (list.strokes[list.itemInt(item, ItemInt.STROKE)]?.paint ?? -1)]

	return paint?.kind === "solid" ? paint.color : undefined
}

function textRuns(result: ReturnType<typeof converted>): { font: string; text: string }[] {
	return result.list.texts.flatMap(text => (text.kind === "glyphs" ? [{ font: text.run.font, text: text.run.text }] : []))
}

const JPEG = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 8, 0, 2, 0, 2, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xff, 0xd9]

describe("QuickDraw pictures", () => {
	it("draws rectangles and ovals in the RGB foreground colour, frames inside their rectangle", () => {
		const bytes = picture(72, 72, p => {
			p.word(0x001a, 0xffff, 0, 0)
			p.word(0x0031, 0, 0, 36, 36)
			p.word(0x0007, 4, 4)
			p.word(0x0050, 36, 36, 72, 72)
		})

		expect(isPict(new Bytes(bytes))).toBe(true)

		const result = convertPict(new Bytes(bytes))

		if (!result.ok) throw new Error(result.reason)

		// 72 points are 96 px.
		expect(result.frame).toEqual([0, 0, 96, 96])
		expect(result.list.itemCount).toBe(2)
		expect(result.list.paints[result.list.itemInt(0, ItemInt.FILL)]).toMatchObject({ kind: "solid", color: 0xff0000ff })
		expect(result.list.itemInt(1, ItemInt.FILL)).toBe(-1)
		expect(result.list.strokes[result.list.itemInt(1, ItemInt.STROKE)]?.width).toBeCloseTo(4 * (96 / 72), 6)
	})

	it("draws text at the pen location in Mac Roman", () => {
		const bytes = picture(200, 50, p => {
			p.word(0x000d, 18)
			p.word(0x0028, 30, 10).byte(4, 0x43, 0x61, 0xca, 0x8e)
		})
		const result = convertPict(new Bytes(bytes))

		if (!result.ok) throw new Error(result.reason)

		const text = result.list.texts[0]

		expect(result.list.kind(0)).toBe(ItemKind.TEXT)
		expect(text?.kind === "glyphs" ? text.run.text : undefined).toBe("Ca\u00a0é")
	})

	it("unpacks a PackBits pixmap through its colour table and a 32-bit direct pixmap's component planes", () => {
		const bytes = picture(4, 2, p => {
			// 8-bit indexed 4x2: rows packed (rowBytes 8), colour 0 red and 1 blue.
			p.word(0x0098, 0x8008, 0, 0, 2, 4)
			p.word(0, 0).long(0).long(0x480000).long(0x480000).word(0, 8, 1, 8).long(0).long(0).long(0)
			p.long(0).word(0, 1).word(0, 0xffff, 0, 0).word(1, 0, 0, 0xffff)
			p.word(0, 0, 2, 4).word(0, 0, 2, 4).word(0)
			// Row 0: four literal bytes 0 1 0 1 (then pad); row 1: 0 repeated 8 times.
			p.byte(9, 7, 0, 1, 0, 1, 0, 0, 0, 0).byte(2, 0xf9, 0)
			p.align()
			// 32-bit direct 2x1, packType 4, three planes R, G, B.
			p.word(0x009a).long(0xff).word(0x8008, 0, 0, 1, 2)
			p.word(0, 4).long(0).long(0x480000).long(0x480000).word(16, 32, 3, 8).long(0).long(0).long(0)
			p.word(0, 0, 1, 2).word(0, 0, 1, 2).word(0)
			p.byte(7, 5, 0x10, 0x20, 0x30, 0x40, 0x50, 0x60)
		})
		const result = convertPict(new Bytes(bytes))

		if (!result.ok) throw new Error(result.reason)

		const images = result.list.images.map(image => decodePng(image.bytes ?? new Uint8Array(0)))

		expect(images.length).toBe(2)
		expect(Array.from(images[0]?.data.subarray(0, 8) ?? [])).toEqual([255, 0, 0, 255, 0, 0, 255, 255])
		expect(Array.from(images[1]?.data ?? [])).toEqual([0x10, 0x30, 0x50, 255, 0x20, 0x40, 0x60, 255])
		expect(result.truncated).toBe(false)
	})

	it("refuses a bitmap whose rows claim more than its pixels need, or than the picture holds, before allocating them", () => {
		const before = process.resourceUsage().maxRSS
		// A PackBitsRect 1 px wide and 32767 rows tall claiming 16383 bytes a row (half a gigabyte unpacked).
		const tall = picture(72, 72, p => {
			p.word(0x0098, 0x3fff, 0, 0, 0x7fff, 1)
			p.word(0, 0, 1, 1, 0, 0, 1, 1, 0)

			for (let row = 0; row < 0x7fff; row++) p.word(2, 0x0001)
		})
		const result = convertPict(new Bytes(tall))

		if (!result.ok) throw new Error(result.reason)

		expect(result.truncated).toBe(true)
		expect(result.list.images.length).toBe(0)
		expect((process.resourceUsage().maxRSS - before) / 1024).toBeLessThan(64)
	})

	it("embeds QuickTime PNG and JPEG images only within the per-image pixel bound", () => {
		const small = convertPict(
			new Bytes(
				picture(72, 72, p => {
					quickTime(p, pngHeader(2, 2))
					quickTime(p, JPEG)
				})
			)
		)

		if (!small.ok) throw new Error(small.reason)

		expect(small.list.images.map(image => image.format)).toEqual(["png", "jpeg"])
		expect(small.unsupported).toBe(0)

		const bomb = convertPict(new Bytes(picture(72, 72, p => quickTime(p, pngHeader(60000, 60000)))))

		if (!bomb.ok) throw new Error(bomb.reason)

		expect(bomb.list.images.length).toBe(0)
		expect(bomb.unsupported).toBeGreaterThan(0)
	})

	it.each([
		["rectangle", 0x0030, []],
		["round rectangle", 0x0040, []],
		["oval", 0x0050, []],
		["half circle", 0x0060, [0, 180]],
		["full circle", 0x0060, [5, 360]]
	] as const)("keeps a framed %s inside its rectangle", (_, op, angles) => {
		const result = converted(72, 72, p => {
			p.word(0x0007, 8, 8).word(0x000b, 24, 24)
			p.word(op, 0, 0, 72, 72, ...angles)
		})
		const [x0 = -1, y0 = -1, x1 = 97, y1 = 97] = bounds(result, 0)

		expect(result.list.itemCount).toBe(1)
		expect(result.list.itemInt(0, ItemInt.FILL)).toBe(-1)
		expect(x0).toBeGreaterThanOrEqual(-1e-3)
		expect(y0).toBeCloseTo(0, 3)
		expect(x1).toBeCloseTo(96, 3)
		expect(y1).toBeCloseTo(96, 3)
	})

	it("reduces a framed round rectangle's corners by the pen, and paints it with its own", () => {
		// The straight top edge, between the control points of the corners, whose outer radius is 12 points (16 px).
		const topEdge = (result: ReturnType<typeof converted>, y: number): number[] => {
			const { coords, coordCount } = result.list
			const xs: number[] = []

			for (let k = 0; k + 1 < coordCount; k += 2) if (Math.abs((coords[k + 1] ?? 0) - y) < 1e-3) xs.push(coords[k] ?? 0)

			xs.sort((a, b) => a - b)

			return xs.slice(xs.length / 2 - 1, xs.length / 2 + 1)
		}
		const draw = (op: number, corner: number): ReturnType<typeof converted> =>
			converted(72, 72, p => p.word(0x0007, 6, 6).word(0x000b, corner, corner).word(op, 0, 0, 72, 72))
		const framed = topEdge(draw(0x0040, 24), 4)
		const painted = topEdge(draw(0x0041, 24), 0)

		expect(framed[0]).toBeCloseTo(16, 3)
		expect(framed[1]).toBeCloseTo(80, 3)
		expect(painted[0]).toBeCloseTo(16, 3)
		expect(painted[1]).toBeCloseTo(80, 3)
		// Corners smaller than the pen leave a square centreline.
		expect(topEdge(draw(0x0040, 4), 4)[0]).toBeCloseTo(4, 3)
	})

	it.each([
		["rectangle", 0x0030, []],
		["round rectangle", 0x0040, []],
		["oval", 0x0050, []],
		["quarter circle", 0x0060, [0, 90]]
	] as const)("fills a framed %s no wider than its pen", (_, op, angles) => {
		const result = converted(72, 72, p => {
			p.word(0x001a, 0xffff, 0, 0).word(0x0007, 12, 12).word(0x000b, 2, 2)
			p.word(op, 9, 9, 18, 18, ...angles)
		})
		const [x0 = 0, y0 = 0, x1 = 97, y1 = 97] = bounds(result, 0)

		expect(result.list.itemCount).toBe(1)
		expect(color(result, 0)).toBe(0xff0000ff)
		expect(x0).toBeGreaterThanOrEqual(12 - 1e-3)
		expect(y0).toBeCloseTo(12, 3)
		expect(x1).toBeCloseTo(24, 3)
		expect(y1).toBeLessThanOrEqual(24 + 1e-3)
	})

	it("draws nothing for an arc of no angle or no size", () => {
		const result = converted(72, 72, p => {
			for (const op of [0x0060, 0x0061]) {
				p.word(op, 0, 0, 72, 72, 90, 0)
				p.word(op, 0, 0, 0, 72, 0, 360)
				p.word(op, 0, 0, 72, 0, 0, 90)
			}
		})

		expect(result.list.itemCount).toBe(0)
	})

	it.each([
		["rectangle", 0x0030, []],
		["round rectangle", 0x0040, []],
		["oval", 0x0050, []],
		["arc", 0x0060, [0, 90]]
	] as const)("draws nothing for an empty %s", (_, op, angles) => {
		const result = converted(72, 72, p => {
			p.word(0x0007, 4, 4).word(0x000b, 8, 8)

			for (const verb of [0, 1]) {
				p.word(op + verb, 10, 0, 10, 72, ...angles)
				p.word(op + verb, 0, 10, 72, 10, ...angles)
				p.word(op + verb, 20, 0, 10, 72, ...angles)
			}
		})

		expect(result.list.itemCount).toBe(0)
	})

	it("paints the whole oval for arcs of a full circle and more, and a wedge for less", () => {
		const starts = [0, 5, 45, 90, 137, 301]
		const sweeps = [360, -360, 400]
		const result = converted(72, 72, p => {
			for (const start of starts) for (const sweep of sweeps) p.word(0x0061, 0, 0, 72, 72, start, sweep & 0xffff)

			p.word(0x0061, 0, 0, 72, 72, 0, 90)
		})
		const full = starts.length * sweeps.length

		expect(result.list.itemCount).toBe(full + 1)

		for (let item = 0; item <= full; item++) {
			const expected = item === full ? [48, 0, 96, 48] : [0, 0, 96, 96]

			bounds(result, item).forEach((value, k) => expect(value).toBeCloseTo(expected[k] ?? -1, 3))
		}
	})

	it("moves later drawing by the Origin opcode's horizontal, then vertical offset", () => {
		const across = converted(72, 72, p => p.word(0x000c, 9, 0).word(0x0031, 0, 9, 9, 18))
		const down = converted(72, 72, p => p.word(0x000c, 0, 9).word(0x0031, 9, 0, 18, 9))

		expect(bounds(across, 0)).toEqual([0, 0, 12, 12])
		expect(bounds(down, 0)).toEqual([0, 0, 12, 12])
	})

	it("draws RGB pixel patterns in their colour until the pattern changes, apart from the foreground", () => {
		// PixPat type 2: an old pattern, then the RGB colour.
		const rgbPattern = (p: Pict, op: number, ...rgb: number[]): Pict => p.word(op, 2, 0, 0, 0, 0, ...rgb)
		const solid = [0xffff, 0xffff, 0xffff, 0xffff]
		const result = converted(72, 72, p => {
			rgbPattern(p, 0x0014, 0, 0, 0xffff).word(0x0034, 0, 0, 9, 9)
			rgbPattern(p, 0x0012, 0, 0xffff, 0).word(0x0032, 0, 0, 9, 9)
			rgbPattern(p, 0x0013, 0xffff, 0, 0).word(0x0031, 0, 0, 9, 9)
			// The pen's colour also frames and draws lines, whatever foreground is set meanwhile.
			p.word(0x001a, 0, 0xffff, 0xffff).word(0x0030, 0, 0, 9, 9).word(0x0020, 0, 0, 9, 9)
			p.word(0x0028, 30, 10).byte(1, 0x41).align()
			p.word(0x0009, ...solid).word(0x0031, 0, 0, 9, 9)
			p.word(0x000a, ...solid).word(0x0034, 0, 0, 9, 9)
			p.word(0x0002, ...solid).word(0x0032, 0, 0, 9, 9)
			// Black is a colour too.
			rgbPattern(p, 0x0014, 0, 0, 0).word(0x0034, 0, 0, 9, 9)
		})
		const text = result.list.texts[0]

		expect([0, 1, 2, 3, 4].map(item => color(result, item))).toEqual([0x0000ffff, 0x00ff00ff, 0xff0000ff, 0xff0000ff, 0xff0000ff])
		expect(text?.kind === "glyphs" ? text.run.color : undefined).toBe(0x00ffffff)
		expect([6, 7, 8, 9].map(item => color(result, item))).toEqual([0x00ffffff, 0x00ffffff, 0x00ffffff, 0x000000ff])
	})

	it("names the standard fonts selected by id alone, after the picture's own names", () => {
		const ids = [0, 1, 2, 3, 4, 20, 21, 22]
		const result = converted(200, 50, p => {
			for (const id of ids) p.word(0x0003, id).word(0x0028, 30, 10).byte(1, 0x41).align()

			// FontName: length, id, name.
			p.word(0x002c, 8, 20).byte(5, 0x41, 0x72, 0x69, 0x61, 0x6c).align()
			p.word(0x0003, 20).word(0x0028, 30, 10).byte(1, 0x41)
		})

		expect(textRuns(result).map(run => run.font)).toEqual([
			"Chicago",
			"Geneva",
			"New York",
			"Geneva",
			"Monaco",
			"Times",
			"Helvetica",
			"Courier",
			"Arial"
		])
	})

	it("reads symbol-font text code for code, and font names in Mac Roman whatever the font", () => {
		const result = converted(200, 50, p => {
			p.word(0x0003, 23).word(0x0028, 30, 10).byte(3, 0x61, 0xb7, 0xe5).align()
			p.word(0x002c, 5, 300).byte(2, 0x41, 0x8e).align()
			p.word(0x002c, 9, 301).byte(6, 0x53, 0x79, 0x6d, 0x62, 0x6f, 0x6c).align()
			p.word(0x0003, 301).word(0x0028, 30, 10).byte(1, 0xb4).align()
			p.word(0x0003, 300).word(0x0028, 30, 10).byte(1, 0x8e)
		})

		expect(textRuns(result)).toEqual([
			{ font: "Times New Roman", text: "\u03b1\u2022\u2211" },
			{ font: "Times New Roman", text: "\u00d7" },
			{ font: "A\u00e9", text: "\u00e9" }
		])
	})

	it("reads unpacked 16-bit rows as they are", () => {
		const red = 0x7c00
		const blue = 0x001f
		const result = converted(72, 72, p => {
			p.word(0x009a).long(0xff).word(0x8008, 0, 0, 2, 4)
			p.word(0, 1).long(0).long(0x480000).long(0x480000).word(16, 16, 3, 5).long(0).long(0).long(0)
			p.word(0, 0, 2, 4).word(0, 0, 2, 4).word(0)
			p.word(red, red, red, red, blue, blue, blue, blue)
			p.word(0x0031, 0, 0, 36, 36)
		})
		const image = decodePng(result.list.images[0]?.bytes ?? new Uint8Array(0))

		expect(result.truncated).toBe(false)
		expect(result.list.itemCount).toBe(2)
		expect(Array.from(image.data.subarray(0, 4))).toEqual([255, 0, 0, 255])
		expect(Array.from(image.data.subarray(28))).toEqual([0, 0, 255, 255])
	})

	it("reads a 32-bit pixmap one pixel wide unpacked, whatever its packing says", () => {
		const result = converted(72, 72, p => {
			p.word(0x009a).long(0xff).word(0x8004, 0, 0, 2, 1)
			p.word(0, 4).long(0).long(0x480000).long(0x480000).word(16, 32, 3, 8).long(0).long(0).long(0)
			p.word(0, 0, 2, 1).word(0, 0, 2, 1).word(0)
			p.byte(0, 1, 2, 3, 0, 4, 5, 6)
		})

		expect(result.truncated).toBe(false)
		expect(Array.from(decodePng(result.list.images[0]?.bytes ?? new Uint8Array(0)).data)).toEqual([1, 2, 3, 255, 4, 5, 6, 255])
	})

	describe("the fallback after a QuickTime image", () => {
		// A PnSize of 0x00AE and the byte count of the message's opcodes: a font size and an odd-length text.
		const message = (p: Pict): void => {
			p.word(0x0007, 0x00ae, 14)
			p.word(0x000d, 9)
			p.word(0x0028, 30, 10).byte(3, 0x51, 0x54, 0x21)
			p.align()
		}
		// A 1-bit PackBitsRect 8 px wide, shown in a rectangle of `size` points.
		const bitmap = (p: Pict, size: number): void => {
			p.word(0x0098, 1, 0, 0, 2, 8).word(0, 0, 2, 8).word(0, 0, size, size).word(0).byte(0xaa, 0x55)
		}
		const kinds = (result: ReturnType<typeof converted>): ItemKind[] =>
			Array.from({ length: result.list.itemCount }, (_, item) => result.list.kind(item))

		it("steps over the message and draws what follows it", () => {
			const result = converted(72, 72, p => {
				quickTime(p, JPEG)
				message(p)
				p.word(0x0030, 0, 0, 36, 36)
			})

			expect(kinds(result)).toEqual([ItemKind.IMAGE, ItemKind.PATH])
			expect(result.list.strokes[0]?.width).toBeCloseTo(96 / 72, 6)
			expect(result.truncated).toBe(false)
		})

		it("steps over a bitmap on the image's rectangle, once per image", () => {
			const result = converted(72, 72, p => {
				for (let band = 0; band < 2; band++) {
					quickTime(p, JPEG)
					bitmap(p, 2)
				}

				bitmap(p, 2)
				quickTime(p, JPEG)
				bitmap(p, 9)
			})

			expect(result.list.images.map(image => image.format)).toEqual(["jpeg", "jpeg", "png", "jpeg", "png"])
			expect(result.list.itemCount).toBe(5)
			expect(result.truncated).toBe(false)
		})

		it("is drawn when the image is not", () => {
			const result = converted(72, 72, p => {
				quickTime(p, [0x42, 0x4d, 0, 0])
				message(p)
				quickTime(p, [0x42, 0x4d, 0, 0])
				bitmap(p, 2)
			})

			expect(kinds(result)).toEqual([ItemKind.TEXT, ItemKind.IMAGE])
		})

		// The words of a PaintRect, which would be drawn when read as an opcode.
		it.each([
			["unpacked", 0x0090, 4],
			["packed", 0x0098, 8]
		])("ends a picture cut short inside its %s rows", (_, op, rowBytes) => {
			const result = converted(72, 72, p => {
				quickTime(p, JPEG)
				p.word(op, rowBytes, 0, 0, 36, rowBytes * 8)
					.word(0, 0, 36, rowBytes * 8)
					.word(0, 0, 2, 2)
					.word(0)
				p.word(0x0031, 0, 0, 72, 72)
			})

			expect(kinds(result)).toEqual([ItemKind.IMAGE])
			expect(result.truncated).toBe(true)
		})

		it("leaves a pen of that height alone elsewhere", () => {
			const result = converted(720, 720, p => {
				quickTime(p, JPEG)
				p.word(0x0000).word(0x0007, 0x00ae, 14)
				p.word(0x0020, 0, 0, 0, 100)
			})

			expect(kinds(result)).toEqual([ItemKind.IMAGE, ItemKind.PATH])
			expect(result.list.strokes[0]?.width).toBeCloseTo(0xae * (96 / 72), 4)
		})
	})

	it("steps over a pixel pattern's rows without unpacking them", () => {
		const bytes = picture(72, 72, p => {
			// Three 16-megapixel 8-bit patterns, then a 32-bit one whose rows unpack past the decoding bound.
			for (let k = 0; k < 3; k++) emptyPixPattern(p, 4096, 4096, 4096, 8)

			emptyPixPattern(p, 512, 32767, 2051, 32)
			p.word(0x001a, 0xffff, 0, 0)
			p.word(0x0031, 0, 0, 36, 36)
		})
		const result = convertPict(new Bytes(bytes))

		if (!result.ok) throw new Error(result.reason)

		expect(result.truncated).toBe(false)
		expect(result.list.itemCount).toBe(1)
		expect(result.list.paints[result.list.itemInt(0, ItemInt.FILL)]).toMatchObject({ kind: "solid", color: 0xff0000ff })
	})

	// Each opcode announces more data than there is, and that data reads as a PaintRect.
	it.each<[string, (p: Pict) => void]>([
		[
			"a pattern's rows",
			p => {
				p.word(0x0012, 1).word(0, 0, 0, 0).word(0x8004, 0, 0, 36, 4).word(0, 0).long(0).long(0x480000).long(0x480000)
				p.word(0, 8, 1, 8).long(0).long(0).long(0).long(0).word(0, 0).word(0, 0, 0, 0)
			}
		],
		["a text", p => p.word(0x0028, 0, 0).byte(255, 0)],
		["a polygon", p => p.word(0x0071, 410, 0, 0, 72, 72)]
	])("ends a picture cut short inside %s", (_, opcode) => {
		const result = converted(72, 72, p => {
			opcode(p)
			p.word(0x0031, 0, 0, 72, 72)
		})

		expect(result.list.itemCount).toBe(0)
		expect(result.truncated).toBe(true)
	})

	it("refuses a direct pixmap with more than four components or an unknown pixel size, typed", () => {
		for (const [pixelSize, cmpCount] of [
			[32, 60000],
			[24, 3]
		] as const) {
			const bytes = picture(4, 2, p => {
				p.word(0x009a).long(0xff).word(0x8010, 0, 0, 2, 4)
				p.word(0, 4).long(0).long(0x480000).long(0x480000).word(16, pixelSize, cmpCount, 8).long(0).long(0).long(0)
				p.word(0, 0, 2, 4).word(0, 0, 2, 4).word(0)
				p.byte(1, 0, 1, 0)
			})
			const result = convertPict(new Bytes(bytes))

			if (!result.ok) throw new Error(result.reason)

			expect(result.truncated).toBe(true)
			expect(result.list.images.length).toBe(0)
		}
	})

	it("ends a picture cut short with what it drew, and refuses what is no picture", () => {
		const bytes = picture(72, 72, p => {
			p.word(0x001a, 0, 0xffff, 0)
			p.word(0x0031, 0, 0, 36, 36)
			p.word(0x0098, 0x8008)
		})
		const result = convertPict(new Bytes(bytes.subarray(0, bytes.length - 2)))

		if (!result.ok) throw new Error(result.reason)

		expect(result.list.itemCount).toBe(1)
		expect(result.truncated).toBe(true)
		expect(convertPict(new Bytes(new Uint8Array(64)))).toEqual({ ok: false, reason: "malformed" })
	})
})

// LOGFONT text decodes through the same charset tables as RTF font text.
describe("metafile text charsets", () => {
	const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values)

	it("keeps symbol-charset codes as they are", () => {
		expect(decodeAnsi(bytes(0x61, 0x80, 0xb7), SYMBOL_CHARSET)).toBe("a\u0080\u00b7")
	})

	it("reads ANSI and DEFAULT as Windows-1252", () => {
		expect(decodeAnsi(bytes(0x80, 0x81, 0xe9), 0)).toBe("\u20ac\u0081\u00e9")
		expect(decodeAnsi(bytes(0x80, 0x93, 0xe9), 1)).toBe("\u20ac\u201c\u00e9")
	})

	it("falls back to Windows-1252 for Johab and unknown charsets", () => {
		expect(decodeAnsi(bytes(0x80, 0xe9), 130)).toBe("\u20ac\u00e9")
		expect(decodeAnsi(bytes(0x80, 0xe9), 99)).toBe("\u20ac\u00e9")
	})

	it("decodes Mac and OEM charsets", () => {
		expect(decodeAnsi(bytes(0x8e, 0xa5), 77)).toBe("\u00e9\u2022")
		expect(decodeAnsi(bytes(0x82, 0xb0), 255)).toBe("\u00e9\u2591")
	})

	it("decodes double-byte charsets", () => {
		expect(decodeAnsi(bytes(0x82, 0xa0), 128)).toBe("\u3042")
	})
})
