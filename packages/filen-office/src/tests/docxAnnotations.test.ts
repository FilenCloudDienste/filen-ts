import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "@filen/office/core/opc"
import {
	DOCX_MARKUP_FILTER_ALL,
	DocxEngine,
	RECT_FLOATS,
	markupInfo,
	parseDocxMarkupMode,
	revisionColor,
	type DocxAnnotations,
	type DocxOpenOptions,
	type DocxRevisionKind,
	type DocxPageData
} from "@filen/office/dom/docx"
// The pure layout helpers by their own module: the React index needs the DOM typings.
import { indexAnnotations, placeBalloons } from "../react/docx/annotations/layout"
import { StoryPart } from "../core/docx/model/part"
import { CORPUS_DIR } from "./corpusDir"
import { buildDocx } from "./docxSynthetic"
import { engineServices } from "./engineFixtures"

// Every character half an em wide, so positions inside a line are exact multiples.
async function open(
	bytes: Uint8Array,
	options: DocxOpenOptions = {}
): Promise<{ annotations: DocxAnnotations | null; pages: DocxPageData[]; counts: { comments?: number; revisions?: number } }> {
	const pages: DocxPageData[] = []
	let counts = {}
	const engine = new DocxEngine(
		bytesSource(bytes),
		engineServices(),
		event => {
			if (event.type === "pages") for (const page of event.pages) pages[page.index] = page
			if (event.type === "opened") counts = { comments: event.info.comments, revisions: event.info.revisions }
		},
		options
	)

	await engine.run()

	const annotations = await engine.annotations()

	engine.close()

	return { annotations, pages, counts }
}

const W15 = "http://schemas.microsoft.com/office/word/2012/wordml"

const REVIEWED = buildDocx({
	body:
		'<w:p><w:r><w:t xml:space="preserve">Hello </w:t></w:r><w:commentRangeStart w:id="1"/><w:r><w:t>world</w:t></w:r>' +
		'<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r><w:r><w:t xml:space="preserve"> again</w:t></w:r></w:p>' +
		'<w:p><w:ins w:id="10" w:author="Bob" w:date="2024-01-02T03:04:05Z"><w:r><w:t>Inserted</w:t></w:r></w:ins>' +
		'<w:r><w:t xml:space="preserve"> kept </w:t></w:r>' +
		'<w:del w:id="11" w:author="Carol" w:date="2024-01-02T03:04:05Z"><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>' +
		'<w:p><w:r><w:rPr><w:b/><w:rPrChange w:id="12" w:author="Bob" w:date="2024-01-03T00:00:00Z"><w:rPr/></w:rPrChange></w:rPr>' +
		"<w:t>Bolded</w:t></w:r></w:p>",
	comments:
		'<w:comment w:id="1" w:author="Alice" w:initials="A" w:date="2024-01-01T00:00:00Z"><w:p w14:paraId="00000001">' +
		'<w:r><w:t xml:space="preserve">Nice </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>point</w:t></w:r></w:p></w:comment>' +
		'<w:comment w:id="2" w:author="Bob" w:date="2024-01-01T01:00:00Z"><w:p><w:r><w:t>Agreed</w:t></w:r></w:p>' +
		// commentsExtended keys a comment on its last paragraph.
		'<w:p w14:paraId="00000002"/></w:comment>',
	commentsExtended:
		`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w15:commentsEx xmlns:w15="${W15}">` +
		'<w15:commentEx w15:paraId="00000001" w15:done="1"/><w15:commentEx w15:paraId="00000002" w15:paraIdParent="00000001" w15:done="0"/>' +
		"</w15:commentsEx>"
})

// The x and width a text range of one line gets with every character equally wide.
function lineMetrics(page: DocxPageData, source: number): { x: number; char: number } {
	for (let line = 0; line < page.lineCount; line++) {
		if (page.lineInts[line * 7 + 5] !== source) continue

		const start = page.lineInts[line * 7 + 2] ?? 0
		const end = page.lineInts[line * 7 + 3] ?? 0

		return { x: page.lineFloats[line * 5 + 3] ?? 0, char: (page.lineFloats[line * 5 + 4] ?? 0) / Math.max(1, end - start) }
	}

	throw new Error("no line")
}

