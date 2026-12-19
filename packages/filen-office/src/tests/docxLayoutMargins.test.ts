import { describe, expect, it } from "vitest"
import { OBJECT_FLOATS, Region, type DocumentLayout } from "@filen/office/core/docx"
import { buildDocx, type SyntheticDocx } from "./docxSynthetic"
import { layOut, pageLines, type LineInfo } from "./layoutFixtures"

// Letter paper, 1 in margins (96 px), header and footer 0.5 in from the edges: a 624 px wide text area.
const MARGINS =
	'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
const WORDS = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua"

function p(text: string, pPr = ""): string {
	return `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

function words(count: number): string {
	const all = WORDS.split(" ")

	return Array.from({ length: count }, (_, k) => all[k % all.length]).join(" ")
}

async function layout(spec: SyntheticDocx & { section: string }): Promise<DocumentLayout> {
	return layOut(buildDocx({ ...spec, body: `${spec.body ?? ""}${spec.section}` }))
}

function numbers(result: DocumentLayout): LineInfo[] {
	return pageLines(result, 0).filter(line => line.region === Region.LINE_NUMBER)
}

function body(result: DocumentLayout): LineInfo[] {
	return pageLines(result, 0).filter(line => line.region === Region.BODY)
}

// A 1 x 1 in picture anchored at (x, y) EMU from `hFrom` / `vFrom`.
function anchor(wrap: string, hFrom: string, vFrom: string, x: number, y: number, cx = 914400, cy = 914400): string {
	return (
		'<w:r><w:drawing><wp:anchor behindDoc="0" allowOverlap="1" layoutInCell="1" relativeHeight="1" simplePos="0" locked="0"><wp:simplePos x="0" y="0"/>' +
		`<wp:positionH relativeFrom="${hFrom}"><wp:posOffset>${x}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="${vFrom}"><wp:posOffset>${y}</wp:posOffset></wp:positionV>` +
		`<wp:extent cx="${cx}" cy="${cy}"/>${wrap}<wp:docPr id="2" name="f"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"/></a:graphic></wp:anchor></w:drawing></w:r>`
	)
}

function objectY(result: DocumentLayout, index: number): number | undefined {
	const page = result.pages[0]

	return page === undefined || index >= page.objectCount ? undefined : page.objectFloats[index * OBJECT_FLOATS + 1]
}

describe("line numbers", () => {
	const numbered = (extra = ""): string => `<w:sectPr>${MARGINS}<w:lnNumType w:distance="360"/>${extra}</w:sectPr>`

	it("draws every number the same distance from the column's text margin, whatever the line's indent or alignment", async () => {
		const result = await layout({
			body:
				p("left") +
				p("centred", '<w:jc w:val="center"/>') +
				p("indented", '<w:ind w:left="1440"/>') +
				p("right", '<w:jc w:val="right"/>'),
			section: numbered()
		})
		const labels = numbers(result)

		expect(labels.map(line => line.text)).toEqual(["1", "2", "3", "4"])

		for (const label of labels) expect(label.x + label.width).toBeCloseTo(96 - 24, 1)
	})

	it("numbers the lines of each column beside that column", async () => {
		const result = await layout({
			body: Array.from({ length: 70 }, (_, k) => p(`line ${k + 1}`, '<w:jc w:val="center"/>')).join(""),
			section: numbered('<w:cols w:num="2" w:space="720"/>')
		})
		const labels = numbers(result)
		// Two columns of (624 - 48) / 2 = 288 px: the second starts at 96 + 336.
		const second = labels.filter(line => line.x > 300)

		expect(labels.filter(line => line.x + line.width < 96).length).toBeGreaterThan(0)
		expect(second.length).toBeGreaterThan(0)

		for (const label of second) expect(label.x + label.width).toBeCloseTo(96 + 336 - 24, 1)
	})

	it("draws them right of the text in a right-to-left section", async () => {
		const result = await layout({ body: p("one", "<w:bidi/>") + p("two"), section: numbered("<w:bidi/>") })

		for (const label of numbers(result)) expect(label.x).toBeCloseTo(96 + 624 + 24, 1)
	})

	it("leaves the lines of a paragraph with w:suppressLineNumbers unnumbered and uncounted", async () => {
		const result = await layout({
			body: p("one") + p(words(40), "<w:suppressLineNumbers/>") + p("three"),
			section: numbered()
		})
		const lines = body(result)
		const labels = numbers(result)

		expect(labels.map(line => line.text)).toEqual(["1", "2"])
		expect(labels[0]?.top).toBeCloseTo(lines[0]?.top ?? Number.NaN, 1)
		expect(labels[1]?.top).toBeCloseTo(lines.find(line => line.text === "three")?.top ?? Number.NaN, 1)
	})
})

