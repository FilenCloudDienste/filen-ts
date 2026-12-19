import { describe, expect, it } from "vitest"
import { Region, type DocumentLayout } from "@filen/office/core/docx"
import { FRAGMENT_FLOATS, FRAGMENT_INTS, LINE_FLOATS, LINE_INTS, LineInt } from "../core/text/index"
import { buildDocx } from "./docxSynthetic"
import { layOut } from "./layoutFixtures"

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

// 10 pt text with a 5 pt phonetic guide raised 9 pt, as Word writes one (Home > Phonetic Guide).
function ruby(
	base: string,
	guide: string,
	properties = '<w:rubyAlign w:val="center"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>'
): string {
	return `<w:r><w:ruby><w:rubyPr>${properties}<w:hpsBaseText w:val="20"/><w:lid w:val="ja-JP"/></w:rubyPr><w:rt><w:r><w:rPr><w:sz w:val="10"/></w:rPr><w:t>${guide}</w:t></w:r></w:rt><w:rubyBase><w:r><w:t>${base}</w:t></w:r></w:rubyBase></w:ruby></w:r>`
}

function run(text: string): string {
	return `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`
}

interface Line {
	readonly text: string
	readonly top: number
	readonly height: number
	readonly baseline: number
	readonly x: number
	readonly width: number
	readonly region: number
	// Fragments: text, x, width.
	readonly fragments: readonly { text: string; x: number; width: number }[]
}

function linesOf(layout: DocumentLayout): Line[] {
	const page = layout.pages[0]

	if (page === undefined) throw new Error("a page is laid out")

	const text = page.text
	const out: Line[] = []

	for (let line = 0; line < text.lineCount; line++) {
		const f = line * LINE_FLOATS
		const i = line * LINE_INTS
		const source = text.lineInts[i + LineInt.SOURCE] ?? 0
		const sourceText = page.sourceTexts[source] ?? ""
		const first = text.lineInts[i + LineInt.FIRST_FRAGMENT] ?? 0
		const count = text.lineInts[i + LineInt.FRAGMENT_COUNT] ?? 0
		const fragments = []

		for (let k = first; k < first + count; k++) {
			fragments.push({
				text: sourceText.slice(text.fragmentInts[k * FRAGMENT_INTS] ?? 0, text.fragmentInts[k * FRAGMENT_INTS + 1] ?? 0),
				x: text.fragmentFloats[k * FRAGMENT_FLOATS] ?? 0,
				width: text.fragmentFloats[k * FRAGMENT_FLOATS + 1] ?? 0
			})
		}

		out.push({
			text: sourceText.slice(text.lineInts[i + LineInt.TEXT_START] ?? 0, text.lineInts[i + LineInt.TEXT_END] ?? 0),
			top: text.lineFloats[f] ?? 0,
			height: text.lineFloats[f + 1] ?? 0,
			baseline: text.lineFloats[f + 2] ?? 0,
			x: text.lineFloats[f + 3] ?? 0,
			width: text.lineFloats[f + 4] ?? 0,
			region: page.sourceRegion(source),
			fragments
		})
	}

	return out
}

async function layoutOf(paragraphs: string): Promise<Line[]> {
	return linesOf(await layOut(buildDocx({ body: `${paragraphs}${SECTION}` })))
}

function fragmentOf(line: Line | undefined, text: string): { x: number; width: number } {
	const fragment = line?.fragments.find(candidate => candidate.text === text)

	if (fragment === undefined) throw new Error(`"${text}" is a fragment of its own`)

	return fragment
}