describe("docx annotations", () => {
	it("underlines a comment's text only where the underline's kind is given", async () => {
		const run = (u: string): string => `<w:r><w:rPr>${u}</w:rPr><w:t>x</w:t></w:r>`
		const { annotations } = await open(
			buildDocx({
				body: '<w:p><w:r><w:t>x</w:t></w:r><w:r><w:commentReference w:id="1"/></w:r></w:p>',
				comments: `<w:comment w:id="1" w:author="Alice"><w:p>${run('<w:u w:val="single"/>')}${run('<w:u w:color="FF0000"/>')}</w:p></w:comment>`
			})
		)

		expect(annotations?.comments[0]?.paragraphs[0]?.map(entry => entry.underline)).toEqual([true, false])
	})

	it("reports comments with their thread, text and anchor boxes", async () => {
		const { annotations, pages, counts } = await open(REVIEWED)

		expect(counts).toEqual({ comments: 2, revisions: 3 })
		expect(annotations?.authors).toEqual(["Alice", "Bob", "Carol"])

		const [first, reply] = annotations?.comments ?? []

		expect(first).toMatchObject({
			id: "1",
			author: 0,
			initials: "A",
			date: "2024-01-01T00:00:00",
			parent: -1,
			done: true,
			rectCount: 1
		})
		expect(first?.paragraphs).toEqual([
			[
				{ text: "Nice ", bold: false, italic: false, underline: false, strike: false },
				{ text: "point", bold: true, italic: false, underline: false, strike: false }
			]
		])
		expect(reply).toMatchObject({ id: "2", author: 1, parent: 0, done: false, rectCount: 0 })
		// The empty paragraph at its end is dropped.
		expect(reply?.paragraphs).toHaveLength(1)

		const page = pages[0]

		if (page === undefined || annotations === null || annotations === undefined || first === undefined) throw new Error("not laid out")

		const { x, char } = lineMetrics(page, 0)
		const at = first.firstRect * RECT_FLOATS

		expect(annotations.rectPages[first.firstRect]).toBe(0)
		// "Hello " before it, "world" its text.
		expect(annotations.rectFloats[at]).toBeCloseTo(x + 6 * char, 3)
		expect(annotations.rectFloats[at + 2]).toBeCloseTo(5 * char, 3)
	})

	it("reports tracked changes as the view lays them out", async () => {
		const final = await open(REVIEWED)
		const markup = await open(REVIEWED, { view: "markup" })
		const kinds = (annotations: DocxAnnotations | null | undefined): string[] =>
			annotations?.revisions.map(revision => `${revision.kind}:${revision.target}:${revision.author}`) ?? []

		expect(kinds(final.annotations)).toEqual(["insertion:text:1", "deletion:text:2", "formatting:text:1"])
		expect(final.annotations?.revisions.map(revision => revision.text)).toEqual(["Inserted", "gone", ""])
		expect(final.annotations?.revisions[2]?.properties).toEqual(["b"])

		const width = (annotations: DocxAnnotations | null | undefined, index: number): number => {
			const revision = annotations?.revisions[index]

			return revision === undefined ? -1 : (annotations?.rectFloats[revision.firstRect * RECT_FLOATS + 2] ?? -1)
		}

		// Accepted, the deletion is a point where its text was; laid out inline, it has the text's width.
		expect(final.annotations?.revisions[1]?.rectCount).toBe(1)
		expect(width(final.annotations, 1)).toBe(0)
		expect(width(markup.annotations, 1)).toBeGreaterThan(0)
		expect(width(markup.annotations, 0)).toBeCloseTo(width(final.annotations, 0), 3)
	})

	it("indexes threads, formatting and change bars per page", async () => {
		const { annotations } = await open(REVIEWED)

		if (annotations === null) throw new Error("closed")

		const index = indexAnnotations(annotations)
		const page = index.pages.get(0)

		expect(index.threads[0]).toEqual({ comment: 0, replies: [1] })
		expect(index.threads[1]).toBeUndefined()
		expect(page?.threads.map(thread => thread.index)).toEqual([0])
		expect(page?.formatting.map(change => change.index)).toEqual([2])
		// The two changed lines touch: one bar over both.
		expect(page?.bars.length).toBe(2)
		expect(page?.bars[1] ?? 0).toBeGreaterThan(0)
	})

	it("marks a deleted paragraph's place when changes show accepted", async () => {
		const bytes = buildDocx({
			body:
				"<w:p><w:r><w:t>Kept before</w:t></w:r></w:p>" +
				'<w:p><w:pPr><w:rPr><w:del w:id="1" w:author="Bob" w:date="2024-01-01T00:00:00Z"/></w:rPr></w:pPr>' +
				'<w:del w:id="2" w:author="Bob" w:date="2024-01-01T00:00:00Z"><w:r><w:delText>Gone</w:delText></w:r></w:del></w:p>' +
				"<w:p><w:r><w:t>Kept after</w:t></w:r></w:p>"
		})
		const { annotations } = await open(bytes)

		expect(annotations?.revisions.length).toBe(2)
		expect(annotations?.revisions.every(revision => revision.rectCount === 1)).toBe(true)
	})

	it("shows a comment's symbol-font characters as the characters they draw", async () => {
		const bytes = buildDocx({
			body: '<w:p><w:commentRangeStart w:id="1"/><w:r><w:t>Text</w:t></w:r><w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r></w:p>',
			comments:
				'<w:comment w:id="1" w:author="A"><w:p><w:r><w:t xml:space="preserve">Done </w:t></w:r><w:r><w:sym w:font="Wingdings" w:char="F0FC"/></w:r></w:p></w:comment>'
		})
		const { annotations } = await open(bytes)

		expect(annotations?.comments[0]?.paragraphs[0]?.map(run => run.text).join("")).toBe("Done \u2713")
	})

	it("places a comment after a MACROBUTTON at the text it covers", async () => {
		const field =
			'<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> MACROBUTTON NoMacro ab </w:instrText></w:r>' +
			'<w:r><w:fldChar w:fldCharType="end"/></w:r>'
		const bytes = buildDocx({
			// Drawn "qababab": the button's "ab", then the commented "ab". Read without the button's text, the paragraph
			// ("qabab") is found at the start of the drawn text and the comment two characters early.
			body:
				`<w:p><w:r><w:t>q</w:t></w:r>${field}<w:commentRangeStart w:id="1"/><w:r><w:t>ab</w:t></w:r>` +
				'<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r><w:r><w:t>ab</w:t></w:r></w:p>',
			comments: '<w:comment w:id="1" w:author="A"><w:p><w:r><w:t>Note</w:t></w:r></w:p></w:comment>'
		})
		const { annotations, pages } = await open(bytes)
		const page = pages[0]
		const comment = annotations?.comments[0]

		if (page === undefined || annotations === null || annotations === undefined || comment === undefined)
			throw new Error("not laid out")

		const { x, char } = lineMetrics(page, 0)
		const at = comment.firstRect * RECT_FLOATS

		expect(comment.rectCount).toBe(1)
		expect(annotations.rectFloats[at]).toBeCloseTo(x + 3 * char, 3)
		expect(annotations.rectFloats[at + 2]).toBeCloseTo(2 * char, 3)
	})

	it("returns nothing to place for a document without annotations", async () => {
		const { annotations, counts } = await open(buildDocx({ body: "<w:p><w:r><w:t>Plain</w:t></w:r></w:p>" }))

		expect(counts).toEqual({ comments: 0, revisions: 0 })
		expect(annotations?.comments).toEqual([])
		expect(annotations?.revisions).toEqual([])
	})

	it("keeps the annotations of a retained document", async () => {
		const { annotations } = await open(REVIEWED, { retain: true })

		expect(annotations?.comments).toHaveLength(2)
	})
})

