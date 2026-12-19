import { describe, expect, it } from "vitest"
import { Region } from "@filen/office/core/docx"
import {
	Alignment,
	FRAGMENT_FLOATS,
	FRAGMENT_INTS,
	HitTester,
	LINE_INTS,
	LineInt,
	kashidaCount,
	kashidaPositions,
	kashidaTatweels
} from "../core/text/index"
import { buildDocx } from "./docxSynthetic"
import { layOut as layOutDocx } from "./layoutFixtures"
import { harness, layOut, texts } from "./textFixtures"

// كتب: kaf, teh, beh, all dual-joining.
const KTB = "كتب"

describe("kashida positions", () => {
	it("takes each word's last gap between joined letters", () => {
		// The gap before beh.
		expect(kashidaPositions(KTB, 0, 3)).toEqual([2])
		// الله: alef joins nothing after it; the gap before the final heh.
		expect(kashidaPositions("الله", 0, 4)).toEqual([3])
		// One per word, marks skipped: كَتَبَ كتب.
		expect(kashidaPositions(`كَتَبَ ${KTB}`, 0, 10)).toEqual([4, 9])
		// Before a right-joining letter that ends the word: سلام (the gap before mim, after alef none).
		expect(kashidaPositions("سلام", 0, 4)).toEqual([1])
	})

	it("never splits a lam-alef ligature or lengthens what does not join", () => {
		// لا: lam-alef only.
		expect(kashidaPositions("لا", 0, 2)).toEqual([])
		// دار: dal and alef join nothing after them.
		expect(kashidaPositions("دار", 0, 3)).toEqual([])
		expect(kashidaPositions("Latin text", 0, 10)).toEqual([])
		// A non-joiner breaks the join.
		expect(kashidaPositions("ك‌ت", 0, 3)).toEqual([])
	})

	it("counts the positions before an offset, words judged whole", () => {
		const text = `${KTB} ${KTB}`

		expect(kashidaCount(text, 0, text.length)).toBe(2)
		// The first word's position (2) is before 3; a prefix cut inside the word keeps the word's own position.
		expect(kashidaCount(text, 0, text.length, 3)).toBe(1)
		expect(kashidaCount(text, 0, text.length, 2)).toBe(0)
		expect(kashidaCount(text, 0, text.length, 7)).toBe(2)
	})
})

describe("kashida and Thai justification", () => {
	const words = `${KTB} ${KTB} ${KTB}`

	it("lengthens words by whole tatweels, the rest widening the spaces", () => {
		const h = harness()
		// 10 px per letter, 5 px per space: "كتب كتب " is 65 px of 90, so 25 px are free over two positions of
		// 10 px tatweels: one tatweel each, 5 px over the one space.
		const view = layOut(h, b => b.append(words, h.base), { alignment: Alignment.KASHIDA, width: 90, rtl: true }, { rtl: true })
		const both = layOut(h, b => b.append(words, h.base), { alignment: Alignment.BOTH, width: 90, rtl: true }, { rtl: true })

		expect(texts(view)).toEqual([`${KTB} ${KTB} `, KTB])
		expect(texts(both)).toEqual(texts(view))
		expect(view[0]?.width).toBe(90)
		expect(view[0]?.fragments.map(fragment => [fragment.aux, fragment.wordSpacing])).toEqual([[1, 5]])
		expect(both[0]?.fragments.map(fragment => [fragment.aux, fragment.wordSpacing])).toEqual([[0, 25]])
		// The last line is not justified.
		expect(view[1]?.fragments.map(fragment => fragment.aux)).toEqual([0])
	})

	it("gives the first positions one tatweel more where a whole one is left over", () => {
		const h = harness()
		const four = `${KTB} ${KTB} ${KTB} ${KTB}`
		// "كتب كتب كتب " is 100 px of 110: one tatweel for the first of three positions, nothing for the spaces.
		const view = layOut(h, b => b.append(four, h.base), { alignment: Alignment.KASHIDA, width: 110, rtl: true }, { rtl: true })

		expect(texts(view)).toEqual([`${KTB} ${KTB} ${KTB} `, KTB])
		expect(view[0]?.width).toBe(110)
		expect(
			view[0]?.fragments.map(fragment => [kashidaTatweels(fragment.aux, 0), kashidaTatweels(fragment.aux, 1), fragment.wordSpacing])
		).toEqual([[1, 0, 0]])

		const tester = new HitTester(h.styles)

		expect(tester.xAtOffset(h.out, 0, four, 3)).toBeCloseTo(70, 3)
		expect(tester.xAtOffset(h.out, 0, four, 7)).toBeCloseTo(35, 3)
	})

	it("widens the spaces alone where no tatweel fits or the text has no position", () => {
		const h = harness()
		// 5 px free: less than a tatweel at each of the two positions.
		const tight = layOut(h, b => b.append(words, h.base), { alignment: Alignment.KASHIDA, width: 70, rtl: true }, { rtl: true })

		expect(tight[0]?.fragments.map(fragment => [fragment.aux, fragment.wordSpacing])).toEqual([[0, 5]])

		const latin = layOut(h, b => b.append("aaa aa aaa aaaa", h.base), { alignment: Alignment.KASHIDA })

		expect(latin[0]?.fragments[0]?.wordSpacing).toBe(5)
		expect(latin[0]?.fragments[0]?.aux).toBe(0)
	})

	it("places the caret past the tatweels drawn before it", () => {
		const h = harness()

		layOut(h, b => b.append(words, h.base), { alignment: Alignment.KASHIDA, width: 90, rtl: true }, { rtl: true })

		const tester = new HitTester(h.styles)
		const at = (offset: number): number => tester.xAtOffset(h.out, 0, words, offset)

		// Right to left from x 90: the first word with its tatweel is 40 px, the space with its extra 10 px.
		expect(at(0)).toBeCloseTo(90, 3)
		expect(at(3)).toBeCloseTo(50, 3)
		expect(at(4)).toBeCloseTo(40, 3)
		expect(tester.offsetAtX(h.out, 0, words, 51)).toBe(3)
	})

	it("spreads Thai over its characters on every line but the last", () => {
		const h = harness()
		// กขค...: 10 px each, no spaces.
		const thai = "กขคงจฉชซฌญฎฏ"
		const view = layOut(h, b => b.append(thai, h.base), { alignment: Alignment.THAI_DISTRIBUTE, width: 95 })
		const distribute = layOut(h, b => b.append(thai, h.base), { alignment: Alignment.DISTRIBUTE, width: 95 })

		expect(view.length).toBeGreaterThan(1)
		expect(view[0]?.width).toBeCloseTo(95, 3)
		expect(view[0]?.fragments[0]?.letterSpacing).toBeGreaterThan(0)
		expect(view.at(-1)?.fragments[0]?.letterSpacing).toBe(0)
		expect(distribute.at(-1)?.fragments[0]?.letterSpacing).toBeGreaterThan(0)
	})
})