describe("docx ruby (phonetic guides)", () => {
	it("draws the annotation over its base text and makes the line room for it", async () => {
		const [plain] = await layoutOf(`<w:p>${run("AB XYZW CD")}</w:p>`)
		const lines = await layoutOf(`<w:p>${run("AB ")}${ruby("XYZW", "abc")}${run(" CD")}</w:p>`)
		const body = lines.filter(line => line.region === Region.BODY)
		const guides = lines.filter(line => line.region === Region.GENERATED)

		expect(body.map(line => line.text)).toEqual(["AB XYZW CD"])
		expect(guides.map(line => line.text)).toEqual(["abc"])

		const [line] = body
		const [guide] = guides
		const base = fragmentOf(line, "XYZW")

		if (line === undefined || guide === undefined || plain === undefined) throw new Error("both lines are laid out")

		// 9 pt (12 px) between the baselines, the line taller than the same text without the guide.
		expect(line.baseline - guide.baseline).toBeCloseTo(12, 3)
		expect(line.height).toBeGreaterThan(plain.height)
		expect(guide.top).toBeGreaterThanOrEqual(line.top - 0.01)
		// Centred over the base.
		expect(guide.x + guide.width / 2).toBeCloseTo(base.x + base.width / 2, 3)
		expect(guide.width).toBeLessThan(base.width)
	})

	it("spreads a base narrower than its annotation, and aligns as w:rubyAlign says", async () => {
		const wide = await layoutOf(`<w:p>${run("A ")}${ruby("X", "abcdefghijkl")}${run(" B")}</w:p>`)
		const guide = wide.find(line => line.region === Region.GENERATED)
		const base = fragmentOf(
			wide.find(line => line.region === Region.BODY),
			"X"
		)

		if (guide === undefined) throw new Error("the guide is laid out")

		expect(base.width).toBeCloseTo(guide.width, 3)

		const left = await layoutOf(
			`<w:p>${run("A ")}${ruby("XYZW", "ab", '<w:rubyAlign w:val="left"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const leftGuide = left.find(line => line.region === Region.GENERATED)

		expect(leftGuide?.x).toBeCloseTo(
			fragmentOf(
				left.find(line => line.region === Region.BODY),
				"XYZW"
			).x,
			3
		)

		const spread = await layoutOf(
			`<w:p>${ruby("XYZWXYZW", "ab", '<w:rubyAlign w:val="distributeLetter"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const spreadGuide = spread.find(line => line.region === Region.GENERATED)
		const spreadBase = fragmentOf(
			spread.find(line => line.region === Region.BODY),
			"XYZWXYZW"
		)

		expect(spreadGuide?.x).toBeCloseTo(spreadBase.x, 3)
		expect(spreadGuide?.width).toBeGreaterThan(spreadBase.width - 1)
	})

	it("spreads a base per grapheme cluster, as letter spacing applies", async () => {
		// A supplementary-plane ideograph and one with an ideographic variation selector: one cluster each.
		for (const character of ["\u{20B9F}", "\u845B\u{E0100}"]) {
			const lines = await layoutOf(`<w:p>${run("A ")}${ruby(character, "abcdefghijkl")}${run(" B")}</w:p>`)
			const guide = lines.find(line => line.region === Region.GENERATED)
			const base = fragmentOf(
				lines.find(line => line.region === Region.BODY),
				character
			)

			if (guide === undefined) throw new Error("the guide is laid out")

			expect(base.width).toBeCloseTo(guide.width, 3)
		}

		// A distributed guide of supplementary-plane characters spans its base.
		const spread = await layoutOf(
			`<w:p>${ruby("XYZWXYZWXYZW", "\u{20B9F}\u{20B9F}", '<w:rubyAlign w:val="distributeLetter"/><w:hps w:val="10"/><w:hpsRaise w:val="18"/>')}</w:p>`
		)
		const spreadGuide = spread.find(line => line.region === Region.GENERATED)
		const spreadBase = fragmentOf(
			spread.find(line => line.region === Region.BODY),
			"XYZWXYZWXYZW"
		)
		const last = spreadGuide?.fragments.at(-1)

		if (spreadGuide === undefined || last === undefined) throw new Error("the guide is laid out")

		expect(spreadGuide.x).toBeCloseTo(spreadBase.x, 3)
		expect(spreadGuide.width).toBeCloseTo(last.x + last.width - spreadGuide.x, 3)
		expect(spreadGuide.x + spreadGuide.width).toBeCloseTo(spreadBase.x + spreadBase.width, 3)
		expect(spreadGuide.text).toBe("\u{20B9F}\u{20B9F}")
	})

	it("draws each guide of a paragraph of many over its own base, on every line", async () => {
		const count = 60
		const body = Array.from({ length: count }, (_, k) => `${run("word word ")}${ruby(`B${k}x`, `g${k}`)}`).join("")
		const lines = await layoutOf(`<w:p>${body}</w:p>`)
		const bodyLines = lines.filter(line => line.region === Region.BODY)
		const guides = lines.filter(line => line.region === Region.GENERATED)

		expect(bodyLines.length).toBeGreaterThan(3)
		expect(guides.map(line => line.text)).toEqual(Array.from({ length: count }, (_, k) => `g${k}`))

		for (let k = 0; k < count; k++) {
			const owner = bodyLines.find(line => line.fragments.some(fragment => fragment.text === `B${k}x`))
			const base = fragmentOf(owner, `B${k}x`)
			const guide = guides[k]

			if (owner === undefined || guide === undefined) throw new Error("each ruby is laid out")

			expect(guide.x + guide.width / 2).toBeCloseTo(base.x + base.width / 2, 3)
			expect(owner.baseline - guide.baseline).toBeCloseTo(12, 3)
		}
	})

	it("keeps a ruby's base on one line", async () => {
		// Ideographs break between any two: without the ruby the base would wrap after its first characters.
		const base = "漢字漢字漢字漢字"

		for (let words = 20; words < 40; words++) {
			const plain = (await layoutOf(`<w:p>${run("word ".repeat(words))}${run(base)}</w:p>`)).map(line => line.text)

			if (plain.some(text => text.includes(base))) continue

			const lines = await layoutOf(`<w:p>${run("word ".repeat(words))}${ruby(base, "かんじかんじ")}</w:p>`)
			const body = lines.filter(line => line.region === Region.BODY)

			expect(body.map(line => line.text)).toContainEqual(base)
			expect(lines.filter(line => line.region === Region.GENERATED).map(line => line.text)).toEqual(["かんじかんじ"])

			return
		}

		throw new Error("no filler wraps the base")
	})

	it("lays out a ruby without an annotation as its base text alone", async () => {
		const lines = await layoutOf(`<w:p>${run("A ")}${ruby("XYZW", "")}</w:p>`)

		expect(lines.map(line => line.text)).toEqual(["A XYZW"])
		expect(lines.some(line => line.region === Region.GENERATED)).toBe(false)
	})
})
