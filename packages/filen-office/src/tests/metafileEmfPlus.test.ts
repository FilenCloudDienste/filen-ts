import { describe, expect, it } from "vitest"
import { ItemFlag, ItemFloat, ItemInt, ItemKind, PathCommand, type DrawingList } from "../core/drawingml/displayList"
import { ByteWriter, EmfBuilder, bounds, converted, glyphs, plusHeader, plusRecord } from "./metafileFixtures"

const VERSION = 0xdbc01002
const RED = 0xffff0000

type Point = readonly [number, number]

// The drawing list of EMF+ records; the header comment comes first, as the converter requires.
function drawn(...records: readonly Uint8Array[]): DrawingList {
	const result = converted(
		new EmfBuilder()
			.plus([plusHeader(false)])
			.plus(records)
			.build()
	)

	expect(result.unsupported).toBe(0)

	return result.list
}

function rounded(values: Iterable<number>, digits: number = 2): number[] {
	return Array.from(values, value => Number(value.toFixed(digits)) + 0)
}

// The points an item's path commands end at, in order (curve control points left out).
function pathPoints(list: DrawingList, item: number): number[][] {
	const first = list.itemInt(item, ItemInt.FIRST_COMMAND)
	const out: number[][] = []
	let at = list.itemInt(item, ItemInt.FIRST_COORD)

	for (let k = first; k < first + list.itemInt(item, ItemInt.COMMAND_COUNT); k++) {
		const command = list.commands[k]
		const size = command === PathCommand.CLOSE ? 0 : command === PathCommand.CUBIC ? 6 : 2

		if (size > 0) out.push(rounded(list.coords.subarray(at + size - 2, at + size)))

		at += size
	}

	return out
}

function evenOdd(list: DrawingList, item: number): boolean {
	return (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.EVEN_ODD) !== 0
}

function clipBox(list: DrawingList, item: number): number[] | undefined {
	const clip = list.itemClip(item)

	return clip < 0 ? undefined : rounded(list.clipBounds.subarray(clip * 4, clip * 4 + 4))
}

function floats(type: number, flags: number, ...values: readonly number[]): Uint8Array {
	return plusRecord(type, flags, writer => {
		for (const value of values) writer.f32(value)
	})
}

// FillRects with a solid colour (no brush id) or a brush object.
function fillRect(x: number, y: number, w: number, h: number, brushId?: number): Uint8Array {
	return plusRecord(0x400a, brushId === undefined ? 0x8000 : 0, writer =>
		writer
			.u32(brushId ?? RED)
			.u32(1)
			.f32(x)
			.f32(y)
			.f32(w)
			.f32(h)
	)
}

function pathBytes(points: readonly Point[], types: readonly number[], flags: number = 0): Uint8Array {
	const writer = new ByteWriter().u32(VERSION).u32(points.length).u32(flags)

	for (const [x, y] of points) writer.f32(x).f32(y)
	for (const type of types) writer.u8(type)

	return writer.pad(4).done()
}

function pathObject(id: number, bytes: Uint8Array): Uint8Array {
	return plusRecord(0x4008, 0x0300 | id, writer => writer.raw(bytes))
}

// Two squares wound the same way, one inside the other.
function nestedSquares(flags: number): Uint8Array {
	const square = (from: number, to: number): Point[] => [
		[from, from],
		[to, from],
		[to, to],
		[from, to]
	]

	return pathObject(0, pathBytes([...square(0, 40), ...square(10, 30)], [0, 1, 1, 0x81, 0, 1, 1, 0x81], flags))
}

function setClipRect(mode: number, x: number, y: number, w: number, h: number): Uint8Array {
	return floats(0x4032, mode << 8, x, y, w, h)
}

