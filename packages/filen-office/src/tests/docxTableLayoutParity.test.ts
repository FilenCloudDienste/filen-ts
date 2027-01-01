import { describe, expect, it } from "vitest"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, Region, type DocumentLayout } from "@filen/office/core/docx"
import { buildDocx } from "./docxSynthetic"
import { layOut, pageLines, type LineInfo } from "./layoutFixtures"

// Table layout as Word lays tables out: keep with next across rows, vertical alignment of merged cells, cell
// preferred widths over a stale grid, cell spacing, legacy horizontal merges and diagonal borders.

// Letter paper, 1 in margins: a 624 x 864 px text area; text is Times New Roman 10 pt (15.33 px lines).
const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const LINE = 15.33

function p(text: string, pPr = ""): string {
	return `<w:p>${pPr === "" ? "" : `<w:pPr>${pPr}</w:pPr>`}<w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

function lines(count: number): string {
	return Array.from({ length: count }, (_, k) => p(`line ${k + 1}`)).join("")
}

function cell(text: string, tcPr = "", pPr = ""): string {
	return `<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}${p(text, pPr)}</w:tc>`
}

const BORDERS =
	'<w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/>' +
	'<w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders>'
// Cells without side margins: text lies on the grid.
const NO_MARGINS = '<w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'

function table(rows: string, grid: readonly number[] = [2880, 2880, 2880], tblPr = ""): string {
	return `<w:tbl><w:tblPr>${BORDERS}${tblPr}${NO_MARGINS}</w:tblPr><w:tblGrid>${grid.map(w => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>${rows}</w:tbl>`
}

function merged(text: string, first: boolean, tcPr: string): string {
	return cell(first ? text : "", `<w:vMerge${first ? ' w:val="restart"' : ""}/>${tcPr}`)
}

async function layout(body: string): Promise<DocumentLayout> {
	return layOut(buildDocx({ body: `${body}${SECTION}` }))
}

function body(result: DocumentLayout, page: number): LineInfo[] {
	return pageLines(result, page).filter(line => line.region === Region.BODY)
}

function find(result: DocumentLayout, page: number, text: string): LineInfo | undefined {
	return body(result, page).find(line => line.text === text)
}

function graphics(result: DocumentLayout, page: number, kind: number): { x: number; y: number; width: number; height: number }[] {
	const list = result.pages[page]
	const out: { x: number; y: number; width: number; height: number }[] = []

	if (list === undefined) return out

	for (let g = 0; g < list.graphicCount; g++) {
		if (list.graphicInts[g * GRAPHIC_INTS] !== kind) continue

		const f = g * GRAPHIC_FLOATS

		out.push({
			x: list.graphicFloats[f] ?? 0,
			y: list.graphicFloats[f + 1] ?? 0,
			width: list.graphicFloats[f + 2] ?? 0,
			height: list.graphicFloats[f + 3] ?? 0
		})
	}

	return out
}

describe("table rows kept with the next", () => {
	const KEEP = "<w:keepNext/>"
	const rows = (keep: number, count: number): string =>
		Array.from(
			{ length: count },
			(_, k) => `<w:tr>${cell(`k${k + 1}`, "", k < keep ? KEEP : "")}${cell("", "", k < keep ? KEEP : "")}</w:tr>`
		).join("")

	it("moves rows kept with the next together with the row that does not fit", async () => {
		const result = await layout(lines(52) + table(rows(4, 5), [2880, 2880]))

		expect(find(result, 0, "k1")).toBeUndefined()
		expect(texts(result, 1).slice(0, 5)).toEqual(["k1", "", "k2", "", "k3"])
		expect(find(result, 1, "k1")?.top).toBe(96)
	})

	it("splits rows that are not kept with the next as before", async () => {
		const result = await layout(lines(52) + table(rows(0, 5), [2880, 2880]))

		expect(find(result, 0, "k4")).toBeDefined()
		expect(find(result, 1, "k5")?.top).toBe(96)
	})

	it("moves a chain longer than a page to the next page once, then breaks it where that page ends", async () => {
		const result = await layout(p("before") + table(rows(80, 81), [2880, 2880]) + p("after"))
		const all = result.pages.flatMap((_, k) => texts(result, k))

		expect(texts(result, 0)).toEqual(["before"])
		expect(find(result, 1, "k1")?.top).toBe(96)
		expect(result.pages.length).toBe(3)
		expect(all.filter(text => /^k\d+$/.test(text)).length).toBe(81)
		expect(all.at(-1)).toBe("after")
	})

	it("moves rows kept with the next with the table's first row and the paragraph kept with it", async () => {
		const result = await layout(lines(52) + p("caption", KEEP) + table(rows(3, 4), [2880, 2880]))

		expect(find(result, 0, "caption")).toBeUndefined()
		expect(find(result, 1, "caption")?.top).toBe(96)
		expect(find(result, 1, "k1")?.top).toBeCloseTo(96 + LINE, 1)
	})

	it("ends a chain at a row that is not kept with the next in every paragraph", async () => {
		const mixed = `<w:tr>${cell("k1", "", KEEP)}${cell("", "", "")}</w:tr>`
		const result = await layout(lines(52) + table(mixed + rows(0, 4), [2880, 2880]))

		expect(find(result, 0, "k1")?.top).toBe(find(result, 0, "line 52")?.bottom)
	})

	it("keeps a row with the next whatever the paragraphs of a text box in it say", async () => {
		const box =
			'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
			'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
			'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="914400" cy="457200"/><wp:wrapNone/>' +
			'<wp:docPr id="1" name="Box"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
			`<wps:wsp><wps:txbx><w:txbxContent>${p("boxed")}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>` +
			"</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
		const boxed = `<w:tr><w:tc><w:p><w:pPr>${KEEP}</w:pPr>${box}<w:r><w:t>k0</w:t></w:r></w:p></w:tc>${cell("", "", KEEP)}</w:tr>`
		const result = await layout(lines(52) + table(boxed + rows(3, 4), [2880, 2880]))

		expect(find(result, 0, "k0")).toBeUndefined()
		expect(find(result, 1, "k0")?.top).toBe(96)
	})

	it("keeps a table whose rows are all kept with the next with the paragraph after it", async () => {
		const result = await layout(lines(52) + table(rows(4, 4), [2880, 2880]) + p("after"))

		expect(find(result, 0, "k1")).toBeUndefined()
		expect(find(result, 1, "k1")?.top).toBe(96)
		expect(find(result, 1, "after")).toBeDefined()
	})

	it("moves only the last row, kept with the next, with the paragraph after the table", async () => {
		const last = Array.from(
			{ length: 4 },
			(_, k) => `<w:tr>${cell(`k${k + 1}`, "", k === 3 ? KEEP : "")}${cell("", "", k === 3 ? KEEP : "")}</w:tr>`
		).join("")
		const result = await layout(lines(52) + table(last, [2880, 2880]) + p("after"))

		expect(find(result, 0, "k3")).toBeDefined()
		expect(find(result, 0, "k4")).toBeUndefined()
		expect(find(result, 1, "k4")?.top).toBe(96)
		expect(find(result, 1, "after")).toBeDefined()
	})

	it("moves the paragraph kept with a table along with the table and the paragraph after it", async () => {
		const result = await layout(lines(51) + p("caption", KEEP) + table(rows(4, 4), [2880, 2880]) + p("after"))

		expect(find(result, 0, "caption")).toBeUndefined()
		expect(find(result, 1, "caption")?.top).toBe(96)
		expect(find(result, 1, "after")).toBeDefined()
	})

	it("leaves a table whose last row is not kept with the next on its page", async () => {
		const result = await layout(lines(52) + table(rows(3, 4), [2880, 2880]) + p("after"))

		expect(find(result, 0, "k4")).toBeDefined()
		expect(find(result, 1, "after")?.top).toBe(96)
	})

	it("breaks a table kept with the next paragraph that starts at a page's top where the page ends", async () => {
		const result = await layout(table(rows(80, 80), [2880, 2880]) + p("after"))
		const all = result.pages.flatMap((_, k) => texts(result, k))

		expect(find(result, 0, "k1")?.top).toBe(96)
		expect(result.pages.length).toBe(2)
		expect(all.filter(text => /^k\d+$/.test(text)).length).toBe(80)
		expect(all.at(-1)).toBe("after")
	})

	function texts(result: DocumentLayout, page: number): string[] {
		return body(result, page).map(line => line.text)
	}
})

describe("vertically merged cells", () => {
	const merged = (align: string): string =>
		table(
			`<w:tr>${cell("M", `<w:vMerge w:val="restart"/><w:vAlign w:val="${align}"/>`)}${cell("a")}${cell("x")}</w:tr>` +
				`<w:tr>${cell("", "<w:vMerge/>")}${cell("b")}${cell("y")}</w:tr>` +
				`<w:tr>${cell("", "<w:vMerge/>")}${cell("c")}${cell("z")}</w:tr>`
		)

	it("centres and bottom-aligns a merged cell's text across the rows it spans", async () => {
		const center = await layout(merged("center"))
		const bottom = await layout(merged("bottom"))
		const top = await layout(merged("top"))

		expect(find(top, 0, "M")?.top).toBe(96)
		expect(find(center, 0, "M")?.top).toBeCloseTo(find(center, 0, "b")?.top ?? 0, 1)
		expect(find(bottom, 0, "M")?.top).toBeCloseTo(find(bottom, 0, "c")?.top ?? 0, 1)
	})

	it("aligns only the last part of a merge that runs on to the next page", async () => {
		const result = await layout(
			lines(50) +
				table(
					`<w:tr>${cell("M", '<w:vMerge w:val="restart"/><w:vAlign w:val="bottom"/>')}${cell("a")}${cell("x")}</w:tr>` +
						Array.from({ length: 12 }, (_, k) => `<w:tr>${cell("", "<w:vMerge/>")}${cell(`b${k}`)}${cell("")}</w:tr>`).join("")
				)
		)

		// The merge's text fits the first page: it stays there, under the merge's top.
		expect(find(result, 0, "M")?.top).toBeCloseTo(find(result, 0, "a")?.top ?? 0, 1)
	})
})

describe("table grid", () => {
	it("takes an autofit table's columns from the cells' preferred widths over a stale grid", async () => {
		const row = `<w:tr>${cell("a", '<w:tcW w:w="4000" w:type="dxa"/>')}${cell("b", '<w:tcW w:w="4000" w:type="dxa"/>')}</w:tr>`
		const stale = await layout(table(row + row, [1000, 1000]))

		expect(find(stale, 0, "b")?.x).toBeCloseTo(96 + 4000 / 15, 1)
	})

	it("keeps a grid that matches the preferred widths, and a fixed table's grid", async () => {
		const row = (w: number): string =>
			`<w:tr>${cell("a", `<w:tcW w:w="${w}" w:type="dxa"/>`)}${cell("b", `<w:tcW w:w="${w}" w:type="dxa"/>`)}</w:tr>`
		const matching = await layout(table(row(3000), [3005, 2995]))
		const fixed = await layout(table(row(4000), [1000, 1000], '<w:tblLayout w:type="fixed"/>'))

		expect(find(matching, 0, "b")?.x).toBeCloseTo(96 + 3005 / 15, 1)
		expect(find(fixed, 0, "b")?.x).toBeCloseTo(96 + 1000 / 15, 1)
	})

	it("resolves percentage preferred widths against the table's width", async () => {
		const row = `<w:tr>${cell("a", '<w:tcW w:w="1000" w:type="pct"/>')}${cell("b", '<w:tcW w:w="4000" w:type="pct"/>')}</w:tr>`
		const result = await layout(table(row, [1000, 1000], '<w:tblW w:w="9000" w:type="dxa"/>'))

		expect(find(result, 0, "b")?.x).toBeCloseTo(96 + 9000 / 15 / 5, 1)
	})

	it("ignores preferred widths some cells do not give", async () => {
		const row = `<w:tr>${cell("a", '<w:tcW w:w="4000" w:type="dxa"/>')}${cell("b", '<w:tcW w:w="0" w:type="auto"/>')}</w:tr>`
		const result = await layout(table(row, [1000, 1000]))
		// Preferred widths adding up to other than the table's preferred width are no truer than the grid.
		const wide = `<w:tr>${cell("a", '<w:tcW w:w="4000" w:type="dxa"/>')}${cell("b", '<w:tcW w:w="4000" w:type="dxa"/>')}</w:tr>`
		const disagreeing = await layout(table(wide, [1000, 1000], '<w:tblW w:w="2000" w:type="dxa"/>'))

		expect(find(result, 0, "b")?.x).toBeCloseTo(96 + 1000 / 15, 1)
		expect(find(disagreeing, 0, "b")?.x).toBeCloseTo(96 + 1000 / 15, 1)
	})
})

describe("cell spacing", () => {
	it("separates a Word table's cells by the spacing, each drawing its own borders", async () => {
		const row = `<w:tr>${cell("a")}${cell("b")}${cell("c")}</w:tr>`
		const spaced = await layout(table(row + row, undefined, '<w:tblCellSpacing w:w="150" w:type="dxa"/>'))
		const plain = await layout(table(row + row))
		const s = 150 / 15
		const as = body(spaced, 0).filter(line => line.text === "a")

		// Cells inset by the spacing from the table's edge and from each other (twice it between two cells).
		expect(as[0]?.x).toBeCloseTo(96 + s, 1)
		expect(find(spaced, 0, "b")?.x).toBeCloseTo(96 + 192 + s, 1)
		expect(as[0]?.top).toBeCloseTo(96 + s, 1)
		expect(as[1]?.top).toBeCloseTo(96 + s + LINE + 2 * s, 1)
		// The table's border around the outside (its sides per row) and every cell's own four borders.
		expect(graphics(spaced, 0, PageGraphic.BORDER).length).toBe(2 + 2 * 2 + 6 * 4)
		expect(graphics(plain, 0, PageGraphic.BORDER).length).toBe(3 + 3 + 3 + 4 + 4)
	})
})

describe("legacy merges and diagonal borders", () => {
	it("merges hMerge cells into the restart cell", async () => {
		const result = await layout(
			table(`<w:tr>${cell("a", '<w:hMerge w:val="restart"/>')}${cell("gone", "<w:hMerge/>")}${cell("c")}</w:tr>`) + p("after")
		)
		const vertical = graphics(result, 0, PageGraphic.BORDER).filter(line => line.height > 2)

		expect(body(result, 0).map(line => line.text)).toEqual(["a", "c", "after"])
		expect(find(result, 0, "c")?.x).toBe(96 + 384)
		expect(vertical.some(line => Math.abs(line.x + line.width / 2 - 288) < 2)).toBe(false)
	})

	it("draws diagonal cell borders corner to corner", async () => {
		const result = await layout(
			table(
				`<w:tr>${cell("a", '<w:tcBorders><w:tl2br w:val="single" w:sz="4"/></w:tcBorders>')}${cell("b", '<w:tcBorders><w:tr2bl w:val="single" w:sz="4"/></w:tcBorders>')}${cell("c")}</w:tr>`
			)
		)
		const down = graphics(result, 0, PageGraphic.DIAGONAL_DOWN)
		const up = graphics(result, 0, PageGraphic.DIAGONAL_UP)

		expect(down).toEqual([{ x: 96, y: 96, width: 192, height: expect.closeTo(LINE, 1) as number }])
		expect(up.map(line => line.x)).toEqual([288])
	})
})

describe("rows kept with the next under a merge begun above them", () => {
	const KEEP = "<w:keepNext/>"
	// A label merged over three rows, whose other cells are kept with the next, 53 lines down a page of 56.
	const group = (label: string, tcPr: string): string =>
		[1, 2, 3].map(k => `<w:tr>${merged(label, k === 1, tcPr)}${cell(`r${k}`, "", KEEP)}</w:tr>`).join("")
	const next = `<w:tr>${cell("z")}${cell("r4")}</w:tr>`

	it.each([
		["a next row", next],
		["the paragraph after the table", ""]
	])("stay with its label when %s does not fit", async (_, rest) => {
		for (const [tcPr, align] of [
			['<w:vAlign w:val="center"/>', 1],
			['<w:vAlign w:val="bottom"/>', 2]
		] as const) {
			const result = await layout(lines(53) + table(group("label", tcPr) + rest) + p("after"))
			const top = find(result, 0, "r1")?.top ?? 0

			expect(find(result, 0, "r3")?.top).toBeCloseTo(top + 2 * LINE, 1)
			expect(find(result, 0, "label")?.top).toBeCloseTo(top + align * LINE, 1)
			expect(find(result, 1, rest === "" ? "after" : "r4")?.top).toBe(96)
		}

		const sideways = await layout(lines(53) + table(group("lab", '<w:textDirection w:val="btLr"/>') + rest) + p("after"))

		expect(find(sideways, 0, "r3")).toBeDefined()
		expect(sideways.pages.map(page => page.turnCount)).toEqual([1, 0])

		// A label taller than its first row, laid out over the rows under it.
		const tall = `<w:tr><w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr>${p("one")}${p("two")}${p("three")}</w:tc>${cell("r1", "", KEEP)}</w:tr>`
		const rows = group("", "")
		const over = await layout(lines(53) + table(tall + rows.slice(rows.indexOf("</w:tr>") + 7) + rest) + p("after"))

		expect(find(over, 0, "three")?.top).toBeCloseTo(find(over, 0, "r3")?.top ?? 0, 1)
	})

	it("move on without a label their first row holds whole", async () => {
		const result = await layout(lines(53) + table(group("label", "") + next) + p("after"))

		expect(find(result, 0, "label")?.top).toBe(find(result, 0, "r1")?.top)
		expect(find(result, 1, "r2")?.top).toBe(96)
		expect(find(result, 1, "r4")?.top).toBeCloseTo(96 + 2 * LINE, 1)
	})
})
