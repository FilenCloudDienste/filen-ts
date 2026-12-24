import { describe, expect, it, vi } from "vitest"
import { TableLayout } from "../core/docx/layout/table"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, Region, type DocumentLayout } from "@filen/office/core/docx"
import { buildDocx } from "./docxSynthetic"
import { layOut, pageLines, type LineInfo } from "./layoutFixtures"

// Table rows on pages with footnotes: rows end above the notes, which stay on the page of their reference.

// Letter paper, 1 in margins: the text area runs from y 96 to 960 (56 lines of 10 pt Times New Roman).
const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'
const TOP = 96
const BOTTOM = 960
const SETTINGS = '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'

// `after`: the space after the paragraph, in twips.
function p(text: string, run = "", after = 0): string {
	const props = after === 0 ? "" : `<w:pPr><w:spacing w:after="${after}"/></w:pPr>`

	return `<w:p>${props}<w:r><w:t xml:space="preserve">${text}</w:t></w:r>${run}</w:p>`
}

function lines(count: number, name = "line", after = 0): string {
	return Array.from({ length: count }, (_, k) => p(`${name} ${k + 1}`, "", after)).join("")
}

function reference(after = 0): string {
	return p("ref", '<w:r><w:footnoteReference w:id="1"/></w:r>', after)
}

const REFERENCE = reference()

// One note of `count` lines, "note 1" to "note <count>".
function footnotes(count: number): string {
	return (
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>' +
		`<w:footnote w:id="1">${lines(count, "note")}</w:footnote>`
	)
}

function row(cells: readonly string[], trPr = ""): string {
	return `<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells.map(content => `<w:tc>${content}</w:tc>`).join("")}</w:tr>`
}

function table(rows: string, columns = 1): string {
	const borders = ["top", "left", "bottom", "right", "insideH", "insideV"].map(side => `<w:${side} w:val="single" w:sz="4"/>`).join("")

	return `<w:tbl><w:tblPr><w:tblBorders>${borders}</w:tblBorders></w:tblPr><w:tblGrid>${'<w:gridCol w:w="3000"/>'.repeat(columns)}</w:tblGrid>${rows}</w:tbl>`
}

function layout(body: string, noteLines: number): Promise<DocumentLayout> {
	return layOut(buildDocx({ body: `${body}${SECTION}`, footnotes: footnotes(noteLines), settings: SETTINGS }))
}

function region(result: DocumentLayout, page: number, wanted: Region): LineInfo[] {
	return pageLines(result, page).filter(line => line.region === wanted)
}

// The page's body text ends above its notes, and the table's borders with it.
function expectApart(result: DocumentLayout, page: number): void {
	const list = result.pages[page]
	const notes = region(result, page, Region.FOOTNOTE)
	const top = Math.min(BOTTOM, ...notes.map(line => line.top))
	const bottom = Math.max(TOP, ...region(result, page, Region.BODY).map(line => line.bottom))

	expect(bottom).toBeLessThanOrEqual(top + 0.01)
	expect(Math.max(TOP, ...notes.map(line => line.bottom))).toBeLessThanOrEqual(BOTTOM + 0.01)

	for (let g = 0; g < (list?.graphicCount ?? 0); g++) {
		if (list?.graphicInts[g * GRAPHIC_INTS] !== PageGraphic.BORDER) continue

		const f = g * GRAPHIC_FLOATS

		expect((list.graphicFloats[f + 1] ?? 0) + (list.graphicFloats[f + 3] ?? 0)).toBeLessThanOrEqual(top + 1)
	}
}

function noteTexts(result: DocumentLayout): string[][] {
	return result.pages.map((_, page) =>
		region(result, page, Region.FOOTNOTE)
			.map(line => line.text)
			.filter(text => text.startsWith("note"))
	)
}

function bodyCount(result: DocumentLayout, name: string): number {
	return result.pages.reduce(
		(sum, _, page) => sum + region(result, page, Region.BODY).filter(line => line.text.startsWith(`${name} `)).length,
		0
	)
}