describe("EMF+ pies and arcs", () => {
	const fillPie = (start: number, sweep: number, x: number, y: number, w: number, h: number): DrawingList =>
		drawn(plusRecord(0x4010, 0x8000, writer => writer.u32(RED).f32(start).f32(sweep).f32(x).f32(y).f32(w).f32(h)))

	it("measures the angles at the centre of an ellipse that is no circle", () => {
		const points = pathPoints(fillPie(0, 45, 0, 0, 80, 20), 0)
		const [x = 0, y = 0] = points.at(-1) ?? []

		expect(points[0]).toEqual([40, 10])
		expect(points[1]).toEqual([80, 10])
		expect(y - 10).toBeCloseTo(x - 40)
		expect(((x - 40) / 40) ** 2 + ((y - 10) / 10) ** 2).toBeCloseTo(1, 2)

		const steep = pathPoints(fillPie(10, 50, 0, 0, 100, 50), 0)

		expect(steep[1]).toEqual([97.15, 33.31])
		expect(steep.at(-1)).toEqual([63.87, 49.02])
	})

	it("keeps the direction, half turns and whole turns of a sweep", () => {
		const back = pathPoints(fillPie(60, -50, 0, 0, 100, 50), 0)

		expect(back[1]).toEqual([63.87, 49.02])
		expect(back.at(-1)).toEqual([97.15, 33.31])

		// Past half a turn: three segments of at most 90 degrees and through the far side.
		const wide = pathPoints(fillPie(10, 230, 0, 0, 100, 50), 0)

		expect(wide).toHaveLength(5)
		expect(wide.some(([x = 100]) => x < 5)).toBe(true)

		const whole = pathPoints(fillPie(30, 360, 0, 0, 100, 50), 0)

		expect(whole).toHaveLength(6)
		expect(whole.at(-1)).toEqual(whole[1])
	})

	it("leaves circles and flat rectangles as they are", () => {
		expect(pathPoints(fillPie(0, 45, 0, 0, 20, 20), 0).at(-1)).toEqual([17.07, 17.07])
		expect(pathPoints(fillPie(0, 90, 0, 5, 20, 0), 0).at(-1)).toEqual([10, 5])
	})
})

describe("EMF+ fill modes", () => {
	it("fills paths and polygons alternately, winding paths by their flag", () => {
		const fill = plusRecord(0x4014, 0x8000, writer => writer.u32(RED))
		const star = plusRecord(0x400c, 0x8000, writer =>
			writer.u32(RED).u32(5).f32(20).f32(0).f32(32).f32(38).f32(0).f32(14).f32(40).f32(14).f32(8).f32(38)
		)
		const list = drawn(nestedSquares(0), fill, nestedSquares(0x2000), fill, star, fillRect(0, 0, 10, 10))

		expect([0, 1, 2, 3].map(item => evenOdd(list, item))).toEqual([true, false, true, false])
	})

	it("clips to paths by the same rule, also when the geometry is reused", () => {
		const clipped = (flags: number): (boolean | undefined)[] => {
			const setClip = plusRecord(0x4033, 0)
			const list = drawn(
				nestedSquares(flags),
				setClip,
				fillRect(0, 0, 48, 48),
				plusRecord(0x4031, 0),
				setClip,
				fillRect(0, 0, 48, 48)
			)

			return [0, 1].map(item => list.clips[list.itemClip(item)]?.evenOdd)
		}

		expect(clipped(0)).toEqual([true, true])
		expect(clipped(0x2000)).toEqual([false, false])
	})
})