const CHANGED = 'w:author="Bob" w:date="2024-01-01T00:00:00Z"'

function para(text: string, pPr = ""): string {
	return `<w:p>${pPr}${text === "" ? "" : `<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`}</w:p>`
}

function centred(text: string): string {
	return para(text, `<w:pPr><w:jc w:val="center"/><w:pPrChange w:id="1" ${CHANGED}><w:pPr/></w:pPrChange></w:pPr>`)
}

function cell(inner: string, tcPr = ""): string {
	return `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${tcPr}</w:tcPr>${inner}</w:tc>`
}

function row(cells: string, change?: "ins" | "del"): string {
	return `<w:tr>${change === undefined ? "" : `<w:trPr><w:${change} w:id="2" ${CHANGED}/></w:trPr>`}${cells}</w:tr>`
}

function table(rows: string, columns = 1, changed = false): string {
	return (
		`<w:tbl><w:tblPr><w:tblW w:w="${String(3000 * columns)}" w:type="dxa"/>` +
		`${changed ? `<w:tblPrChange w:id="3" ${CHANGED}><w:tblPr/></w:tblPrChange>` : ""}</w:tblPr>` +
		`<w:tblGrid>${'<w:gridCol w:w="3000"/>'.repeat(columns)}</w:tblGrid>${rows}</w:tbl>`
	)
}

// The text of every line, in reading order, that a change bar stands beside (`formatting`: formatting changes' only).
async function barred(body: string, options: DocxOpenOptions = {}, formatting = false): Promise<string[]> {
	const { annotations, pages } = await open(buildDocx({ body }), options)

	if (annotations === null) throw new Error("closed")

	const index = indexAnnotations(annotations, { ...DOCX_MARKUP_FILTER_ALL, insertionsDeletions: !formatting })

	return pages.flatMap(page => {
		const bars = index.pages.get(page.index)?.bars ?? new Float32Array(0)
		const out: string[] = []

		for (let line = 0; line < page.lineCount; line++) {
			const middle = (page.lineFloats[line * 5] ?? 0) + (page.lineFloats[line * 5 + 1] ?? 0) / 2

			for (let bar = 0; bar < bars.length; bar += 2) {
				if (middle < (bars[bar] ?? 0) || middle > (bars[bar] ?? 0) + (bars[bar + 1] ?? 0)) continue

				const text = page.sourceTexts[page.lineInts[line * 7 + 5] ?? -1] ?? ""

				out.push(text.slice(page.lineInts[line * 7 + 2], page.lineInts[line * 7 + 3]))
			}
		}

		return out
	})
}