describe("table rows above footnotes", () => {
	it("keep a note on the page of a reference above a row that splits", async () => {
		const result = await layout(lines(10) + REFERENCE + table(row([lines(70, "cell")])) + p("after"), 2)

		expect(noteTexts(result)).toEqual([["note 1", "note 2"], []])
		expectApart(result, 0)
		expect(bodyCount(result, "cell")).toBe(70)
	})

	it("keep a note on the page of a reference in the row that splits, wherever the row begins", async () => {
		for (const before of [0, 10]) {
			const result = await layout((before === 0 ? "" : lines(before)) + table(row([REFERENCE + lines(70, "cell")])) + p("after"), 2)

			expect(noteTexts(result)).toEqual([["note 1", "note 2"], []])
			expectApart(result, 0)
			expect(bodyCount(result, "cell")).toBe(70)
		}
	})

	it("end a cell above the notes a later cell of its row refers to", async () => {
		const tall = lines(120, "tall")

		// On the row's first page, and where a split row goes on.
		for (const before of [2, 60]) {
			const result = await layout(p("start") + table(row([tall, lines(before, "side") + REFERENCE]), 2) + p("after"), 3)
			const page = before === 2 ? 0 : 1

			expect(noteTexts(result)[page]).toEqual(["note 1", "note 2", "note 3"])
			expectApart(result, page)
			expect(bodyCount(result, "tall")).toBe(120)
			expect(bodyCount(result, "side")).toBe(before)
		}
	})

	it("end a merged cell above the notes a later cell of its row refers to", async () => {
		const merge = (value: string, content: string): string =>
			`<w:tc><w:tcPr><w:vMerge${value === "" ? "" : ` w:val="${value}"`}/></w:tcPr>${content}</w:tc>`
		const rows =
			`<w:tr>${merge("restart", lines(80, "tall"))}<w:tc>${REFERENCE}</w:tc></w:tr>` +
			`<w:tr>${merge("", "<w:p/>")}<w:tc>${p("second")}</w:tc></w:tr>`
		const result = await layout(p("start") + table(rows, 2) + p("after"), 3)

		expect(noteTexts(result)[0]).toEqual(["note 1", "note 2", "note 3"])
		expectApart(result, 0)
		expect(bodyCount(result, "tall")).toBe(80)
	})

	it("keep the row a merge ends in with the merge's text when a note takes room beside it", async () => {
		const merge = (value: string, content: string): string =>
			`<w:tc><w:tcPr><w:vMerge${value === "" ? "" : ` w:val="${value}"`}/></w:tcPr>${content}</w:tc>`
		// The merge's text fills the page before the row ending it refers to a note.
		const rows =
			`<w:tr>${merge("restart", lines(55, "tall"))}<w:tc>${p("first")}</w:tc></w:tr>` +
			`<w:tr>${merge("", "<w:p/>")}<w:tc>${REFERENCE}</w:tc></w:tr>`
		const result = await layout(table(rows, 2) + p("after"), 3)

		expect(region(result, 0, Region.BODY).some(line => line.text.startsWith("ref"))).toBe(true)
		expect(region(result, 0, Region.BODY).filter(line => line.text.startsWith("tall")).length).toBe(55)
		expect(noteTexts(result).flat()).toEqual(["note 1", "note 2", "note 3"])
	})

	it.each([
		// Lines of the merged cell, rows it spans, rows between references, lines of each note.
		[20, 14, 1, 4],
		[30, 14, 1, 4],
		[80, 71, 20, 3]
	])("place notes of rows beside a merged cell under its text (%i, %i, %i, %i)", async (tall, count, every, noteLines) => {
		const merge = (value: string, content: string): string => `<w:tc><w:tcPr><w:vMerge${value}/></w:tcPr>${content}</w:tc>`
		const referring = (k: number): boolean => k % every === 0
		const rows = Array.from({ length: count }, (_, k) => {
			const run = referring(k) ? `<w:r><w:footnoteReference w:id="${k + 1}"/></w:r>` : ""

			return `<w:tr>${k === 0 ? merge(' w:val="restart"', lines(tall, "tall")) : merge("", "<w:p/>")}<w:tc>${p(`row ${k + 1}.`, run)}</w:tc></w:tr>`
		}).join("")
		const notes = Array.from({ length: count }, (_, k) =>
			referring(k) ? `<w:footnote w:id="${k + 1}">${lines(noteLines, `note ${k + 1}:`)}</w:footnote>` : ""
		).join("")
		const separators = footnotes(0).replace(/<w:footnote w:id="1">.*/, "")
		const result = await layOut(
			buildDocx({ body: `${table(rows, 2)}${p("after")}${SECTION}`, footnotes: separators + notes, settings: SETTINGS })
		)

		result.pages.forEach((_, page) => {
			expectApart(result, page)
		})
		expect(bodyCount(result, "tall")).toBe(tall)
		expect(bodyCount(result, "row")).toBe(count)
		expect(noteTexts(result).flat().length).toBe(Math.ceil(count / every) * noteLines)
		// Each note begins on the page of its reference.
		result.pages.forEach((_, page) => {
			for (const line of region(result, page, Region.BODY)) {
				const row = /^row (\d+)\./.exec(line.text)?.[1]

				if (row !== undefined && referring(Number(row) - 1)) expect(noteTexts(result)[page]).toContain(`note ${row}: 1`)
			}
		})
	})

	it("moves a row of a least height on when it would reach into the notes", async () => {
		const rows = Array.from({ length: 14 }, (_, k) => row([p(`row ${k + 1}`)], '<w:trHeight w:val="1200"/>')).join("")
		const result = await layout(lines(3) + REFERENCE + table(rows) + p("after"), 3)

		expect(noteTexts(result)).toEqual([["note 1", "note 2", "note 3"], []])
		expectApart(result, 0)
	})

	it("goes on with a row beside a note longer than a page", async () => {
		for (const cells of [[REFERENCE + lines(70, "cell")], [lines(70, "cell"), REFERENCE]]) {
			const result = await layout(table(row(cells), cells.length) + p("after"), 120)

			expect(result.pages.length).toBeLessThanOrEqual(6)
			expect(noteTexts(result).flat().length).toBe(120)
			expect(bodyCount(result, "cell")).toBe(70)
			result.pages.forEach((_, page) => {
				expectApart(result, page)
			})
		}
	})

	it("leaves repeated header rows out where carried notes take their room", async () => {
		const header = row([lines(20, "head")], "<w:tblHeader/>")
		const result = await layout(table(header + row([REFERENCE + lines(90, "cell")])) + p("after"), 90)

		expect(bodyCount(result, "cell")).toBe(90)
		expect(noteTexts(result).flat().length).toBe(90)
		result.pages.forEach((_, page) => {
			expectApart(result, page)
		})
	})

	it("wraps sideways text to end above the notes, and counts the notes in it", async () => {
		const sideways = (content: string): string => `<w:tc><w:tcPr><w:textDirection w:val="btLr"/></w:tcPr>${content}</w:tc>`
		const carried = await layout(
			lines(52) + REFERENCE + table(`<w:tr>${sideways(p("sideways text ".repeat(20)))}</w:tr>`) + p("after"),
			8
		)
		const turned = carried.pages[1]

		expect(noteTexts(carried)).toEqual([["note 1", "note 2"], ["note 3", "note 4", "note 5", "note 6", "note 7", "note 8"], []])
		expect(turned?.turnCount).toBe(1)
		expect((turned?.turnFloats[1] ?? 0) + (turned?.turnFloats[3] ?? 0)).toBeLessThanOrEqual(
			region(carried, 1, Region.FOOTNOTE)[0]?.top ?? 0
		)

		// Referred to in the sideways cell: its row stays with its note, or moves on with it where both do not fit.
		for (const [before, page] of [
			[48, 0],
			[53, 1]
		] as const) {
			const inside = await layout(lines(before) + table(`<w:tr>${sideways(REFERENCE)}</w:tr>`) + p("after"), 3)

			expect(noteTexts(inside)[page]).toEqual(["note 1", "note 2", "note 3"])
			expect(inside.pages[page]?.turnCount).toBe(1)
			expect(bodyCount(inside, "line")).toBe(before)
		}
	})
})

