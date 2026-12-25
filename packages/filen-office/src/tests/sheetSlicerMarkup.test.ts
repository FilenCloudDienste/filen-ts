import { describe, expect, it } from "vitest"
import type { SheetSlicer, SheetTimeline } from "../core/xlsx/slicers/feature"
import { PRINT_LABELS } from "../react/sheet/print/printLayout"
import { slicerMarkup, timelineMarkup } from "../react/sheet/print/slicerMarkup"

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

describe("printed slicer headers", () => {
	it("keep their bar without a caption, as the view does", () => {
		const slicer: SheetSlicer = {
			name: "Region",
			caption: "Region",
			showCaption: false,
			columns: 1,
			buttonHeight: 241_300,
			style: "SlicerStyleDark1",
			look: { color: 0x4472c4, dark: true },
			items: [],
			more: false,
			filtered: false,
			refusal: null
		}

		expect(slicerMarkup(slicer, 200, 100, (_font, text) => text.length * 7)).toBe(
			'<g style="font:11pt Calibri, Carlito, sans-serif"><rect x="0.5" y="0.5" width="199" height="99" fill="#ffffff" stroke="#c8c8c8"/>' +
				'<rect x="0" y="0" width="200" height="24" fill="#4472c4"/><text x="7" y="17" fill="#ffffff" font-weight="bold"></text></g>'
		)
	})
})

describe("printed timelines", () => {
	const TIMELINE: SheetTimeline = {
		name: "Date",
		caption: "Date",
		level: 1,
		showHeader: true,
		showSelectionLabel: true,
		showTimeLevel: true,
		style: "TimeSlicerStyleDark1",
		look: { color: 0x4472c4, dark: true },
		date1904: false,
		// 2020-01-01 to 2020-12-31.
		bounds: { start: 43_831, end: 44_196 },
		selection: null,
		refusal: null
	}
	const measure = (_font: string, text: string): number => text.length * 7
	const BAR = '<rect x="0" y="0" width="200" height="24" fill="#4472c4"/>'

	it("have no header bar or caption when their header is off, their periods at the top", () => {
		const shown = timelineMarkup(TIMELINE, 200, 100, PRINT_LABELS, measure)
		const off = timelineMarkup({ ...TIMELINE, showHeader: false }, 200, 100, PRINT_LABELS, measure)

		expect(shown).toContain(BAR)
		expect(shown).toContain('y="46" fill="#595959" text-anchor="middle">Q1</text>')
		expect(off).not.toContain(BAR)
		expect(off).not.toContain(">Date</text>")
		expect(off).toContain('y="22" fill="#595959" text-anchor="middle">Q1</text>')
	})

	it("keep their header without dates, as the view does", () => {
		const undated = timelineMarkup({ ...TIMELINE, showHeader: false, bounds: null }, 200, 100, PRINT_LABELS, measure)

		expect(undated).toContain(BAR)
		expect(undated).toContain(">Date</text>")
	})

	it("draw a label too long for its cell smaller, whole", () => {
		const labels = { ...PRINT_LABELS, quarter: "{quarter}. negyed\u00e9v" }
		const markup = timelineMarkup(TIMELINE, 200, 100, labels, measure)
		const size = Number(/font-size="([\d.]+)pt" text-anchor="middle">4\. negyed\u00e9v</u.exec(markup)?.[1])

		expect((labels.quarter.replace("{quarter}", "4").length * 7 * size) / 11).toBeLessThanOrEqual(42)
		expect(size).toBeGreaterThan(5)
	})
})
