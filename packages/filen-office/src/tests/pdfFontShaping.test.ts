import { readFileSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { readSfnt } from "../core/fonts/sfnt"
// Loading the font set registers the Indic shaper, as every export does.
import "../core/pdfwrite/fonts/fontSet"
import { ShapingFace } from "../core/pdfwrite/fonts/shape"
import { SCRIPT_COMMON, SCRIPT_INHERITED, scriptOf } from "../core/pdfwrite/fonts/unicode"
import { attachMark, gdefTable, gsubTable, ligate, multiply, substitute, withTable } from "./pdfFontLimitsFixtures"

// Shaping against HarfBuzz: fixtures/pdfFonts/harfbuzz.json holds hb-shape's output (glyph ids and absolute
// origins in font units, visual order) for samples of every script the PDF fonts cover, shaped with the
// faces under assets/fonts.

interface ShapingCase {
	readonly font: string
	readonly text: string
	readonly rtl: boolean
	readonly language?: string
	readonly glyphs: string
}

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/pdfFonts/harfbuzz.json", import.meta.url), "utf8")) as {
	readonly cases: readonly ShapingCase[]
}
const faces = new Map<string, ShapingFace>()

function face(file: string): ShapingFace {
	let shaping = faces.get(file)

	if (shaping === undefined) {
		const bytes = new Uint8Array(gunzipSync(readFileSync(new URL(`../../assets/fonts/${file}`, import.meta.url))))

		shaping = new ShapingFace(readSfnt(bytes))
		faces.set(file, shaping)
	}

	return shaping
}

function shape(sample: ShapingCase, shaping: ShapingFace = face(sample.font)): string {
	const cps: number[] = []
	const clusters: number[] = []

	for (let i = 0; i < sample.text.length;) {
		const cp = sample.text.codePointAt(i) ?? 0

		cps.push(cp)
		clusters.push(i)
		i += cp > 0xffff ? 2 : 1
	}

	const script = cps.map(scriptOf).find(s => s !== SCRIPT_COMMON && s !== SCRIPT_INHERITED) ?? 0
	const result = shaping.shape({
		cps: Uint32Array.from(cps),
		clusters: Uint32Array.from(clusters),
		count: cps.length,
		before: [],
		after: [],
		script,
		rtl: sample.rtl,
		language: sample.language
	})
	const n = result.buffer.length
	const order = Array.from({ length: n }, (_, k) => (sample.rtl ? n - 1 - k : k))

	return order.map(k => `${result.buffer.glyph[k]}@${Math.round(result.x[k] ?? 0)},${Math.round(result.y[k] ?? 0)}`).join(" ")
}

const CALADEA = new Uint8Array(gunzipSync(readFileSync(new URL("../../assets/fonts/caladea/Caladea-Regular.ttf.gz", import.meta.url))))
const CALADEA_SFNT = readSfnt(CALADEA)
const glyphOf = (character: string): number => CALADEA_SFNT.glyphId(character.codePointAt(0) ?? 0)
const A = glyphOf("a")
const B = glyphOf("b")
const M = glyphOf("m")
const N = glyphOf("n")
const V = glyphOf("v")
const W = glyphOf("w")
const X = glyphOf("x")
const Y = glyphOf("y")
const Z = glyphOf("z")
// Lookup flag.
const IGNORE_MARKS = 8