describe("change bars of changed blocks", () => {
	const both = async (body: string): Promise<string[][]> => [await barred(body), await barred(body, { view: "markup" })]

	it("stand beside a changed paragraph alone", async () => {
		expect(await both(para("Before") + centred("Changed") + para("After"))).toEqual([["Changed"], ["Changed"]])
		expect(await both(centred("Changed") + para("After", "<w:pPr><w:pageBreakBefore/></w:pPr>"))).toEqual([["Changed"], ["Changed"]])
		// An empty one too: its own line, not the next one.
		expect(await both(para("Before") + centred("") + para("After"))).toEqual([[""], [""]])
	})

	it("stand beside the rows of a changed row or table alone", async () => {
		const rows = row(cell(para("one"))) + row(cell(para("two")))

		expect(await both(table(rows + row(cell(para("three")), "ins")) + para("After"))).toEqual([["three"], ["three"]])
		expect(await both(table(rows, 1, true) + para("After"))).toEqual([
			["one", "two"],
			["one", "two"]
		])
		expect(await both(table(row(cell(table(rows, 1, true) + para("inner"))) + row(cell(para("last")))) + para("After"))).toEqual([
			["one", "two"],
			["one", "two"]
		])
	})

	it("reach every row laid out when the first or last paragraphs of the block are not", async () => {
		const kept = row(cell(para("one"))) + row(cell(para("two")))
		const gone = row(cell(para("gone")), "del")

		// The deleted row's own mark is where the row was: beside what follows it.
		expect(await barred(table(kept + gone, 1, true) + para("After"), {}, true)).toEqual(["one", "two"])
		expect(await barred(table(gone + kept, 1, true) + para("After"), {}, true)).toEqual(["one", "two"])
		expect(await barred(table(kept + gone, 1, true) + para("After"), { view: "markup" }, true)).toEqual(["one", "two", "gone"])

		// The last cell continues the merged one above it, which is where its text is.
		const merged =
			row(cell(para("one")) + cell(para("tall"), '<w:vMerge w:val="restart"/>')) +
			row(cell(para("two")) + cell(para(""), "<w:vMerge/>"))

		expect(await both(table(merged, 2, true) + para("After"))).toEqual([
			["one", "tall", "two"],
			["one", "tall", "two"]
		])

		// As does the first cell of an inserted row.
		const inserted =
			row(cell(para("tall"), '<w:vMerge w:val="restart"/>') + cell(para("one"))) +
			row(cell(para(""), "<w:vMerge/>") + cell(para("two") + para("three")), "ins")

		expect(await both(table(inserted, 2) + para("After"))).toEqual([
			["two", "three"],
			["two", "three"]
		])
	})

	it("stand beside the row of a changed cell that is not laid out", async () => {
		const change = `<w:tcPrChange w:id="4" ${CHANGED}><w:tcPr/></w:tcPrChange>`
		const rows = (first: string, last: string): string =>
			row(cell(para("one")) + cell(para("tall"), `<w:vMerge w:val="restart"/>${first}`)) + row(cell(para("two")) + last)
		const merged = cell(para(""), `<w:vMerge/>${change}`)

		expect(await both(table(rows("", merged), 2) + para("After"))).toEqual([["two"], ["two"]])
		expect(await both(table(rows("", `<w:sdt><w:sdtContent>${merged}</w:sdtContent></w:sdt>`), 2) + para("After"))).toEqual([
			["two"],
			["two"]
		])
		expect(await both(table(rows(change, merged), 2) + para("After"))).toEqual([
			["one", "tall", "two"],
			["one", "tall", "two"]
		])
	})

	it("stand beside the text of the merged cell where a whole row continues it", async () => {
		const change = `<w:tcPrChange w:id="4" ${CHANGED}><w:tcPr/></w:tcPrChange>`
		const start = cell(para("first") + para("tall"), '<w:vMerge w:val="restart"/>')
		const merged = cell(para(""), "<w:vMerge/>")

		for (const rows of [row(start) + row(cell(para(""), `<w:vMerge/>${change}`)), row(start) + row(merged, "ins")]) {
			expect(await both(table(rows) + para("After"))).toEqual([["tall"], ["tall"]])
		}

		// Under rows of their own, and with the merged cells in every column.
		expect(await both(table(row(cell(para("one"))) + row(start) + row(merged) + row(merged, "ins")) + para("After"))).toEqual([
			["tall"],
			["tall"]
		])
		expect(await both(table(row(start + start) + row(merged + merged, "ins"), 2) + para("After"))).toEqual([
			["tall", "tall"],
			["tall", "tall"]
		])

		// In a table inside a cell: its own text above, not the outer one's.
		expect(
			await both(table(row(cell(para("outer") + table(row(start) + row(merged, "ins")) + para("inner")))) + para("After"))
		).toEqual([["tall"], ["tall"]])

		// A deleted row is where it was, beside what follows it.
		expect(await barred(table(row(start) + row(merged, "del")) + para("After"))).toEqual(["After"])
	})

	it("stand beside the row for a change inside a cell that is not laid out", async () => {
		const mark = `<w:pPr><w:rPr><w:ins w:id="5" ${CHANGED}/></w:rPr></w:pPr>`
		const start = cell(para("tall"), '<w:vMerge w:val="restart"/>')
		const merged = cell(para("", mark), "<w:vMerge/>")

		expect(await both(table(row(cell(para("one")) + start) + row(cell(para("two")) + merged), 2) + para("After"))).toEqual([
			["two"],
			["two"]
		])
		expect(await both(table(row(start) + row(merged)) + para("After"))).toEqual([["tall"], ["tall"]])
	})

	it("stand beside the first line of the row for a cell the view leaves out", async () => {
		const deleted = `<w:cellDel w:id="4" ${CHANGED}/>`
		const gone = cell(`<w:p><w:del w:id="5" ${CHANGED}><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`, deleted)
		const kept = cell(["one", "two", "three", "four"].map(text => para(text)).join(""))

		expect(await barred(table(row(gone + kept), 2) + para("After"))).toEqual(["one"])
		expect(await barred(table(row(kept + gone), 2) + para("After"))).toEqual(["one"])
		expect(await barred(table(row(gone + kept), 2) + para("After"), { view: "markup" })).toEqual(["gone", "one"])
	})

	it("take as long as a deleted cell has paragraphs", async () => {
		const deleted = (paragraphs: number): string =>
			cell(
				`<w:p><w:pPr><w:rPr><w:del w:id="6" ${CHANGED}/></w:rPr></w:pPr><w:del w:id="5" ${CHANGED}><w:r><w:delText>gone</w:delText></w:r></w:del></w:p>`.repeat(
					paragraphs
				),
				`<w:cellDel w:id="4" ${CHANGED}/>`
			)
		const marks = vi.spyOn(StoryPart.prototype, "paragraphMarkHidden")
		const asked = async (paragraphs: number): Promise<number> => {
			marks.mockClear()
			expect((await barred(table(row(cell(para("kept")) + deleted(paragraphs)), 2) + para("After"))).length).toBeGreaterThan(0)

			return marks.mock.calls.length
		}
		// Past the most marks one paragraph is followed back over.
		const few = await asked(300)

		expect(await asked(600)).toBeLessThan(few * 3)
	})

	it("reach the end of a cell with a text box, whose paragraphs are not the cell's", async () => {
		const box =
			'<w:p><w:r><w:t xml:space="preserve">two </w:t></w:r><w:r><w:pict><v:shape id="s1" type="#_x0000_t202" ' +
			'style="position:absolute;margin-left:200pt;margin-top:300pt;width:100pt;height:40pt"><v:textbox><w:txbxContent>' +
			`${para("boxed")}</w:txbxContent></v:textbox></v:shape></w:pict></w:r></w:p>`

		expect(await barred(table(row(cell(para("one"))) + row(cell(box)), 1, true) + para("After"))).toEqual(["one", "two "])
	})
})

