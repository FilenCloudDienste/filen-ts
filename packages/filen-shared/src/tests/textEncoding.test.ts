import { describe, expect, it } from "vitest"
import {
	decodeTextBytes,
	decodeUnicodeText,
	decodeUtf32,
	detectLineEnding,
	editableAsIs,
	encodeTextBytes,
	ENCODING_FAMILIES,
	isMultiByteLegacy,
	lineBreak,
	looksLikeText,
	readBom,
	textEncodingLabel,
	TEXT_ENCODINGS
} from "@filen/shared/textEncoding"

const enc = new TextEncoder()

function utf16(text: string, littleEndian: boolean, bom: boolean): Uint8Array {
	const out = new Uint8Array((bom ? 2 : 0) + text.length * 2)
	const view = new DataView(out.buffer)
	let offset = 0

	if (bom) {
		view.setUint16(0, 0xfeff, littleEndian)
		offset = 2
	}

	for (let i = 0; i < text.length; i++) {
		view.setUint16(offset + i * 2, text.charCodeAt(i), littleEndian)
	}

	return out
}

function utf32(points: number[], littleEndian: boolean): Uint8Array {
	const out = new Uint8Array(4 + points.length * 4)
	const view = new DataView(out.buffer)

	view.setUint32(0, 0xfeff, littleEndian)
	points.forEach((point, i) => {
		view.setUint32(4 + i * 4, point, littleEndian)
	})

	return out
}

// 64 little-endian units, high bytes zero: the UTF-16 sniff fires, but the units are no text.
function alternatingZeros(edit: (units: Uint16Array) => void): Uint8Array {
	const units = Uint16Array.from({ length: 64 }, (_, i) => 0x41 + (i % 20))

	edit(units)

	return new Uint8Array(units.buffer)
}

// A lone high surrogate: no strict UTF-16 decode.
const UNPAIRED_SURROGATE = alternatingZeros(units => {
	units[10] = 0xd800
})
// Three NUL units (both bytes zero, under the sniff's 5% bound): a strict decode, but no text holds NUL.
const NUL_UNITS = alternatingZeros(units => {
	units[0] = 0
	units[25] = 0
	units[50] = 0
})

