import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { readSfnt } from "../core/fonts/sfnt"
// Loading the font set registers the Indic shaper, as every export does.
import "../core/pdfwrite/fonts/fontSet"
import { ShapingFace } from "../core/pdfwrite/fonts/shape"
import { SCRIPT_COMMON, SCRIPT_INHERITED, scriptOf } from "../core/pdfwrite/fonts/unicode"
import { attachMark, gdefTable, gsubTable, substitute, withTable, words } from "./pdfFontLimitsFixtures"

// Substitution and positioning across ZWJ and ZWNJ, and marks on a base a font splits. Every expected value is
// hb-shape's (HarfBuzz 15.1.0) for the same font.

interface JoinerCase {
	readonly font: string
	readonly text: string
	readonly rtl: boolean
	readonly glyphs: string
}

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/pdfFonts/harfbuzzJoiners.json", import.meta.url), "utf8")) as {
	readonly cases: readonly JoinerCase[]
}

function fontBytes(file: string): Uint8Array {
	return new Uint8Array(gunzipSync(readFileSync(new URL(`../../assets/fonts/${file}`, import.meta.url))))
}

// Glyph ids and origins in visual order.
function shape(bytes: Uint8Array, text: string, rtl = false): string {
	const cps = Array.from(text, char => char.codePointAt(0) ?? 0)
	const result = new ShapingFace(readSfnt(bytes)).shape({
		cps: Uint32Array.from(cps),
		clusters: Uint32Array.from(cps.keys()),
		count: cps.length,
		before: [],
		after: [],
		script: cps.map(scriptOf).find(s => s !== SCRIPT_COMMON && s !== SCRIPT_INHERITED) ?? 0,
		rtl,
		language: undefined
	})
	const n = result.buffer.length

	expect(result.broken).toBe(false)

	return Array.from({ length: n }, (_, k) => (rtl ? n - 1 - k : k))
		.map(k => `${result.buffer.glyph[k]}@${Math.round(result.x[k] ?? 0)},${Math.round(result.y[k] ?? 0)}`)
		.join(" ")
}

describe("PDF text shaping across joiners", () => {
	for (const sample of FIXTURE.cases) {
		const name = sample.text.replaceAll("\u200c", "<ZWNJ>").replaceAll("\u200d", "<ZWJ>")

		it(`gives HarfBuzz's glyphs and positions for "${name}" in ${sample.font.split("/").pop() ?? ""}`, () => {
			expect(shape(fontBytes(sample.font), sample.text, sample.rtl)).toBe(sample.glyphs)
		})
	}
})

const CALADEA = fontBytes("caladea/Caladea-Regular.ttf.gz")
const SFNT = readSfnt(CALADEA)
const A = SFNT.glyphId(0x61)
const B = SFNT.glyphId(0x62)
const C = SFNT.glyphId(0x63)
const M = SFNT.glyphId(0x6d)
const X = SFNT.glyphId(0x78)

const ZWNJ = SFNT.glyphId(0x200c)
const ZWJ = SFNT.glyphId(0x200d)

describe("PDF contextual substitution across joiners", () => {
	// Caladea where "a" becomes "x" between "b" and "b", after `lookups`.
	function betweenFont(...lookups: Parameters<typeof gsubTable>[0]): Uint8Array {
		const between = words(1, 16, 1, 22, 1, 28, 1, X, 1, 1, A, 1, 1, B, 1, 1, B)

		return withTable(CALADEA, "GSUB", gsubTable([...lookups, [8, () => between]]))
	}

	const glyphs = (font: Uint8Array, text: string) => shape(font, text).replaceAll(/@\S+/g, "")

	it("steps over a ZWJ before and after the input", () => {
		expect(glyphs(betweenFont(), "b\u200dab")).toBe(`${B} ${X} ${B}`)
		expect(glyphs(betweenFont(), "ba\u200db")).toBe(`${B} ${X} ${B}`)
	})

	it("does not step over a ZWJ the font replaced with another glyph", () => {
		const font = betweenFont([1, substitute(ZWJ, C)])

		expect(glyphs(font, "bab")).toBe(`${B} ${X} ${B}`)
		expect(glyphs(font, "b\u200dab")).toBe(`${B} ${C} ${A} ${B}`)
		expect(glyphs(font, "ba\u200db")).toBe(`${B} ${A} ${C} ${B}`)
	})

	it("draws the glyph the font put in a joiner's place, with its width", () => {
		const font = withTable(CALADEA, "GSUB", gsubTable([[1, substitute(ZWJ, C)]]))

		expect(shape(font, "a\u200db")).toBe("31@0,0 33@470,0 32@891,0")
	})
})

