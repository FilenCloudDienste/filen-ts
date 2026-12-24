import { describe, expect, it } from "vitest"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, type DocumentLayout } from "@filen/office/core/docx"
import { buildDocx } from "./docxSynthetic"
import { layOut } from "./layoutFixtures"

// Horizontal borders between table rows: where the cells of two rows do not line up, and under header rows
// repeated on later pages.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
// Cells of no side margins on 192 px columns: the first starts at 96, the second at 288, the third at 480.
const NO_MARGINS = '<w:tblCellMar><w:left w:w="0" w:type="dxa"/><w:right w:w="0" w:type="dxa"/></w:tblCellMar>'
const A = 96
const B = 288
const C = 480
const COLUMN = 192
// The top of the second row: one 10 pt line under the page's top margin.
const EDGE = 111

function side(name: string, size: number): string {
	return `<w:${name} w:val="single" w:sz="${size}"/>`
}

const NIL_TOP = '<w:tcBorders><w:top w:val="nil"/></w:tcBorders>'
const HEAVY_TOP = `<w:tcBorders>${side("top", 24)}</w:tcBorders>`
const SPAN = (columns: number): string => `<w:gridSpan w:val="${columns}"/>`

function cell(text: string, tcPr = ""): string {
	return `<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`
}

function row(cells: readonly string[], trPr = ""): string {
	return `<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells.join("")}</w:tr>`
}

function table(rows: readonly string[], borders: string, tblPr = ""): string {
	return `<w:tbl><w:tblPr>${tblPr}<w:tblBorders>${borders}</w:tblBorders>${NO_MARGINS}</w:tblPr><w:tblGrid>${'<w:gridCol w:w="2880"/>'.repeat(3)}</w:tblGrid>${rows.join("")}</w:tbl>`
}

function layout(body: string): Promise<DocumentLayout> {
	return layOut(buildDocx({ body: `${body}${SECTION}` }))
}

// The horizontal border lines of a page down to `limit`, as [x, middle, width, thickness], rounded.
function horizontal(result: DocumentLayout, page: number, limit = Infinity): number[][] {
	const list = result.pages[page]
	const out: number[][] = []

	for (let g = 0; g < (list?.graphicCount ?? 0); g++) {
		if (list?.graphicInts[g * GRAPHIC_INTS] !== PageGraphic.BORDER) continue

		const [x = 0, y = 0, width = 0, height = 0] = list.graphicFloats.subarray(g * GRAPHIC_FLOATS, g * GRAPHIC_FLOATS + 4)

		if (width > height && y < limit) out.push([Math.round(x), Math.round(y + height / 2), Math.round(width), Math.round(height)])
	}

	return out.sort((a, b) => (a[1] ?? 0) - (b[1] ?? 0) || (a[0] ?? 0) - (b[0] ?? 0))
}

async function edge(rows: readonly string[], borders = "", tblPr = ""): Promise<number[][]> {
	return horizontal(await layout(table(rows, borders, tblPr)), 0)
		.filter(line => line[1] === EDGE)
		.map(([x = 0, , width = 0, height = 0]) => [x, width, height])
}

describe("the edge between table rows whose cells do not line up", () => {
	const three = [cell("a"), cell("b"), cell("c")]
	const inside = side("insideH", 4)

	it("draws a cell's own top border over its own width under a cell spanning columns", async () => {
		const title = row([cell("title", SPAN(2)), cell("t")])

		expect(await edge([title, row([cell("a"), cell("b", HEAVY_TOP), cell("c")])])).toEqual([[B, COLUMN, 4]])
		expect(await edge([title, row([cell("a", HEAVY_TOP), cell("b"), cell("c")])])).toEqual([[A, COLUMN, 4]])
		// In one line where the cells below agree.
		expect(await edge([title, row([cell("a", HEAVY_TOP), cell("b", HEAVY_TOP), cell("c")])])).toEqual([[A, 2 * COLUMN, 4]])
		expect(await edge([title, row(three)], inside)).toEqual([
			[A, 2 * COLUMN, 1],
			[C, COLUMN, 1]
		])
	})

	it("hides only the part of the edge a cell without a top border meets", async () => {
		expect(await edge([row([cell("title", SPAN(3))]), row([cell("a"), cell("b", NIL_TOP), cell("c")])], inside)).toEqual([
			[A, COLUMN, 1],
			[C, COLUMN, 1]
		])
	})

	it("draws the tops of cells the row above does not reach", async () => {
		expect(await edge([row([cell("short")]), row(three)], inside)).toEqual([
			[A, COLUMN, 1],
			[B, COLUMN, 1],
			[C, COLUMN, 1]
		])
		expect(await edge([row([cell("late")], '<w:gridBefore w:val="1"/>'), row([cell("a", SPAN(3))])], inside)).toEqual([
			[A, COLUMN, 1],
			[B, COLUMN, 1],
			[C, COLUMN, 1]
		])
		// A cell the row below does not reach keeps its own bottom.
		expect(await edge([row(three), row([cell("a")])], inside)).toEqual([
			[A, COLUMN, 1],
			[B, COLUMN, 1],
			[C, COLUMN, 1]
		])
		// Only outer borders: none between the rows.
		expect(await edge([row([cell("short")]), row(three)], side("top", 4) + side("bottom", 4))).toEqual([])
	})

	it("leaves the edge out over a merge running on only", async () => {
		expect(
			await edge(
				[
					row([cell("m", '<w:vMerge w:val="restart"/>'), cell("b"), cell("c")]),
					row([cell("", `${SPAN(2)}<w:vMerge/>`), cell("c")])
				],
				inside
			)
		).toEqual([[C, COLUMN, 1]])
		expect(
			await edge(
				[
					row([cell("m", `${SPAN(2)}<w:vMerge w:val="restart"/>`), cell("c")]),
					row([cell("", "<w:vMerge/>"), cell("b"), cell("c")])
				],
				inside
			)
		).toEqual([
			[B, COLUMN, 1],
			[C, COLUMN, 1]
		])
	})

	it("mirrors the parts in a right-to-left table", async () => {
		// The table ends at the right margin's side: columns run C, B, A from the left.
		const lines = await edge([row([cell("title", SPAN(3))]), row([cell("a", HEAVY_TOP), cell("b"), cell("c")])], "", "<w:bidiVisual/>")

		expect(lines).toHaveLength(1)
		expect(lines[0]?.slice(1)).toEqual([COLUMN, 4])

		const others = await edge([row([cell("title", SPAN(3))]), row([cell("a"), cell("b"), cell("c", HEAVY_TOP)])], "", "<w:bidiVisual/>")

		expect((lines[0]?.[0] ?? 0) - (others[0]?.[0] ?? 0)).toBe(2 * COLUMN)
	})
})