describe("places at a wrap", () => {
	const WORDS = Array.from({ length: 900 }, (_, k) => `w${String(k).padStart(4, "0")}`)
	const HEBREW = WORDS.map(word => word.replace("w", "\u05d5").replace(/\d/g, digit => String.fromCharCode(0x5d0 + Number(digit))))

	const run = (text: string, rtl: boolean): string =>
		`<w:r>${rtl ? "<w:rPr><w:rtl/></w:rPr>" : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`

	// One paragraph over two pages, `mark` around its words from `at` to `end` (left out).
	const wrapped = (rtl: boolean, at: number, end = at + 1, mark = (marked: string): string => marked): string => {
		const words = rtl ? HEBREW : WORDS
		const text = (from: number, to?: number): string => run(words.slice(from, to).join(" "), rtl)
		const space = run(" ", rtl)

		return `<w:p>${rtl ? "<w:pPr><w:bidi/></w:pPr>" : ""}${text(0, at)}${space}${mark(text(at, end))}${space}${text(end)}</w:p>`
	}

	// The word each line of the paragraph starts with (every line starts one), and the page it is on.
	const lineStarts = async (rtl: boolean): Promise<{ word: number; page: number }[]> => {
		const { pages } = await open(buildDocx({ body: wrapped(rtl, 1) }))

		return pages.flatMap(page =>
			Array.from({ length: page.lineCount }, (_, line) => ({ word: (page.lineInts[line * 7 + 2] ?? 0) / 6, page: page.index }))
		)
	}

	const commented = (marked: string): string =>
		`<w:commentRangeStart w:id="1"/>${marked}<w:commentRangeEnd w:id="1"/><w:r><w:commentReference w:id="1"/></w:r>`

	// The page, left, top and width of the comment's first box in the viewer, and the page, x and y of its PDF note.
	const placesOf = async (body: string): Promise<{ viewer: number[]; note: number[] }> => {
		const bytes = buildDocx({
			body,
			comments: `<w:comment w:id="1" w:author="A">${para("Note")}</w:comment>`
		})
		const engine = new DocxEngine(bytesSource(bytes), engineServices(), () => undefined, { retain: true })

		await engine.run()

		const annotations = await engine.annotations()
		const live = engine.pdfSource(markupInfo("simple"))
		const markup = live?.markup

		if (annotations === null || live === undefined || markup?.kind !== "pages") throw new Error("not laid out")

		const notes = markup.read(live.layout.pages).comments
		const first = annotations.comments[0]?.firstRect ?? -1

		engine.close()

		expect(notes).toHaveLength(1)

		return {
			viewer: [annotations.rectPages[first] ?? -1, ...annotations.rectFloats.slice(first * RECT_FLOATS, first * RECT_FLOATS + 3)],
			note: [notes[0]?.page ?? -1, notes[0]?.x ?? -1, notes[0]?.y ?? -1]
		}
	}

	it.each([false, true])(
		"puts a comment's PDF note where its text starts, on the line and page it starts on (right to left: %s)",
		async rtl => {
			const starts = await lineStarts(rtl)
			const second = starts[1]?.word ?? 0
			const next = starts.find(line => line.page === 1)?.word ?? 0

			expect(second).toBeGreaterThan(0)
			expect(next).toBeGreaterThan(second)

			for (const [at, end, page] of [
				[second, second + 1, 0],
				[second - 1, second, 0],
				[second + 1, second + 2, 0],
				// Over several lines.
				[second, WORDS.length - 1, 0],
				[second + 1, WORDS.length - 1, 0],
				[next, next + 1, 1],
				[next - 1, next, 0]
			] as const) {
				const { viewer, note } = await placesOf(wrapped(rtl, at, end, commented))
				const [on = -1, left = -1, top = -1, width = 0] = viewer

				expect(on).toBe(page)
				expect(width).toBeGreaterThan(0)
				// Right to left, text starts at the right of its box.
				expect(note).toEqual([page, expect.closeTo(rtl ? left + width : left, 2), expect.closeTo(top, 2)])
			}
		}
	)

	it("keeps the note of a comment that starts at the end of a paragraph there", async () => {
		const [start = "", end = ""] = commented("|").split("|")
		const { viewer, note } = await placesOf(`<w:p>${run("one", false)}${start}</w:p><w:p>${run("two", false)}${end}</w:p>`)
		const { pages } = await open(buildDocx({ body: para("one") + para("two") }))

		expect(viewer[2]).toBeCloseTo(pages[0]?.lineFloats[5] ?? 0, 2)
		expect(note[2]).toBeCloseTo(pages[0]?.lineFloats[0] ?? 0, 2)
	})
})

