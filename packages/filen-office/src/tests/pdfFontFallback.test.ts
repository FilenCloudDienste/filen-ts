import { createReadStream, readFileSync } from "node:fs"
import { Readable } from "node:stream"
import { gunzipSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import type { PdfFaceSource } from "../core/fonts/manager"
import { readSfnt } from "../core/fonts/sfnt"
import { layoutPageMarks } from "../core/pdfedit/pageMarkLayout"
import type { PdfByteStream, PdfFontAssets } from "../core/pdfwrite/fonts/assets"
import { PdfFontSet, type PdfFontFaceRequest } from "../core/pdfwrite/fonts/fontSet"
import { ShapingFace } from "../core/pdfwrite/fonts/shape"
import { SCRIPT_CODES } from "../core/pdfwrite/fonts/shaping.generated"
import type { ScriptCode } from "../core/pdfwrite/fonts/unicode"
import { buildSfnt } from "../scripts/woff2Tables"

// Which face draws each character of mixed text, which font files that opens, and how decomposed and right-to-left
// text shapes. Glyph ids of ShapingFace are checked against hb-shape's.

const ASSETS = new URL("../../assets/fonts/", import.meta.url)
const CALIBRI: PdfFontFaceRequest = { family: "Calibri", bold: false, italic: false, slot: "hAnsi" }
const CAMBRIA: PdfFontFaceRequest = { ...CALIBRI, family: "Cambria" }

function trackedAssets(): { readonly assets: PdfFontAssets; readonly opened: string[] } {
	const opened: string[] = []
	const assets: PdfFontAssets = {
		open: file => {
			opened.push(/([^/]+)-[A-Za-z]+\.ttf\.gz$/.exec(file)?.[1] ?? file)

			return Promise.resolve(Readable.toWeb(createReadStream(new URL(file, ASSETS))) as unknown as PdfByteStream)
		}
	}

	return { assets, opened }
}

function fontSet(primary?: Uint8Array) {
	const { assets, opened } = trackedAssets()
	const source: PdfFaceSource | undefined =
		primary === undefined
			? undefined
			: {
					kind: "embedded",
					key: "document",
					read: () => Promise.resolve(primary),
					fsType: 0,
					weight: 400,
					italic: false,
					substitute: "arimo"
				}

	return { fonts: new PdfFontSet({ assets, ...(source !== undefined && { resolve: () => source }) }), opened }
}

async function prepare(fonts: PdfFontSet, text: string, request: PdfFontFaceRequest): Promise<void> {
	const pending = fonts.prepare(text, 0, text.length, request)

	if (pending !== undefined) await pending
}

// The faces and the text they draw, in visual order (left-to-right text: the logical one).
async function spans(fonts: PdfFontSet, text: string, request: PdfFontFaceRequest = CALIBRI): Promise<string[]> {
	await prepare(fonts, text, request)

	const { runs } = fonts.shape(text, 0, text.length, request, { level: 0, flags: 0, bidi: true })

	return runs.map((run, i) => `${run.font.postScriptName.split("-")[0]}:${text.slice(run.clusters[0], runs[i + 1]?.clusters[0])}`)
}

function assetBytes(file: string): Uint8Array {
	return new Uint8Array(gunzipSync(readFileSync(new URL(file, ASSETS))))
}

// The font with a cmap of only `cps` (a format 12 subtable, one group per character).
function withOnly(bytes: Uint8Array, cps: readonly number[]): Uint8Array {
	const font = readSfnt(bytes)
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
	const tables = new Map<string, Uint8Array>()

	for (let t = 0; t < view.getUint16(4); t++) {
		const record = 12 + t * 16
		const offset = view.getUint32(record + 8)

		tables.set(String.fromCharCode(...bytes.subarray(record, record + 4)), bytes.slice(offset, offset + view.getUint32(record + 12)))
	}

	const cmap = new Uint8Array(28 + cps.length * 12)
	const out = new DataView(cmap.buffer)

	out.setUint16(2, 1)
	out.setUint16(4, 3)
	out.setUint16(6, 10)
	out.setUint32(8, 12)
	out.setUint16(12, 12)
	out.setUint32(16, cmap.length - 12)
	out.setUint32(24, cps.length)

	for (const [k, cp] of [...cps].sort((a, b) => a - b).entries()) {
		out.setUint32(28 + k * 12, cp)
		out.setUint32(32 + k * 12, cp)
		out.setUint32(36 + k * 12, font.glyphId(cp))
	}

	tables.set("cmap", cmap)

	return buildSfnt(0x00010000, tables)
}

const faces = new Map<string, ShapingFace>()

function glyphs(file: string, text: string, script: ScriptCode, rtl: boolean): { readonly ids: number[]; readonly clusters: number[] } {
	const face = faces.get(file) ?? new ShapingFace(readSfnt(assetBytes(file)))
	const cps = Array.from(text, char => char.codePointAt(0) ?? 0)

	faces.set(file, face)

	const { buffer } = face.shape({
		cps: Uint32Array.from(cps),
		clusters: Uint32Array.from(cps, (_, k) => k),
		count: cps.length,
		before: [],
		after: [],
		script: SCRIPT_CODES.indexOf(script),
		rtl,
		language: undefined
	})

	return { ids: [...buffer.glyph.subarray(0, buffer.length)], clusters: [...buffer.cluster.subarray(0, buffer.length)] }
}

const KR = "noto/noto-sans-kr/NotoSansKR-Regular.ttf.gz"
const MATH = "noto/noto-sans-math/NotoSansMath-Regular.ttf.gz"
const HEBREW = "noto/noto-sans-hebrew/NotoSansHebrew-Regular.ttf.gz"

describe("PDF font fallback", () => {
	it("opens no other CJK font for an emoji or a symbol beside CJK text", async () => {
		for (const [text, own, language] of [
			["你好😀", "NotoSansSC", undefined],
			["감사합니다 😀", "NotoSansKR", "ko-KR"],
			["ありがとう 😀", "NotoSansJP", "ja-JP"]
		] as const) {
			const { fonts, opened } = fontSet()

			await spans(fonts, text, { ...CALIBRI, language })
			expect(opened, text).toEqual(["Carlito", own, "Arimo", "Tinos", "Cousine"])
			fonts.close()
		}

		const { fonts, opened } = fontSet()

		expect(await spans(fonts, "你好 ✈")).toEqual(["NotoSansSC:你好 ", "NotoSansSymbols2:✈"])
		expect(opened).toEqual(["Carlito", "NotoSansSC", "NotoSansSymbols2"])
		expect(fonts.missing().size).toBe(0)
		fonts.close()
	})

	it("keeps every CJK font for a Han character the region's lacks, whichever character came first", async () => {
		// The simplified 东 is not in the Japanese font.
		for (const text of ["日本😀东", "日本东😀"]) {
			const { fonts, opened } = fontSet()

			await prepare(fonts, text, { ...CALIBRI, language: "ja" })
			fonts.shape(text, 0, text.length, { ...CALIBRI, language: "ja" }, { level: 0, flags: 0 })
			expect(opened, text).toContain("NotoSansSC")
			expect([...fonts.missing()], text).toEqual([["Zyyy", 1]])
			fonts.close()
		}
	})

	it("draws currency, unit and prime signs beside any script from a face that has them", async () => {
		const segoe = { ...CALIBRI, family: "Segoe UI" }

		for (const [text, request] of [
			["السعر 5 ₺", CAMBRIA],
			["ราคา ₹5", CAMBRIA],
			["מחיר 5 ₺", CALIBRI],
			["25℃ ราคา", CALIBRI],
			["价格 5 ₺", CALIBRI],
			["מחיר 5 ₪", CAMBRIA],
			["מחיר 5₪", CAMBRIA],
			["₪5 מחיר", segoe]
		] as const) {
			for (const level of [0, 1]) {
				const { fonts } = fontSet()

				await prepare(fonts, text, request)
				fonts.shape(text, 0, text.length, request, { level, flags: 0, bidi: true })
				expect([...fonts.missing()], `${text} at level ${level}`).toEqual([])
				fonts.close()
			}
		}
	})

	it("draws a sign on a line of its own from the face the whole text loaded", async () => {
		const { fonts } = fontSet()
		const text = "מחיר\n5 ₪"

		await prepare(fonts, text, CAMBRIA)
		fonts.shape(text, 5, text.length, CAMBRIA, { level: 0, flags: 0, bidi: true })
		expect([...fonts.missing()]).toEqual([])
		fonts.close()
	})

	it("draws an enclosed number from a loaded face the script before it does not offer", async () => {
		const arial = { ...CALIBRI, family: "Arial" }

		for (const text of ["Notes\n① 3個", "Schedule\n① 5月 ② 6月", "Items\n⑴ 2024年"]) {
			const { fonts, opened } = fontSet()
			const start = text.indexOf("\n") + 1

			await prepare(fonts, text, arial)

			const { runs } = fonts.shape(text, start, text.length, arial, { level: 0, flags: 0, bidi: true })

			expect(runs[0]?.font.postScriptName, text).toBe("NotoSansSC-Regular")
			expect([...fonts.missing()], text).toEqual([])
			expect(opened, text).toEqual(["Arimo", "Tinos", "NotoSansSC", "Cousine"])
			fonts.close()
		}
	})

	it("draws each page mark slot from the faces their joined text loaded", async () => {
		for (const slots of [
			{ topLeft: "社外秘の資料", topRight: "①2024年" },
			{ topLeft: "社外秘の資料", topRight: "第①5版" },
			{ topLeft: "社外秘の資料", topRight: "①" }
		]) {
			const { assets, opened } = trackedAssets()
			const { missing } = await layoutPageMarks({
				pages: [{ width: 600, height: 800 }],
				spec: {
					kind: "headerFooter",
					slots,
					firstNumber: 1,
					margin: { x: 36, y: 24 },
					style: { face: "sans", bold: false, size: 10, color: 0, opacity: 1 }
				},
				assets
			})

			expect(missing, slots.topRight).toBe(0)
			expect(opened, slots.topRight).toEqual(["Arimo", "NotoSansJP"])
		}
	})

	it("draws text no language names in the CJK font of its own script", async () => {
		for (const [text, expected, language] of [
			["東京の天気", ["NotoSansJP:東京の天気"], undefined],
			["直接、確認する。", ["NotoSansJP:直接、確認する。"], "en-US"],
			["漢字 한국어", ["NotoSansKR:漢字 ", "NotoSansKR:한국어"], undefined],
			["漢字", ["NotoSansSC:漢字"], undefined],
			["好の店", ["NotoSansSC:好の店"], "zh-CN"]
		] as const) {
			const { fonts, opened } = fontSet()

			expect(await spans(fonts, text, { ...CALIBRI, language })).toEqual(expected)
			expect(opened).toEqual(["Carlito", expected[0].split(":")[0]])
			fonts.close()
		}

		// Kana beside Hangul: Japanese. A range is drawn in the region of the whole text.
		const { fonts } = fontSet()

		expect(await spans(fonts, "漢字の한글")).toEqual(["NotoSansJP:漢字の", "NotoSansKR:한글"])

		const { runs } = fonts.shape("直接の話", 0, 2, CALIBRI, { level: 0, flags: 0 })

		expect(runs.map(run => run.font.postScriptName)).toEqual(["NotoSansJP-Regular"])
		fonts.close()
	})

	it("keeps ASCII digits in the text's font, but not the quotes and brackets around them", async () => {
		const { fonts } = fontSet()

		expect(await spans(fonts, "2024年")).toEqual(["Carlito:2024", "NotoSansSC:年"])
		expect(await spans(fonts, "10,000円")).toEqual(["Carlito:10,000", "NotoSansSC:円"])
		expect(await spans(fonts, "合計 (2024) 年")).toEqual(["NotoSansSC:合計 (", "Carlito:2024", "NotoSansSC:) 年"])
		expect(await spans(fonts, "合計(2024年度)")).toEqual(["NotoSansSC:合計(", "Carlito:2024", "NotoSansSC:年度)"])
		expect(await spans(fonts, "他说“5月5日”来")).toEqual([
			"NotoSansSC:他说“",
			"Carlito:5",
			"NotoSansSC:月",
			"Carlito:5",
			"NotoSansSC:日”来"
		])
		expect(await spans(fonts, "你好, 世界")).toEqual(["NotoSansSC:你好, 世界"])
		// Both of a pair are drawn alike, also with digits between one of them and the text.
		expect(await spans(fonts, "(2024年)")).toEqual(["NotoSansSC:(", "Carlito:2024", "NotoSansSC:年)"])
		expect(await spans(fonts, "(2024)年")).toEqual(["NotoSansSC:(", "Carlito:2024", "NotoSansSC:)年"])
		expect(await spans(fonts, "[年 5]")).toEqual(["NotoSansSC:[年 ", "Carlito:5", "NotoSansSC:]"])
		expect(await spans(fonts, "“5月 (5日)”")).toEqual(["NotoSansSC:“", "Carlito:5", "NotoSansSC:月 (", "Carlito:5", "NotoSansSC:日)”"])
		expect(await spans(fonts, "2024 (5月)")).toEqual(["Carlito:2024 ", "NotoSansSC:(", "Carlito:5", "NotoSansSC:月)"])
		expect(await spans(fonts, "Total (5) 年")).toEqual(["Carlito:Total (5) ", "NotoSansSC:年"])
		expect(await spans(fonts, "3 ✈")).toEqual(["Carlito:3", "NotoSansSymbols2: ✈"])
		// The marks after a digit stay with it.
		expect(await spans(fonts, "1\u0300\u0301年", { ...CALIBRI, family: "Arial" })).toEqual(["Arimo:1\u0300\u0301", "NotoSansSC:年"])
		fonts.close()

		// A face without digits: the neighbour's still draw them.
		const letters = Array.from({ length: 26 }, (_, k) => 0x61 + k)
		const { fonts: embedded } = fontSet(withOnly(assetBytes("caladea/Caladea-Regular.ttf.gz"), letters))

		expect(await spans(embedded, "5年")).toEqual(["NotoSansSC:5年"])
		expect(embedded.missing().size).toBe(0)
		embedded.close()
	})

	it("draws decomposed letters from the text's font when it has them composed", async () => {
		const { fonts, opened } = fontSet()

		for (const text of ["Résumé", "Việt Nam", "Мой ёж"]) {
			const source = text.normalize("NFD")

			expect(await spans(fonts, source)).toEqual([`Carlito:${source}`])
		}

		expect(opened).toEqual(["Carlito"])
		// No composed form: the mark needs a face that has it.
		expect(await spans(fonts, "x\u0301")).toEqual(["Arimo:x\u0301"])
		fonts.close()
	})

	it("draws decomposed Hangul as its syllables and keeps the source's clusters", async () => {
		const { fonts } = fontSet()
		const nfd = "한글".normalize("NFD")

		await prepare(fonts, nfd, CALIBRI)

		const composed = fonts.shape("한글", 0, 2, CALIBRI, { level: 0, flags: 0 })
		const shaped = fonts.shape(nfd, 0, nfd.length, CALIBRI, { level: 0, flags: 0 })

		expect(shaped.width).toBe(composed.width)
		expect([...(shaped.runs[0]?.clusters ?? [])]).toEqual([0, 3])
		expect(shaped.runs[0]?.actualText).toBeUndefined()
		fonts.close()

		// A document font with the syllables but no jamo.
		const { fonts: embedded, opened } = fontSet(withOnly(assetBytes(KR), [0xd55c, 0xae00]))

		await prepare(embedded, nfd, CALIBRI)
		embedded.shape(nfd, 0, nfd.length, CALIBRI, { level: 0, flags: 0 })
		expect(opened).toEqual([])
		expect(embedded.missing().size).toBe(0)
		embedded.close()
	})

	it("opens no fallback for a line break or tab", async () => {
		const { fonts, opened } = fontSet()

		await prepare(fonts, "line one\nline\ttwo", CALIBRI)
		expect(opened).toEqual(["Carlito"])
		await prepare(fonts, "one\nשלום", CALIBRI)
		expect(opened).toEqual(["Carlito", "NotoSansHebrew"])
		fonts.close()
	})
})

describe("PDF text shaping of decomposed and right-to-left text", () => {
	it("composes modern conjoining jamo as HarfBuzz and leaves old Hangul to the font", () => {
		expect(glyphs(KR, "\u1112\u1161\u11ab\u1100\u1173\u11af", "Hang", false)).toEqual({ ids: [20904, 10828], clusters: [0, 3] })
		expect(glyphs(KR, "\ud558\u11ab", "Hang", false).ids).toEqual([20904])
		expect(glyphs(KR, "\u1112\u1161", "Hang", false).ids).toEqual([20900])
		expect(glyphs(KR, "\u1100\u1100\u1161", "Hang", false).ids).toEqual([372, 10316])
		expect(glyphs(KR, "\u1112\u119e\u11ab", "Hang", false).ids).toEqual([23017])
		// An old final: no syllable is composed out of the first two.
		expect(glyphs(KR, "\u1100\u1161\u11c3", "Hang", false).ids).not.toContain(10316)
	})

	it("mirrors a character once, by its mirrored code point or else by the font", () => {
		for (const [text, rtl, ltr] of [
			["≳", 3745, 3692],
			["∠", 3905, 3525],
			["≅", 3520, 3561],
			["∡", 3769, 3779],
			["≤", 3848, 3849],
			["√", 3201, 3196],
			["∫", 2908, 2848]
		] as const) {
			expect(glyphs(MATH, text, "Hebr", true).ids, `${text} right to left`).toEqual([rtl])
			expect(glyphs(MATH, text, "Zyyy", false).ids, `${text} left to right`).toEqual([ltr])
		}
	})

	it("draws a lone right-to-left character with its own or its mirrored glyph, without normalizing it", () => {
		expect(glyphs(HEBREW, "\u05d0", "Hebr", true).ids).toEqual([3])
		expect(glyphs(HEBREW, "(", "Hebr", true).ids).toEqual([397])
		expect(glyphs(HEBREW, "\ufb2a", "Hebr", true).ids).toEqual([101])

		const normalize = String.prototype.normalize
		let calls = 0

		String.prototype.normalize = function (form?: string) {
			calls++

			return normalize.call(this, form)
		}

		try {
			glyphs(HEBREW, "שלום (עולם)", "Hebr", true)
		} finally {
			String.prototype.normalize = normalize
		}

		expect(calls).toBe(0)
	})
})