describe("docx kashida and Thai alignments", () => {
	const fragmentsOf = async (jc: string, body: string): Promise<{ aux: number; letterSpacing: number }[][]> => {
		const layout = await layOutDocx(
			buildDocx({
				body: `<w:p><w:pPr><w:bidi/><w:jc w:val="${jc}"/></w:pPr><w:r><w:rPr><w:rtl/></w:rPr><w:t xml:space="preserve">${body}</w:t></w:r></w:p><w:sectPr><w:pgSz w:w="6000" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`
			})
		)
		const page = layout.pages[0]

		if (page === undefined) throw new Error("a page is laid out")

		const text = page.text
		const out: { aux: number; letterSpacing: number }[][] = []

		for (let line = 0; line < text.lineCount; line++) {
			if (page.sourceRegion(text.lineInts[line * LINE_INTS + LineInt.SOURCE] ?? 0) !== Region.BODY) continue

			const first = text.lineInts[line * LINE_INTS + LineInt.FIRST_FRAGMENT] ?? 0
			const count = text.lineInts[line * LINE_INTS + LineInt.FRAGMENT_COUNT] ?? 0
			const fragments = []

			for (let k = first; k < first + count; k++) {
				fragments.push({
					aux: text.fragmentInts[k * FRAGMENT_INTS + 4] ?? 0,
					letterSpacing: text.fragmentFloats[k * FRAGMENT_FLOATS + 3] ?? 0
				})
			}

			out.push(fragments)
		}

		return out
	}

	it("lengthens Arabic words on every line but the last for each kashida value", async () => {
		// Words of 112 px in a 208 px column: one a line, nearly half of it left to fill.
		const arabic = Array.from({ length: 6 }, () => KTB.repeat(3)).join(" ")

		for (const jc of ["lowKashida", "mediumKashida", "highKashida"]) {
			const lines = await fragmentsOf(jc, arabic)

			expect(lines.length).toBeGreaterThan(2)
			expect(lines.slice(0, -1).every(line => line.some(fragment => fragment.aux > 0))).toBe(true)
			expect(lines.at(-1)?.every(fragment => fragment.aux === 0)).toBe(true)
		}

		const both = await fragmentsOf("both", arabic)

		expect(both.flat().every(fragment => fragment.aux === 0)).toBe(true)
	})

	it("spreads thaiDistribute text over its characters, the last line as it is", async () => {
		const lines = await fragmentsOf("thaiDistribute", "กขคง".repeat(30))

		expect(lines.length).toBeGreaterThan(1)
		expect(lines[0]?.some(fragment => fragment.letterSpacing > 0)).toBe(true)
		expect(lines.at(-1)?.every(fragment => fragment.letterSpacing === 0)).toBe(true)
	})
})