describe("boxes on lines of mixed direction", () => {
	const HEBREW = "\u05d0\u05d1\u05d2"
	const word = (text: string): string =>
		`<w:r>${text.includes(HEBREW) ? "<w:rPr><w:rtl/></w:rPr>" : ""}<w:t xml:space="preserve">${text}</w:t></w:r>`

	// The left and width of each box of a change over `marked` (runs), between `before` and `after`.
	async function boxes(before: string, marked: readonly string[], after: string, bidi = false): Promise<number[][]> {
		const { annotations, pages } = await open(
			buildDocx({
				body:
					`<w:p>${bidi ? "<w:pPr><w:bidi/></w:pPr>" : ""}${word(before)}` +
					`<w:ins w:id="1" w:author="Bob" w:date="2024-01-01T00:00:00Z">${marked.map(word).join("")}</w:ins>${word(after)}</w:p>`
			})
		)
		const page = pages[0]
		const change = annotations?.revisions[0]

		if (annotations === null || page === undefined || change === undefined) throw new Error("not laid out")

		const { char } = lineMetrics(page, 0)
		const left = page.lineFloats[3] ?? 0

		return Array.from({ length: change.rectCount }, (_, k) => {
			const at = (change.firstRect + k) * RECT_FLOATS

			// In characters from the line's left edge.
			return [
				Math.round((((annotations.rectFloats[at] ?? 0) - left) / char) * 100) / 100,
				Math.round(((annotations.rectFloats[at + 2] ?? 0) / char) * 100) / 100
			]
		})
	}

	it("cover a word of the other direction alone, and never the word beside it", async () => {
		expect(await boxes("aaa ", [HEBREW], " bbb")).toEqual([[4, 3]])
		expect(await boxes("", ["aaa "], `${HEBREW} bbb`)).toEqual([[0, 4]])
		// Right to left: the line's first word is its rightmost.
		expect(await boxes(`${HEBREW} `, ["abc"], ` ${HEBREW}`, true)).toEqual([[4, 3]])
	})

	it("are one per piece, the one its text starts in first", async () => {
		expect(await boxes("x ", ["aaa ", HEBREW], " bbb")).toEqual([
			[2, 4],
			[6, 3]
		])
		expect(await boxes(HEBREW, [" ", "abc", ` ${HEBREW}`], "", true)).toEqual([
			[7, 1],
			[4, 3],
			[0, 4]
		])
	})
})

// Unanchored comments replying to the given parents (-1 for none), as a file's reply metadata may name them.
function threaded(parents: readonly number[]): DocxAnnotations {
	return {
		authors: [],
		comments: parents.map((parent, index) => ({
			id: String(index),
			author: -1,
			initials: "",
			date: "",
			paragraphs: [],
			parent,
			done: false,
			firstRect: 0,
			rectCount: 0
		})),
		revisions: [],
		rectPages: new Int32Array(0),
		rectFloats: new Float32Array(0)
	}
}