describe("EMF+ containers", () => {
	const begin = plusRecord(0x4028, 0, writer => writer.u32(7))
	const beginRects = (src: readonly number[]): Uint8Array =>
		plusRecord(0x4027, 0x0200, writer => {
			for (const value of [0, 0, 1, 1, ...src]) writer.f32(value)

			writer.u32(7)
		})
	const end = plusRecord(0x4029, 0, writer => writer.u32(7))
	const translate = floats(0x402d, 0, 20, 10)
	const fill = fillRect(0, 0, 10, 10)
	const large = fillRect(-100, -100, 200, 200)

	it("nests the transforms set inside a container in the outer one", () => {
		const list = drawn(
			translate,
			begin,
			floats(0x402a, 0, 1, 0, 0, 1, 5, 10),
			fill,
			plusRecord(0x402b, 0),
			fill,
			// Appended: about the container's origin.
			floats(0x402e, 0x2000, 2, 2),
			fill,
			end,
			fill
		)

		expect([0, 1, 2, 3].map(item => bounds(list, item))).toEqual([
			[25, 20, 35, 30],
			[20, 10, 30, 20],
			[20, 10, 40, 30],
			[20, 10, 30, 20]
		])
	})

	it("keeps drawing inside the clip a container was opened under", () => {
		for (const open of [begin, beginRects([0, 0, 1, 1]), beginRects([0, 0, 0, 0])]) {
			const list = drawn(
				setClipRect(0, 10, 10, 30, 30),
				open,
				plusRecord(0x4031, 0),
				large,
				setClipRect(0, 0, 0, 20, 20),
				large,
				// Union: with the container's own clip, not with what shows of it.
				setClipRect(2, 0, 0, 20, 90),
				large,
				// Moving the container's clip leaves the outer one in place.
				floats(0x4035, 0, 5, 0),
				large,
				end,
				large,
				plusRecord(0x4031, 0),
				fill
			)

			expect([0, 1, 2, 3, 4].map(item => clipBox(list, item))).toEqual([
				[10, 10, 40, 40],
				[10, 10, 20, 20],
				[10, 10, 20, 40],
				[10, 10, 25, 40],
				[10, 10, 40, 40]
			])
			expect(clipBox(list, 5)).toBeUndefined()
		}
	})

	it("saves and restores the container's clips without nesting in a plain save", () => {
		const save = plusRecord(0x4025, 0, writer => writer.u32(1))
		const restore = plusRecord(0x4026, 0, writer => writer.u32(1))
		const list = drawn(
			setClipRect(0, 10, 10, 30, 30),
			begin,
			setClipRect(0, 0, 0, 20, 20),
			save,
			setClipRect(0, 0, 0, 30, 30),
			large,
			restore,
			large,
			end,
			save,
			plusRecord(0x4031, 0),
			large
		)

		expect([0, 1, 2].map(item => clipBox(list, item))).toEqual([[10, 10, 30, 30], [10, 10, 20, 20], undefined])
	})

	it("shares one clip between siblings opened under the same clips", () => {
		const save = plusRecord(0x4025, 0, writer => writer.u32(1))
		const restore = plusRecord(0x4026, 0, writer => writer.u32(1))
		const child = plusRecord(0x4028, 0, writer => writer.u32(8))
		const childEnd = plusRecord(0x4029, 0, writer => writer.u32(8))
		const siblings = [
			[child, large, childEnd],
			[save, large, restore]
		]

		for (const sibling of siblings) {
			const list = drawn(setClipRect(0, 10, 10, 30, 30), begin, setClipRect(0, 0, 0, 20, 20), ...sibling, ...sibling, large, end)

			expect([0, 1, 2].map(item => clipBox(list, item))).toEqual([
				[10, 10, 20, 20],
				[10, 10, 20, 20],
				[10, 10, 20, 20]
			])
			expect(new Set([0, 1, 2].map(item => list.itemClip(item))).size).toBe(1)
			expect(list.clips).toHaveLength(1)
		}
	})
})

describe("EMF+ elliptical path gradients", () => {
	const K = 0.5523
	const ellipse: Point[] = [
		[10, 5],
		[10, 5 + 5 * K],
		[5 + 5 * K, 10],
		[5, 10],
		[5 - 5 * K, 10],
		[0, 5 + 5 * K],
		[0, 5],
		[0, 5 - 5 * K],
		[5 - 5 * K, 0],
		[5, 0],
		[5 + 5 * K, 0],
		[10, 5 - 5 * K],
		[10, 5]
	]
	const boundary = pathBytes(ellipse, [0, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3, 0x83])
	const gradient = (wrap: number, surround: number): Uint8Array =>
		plusRecord(0x4008, 0x0100, writer =>
			writer
				.u32(VERSION)
				.u32(3)
				.u32(1)
				.u32(wrap)
				.u32(0xffffffff)
				.f32(5)
				.f32(5)
				.u32(1)
				.u32(surround)
				.u32(boundary.length)
				.raw(boundary)
		)
	const fillEllipse = plusRecord(0x400e, 0, writer => writer.u32(0).f32(0).f32(0).f32(10).f32(10))

	it("paints a clamped brush only inside its ellipse", () => {
		const list = drawn(
			gradient(4, 0xff000000),
			fillRect(-5, -5, 30, 30, 0),
			fillRect(0, 0, 10, 10, 0),
			fillRect(3, 3, 4, 4, 0),
			fillEllipse
		)

		expect([0, 1, 2, 3].map(item => clipBox(list, item))).toEqual([[0, 0, 10, 10], [0, 0, 10, 10], undefined, undefined])
		// One clip for every fill under the same transform.
		expect(list.clips).toHaveLength(1)
	})

	it("follows the world transform and the clip in force", () => {
		const list = drawn(
			gradient(4, 0xff000000),
			setClipRect(0, 0, 0, 16, 40),
			floats(0x402e, 0, 2, 4),
			fillRect(-5, -5, 30, 30, 0),
			fillRect(-5, -5, 40, 40, 0)
		)

		expect([0, 1].map(item => clipBox(list, item))).toEqual([
			[0, 0, 16, 40],
			[0, 0, 16, 40]
		])
		expect(list.itemClip(0)).toBe(list.itemClip(1))
		expect(list.clips).toHaveLength(2)
	})

	it("leaves tiled brushes and those that fade out unclipped", () => {
		expect(clipBox(drawn(gradient(0, 0xff000000), fillRect(-5, -5, 30, 30, 0)), 0)).toBeUndefined()
		expect(clipBox(drawn(gradient(4, 0x00000000), fillRect(-5, -5, 30, 30, 0)), 0)).toBeUndefined()
	})
})