describe("decodeTextBytes", () => {
	it("decodes strict UTF-8 as writable, with or without a BOM", () => {
		expect(decodeTextBytes(enc.encode("héllo ✓"))).toEqual({
			text: "héllo ✓",
			encoding: "utf-8",
			bom: false,
			confident: true,
			writable: "yes",
			lossy: false
		})
		expect(decodeTextBytes(Uint8Array.of(0xef, 0xbb, 0xbf, ...enc.encode("hi")))).toMatchObject({
			text: "hi",
			encoding: "utf-8",
			bom: true,
			writable: "yes"
		})
	})

	it("keeps a second U+FEFF after the mark as text", () => {
		expect(decodeTextBytes(Uint8Array.of(0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf, 0x61)).text).toBe("﻿a")
	})

	it("decodes UTF-16 with a BOM and by the sniff", () => {
		expect(decodeTextBytes(utf16("hi", true, true))).toMatchObject({ text: "hi", encoding: "utf-16le", bom: true, writable: "yes" })
		expect(decodeTextBytes(utf16("hi", false, true))).toMatchObject({ text: "hi", encoding: "utf-16be", bom: true, writable: "yes" })

		const text = "plain ascii text that is long enough\n"

		expect(decodeTextBytes(utf16(text, true, false))).toMatchObject({ text, encoding: "utf-16le", bom: false, confident: true })
	})

	it("never reads sniffed UTF-16 that fails a strict decode, or holds NUL, as confident or editable", () => {
		for (const bytes of [UNPAIRED_SURROGATE, NUL_UNITS]) {
			expect(decodeTextBytes(bytes)).toMatchObject({ encoding: "utf-16le", confident: false, writable: "convert", lossy: true })
		}
	})

	it("marks malformed UTF-16 as convert", () => {
		expect(decodeTextBytes(Uint8Array.of(0xff, 0xfe, 0x00, 0xd8, 0x41, 0x00))).toMatchObject({
			encoding: "utf-16le",
			confident: false,
			writable: "convert",
			lossy: true
		})
	})

	it("decodes UTF-32 behind its BOM, which starts like UTF-16 LE's", () => {
		expect(decodeTextBytes(utf32([0x68, 0x1f600], true))).toMatchObject({
			text: "h😀",
			encoding: "utf-32le",
			bom: true,
			writable: "yes",
			lossy: false
		})
		expect(decodeTextBytes(utf32([0x68, 0x69], false))).toMatchObject({ text: "hi", encoding: "utf-32be" })
		expect(decodeTextBytes(utf32([0x110000], true))).toMatchObject({ text: "�", writable: "convert", lossy: true })
	})

	it("does not fail a prefix cut inside a multi-byte sequence", () => {
		const block = 1 << 20
		const bytes = new Uint8Array(block + 2)

		bytes.fill(0x61)
		// "€" (E2 82 AC) straddles the end of a 1 MiB block.
		bytes.set([0xe2, 0x82, 0xac], block - 1)

		const prefix = bytes.subarray(0, block)

		expect(decodeTextBytes(prefix, { prefix: true })).toMatchObject({
			encoding: "utf-8",
			confident: true,
			writable: "yes",
			lossy: false
		})
		expect(decodeTextBytes(prefix, { prefix: true }).text.length).toBe(block - 1)
		expect(decodeUnicodeText(prefix, { prefix: true })).not.toBeNull()
		// Without `prefix` the cut sequence is not UTF-8.
		expect(decodeTextBytes(prefix).encoding).toBe("windows-1252")
	})

	it("reads UTF-8 with a few stray bytes as lossy UTF-8, never writable", () => {
		const body = enc.encode("Grüße aus Köln, schöne Grüße. ".repeat(4))
		const bytes = Uint8Array.of(...body, 0xff, ...body)

		expect(decodeTextBytes(bytes)).toMatchObject({ encoding: "utf-8", confident: false, writable: "convert", lossy: true })
		expect(decodeUnicodeText(bytes)).not.toBeNull()
	})

	it("judges errors from the first non-ASCII byte, however late it comes", () => {
		const ascii = new Uint8Array((1 << 20) + 100).fill(0x61)
		const cyrillic = Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2)
		const legacy = new Uint8Array(ascii.length + cyrillic.length)

		legacy.set(ascii)
		legacy.set(cyrillic, ascii.length)

		expect(decodeUnicodeText(legacy)?.encoding).toBeUndefined()

		const decoded = decodeTextBytes(legacy, { guess: "windows-1251" })

		expect(decoded.text.slice(ascii.length)).toBe("Привет")
		expect(decoded).toMatchObject({ encoding: "windows-1251", writable: "yes", lossy: false })

		// UTF-8 whose only multi-byte text and one stray byte are as late.
		const tail = Uint8Array.of(...enc.encode("Grüße aus Köln. "), 0xff, ...enc.encode("Schöne Grüße."))
		const utf8 = new Uint8Array(ascii.length + tail.length)

		utf8.set(ascii)
		utf8.set(tail, ascii.length)

		expect(decodeUnicodeText(utf8)).toMatchObject({ encoding: "utf-8", writable: "convert", lossy: true })
	})

	it("falls back to the guess, the language's codepage, then windows-1252", () => {
		const cyrillic = Uint8Array.of(0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2)

		expect(decodeTextBytes(cyrillic, { guess: "windows-1251" })).toMatchObject({ text: "Привет", encoding: "windows-1251" })
		expect(decodeTextBytes(cyrillic, { languageHint: "ru" })).toMatchObject({
			text: "Привет",
			encoding: "windows-1251",
			confident: false,
			writable: "yes",
			lossy: false
		})
		expect(decodeTextBytes(Uint8Array.of(0x61, 0xe9))).toMatchObject({ text: "aé", encoding: "windows-1252", writable: "yes" })
		expect(decodeUnicodeText(cyrillic)).toBeNull()
	})

	it("never marks a multi-byte legacy decode or a codepage hole writable", () => {
		expect(decodeTextBytes(Uint8Array.of(0x82, 0xb1, 0x82, 0xf1), { languageHint: "ja" })).toMatchObject({
			text: "こん",
			encoding: "shift_jis",
			writable: "convert",
			lossy: false
		})
		// 0xD2 is a hole in windows-1253.
		expect(decodeTextBytes(Uint8Array.of(0x61, 0xd2), { languageHint: "el" })).toMatchObject({
			encoding: "windows-1253",
			writable: "convert",
			lossy: true
		})
	})

	it("honours a forced label, convert when it produced U+FFFD", () => {
		expect(decodeTextBytes(enc.encode("ok"), { encoding: "UTF-8" })).toMatchObject({
			encoding: "utf-8",
			writable: "yes",
			confident: false
		})
		expect(decodeTextBytes(Uint8Array.of(0x61, 0xff), { encoding: "utf-8" })).toMatchObject({
			text: "a�",
			encoding: "utf-8",
			writable: "convert",
			lossy: true
		})
		expect(decodeTextBytes(enc.encode("ok"), { encoding: "not-an-encoding" })).toMatchObject({ encoding: "utf-8", confident: true })
	})

	it("handles empty input", () => {
		expect(decodeTextBytes(new Uint8Array(0))).toMatchObject({ text: "", encoding: "utf-8", writable: "yes" })
	})

	it("only lists encodings the runtime can decode", () => {
		for (const { label } of TEXT_ENCODINGS) {
			expect(new TextDecoder(label).encoding).toBe(label)
		}
	})

	// The UI names the family in its language and shows the technical name as is.
	it("gives every encoding a known family and a technical name", () => {
		for (const { family, short } of TEXT_ENCODINGS) {
			expect(ENCODING_FAMILIES).toContain(family)
			expect(short.trim()).not.toBe("")
		}
	})
})