describe("comment threads", () => {
	it("roots two comments naming each other at the first", () => {
		const index = indexAnnotations(threaded([1, 0]))

		expect(index.threads).toEqual([{ comment: 0, replies: [1] }, undefined])
		expect(index.unanchored).toEqual([0])
	})

	it("roots a longer loop at its first comment with the others as replies", () => {
		const index = indexAnnotations(threaded([-1, 3, 1, 2]))

		expect(index.threads).toEqual([{ comment: 0, replies: [] }, { comment: 1, replies: [2, 3] }, undefined, undefined])
		expect(index.unanchored).toEqual([0, 1])
	})

	it("roots a chain hanging off a loop at the loop's root", () => {
		const index = indexAnnotations(threaded([4, 0, 3, 2, 3]))

		expect(index.threads).toEqual([undefined, undefined, { comment: 2, replies: [0, 1, 3, 4] }, undefined, undefined])
	})

	it("keeps a comment replying to itself or to no comment a root", () => {
		const index = indexAnnotations(threaded([0, 9, 1]))

		expect(index.threads).toEqual([{ comment: 0, replies: [] }, { comment: 1, replies: [2] }, undefined])
	})
})

describe("markup filter", () => {
	// Ada's thread with Grace's reply, Grace's own thread; an insertion of each and Ada's formatting change, one box each.
	const reviewed = (): DocxAnnotations => {
		const comment = (id: number, author: number, parent: number) => ({
			id: String(id),
			author,
			initials: "",
			date: "",
			paragraphs: [],
			parent,
			done: false,
			firstRect: id,
			rectCount: 1
		})
		const revision = (kind: DocxRevisionKind, author: number, rect: number) => ({
			kind,
			target: "text" as const,
			author,
			date: "",
			text: "",
			properties: [],
			firstRect: rect,
			rectCount: 1
		})

		return {
			authors: ["Ada", "Grace "],
			comments: [comment(0, 0, -1), comment(1, 1, 0), comment(2, 1, -1)],
			revisions: [revision("insertion", 0, 3), revision("deletion", 1, 4), revision("formatting", 0, 5)],
			rectPages: new Int32Array(6),
			rectFloats: Float32Array.from({ length: 24 }, (_, k) => (k % 4 === 1 ? Math.floor(k / 4) * 40 : k % 4 === 3 ? 10 : 0))
		}
	}

	it("indexes everything without a filter or with one showing all", () => {
		for (const index of [indexAnnotations(reviewed()), indexAnnotations(reviewed(), DOCX_MARKUP_FILTER_ALL)]) {
			const page = index.pages.get(0)

			expect(page?.threads.map(anchor => anchor.index)).toEqual([0, 2])
			expect(page?.formatting.map(anchor => anchor.index)).toEqual([2])
			expect(Array.from(page?.bars ?? [])).toEqual([120, 10, 160, 10, 200, 10])
		}
	})

	it("leaves out a hidden reviewer's threads and changes, replies going with their thread", () => {
		const index = indexAnnotations(reviewed(), { ...DOCX_MARKUP_FILTER_ALL, hiddenAuthors: new Set(["Grace"]) })
		const page = index.pages.get(0)

		expect(page?.threads.map(anchor => anchor.index)).toEqual([0])
		expect(index.threads).toEqual([{ comment: 0, replies: [1] }, undefined, undefined])
		// Ada's thread boxes (her comment and Grace's reply), not Grace's own thread.
		expect(Array.from(page?.ranges ?? [])).toEqual([0, 0, 0, 1])
		// Ada's insertion and formatting change.
		expect(Array.from(page?.bars ?? [])).toEqual([120, 10, 200, 10])
	})

	it("leaves out the kinds switched off", () => {
		const page = indexAnnotations(reviewed(), { ...DOCX_MARKUP_FILTER_ALL, comments: false, insertionsDeletions: false }).pages.get(0)

		expect(page?.threads).toEqual([])
		expect(page?.ranges.length).toBe(0)
		expect(page?.formatting.map(anchor => anchor.index)).toEqual([2])
		expect(Array.from(page?.bars ?? [])).toEqual([200, 10])

		const noFormatting = indexAnnotations(reviewed(), { ...DOCX_MARKUP_FILTER_ALL, formatting: false }).pages.get(0)

		expect(noFormatting?.formatting).toEqual([])
		expect(Array.from(noFormatting?.bars ?? [])).toEqual([120, 10, 160, 10])
	})
})

