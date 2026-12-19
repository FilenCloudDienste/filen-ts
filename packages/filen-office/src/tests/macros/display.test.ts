import { describe, expect, it } from "vitest"
import { sanitizeDisplay } from "../../core/macros/display"
import { MACRO_DISPLAY_CAPS, type MacroDisplayField } from "../../core/macros/limits"
import { NO_MACRO_FACTS, hasMacros } from "../../core/macros/types"

const BIDI = ["\u202a", "\u202b", "\u202c", "\u202d", "\u202e", "\u2066", "\u2067", "\u2068", "\u2069", "\u200e", "\u200f", "\u061c"]
const FIELDS = Object.keys(MACRO_DISPLAY_CAPS) as MacroDisplayField[]
// U+1F600, two code units.
const SMILE = "\u{1f600}"

describe("sanitizeDisplay", () => {
	it("keeps ordinary text, including non-Latin scripts and joiners", () => {
		expect(sanitizeDisplay("Module1", "name")).toBe("Module1")
		expect(sanitizeDisplay("Übersicht_日本語", "name")).toBe("Übersicht_日本語")
		expect(sanitizeDisplay("مرحبا", "name")).toBe("مرحبا")
		expect(sanitizeDisplay("\u{1f469}\u200d\u{1f4bb}", "name")).toBe("\u{1f469}\u200d\u{1f4bb}")
	})

	it("strips every bidi control in every field", () => {
		for (const field of FIELDS) {
			for (const control of BIDI) expect(sanitizeDisplay(`a${control}b${control}`, field)).toBe("ab")
		}

		// The classic file-name spoof: "invoice<RLO>fdp.exe" would read "invoiceexe.pdf".
		expect(sanitizeDisplay("invoice\u202efdp.exe", "fileName")).toBe("invoicefdp.exe")
		expect(sanitizeDisplay("Microsoft\u2067 Corporation\u2069", "certificateName")).toBe("Microsoft Corporation")
	})

	it("strips C0, C1 and DEL controls, including NUL", () => {
		let controls = ""

		for (let code = 0; code < 0x20; code++) if (code !== 0x09 && code !== 0x0a && code !== 0x0d) controls += String.fromCharCode(code)

		for (let code = 0x7f; code <= 0x9f; code++) if (code !== 0x85) controls += String.fromCharCode(code)

		for (const field of FIELDS) expect(sanitizeDisplay(`x${controls}y`, field)).toBe("xy")

		expect(sanitizeDisplay("Mod\u0000ule", "name")).toBe("Module")
		expect(sanitizeDisplay("\u001b[31mred", "status")).toBe("[31mred")
	})

	it("keeps line breaks only in a dialog body", () => {
		const text = "one\r\ntwo\rthree\nfour\u0085five\u2028six\u2029seven"

		expect(sanitizeDisplay(text, "dialogBody")).toBe("one\ntwo\nthree\nfour\nfive\nsix\nseven")
		expect(sanitizeDisplay(text, "dialogTitle")).toBe("one two three four five six seven")
		expect(sanitizeDisplay(text, "status")).toBe("one two three four five six seven")
		expect(sanitizeDisplay(text, "name")).toBe("one two three four five six seven")
	})

	it("turns tabs into spaces", () => {
		expect(sanitizeDisplay("a\tb", "dialogBody")).toBe("a b")
		expect(sanitizeDisplay("a\tb", "name")).toBe("a b")
	})

	it("replaces lone surrogates", () => {
		expect(sanitizeDisplay("a\ud800b", "name")).toBe("a\ufffdb")
		expect(sanitizeDisplay("a\udc00b", "name")).toBe("a\ufffdb")
		expect(sanitizeDisplay("a\ud800", "name")).toBe("a\ufffd")
		expect(sanitizeDisplay(`${SMILE}\udc00`, "name")).toBe(`${SMILE}\ufffd`)
	})

	it("caps every field at its length", () => {
		for (const field of FIELDS) {
			const cap = MACRO_DISPLAY_CAPS[field]

			expect(sanitizeDisplay("x".repeat(cap), field)).toBe("x".repeat(cap))

			const long = sanitizeDisplay("x".repeat(cap + 1), field)

			expect(long).toHaveLength(cap)
			expect(long.endsWith("\u2026")).toBe(true)
			expect(sanitizeDisplay("x".repeat(1_000_000), field)).toBe(long)
		}

		expect(sanitizeDisplay("n".repeat(65), "name")).toBe(`${"n".repeat(63)}\u2026`)
	})

	it("does not count removed characters toward the cap", () => {
		const cap = MACRO_DISPLAY_CAPS.name
		const padded = "\u202e\u0000".repeat(10_000) + "y".repeat(cap)

		expect(sanitizeDisplay(padded, "name")).toBe("y".repeat(cap))
	})

	it("never splits a surrogate pair when truncating", () => {
		const cap = MACRO_DISPLAY_CAPS.name

		for (let lead = 0; lead < 4; lead++) {
			const text = "a".repeat(lead) + SMILE.repeat(cap)
			const out = sanitizeDisplay(text, "name")

			expect(out.length).toBeLessThanOrEqual(cap)
			expect(out.endsWith("\u2026")).toBe(true)

			const body = out.slice(0, -1)

			expect(body).toBe("a".repeat(lead) + SMILE.repeat((body.length - lead) / 2))

			for (let k = 0; k < out.length; k++) {
				const code = out.charCodeAt(k)

				if (code >= 0xd800 && code <= 0xdbff) {
					const next = out.charCodeAt(k + 1)

					expect(next >= 0xdc00 && next <= 0xdfff).toBe(true)

					k++
				} else {
					expect(code >= 0xdc00 && code <= 0xdfff).toBe(false)
				}
			}
		}
	})

	it("treats a CRLF as one break for the cap", () => {
		const cap = MACRO_DISPLAY_CAPS.dialogBody
		const text = "\r\n".repeat(cap)

		expect(sanitizeDisplay(text, "dialogBody")).toBe("\n".repeat(cap))
	})

	it("returns an empty string for text that is only controls", () => {
		expect(sanitizeDisplay("\u202e\u0000\u200f", "name")).toBe("")
		expect(sanitizeDisplay("", "dialogBody")).toBe("")
	})
})

describe("macro facts", () => {
	it("reports any kind of macro", () => {
		expect(hasMacros(NO_MACRO_FACTS)).toBe(false)
		expect(Object.isFrozen(NO_MACRO_FACTS)).toBe(true)

		for (const key of ["vba", "basic", "scripts", "xlm"] as const) expect(hasMacros({ ...NO_MACRO_FACTS, [key]: true })).toBe(true)
	})
})