describe("looksLikeText", () => {
	it("treats a NUL near the start as binary", () => {
		expect(looksLikeText(enc.encode("plain text\n"))).toBe(true)
		expect(looksLikeText(Uint8Array.of(0x50, 0x4b, 0x03, 0x04, 0x00))).toBe(false)

		const late = new Uint8Array(9000).fill(0x61)

		late[8500] = 0

		expect(looksLikeText(late)).toBe(true)
	})

	it("accepts UTF-16 and UTF-32, whose zeros are Unicode", () => {
		expect(looksLikeText(utf16("hi", true, true))).toBe(true)
		expect(looksLikeText(utf16("plain ascii text that is long enough", false, false))).toBe(true)
		expect(looksLikeText(utf32([0x68, 0x69], true))).toBe(true)
		expect(looksLikeText(utf32([0x68, 0x69], false))).toBe(true)
	})

	it("keeps a binary with alternating zeros binary unless it decodes strictly as UTF-16 text", () => {
		expect(looksLikeText(UNPAIRED_SURROGATE)).toBe(false)
		expect(looksLikeText(NUL_UNITS)).toBe(false)
		expect(looksLikeText(alternatingZeros(() => undefined))).toBe(true)
	})
})

describe("editableAsIs", () => {
	it("is true for Unicode read strictly and for single-byte codepages that lost nothing", () => {
		expect(editableAsIs(decodeTextBytes(enc.encode("ok")))).toBe(true)
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61)))).toBe(true)
		expect(editableAsIs(decodeTextBytes(utf16("hi", true, true)))).toBe(true)
		expect(editableAsIs(decodeTextBytes(utf32([0x68], true)))).toBe(true)
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0x61, 0xe9)))).toBe(true)
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0xcf, 0xf0), { languageHint: "ru" }))).toBe(true)
	})

	it("is false for lossy, multi-byte legacy and marked legacy reads", () => {
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0x61, 0xff), { encoding: "utf-8" }))).toBe(false)
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0x82, 0xa0), { encoding: "shift_jis" }))).toBe(false)
		// A UTF-8 mark over bytes that are not UTF-8.
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61, 0xe9, 0x62)))).toBe(false)
		// windows-1255 leaves holes. Not 0xCA: newer ICU maps it to U+05BA, as the WHATWG index does.
		expect(editableAsIs(decodeTextBytes(Uint8Array.of(0x61, 0xd9), { encoding: "windows-1255" }))).toBe(false)
	})
})

describe("encodeTextBytes", () => {
	// What a save of an unedited file writes: the text and its mark, in its own encoding.
	function roundTrip(bytes: Uint8Array, options?: { encoding?: string; languageHint?: string }): Uint8Array {
		const decoded = decodeTextBytes(bytes, options)
		const encoded = encodeTextBytes(decoded.bom ? `\uFEFF${decoded.text}` : decoded.text, decoded.encoding)

		if (!("bytes" in encoded)) {
			throw new Error("unencodable")
		}

		return encoded.bytes
	}

	it("writes Unicode back as it was read", () => {
		const astral = "a😀b"

		expect(roundTrip(enc.encode("héllo"))).toEqual(enc.encode("héllo"))
		expect(roundTrip(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61))).toEqual(Uint8Array.of(0xef, 0xbb, 0xbf, 0x61))
		expect(roundTrip(utf16(astral, true, true))).toEqual(utf16(astral, true, true))
		expect(roundTrip(utf16(astral, false, true))).toEqual(utf16(astral, false, true))
		expect(roundTrip(utf16("plain ascii text, no mark", true, false))).toEqual(utf16("plain ascii text, no mark", true, false))
		expect(roundTrip(utf32([0x68, 0x1f600], true))).toEqual(utf32([0x68, 0x1f600], true))
		expect(roundTrip(utf32([0x68, 0x1f600], false))).toEqual(utf32([0x68, 0x1f600], false))
	})

	it.each(
		TEXT_ENCODINGS.map(encoding => encoding.label).filter(
			label => !label.startsWith("utf-") && !["gb18030", "big5", "shift_jis", "euc-jp", "euc-kr"].includes(label)
		)
	)("writes every byte %s reads without loss back unchanged", label => {
		const all = Uint8Array.from({ length: 256 }, (_, byte) => byte)
		const decoded = decodeTextBytes(all, { encoding: label })
		const kept = Uint8Array.from([...all].filter((_, byte) => decoded.text[byte] !== "\ufffd"))
		const encoded = encodeTextBytes(decodeTextBytes(kept, { encoding: label }).text, label)

		expect(encoded).toEqual({ bytes: kept })
	})

	it("reports the first character the codepage cannot hold", () => {
		expect(encodeTextBytes("ab\r\ncd\nxé☃", "windows-1252")).toEqual({ unencodable: { line: 3, column: 3, char: "☃" } })
		expect(encodeTextBytes("😀", "iso-8859-5")).toEqual({ unencodable: { line: 1, column: 1, char: "😀" } })
	})

	it("refuses an encoding it never writes", () => {
		expect(() => encodeTextBytes("a", "shift_jis")).toThrow()
	})
})

