import { describe, expect, it } from "vitest"
import { matchBox } from "../react/docx/find"
import { scrollSideways } from "../react/docx/scrollSideways"
import type { DocxPageData } from "../dom/docx/protocol"

// Finding the scroll position that shows a caret or a match on a page wider than its view.

describe("scrollSideways", () => {
	const CONTENT = 2000
	const at = (scrollLeft: number, clientWidth = 600) => ({ scrollLeft, clientWidth })

	it("stays while everything fits, without a laid out view, and while the range is in view", () => {
		expect(scrollSideways(at(0, 2000), CONTENT, 0, 1900, 1900)).toBe(0)
		expect(scrollSideways(at(0, 0), CONTENT, 0, 1900, 1900)).toBe(0)
		expect(scrollSideways(at(300), CONTENT, 0, 300, 899)).toBe(300)
	})

	it("scrolls just far enough either way, a margin kept, within the content", () => {
		expect(scrollSideways(at(0), CONTENT, 0, 900, 900)).toBe(900 - 600 + 40)
		expect(scrollSideways(at(1400), CONTENT, 0, 900, 900)).toBe(900 - 40)
		expect(scrollSideways(at(0), CONTENT, 0, 1990, 1990)).toBe(1400)
		// A narrow view: the margin is a quarter of it.
		expect(scrollSideways(at(0, 80), CONTENT, 0, 900, 900)).toBe(900 - 80 + 20)
	})

	it("goes back to the page's left edge where the range is in view from there", () => {
		expect(scrollSideways(at(1000), CONTENT, 0, 120, 120)).toBe(0)
		expect(scrollSideways(at(1400), CONTENT, 400, 500, 520)).toBe(400)
		expect(scrollSideways(at(1000), CONTENT, 400, 380, 380)).toBe(340)
	})

	it("shows the start of a range wider than the view", () => {
		expect(scrollSideways(at(0), CONTENT, 0, 700, 1500)).toBe(700 - 40)
		expect(scrollSideways(at(0), CONTENT, 0, 1500, 700)).toBe(1500 - 600 + 40)
	})
})

describe("matchBox", () => {
	// One line of "abc def ghi" at (100, 50), 20 high: "abc " and "def ghi", 10 px a character.
	const page = (flags: number, level: number, more: Partial<DocxPageData> = {}): DocxPageData => ({
		index: 0,
		number: 1,
		numberText: "1",
		section: 0,
		width: 816,
		height: 1056,
		lineCount: 1,
		fragmentCount: 2,
		decorationCount: 0,
		lineFloats: Float32Array.from([50, 20, 66, 100, 110]),
		lineInts: Int32Array.from([0, 2, 0, 11, flags, 0, 0]),
		fragmentFloats: Float32Array.from(level === 1 ? [170, 40, 0, 0, 100, 70, 0, 0] : [100, 40, 0, 0, 140, 70, 0, 0]),
		fragmentInts: Int32Array.from([0, 4, 0, level << 8, 0, 4, 11, 0, level << 8, 0]),
		decorationFloats: new Float32Array(0),
		decorationInts: new Int32Array(0),
		graphicCount: 0,
		graphicFloats: new Float32Array(0),
		graphicInts: new Int32Array(0),
		objectCount: 0,
		objectFloats: new Float32Array(0),
		objectInts: new Int32Array(0),
		objectKinds: new Uint8Array(0),
		sourceCount: 1,
		sourceInts: Int32Array.from([0, 0, 0, 0]),
		sourceTexts: ["abc def ghi"],
		linkCount: 0,
		linkInts: new Int32Array(0),
		...more
	})
	const match = (start: number, end: number) => ({ page: 0, source: 0, start, end })

	it("places a match inside a run and over several", () => {
		expect(matchBox(page(1, 0), match(8, 11))).toEqual({ top: 50, from: 180, to: 210 })
		expect(matchBox(page(1, 0), match(2, 7))).toEqual({ top: 50, from: 120, to: 170 })
		expect(matchBox(page(1, 0), match(11, 14))).toBeUndefined()
	})

	it("starts at the right in right to left text", () => {
		expect(matchBox(page(1 | 128, 1), match(8, 11))).toEqual({ top: 50, from: 130, to: 100 })
	})

	it("places text turned sideways where the page shows it", () => {
		// A box at (300, 200), 80 wide and 400 high, its text read top to bottom: 50 down its lines is 50 from its right.
		const turned = page(1, 0, {
			turnCount: 1,
			turnFloats: Float32Array.from([300, 200, 80, 400, 1, 0, 0, 1, 0, 0]),
			turnInts: Int32Array.from([90, 0, 1, 0, 0, 0, 0, -1, 0]),
			lineFloats: Float32Array.from([210, 20, 226, 300, 110]),
			fragmentFloats: Float32Array.from([300, 40, 0, 0, 340, 70, 0, 0])
		})

		expect(matchBox(turned, match(8, 11))).toEqual({ top: 280, from: 350, to: 370 })
	})
})
