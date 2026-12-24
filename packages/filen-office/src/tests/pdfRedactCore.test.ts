import { describe, expect, it, vi } from "vitest"
import { contentStrings, parseContent, sectionEnd, spliceContent, writeOperation } from "../core/pdfedit/contentStream"
import {
	compilePattern,
	coveredWords,
	decodeXmlText,
	hiddenTerms,
	forEachCoveredPixel,
	glyphCore,
	matchedTerm,
	matchPattern,
	matchPreset,
	matchTerm,
	pdfTextString,
	quadOverlapsRect,
	segmentCrossesRect,
	streamReadings,
	transformRectQuad,
	utf8Text,
	verifiedTerms,
	type RedactionFinding,
	type RedactionPreset
} from "../core/pdfedit/redactVerify"
import { foldCase } from "../core/text/caseFold"
import { budget, cpuMs } from "./timing"

const bytes = (text: string): Uint8Array => Uint8Array.from(text, char => char.charCodeAt(0))
const text = (data: Uint8Array): string => String.fromCharCode(...data)

describe("content streams", () => {
	it("parses operations with operands, strings, arrays, dictionaries and inline images", () => {
		const source = bytes(
			"q 1 0 0 1 72 500 cm /Span <</MCID 0 /ActualText (A\\(b\\)\\101)>> BDC BT /F1 12 Tf [(Hel) -20 <6c6c6f>] TJ ET EMC % note\nBI /W 2 /H 1 ID \x00EI\xff EI Q"
		)
		const operations = parseContent(source)

		expect(operations.map(operation => operation.operator)).toEqual(["q", "cm", "BDC", "BT", "Tf", "TJ", "ET", "EMC", "BI", "Q"])

		const bdc = operations[2]

		expect(bdc?.operands[1]).toMatchObject({ kind: "dict" })
		expect(
			bdc?.operands[1]?.kind === "dict" ? text((bdc.operands[1].entries.get("ActualText") as { bytes: Uint8Array }).bytes) : ""
		).toBe("A(b)A")
		expect(sectionEnd(operations, 2)).toBe(7)
		// The inline image's data holds "EI" not followed by whitespace; parsing resumes after the real end.
		expect(text(source.subarray(operations[8]?.start, operations[8]?.end))).toBe("BI /W 2 /H 1 ID \x00EI\xff EI")
	})

	it("splices edits and copies everything else verbatim", () => {
		const source = bytes("q /Sh1 sh Q /P <</MCID 1 /Alt (x)>> BDC EMC")
		const operations = parseContent(source)
		const sh = operations[1]
		const bdc = operations[3]

		if (sh === undefined || bdc === undefined) throw new Error("missing")

		const out = spliceContent(source, [
			{ start: sh.start, end: sh.end },
			{
				start: bdc.start,
				end: bdc.end,
				replacement: writeOperation("BDC", [
					{ kind: "name", value: "P" },
					{ kind: "dict", entries: new Map([["MCID", { kind: "number", value: 1 }]]) }
				])
			}
		])

		expect(text(out)).toBe("q  Q  /P <</MCID 1>> BDC  EMC")
		expect(() => spliceContent(source, [sh, sh])).toThrow()
	})

	it("reads every string and name, escapes and hex decoded", () => {
		expect(contentStrings(bytes("/Na#6De (lit\\145ral) <48 65 78> [(in) (array)] BI /W 1 ID (no)EI")).map(text)).toEqual([
			"Name",
			"literal",
			"Hex",
			"in",
			"array"
		])
	})
})