describe("table rows referring to a footnote too long for the room left", () => {
	const sideways = (content: string): string => `<w:tc><w:tcPr><w:textDirection w:val="btLr"/></w:tcPr>${content}</w:tc>`
	const beside = `<w:tr><w:tc>${p("cell 1")}</w:tc>${sideways(REFERENCE)}</w:tr>`
	const cases: readonly (readonly [string, number, string, number, number])[] = [
		// Name, lines above, the row, lines of its first cell, lines of the note.
		["with space after the reference's paragraph", 20, row([p("cell 1", "", 160), reference(160)]), 1, 50],
		["of a least height", 44, row([p("cell 1"), REFERENCE], '<w:trHeight w:val="600"/>'), 1, 14],
		["with a longer cell before the reference's", 44, row([lines(5, "cell"), REFERENCE]), 5, 14],
		["with a longer cell after the reference's", 44, row([REFERENCE, lines(5, "cell")]), 5, 14],
		["with lines under the reference", 44, row([REFERENCE + lines(5, "cell"), p("side")]), 5, 14],
		["not to split, with a longer cell before the reference's", 44, row([lines(5, "cell"), REFERENCE], "<w:cantSplit/>"), 5, 14],
		["not to split, with a longer cell after the reference's", 44, row([REFERENCE, lines(5, "cell")], "<w:cantSplit/>"), 5, 14],
		["of an exact height", 44, row([p("cell 1"), REFERENCE], '<w:trHeight w:val="600" w:hRule="exact"/>'), 1, 14],
		["with the reference in sideways text", 44, beside, 1, 14],
		["at the top of the page", 0, row([lines(5, "cell"), REFERENCE]), 5, 80],
		["at the top of the page, with a longer cell after the reference's", 0, row([REFERENCE, lines(5, "cell")]), 5, 80]
	]

	it.each(cases)("stay whole above its first lines: a row %s", async (_, before, content, count, noteLines) => {
		const result = await layout((before === 0 ? "" : lines(before)) + table(content, 2) + p("after"), noteLines)
		const body = region(result, 0, Region.BODY)
		const notes = noteTexts(result)

		expect(body.filter(line => line.text.startsWith("cell ")).length).toBe(count)
		expect(body.some(line => line.text.startsWith("after"))).toBe(false)
		// As much of the note as the page takes: no line of it more would fit.
		expect(notes[0]?.[0]).toBe("note 1")
		expect(BOTTOM - Math.max(...region(result, 0, Region.FOOTNOTE).map(line => line.bottom))).toBeLessThan(16)
		expect(notes.flat()).toEqual(Array.from({ length: noteLines }, (__, k) => `note ${k + 1}`))
		expectApart(result, 0)
	})

	it("split above its first line, and move on where not even that fits", async () => {
		const long = await layout(lines(20) + table(row([lines(80, "cell"), REFERENCE]), 2) + p("after"), 50)

		expect(noteTexts(long)[0]).toEqual(["note 1"])
		expect(bodyCount(long, "cell")).toBe(80)
		expect(noteTexts(long).flat().length).toBe(50)
		long.pages.forEach((_, page) => {
			expectApart(long, page)
		})

		const moved = await layout(lines(50) + table(row([lines(5, "cell"), REFERENCE], "<w:cantSplit/>"), 2) + p("after"), 50)

		expect(noteTexts(moved)[0]).toEqual([])
		expect(region(moved, 0, Region.BODY).length).toBe(50)
		expect(noteTexts(moved)[1]?.[0]).toBe("note 1")
	})

	it.each([
		// Lines above the table, lines above the reference, lines of the note: it fits whole under the row's top, but not
		// under the reference.
		[0, 10, 50],
		[0, 30, 25],
		[0, 45, 10],
		[10, 30, 20]
	])("split above its first line with the reference and the lines around it (%i, %i, %i)", async (above, before, noteLines) => {
		const referring = lines(before, "cell") + REFERENCE

		for (const cells of [[referring + lines(60, "under")], [referring, lines(90, "under")], [lines(90, "under"), referring]]) {
			const result = await layout((above === 0 ? "" : lines(above)) + table(row(cells), cells.length) + p("after"), noteLines)
			const body = region(result, 0, Region.BODY)
			const notes = noteTexts(result)

			expect(body.filter(line => line.text.startsWith("cell ")).length).toBe(before)
			expect(body.some(line => line.text.startsWith("ref"))).toBe(true)
			expect(notes[0]?.[0]).toBe("note 1")
			expect(notes.flat().length).toBe(noteLines)
			// No line more would fit above the notes.
			expect((region(result, 0, Region.FOOTNOTE)[0]?.top ?? 0) - Math.max(...body.map(line => line.bottom))).toBeLessThan(16)
			result.pages.forEach((_, page) => {
				expectApart(result, page)
			})
		}
	})

	it("split above the whole note of sideways text where it fits", async () => {
		// The tall line after the 52nd moves on, which leaves room for the note's first line only.
		const tall = '<w:p><w:pPr><w:spacing w:line="2000" w:lineRule="exact"/></w:pPr><w:r><w:t>tall</w:t></w:r></w:p>'
		const content = `<w:tr><w:tc>${lines(52, "cell")}${tall}</w:tc>${sideways(REFERENCE)}</w:tr>`
		const result = await layout(table(content, 2) + p("after"), 4)

		expect(noteTexts(result)).toEqual([["note 1", "note 2", "note 3", "note 4"], []])
		expect(bodyCount(result, "cell")).toBe(52)
		expectApart(result, 0)
	})
})