describe("the edge under repeated header rows", () => {
	const HEADER = "<w:tblHeader/>"
	const BOX = side("top", 4) + side("bottom", 4) + side("left", 4) + side("right", 4)
	const RULES = side("top", 24) + side("bottom", 24)
	const cells = (text: string, tcPr = ""): string[] => [cell(text, tcPr), cell(text, tcPr), cell(text, tcPr)]
	const body = (count: number): string[] => Array.from({ length: count }, (_, k) => row(cells(`row ${k + 1}`)))

	// The lines around the header rows of the first two pages.
	async function heads(rows: readonly string[], borders: string, limit: number, tblPr = ""): Promise<[number[][], number[][]]> {
		const result = await layout(table(rows, borders, tblPr))

		expect(result.pages.length).toBe(2)

		return [horizontal(result, 0, limit), horizontal(result, 1, limit)]
	}

	it.each([
		["an outer box", [row(cells("head"), HEADER)], BOX, 120, ""],
		["an outer box under two header rows", [row(cells("head"), HEADER), row(cells("head"), HEADER)], BOX, 135, ""],
		[
			"thick outer rules and a thin one under the header",
			[row(cells("head", `<w:tcBorders>${side("bottom", 4)}</w:tcBorders>`), HEADER)],
			RULES,
			120,
			""
		],
		["a full grid", [row(cells("head"), HEADER)], BOX + side("insideH", 4), 120, ""],
		[
			"a header without a bottom border in a grid",
			[row(cells("head", '<w:tcBorders><w:bottom w:val="nil"/></w:tcBorders>'), HEADER)],
			BOX + side("insideH", 4),
			120,
			""
		],
		["cell spacing", [row(cells("head"), HEADER)], BOX, 130, '<w:tblCellSpacing w:w="60" w:type="dxa"/>']
	])("draws it on later pages as on the first with %s", async (_, headers, borders, limit, tblPr) => {
		const [first, later] = await heads([...headers, ...body(65)], borders, limit, tblPr)

		expect(first.length).toBeGreaterThan(0)
		expect(later).toEqual(first)
	})

	it("takes the top border of the row the page goes on with, past hidden rows", async () => {
		const rows = Array.from({ length: 65 }, (_, k) => row(cells(`row ${k + 1}`, HEAVY_TOP)))

		rows[55] = row(cells("hidden", NIL_TOP), "<w:hidden/>")

		const [, later] = await heads([row(cells("head"), HEADER), ...rows], "", 120)

		expect(later).toEqual([
			[A, EDGE, COLUMN, 4],
			[B, EDGE, COLUMN, 4],
			[C, EDGE, COLUMN, 4]
		])
	})

	it("draws it over a merge running on from the page before", async () => {
		const merged = Array.from({ length: 65 }, (_, k) =>
			row([cell(k === 0 ? "m" : "", `<w:vMerge${k === 0 ? ' w:val="restart"' : ""}/>`), cell("b"), cell("c")])
		)
		const [first, later] = await heads([row(cells("head"), HEADER), ...merged], BOX + side("insideH", 4), 120)

		expect(later).toEqual(first)
	})

	it("keeps the outer border on top of a later page without header rows", async () => {
		const [first, later] = await heads(body(65), BOX, 120)

		expect(later).toEqual(first)
	})
})