describe("terms and presets", () => {
	it("matches literally, with case and whole-word options", () => {
		const term = (value: string, matchCase: boolean, wholeWord: boolean) => ({ text: value, matchCase, wholeWord })

		expect(matchTerm("Secret secret SECRETS", term("secret", false, false))).toHaveLength(3)
		expect(matchTerm("Secret secret SECRETS", term("secret", true, false))).toEqual([{ start: 7, end: 13 }])
		expect(matchTerm("Secret secret SECRETS", term("secret", false, true))).toHaveLength(2)
		expect(matchTerm("a.b a+b", term("a.b", false, false))).toEqual([{ start: 0, end: 3 }])
		expect(matchTerm("Straße STRASSE", term("straße", false, false))).toEqual([{ start: 0, end: 6 }])
		expect(matchTerm("x", term("", false, false))).toEqual([])
		expect(matchTerm("İSTANBUL İlker x", term("istanbul", false, false))).toEqual([{ start: 0, end: 8 }])
		expect(matchTerm("İSTANBUL İlker x", term("ilker", false, true))).toEqual([{ start: 9, end: 14 }])
		expect(matchTerm("ıstanbul", term("ISTANBUL", false, false))).toEqual([{ start: 0, end: 8 }])
		expect(matchTerm("İSTANBUL", term("istanbul", true, false))).toEqual([])
		expect(matchedTerm("Name: İSTANBUL", [term("istanbul", false, false)])?.text).toBe("istanbul")
		expect(foldCase("İıIΣ")).toBe("iiiσ")
	})

	it("folds final sigma with the other sigmas, so a word matches its capitals", () => {
		const term = (value: string) => ({ text: value, matchCase: false, wholeWord: false })

		expect(foldCase("οδος")).toBe(foldCase("ΟΔΟΣ"))
		expect(foldCase("İ οδος ΟΔΟΣ")).toBe("i οδοσ οδοσ")
		expect(matchTerm("Πελάτης: ΠΑΠΑΔΌΠΟΥΛΟΣ", term("Παπαδόπουλος"))).toEqual([{ start: 9, end: 21 }])
		expect(matchTerm("Πελάτης: Παπαδόπουλος", term("ΠΑΠΑΔΌΠΟΥΛΟΣ"))).toEqual([{ start: 9, end: 21 }])
		expect(matchedTerm("ΠΑΠΑΔΌΠΟΥΛΟΣ report", [term("Παπαδόπουλος")])?.text).toBe("Παπαδόπουλος")
		expect(matchTerm("ΦΩΣ", { text: "φως", matchCase: true, wholeWord: false })).toEqual([])
	})

	it("does not end a whole word at a combining mark or a letter beyond the basic plane", () => {
		const whole = (value: string) => ({ text: value, matchCase: false, wholeWord: true })

		expect(matchTerm("रामायण", whole("राम"))).toEqual([])
		expect(matchTerm("राम आया", whole("राम"))).toEqual([{ start: 0, end: 3 }])
		expect(matchedTerm("कुमारी", hiddenTerms(["कुमार"]))).toBeNull()
		expect(matchTerm("a\u{1D400} \u{1D400}a a", whole("a"))).toEqual([{ start: 8, end: 9 }])
		// Emoji are no part of a word: neither their variation selector nor a keycap hides the name after them.
		expect(matchTerm("\u2764\uFE0FJohn", whole("john"))).toEqual([{ start: 2, end: 6 }])
		expect(matchTerm("1\uFE0F\u20E3John", whole("john"))).toEqual([{ start: 3, end: 7 }])
	})

	it("keeps a whole word next to a variation selector, which only picks a glyph", () => {
		const whole = { text: "渡\u8FBA", matchCase: false, wholeWord: true }

		expect(matchTerm("氏名: 渡\u8FBA\u{E0100} 様", whole)).toEqual([{ start: 4, end: 6 }])
		expect(matchedTerm("渡\u8FBA\u{E0100} 様", [whole])).toBe(whole)
		// The Mongolian selectors are marks of their own block.
		expect(matchTerm("ᠭ\u180B ᠭ", { ...whole, text: "ᠭ" })).toEqual([
			{ start: 0, end: 1 },
			{ start: 3, end: 4 }
		])
		expect(matchTerm("渡\u8FBA家", whole)).toEqual([])

		const pattern = compilePattern(whole)

		if (pattern === null) throw new Error("no pattern")

		expect(matchPattern("渡\u8FBA\u{E0100} 様, \u2764\uFE0F渡\u8FBA", pattern)).toEqual([
			{ start: 0, end: 2 },
			{ start: 10, end: 12 }
		])
		expect(matchPattern("渡\u8FBA家", pattern)).toEqual([])
	})

	it("reads a word on past a variation selector inside it", () => {
		for (const [text, value, start] of [
			["渡\u8FBA\u{E0100}家", "渡\u8FBA", 0],
			["渡\u8FBA\u{E0100}家", "家", 4],
			["ᠭ\u180Bᠠ", "ᠭ", 0],
			["ᠭ\u180Bᠠ", "ᠠ", 2]
		] as const) {
			const term = { text: value, matchCase: false, wholeWord: true }
			const pattern = compilePattern(term)
			const loose = compilePattern({ ...term, wholeWord: false })

			if (pattern === null || loose === null) throw new Error("no pattern")

			expect(matchTerm(text, term)).toEqual([])
			expect(matchPattern(text, pattern)).toEqual([])
			expect(matchPattern(text, loose)).toEqual([{ start, end: start + value.length }])
		}

		// An emoji ends a word even where its base character is a letter or a number.
		for (const text of ["\u2139\uFE0FJohn", "\u3299\uFE0FJohn", "a John\u2139\uFE0F", "a John1\uFE0F\u20E3"]) {
			const pattern = compilePattern({ text: "John", matchCase: false, wholeWord: true })
			const start = text.lastIndexOf("John")

			if (pattern === null) throw new Error("no pattern")

			expect(matchTerm(text, { text: "john", matchCase: false, wholeWord: true })).toEqual([{ start, end: start + 4 }])
			expect(matchPattern(text, pattern)).toEqual([{ start, end: start + 4 }])
		}
	})

	it("matches across Unicode composition and white space runs, mapping back to whole characters", () => {
		const term = (value: string, matchCase: boolean, wholeWord: boolean) => ({ text: value, matchCase, wholeWord })
		const decomposed = "Dear Jose\u0301, from José"

		// A precomposed term finds a decomposed name (its combining mark included) and the other way round.
		expect(matchTerm(decomposed, term("josé", false, false))).toEqual([
			{ start: 5, end: 10 },
			{ start: 17, end: 21 }
		])
		expect(matchTerm(decomposed, term("Jose\u0301", true, true))).toEqual([
			{ start: 5, end: 10 },
			{ start: 17, end: 21 }
		])
		expect(matchTerm(decomposed, term("Jose", false, true))).toEqual([])

		// Non-breaking, repeated and line-end white space match one space; a match spans the whole run.
		const spaced = "John\u00a0Smith, John  Smith and John\nSmith"

		expect(matchTerm(spaced, term("john smith", false, false)).map(match => spaced.slice(match.start, match.end))).toEqual([
			"John\u00a0Smith",
			"John  Smith",
			"John\nSmith"
		])
		expect(matchTerm("a  b", term("a\u00a0 b", true, false))).toEqual([{ start: 0, end: 4 }])
		expect(matchedTerm("Ref: John\u00a0\u00a0Smith", [term("John Smith", true, true)])?.text).toBe("John Smith")
		expect(matchedTerm("Cafe\u0301 noir", [term("CAFÉ", false, true)])?.text).toBe("CAFÉ")
		expect(matchedTerm("Johnny Smith", [term("John Smith", false, true)])).toBeNull()
	})

	it("finds emails and phone numbers, not dates or short numbers", () => {
		const found = (value: string, preset: "emails" | "phoneNumbers") =>
			matchPreset(value, preset).map(match => value.slice(match.start, match.end))

		expect(found("mail bob.smith+x@mail.example.co.uk, or jo@x.io.", "emails")).toEqual(["bob.smith+x@mail.example.co.uk", "jo@x.io"])
		expect(found("Call +49 30 1234567 or (555) 010-7788; on 2026-11-14, ref 12345, 1.234.567,00", "phoneNumbers")).toEqual([
			"+49 30 1234567",
			"(555) 010-7788"
		])
	})

	it("finds card numbers, IBANs, SSNs and dates only when their check digits or ranges hold", () => {
		const found = (value: string, preset: RedactionPreset) =>
			matchPreset(value, preset).map(match => value.slice(match.start, match.end))

		expect(
			found(
				"Visa 4111 1111 1111 1111, Amex 3782-822463-10005, plain 5555555555554444; bad 4111 1111 1111 1112, mixed 4111-1111 1111 1111, 4111 1111 1111 1111 12 items",
				"creditCards"
			)
		).toEqual(["4111 1111 1111 1111", "3782-822463-10005", "5555555555554444", "4111 1111 1111 1111"])
		expect(found("Amex 3782-8224-6310-005", "creditCards")).toEqual(["3782-8224-6310-005"])
		expect(
			found(
				"Pay to DE89 3704 0044 0532 0130 00 or GB82WEST12345698765432 now; not DE89 3704 0044 0532 0130 01, iban gb82 west 1234 5698 7654 32",
				"ibans"
			)
		).toEqual(["DE89 3704 0044 0532 0130 00", "GB82WEST12345698765432", "gb82 west 1234 5698 7654 32"])
		expect(found("Pay DE89 3704 0044 0532 0130 00 ABCD today", "ibans")).toEqual(["DE89 3704 0044 0532 0130 00"])
		expect(found("AT61 1904 3002 3457 3201 from your account", "ibans")).toEqual(["AT61 1904 3002 3457 3201"])
		expect(found("Card 4111 1111 1111 1111 2 15", "creditCards")).toEqual(["4111 1111 1111 1111"])
		expect(found("Qty 2 4111 1111 1111 1111", "creditCards")).toEqual(["4111 1111 1111 1111"])
		expect(found("12345678 4111 1111 1111 1111", "creditCards")).toEqual(["4111 1111 1111 1111"])
		expect(found(Array.from({ length: 31 }, (_, index) => index + 1).join(" "), "creditCards")).toEqual([])
		expect(found("15 16 17 18 19 20 21 22", "creditCards")).toEqual([])
		expect(
			found(
				"SSN 123-45-6789 or 123 45 6789; not 000-12-3456, 666-12-3456, 912-34-5678, 123-00-4567, 123-45-0000, 123-45 6789, 123456789, 1-123-45-6789",
				"ssns"
			)
		).toEqual(["123-45-6789", "123 45 6789"])
		expect(
			found(
				"On 2026-11-14, 14/11/2026, 11.14.26, 14 November 2026, Nov. 3rd, 2026 and March 9 2026; not 2026-13-40, 45/45/2026, v1.2.3, 1.2.3.4, 40 March 2026",
				"dates"
			)
		).toEqual(["2026-11-14", "14/11/2026", "11.14.26", "14 November 2026", "Nov. 3rd, 2026", "March 9 2026"])
	})

	it("matches custom patterns: # digit, @ letter, ? letter or digit, white space runs, escapes", () => {
		const found = (value: string, text: string, matchCase = false, wholeWord = false) => {
			const compiled = compilePattern({ text, matchCase, wholeWord })

			return compiled === null ? null : matchPattern(value, compiled).map(match => value.slice(match.start, match.end))
		}

		expect(found("Case AB-1234, ab-9876 and AB-12345", "@@-####")).toEqual(["AB-1234", "ab-9876", "AB-1234"])
		expect(found("Case AB-1234, ab-9876 and AB-12345", "@@-####", true, true)).toEqual(["AB-1234", "ab-9876"])
		expect(found("Case AB-1234, ab-9876", "AB-####", true)).toEqual(["AB-1234"])
		expect(found("ID x9Z and a#1", "??? ")).toEqual(["x9Z", "and"])
		expect(found("Ref a#1 or a71", "a\\##")).toEqual(["a#1"])
		expect(found("Total (1.5) or 125", "(#.#)")).toEqual(["(1.5)"])
		expect(found("Acct 12\u00a0  34 and 12 x 34", "## ##")).toEqual(["12\u00a0  34"])
		expect(found("anything", "   ")).toBeNull()
		expect(found("anything", "")).toBeNull()
		// Arabic-Indic digits are digits too.
		expect(found("رقم ١٢٣", "###")).toEqual(["١٢٣"])
	})

	it("matches custom patterns on letters stored as base letter plus combining mark", () => {
		const found = (value: string, text: string, wholeWord = false) => {
			const compiled = compilePattern({ text, matchCase: false, wholeWord })

			return compiled === null ? null : matchPattern(value, compiled).map(match => value.slice(match.start, match.end))
		}
		const decomposed = "Herr Mu\u0308ller, Nr. 12"

		expect(found(decomposed, "@@@@@@")).toEqual(["Mu\u0308ller"])
		expect(found(decomposed, "@@@@@@", true)).toEqual(["Mu\u0308ller"])
		expect(found(decomposed, "@@@", true)).toEqual([])
		expect(found(decomposed, "@@@@ @u\u0308@@@@")).toEqual(["Herr Mu\u0308ller"])
		expect(found(decomposed, "M\u00fc@@@@", true)).toEqual(["Mu\u0308ller"])
		// A mark NFC cannot compose stays with its letter.
		expect(found("Name: Bq\u0301x Doe", "@@@", true)).toEqual(["Bq\u0301x", "Doe"])
		expect(found("Name: Bq\u0301x Doe", "@@", true)).toEqual([])
		expect(found("x\u0301 ab", "@\u0301")).toEqual(["x\u0301"])
	})

	it("matches a pattern in linear time however it is written", () => {
		const compiled = compilePattern({ text: "? ? ? ? ? ? ? ? ? ? ? ? ? ? ? ? ? ? ? ? !", matchCase: false, wholeWord: true })
		const value = "a ".repeat(50_000)

		if (compiled === null) throw new Error("pattern did not compile")

		const start = performance.now()

		expect(matchPattern(value, compiled)).toEqual([])
		expect(performance.now() - start).toBeLessThan(budget(2000))
	})

	it("verifies a term only while all its findings stay marked; preset hits count literally", () => {
		const finding = (id: string, source: RedactionFinding["source"], value = "x"): RedactionFinding => ({
			id,
			page: 0,
			text: value,
			quads: [],
			source
		})
		const terms = [
			{ text: "Secret", matchCase: false, wholeWord: false },
			{ text: "Other", matchCase: true, wholeWord: true }
		]
		const findings = [
			finding("0:0", { kind: "term", index: 0 }),
			finding("0:1", { kind: "term", index: 1 }),
			finding("0:2", { kind: "term", index: 1 }),
			finding("0:3", { kind: "preset", preset: "emails" }, "a@b.io"),
			finding("0:4", { kind: "preset", preset: "emails" }, "a@b.io"),
			finding("0:5", { kind: "pattern", index: 0 }, "AB-1234"),
			finding("0:6", { kind: "pattern", index: 0 }, "AB-9876")
		]

		expect(verifiedTerms(terms, findings, new Set(["0:0", "0:1", "0:3", "0:5"]))).toEqual([
			terms[0],
			{ text: "a@b.io", matchCase: true, wholeWord: false },
			{ text: "AB-1234", matchCase: true, wholeWord: false }
		])
	})

	it("verifies no term that was found nowhere: the marks cover none of it", () => {
		const terms = [
			{ text: "draft", matchCase: false, wholeWord: false },
			{ text: "Ada", matchCase: false, wholeWord: false }
		]
		const found: RedactionFinding = { id: "0:0", page: 0, text: "Ada", quads: [], source: { kind: "term", index: 1 } }

		expect(verifiedTerms(terms.slice(0, 1), [], new Set())).toEqual([])
		expect(verifiedTerms(terms, [found], new Set(["0:0"]))).toEqual([terms[1]])
	})
})