describe("header and footer floats", () => {
	const section = (headers: string): string => `<w:sectPr>${headers}${MARGINS}</w:sectPr>`

	it("wraps the body's text around a wrapping float anchored in the header", async () => {
		// 1 in square at the left margin, 1 in from the page top: it covers the body's first 96 px.
		const header = `<w:p>${anchor('<wp:wrapSquare wrapText="bothSides"/>', "margin", "page", 0, 914400)}<w:r><w:t>head</w:t></w:r></w:p>`
		const result = await layout({
			body: p(words(200)),
			headers: { rId30: header },
			section: section('<w:headerReference w:type="default" r:id="rId30"/>')
		})
		const lines = body(result)

		expect(lines[0]?.x).toBeGreaterThanOrEqual(96 + 96)
		expect(lines.find(line => line.top >= 96 + 96)?.x).toBe(96)
	})

	it("wraps the body's text around a wrapping float anchored in the footer, where the footer ends up", async () => {
		// Anchored 1.5 in above its paragraph: the footer's paragraph is near the page bottom, so the square
		// covers the body's last lines.
		const footer = `<w:p>${anchor("<wp:wrapTopAndBottom/>", "margin", "paragraph", 0, -1371600)}<w:r><w:t>foot</w:t></w:r></w:p>`
		const plain = await layout({ body: p(words(2000)), section: section("") })
		const result = await layout({
			body: p(words(2000)),
			footers: { rId31: footer },
			section: section('<w:footerReference w:type="default" r:id="rId31"/>')
		})
		const objectTop = objectY(result, 0) ?? Number.NaN

		expect(objectTop).toBeGreaterThan(96 + 600)
		expect(body(result).every(line => line.bottom <= objectTop + 0.01 || line.top >= objectTop + 96 - 0.01)).toBe(true)
		expect(body(result).length).toBeLessThan(body(plain).length)
	})

	it("puts a footer's float placed on the page where the page says, and wraps the body's text around it", async () => {
		const footer = `<w:p>${anchor("<wp:wrapTopAndBottom/>", "margin", "page", 0, 914400)}<w:r><w:t>foot</w:t></w:r></w:p>`
		const result = await layout({
			body: p(words(200)),
			footers: { rId31: footer },
			section: section('<w:footerReference w:type="default" r:id="rId31"/>')
		})
		const foot = pageLines(result, 0).find(line => line.region === Region.FOOTER)

		expect(objectY(result, 0)).toBeCloseTo(96, 1)
		expect(body(result)[0]?.top).toBeGreaterThanOrEqual(96 + 96)
		expect(foot?.bottom).toBeCloseTo(1056 - 48, 0)
	})

	it("keeps the header's own text unwrapped", async () => {
		const header = `<w:p>${anchor('<wp:wrapSquare wrapText="bothSides"/>', "margin", "paragraph", 0, 0)}<w:r><w:t>head</w:t></w:r></w:p>`
		const result = await layout({
			body: p("body"),
			headers: { rId30: header },
			section: section('<w:headerReference w:type="default" r:id="rId30"/>')
		})

		expect(pageLines(result, 0).find(line => line.region === Region.HEADER)?.x).toBe(96)
	})
})

