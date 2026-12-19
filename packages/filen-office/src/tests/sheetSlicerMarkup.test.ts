import { describe, expect, it } from "vitest"
import type { SheetSlicer } from "../core/xlsx/slicers/feature"
import { slicerMarkup } from "../react/sheet/print/slicerMarkup"

// A printed slicer cuts a label to its button by halving the cut, not one character at a time.

describe("printed slicer labels", () => {
	it("measures a long label a logarithmic number of times and keeps the longest prefix that fits", () => {
		const label = "x".repeat(100_000)
		const slicer: SheetSlicer = {
			name: "Region",
			caption: "Region",
			showCaption: false,
			columns: 1,
			buttonHeight: 241_300,
			style: "SlicerStyleLight1",
			look: { color: 0x4472c4, dark: false },
			items: [{ key: "x", label, selected: true, data: true }],
			more: false,
			filtered: false,
			refusal: null
		}
		let calls = 0
		// 7 px a character.
		const measure = (_font: string, text: string): number => {
			calls++

			return text.length * 7
		}
		const markup = slicerMarkup(slicer, 200, 100, measure)
		// The button's text room: 200 less the padding (2 × 7) and the inset (8): 178 px, 25 characters with the ellipsis.
		const shown = /<text[^>]*text-anchor="middle">([^<]*)<\/text>/.exec(markup)?.[1] ?? ""

		expect(shown).toBe(`${"x".repeat(24)}…`)
		expect(calls).toBeLessThan(40)
	})

	it("never cuts a label inside a surrogate pair", () => {
		const slicer: SheetSlicer = {
			name: "Region",
			caption: "Region",
			showCaption: false,
			columns: 1,
			buttonHeight: 241_300,
			style: "SlicerStyleLight1",
			look: { color: 0x4472c4, dark: false },
			items: [{ key: "x", label: "\u{1F600}".repeat(50), selected: true, data: true }],
			more: false,
			filtered: false,
			refusal: null
		}
		// 7 px a code unit: 185 px of room holds 25 units and the ellipsis, an odd count that would split a pair.
		const markup = slicerMarkup(slicer, 207, 100, (_font, text) => text.length * 7)
		const shown = /<text[^>]*text-anchor="middle">([^<]*)<\/text>/.exec(markup)?.[1] ?? ""

		expect(shown).toBe(`${"\u{1F600}".repeat(12)}…`)
	})
})