describe("PDF contextual positioning across joiners", () => {
	// Caladea where "a" is 100 units wider everywhere, and 100 more at the start of the sequence `input`.
	function contextFont(input: readonly number[]): Uint8Array {
		const coverages = 10 + input.length * 2
		const context = words(3, input.length, 1, ...input.map((_, k) => coverages + k * 6), 0, 1, ...input.flatMap(glyph => [1, 1, glyph]))
		const gpos = gsubTable(
			[
				[7, () => context],
				[1, () => words(1, 8, 4, 100, 1, 1, A)]
			],
			"kern"
		)

		return withTable(withTable(CALADEA, "GSUB", gsubTable([])), "GPOS", gpos)
	}

	it("steps over a ZWNJ the rule does not name", () => {
		expect(shape(contextFont([A, B]), "a\u200cb")).toBe("31@0,0 32@670,0")
	})

	it("matches a ZWNJ the rule names", () => {
		expect(shape(contextFont([A, ZWNJ, B]), "a\u200cb")).toBe("31@0,0 32@670,0")
		expect(shape(contextFont([A, ZWNJ, ZWNJ, B]), "a\u200cb")).toBe("31@0,0 32@570,0")
	})
})

describe("PDF marks on a split base", () => {
	// Caladea where "x" is split into "a" and "b", and the mark "m" attaches to `bases`, one lookup each. It is the
	// lookup design of Amiri's initial lam before kaf and gaf.
	function splitFont(bases: readonly (readonly [glyph: number, x: number, y: number])[]): Uint8Array {
		const gsub = gsubTable([[2, () => words(1, 8, 1, 14, 1, 1, X, 2, A, B)]])
		const gdef = gdefTable([
			[M, 3],
			[A, 1],
			[B, 1],
			[C, 1],
			[X, 1]
		])
		const gpos = gsubTable(
			bases.map(([glyph, x, y]) => attachMark(4, M, glyph, [[x, y]])),
			"mark"
		)

		return withTable(withTable(withTable(CALADEA, "GSUB", gsub), "GDEF", gdef), "GPOS", gpos)
	}

	it("attaches the mark to the first glyph of the sequence when only that one is covered", () => {
		expect(shape(splitFont([[A, 100, 1000]]), "xm")).toBe("31@0,0 32@470,0 43@100,1000")
	})

	it("lets a later lookup move the mark from the last glyph to the first", () => {
		expect(
			shape(
				splitFont([
					[B, 200, 900],
					[A, 100, 1000]
				]),
				"xm"
			)
		).toBe("31@0,0 32@470,0 43@100,1000")
	})

	it("keeps the mark on the last glyph of the sequence when that one is covered", () => {
		expect(shape(splitFont([[B, 200, 900]]), "xm")).toBe("31@0,0 32@470,0 43@670,900")
	})

	it("reaches no glyph before the sequence, nor one that was not split", () => {
		expect(shape(splitFont([[C, 100, 1000]]), "cxm")).toBe("33@0,0 31@421,0 32@891,0 43@1411,0")
		expect(shape(splitFont([[A, 100, 1000]]), "abm")).toBe("31@0,0 32@470,0 43@990,0")
	})
})
