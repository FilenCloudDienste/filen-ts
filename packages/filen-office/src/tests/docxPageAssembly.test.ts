import { describe, expect, it } from "vitest"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic, Region, type DocumentLayout } from "@filen/office/core/docx"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { editHeader, shownType } from "../core/docx/stories/headers"
import { STYLES_PART } from "./docxEditFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { layOut, pageLines, type LineInfo } from "./layoutFixtures"
import { editedLayout, pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// How pages are put together around their text: notes left at the end, the blank page before an odd or even page
// section, the borders and grid of the section a page opened in, and headers and footers laid out again.

const SIZE = '<w:pgSz w:w="12240" w:h="15840"/>'
const margins = (side = 1440): string =>
	`<w:pgMar w:top="1440" w:right="${String(side)}" w:bottom="1440" w:left="${String(side)}" w:header="720" w:footer="720" w:gutter="0"/>`
const lines = (count: number, prefix = "line"): string => Array.from({ length: count }, (_, k) => p(`${prefix} ${String(k)}`)).join("")
const sect = (inner: string): string => `<w:p><w:pPr><w:sectPr>${inner}</w:sectPr></w:pPr></w:p>`
const PAGE_BREAK = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>'
const field = (code: string): string => `<w:fldSimple w:instr=" ${code} "><w:r><w:t>0</w:t></w:r></w:fldSimple>`
const text = (value: string): string => `<w:r><w:t xml:space="preserve">${value}</w:t></w:r>`

function regionLines(layout: DocumentLayout, page: number, region: number): LineInfo[] {
	return pageLines(layout, page).filter(line => line.region === region)
}

function shownIn(layout: DocumentLayout, region: number): string[] {
	return layout.pages.map((_, page) =>
		regionLines(layout, page, region)
			.map(line => line.text)
			.join("|")
	)
}

// The left edge and width of each graphic of a kind on a page.
function graphics(layout: DocumentLayout, page: number, kind: number): number[][] {
	const list = layout.pages[page]
	const out: number[][] = []

	for (let k = 0; k < (list?.graphicCount ?? 0); k++) {
		if (list?.graphicInts[k * GRAPHIC_INTS] !== kind) continue

		const f = k * GRAPHIC_FLOATS

		out.push([list.graphicFloats[f] ?? 0, list.graphicFloats[f + 2] ?? 0])
	}

	return out
}

async function opened(bytes: Uint8Array): Promise<PagedEditor> {
	const { editor } = await pagedEditor(bytes)

	await settleAll(editor)

	return editor
}

describe("a note left at the end of the document", () => {
	const SEPARATORS =
		'<w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>' +
		'<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
	const REFERENCE = '<w:p><w:r><w:t>ref</w:t></w:r><w:r><w:footnoteReference w:id="1"/></w:r></w:p>'
	const noted = (body: string, noteLines: number, section = "", rest: Partial<SyntheticDocx> = {}): SyntheticDocx => ({
		body: `${body}<w:sectPr>${rest.footers === undefined ? "" : '<w:footerReference w:type="default" r:id="rIdF"/>'}${SIZE}${margins()}${section}</w:sectPr>`,
		footnotes: `${SEPARATORS}<w:footnote w:id="1">${lines(noteLines, "note")}</w:footnote>`,
		settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>',
		...rest
	})
	const notes = (layout: DocumentLayout): string[] =>
		layout.pages.flatMap((_, page) =>
			regionLines(layout, page, Region.FOOTNOTE)
				.map(line => line.text)
				.filter(line => line.startsWith("note"))
		)
	const all = (count: number): string[] => Array.from({ length: count }, (_, k) => `note ${String(k)}`)

	it("goes on on pages of its own until it is all shown", async () => {
		for (const count of [31, 80, 200]) {
			const result = await layOut(buildDocx(noted(lines(40) + REFERENCE, count)))

			expect(notes(result)).toEqual(all(count))
			expect(result.pages.length).toBeGreaterThan(1)
		}
	})

	it("counts those pages in page count fields", async () => {
		const result = await layOut(
			buildDocx(noted(lines(40) + REFERENCE, 80, "", { footers: { rIdF: `<w:p>${field("NUMPAGES")}</w:p>` } }))
		)

		expect(shownIn(result, Region.FOOTER)).toEqual(result.pages.map(() => String(result.pages.length)))
	})

	it("goes on in the page's next column first", async () => {
		const result = await layOut(buildDocx(noted(lines(30) + REFERENCE, 40, '<w:cols w:num="2" w:space="720"/>')))

		expect(notes(result)).toEqual(all(40))
		expect(result.pages.length).toBe(1)

		const long = await layOut(buildDocx(noted(lines(30) + REFERENCE, 150, '<w:cols w:num="2" w:space="720"/>')))

		expect(notes(long)).toEqual(all(150))
		expect(long.pages.length).toBe(2)
	})

	// Where the text ends before the page's columns do: at the end of a section, or at a page break.
	it.each([
		["nextPage", false],
		["oddPage", false],
		["nextPage", true]
	])("goes on in the page's next column before a section of type %s (page break: %s)", async (type, pageBreak) => {
		const columns = `${SIZE}${margins()}<w:cols w:num="2" w:space="720"/>`
		const run = `${text("ref")}<w:r><w:footnoteReference w:id="1"/></w:r>`
		const end = pageBreak
			? `<w:p>${run}<w:r><w:br w:type="page"/></w:r></w:p>${sect(columns)}`
			: `<w:p><w:pPr><w:sectPr>${columns}</w:sectPr></w:pPr>${run}</w:p>`
		const at = async (noteLines: number): Promise<DocumentLayout> =>
			await layOut(
				buildDocx({
					body: `${lines(30)}${end}${lines(3, "two")}<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:type w:val="${type}"/>${columns}</w:sectPr>`,
					footnotes: `${SEPARATORS}<w:footnote w:id="1">${lines(noteLines, "note")}</w:footnote>`,
					headers: { rIdH: p("running") },
					settings: '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>'
				})
			)
		const perPage = (layout: DocumentLayout): number[] =>
			layout.pages.map((_, page) => regionLines(layout, page, Region.FOOTNOTE).filter(line => line.text.startsWith("note")).length)
		const lefts = (layout: DocumentLayout, page: number): number =>
			new Set(
				regionLines(layout, page, Region.FOOTNOTE)
					.filter(line => line.text.startsWith("note"))
					.map(line => line.x)
			).size

		const short = await at(40)

		expect(notes(short)).toEqual(all(40))
		expect(perPage(short)[0]).toBe(40)
		expect(lefts(short, 0)).toBe(2)
		expect(shownIn(short, Region.HEADER)).toEqual(short.pages.map((_, page) => (page === short.pages.length - 1 ? "running" : "")))

		// What the page does not take fills both columns of the next one, also the one inserted before an odd page.
		const long = await at(140)

		expect(notes(long)).toEqual(all(140))
		expect(perPage(long).filter(count => count > 0).length).toBe(2)
		expect(lefts(long, 1)).toBe(2)
	})

	// A note's lines break anew in a column of another width: it goes on at the text that comes next, not at a height.
	it.each([
		["the wide one first", "6000", "3000"],
		["the narrow one first", "3000", "6000"]
	])("loses no text over columns of two widths (%s)", async (_, first, second) => {
		const words = Array.from({ length: 400 }, (__, k) => `w${String(k)}w`)
		const cols = `<w:cols w:num="2" w:equalWidth="0"><w:col w:w="${first}" w:space="360"/><w:col w:w="${second}"/></w:cols>`
		const reference = `${text("ref")}<w:r><w:footnoteReference w:id="1"/></w:r>`
		const pr = `${SIZE}${margins()}${cols}`
		const endings = {
			"next page": `<w:p><w:pPr><w:sectPr>${pr}</w:sectPr></w:pPr>${reference}</w:p>${lines(3)}`,
			"page break": `<w:p>${reference}<w:r><w:br w:type="page"/></w:r></w:p>${lines(3)}`,
			overflow: `<w:p>${reference}</w:p>${lines(60)}`,
			end: `<w:p>${reference}</w:p>`
		}

		for (const [name, ending] of Object.entries(endings)) {
			const layout = await layOut(
				buildDocx({
					body: `${lines(38)}${ending}<w:sectPr>${pr}</w:sectPr>`,
					footnotes: `${SEPARATORS}<w:footnote w:id="1">${p(words.join(" "))}</w:footnote>`
				})
			)
			const shown = shownIn(layout, Region.FOOTNOTE).join("|").match(/w\d+w/gu) ?? []

			expect([...new Set(shown)], name).toEqual(words)
			// A line's words at most are shown twice where the width changes.
			expect(shown.length - words.length, name).toBeLessThan(12)
		}
	})

	it("stops at the page limit", async () => {
		const result = await layOut(buildDocx(noted(lines(40) + REFERENCE, 200)), { maxPages: 2 })

		expect(result.pages.length).toBe(2)
		expect(result.final).toBe(true)
	})

	it("does not add pages that show nothing of it", async () => {
		// The header leaves no room below the notes' separator; paragraphs, the separator's too, keep space after them.
		const header = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:trPr><w:trHeight w:val="14000"/></w:trPr><w:tc><w:tcPr/>${p("tall")}</w:tc></w:tr></w:tbl>${p("")}`
		const spaced = (section = "", second = ""): SyntheticDocx => {
			const doc = noted(p("one") + REFERENCE + second, 1, section)

			return {
				...doc,
				body: (doc.body ?? "").replace("<w:sectPr>", '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/>'),
				footnotes: `${doc.footnotes ?? ""}<w:footnote w:id="2">${lines(3, "note other")}</w:footnote>`,
				headers: { rIdH: header },
				parts: [
					STYLES_PART(
						'<w:docDefaults><w:pPrDefault><w:pPr><w:spacing w:after="200" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
					)
				],
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
			}
		}
		const columns = [
			"",
			'<w:cols w:num="2" w:space="720"/>',
			'<w:cols w:num="2" w:equalWidth="0"><w:col w:w="2000" w:space="720"/><w:col w:w="6640"/></w:cols>',
			'<w15:footnoteColumns w15:val="3"/>'
		]

		for (const section of columns) {
			const one = await layOut(buildDocx(spaced(section)), { maxPages: 50 })

			expect(notes(one)).toEqual(all(1))
			expect(one.pages.length).toBeLessThan(4)
			expect(one.final).toBe(true)

			// Another note waiting behind the space is shown.
			const two = await layOut(buildDocx(spaced(section, REFERENCE.replace('w:id="1"', 'w:id="2"'))), { maxPages: 50 })

			expect(notes(two)).toEqual([...all(1), "note other 0", "note other 1", "note other 2"])
			expect(two.pages.length).toBeLessThan(15)
			expect(two.final).toBe(true)

			// Its last pages come back as they were.
			const before = pageDigest(two)
			const last = two.pages.length - 1

			expect(two.evict(last)?.resident).toBe(false)
			expect(two.restore(last, last)).toEqual([last])
			expect(pageDigest(two)).toEqual(before)
		}
	})

	it("does not take a page for the space after its last line", async () => {
		const spacing =
			'<w:docDefaults><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>'
		const result = await layOut(
			buildDocx(
				noted(Array.from({ length: 28 }, () => p("a")).join("") + REFERENCE, 1, "", {
					parts: [STYLES_PART(spacing)],
					relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }]
				})
			)
		)

		expect(notes(result)).toEqual(all(1))
		expect(result.pages.length).toBe(1)
	})

	it("has the separator and lines of its section's document grid after an edit too", async () => {
		const grid = (pitch: number): string => `<w:docGrid w:type="lines" w:linePitch="${String(pitch)}"/>`
		const second = REFERENCE.replace('w:id="1"', 'w:id="2"')
		// The first section's note goes on on the second one's first page.
		const doc = noted(
			`${lines(35)}${REFERENCE}${sect(`${SIZE}${margins()}${grid(312)}`)}${lines(60, "two")}${second}${lines(60, "three")}`,
			30,
			grid(500)
		)
		const edited = await editedLayout(
			buildDocx({ ...doc, footnotes: `${doc.footnotes ?? ""}<w:footnote w:id="2">${lines(3, "note other")}</w:footnote>` })
		)
		const { layout, session } = edited

		for (const word of ["two 0", "two 40", "three 5"]) {
			let at = -1

			session.state.doc.descendants((node, pos) => {
				if (node.isTextblock && node.textContent === word) at = pos + 1
			})

			await edited.edit(session.state.tr.insertText("x", at))
			expect(edited.last.restart).toBeGreaterThan(0)
			expect(pageDigest(layout)).toEqual(await savedDigest(await edited.save()))
		}
	})

	it("follows edits that make those pages come and go", async () => {
		const edited = await editedLayout(buildDocx(noted(lines(10) + REFERENCE, 25)))

		expect(edited.layout.pages.length).toBe(1)

		await edited.edit(edited.session.state.tr.insertText("more ".repeat(500), 1))
		expect(edited.layout.pages.length).toBe(2)
		expect(notes(edited.layout)).toEqual(all(25))
		expect(pageDigest(edited.layout)).toEqual(await savedDigest(await edited.save()))

		await edited.edit(edited.session.state.tr.delete(1, 2501))
		expect(edited.layout.pages.length).toBe(1)
		expect(pageDigest(edited.layout)).toEqual(await savedDigest(await edited.save()))
	})
})

describe("the blank page before a section starting on an odd page", () => {
	const BORDERS = '<w:pgBorders w:offsetFrom="page"><w:left w:val="single" w:sz="8" w:space="24"/></w:pgBorders>'
	const FIRST_BORDERS = BORDERS.replace("<w:pgBorders ", '<w:pgBorders w:display="firstPage" ')
	const REFERENCES =
		'<w:headerReference w:type="default" r:id="rIdD"/><w:headerReference w:type="first" r:id="rIdT"/><w:footerReference w:type="default" r:id="rIdF"/>'
	// Section A, then B on an odd page with a first page, a footer, borders and columns of its own.
	const spec = (first: string, second: string, size = SIZE): SyntheticDocx => ({
		body: `${first}${sect(`${size}${margins()}`)}${second}<w:sectPr>${REFERENCES}<w:type w:val="oddPage"/>${size}${margins()}${BORDERS}<w:cols w:num="2" w:sep="1" w:space="720"/><w:titlePg/></w:sectPr>`,
		headers: { rIdD: p("running"), rIdT: p("CHAPTER") },
		footers: { rIdF: `<w:p>${field("PAGE")}</w:p>` }
	})

	it("shows nothing, and the section's first page its first header", async () => {
		const result = await layOut(buildDocx(spec(p("one"), lines(150, "two"))))

		expect(result.pages.map(page => page.number)).toEqual([1, 2, 3, 4])
		expect(pageLines(result, 1)).toEqual([])
		expect(result.pages[1]?.graphicCount).toBe(0)
		expect(shownIn(result, Region.HEADER)).toEqual(["", "", "CHAPTER", "running"])
		expect(shownIn(result, Region.FOOTER)).toEqual(["", "", "", "4"])
		expect(graphics(result, 2, PageGraphic.BORDER).length).toBe(1)
		expect(graphics(result, 2, PageGraphic.COLUMN_SEPARATOR).length).toBe(1)
	})

	// The section's first page keeps its own header and footer, which the page before it does not take.
	it.each([
		["", "running", "3"],
		["<w:titlePg/>", "CHAPTER", ""]
	])("has a header and footer when a note of the section before goes on on it (%s)", async (titlePage, header, footer) => {
		const reference = `<w:p><w:pPr><w:sectPr>${SIZE}${margins()}</w:sectPr></w:pPr>${text("ref")}<w:r><w:footnoteReference w:id="1"/></w:r></w:p>`
		const editor = await opened(
			buildDocx({
				body: `${lines(40)}${reference}${lines(60, "two")}<w:sectPr>${REFERENCES}<w:type w:val="oddPage"/>${SIZE}${margins()}${FIRST_BORDERS}${titlePage}</w:sectPr>`,
				headers: { rIdD: p("running"), rIdT: p("CHAPTER") },
				footers: { rIdF: `<w:p>${field("PAGE")}</w:p>` },
				footnotes: `<w:footnote w:id="1">${lines(31, "note")}</w:footnote>`
			})
		)
		const { layout } = editor

		expect(regionLines(layout, 1, Region.FOOTNOTE).at(-1)?.text).toBe("note 30")
		expect(shownIn(layout, Region.HEADER)).toEqual(["", "running", header, "running"])
		expect(shownIn(layout, Region.FOOTER)).toEqual(["", "2", footer, "4"])
		expect([1, 2].map(page => shownType(editor, page)?.type)).toEqual(["default", titlePage === "" ? "default" : "first"])
		expect([1, 2, 3].map(page => graphics(layout, page, PageGraphic.BORDER).length)).toEqual([0, 1, 0])

		const before = pageDigest(layout)

		layout.evict(1)
		expect(layout.restore(1, 1)).toEqual([1])
		expect(pageDigest(layout)).toEqual(before)
		editor.dispose()
	})

	it("is not taken for the section's first page, nor shows a header to edit", async () => {
		const editor = await opened(buildDocx(spec(p("one"), lines(150, "two"))))

		expect([0, 1, 2, 3].map(page => shownType(editor, page)?.type)).toEqual(["default", undefined, "first", "default"])
		expect(editHeader(editor, "header", 1)).toBe(false)
		expect(editHeader(editor, "header", 2)).toBe(true)
		expect(editor.session.state.doc.textContent).toBe("CHAPTER")
		editor.dispose()
	})

	it("is laid out again alone as it was after an edit brought it", async () => {
		const first = Array.from({ length: 2 }, (_, k) => `${k === 0 ? "" : PAGE_BREAK}${p(`a ${String(k)}`)}`).join("")
		const edited = await editedLayout(buildDocx(spec(first, lines(250, "two"))))
		const { layout, session } = edited

		expect(layout.pages.map(page => page.section)).toEqual([0, 0, 1, 1, 1])

		// Section A takes a third page: the fourth is blank, and what started there moved on.
		await edited.edit(session.state.tr.insertText("more ".repeat(1200), 1))
		expect(layout.pages.map(page => page.section)).toEqual([0, 0, 0, 1, 1, 1, 1])
		expect(pageLines(layout, 3)).toEqual([])

		const before = pageDigest(layout)

		expect(layout.evict(3)?.resident).toBe(false)
		expect(layout.peek(3)?.text.lineCount).toBe(0)
		expect(layout.restore(3, 3)).toEqual([3])
		expect(pageDigest(layout)).toEqual(before)

		// A run starting at it.
		for (const page of [3, 4, 5]) layout.evict(page)

		expect(layout.restore(3, 6)).toEqual([3, 4, 5])
		expect(pageDigest(layout)).toEqual(before)
		expect(before).toEqual(await savedDigest(await edited.save()))
	})
})

describe("a section with a first page starting below or beside another's text", () => {
	const REFERENCES = '<w:headerReference w:type="default" r:id="rIdD"/><w:headerReference w:type="first" r:id="rIdT"/>'
	const COLUMNS = '<w:cols w:num="2" w:space="720"/>'
	const starting = (type: string, first: string, columns = ""): Uint8Array =>
		buildDocx({
			body: `${first}${sect(`${SIZE}${margins()}${columns}`)}${lines(150, "two")}<w:sectPr>${REFERENCES}<w:type w:val="${type}"/>${SIZE}${margins()}${columns}<w:titlePg/></w:sectPr>`,
			headers: { rIdD: p("running"), rIdT: p("CHAPTER") }
		})
	const own = (layout: DocumentLayout, page: number): number =>
		regionLines(layout, page, Region.BODY).filter(line => line.text.startsWith("two")).length

	it("shows its running header on the next page, and that one to edit", async () => {
		const full = regionLines(
			await layOut(buildDocx({ body: `${lines(200)}<w:sectPr>${SIZE}${margins()}</w:sectPr>` })),
			0,
			Region.BODY
		).length

		// The last fills the page with its break: none of the section's text fits below.
		for (const [type, first, columns] of [
			["continuous", p("one"), ""],
			["nextColumn", p("one"), COLUMNS],
			["continuous", lines(full - 1, "one"), ""]
		] as const) {
			const editor = await opened(starting(type, first, columns))
			const layout = editor.layout

			expect(own(layout, 0) > 0).toBe(first === p("one"))
			expect(shownIn(layout, Region.HEADER)).toEqual(layout.pages.map((_, page) => (page === 0 ? "" : "running")))
			expect(layout.pages.length).toBeGreaterThan(1)
			expect(layout.pages.map((_, page) => shownType(editor, page)?.type)).toEqual(layout.pages.map(() => "default"))
			expect(editHeader(editor, "header", 1)).toBe(true)
			expect(editor.session.state.doc.textContent).toBe("running")
			editor.dispose()
		}
	})

	it("shows its first header where it starts a page", async () => {
		const editor = await opened(starting("nextPage", p("one")))

		expect(shownIn(editor.layout, Region.HEADER).slice(0, 3)).toEqual(["", "CHAPTER", "running"])
		expect([0, 1, 2].map(page => shownType(editor, page)?.type)).toEqual(["default", "first", "default"])

		const session = editor.session
		const firsts = async (): Promise<number[]> => {
			await settleAll(editor)

			const types = editor.layout.pages.map((_, page) => shownType(editor, page)?.type)

			expect(types.map(type => type === "first")).toEqual(shownIn(editor.layout, Region.HEADER).map(line => line === "CHAPTER"))

			return types.flatMap((type, page) => (type === "first" ? [page] : []))
		}

		// That page laid out again alone.
		let inside = 1

		for (let k = 0; k < 20; k++) inside += session.state.doc.child(k).nodeSize

		session.dispatch(session.state.tr.insertText("x", inside))
		expect(await firsts()).toEqual([1])

		session.dispatch(session.state.tr.insertText("more ".repeat(1200), 1))
		expect((await firsts())[0]).toBeGreaterThan(1)
		editor.dispose()
	})
})

describe("a page two sections share", () => {
	it("keeps the borders around the text of the section it opened in", async () => {
		const borders =
			'<w:pgBorders w:offsetFrom="text"><w:left w:val="single" w:sz="8" w:space="4"/><w:right w:val="single" w:sz="8" w:space="4"/></w:pgBorders>'

		for (const side of [2880, 720]) {
			const result = await layOut(
				buildDocx({
					body: `${p("one")}${PAGE_BREAK}${p("two")}${sect(`${SIZE}${margins()}${borders}`)}${p("three")}<w:sectPr><w:type w:val="continuous"/>${SIZE}${margins(side)}</w:sectPr>`
				})
			)

			expect(result.pages.length).toBe(2)
			expect(graphics(result, 0, PageGraphic.BORDER).length).toBe(2)
			expect(graphics(result, 1, PageGraphic.BORDER)).toEqual(graphics(result, 0, PageGraphic.BORDER))
		}
	})
})

describe("headers and footers laid out again", () => {
	const GRIDS = [
		['<w:docGrid w:type="linesAndChars" w:linePitch="312" w:charSpace="4096"/>', '<w:docGrid w:type="lines" w:linePitch="600"/>'],
		['<w:docGrid w:type="lines" w:linePitch="312"/>', ""]
	] as const

	it("use the document grid of their own section", async () => {
		for (const [first, last] of GRIDS) {
			const spec = (code: string): SyntheticDocx => ({
				body: `${p("one")}${sect(`<w:headerReference w:type="default" r:id="rIdH"/>${SIZE}${margins()}${first}`)}${lines(100, "two")}<w:sectPr>${SIZE}${margins()}${last}</w:sectPr>`,
				headers: { rIdH: `<w:p>${text("Page count ")}${field(code)}</w:p>` }
			})
			const kept = await layOut(buildDocx(spec("PAGE")))
			const again = await layOut(buildDocx(spec("NUMPAGES")))
			const shape = (layout: DocumentLayout): number[][] =>
				layout.pages.map((_, page) => regionLines(layout, page, Region.HEADER).flatMap(line => [line.top, line.bottom, line.width]))

			expect(shownIn(again, Region.HEADER)[0]).toBe(`Page count ${String(again.pages.length)}`)
			expect(shape(again)).toEqual(shape(kept))
		}
	})

	// Five pages with a plain footer; the field inserted at its end.
	const PLAIN = buildDocx({
		body: `${[0, 1, 2, 3, 4].map(k => `${k === 0 ? "" : PAGE_BREAK}${p(`page ${String(k)}`)}`).join("")}<w:sectPr><w:footerReference w:type="default" r:id="rIdF"/>${SIZE}${margins()}</w:sectPr>`,
		footers: { rIdF: p("Foot ") }
	})
	const inserted = async (command: "insert.pageNumber" | "insert.pageCount"): Promise<PagedEditor> => {
		const { editor } = await pagedEditor(PLAIN)

		await settleAll(editor)
		expect(editHeader(editor, "footer", 0)).toBe(true)
		expect(await editor.execute({ type: command })).toBe(true)
		await settleAll(editor)
		editor.exitStory()

		return editor
	}

	it("show a page number inserted into them on the pages later edits move", async () => {
		for (const evicted of [false, true]) {
			const editor = await inserted("insert.pageNumber")
			const layout = editor.layout

			expect(shownIn(layout, Region.FOOTER)).toEqual(["1Foot ", "2Foot ", "3Foot ", "4Foot ", "5Foot "])

			if (evicted) for (let page = 0; page < 5; page++) layout.evict(page)

			editor.session.dispatch(editor.session.state.tr.insertText("more ".repeat(1200), 1))
			await settleAll(editor)
			expect(shownIn(layout, Region.FOOTER)).toEqual(layout.pages.map((_, page) => `${String(page + 1)}Foot `))
			expect(layout.pages.length).toBeGreaterThan(5)
			editor.dispose()
		}
	})

	it("show a page count inserted into them on the pages before later edits", async () => {
		const editor = await inserted("insert.pageCount")
		const layout = editor.layout

		expect(shownIn(layout, Region.FOOTER)).toEqual(layout.pages.map(() => "5Foot "))

		const session = editor.session

		session.dispatch(session.state.tr.insertText("more ".repeat(1200), session.state.doc.content.size - 1))
		await settleAll(editor)
		expect(layout.pages.length).toBeGreaterThan(5)
		expect(shownIn(layout, Region.FOOTER)).toEqual(layout.pages.map(() => `${String(layout.pages.length)}Foot `))
		editor.dispose()
	})
})