// Caladea with layout tables of its own in place of the font's: "a", "m" and "n" are marks, "w", "x" and "y" bases,
// "v" and "z" ligatures, and "b" has no class. Marks attach to the ligatures by component, to "x" and "b" at one anchor.
function syntheticFont(lookups: Parameters<typeof gsubTable>[0]): Uint8Array {
	const gdef = gdefTable([
		[M, 3],
		[N, 3],
		[A, 3],
		[W, 1],
		[X, 1],
		[Y, 1],
		[Z, 2],
		[V, 2]
	])
	const components = [
		[100, 1000],
		[200, 1100],
		[300, 1200],
		[400, 1300]
	] as const
	const gpos = gsubTable(
		[
			attachMark(5, M, Z, components),
			attachMark(5, M, V, components),
			attachMark(5, A, Z, components),
			attachMark(4, M, X, [[50, 500]]),
			attachMark(4, M, B, [[60, 600]])
		],
		"mark"
	)

	return withTable(withTable(withTable(CALADEA, "GSUB", gsubTable(lookups)), "GDEF", gdef), "GPOS", gpos)
}

// Expected values are hb-shape's (HarfBuzz 15.1.0) for the same fonts.
const SYNTHETIC: readonly (readonly [string, Parameters<typeof gsubTable>[0], string, string])[] = [
	["puts a mark after a ligature on its last component", [[4, ligate([X, Y], Z), IGNORE_MARKS]], "xym", "56@0,0 43@400,1300"],
	[
		"puts a mark inside a ligature on the component it follows",
		[[4, ligate([X, Y], Z), IGNORE_MARKS]],
		"xmym",
		"56@0,0 43@100,1000 43@400,1300"
	],
	[
		"keeps a mark on its component when the ligature becomes part of another one",
		[
			[4, ligate([X, Y], Z), IGNORE_MARKS],
			[4, ligate([W, Z], V), IGNORE_MARKS]
		],
		"wxmym",
		"52@0,0 43@200,1100 43@400,1300"
	],
	[
		"keeps marks that form one glyph on the component they follow",
		[
			[4, ligate([X, Y], Z), IGNORE_MARKS],
			[4, ligate([N, M], A)]
		],
		"xnmy",
		"56@0,0 31@100,1000"
	],
	["attaches a mark to a glyph without a class that replaced a mark", [[1, substitute(N, B)]], "xnm", "54@0,0 32@483,0 43@543,600"],
	[
		"attaches a mark to glyphs without a class that one mark became",
		[[2, multiply(N, 2, B)]],
		"xnm",
		"54@0,0 32@483,0 32@1003,0 43@1063,600"
	]
]

describe("PDF text shaping", () => {
	for (const sample of FIXTURE.cases) {
		it(`gives HarfBuzz's glyphs and positions for "${sample.text.slice(0, 24)}" in ${sample.font.split("/").pop() ?? ""}`, () => {
			expect(shape(sample)).toBe(sample.glyphs)
		})
	}

	for (const [name, lookups, text, glyphs] of SYNTHETIC) {
		it(name, () => {
			expect(shape({ font: "", text, rtl: false, glyphs }, new ShapingFace(readSfnt(syntheticFont(lookups))))).toBe(glyphs)
		})
	}

	it("ignores a substitution table it cannot read and draws the characters' own glyphs", () => {
		const bytes = new Uint8Array(
			gunzipSync(readFileSync(new URL("../../assets/fonts/noto/noto-naskh-arabic/NotoNaskhArabic-Regular.ttf.gz", import.meta.url)))
		)
		const font = readSfnt(bytes)
		const gsub = font.table("GSUB")

		expect(gsub).toBeDefined()

		// An unknown major version.
		new DataView(bytes.buffer, bytes.byteOffset).setUint16(gsub?.offset ?? 0, 9)

		const shaping = new ShapingFace(readSfnt(bytes))

		expect(shaping.gsub).toBeUndefined()

		const cps = Uint32Array.from([0x0644, 0x0627])
		const result = shaping.shape({
			cps,
			clusters: Uint32Array.from([0, 1]),
			count: 2,
			before: [],
			after: [],
			script: scriptOf(0x0644),
			rtl: true,
			language: undefined
		})

		expect(Array.from(result.buffer.glyph.subarray(0, result.buffer.length))).toEqual([
			shaping.glyphOf(0x0644),
			shaping.glyphOf(0x0627)
		])
	})
})
