import { readFileSync } from "node:fs"
import * as mupdf from "mupdf"
import { describe, expect, it } from "vitest"
import { readSfnt, type SfntFont } from "../core/fonts/sfnt"
import { assembleSfnt } from "../core/pdfwrite/fonts/subset"
import { subsetCff } from "../core/pdfwrite/fonts/subsetCff"

// A name-keyed CFF built here: square outlines reached through local and global subroutines and behind hint masks.

function num(value: number): number[] {
	if (value >= -107 && value <= 107) return [value + 139]

	return [28, (value >> 8) & 0xff, value & 0xff]
}

function int32(value: number): number[] {
	return [29, (value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function index(items: readonly (readonly number[])[]): number[] {
	if (items.length === 0) return [0, 0]

	const out = [items.length >> 8, items.length & 0xff, 4]
	let offset = 1

	for (let k = 0; k <= items.length; k++) {
		out.push((offset >>> 24) & 0xff, (offset >>> 16) & 0xff, (offset >>> 8) & 0xff, offset & 0xff)
		offset += items[k]?.length ?? 0
	}

	for (const item of items) out.push(...item)

	return out
}

const RMOVETO = 21
const RLINETO = 5
const CALLSUBR = 10
const CALLGSUBR = 29
const RETURN = 11
const ENDCHAR = 14
const HSTEMHM = 18
const HINTMASK = 19
const BIAS = 107

// A square of side `size` from the current point.
function square(size: number): number[] {
	return [...num(size), ...num(0), RLINETO, ...num(0), ...num(size), RLINETO, ...num(-size), ...num(0), RLINETO]
}

const LOCAL_SUBRS = [
	// 0: a 400 unit square (glyphs 1 and 3).
	[...square(400), RETURN],
	// 1: only glyph 4 calls it.
	[...square(100), RETURN],
	// 2: called from inside global subroutine 1 (glyph 3).
	[...num(500), ...num(0), RMOVETO, ...square(50), RETURN]
]
const GLOBAL_SUBRS = [
	// 0: only glyph 2 calls it.
	[...square(300), RETURN],
	// 1: glyph 3, after its hint mask; calls local subroutine 2.
	[...num(2 - BIAS), CALLSUBR, RETURN]
]
const CHARSTRINGS = [
	// .notdef
	[ENDCHAR],
	// 1: local subroutine 0.
	[...num(100), ...num(100), RMOVETO, ...num(0 - BIAS), CALLSUBR, ENDCHAR],
	// 2: global subroutine 0.
	[...num(100), ...num(100), RMOVETO, ...num(0 - BIAS), CALLGSUBR, ENDCHAR],
	// 3: six hstemhm pairs, two implied vstem pairs, then a one-byte hint mask that would read as return.
	[
		...[0, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10, 10].flatMap(num),
		HSTEMHM,
		...[0, 10, 10, 10].flatMap(num),
		HINTMASK,
		RETURN,
		...num(100),
		...num(100),
		RMOVETO,
		...num(0 - BIAS),
		CALLSUBR,
		...num(1 - BIAS),
		CALLGSUBR,
		ENDCHAR
	],
	// 4: local subroutine 1.
	[...num(100), ...num(100), RMOVETO, ...num(1 - BIAS), CALLSUBR, ENDCHAR],
	// 5: a plain square.
	[...num(100), ...num(100), RMOVETO, ...square(200), ENDCHAR]
]
const GLYPHS = CHARSTRINGS.length

// header, Name, Top DICT, String, Global Subr INDEXes, charset (format 0), CharStrings, Private DICT, Subrs.
function buildCff(
	charStrings: readonly (readonly number[])[] = CHARSTRINGS,
	localSubrs: readonly (readonly number[])[] = LOCAL_SUBRS
): Uint8Array {
	const header = [1, 0, 4, 4]
	const names = index([[..."Test"].map(char => char.charCodeAt(0))])
	const strings = index([])
	const globals = index(GLOBAL_SUBRS)
	// Standard strings 1-5 as glyph names.
	const charset = [0, ...Array.from({ length: GLYPHS - 1 }, (_, k) => [0, k + 1]).flat()]
	const charStringsIndex = index(charStrings)
	// defaultWidthX 0 (20), then Subrs (19) right after the DICT.
	const privateLength = 2 + 6
	const top = (charsetAt: number, charStringsAt: number, privateAt: number): number[] => [
		...int32(charsetAt),
		15,
		...int32(charStringsAt),
		17,
		...int32(privateLength),
		...int32(privateAt),
		18
	]
	const topLength = top(0, 0, 0).length
	const charsetAt = header.length + names.length + index([new Array<number>(topLength).fill(0)]).length + strings.length + globals.length
	const charStringsAt = charsetAt + charset.length
	const privateAt = charStringsAt + charStringsIndex.length
	const privateDict = [...num(0), 20, ...int32(privateLength), 19]

	return Uint8Array.from([
		...header,
		...names,
		...index([top(charsetAt, charStringsAt, privateAt)]),
		...strings,
		...globals,
		...charset,
		...charStringsIndex,
		...privateDict,
		...index(localSubrs)
	])
}

// The box fixture's tables around a CFF table built here, with metrics for every glyph.
function buildFont(cff: Uint8Array = buildCff()): SfntFont {
	const box = readSfnt(new Uint8Array(readFileSync(new URL("./fixtures/pdfFonts/box-cff.otf", import.meta.url))))
	const table = (tag: string): Uint8Array => {
		const range = box.table(tag)

		if (range === undefined) throw new Error(`no ${tag}`)

		return box.bytes.slice(range.offset, range.offset + range.length)
	}
	const head = table("head")
	const hhea = table("hhea")
	const maxp = table("maxp")
	const hmtx = new Uint8Array(GLYPHS * 4)

	new DataView(head.buffer).setUint32(8, 0)
	new DataView(hhea.buffer).setUint16(34, GLYPHS)
	new DataView(maxp.buffer).setUint16(4, GLYPHS)

	for (let glyph = 0; glyph < GLYPHS; glyph++) new DataView(hmtx.buffer).setUint16(glyph * 4, 600)

	return readSfnt(
		assembleSfnt(
			[
				{ tag: "CFF ", data: cff },
				{ tag: "head", data: head },
				{ tag: "hhea", data: hhea },
				{ tag: "maxp", data: maxp },
				{ tag: "hmtx", data: hmtx },
				{ tag: "OS/2", data: table("OS/2") },
				{ tag: "name", data: table("name") },
				{ tag: "post", data: table("post") },
				{ tag: "cmap", data: table("cmap") },
				// A layout table the subset leaves out.
				{ tag: "GSUB", data: new Uint8Array(64) }
			],
			0x4f54544f
		)
	)
}

function cffOf(font: SfntFont): Uint8Array {
	const range = font.table("CFF ")

	if (range === undefined) throw new Error("no CFF")

	return font.bytes.subarray(range.offset, range.offset + range.length)
}

// The items of the INDEX at `at`, and where it ends.
function readIndex(data: Uint8Array, at: number): { items: number[][]; end: number } {
	const count = (data[at] ?? 0) * 256 + (data[at + 1] ?? 0)

	if (count === 0) return { items: [], end: at + 2 }

	const offSize = data[at + 2] ?? 0
	const offset = (k: number): number => {
		let value = 0

		for (let b = 0; b < offSize; b++) value = value * 256 + (data[at + 3 + k * offSize + b] ?? 0)

		return at + 2 + (count + 1) * offSize + value
	}
	const items = Array.from({ length: count }, (_, k) => Array.from(data.subarray(offset(k), offset(k + 1))))

	return { items, end: offset(count) }
}

// The 5-byte integer operands this subsetter writes, by DICT operator.
function dictInts(bytes: readonly number[]): Map<number, number[]> {
	const out = new Map<number, number[]>()
	let operands: number[] = []

	for (let at = 0; at < bytes.length;) {
		const b = bytes[at] ?? 0

		if (b === 29) {
			operands.push(
				(((bytes[at + 1] ?? 0) << 24) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 8) | (bytes[at + 4] ?? 0)) >>> 0
			)
			at += 5
		} else if (b >= 32 && b <= 246) {
			operands.push(b - 139)
			at++
		} else {
			out.set(b, operands)
			operands = []
			at++
		}
	}

	return out
}

interface ParsedCff {
	readonly charStrings: number[][]
	readonly globalSubrs: number[][]
	readonly localSubrs: number[][]
}

function parseCff(cff: Uint8Array): ParsedCff {
	const names = readIndex(cff, cff[2] ?? 4)
	const top = readIndex(cff, names.end)
	const strings = readIndex(cff, top.end)
	const globals = readIndex(cff, strings.end)
	const topDict = dictInts(top.items[0] ?? [])
	const charStrings = readIndex(cff, topDict.get(17)?.[0] ?? 0)
	const [privateSize, privateAt] = topDict.get(18) ?? [0, 0]
	const privateDict = dictInts(Array.from(cff.subarray(privateAt ?? 0, (privateAt ?? 0) + (privateSize ?? 0))))
	const locals = readIndex(cff, (privateAt ?? 0) + (privateDict.get(19)?.[0] ?? 0))

	return { charStrings: charStrings.items, globalSubrs: globals.items, localSubrs: locals.items }
}

function usedOf(glyphs: readonly number[]): Uint8Array {
	const used = new Uint8Array(GLYPHS)

	for (const glyph of glyphs) used[glyph] = 1

	return used
}

// The glyph drawn by mupdf (FreeType) at 100 px per em, as grey pixels.
function render(program: Uint8Array, glyph: number): Uint8ClampedArray {
	const font = new mupdf.Font("Test", program)
	const pixmap = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, 100, 100], false)
	const text = new mupdf.Text()

	pixmap.clear(255)
	text.showGlyph(font, [100, 0, 0, -100, 0, 90], glyph, 0)

	const device = new mupdf.DrawDevice(mupdf.Matrix.identity, pixmap)

	device.fillText(text, mupdf.Matrix.identity, mupdf.ColorSpace.DeviceGray, [0], 1)
	device.close()

	return pixmap.getPixels()
}