describe("balloon placement", () => {
	it("stacks balloons below each other without overlap", () => {
		expect(Array.from(placeBalloons([0, 10, 200], [50, 50, 50], { gap: 8 }).tops)).toEqual([0, 58, 200])
	})

	it("keeps the active balloon at its anchor and moves the ones above up", () => {
		expect(Array.from(placeBalloons([100, 110], [50, 50], { gap: 10, active: 1 }).tops)).toEqual([50, 110])
	})

	it("never places a balloon above the column's top", () => {
		expect(Array.from(placeBalloons([10, 20], [50, 50], { gap: 10, top: 0, active: 1 }).tops)).toEqual([0, 60])
	})

	it("moves balloons up to keep them beside their page", () => {
		const placed = placeBalloons([0, 150], [50, 50], { gap: 10, top: 0, bottom: 180, more: 20 })

		expect(Array.from(placed.tops)).toEqual([0, 130])
		expect(placed.shown).toBe(2)
	})

	it("leaves what does not fit beside the page behind a control below the rest", () => {
		const placed = placeBalloons([0, 10, 20, 30], [50, 50, 50, 50], { gap: 10, top: 0, bottom: 150, more: 20 })

		// Two balloons (120 px) and the control (20 px) fit in 150 px.
		expect(placed.shown).toBe(2)
		expect(Array.from(placed.tops)).toEqual([0, 60])
		expect(placed.moreTop).toBe(120)
		expect(placed.extra).toBe(-1)
	})

	it("keeps the active balloon beside the page when it would go behind the control, earlier ones making room", () => {
		const shownOf = (placed: { shown: number; extra: number }): number[] => [
			...Array.from({ length: placed.shown }, (_, k) => k),
			...(placed.extra < 0 ? [] : [placed.extra])
		]

		for (const active of [2, 3]) {
			const placed = placeBalloons([0, 10, 20, 30], [50, 50, 50, 50], { gap: 10, top: 0, bottom: 150, more: 20, active })
			const shown = shownOf(placed)
			const hidden = [0, 1, 2, 3].filter(k => !shown.includes(k))

			expect(shown).toEqual([0, active])
			expect(hidden).not.toContain(active)
			expect(hidden.length).toBeGreaterThan(0)
			expect(Array.from(placed.tops)).toEqual([0, 60])
			// The shown balloons and the control still fit in the column.
			expect(placed.moreTop).toBe(120)
			expect(placed.moreTop + 20).toBeLessThanOrEqual(150)
		}

		// An active balloon among those that fit changes nothing.
		const first = placeBalloons([0, 10, 20, 30], [50, 50, 50, 50], { gap: 10, top: 0, bottom: 150, more: 20, active: 1 })

		expect([first.shown, first.extra]).toEqual([2, -1])
	})

	it("shows an active balloon taller than the column alone", () => {
		const placed = placeBalloons([0, 10, 20], [50, 50, 400], { gap: 10, top: 0, bottom: 150, more: 20, active: 2 })

		expect([placed.shown, placed.extra]).toEqual([0, 2])
		expect(placed.tops.length).toBe(1)
	})
})

describe("markup modes", () => {
	it("maps each mode to its revision view", () => {
		expect(markupInfo("all").view).toBe("markup")
		expect(markupInfo("simple").view).toBe("final")
		expect(markupInfo("none").view).toBe("final")
		expect(markupInfo("original").view).toBe("original")
		expect(parseDocxMarkupMode("simple")).toBe("simple")
		expect(parseDocxMarkupMode("everything")).toBeUndefined()
		expect(revisionColor(0)).toContain("--fo-revision-1")
		expect(revisionColor(9)).toContain("--fo-revision-2")
		expect(revisionColor(-1)).toContain("--fo-revision-8")
	})
})

// Reviewed documents of the corpus: every comment the document anchors in laid-out text gets a box.
const CORPUS = [
	"docx/oxsdk__Comment033.docx",
	"docx/oxsdk__Comment025.docx",
	"docx/oxsdk__Comment045.docx",
	"docx/lo__wDateValueFormat.docx",
	"docx/oxpt__RA001-Tracked-Revisions-01.docx",
	"docx/lo__tdf123054.docx",
	"docx/lo__redline-range-comment.docx",
	"docx/oxpt__HC031-Complicated-Document.docx"
].map(file => join(CORPUS_DIR, file))

describe.skipIf(!CORPUS.every(file => existsSync(file)))("docx annotations over the corpus", () => {
	it("threads replies recorded under the pre-release Word 2013 namespace", async () => {
		const { annotations } = await open(new Uint8Array(readFileSync(join(CORPUS_DIR, "docx/oxsdk__Comment025.docx"))))
		const replies = annotations?.comments.filter(comment => comment.parent >= 0) ?? []

		expect(replies.length).toBeGreaterThan(0)
		expect(replies.every(reply => annotations?.comments[reply.parent]?.parent === -1)).toBe(true)
	})

	it.each(CORPUS)("places the annotations of %s", async file => {
		const bytes = new Uint8Array(readFileSync(file))

		for (const view of ["final", "markup"] as const) {
			const { annotations, pages, counts } = await open(bytes, { view })

			if (annotations === null) throw new Error("closed")

			expect(annotations.comments.length).toBe(counts.comments)

			const anchored = annotations.comments.filter(comment => comment.rectCount > 0)
			const roots = annotations.comments.filter(comment => comment.parent < 0)

			// Replies may share their parent's anchor only; every root with a range in the body is placed.
			expect(anchored.length).toBeGreaterThanOrEqual(Math.min(1, roots.length))

			for (let rect = 0; rect < annotations.rectPages.length; rect++) {
				const page = pages[annotations.rectPages[rect] ?? -1]
				const at = rect * RECT_FLOATS

				expect(page).toBeDefined()
				expect(annotations.rectFloats[at + 1] ?? -1).toBeGreaterThanOrEqual(0)
				expect((annotations.rectFloats[at + 1] ?? 0) + (annotations.rectFloats[at + 3] ?? 0)).toBeLessThanOrEqual(
					(page?.height ?? 0) + 1
				)
				expect(annotations.rectFloats[at + 2] ?? -1).toBeGreaterThanOrEqual(0)
			}
		}
	})
})