describe("decodeUnicodeText", () => {
	it("reads Unicode, and leaves bytes that are not to a codepage", () => {
		expect(decodeUnicodeText(enc.encode("héllo"))).toMatchObject({ text: "héllo", encoding: "utf-8" })
		expect(decodeUnicodeText(utf16("hi", true, true))).toMatchObject({ text: "hi", encoding: "utf-16le" })
		expect(decodeUnicodeText(Uint8Array.of(0xcf, 0xf0, 0xe8))).toBeNull()
	})
})

describe("textEncodingLabel", () => {
	// Every encoding the detector (chardetng) can name, except UTF-8 and ISO-2022-JP, which it is never asked for.
	const DETECTED = [
		"Big5",
		"EUC-JP",
		"EUC-KR",
		"GBK",
		"IBM866",
		"ISO-8859-2",
		"ISO-8859-4",
		"ISO-8859-5",
		"ISO-8859-6",
		"ISO-8859-7",
		"ISO-8859-8",
		"ISO-8859-13",
		"KOI8-U",
		"Shift_JIS",
		"windows-874",
		"windows-1250",
		"windows-1251",
		"windows-1252",
		"windows-1253",
		"windows-1254",
		"windows-1255",
		"windows-1256",
		"windows-1257",
		"windows-1258"
	]

	it("names a menu label for every encoding the detector gives", () => {
		expect(DETECTED.filter(name => textEncodingLabel(name) === null)).toEqual([])
		expect(textEncodingLabel("GBK")).toBe("gb18030")
		expect(textEncodingLabel("x-user-defined")).toBeNull()
	})
})

describe("byte-level helpers for ranged readers", () => {
	it("reads each byte order mark, UTF-32 LE before UTF-16 LE", () => {
		expect(readBom(new Uint8Array([0xef, 0xbb, 0xbf, 0x41]))).toEqual({ label: "utf-8", length: 3 })
		expect(readBom(new Uint8Array([0xff, 0xfe, 0, 0]))).toEqual({ label: "utf-32le", length: 4 })
		expect(readBom(new Uint8Array([0xff, 0xfe, 0x41, 0]))).toEqual({ label: "utf-16le", length: 2 })
		expect(readBom(new Uint8Array([0x41, 0x42]))).toBeNull()
	})

	it("decodes UTF-32 without a mark, a cut unit tolerated only in a prefix", () => {
		const bytes = new Uint8Array([0x41, 0, 0, 0, 0x00, 0xf6, 0x01, 0, 0x42])

		expect(decodeUtf32(bytes, true, true)).toEqual({ text: "A\u{1f600}", lossy: false })
		expect(decodeUtf32(bytes, true, false).lossy).toBe(true)
	})

	it("names the multi-byte legacy encodings", () => {
		expect(["shift_jis", "euc-jp", "euc-kr", "big5", "gb18030", "gbk"].every(isMultiByteLegacy)).toBe(true)
		expect(["utf-8", "windows-1251", "iso-8859-2"].some(isMultiByteLegacy)).toBe(false)
	})
})

describe("line endings", () => {
	it("finds the ending most lines use, LF when there is none or a tie", () => {
		expect(detectLineEnding("a\r\nb\r\nc\nd")).toBe("crlf")
		expect(detectLineEnding("a\nb\nc\r\nd")).toBe("lf")
		expect(detectLineEnding("a\rb\rc")).toBe("cr")
		expect(detectLineEnding("a\r\nb\nc")).toBe("lf")
		expect(detectLineEnding("one line")).toBe("lf")
	})

	it("names the characters of each ending", () => {
		expect([lineBreak("lf"), lineBreak("crlf"), lineBreak("cr")]).toEqual(["\n", "\r\n", "\r"])
	})
})