describe("decoding", () => {
	it("decodes PDF text strings, UTF-8, XML references and every stream reading", () => {
		expect(pdfTextString(Uint8Array.of(0xfe, 0xff, 0, 0x53, 0, 0x65))).toBe("Se")
		expect(pdfTextString(Uint8Array.of(0xef, 0xbb, 0xbf, 0xc3, 0xa9))).toBe("é")
		expect(utf8Text(Uint8Array.of(0xc3, 0xa9, 0xff, 0xf4, 0x90, 0x80, 0x80))).toBe("é\xff\xf4\x90\x80\x80")
		expect(decodeXmlText("S&#101;cr&#x65;t &amp; &bogus;")).toBe("Secret & &bogus;")

		const utf16le = Uint8Array.of(0, ...Array.from("Hi", char => [char.charCodeAt(0), 0]).flat())

		expect([...streamReadings(utf16le)].some(reading => reading.includes("Hi"))).toBe(true)
	})

	// The string-at-a-time loops the decoders replaced, as the reference they must agree with.
	const reference = {
		utf16(bytes: Uint8Array, from: number, littleEndian: boolean): string {
			let out = ""

			for (let index = from; index + 1 < bytes.length; index += 2) {
				const high = bytes[index] ?? 0
				const low = bytes[index + 1] ?? 0

				out += String.fromCharCode(littleEndian ? low * 256 + high : high * 256 + low)
			}

			return out
		},
		utf8(bytes: Uint8Array): string {
			let out = ""
			let index = 0

			while (index < bytes.length) {
				const first = bytes[index] ?? 0
				let length =
					first < 0x80
						? 1
						: first >= 0xc2 && first < 0xe0
							? 2
							: first >= 0xe0 && first < 0xf0
								? 3
								: first >= 0xf0 && first < 0xf5
									? 4
									: 0
				let code = length === 1 ? first : length === 2 ? first & 0x1f : length === 3 ? first & 0x0f : first & 0x07

				for (let next = 1; next < length; next++) {
					const byte = bytes[index + next]

					if (byte === undefined || (byte & 0xc0) !== 0x80) {
						length = 0

						break
					}

					code = code * 64 + (byte & 0x3f)
				}

				if (length === 0 || code > 0x10ffff) {
					out += String.fromCharCode(first)
					index++
				} else {
					out += String.fromCodePoint(code)
					index += length
				}
			}

			return out
		},
		fold(text: string): string {
			let out = ""

			for (const char of text) {
				const lower = char === "İ" || char === "ı" ? "i" : char.toLowerCase()

				out += lower.length === char.length ? lower : char
			}

			return out
		}
	}
	const mixed = "Größe ΟΔΟΣ ΣΑΣ İstanbul 𝐀𐐀😀 \u{10400}x ẞ ǅ"
	const encoder = new TextEncoder()

	it("decodes and folds exactly as the string-at-a-time loops did", () => {
		const utf8 = Uint8Array.of(...encoder.encode(mixed), 0xff, 0xc0, 0x80, 0xe2, 0x82, 0xf4, 0x90, 0x80, 0x80, 0xed, 0xa0, 0x80, 0x41)
		const random = Uint8Array.from({ length: 40_000 }, (_, index) => (index * 2_654_435_761) >>> 24)

		for (const bytes of [utf8, random, Uint8Array.of(), Uint8Array.of(0x41)]) {
			expect(utf8Text(bytes)).toBe(reference.utf8(bytes))

			const readings = [...streamReadings(bytes)]
			const expected = [bytes.reduce((out, byte) => out + String.fromCharCode(byte), ""), decodeXmlText(reference.utf8(bytes))]

			if (bytes.length >= 2) {
				expected.push(
					reference.utf16(bytes, 0, false),
					reference.utf16(bytes, 1, false),
					reference.utf16(bytes, 0, true),
					reference.utf16(bytes, 1, true)
				)
			}

			expect(readings).toEqual(expected)
		}

		for (const text of [mixed, "plain ascii", "ΣΑΣ", "İ", "kılıç", "", mixed.repeat(50)])
			expect(foldCase(text)).toBe(reference.fold(text))
	})

	// The string-at-a-time loops took over 20 s for this (and gigabytes of heap); the bound leaves room for a busy machine.
	it("reads and folds a 16 MiB stream in every encoding quickly", { timeout: budget(30_000) }, () => {
		const bytes = new Uint8Array(16 * 1024 * 1024)

		for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 2_654_435_761) >>> 24

		const start = performance.now()
		let length = 0

		for (const reading of streamReadings(bytes)) length += foldCase(reading).length

		expect(length).toBeGreaterThan(16 * 1024 * 1024 * 3)
		expect(performance.now() - start).toBeLessThan(budget(4000))
	})

	it("folds a text only when a term ignores case", () => {
		const lower = vi.spyOn(String.prototype, "toLowerCase")

		try {
			expect(matchedTerm("Top Secret", [{ text: "Secret", matchCase: true, wholeWord: false }])?.text).toBe("Secret")
			expect(lower).not.toHaveBeenCalled()
			expect(matchedTerm("Top Secret", [{ text: "secret", matchCase: false, wholeWord: false }])?.text).toBe("secret")
			expect(lower).toHaveBeenCalled()
		} finally {
			lower.mockRestore()
		}
	})
})