describe("EMF+ line caps", () => {
	// A pen of `width` with the caps `flags` names, then its optional fields.
	const pen = (width: number, flags: number, fields: (writer: ByteWriter) => void): Uint8Array =>
		plusRecord(0x4008, 0x0200, writer => {
			writer.u32(VERSION).u32(0).u32(flags).u32(0).f32(width)
			fields(writer)
			writer.u32(VERSION).u32(0).u32(0xff000000)
		})
	const lines = (...points: readonly Point[]): Uint8Array =>
		plusRecord(0x400d, 0, writer => {
			writer.u32(points.length)

			for (const [x, y] of points) writer.f32(x).f32(y)
		})
	const custom = (cap: Uint8Array): ((writer: ByteWriter) => void) => {
		return writer => writer.u32(0xff).u32(cap.length).raw(cap)
	}
	const adjustable = (width: number, height: number, inset: number, scale: number = 1): Uint8Array =>
		new ByteWriter()
			.u32(VERSION)
			.u32(1)
			.f32(width)
			.f32(height)
			.f32(inset)
			.u32(1)
			.u32(0)
			.u32(0)
			.u32(0)
			.f32(10)
			.f32(scale)
			.pad(4)
			.f32(0)
			.f32(0)
			.f32(0)
			.f32(0)
			.done()
	const filledCap = (baseInset: number): Uint8Array => {
		const outline = pathBytes(
			[
				[0, 0],
				[-2, -4],
				[2, -4]
			],
			[0, 1, 0x81]
		)

		return new ByteWriter()
			.u32(VERSION)
			.u32(0)
			.u32(1)
			.u32(0)
			.f32(baseInset)
			.u32(0)
			.u32(0)
			.u32(0)
			.f32(10)
			.f32(1)
			.f32(0)
			.f32(0)
			.f32(0)
			.f32(0)
			.u32(outline.length)
			.raw(outline)
			.done()
	}
	const line = lines([10, 20], [60, 20])

	it("ends the line under an arrow anchor and keeps the arrow at the line's end", () => {
		const list = drawn(
			pen(4, 0x06, writer => writer.u32(0x14).u32(0x14)),
			line
		)

		expect(pathPoints(list, 0)).toEqual([
			[14, 20],
			[56, 20]
		])
		expect(bounds(list, 1)).toEqual([10, 15.38, 60, 24.62])
	})

	it("pulls the line back by the base inset of a custom cap", () => {
		const endOf = (cap: Uint8Array): number[] | undefined => pathPoints(drawn(pen(4, 0x1004, custom(cap)), line), 0).at(-1)

		expect(endOf(filledCap(1.5))).toEqual([54, 20])
		expect(endOf(filledCap(-1))).toEqual([60, 20])
		expect(endOf(filledCap(NaN))).toEqual([60, 20])
		// Where the arrow is as wide as the line, but not past its notch.
		expect(endOf(adjustable(5, 5, 0))).toEqual([56, 20])
		expect(endOf(adjustable(2, 4, 0))).toEqual([52, 20])
		expect(endOf(adjustable(2, 4, 3))).toEqual([56, 20])
		expect(endOf(adjustable(1, 4, 0, 0.5))).toEqual([52, 20])
		expect(endOf(adjustable(0, 4, 0))).toEqual([60, 20])
		expect(endOf(adjustable(4, NaN, 0))).toEqual([60, 20])
	})

	it("never pulls a line past the point its end's direction comes from", () => {
		const both = pen(4, 0x06, writer => writer.u32(0x14).u32(0x14))

		expect(pathPoints(drawn(both, lines([10, 20], [16, 20])), 0)).toEqual([
			[13, 20],
			[13, 20]
		])
		expect(pathPoints(drawn(both, lines([10, 20], [12, 20], [12, 40], [12, 40])), 0)).toEqual([
			[12, 20],
			[12, 20],
			[12, 36],
			[12, 36]
		])
	})

	it("moves a curve's control points along and leaves closed figures and simple caps whole", () => {
		const arrows = pen(2, 0x06, writer => writer.u32(0x14).u32(0x14))
		const curve = drawn(
			arrows,
			plusRecord(0x4019, 0, writer => writer.u32(4).f32(0).f32(0).f32(10).f32(0).f32(30).f32(20).f32(40).f32(20))
		)
		const first = curve.itemInt(0, ItemInt.FIRST_COORD)

		expect(rounded(curve.coords.subarray(first, first + 8))).toEqual([2, 0, 12, 0, 28, 20, 38, 20])

		const closed = plusRecord(0x400d, 0x2000, writer => writer.u32(3).f32(0).f32(0).f32(20).f32(0).f32(20).f32(20))

		expect(pathPoints(drawn(arrows, closed), 0)).toEqual([
			[0, 0],
			[20, 0],
			[20, 20]
		])

		const mixed = pen(2, 0x06, writer => writer.u32(0x11).u32(2))

		expect(pathPoints(drawn(mixed, line), 0)).toEqual([
			[10, 20],
			[60, 20]
		])
	})
})