describe("section vertical alignment", () => {
	it("leaves objects placed on the page where they are and moves those that follow the text", async () => {
		const page = anchor("<wp:wrapNone/>", "page", "page", 0, 914400)
		const text = anchor("<wp:wrapNone/>", "column", "paragraph", 0, 0).replace('id="2"', 'id="3"')
		const result = await layout({
			body: `<w:p>${page}${text}<w:r><w:t>title</w:t></w:r></w:p>`,
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="center"/></w:sectPr>`
		})
		const title = body(result)[0]

		expect(title?.top).toBeGreaterThan(400)
		expect(objectY(result, 0)).toBeCloseTo(96, 1)
		expect(objectY(result, 1)).toBeCloseTo(title?.top ?? Number.NaN, 1)
	})

	it("lays the text out again around an object on the page it wraps around, and centres what that takes", async () => {
		// 1 x 1 in at 5 in from the page top (480 to 576 px), at the margin's left: where the centred text lands.
		const picture = anchor('<wp:wrapSquare wrapText="bothSides"/>', "margin", "page", 0, 4572000)
		const result = await layout({
			body: `<w:p>${picture}<w:r><w:t xml:space="preserve">${words(120)}</w:t></w:r></w:p>`,
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="center"/></w:sectPr>`
		})
		const lines = body(result)
		const beside = lines.filter(line => line.bottom > 480 + 0.01 && line.top < 576 - 0.01)
		const first = lines[0]
		const last = lines[lines.length - 1]

		expect(objectY(result, 0)).toBeCloseTo(480, 1)
		expect(beside.length).toBeGreaterThan(0)
		expect(beside.every(line => line.x >= 96 + 96 - 0.01)).toBe(true)
		// As much room above the text as below it, to a line.
		expect(Math.abs((first?.top ?? 0) - 96 - (960 - (last?.bottom ?? 0)))).toBeLessThan(24)
	})

	it("lays the text out again around the header's objects it wraps around", async () => {
		const header = `<w:p>${anchor('<wp:wrapSquare wrapText="bothSides"/>', "margin", "page", 0, 4572000)}<w:r><w:t>head</w:t></w:r></w:p>`
		const result = await layout({
			body: p(words(120)),
			headers: { rId30: header },
			section: `<w:sectPr><w:headerReference w:type="default" r:id="rId30"/>${MARGINS}<w:vAlign w:val="center"/></w:sectPr>`
		})
		const beside = body(result).filter(line => line.bottom > 480 + 0.01 && line.top < 576 - 0.01)

		expect(beside.length).toBeGreaterThan(0)
		expect(beside.every(line => line.x >= 96 + 96 - 0.01)).toBe(true)
	})

	it("spreads justified pages' paragraphs evenly from the top to the bottom of the text area", async () => {
		const result = await layout({
			body: p("title") + p("subtitle") + p("author") + p("date"),
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>`
		})
		const lines = body(result)
		const tops = lines.map(line => line.top)

		expect(lines.map(line => line.text)).toEqual(["title", "subtitle", "author", "date"])
		expect(tops[0]).toBeCloseTo(96, 1)
		expect(lines[3]?.bottom).toBeCloseTo(960, 1)

		const gap = (tops[1] ?? 0) - (tops[0] ?? 0)

		expect(gap).toBeGreaterThan(200)
		expect((tops[2] ?? 0) - (tops[1] ?? 0)).toBeCloseTo(gap, 1)
		expect((tops[3] ?? 0) - (tops[2] ?? 0)).toBeCloseTo(gap, 1)
	})

	it("keeps a justified paragraph's lines together and moves a table as one block", async () => {
		const table =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid>' +
			"<w:tr><w:tc><w:p><w:r><w:t>row 1</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>row 2</w:t></w:r></w:p></w:tc></w:tr></w:tbl>"
		const top = await layout({ body: p(words(40)) + table + p("end"), section: `<w:sectPr>${MARGINS}</w:sectPr>` })
		const result = await layout({
			body: p(words(40)) + table + p("end"),
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>`
		})
		const before = body(top)
		const lines = body(result)
		const at = (list: LineInfo[], text: string): number => list.find(line => line.text === text)?.top ?? Number.NaN

		expect(lines.length).toBe(before.length)
		// The paragraph's own lines keep their spacing.
		expect((lines[1]?.top ?? 0) - (lines[0]?.top ?? 0)).toBeCloseTo((before[1]?.top ?? 0) - (before[0]?.top ?? 0), 1)
		expect(at(lines, "row 2") - at(lines, "row 1")).toBeCloseTo(at(before, "row 2") - at(before, "row 1"), 1)

		const shift = at(lines, "row 1") - at(before, "row 1")

		expect(shift).toBeGreaterThan(100)
		expect(at(lines, "end") - at(before, "end")).toBeCloseTo(2 * shift, 1)
		expect(lines[lines.length - 1]?.bottom).toBeCloseTo(960, 1)
	})

	it("leaves a justified page with one paragraph at the top", async () => {
		const result = await layout({ body: p("alone"), section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>` })

		expect(body(result)[0]?.top).toBeCloseTo(96, 1)
	})

	it("spreads the paragraphs of a justified page a paragraph continued from the page before begins", async () => {
		const result = await layout({
			body: p(words(1200)) + p("next") + p("last"),
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>`
		})

		expect(result.pages.length).toBe(2)

		const lines = pageLines(result, 1).filter(line => line.region === Region.BODY)
		const next = lines.findIndex(line => line.text === "next")

		// The continued paragraph stays at the top; the gaps before "next" and "last" are equal.
		expect(lines[0]?.top).toBeCloseTo(96, 1)
		expect(next).toBeGreaterThan(0)
		expect(lines[lines.length - 1]?.bottom).toBeCloseTo(960, 1)

		const lineGap = (lines[1]?.top ?? 0) - (lines[0]?.top ?? 0)
		const first = (lines[next]?.top ?? 0) - (lines[next - 1]?.top ?? 0) - lineGap
		const second = (lines[next + 1]?.top ?? 0) - (lines[next]?.top ?? 0) - lineGap

		expect(first).toBeGreaterThan(50)
		expect(second).toBeCloseTo(first, 1)
	})

	it("spreads each column of a justified page from its top to the bottom of the text area", async () => {
		const result = await layout({
			body:
				Array.from({ length: 8 }, (_, k) => p(`para ${k + 1}`)).join("") +
				'<w:p><w:r><w:br w:type="column"/></w:r></w:p>' +
				p("a") +
				p("b") +
				p("c"),
			section: `<w:sectPr>${MARGINS}<w:cols w:num="2" w:space="720"/><w:vAlign w:val="both"/></w:sectPr>`
		})
		// The column break's own line aside.
		const lines = body(result).filter(line => /^(para \d|[abc])$/.test(line.text))
		const first = lines.filter(line => line.x < 300)
		const second = lines.filter(line => line.x > 300)

		expect(first.map(line => line.text)).toEqual(["para 1", "para 2", "para 3", "para 4", "para 5", "para 6", "para 7", "para 8"])
		expect(second.map(line => line.text)).toEqual(["a", "b", "c"])

		for (const column of [first, second]) expect(column[0]?.top).toBeCloseTo(96, 1)

		// Each column's last block (the first's holds the break) ends at the bottom.
		expect(
			Math.max(
				...body(result)
					.filter(line => line.x < 300)
					.map(line => line.bottom)
			)
		).toBeCloseTo(960, 1)
		expect(second[2]?.bottom).toBeCloseTo(960, 1)

		const gap = (second[1]?.top ?? 0) - (second[0]?.top ?? 0)

		expect(gap).toBeGreaterThan(300)
		expect((second[2]?.top ?? 0) - (second[1]?.top ?? 0)).toBeCloseTo(gap, 1)
	})

	it("lays a justified page out again around an object positioned on the page, the blocks spread around it", async () => {
		// Across the page from 4 in to 5 in (384 to 480 px).
		const picture = anchor("<wp:wrapTopAndBottom/>", "margin", "page", 0, 3657600, 5943600)
		const result = await layout({
			body: `<w:p>${picture}<w:r><w:t>one</w:t></w:r></w:p>` + ["two", "three", "four", "five", "six"].map(text => p(text)).join(""),
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>`
		})
		const lines = body(result)

		expect(result.pages.length).toBe(1)
		expect(lines.map(line => line.text)).toEqual(["one", "two", "three", "four", "five", "six"])
		expect(objectY(result, 0)).toBeCloseTo(384, 1)
		expect(lines[0]?.top).toBeCloseTo(96, 1)
		// Spread apart, around the object rather than over it, the last near the bottom.
		expect(lines.every(line => line.bottom <= 384 + 0.01 || line.top >= 480 - 0.01)).toBe(true)
		expect(lines.some(line => line.top >= 480)).toBe(true)
		expect((lines[1]?.top ?? 0) - (lines[0]?.top ?? 0)).toBeGreaterThan(60)
		expect(lines[lines.length - 1]?.bottom).toBeLessThanOrEqual(960 + 0.01)
		expect(lines[lines.length - 1]?.bottom).toBeGreaterThan(860)
	})

	it("lays a justified page out again when a paragraph's object shaped the lines of the next one", async () => {
		// 2 x 2 in beside the start of the first paragraph: the second one's first lines go around it at the top.
		const picture = anchor('<wp:wrapSquare wrapText="right"/>', "column", "paragraph", 0, 0, 1828800, 1828800)
		const text = `<w:p>${picture}<w:r><w:t>title</w:t></w:r></w:p>` + p(words(160)) + p("end")
		const top = await layout({ body: text, section: `<w:sectPr>${MARGINS}</w:sectPr>` })
		const result = await layout({ body: text, section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>` })
		const page = result.pages[0]
		const y = objectY(result, 0) ?? 0
		const height = page?.objectFloats[3] ?? 0
		const lines = body(result)
		const narrowed = (list: LineInfo[]): number => list.filter(line => line.text !== "title" && line.x > 96 + 100).length

		expect(narrowed(body(top))).toBeGreaterThan(0)
		expect(y).toBeCloseTo(96, 1)
		// The second paragraph moved below the object: its lines run the full width again.
		expect(narrowed(lines)).toBe(0)
		expect(lines.filter(line => line.text !== "title").every(line => line.top >= y + height - 0.01)).toBe(true)
		expect(lines[lines.length - 1]?.text).toBe("end")
		expect(lines[lines.length - 1]?.bottom).toBeGreaterThan(900)
		expect(lines[lines.length - 1]?.bottom).toBeLessThanOrEqual(960 + 0.01)
	})

	it("spreads only what stays on a justified page when a kept-together heading moves to the next one", async () => {
		const result = await layout({
			body: Array.from({ length: 54 }, (_, k) => p(`line ${k + 1}`)).join("") + p("heading", "<w:keepNext/>") + p(words(60)),
			section: `<w:sectPr>${MARGINS}<w:vAlign w:val="both"/></w:sectPr>`
		})
		const first = body(result)
		const second = pageLines(result, 1).filter(line => line.region === Region.BODY)

		expect(first.length).toBe(54)
		expect(first[0]?.top).toBeCloseTo(96, 1)
		expect(first[53]?.bottom).toBeCloseTo(960, 1)

		const gap = (first[1]?.top ?? 0) - (first[0]?.top ?? 0)

		for (let k = 2; k < first.length; k++) expect((first[k]?.top ?? 0) - (first[k - 1]?.top ?? 0)).toBeCloseTo(gap, 1)

		expect(second[0]?.text).toBe("heading")
		expect(second[0]?.top).toBeCloseTo(96, 1)
		expect(second[second.length - 1]?.bottom).toBeCloseTo(960, 1)
	})

	it("moves the text only as low as it still fits on the page when going around the object", async () => {
		// Across the page at 9 in (864 to 960 px): bottom-aligned text going around it would not fit.
		const picture = anchor("<wp:wrapTopAndBottom/>", "margin", "page", 0, 8229600, 5943600)
		const text = `<w:p>${picture}<w:r><w:t xml:space="preserve">${words(120)}</w:t></w:r></w:p>`
		const top = await layout({ body: text, section: `<w:sectPr>${MARGINS}</w:sectPr>` })
		const result = await layout({ body: text, section: `<w:sectPr>${MARGINS}<w:vAlign w:val="bottom"/></w:sectPr>` })
		const lines = body(result)

		expect(result.pages.length).toBe(1)
		expect(lines.length).toBe(body(top).length)
		expect(objectY(result, 0)).toBeCloseTo(864, 1)
		// Down to the object's top, not over it.
		expect(lines[0]?.top).toBeGreaterThan((body(top)[0]?.top ?? 0) + 400)
		expect(lines[lines.length - 1]?.bottom).toBeLessThanOrEqual(864 + 0.01)
		expect(lines[lines.length - 1]?.bottom).toBeGreaterThan(864 - 2)
	})
})