describe("geometry", () => {
	it("tests quads against rectangles by their area", () => {
		const diamond = [10, 0, 20, 10, 0, 10, 10, 20] as const

		expect(quadOverlapsRect(diamond, [8, 8, 12, 12])).toBe(true)
		// Inside the diamond's bounding box but outside the diamond.
		expect(quadOverlapsRect(diamond, [0, 0, 3, 3])).toBe(false)
		expect(quadOverlapsRect([0, 0, 10, 0, 0, 10, 10, 10], [10, 0, 20, 10])).toBe(false)
	})

	it("crosses segments with rectangles", () => {
		expect(segmentCrossesRect(0, 5, 20, 5, [5, 0, 10, 10])).toBe(true)
		expect(segmentCrossesRect(0, 15, 20, 15, [5, 0, 10, 10])).toBe(false)
		expect(segmentCrossesRect(0, 10, 20, 10, [5, 0, 10, 10])).toBe(false)
	})

	it("takes a glyph's core, not its whole advance box", () => {
		const core = glyphCore([10, 0, 0, -10, 100, 200], 0.5, false)

		expect(core.map(value => Math.round(value * 100) / 100)).toEqual([100.75, 200, 104.25, 200, 100.75, 195, 104.25, 195])
	})

	it("visits the pixels a rectangle overlaps, with row 0 at the image's top", () => {
		const visited: string[] = []

		// A 4 × 2 image drawn at (0, 0) 40 × 20, row 0 at the top as MuPDF's image matrix puts it.
		forEachCoveredPixel([40, 0, 0, 20, 0, 0], 4, 2, [12, 0, 21, 10], (column, row) => {
			visited.push(`${String(column)},${String(row)}`)

			return true
		})

		expect(visited).toEqual(["1,0", "2,0"])

		visited.length = 0
		// Exactly on pixel edges: neighbours are not covered.
		forEachCoveredPixel([40, 0, 0, 20, 0, 0], 4, 2, [10, 10, 20, 20], (column, row) => {
			visited.push(`${String(column)},${String(row)}`)

			return true
		})

		expect(visited).toEqual(["1,1"])
	})

	it("visits an upright or quarter-turned image's pixels as the test of each pixel's outline does, and quickly", () => {
		type Matrix = Parameters<typeof forEachCoveredPixel>[0]
		type Rect = Parameters<typeof forEachCoveredPixel>[3]

		// Every pixel's inset outline against the rectangle.
		const outlined = (ctm: Matrix, width: number, height: number, rect: Rect): string[] => {
			const pixels: string[] = []

			for (let row = 0; row < height; row++) {
				for (let column = 0; column < width; column++) {
					const pixel = transformRectQuad(ctm, [
						(column + 1e-3) / width,
						(row + 1e-3) / height,
						(column + 1 - 1e-3) / width,
						(row + 1 - 1e-3) / height
					])

					if (quadOverlapsRect(pixel, rect)) pixels.push(`${String(column)},${String(row)}`)
				}
			}

			return pixels
		}
		let seed = 7
		const random = (): number => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
		const between = (from: number, to: number): number => from + random() * (to - from)
		let covered = 0

		for (let round = 0; round < 3_000; round++) {
			const width = 1 + Math.floor(random() * 9)
			const height = 1 + Math.floor(random() * 9)
			// Every other round on pixel edges, where a neighbour only touches.
			const aligned = round % 2 === 0
			const step = aligned ? Math.ceil(random() * 12) / 4 : between(0.05, 3)
			const across = step * (random() < 0.5 ? -1 : 1)
			const down = step * (random() < 0.5 ? -1 : 1)
			const x = aligned ? Math.floor(random() * 50) : between(-50, 50)
			const y = aligned ? Math.floor(random() * 50) : between(-50, 50)
			const turned = random() < 0.5
			const ctm: Matrix = turned ? [0, across * width, down * height, 0, x, y] : [across * width, 0, 0, down * height, x, y]
			const [wide, tall] = turned ? [down * height, across * width] : [across * width, down * height]
			const edge = (at: number, extent: number): number =>
				aligned ? at + Math.round(between(-0.2, 1.2) * (extent / step)) * step : at + between(-0.2, 1.2) * extent
			const [x0, x1, y0, y1] = [edge(x, wide), edge(x, wide), edge(y, tall), edge(y, tall)]
			const rect: Rect = [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)]
			const visited: string[] = []

			forEachCoveredPixel(ctm, width, height, rect, (column, row) => {
				visited.push(`${String(column)},${String(row)}`)

				return true
			})

			expect(visited).toEqual(outlined(ctm, width, height, rect))
			covered += visited.length

			if (visited.length > 1) {
				let calls = 0

				forEachCoveredPixel(ctm, width, height, rect, () => ++calls < 2)
				expect(calls).toBe(2)
			}
		}

		expect(covered).toBeGreaterThan(10_000)

		// A 300 dpi A4 scan under a mark over all of it: building every pixel's outline took over 2 s.
		const start = cpuMs()
		let count = 0

		forEachCoveredPixel([595, 0, 0, 842, 0, 0], 2480, 3508, [0, 0, 595, 842], () => ++count > 0)
		expect(count).toBe(2480 * 3508)
		expect(cpuMs() - start).toBeLessThan(budget(500))
	})
})