describe("tables nested in rows with footnotes", () => {
	// Each level lays a table out beside a reference to a note of its own, the innermost cell fills the page.
	async function rowsLaid(depth: number): Promise<number> {
		let body = lines(70, "cell")
		let notes = footnotes(1)

		for (let k = 1; k <= depth; k++) {
			const ref = p("ref", `<w:r><w:footnoteReference w:id="${k}"/></w:r>`)

			body = `${table(`<w:tr><w:tc>${body}</w:tc><w:tc>${ref}</w:tc></w:tr>`, 2)}<w:p/>`
			if (k > 1) notes += `<w:footnote w:id="${k}">${lines(2, "note")}</w:footnote>`
		}

		const laid = vi.spyOn(TableLayout.prototype as unknown as { layRow(...args: unknown[]): unknown }, "layRow")

		try {
			const result = await layOut(buildDocx({ body: `${body}${SECTION}`, footnotes: notes, settings: SETTINGS }))

			expect(bodyCount(result, "cell")).toBe(70)

			return laid.mock.calls.length
		} finally {
			laid.mockRestore()
		}
	}

	it("do not lay the inner tables out twice as often at every level", async () => {
		const more = (await rowsLaid(12)) - (await rowsLaid(11))

		// 4096 more when each level doubles them.
		expect(more).toBeLessThan(100)
	})
})

