import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { symbolTable, symbolText, symbolToUnicode } from "../core/fonts/index"
import { decodeUtf8 } from "../core/xml/index"
import { buildDocx } from "./docxSynthetic"

// The bracket, brace and integral pieces of the Symbol font, which Adobe's mapping leaves in the private use area.
describe("Symbol font pieces", () => {
	const table = symbolTable("Symbol") ?? []

	it("shows the pieces as their Unicode characters", () => {
		expect(symbolText(table, "\uF0E6\uF0E7\uF0E8")).toBe("\u239B\u239C\u239D")
		expect(symbolText(table, "\u00BD\u00BE\u00F4\u00FE")).toBe("\u23D0\u23AF\u23AE\u23AD")
	})

	it("keeps the codes that show no character of their own, and every other mapping", () => {
		// The radical extender and the platform's logo.
		expect(symbolToUnicode(table, 0x60)).toBe(0)
		expect(symbolToUnicode(table, 0xf0)).toBe(0)
		expect(symbolText(table, "\uF061\uF0E5\uF0F3\uF0F5")).toBe("\u03B1\u2211\u2320\u2321")
	})

	it("keeps them in a plain text export", async () => {
		const sym = (char: string): string => `<w:r><w:sym w:font="Symbol" w:char="${char}"/></w:r>`
		const result = await convertText(
			buildDocx({ body: `<w:p>${["F061", "F0E6", "F0E7", "F0E8"].map(sym).join("")}</w:p>` }),
			"docx",
			"txt"
		)

		if (!result.ok) throw new Error(result.refusal.message)

		expect(decodeUtf8(result.bytes)).toContain("\u03B1\u239B\u239C\u239D")
	})
})