describe("EMF+ text", () => {
	const font = plusRecord(0x4008, 0x0602, writer => writer.u32(VERSION).f32(12).u32(2).i32(0).u32(0).u32(5).utf16("Arial"))
	const driver = (text: string, options: number, positions: readonly Point[]): DrawingList =>
		drawn(
			font,
			plusRecord(0x4036, 0x8002, writer => {
				writer.u32(0xff000000).u32(options).u32(0).u32(text.length).utf16(text)

				for (const [x, y] of positions) writer.f32(x).f32(y)
			})
		)
	const placed = (list: DrawingList): unknown[] =>
		glyphs(list).map((text, item) => [
			text.run.text,
			text.anchor,
			text.positions === null ? null : rounded(text.positions),
			...rounded([list.itemFloat(item, ItemFloat.E), list.itemFloat(item, ItemFloat.F)])
		])

	it("keeps a tab in DrawString text as a gap", () => {
		const list = drawn(
			font,
			plusRecord(0x401c, 0x8002, writer => writer.u32(0xff000000).u32(9).u32(10).f32(0).f32(0).f32(90).f32(20).utf16("Name\tValue"))
		)
		const [text] = list.texts

		expect(list.kind(0)).toBe(ItemKind.TEXT)
		expect(text?.kind === "block" && text.run.text).toBe("Name Value")
	})

	it("keeps the spaces of a driver string that is given only its start", () => {
		expect(placed(driver("Hello big world", 5, [[10, 20]]))).toEqual([["Hello big world", "start", null, 10, 20]])
	})

	it("starts the last glyph of a baseline at its own origin", () => {
		expect(
			placed(
				driver("Wit", 1, [
					[10, 20],
					[21.33, 20],
					[24, 20]
				])
			)
		).toEqual([
			["Wi", "middle", [5.66, 12.66], 10, 20],
			["t", "start", null, 24, 20]
		])
		expect(
			placed(
				driver("AB", 1, [
					[10, 20],
					[10, 32]
				])
			)
		).toEqual([
			["A", "start", null, 10, 20],
			["B", "start", null, 10, 32]
		])
	})

	it("centres the last drawn glyph when a space follows it, and keeps surrogate pairs together", () => {
		expect(
			placed(
				driver("ab ", 1, [
					[10, 20],
					[16, 20],
					[24, 20]
				])
			)
		).toEqual([["ab", "middle", [3, 10], 10, 20]])
		expect(
			placed(
				driver("a\u{1f600}", 1, [
					[10, 20],
					[16, 20],
					[16, 20]
				])
			)
		).toEqual([
			["a", "middle", [3], 10, 20],
			["\u{1f600}", "start", null, 16, 20]
		])
	})
})