describe("table rows with space after their paragraphs above footnotes", () => {
	it.each([160, 400])("keep the whole note on the page of its reference (%i twips)", async after => {
		const cells = lines(120, "cell", after)
		const bodies = [
			REFERENCE + table(row([cells])),
			table(row([reference(after) + cells])),
			lines(5) + table(row([cells, reference(after)]), 2),
			p("start") + table(row([lines(2, "side", after), cells + reference(after)]), 2)
		]

		for (const body of bodies) {
			const result = await layout(body + p("after"), 2)
			const page = result.pages.findIndex((_, k) => region(result, k, Region.BODY).some(line => line.text.startsWith("ref")))

			expect(noteTexts(result)).toEqual(result.pages.map((_, k) => (k === page ? ["note 1", "note 2"] : [])))
			// No separator without a note.
			expect(result.pages.map((_, k) => region(result, k, Region.FOOTNOTE).length > 0)).toEqual(
				result.pages.map((_, k) => k === page)
			)
			expect(bodyCount(result, "cell")).toBe(120)
			expectApart(result, page)
		}
	})

	it("end at the notes with a space that would reach into them, where they cannot move on", async () => {
		const merge = (value: string, content: string): string =>
			`<w:tc><w:tcPr><w:vMerge${value === "" ? "" : ` w:val="${value}"`}/></w:tcPr>${content}</w:tc>`
		const merged = (count: number): string =>
			`<w:tr>${merge("restart", lines(count, "cell", 400))}<w:tc>${p("first")}</w:tc></w:tr>` +
			`<w:tr>${merge("", "<w:p/>")}<w:tc>${p("second")}</w:tc></w:tr>`

		// The last line ends at 882, its space at 909: above and under where the notes begin (899).
		for (const rows of [row([reference() + lines(19, "cell", 400), p("side")]), merged(19)]) {
			const result = await layout((rows.includes("first") ? REFERENCE : "") + table(rows, 2) + p("after"), 3)

			expect(noteTexts(result)[0]).toEqual(["note 1", "note 2", "note 3"])
			expect(region(result, 0, Region.BODY).filter(line => line.text.startsWith("cell")).length).toBe(19)
			expect(noteTexts(result).flat().length).toBe(3)
			expectApart(result, 0)
		}
	})
})
