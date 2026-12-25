import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { codepageSupported, decodeCodepage } from "../core/rtf/codepage"
import { leadByteOf } from "../core/text/codepage"
import { readRtf } from "../core/rtf/index"
import { encodeText } from "../core/rtf/write/encode"
import { latin1 } from "./rtfLatin1"

function hex(values: readonly number[]): Uint8Array {
	return Uint8Array.from(values)
}

async function decoded(rtf: string): Promise<{ text: string; unsupported: readonly number[] }> {
	const result = await readRtf(latin1(rtf))

	if (!result.ok) throw new Error(result.reason)

	const xml = strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array())
	const text = [...xml.matchAll(/<w:t(?: [^>]*)?>([^<]*)<\/w:t>/gu)].map(match => match[1]).join("")

	return { text, unsupported: result.unsupportedCodepages }
}

describe("RTF code pages", () => {
	it("decodes DOS \\pc and \\pca documents through code pages 437 and 850", async () => {
		const pc = await decoded("{\\rtf1\\pc{\\fonttbl{\\f0 Courier;}}\\f0 \\'c9\\'cd\\'bb \\'82\\'e1\\par}")

		expect(pc.text).toBe("╔═╗ éß")
		expect(pc.unsupported).toEqual([])

		const pca = await decoded("{\\rtf1\\pca{\\fonttbl{\\f0 Courier;}}\\f0 \\'d5\\'b5\\'9b\\par}")

		expect(pca.text).toBe("ıÁø")
		expect(pca.unsupported).toEqual([])
	})

	it("decodes Mac single-byte charsets from \\fcharsetN", async () => {
		const result = await decoded(
			"{\\rtf1\\mac{\\fonttbl{\\f0\\fcharset88 CE;}{\\f1\\fcharset85 Greek;}{\\f2\\fcharset86 Turkish;}{\\f3\\fcharset84 Arabic;}}" +
				"\\f0 \\'81\\'8d\\f1 \\'a1\\f2 \\'da\\f3 \\'c7\\par}"
		)

		// 10029 Ā ć, 10006 Γ, 10081 Ğ, 10004 ا.
		expect(result.text).toBe("ĀćΓĞا")
		expect(result.unsupported).toEqual([])
	})

	it("decodes Mac CJK charsets through their Windows supersets", async () => {
		const result = await decoded(
			"{\\rtf1\\mac{\\fonttbl{\\f0\\fcharset78 Osaka;}{\\f1\\fcharset81 Apple LiSung;}{\\f2\\fcharset79 AppleGothic;}{\\f3\\fcharset80 STSong;}}" +
				"\\f0 \\'82\\'a0\\f1 \\'a4\\'a4\\f2 \\'b0\\'a1\\f3 \\'d6\\'d0\\par}"
		)

		expect(result.text).toBe("あ中가中")
		expect(result.unsupported).toEqual([])
	})

	it("maps the Mac CJK single-byte extras without splitting two-byte characters", () => {
		// Mac Japanese: 0x80 backslash, 0xA0 no-break space, 0xFD-0xFF ©™…; 0x82 0xA0 stays one character.
		expect(decodeCodepage(hex([0x80, 0x82, 0xa0, 0xa0, 0xfd, 0xfe, 0xff]), 0, 7, 10001)).toBe("\\あ ©™…")
		// Mac Traditional Chinese: 0xA4 0xFD is one Big5 character, 0xFD alone is ©.
		expect(decodeCodepage(hex([0x80, 0xa4, 0xfd, 0xfd]), 0, 4, 10002)).toBe("\\王©")
		// Mac Simplified Chinese: 0x80 is ü.
		expect(decodeCodepage(hex([0x80, 0xd6, 0xd0, 0xa0, 0xff]), 0, 5, 10008)).toBe("ü中 …")
	})

	it("tells the first byte of a two-byte character in the East Asian code pages only", () => {
		const leads = (codepage: number, bytes: readonly number[]): boolean[] | undefined => {
			const lead = leadByteOf(codepage)

			return lead === undefined ? undefined : bytes.map(lead)
		}

		// 0xB6 is a half-width katakana in Shift_JIS.
		for (const codepage of [932, 10001])
			expect(leads(codepage, [0x41, 0x81, 0xb6, 0xe0, 0xfd])).toEqual([false, true, false, true, false])

		for (const codepage of [936, 949, 950, 10003])
			expect(leads(codepage, [0x41, 0x81, 0xb6, 0xfe, 0xff])).toEqual([false, true, true, true, false])

		for (const codepage of [10002, 10008]) expect(leads(codepage, [0x80, 0xa1, 0xfc, 0xfd])).toEqual([false, true, true, false])

		for (const codepage of [0, 42, 874, 1252, 1361]) expect(leads(codepage, [0x81])).toBeUndefined()
	})

	it("reports table-backed code pages as supported without a platform decoder", () => {
		const original = globalThis.TextDecoder

		try {
			Object.defineProperty(globalThis, "TextDecoder", { value: undefined, configurable: true, writable: true })

			for (const codepage of [437, 850, 1252, 10004, 10006, 10029, 10081]) expect(codepageSupported(codepage)).toBe(true)

			expect(decodeCodepage(hex([0xb3, 0x9c]), 0, 2, 437)).toBe("│£")
		} finally {
			Object.defineProperty(globalThis, "TextDecoder", { value: original, configurable: true, writable: true })
		}

		expect(codepageSupported(1361)).toBe(false)
	})

	it("writes fallback bytes in table-backed code pages", () => {
		expect(encodeText("Ł", 10029).rtf).toBe("\\u321\\'fc")
		expect(encodeText("╗", 437).rtf).toBe("\\u9559\\'bb")
	})

	it("decodes ISO-2022-JP (code page 50220), whose bytes are all 7-bit", () => {
		const kanji = hex([0x1b, 0x24, 0x42, 0x30, 0x6c, 0x1b, 0x28, 0x42])

		expect(decodeCodepage(kanji, 0, kanji.length, 50220)).toBe("\u4e00")
		expect(decodeCodepage(latin1("plain text"), 0, 10, 50220)).toBe("plain text")

		// A call left in the two-byte set does not carry it into the next.
		const open = hex([0x1b, 0x24, 0x42, 0x30, 0x6c])

		expect(decodeCodepage(open, 0, open.length, 50220)).toBe("\u4e00")
		expect(decodeCodepage(latin1("0l"), 0, 2, 50220)).toBe("0l")
	})

	it("decodes the Internet code pages of Hebrew, Japanese and Chinese mail", () => {
		const kanji = hex([0x1b, 0x24, 0x42, 0x30, 0x6c, 0x1b, 0x28, 0x42])
		const kana = hex([0x1b, 0x28, 0x49, 0x31, 0x1b, 0x28, 0x42])

		for (const codepage of [50221, 50222]) {
			expect(codepageSupported(codepage)).toBe(true)
			expect(decodeCodepage(kanji, 0, kanji.length, codepage)).toBe("\u4e00")
			expect(decodeCodepage(kana, 0, kana.length, codepage)).toBe("\uff71")
			expect(decodeCodepage(latin1("plain text"), 0, 10, codepage)).toBe("plain text")
		}

		expect(decodeCodepage(hex([0xf9, 0xec, 0xe5, 0xed]), 0, 4, 38598)).toBe("שלום")
		expect(decodeCodepage(hex([0xd6, 0xd0, 0xb9, 0xfa]), 0, 4, 51936)).toBe("中国")
	})
})
