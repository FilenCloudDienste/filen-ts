import { describe, expect, it } from "vitest"
import { symbolTable } from "@filen/shared/symbolFonts"

const FONTS = ["Symbol", "Wingdings", "Wingdings 2", "Wingdings 3", "Webdings"]

describe("symbolTable", () => {
	it("knows the symbol fonts by name, whatever its case", () => {
		expect(FONTS.map(font => symbolTable(` ${font.toUpperCase()} `)?.length)).toEqual(FONTS.map(() => 0xe0))
		expect(symbolTable("Segoe UI Symbol")).toBeUndefined()
	})

	// dom/docxSymbols.ts writes mapped characters into CSS strings.
	it("maps no other character onto one that ends or escapes a quoted string", () => {
		for (const font of FONTS) {
			const unsafe = (symbolTable(font) ?? []).filter(
				(mapped, index) => [0x22, 0x27, 0x5c].includes(mapped) && mapped !== index + 0x20
			)

			expect(unsafe, font).toEqual([])
		}
	})
})