describe("CFF subsetting for PDF", () => {
	it("empties the unused charstrings and subroutines, keeping every glyph id", () => {
		const font = buildFont()
		const program = subsetCff(font, usedOf([1, 3]))

		expect(program).toBeDefined()

		const subset = readSfnt(program ?? new Uint8Array())
		const parsed = parseCff(cffOf(subset))

		expect(subset.cff).toBe(true)
		expect(subset.numGlyphs).toBe(GLYPHS)
		expect(subset.advance(3)).toBe(font.advance(3))
		expect(subset.table("GSUB")).toBeUndefined()
		expect(parsed.charStrings).toEqual([CHARSTRINGS[0], CHARSTRINGS[1], [ENDCHAR], CHARSTRINGS[3], [ENDCHAR], [ENDCHAR]])
		// Found past glyph 3's hint mask, including the call nested in global subroutine 1.
		expect(parsed.localSubrs).toEqual([LOCAL_SUBRS[0], [RETURN], LOCAL_SUBRS[2]])
		expect(parsed.globalSubrs).toEqual([[RETURN], GLOBAL_SUBRS[1]])
	})

	it("draws the used glyphs as the whole font does and the others as nothing", () => {
		const font = buildFont()
		const program = subsetCff(font, usedOf([1, 2, 3])) ?? new Uint8Array()
		const blank = new Uint8ClampedArray(100 * 100).fill(255)

		for (const glyph of [1, 2, 3]) {
			const drawn = render(font.bytes, glyph)

			expect(drawn).not.toEqual(blank)
			expect(render(program, glyph)).toEqual(drawn)
		}

		expect(render(font.bytes, 5)).not.toEqual(blank)
		expect(render(program, 5)).toEqual(blank)
	})

	it("keeps a font whole when a used glyph is a seac accent", () => {
		const seac = [...CHARSTRINGS]

		// endchar with adx ady bchar achar.
		seac[5] = [...num(0), ...num(0), ...num(65), ...num(66), ENDCHAR]

		expect(subsetCff(buildFont(buildCff(seac)), usedOf([1, 5]))).toBeUndefined()
		expect(subsetCff(buildFont(buildCff(seac)), usedOf([1]))).toBeDefined()
	})

	// Local subroutines 0 to levels - 1, each calling the next `fanOut` times; every glyph but .notdef calls subroutine 0.
	function chainFont(levels: number, fanOut: number): SfntFont {
		const subrs = Array.from({ length: levels }, (_, level) =>
			level === levels - 1 ? [RETURN] : [...Array.from({ length: fanOut }, () => [...num(level + 1 - BIAS), CALLSUBR]).flat(), RETURN]
		)
		const charStrings = CHARSTRINGS.map((charString, glyph) => (glyph === 0 ? charString : [...num(0 - BIAS), CALLSUBR, ENDCHAR]))

		return buildFont(buildCff(charStrings, subrs))
	}

	it("bounds the work for the whole font, not per glyph", () => {
		// About 262k steps a glyph: one glyph fits the budget, five together do not.
		const font = chainFont(9, 4)

		expect(subsetCff(font, usedOf([1]))).toBeDefined()
		expect(subsetCff(font, usedOf([1, 2, 3, 4, 5]))).toBeUndefined()
	})

	it("keeps a font whole past the subroutine depth or stack limits", () => {
		// Ten nested subroutines are allowed, eleven are not.
		expect(subsetCff(chainFont(10, 1), usedOf([1]))).toBeDefined()
		expect(subsetCff(chainFont(11, 1), usedOf([1]))).toBeUndefined()

		const deep = [...CHARSTRINGS]

		deep[5] = [...Array.from({ length: 49 }, () => num(1)).flat(), RLINETO, ENDCHAR]

		expect(subsetCff(buildFont(buildCff(deep)), usedOf([5]))).toBeUndefined()
	})

	it("keeps a font whole when its CFF cannot be read", () => {
		// Cut short: the Top DICT's offsets point past the end of the table.
		expect(subsetCff(buildFont(buildCff().slice(0, 40)), usedOf([1]))).toBeUndefined()
	})
})