describe("covered words", () => {
	it("takes the words of covered runs, trimmed of edge punctuation, long enough to mean something", () => {
		const text = "Pay Mallory, (1,000,000) now."
		const covered = Array.from(text, (_, index) => index >= 4 && index < 28)

		expect(coveredWords(text, covered)).toEqual(["Mallory", "1,000,000"])
		expect(coveredWords("été rose", [true, true, true, true, true, true, true, true])).toEqual(["rose"])
	})

	it("covers a mark with its letter, so the word is still found whole in a tag", () => {
		// A nonspacing mark is drawn without a width, so its own box never lies under a mark.
		for (const word of ["สมบัติ", "राजगुरु", "abc𞤀\u{1e944}"]) {
			const text = `a ${word} b`
			const covered = Array.from(text, (_, index) => {
				const at = index - (text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) < 0xe000 ? 1 : 0)

				return index >= 2 && index < 2 + word.length && !/\p{Mn}/u.test(String.fromCodePoint(text.codePointAt(at) ?? 0))
			})
			const words = coveredWords(text, covered)

			expect(words).toEqual([word])
			expect(matchedTerm(`Seal of ${word}.`, hiddenTerms(words))?.text).toBe(word)
		}

		// A mark whose letter is not covered is no part of a covered word.
		expect(coveredWords("e\u0301 rose", [false, false, false, true, true, true, true])).toEqual(["rose"])
	})

	it("keeps the longest words as whole-word, case-sensitive terms up to the limit", () => {
		const words = Array.from({ length: 1200 }, (_, index) => "w".repeat(4 + (index % 50)) + String(index))
		const terms = hiddenTerms([...words, words[0] ?? ""])

		expect(terms).toHaveLength(1000)
		expect(terms.every(term => term.matchCase && term.wholeWord)).toBe(true)
		expect(terms[0]?.text.length).toBeGreaterThanOrEqual(terms.at(-1)?.text.length ?? 0)
	})
})
