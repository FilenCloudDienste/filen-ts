import { existsSync, readFileSync, readdirSync } from "node:fs"
import { join } from "node:path"
import type { Node } from "prosemirror-model"
import { EditorState, TextSelection } from "prosemirror-state"
import { describe, expect, it, vi } from "vitest"
import { bytesSource, OpcPackage, SliceClock } from "@filen/office/core/opc"
import { encodeUtf8, parseXml } from "@filen/office/core/xml"
import { GRAPHIC_INTS, PageGraphic, RevisionFlag } from "@filen/office/core/docx"
import { DocxDocBuilder, DocxEditorSession, docxSchema, freshSlice, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { sourceCopies } from "../core/docx/edit/session"
import { DocxVerifyError, saveDocx, writerProof, type CheckInput } from "@filen/office/core/docx/write"
import { SetAttrsStep } from "../core/docx/edit/attrs"
import { TABLE_UNITS } from "../core/docx/edit/handlers/tables"
import { rightToLeft } from "../core/docx/edit/tables/hits"
import { TableMap, tableMap } from "../core/docx/edit/tables/map"
import { inTableContext, markCommand, markInternal } from "../core/docx/edit/invariants/core"
import { TABLES_STAGE } from "../core/docx/edit/invariants/tables"
import { clearCellRevision, removeCells } from "../core/docx/edit/tables/ops"
import { resolveChanges, storyReviewIndex } from "../core/docx/review/accept"
import { tableChecks } from "../core/docx/write/checks/tables"
import { TableLayout } from "../core/docx/layout/table"
import { MAX_TABLE_COLUMNS } from "../core/docx/props/parse"
import { CORPUS_DIR } from "./corpusDir"
import { W as W_NAMESPACE, parseXml as parseIndependent, violations } from "./fuzz/independentReader"
import { tableOps } from "./fuzz/ops/tables"
import { openBytes, openSpec, type Opened } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { layOut } from "./layoutFixtures"
import { editedLayout, pageDigest, pagedEditor, savedDigest, type EditedLayout } from "./pagedFixtures"

const nodes = docxSchema.nodes
const decoder = new TextDecoder()

// ---- documents ------------------------------------------------------------------------------------------

function tc(text: string, tcPr = ""): string {
	return `<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}${p(text)}</w:tc>`
}

function tr(cells: readonly string[], trPr = ""): string {
	return `<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells.join("")}</w:tr>`
}

function tbl(grid: readonly number[], rows: readonly string[], tblPr = '<w:tblW w:w="0" w:type="auto"/>'): string {
	return `<w:tbl><w:tblPr>${tblPr}</w:tblPr><w:tblGrid>${grid.map(width => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${rows.join("")}</w:tbl>`
}

const W = (w: number): string => `<w:tcW w:w="${w}" w:type="dxa"/>`

// A 3 x 3 table: a1..c3 (rows 1..3, columns a..c).
const GRID3 = tbl(
	[2000, 2000, 2000],
	[1, 2, 3].map(row =>
		tr(
			["a", "b", "c"].map(column => tc(`${column}${row}`, W(2000))),
			row === 1 ? '<w:trHeight w:val="500"/>' : ""
		)
	)
)

// a1 b1 c1 / [a2 merged down over three rows] b2 c2 / b3 c3 / b4 c4
const MERGED = tbl(
	[2000, 2000, 2000],
	[
		tr(["a1", "b1", "c1"].map(text => tc(text, W(2000)))),
		tr([tc("a2", `${W(2000)}<w:vMerge w:val="restart"/>`), tc("b2", W(2000)), tc("c2", W(2000))]),
		tr([tc("", `${W(2000)}<w:vMerge/>`), tc("b3", W(2000)), tc("c3", W(2000))]),
		tr([tc("", `${W(2000)}<w:vMerge/>`), tc("b4", W(2000)), tc("c4", W(2000))])
	]
)

function docx(body: string, styles?: string): Uint8Array {
	return buildDocx({
		body: `${p("Before the table")}${body}${p("After the table")}`,
		...(styles === undefined
			? {}
			: {
					parts: [
						{
							name: "word/styles.xml",
							contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
							data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${styles}</w:styles>`
						}
					],
					relationships: [{ id: "rIdStyles", type: "styles", target: "styles.xml" }]
				})
	})
}

// ---- selection ------------------------------------------------------------------------------------------

function textPos(doc: Node, text: string): number {
	let found = -1

	doc.descendants((node, pos) => {
		if (found >= 0) return false
		if (node.isText && node.text?.includes(text) === true) found = pos + (node.text.indexOf(text) ?? 0)

		return true
	})

	if (found < 0) throw new Error(`No text ${text}`)

	return found
}

function select(session: DocxEditorSession, from: string, to: string = from): void {
	const doc = session.state.doc

	session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, textPos(doc, from), textPos(doc, to) + (to === from ? 0 : 1))))
}

// ---- reading back ---------------------------------------------------------------------------------------

function firstTable(doc: Node): Node {
	let table: Node | undefined

	doc.descendants(node => {
		if (table !== undefined) return false
		if (node.type === nodes.table) table = node

		return table === undefined
	})

	if (table === undefined) throw new Error("No table")

	return table
}

// Each row's cells as "text:span[:r|:c]" (without the text: ":span[:r|:c]").
function shape(table: Node, text = true): string[] {
	const out: string[] = []

	table.forEach(row => {
		const cells: string[] = []

		row.forEach(cell => {
			const vMerge = cell.attrs["vMerge"] as string | null

			cells.push(
				`${text ? cell.textContent : ""}:${String(cell.attrs["colspan"])}${vMerge === null ? "" : vMerge === "restart" ? ":r" : ":c"}`
			)
		})
		out.push(cells.join(" "))
	})

	return out
}

async function reopen(bytes: Uint8Array): Promise<{ opened: Opened; table: Node; grid: readonly number[] }> {
	const opened = await openBytes(bytes)
	const body = opened.model.body

	if (body === undefined) throw new Error("No body")

	const table = firstTable(new DocxDocBuilder(opened.context).build(body).doc)

	return { opened, table, grid: table.attrs["grid"] as readonly number[] }
}

async function partXml(bytes: Uint8Array, name = "word/document.xml"): Promise<string> {
	return decoder.decode(await (await OpcPackage.open(bytesSource(bytes))).read(name))
}

// Runs `commands` (after `prepare`) on the document's body in a laid-out editor, checks the pages shown
// against a fresh layout of the saved file, and returns the saved bytes.
async function edited(
	bytes: Uint8Array,
	prepare: (session: DocxEditorSession) => void,
	commands: readonly (DocxEditorCommand | ((session: DocxEditorSession) => void))[]
): Promise<{ bytes: Uint8Array; layout: EditedLayout }> {
	const layout = await editedLayout(bytes)

	prepare(layout.session)

	for (const command of commands) {
		if (typeof command === "function") command(layout.session)
		else expect(await layout.edit(session => session.execute(command)), command.type).toBe(true)
	}

	const saved = await layout.save()

	expect(pageDigest(layout.layout)).toEqual(await savedDigest(saved))

	return { bytes: saved, layout }
}

// ---- tests ----------------------------------------------------------------------------------------------

describe("table commands", () => {
	it("inserts rows above and below with the reference row's properties", async () => {
		const { bytes } = await edited(docx(GRID3), session => select(session, "b1"), [
			{ type: "table.row.insertBelow" },
			{ type: "table.row.insertAbove" }
		])
		const { table } = await reopen(bytes)

		expect(shape(table)).toEqual(["a1:1 b1:1 c1:1", ":1 :1 :1", ":1 :1 :1", "a2:1 b2:1 c2:1", "a3:1 b3:1 c3:1"])

		const xml = await partXml(bytes)

		// Both new rows copied the first row's height.
		expect(xml.match(/<w:trHeight w:val="500"\/>/g)?.length).toBe(3)
	})

	it("inserts a row inside a vertical merge as part of it", async () => {
		const { bytes } = await edited(docx(MERGED), session => select(session, "b2"), [{ type: "table.row.insertBelow" }])
		const { table } = await reopen(bytes)

		expect(shape(table)).toEqual(["a1:1 b1:1 c1:1", "a2:1:r b2:1 c2:1", ":1:c :1 :1", ":1:c b3:1 c3:1", ":1:c b4:1 c4:1"])
	})

	it("deletes rows; a merge losing its first row starts below with its content", async () => {
		const { bytes } = await edited(docx(MERGED), session => select(session, "b2"), [{ type: "table.row.delete" }])
		const { table } = await reopen(bytes)

		expect(shape(table)).toEqual(["a1:1 b1:1 c1:1", "a2:1:r b3:1 c3:1", ":1:c b4:1 c4:1"])
	})

	it("inserts columns, scaling the grid to the table's width", async () => {
		const { bytes } = await edited(docx(GRID3), session => select(session, "b2"), [{ type: "table.column.insertRight" }])
		const { table, grid } = await reopen(bytes)

		expect(shape(table)).toEqual(["a1:1 b1:1 :1 c1:1", "a2:1 b2:1 :1 c2:1", "a3:1 b3:1 :1 c3:1"])
		expect(grid).toEqual([1500, 1500, 1500, 1500])
		expect((await partXml(bytes)).match(/<w:tcW w:w="1500" w:type="dxa"\/>/g)?.length).toBe(12)
	})

	it("inserts columns on the side named as the table shows, its columns mirrored in a right-to-left table", async () => {
		const rows = [tr(["a1", "b1", "c1"].map(text => tc(text, W(2000))))]
		const direct = docx(tbl([2000, 2000, 2000], rows, "<w:bidiVisual/>"))
		const styled = docx(
			tbl([2000, 2000, 2000], rows, '<w:tblStyle w:val="Rtl"/>'),
			'<w:style w:type="table" w:styleId="Rtl"><w:name w:val="Rtl"/><w:tblPr><w:bidiVisual/></w:tblPr></w:style>'
		)

		for (const bytes of [direct, styled]) {
			const left = await edited(bytes, session => select(session, "b1"), [{ type: "table.column.insertLeft" }])
			const right = await edited(bytes, session => select(session, "b1"), [{ type: "table.column.insertRight" }])

			expect(shape((await reopen(left.bytes)).table)).toEqual(["a1:1 b1:1 :1 c1:1"])
			expect(shape((await reopen(right.bytes)).table)).toEqual(["a1:1 :1 b1:1 c1:1"])
		}
	})

	it("inserts one column per selected cell, as wide as the cell, however many grid columns it spans", async () => {
		// a1 spans the first two grid columns.
		const wide = tbl(
			[2000, 2000, 2000],
			[tr([tc("a1", `${W(4000)}<w:gridSpan w:val="2"/>`), tc("c1", W(2000))]), tr(["a2", "b2", "c2"].map(text => tc(text, W(2000))))]
		)
		const one = await edited(docx(wide), session => select(session, "a1"), [{ type: "table.column.insertLeft" }])
		const back = await reopen(one.bytes)

		expect(shape(back.table)).toEqual([":1 a1:2 c1:1", ":1 a2:1 b2:1 c2:1"])
		// The new column is as wide as a1 (4000 of 10000), scaled to the table's width.
		expect(back.grid).toEqual([2400, 1200, 1200, 1200])

		// Two cells selected in the second row: two columns, each as wide as its cell.
		const two = await edited(docx(wide), session => select(session, "a2", "b2"), [{ type: "table.column.insertRight" }])

		expect(shape((await reopen(two.bytes)).table)).toEqual(["a1:2 :1 :1 c1:1", "a2:1 b2:1 :1 :1 c2:1"])
	})

	it("merges and splits cells", async () => {
		const merged = await edited(docx(GRID3), session => select(session, "a1", "b2"), [{ type: "table.cells.merge" }])
		const back = await reopen(merged.bytes)

		expect(shape(back.table)).toEqual(["a1b1a2b2:2:r c1:1", ":2:c c2:1", "a3:1 b3:1 c3:1"])

		const split = await edited(merged.bytes, session => select(session, "a1"), [{ type: "table.cell.split", rows: 2, cols: 2 }])

		expect(shape((await reopen(split.bytes)).table)).toEqual(["a1b1a2b2:1 :1 c1:1", ":1 :1 c2:1", "a3:1 b3:1 c3:1"])
	})

	it("keeps the markers between and after merged cells in their order, the merged cell ending in a paragraph", async () => {
		// A bookmark starting between a1 and b1 and ending in b1, another after the last paragraph of b1 (Word
		// writes both).
		const source = tbl(
			[2000, 2000],
			[
				`<w:tr>${tc("a1", W(2000))}<w:bookmarkStart w:id="1" w:name="Between"/><w:tc><w:tcPr>${W(2000)}</w:tcPr><w:p><w:r><w:t>b1</w:t></w:r><w:bookmarkEnd w:id="1"/></w:p><w:p><w:r><w:t>b1 more</w:t></w:r></w:p><w:bookmarkStart w:id="2" w:name="After"/><w:bookmarkEnd w:id="2"/></w:tc></w:tr>`,
				tr([tc("a2", W(2000)), tc("b2", W(2000))])
			]
		)
		const { bytes } = await edited(docx(source), session => select(session, "a1", "b1"), [{ type: "table.cells.merge" }])
		const xml = await partXml(bytes)
		const cell = xml.slice(xml.indexOf("<w:tc>"), xml.indexOf("</w:tc>") + 7)
		const order = [...cell.matchAll(/<w:bookmark(Start|End) w:id="(\d)"|<w:t[^>]*>(\w[^<]*)<\/w:t>/g)].map(
			match => match[3] ?? `${match[1]}${match[2]}`
		)

		expect(order).toEqual(["a1", "Start1", "b1", "End1", "b1 more", "Start2", "End2"])
		expect(cell.endsWith("</w:p></w:tc>")).toBe(true)
		expect(violations(parseIndependent(new TextEncoder().encode(xml)), {}).counts.get("tc-notEndingInP")).toBeUndefined()
	})

	it("splits a cell of one row into new rows, the other cells merged down", async () => {
		const { bytes } = await edited(docx(GRID3), session => select(session, "b2"), [{ type: "table.cell.split", rows: 2, cols: 1 }])

		expect(shape((await reopen(bytes)).table)).toEqual(["a1:1 b1:1 c1:1", "a2:1:r b2:1 c2:1:r", ":1:c :1 :1:c", "a3:1 b3:1 c3:1"])
	})

	it("splits a cell into columns by adding grid columns the other rows span", async () => {
		const { bytes } = await edited(docx(GRID3), session => select(session, "b2"), [{ type: "table.cell.split", rows: 1, cols: 2 }])
		const { table, grid } = await reopen(bytes)

		expect(shape(table)).toEqual(["a1:1 b1:2 c1:1", "a2:1 b2:1 :1 c2:1", "a3:1 b3:2 c3:1"])
		expect(grid).toEqual([2000, 1000, 1000, 2000])
	})

	it("deletes columns and tables", async () => {
		const columns = await edited(docx(GRID3), session => select(session, "b1", "c1"), [{ type: "table.column.delete" }])

		expect(shape((await reopen(columns.bytes)).table)).toEqual(["a1:1", "a2:1", "a3:1"])

		const table = await edited(docx(GRID3), session => select(session, "b2"), [{ type: "table.delete" }])

		expect(await partXml(table.bytes)).not.toContain("<w:tbl>")
	})

	it("inserts a table at the caret", async () => {
		const { bytes } = await edited(
			docx(""),
			session => {
				const doc = session.state.doc

				session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, textPos(doc, "the table") + 4)))
			},
			[{ type: "table.insert", rows: 2, cols: 3 }]
		)
		const { table, opened } = await reopen(bytes)

		expect(shape(table)).toEqual([":1 :1 :1", ":1 :1 :1"])
		expect(opened.model.body).toBeDefined()

		const xml = await partXml(bytes)

		expect(xml).toContain("<w:tblBorders>")
		expect(xml).toMatch(/Before the <\/w:t>.*<w:tbl>.*<\/w:tbl>.*>table<\/w:t>/)
	})

	it("keeps a paragraph between a table and one inserted right after it", async () => {
		const after = (session: DocxEditorSession): void => {
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, textPos(session.state.doc, "After"))))
		}
		const { bytes, layout } = await edited(docx(GRID3), after, [{ type: "table.insert", rows: 1, cols: 2 }])
		const xml = await partXml(bytes)

		expect(xml).not.toContain("</w:tbl><w:tbl>")
		expect(xml).toMatch(/<\/w:tbl><w:p\b[^>]*\/?>(?:<\/w:p>)?<w:tbl>/)
		expect(layout.session.state.doc.childCount).toBe(5)

		const tracked = await edited(
			docx(GRID3),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				after(session)
			},
			[{ type: "table.insert", rows: 1, cols: 2 }]
		)

		// While tracking, the new paragraph's mark is inserted with the table.
		expect(await partXml(tracked.bytes)).toMatch(
			/<\/w:tbl><w:p><w:pPr><w:rPr><w:ins w:id="\d+" w:author="Ann Author"[^>]*\/><\/w:rPr><\/w:pPr><\/w:p><w:tbl>/
		)
	})

	it("inserts a table in place of the selection, the deletion tracked while changes are", async () => {
		const word = (session: DocxEditorSession): void => {
			const from = textPos(session.state.doc, "the tab")

			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, from + 7)))
		}
		const replaced = await edited(docx(""), word, [{ type: "table.insert", rows: 1, cols: 2 }])

		expect(await partXml(replaced.bytes)).toMatch(/Before <\/w:t>.*<w:tbl>.*<\/w:tbl>.*>le<\/w:t>/)
		// One undo step takes the table and the deletion back.
		expect(await replaced.layout.edit(session => session.execute({ type: "history.undo" }))).toBe(true)
		expect(replaced.layout.session.state.doc.textContent).toBe("Before the tableAfter the table")

		const tracked = await edited(
			docx(""),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				word(session)
			},
			[{ type: "table.insert", rows: 1, cols: 2 }]
		)

		expect(await partXml(tracked.bytes)).toMatch(/<w:del w:id="\d+" w:author="Ann Author"[^>]*><w:r><w:delText>the tab<\/w:delText>/)
		// Tracked too, one undo step takes back the table and the deletion (a tracked deletion changes no
		// positions, so the table's step is not "adjacent" to it).
		expect(await tracked.layout.edit(session => session.execute({ type: "history.undo" }))).toBe(true)
		expect(tracked.layout.session.state.doc.eq((await editedLayout(docx(""))).session.state.doc)).toBe(true)
	})

	it("records the paragraph mark a tracked table insertion splits off as inserted", async () => {
		const { bytes, layout } = await edited(
			docx(""),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				session.dispatch(
					session.state.tr.setSelection(TextSelection.create(session.state.doc, textPos(session.state.doc, "table")))
				)
			},
			[{ type: "table.insert", rows: 1, cols: 2 }]
		)
		const first = layout.session.state.doc.firstChild

		expect(first?.textContent).toBe("Before the ")
		expect(((first?.attrs["revision"] as number) & RevisionFlag.Inserted) !== 0).toBe(true)
		// The first half's mark is the new one; the original mark ends the second half.
		expect(await partXml(bytes)).toMatch(
			/<w:p><w:pPr><w:rPr><w:ins w:id="\d+" w:author="Ann Author" w:date="[0-9T:-]+Z"\/><\/w:rPr><\/w:pPr><w:r><w:t xml:space="preserve">Before the <\/w:t><\/w:r><\/w:p><w:tbl>.*<\/w:tbl><w:p><w:r><w:t>table<\/w:t>/
		)
	})

	it("sizes an inserted table for the text width of the section the caret is in", async () => {
		const margins = '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
		const portrait = `<w:sectPr><w:pgSz w:w="12240" w:h="15840"/>${margins}</w:sectPr>`
		const landscape = `<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/>${margins}</w:sectPr>`
		const { context, model } = await openSpec({
			body:
				p("Portrait text") +
				`<w:p><w:pPr>${portrait}</w:pPr><w:r><w:t>Portrait end</w:t></w:r></w:p>` +
				p("Landscape text") +
				`<w:tbl><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>${tr([tc("Cell text", '<w:tcW w:w="3000" w:type="dxa"/>')])}</w:tbl>` +
				landscape,
			headers: { rIdH: p("Header text") }
		})
		const columns = (session: DocxEditorSession, at: string): number[] => {
			select(session, at)
			expect(session.execute({ type: "table.insert", rows: 1, cols: 3 })).toBe(true)

			const widths: number[] = []
			let inserted: Node | undefined

			session.state.doc.descendants(node => {
				if (node.type === nodes.table && node.textContent === "") inserted = node

				return true
			})

			inserted?.firstChild?.forEach(cell => widths.push(cell.attrs["colwidth"] as number))

			return widths
		}
		const sum = (widths: readonly number[]): number => widths.reduce((total, width) => total + width, 0)
		const header = model.stories.find(story => story?.kind === "header")

		if (header === undefined) throw new Error("no header")

		// Portrait: 12240 − 2 × 1440; landscape: 15840 − 2 × 1440.
		expect(sum(columns(new DocxEditorSession(context), "Portrait text"))).toBe(9360)
		expect(sum(columns(new DocxEditorSession(context), "Landscape text"))).toBe(12960)
		// A header is sized for the last section as before; a cell for the cell less its margins.
		expect(sum(columns(new DocxEditorSession(context, { story: header }), "Header text"))).toBe(12960)
		expect(sum(columns(new DocxEditorSession(context), "Cell text"))).toBe(2769)
	})

	it("leaves the section break with the last half of the paragraph a table splits", async () => {
		const landscape = '<w:sectPr><w:pgSz w:w="15840" w:h="12240" w:orient="landscape"/></w:sectPr>'
		const body = `<w:p><w:pPr>${landscape}</w:pPr><w:r><w:t>Section end</w:t></w:r></w:p>`
		const sections = (await partXml(docx(body))).split("<w:sectPr").length

		for (const tracked of [false, true])
			for (const [from, to] of [
				[0, 0],
				[4, 4],
				[2, 6],
				[11, 11]
			] as const) {
				const { bytes } = await edited(
					docx(body),
					session => {
						const at = textPos(session.state.doc, "Section end")

						session.context.review.tracking = tracked
						session.context.identity.author = "Ann Author"
						session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at + from, at + to)))
					},
					[{ type: "table.insert", rows: 1, cols: 1 }]
				)
				const xml = await partXml(bytes)
				const table = xml.indexOf("</w:tbl>")

				expect([tracked, from, xml.split("<w:sectPr").length, table > 0 && xml.indexOf(landscape) > table]).toEqual([
					tracked,
					from,
					sections,
					true
				])
			}
	})

	// Accepting or rejecting looks past a table the resolution takes out whole (review/accept.ts).
	it("rejecting a tracked table insertion joins the paragraph it split", async () => {
		const layout = await editedLayout(docx(""))
		const session = layout.session

		session.context.review.tracking = true
		session.context.identity.author = "Ann Author"
		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, textPos(session.state.doc, "table"))))
		expect(session.execute({ type: "table.insert", rows: 2, cols: 2 })).toBe(true)

		const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, false)

		expect(outcome.tr !== null && session.dispatch(outcome.tr)).toBe(true)

		const texts: string[] = []

		session.state.doc.forEach(node => texts.push(`${node.type.name}:${node.textContent}`))
		expect({ texts, skipped: outcome.skipped }).toEqual({
			texts: ["paragraph:Before the table", "paragraph:After the table"],
			skipped: 0
		})
	})

	it("rejecting a tracked table insertion joins a paragraph whose mark has a tracked change", async () => {
		const stamp = 'w:id="90" w:author="Bob" w:date="2024-01-01T00:00:00Z"'
		const paragraph = (mark: string): string => `<w:p><w:pPr>${mark}</w:pPr><w:r><w:t>Kept words</w:t></w:r></w:p>`
		const changed = `<w:jc w:val="center"/><w:pPrChange ${stamp}><w:pPr/></w:pPrChange>`
		const cases: Readonly<Record<string, { readonly mark?: string; readonly edit?: (session: DocxEditorSession) => void }>> = {
			"inserted in the file": { mark: `<w:rPr><w:ins ${stamp}/></w:rPr>` },
			"deleted in the file": { mark: `<w:rPr><w:del ${stamp}/></w:rPr>` },
			"inserted and deleted in the file": { mark: `<w:rPr><w:ins ${stamp}/><w:del ${stamp}/></w:rPr>` },
			"formatted in the file": { mark: changed },
			"inserted here": {
				edit: session => session.dispatch(session.state.tr.split(textPos(session.state.doc, "Kept words") + "Kept words".length))
			},
			"deleted here": {
				edit: session => {
					const end = textPos(session.state.doc, "Kept words") + "Kept words".length

					session.dispatch(session.state.tr.join(end + 1))
				}
			},
			"formatted here": {
				edit: session => {
					expect(session.execute({ type: "align.end" })).toBe(true)
				}
			}
		}
		const blocks = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.forEach(node => {
				out.push(`${node.type.name}:${node.textContent}:${String(node.attrs["align"])}:${String(node.attrs["revision"])}`)
			})

			return out
		}
		const rejected = (session: DocxEditorSession): string[] => {
			const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, false)

			expect(outcome.skipped).toBe(0)
			if (outcome.tr !== null) expect(session.dispatch(outcome.tr)).toBe(true)

			return blocks(session)
		}

		for (const [what, { mark = "", edit }] of Object.entries(cases))
			for (const offset of [0, 3, "Kept words".length]) {
				const open = async (): Promise<EditedLayout> => {
					const layout = await editedLayout(docx(paragraph(mark)))
					const { session } = layout

					session.context.review.tracking = true
					session.context.identity.author = "Ann Author"
					select(session, "Kept words")
					edit?.(session)

					const at = textPos(session.state.doc, "Kept words") + offset

					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))

					return layout
				}
				const plain = (await open()).session
				const before = blocks(plain)
				const layout = await open()
				const { session } = layout

				expect(session.execute({ type: "table.insert", rows: 1, cols: 1 })).toBe(true)

				const after = blocks(session)
				const last = after[after.findIndex(block => block.startsWith("table")) + 1]

				// The mark keeps its own change, on the last half.
				expect([what, offset, last?.split(":").at(-1)]).toEqual([what, offset, before[1]?.split(":").at(-1)])

				const saved = await layout.save()
				const expected = rejected(plain)

				expect([what, offset, rejected(session)]).toEqual([what, offset, expected])

				const back = (await editedLayout(saved)).session

				expect([what, offset, "saved", rejected(back)]).toEqual([what, offset, "saved", expected])
			}
	})

	it("inserts a table in text a tracked change deleted, which stays deleted on both sides", async () => {
		const stamp = 'w:id="90" w:author="Bob" w:date="2024-01-01T00:00:00Z"'
		const file = docx(
			`<w:p><w:r><w:t>Kept</w:t></w:r><w:del ${stamp}><w:r><w:delText>Gone</w:delText></w:r></w:del><w:r><w:t>Last</w:t></w:r></w:p>`
		)
		const blocks = (session: DocxEditorSession): string[] => {
			const out: string[] = []

			session.state.doc.forEach(node => out.push(`${node.type.name}:${node.textContent}`))

			return out
		}

		for (const tracked of [true, false])
			for (const offset of [4, 5, 7, 8])
				for (const accept of [true, false]) {
					const layout = await editedLayout(file)
					const { session } = layout

					session.context.review.tracking = tracked
					session.context.identity.author = "Ann Author"

					const at = textPos(session.state.doc, "Kept") + offset

					session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)))
					expect([tracked, offset, session.execute({ type: "table.insert", rows: 1, cols: 1 })]).toEqual([tracked, offset, true])

					for (const each of [session, (await editedLayout(await layout.save())).session]) {
						const outcome = resolveChanges(each, storyReviewIndex(each), { all: true }, accept)

						expect(outcome.skipped).toBe(0)
						if (outcome.tr !== null) expect(each.dispatch(outcome.tr)).toBe(true)

						const text = `Kept${accept ? "" : "Gone"}Last`
						const split = accept ? 4 : offset

						expect([tracked, offset, accept, blocks(each).slice(1, -1)]).toEqual([
							tracked,
							offset,
							accept,
							tracked && !accept
								? [`paragraph:${text}`]
								: [`paragraph:${text.slice(0, split)}`, "table:", `paragraph:${text.slice(split)}`]
						])
					}
				}
	})

	it("restarts the merges of new rows in a table that stays where they continue under no merge", async () => {
		// What a raw paste whose open table joins another leaves (the paste itself is a host's transaction): a new
		// row continuing merges that nothing above it starts.
		const opened = await openBytes(docx(GRID3))
		const session = new DocxEditorSession(opened.context)
		const doc = session.state.doc
		const table = firstTable(doc)
		let tablePos = -1

		doc.forEach((node, pos) => {
			if (node === table) tablePos = pos
		})

		const cell = (vMerge: string | null): Node =>
			nodes.table_cell.create({ colspan: 1, vMerge }, nodes.paragraph.create(null, docxSchema.text("x")))
		const rows = [cell(null), cell("continue"), cell("continue")]
		const at = tablePos + 1 + table.child(0).nodeSize
		const tr = session.state.tr.insert(at, [
			nodes.table_row.create(null, rows),
			nodes.table_row.create(null, [cell(null), cell(null), cell("continue")])
		])
		const fix = TABLES_STAGE?.repair?.([tr], EditorState.create({ doc: tr.doc }), {})
		const healed = firstTable(fix?.doc ?? tr.doc)
		const merges = [1, 2].map(r => {
			const out: (string | null)[] = []

			healed.child(r).forEach(child => out.push(child.attrs["vMerge"] as string | null))

			return out
		})

		// Under a row of plain cells: b continues nothing below, so it is none; c starts the merge the row below
		// continues.
		expect(merges).toEqual([
			[null, null, "restart"],
			[null, null, "continue"]
		])
	})

	it("heals the merges of new rows a later transaction rebuilt whole blocks around", async () => {
		// The tracking stage marks a big tracked paste by rebuilding the blocks it touched in one step.
		const opened = await openBytes(docx(GRID3))
		const doc = new DocxEditorSession(opened.context).state.doc
		const table = firstTable(doc)
		let tablePos = -1

		doc.forEach((node, pos) => {
			if (node === table) tablePos = pos
		})

		const cell = (vMerge: string | null): Node =>
			nodes.table_cell.create({ colspan: 1, vMerge }, nodes.paragraph.create(null, docxSchema.text("x")))
		const tr = EditorState.create({ doc }).tr.insert(
			tablePos + 1 + table.child(0).nodeSize,
			nodes.table_row.create(null, [cell(null), cell("continue"), cell(null)])
		)
		const pasted = tr.doc.child(1)
		const bulk = markInternal(
			EditorState.create({ doc: tr.doc }).tr.replaceWith(tablePos, tablePos + pasted.nodeSize, pasted.copy(pasted.content))
		)
		const fix = TABLES_STAGE?.repair?.([tr, bulk], EditorState.create({ doc: bulk.doc }), {})
		const merges: (string | null)[] = []

		firstTable(fix?.doc ?? bulk.doc)
			.child(1)
			.forEach(child => merges.push(child.attrs["vMerge"] as string | null))

		expect(merges).toEqual([null, null, null])
	})

	it("finds a column border under a press, as the grid column it ends", async () => {
		const borders =
			'<w:tblW w:w="0" w:type="auto"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/>' +
			'<w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders>'
		const { editor } = await pagedEditor(
			docx(
				tbl(
					[2000, 2000, 2000],
					[1, 2].map(row => tr(["a", "b", "c"].map(column => tc(`${column}${row}`, W(2000))))),
					borders
				)
			)
		)
		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const edges = new Map<number, number>()

		for (let k = 0; k < page.graphicCount; k++) {
			const [x = 0, y = 0, width = 0, height = 0] = page.graphicFloats.subarray(k * 4, k * 4 + 4)

			if (height > width && !edges.has(Math.round(x + width / 2))) edges.set(Math.round(x + width / 2), y + height / 2)
		}

		const xs = [...edges.keys()].sort((a, b) => a - b)

		expect(xs.length).toBe(4)

		const hit = (x: number): string | undefined => {
			const found = editor.hitObject(0, x + 1, edges.get(x) ?? 0)

			return found?.kind === "tableBorder" ? found.part : undefined
		}

		// The left edge ends no column; the others end columns 0, 1 and 2.
		expect(xs.map(hit)).toEqual([undefined, "column:0", "column:1", "column:2"])

		const found = editor.hitObject(0, (xs[1] ?? 0) - 2, edges.get(xs[1] ?? 0) ?? 0)

		expect(found).toMatchObject({ kind: "tableBorder", story: editor.activeStory, part: "column:0" })
		expect(editor.state.doc.nodeAt(found?.pos ?? -1)?.type).toBe(nodes.table)
		// Off a border: no hit.
		expect(editor.hitObject(0, (xs[1] ?? 0) + 20, edges.get(xs[1] ?? 0) ?? 0)).toBeUndefined()

		// The grab distance is the same on screen at every zoom.
		const y = edges.get(xs[1] ?? 0) ?? 0

		expect(editor.hitObject(0, (xs[1] ?? 0) - 2.5, y, 2)).toBeUndefined()
		expect(editor.hitObject(0, (xs[1] ?? 0) - 5, y, 0.5)).toMatchObject({ kind: "tableBorder", part: "column:0" })
		editor.dispose()
	})

	it("finds the column a border ends next to merged cells, in nested and in right-to-left tables", async () => {
		const sides = (insideV: boolean): string =>
			["top", "left", "bottom", "right", "insideH", ...(insideV ? ["insideV"] : [])]
				.map(side => `<w:${side} w:val="single" w:sz="4"/>`)
				.join("")
		const borders = `<w:tblW w:w="0" w:type="auto"/><w:tblBorders>${sides(true)}</w:tblBorders>`
		// Per row band (top to bottom), the hit of each vertical border left to right: "<table>:<part>", the
		// table by the first text in it.
		const hits = async (bytes: Uint8Array): Promise<string[][]> => {
			const { editor } = await pagedEditor(bytes)
			const page = editor.page(0)

			if (page === undefined) throw new Error("no page")

			const bands = new Map<string, { x: number; y: number }[]>()

			for (let k = 0; k < page.graphicCount; k++) {
				const [x = 0, y = 0, width = 0, height = 0] = page.graphicFloats.subarray(k * 4, k * 4 + 4)
				const key = `${y.toFixed(1)}:${height.toFixed(1)}`

				if (height > width) bands.set(key, [...(bands.get(key) ?? []), { x: x + width / 2, y: y + height / 2 }])
			}

			const out = [...bands.values()]
				.sort((a, b) => (a[0]?.y ?? 0) - (b[0]?.y ?? 0))
				.map(band =>
					band
						.sort((a, b) => a.x - b.x)
						.map(({ x, y }) => {
							const found = editor.hitObject(0, x + 1, y)

							if (found?.kind !== "tableBorder") return "-"

							const table = editor.state.doc.nodeAt(found.pos)

							return `${table?.type === nodes.table ? (table.textContent.slice(0, 2) ?? "") : "?"}:${found.part ?? ""}`
						})
				)

			editor.dispose()

			return out
		}

		// b1 merged down over the second row: the border right of it in that row ends column 1.
		const merged = tbl(
			[2000, 2000, 2000],
			[
				tr([tc("a1", W(2000)), tc("b1", `${W(2000)}<w:vMerge w:val="restart"/>`), tc("c1", W(2000))]),
				tr([tc("a2", W(2000)), tc("", `${W(2000)}<w:vMerge/>`), tc("c2", W(2000))])
			],
			borders
		)

		expect(await hits(docx(merged))).toEqual([
			["-", "a1:column:0", "a1:column:1", "a1:column:2"],
			["-", "a1:column:0", "a1:column:1", "a1:column:2"]
		])

		// A table nested in the left cell: its borders are its own columns, the outer ones the outer table's.
		const inner = tbl(
			[1000, 1000],
			[tr([tc("x1", W(1000)), tc("y1", W(1000))])],
			`<w:tblW w:w="0" w:type="auto"/><w:tblBorders>${sides(true)}</w:tblBorders>`
		)
		const nested = tbl(
			[3000, 3000],
			[`<w:tr><w:tc><w:tcPr>${W(3000)}</w:tcPr>${p("o1")}${inner}${p("")}</w:tc>${tc("o2", W(3000))}</w:tr>`],
			borders
		)

		expect(new Set((await hits(docx(nested))).map(band => band.join(" ")))).toEqual(
			new Set(["- o1:column:0 o1:column:1", "- x1:column:0 x1:column:1"])
		)

		// Right to left: the leftmost border ends the last column, the rightmost (the table's start) none.
		const rtl = tbl(
			[2000, 2000, 2000],
			[1, 2].map(row => tr(["a", "b", "c"].map(column => tc(`${column}${row}`, W(2000))))),
			`<w:bidiVisual/>${borders}`
		)

		expect(await hits(docx(rtl))).toEqual([
			["a1:column:2", "a1:column:1", "a1:column:0", "-"],
			["a1:column:2", "a1:column:1", "a1:column:0", "-"]
		])

		// Right to left from the table style too (what a row whose lines give no order goes by).
		const styled = await pagedEditor(
			docx(
				tbl([2000, 2000], [tr([tc("a1", W(2000)), tc("b1", W(2000))])], `<w:tblStyle w:val="Rtl"/>${borders}`),
				'<w:style w:type="table" w:styleId="Rtl"><w:name w:val="Rtl"/><w:tblPr><w:bidiVisual/></w:tblPr></w:style>'
			)
		)

		expect(rightToLeft(styled.editor, firstTable(styled.editor.state.doc))).toBe(true)
		styled.editor.dispose()
	})

	it("finds the column a border ends next to cells with sideways text longer than they are wide", async () => {
		const sides = ["top", "left", "bottom", "right", "insideH", "insideV"].map(side => `<w:${side} w:val="single" w:sz="4"/>`).join("")
		const borders = `<w:tblW w:w="0" w:type="auto"/><w:tblLayout w:type="fixed"/><w:tblBorders>${sides}</w:tblBorders>`
		const tall = '<w:trHeight w:val="2500" w:hRule="exact"/>'
		const hits = async (table: string): Promise<(string | undefined)[]> => {
			const { editor } = await pagedEditor(docx(table))
			const page = editor.page(0)
			const edges: { x: number; y: number }[] = []

			for (let k = 0; k < (page?.graphicCount ?? 0); k++) {
				const [x = 0, y = 0, width = 0, height = 0] = page?.graphicFloats.subarray(k * 4, k * 4 + 4) ?? []

				if (page?.graphicInts[k * GRAPHIC_INTS] === PageGraphic.BORDER && height > width)
					edges.push({ x: x + width / 2, y: y + height / 2 })
			}

			const found = edges.sort((a, b) => a.x - b.x).map(({ x, y }) => editor.hitObject(0, x + 1, y)?.part)

			editor.dispose()

			return found
		}

		for (const direction of ["tbRl", "btLr"]) {
			const turned = (text: string): string => tc(text, `${W(500)}<w:textDirection w:val="${direction}"/>`)

			expect(
				await hits(tbl([500, 2000, 2000], [tr([turned("Quarterly results"), tc("b1", W(2000)), tc("c1", W(2000))], tall)], borders))
			).toEqual([undefined, "column:0", "column:1", "column:2"])
			expect(
				await hits(
					tbl(
						[500, 500, 500],
						[
							tr(
								["Quarterly results", "Yearly results", "Total of all"].map(text => turned(text)),
								tall
							)
						],
						borders
					)
				)
			).toEqual([undefined, "column:0", "column:1", "column:2"])
		}
	})

	it("leaves the caret where deleted columns were, so that the command run again takes the next one", async () => {
		const caret = (session: DocxEditorSession): string => session.state.selection.$from.node(-1).textContent
		const run = async (table: string, from: string, to = from, prepare?: (session: DocxEditorSession) => void): Promise<string> => {
			const session = new DocxEditorSession((await openBytes(docx(table))).context)

			prepare?.(session)
			select(session, from, to)
			expect(session.execute({ type: "table.column.delete" })).toBe(true)

			// Never in a cell a merge covers, which no page shows.
			expect(session.state.selection.$from.node(-1).attrs["vMerge"]).not.toBe("continue")

			return caret(session)
		}
		const tracking = (session: DocxEditorSession): void => {
			session.context.review.tracking = true
			session.context.identity.author = "Ann Author"
		}

		expect(await run(GRID3, "b2")).toBe("c2")
		expect(await run(GRID3, "a2", "b2")).toBe("c2")
		// The last column: the one before it.
		expect(await run(GRID3, "c3")).toBe("b3")
		// Tracked, the column stays: the caret in it, in its row.
		expect(await run(GRID3, "b2", "b2", tracking)).toBe("b2")

		// A spanning cell left narrower is where the column was.
		const title = tbl(
			[2000, 2000, 2000],
			[tr([tc("heading", `${W(6000)}<w:gridSpan w:val="3"/>`)]), tr(["a2", "b2", "c2"].map(text => tc(text, W(2000))))]
		)

		expect(await run(title, "b2")).toBe("c2")

		// A row above that goes with its only cell does not move the caret on.
		const dropped = tbl(
			[2000, 2000],
			[
				tr([tc("only", W(2000))], '<w:gridBefore w:val="1"/>'),
				tr([tc("a2", W(2000)), tc("b2", W(2000))]),
				tr([tc("a3", W(2000)), tc("b3", W(2000))])
			]
		)

		expect(await run(dropped, "b2")).toBe("a2")
		expect(await run(dropped, "only")).toBe("a2")

		// The column after it merged down: in the merge's first cell, from any of its rows, also below a row that goes.
		const last = (first: string): string =>
			tbl(
				[2000, 2000, 2000],
				[
					first,
					tr([tc("a1", W(2000)), tc("b1", W(2000)), tc("c1", `${W(2000)}<w:vMerge w:val="restart"/>`)]),
					tr([tc("a2", W(2000)), tc("b2", W(2000)), tc("", `${W(2000)}<w:vMerge/>`)]),
					tr([tc("a3", W(2000)), tc("b3", W(2000)), tc("", `${W(2000)}<w:vMerge/>`)])
				]
			)

		for (const first of ["", tr([tc("only", W(2000))], '<w:gridBefore w:val="1"/><w:gridAfter w:val="1"/>')])
			for (const from of ["b1", "b2", "b3"]) expect(await run(last(first), from)).toBe("c1")

		// Merged over the column too: in the cell left narrower, or, with nothing after it, before it.
		expect(await run(MERGED, "b3", "c3")).toBe("a2")
		expect(await run(MERGED, "b3")).toBe("c3")
	})

	it("leaves the caret in a cell the pages show when rows are inserted or deleted next to a merge", async () => {
		for (const [type, tracked] of [
			["table.row.insertAbove", false],
			["table.row.insertBelow", false],
			["table.row.delete", false],
			["table.row.delete", true]
		] as const) {
			const session = new DocxEditorSession((await openBytes(docx(MERGED))).context)

			session.context.review.tracking = tracked
			session.context.identity.author = "Ann Author"
			select(session, "b3")
			expect(session.execute({ type })).toBe(true)
			expect(session.state.selection.$from.node(-1).type).toBe(nodes.table_cell)
			expect(session.state.selection.$from.node(-1).attrs["vMerge"], type).toBe(null)
		}
	})

	it("sets table and cell properties", async () => {
		const { bytes } = await edited(docx(GRID3), session => select(session, "a1", "b2"), [
			{ type: "table.row.header" },
			{ type: "table.align", align: "center" },
			{ type: "table.cell.shading", fill: "ffee00" },
			{ type: "table.cell.vAlign", align: "bottom" },
			{ type: "table.column.width", index: 0, twips: 3000 }
		])
		const xml = await partXml(bytes)

		expect(xml.match(/<w:tblHeader\/>/g)?.length).toBe(2)
		expect(xml).toContain('<w:jc w:val="center"/>')
		expect(xml.match(/<w:shd w:val="clear" w:color="auto" w:fill="FFEE00"\/>/g)?.length).toBe(4)
		expect(xml.match(/<w:vAlign w:val="bottom"\/>/g)?.length).toBe(4)
		expect((await reopen(bytes)).grid).toEqual([3000, 1000, 2000])
	})

	it("drags the last border of a table in percent by its percentage, the other borders staying", async () => {
		const sides = ["top", "left", "bottom", "right", "insideH", "insideV"].map(side => `<w:${side} w:val="single" w:sz="4"/>`).join("")
		const pct = tbl(
			[2000, 2000, 2000],
			[tr(["a", "b", "c"].map(text => tc(text, W(2000))))],
			`<w:tblW w:w="5000" w:type="pct"/><w:tblBorders>${sides}</w:tblBorders>`
		)
		const edges = async (bytes: Uint8Array): Promise<number[]> => {
			const { editor } = await pagedEditor(bytes)
			const page = editor.page(0)
			const out = new Set<number>()

			for (let k = 0; k < (page?.graphicCount ?? 0); k++) {
				const [x = 0, , width = 0, height = 0] = page?.graphicFloats.subarray(k * 4, k * 4 + 4) ?? []

				if (height > width) out.add(Math.round(x + width / 2))
			}

			editor.dispose()

			return [...out].sort((a, b) => a - b)
		}
		const before = await edges(docx(pct))
		const { bytes } = await edited(docx(pct), session => select(session, "c"), [{ type: "table.column.width", index: 2, twips: 1000 }])
		const after = await edges(bytes)

		expect(await partXml(bytes)).toContain('<w:tblW w:w="4167" w:type="pct"/>')
		expect(after.slice(0, 3)).toEqual(before.slice(0, 3))
		expect(after[3]).toBeLessThan(before[3] ?? 0)
	})

	it("repeats header rows again on the pages after one they left no room on", async () => {
		const exact = (twips: number): string => `<w:trHeight w:val="${String(twips)}" w:hRule="exact"/>`
		const page =
			'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
		// Two columns from a continuous section break below "start" (864 px of text): the second column on the
		// first page is not empty, so the header repeated there (100 px) leaves no room for "big" (800 px). That
		// column stays without a body row, the next one has no header and takes "big", and the columns after it
		// repeat the header again.
		const table = tbl(
			[2000],
			[
				tr([tc("H", W(2000))], `<w:tblHeader/>${exact(1500)}`),
				tr([tc("r1", W(2000))], exact(9000)),
				tr([tc("big", W(2000))], exact(12000)),
				...Array.from({ length: 12 }, (_, k) => tr([tc(`s${String(k + 1)}`, W(2000))], exact(1500)))
			]
		)
		const body =
			`<w:p><w:pPr><w:sectPr>${page}</w:sectPr></w:pPr><w:r><w:t>start</w:t></w:r></w:p>` +
			`${table}${p("end")}<w:sectPr><w:type w:val="continuous"/>${page}<w:cols w:num="2" w:space="720"/></w:sectPr>`
		const layout = await layOut(buildDocx({ body }))
		const texts = layout.pages.flatMap(page => page.sourceTexts.filter(text => text !== ""))

		expect(texts.slice(0, texts.indexOf("s1") + 1)).toEqual(["start", "H", "r1", "H", "big", "H", "s1"])
	})

	it("lays header rows too tall to repeat out no further than the page on every page", async () => {
		const rows = (header: number): string[] =>
			Array.from({ length: 400 }, (_, k) => tr([tc(`row ${k + 1}`, W(2000))], k < header ? "<w:tblHeader/>" : ""))
		const laid = vi.spyOn(TableLayout.prototype as unknown as { layoutRow(...args: unknown[]): unknown }, "layoutRow")
		const layout = await layOut(docx(tbl([2000], rows(200))))
		const repeated = laid.mock.calls.filter(call => call[3] === true).length

		laid.mockRestore()

		const plain = await layOut(docx(tbl([2000], rows(0))))
		const texts = (page: (typeof layout.pages)[number]): readonly string[] => page.sourceTexts.filter(text => text !== "")

		expect(layout.pages.length).toBeGreaterThan(6)
		// A page takes under 60 rows.
		expect(repeated).toBeGreaterThan(0)
		expect(repeated).toBeLessThan(60 * layout.pages.length)
		expect(layout.pages.map(texts)).toEqual(plain.pages.map(texts))
	})

	it("keeps the header rows from ending inside a vertical merge", async () => {
		const session = new DocxEditorSession((await openBytes(docx(MERGED))).context)
		const headers = (): boolean[] => {
			const out: boolean[] = []
			const table = firstTable(session.state.doc)

			for (let r = 0; r < table.childCount; r++) out.push(tableMap(table, session.story.part, session.context.store).row(r).header)

			return out
		}

		// a2 is merged down to the last row: repeating the second row repeats them all.
		select(session, "b2")
		expect(session.execute({ type: "table.row.header" })).toBe(true)
		expect(headers()).toEqual([true, true, true, true])

		select(session, "b3")
		expect(session.execute({ type: "table.row.header" })).toBe(true)
		expect(headers()).toEqual([true, false, false, false])

		// Merging a header row's cell with the row below makes that row a header row too.
		select(session, "b1", "b2")
		expect(session.execute({ type: "table.cells.merge" })).toBe(true)
		expect(headers()).toEqual([true, true, false, false])
	})

	it("saves the source bytes again after every edit is undone", async () => {
		const source = docx(MERGED)
		const opened = await openBytes(source)
		const session = new DocxEditorSession(opened.context, { proof: writerProof(opened.context) })

		select(session, "b2")

		const commands: DocxEditorCommand[] = [
			{ type: "table.row.insertBelow" },
			{ type: "table.column.insertLeft" },
			{ type: "table.row.delete" },
			{ type: "table.cell.shading", fill: "00FF00" }
		]

		for (const command of commands) expect(session.execute(command), command.type).toBe(true)

		for (let k = 0; k < commands.length; k++) session.execute({ type: "history.undo" })

		const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

		expect(result.bytes).toBeDefined()
		expect(await partXml(result.bytes as Uint8Array)).toBe(await partXml(source))
		expect(tableMap(firstTable(session.state.doc), session.story.part, opened.context.store).height).toBe(4)
	})

	it("edits nested tables and rows with grid columns before and after their cells", async () => {
		const nested = tbl([4000, 4000], [tr([`<w:tc>${p("outer")}${GRID3}${p("")}</w:tc>`, tc("right")])])
		const inner = await edited(docx(nested), session => select(session, "b2"), [
			{ type: "table.row.insertBelow" },
			{ type: "table.column.delete" }
		])
		const outer = firstTable((await reopen(inner.bytes)).table.child(0).child(0))

		// The caret went to the new row's first cell: its column went.
		expect(shape(outer)).toEqual(["b1:1 c1:1", "b2:1 c2:1", ":1 :1", "b3:1 c3:1"])

		const offset = tbl(
			[1000, 2000, 2000],
			[tr([tc("x1", W(2000)), tc("y1", W(2000))], '<w:gridBefore w:val="1"/>'), tr(["x2", "y2", "z2"].map(text => tc(text)))]
		)
		const left = await edited(docx(offset), session => select(session, "x2"), [{ type: "table.column.insertLeft" }])
		const back = await reopen(left.bytes)

		expect(shape(back.table)).toEqual(["x1:1 y1:1", ":1 x2:1 y2:1 z2:1"])
		expect(await partXml(left.bytes)).toContain('<w:gridBefore w:val="2"/>')
	})

	it("uses the document's grid style for a new table and sets table styles", async () => {
		const styles =
			'<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4"/></w:tblBorders></w:tblPr></w:style>' +
			'<w:style w:type="table" w:styleId="Fancy"><w:name w:val="Fancy Table"/></w:style>'
		const { bytes, layout } = await edited(docx(GRID3, styles), session => select(session, "b2"), [
			{ type: "table.style", styleId: "fancy" }
		])

		expect(await partXml(bytes)).toContain('<w:tblStyle w:val="Fancy"/>')
		expect(layout.session.snapshot().context.table?.styles.map(style => style.id)).toEqual(["TableGrid", "Fancy"])
		expect(layout.session.execute({ type: "table.style", styleId: "Missing" })).toBe(false)

		const inserted = await edited(docx("", styles), session => select(session, "After"), [{ type: "table.insert", rows: 1, cols: 2 }])
		const xml = await partXml(inserted.bytes)

		expect(xml).toContain('<w:tblStyle w:val="TableGrid"/>')
		expect(xml).not.toContain("<w:tblBorders>")
	})

	it("records row and cell insertions and deletions while changes are tracked", async () => {
		const { bytes } = await edited(
			docx(GRID3),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				select(session, "b2")
			},
			[
				{ type: "table.row.insertBelow" },
				{ type: "table.row.delete" },
				session => select(session, "b2"),
				{ type: "table.row.delete" },
				session => select(session, "a1"),
				{ type: "table.column.delete" }
			]
		)
		const xml = await partXml(bytes)
		const { opened, table } = await reopen(bytes)
		const part = opened.model.parts[opened.model.body?.part ?? 0]

		// The inserted row was deleted again: it is gone, not marked.
		expect(shape(table)).toEqual(["a1:1 b1:1 c1:1", "a2:1 b2:1 c2:1", "a3:1 b3:1 c3:1"])
		expect(xml).toMatch(/<w:trPr><w:del w:id="\d+" w:author="Ann Author" w:date="[0-9T:-]+Z"\/><\/w:trPr>/)
		expect(xml.match(/<w:cellDel w:id="\d+" w:author="Ann Author"/g)?.length).toBe(3)
		expect([...(part?.rows.revision ?? [])]).toEqual([0, RevisionFlag.Deleted, 0])

		const kept = await edited(
			docx(GRID3),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				select(session, "b2")
			},
			[{ type: "table.row.insertAbove" }]
		)

		expect(await partXml(kept.bytes)).toMatch(/<w:tr><w:trPr><w:ins w:id="\d+" w:author="Ann Author"/)

		const anonymous = await editedLayout(docx(GRID3))

		anonymous.context.review.tracking = true
		select(anonymous.session, "b2")
		expect(anonymous.session.execute({ type: "table.row.insertBelow" })).toBe(false)
	})

	it("takes tracked cells back for accept and reject", async () => {
		const opened = await openBytes(docx(MERGED))
		const session = new DocxEditorSession(opened.context)

		session.context.review.tracking = true
		session.context.identity.author = "Ann Author"
		select(session, "c1")
		expect(session.execute({ type: "table.column.delete" })).toBe(true)
		session.context.review.tracking = false

		const doc = session.state.doc
		const table = firstTable(doc)
		let pos = -1

		doc.descendants((node, at) => {
			if (node === table) pos = at

			return pos < 0
		})

		const map = tableMap(table, session.story.part, opened.context.store)
		const bits = (node: Node): number[] => {
			const out: number[] = []

			node.forEach(row => row.forEach(cell => out.push(cell.attrs["revision"] as number)))

			return out
		}

		expect(bits(table)).toEqual([
			0,
			0,
			RevisionFlag.Deleted,
			0,
			0,
			RevisionFlag.Deleted,
			0,
			0,
			RevisionFlag.Deleted,
			0,
			0,
			RevisionFlag.Deleted
		])

		// Reject the first deletion, accept the others (the column's last cells go; no merge runs there).
		const tr = session.state.tr

		clearCellRevision(tr, pos, 0, 2, RevisionFlag.Deleted)
		expect(
			removeCells(
				tr,
				map,
				pos,
				[1, 2, 3].map(row => ({ row, index: 2 }))
			)
		).toBe(true)
		// As accept/reject runs it: a transaction of the session's own kind.
		expect(session.dispatch(markCommand(tr))).toBe(true)
		expect(shape(firstTable(session.state.doc))).toEqual(["a1:1 b1:1 c1:1", "a2:1:r b2:1", ":1:c b3:1", ":1:c b4:1"])
		expect(bits(firstTable(session.state.doc)).every(value => value === 0)).toBe(true)
		// Cells a vertical merge runs through stay.
		expect(
			removeCells(session.state.tr, tableMap(firstTable(session.state.doc), session.story.part, opened.context.store), pos, [
				{ row: 1, index: 0 }
			])
		).toBe(false)
		expect((await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })).bytes).toBeDefined()
	})

	it("resolves a tracked column insertion or deletion next to a vertical merge as the untracked edit leaves the table", async () => {
		// b1 merged down over b2.
		const merged = docx(
			tbl(
				[2000, 2000, 2000],
				[
					tr([tc("a1", W(2000)), tc("b1", `${W(2000)}<w:vMerge w:val="restart"/>`), tc("c1", W(2000))]),
					tr([tc("a2", W(2000)), tc("", `${W(2000)}<w:vMerge/>`), tc("c2", W(2000))]),
					tr([tc("a3", W(2000)), tc("b3", W(2000)), tc("c3", W(2000))])
				]
			)
		)
		const tracking = (session: DocxEditorSession): void => {
			session.context.review.tracking = true
			session.context.identity.author = "Ann Author"
			select(session, "a1")
		}
		const resolved = async (layout: EditedLayout, accept: boolean): Promise<Uint8Array> => {
			const outcome = resolveChanges(layout.session, storyReviewIndex(layout.session), { all: true }, accept)

			expect(outcome.skipped).toBe(0)
			expect(outcome.tr === null || (await layout.edit(outcome.tr))).toBe(true)

			const saved = await layout.save()

			expect(pageDigest(layout.layout)).toEqual(await savedDigest(saved))

			return saved
		}
		const untracked = await partXml((await edited(merged, session => select(session, "a1"), [{ type: "table.column.delete" }])).bytes)

		for (const reopened of [false, true]) {
			const inserted = await edited(merged, tracking, [{ type: "table.column.insertLeft" }])

			expect(await partXml(await resolved(reopened ? await editedLayout(inserted.bytes) : inserted.layout, false))).toBe(
				await partXml(merged)
			)

			const deleted = await edited(merged, tracking, [{ type: "table.column.delete" }])
			const accepted = await partXml(await resolved(reopened ? await editedLayout(deleted.bytes) : deleted.layout, true))

			// The deleted column's grid column goes too.
			expect(accepted).toBe(untracked)
			expect(accepted).toMatch(/<w:tblGrid><w:gridCol w:w="2000"\/><w:gridCol w:w="2000"\/><\/w:tblGrid>/)
		}
	})

	it("accepts a tracked column deletion as the untracked one, cells reaching into the columns narrowed", async () => {
		const tracking = (session: DocxEditorSession): void => {
			session.context.review.tracking = true
			session.context.identity.author = "Ann Author"
		}
		const span = (count: number, width: number): string => `${W(width)}<w:gridSpan w:val="${count}"/>`
		const body = (row: number): string =>
			tr([tc(`a${row}`, W(1000)), tc(`b${row}`, W(2000)), tc(`c${row}`, W(3000)), tc(`d${row}`, W(1500))])
		const even = (row: number): string => tr(["a", "b", "c", "d"].map(column => tc(`${column}${row}`, W(2000))))
		const cases: readonly [string, ...(readonly [string, string])[]][] = [
			// A title over every column.
			[tbl([1000, 2000, 3000, 1500], [tr([tc("title", span(4, 7500))]), body(2), body(3)]), ["b2", "b2"]],
			// Grid columns before and after the cells of rows, and a cell reaching half into the columns.
			[
				tbl(
					[1000, 2000, 3000, 1500],
					[
						tr([tc("c1", W(3000)), tc("d1", W(1500))], '<w:gridBefore w:val="2"/><w:wBefore w:w="3000" w:type="dxa"/>'),
						body(2),
						tr([tc("a3", W(1000)), tc("b3", W(2000)), tc("cd3", span(2, 4500))]),
						tr([tc("a4", W(1000))], '<w:gridAfter w:val="3"/>')
					]
				),
				["b2", "c2"]
			],
			// A vertical merge after the column, under a title.
			[
				tbl(
					[1000, 2000, 3000],
					[
						tr([tc("title", span(3, 6000))]),
						tr([tc("a2", W(1000)), tc("b2", W(2000)), tc("c2", `${W(3000)}<w:vMerge w:val="restart"/>`)]),
						tr([tc("a3", W(1000)), tc("b3", W(2000)), tc("", `${W(3000)}<w:vMerge/>`)])
					]
				),
				["b2", "b2"]
			],
			// Rows ending before the others, with no grid columns after their cells recorded.
			[tbl([1000, 2000, 3000, 1500], [tr([tc("ab1", span(2, 3000))]), body(2)]), ["b2", "b2"]],
			[
				tbl(
					[1000, 2000, 3000, 1500, 1200],
					[
						tr([tc("a1", W(1000)), tc("b1", W(2000)), tc("cde1", span(3, 5700))]),
						tr([tc("a2", W(1000)), tc("b2", W(2000)), tc("cd2", span(2, 4500))]),
						tr([tc("abc3", span(3, 6000)), tc("d3", W(1500)), tc("e3", W(1200))])
					]
				),
				["abc3", "abc3"]
			],
			// Rows wider than a grid that gives no columns.
			[tbl([], [tr([tc("title", span(4, 7500))]), body(2), body(3)]), ["b2", "b2"]],
			// Columns apart, one after the other: under a title, with short rows and rows offset, and beside a merge.
			[tbl([2000, 2000, 2000, 2000], [tr([tc("title", span(4, 8000))]), even(2), even(3)]), ["a2", "a2"], ["c2", "c2"]],
			[tbl([2000, 2000, 2000, 2000], [tr([tc("title", span(4, 8000))]), even(2), even(3)]), ["d2", "d2"], ["a2", "b2"]],
			[
				tbl(
					[1000, 2000, 3000, 1500],
					[
						tr([tc("d1", W(1500))], '<w:gridBefore w:val="3"/>'),
						body(2),
						tr([tc("ab3", span(2, 3000)), tc("cd3", span(2, 4500))]),
						tr([tc("abc4", span(3, 6000))])
					]
				),
				["a2", "a2"],
				["c2", "c2"]
			],
			[
				tbl(
					[1000, 2000, 3000],
					[
						tr([tc("title", span(3, 6000))]),
						tr([tc("a2", W(1000)), tc("b2", `${W(2000)}<w:vMerge w:val="restart"/>`), tc("c2", W(3000))]),
						tr([tc("a3", W(1000)), tc("", `${W(2000)}<w:vMerge/>`), tc("c3", W(3000))])
					]
				),
				["a2", "a2"],
				["c2", "c2"]
			]
		]

		for (const [table, ...columns] of cases) {
			const bytes = docx(table)
			const deletions = columns.flatMap(([from, to]) => [
				(session: DocxEditorSession): void => select(session, from, to),
				{ type: "table.column.delete" } as const
			])
			const untracked = await partXml((await edited(bytes, () => undefined, deletions)).bytes)

			for (const reopened of [false, true]) {
				const deleted = await edited(bytes, tracking, deletions)
				const layout = reopened ? await editedLayout(deleted.bytes) : deleted.layout
				const outcome = resolveChanges(layout.session, storyReviewIndex(layout.session), { all: true }, true)

				expect(outcome.skipped).toBe(0)
				expect(outcome.tr !== null && (await layout.edit(outcome.tr))).toBe(true)

				const saved = await layout.save()

				expect(pageDigest(layout.layout)).toEqual(await savedDigest(saved))
				expect(await partXml(saved)).toBe(untracked)
			}
		}
	})

	it("rejects a tracked column insertion in a table with short rows without cutting the columns put back", async () => {
		// Short rows without w:gridAfter: the title is as wide as they are with the inserted cell. Few rows, and as many
		// as are resolved in one rebuild.
		for (const count of [1, 70]) {
			const bytes = docx(
				tbl(
					[1000, 2000],
					[
						tr([tc("title", `${W(3000)}<w:gridSpan w:val="2"/>`)]),
						...Array.from({ length: count }, (_, k) => tr([tc(`a${String(k)}`, W(1000))]))
					]
				)
			)
			const inserted = await edited(
				bytes,
				session => {
					session.context.review.tracking = true
					session.context.identity.author = "Ann Author"
					select(session, "a0")
				},
				[{ type: "table.column.insertRight" }]
			)

			for (const layout of [await editedLayout(inserted.bytes), inserted.layout]) {
				const outcome = resolveChanges(layout.session, storyReviewIndex(layout.session), { all: true }, false)

				expect(outcome.skipped).toBe(0)
				expect(outcome.tr !== null && (await layout.edit(outcome.tr))).toBe(true)
				expect(await partXml(await layout.save())).toBe(await partXml(bytes))
			}
		}
	})

	it("takes cells out of single rows with the others as they are", async () => {
		// b2 deleted as Word's Delete Cells does; b3 stays, so no column goes.
		const opened = await openBytes(
			docx(
				tbl(
					[2000, 2000, 2000],
					[
						tr([tc("title", `${W(6000)}<w:gridSpan w:val="3"/>`)]),
						tr([tc("a2", W(2000)), tc("b2", `${W(2000)}<w:cellDel w:id="1" w:author="Bob"/>`), tc("c2", W(2000))]),
						tr([tc("a3", W(2000)), tc("b3", W(2000)), tc("c3", W(2000))])
					]
				)
			)
		)
		const session = new DocxEditorSession(opened.context)
		const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, true)

		expect(outcome.tr !== null && session.dispatch(outcome.tr)).toBe(true)
		expect(shape(firstTable(session.state.doc))).toEqual(["title:3", "a2:1 c2:1", "a3:1 b3:1 c3:1"])
		expect(firstTable(session.state.doc).attrs["grid"]).toEqual([2000, 2000, 2000])
	})

	it("cuts a spanning cell once when a rejected insertion's record gave it its span back but not the grid", async () => {
		// An inserted column recorded without w:tblGridChange.
		const stamp = 'w:id="1" w:author="Bob"'
		const opened = await openBytes(
			docx(
				tbl(
					[2000, 1000, 2000],
					[
						tr([
							tc(
								"title",
								`${W(5000)}<w:gridSpan w:val="3"/><w:tcPrChange ${stamp}><w:tcPr>${W(4000)}<w:gridSpan w:val="2"/></w:tcPr></w:tcPrChange>`
							)
						]),
						tr([tc("a2", W(2000)), tc("new", `${W(1000)}<w:cellIns ${stamp}/>`), tc("b2", W(2000))])
					]
				)
			)
		)
		const session = new DocxEditorSession(opened.context)
		const outcome = resolveChanges(session, storyReviewIndex(session), { all: true }, false)

		expect(outcome.skipped).toBe(0)
		expect(outcome.tr !== null && session.dispatch(outcome.tr)).toBe(true)
		expect(shape(firstTable(session.state.doc))).toEqual(["title:2", "a2:1 b2:1"])
		expect(firstTable(session.state.doc).attrs["grid"]).toEqual([2000, 2000])
	})

	it("saves a tracked cell change of a cell merged or split since with the width rejecting it gives", async () => {
		const tracking = (session: DocxEditorSession): void => {
			session.context.review.tracking = true
			session.context.identity.author = "Ann Author"
			select(session, "b2")
		}
		const scripts: (DocxEditorCommand | ((session: DocxEditorSession) => void))[][] = [
			[
				{ type: "table.cell.shading", fill: "00FF00" },
				{ type: "table.cell.split", rows: 1, cols: 2 }
			],
			[{ type: "table.column.width", index: 0, twips: 3000 }, session => select(session, "a2", "b2"), { type: "table.cells.merge" }]
		]

		for (const script of scripts) {
			const inSession = await edited(docx(GRID3), tracking, script)
			const reopened = await editedLayout(inSession.bytes)

			for (const layout of [inSession.layout, reopened]) {
				const outcome = resolveChanges(layout.session, storyReviewIndex(layout.session), { all: true }, false)

				expect(outcome.tr === null || (await layout.edit(outcome.tr))).toBe(true)
			}

			expect(await partXml(await reopened.save())).toBe(await partXml(await inSession.layout.save()))
		}
	})

	it("leaves out a row's property element its resolved insertion leaves empty", async () => {
		const { bytes } = await edited(
			docx(GRID3),
			session => {
				session.context.review.tracking = true
				session.context.identity.author = "Ann Author"
				select(session, "b2")
			},
			[{ type: "table.row.insertBelow" }]
		)

		for (const accept of [true, false]) {
			const layout = await editedLayout(bytes)
			const outcome = resolveChanges(layout.session, storyReviewIndex(layout.session), { all: true }, accept)

			expect(outcome.tr !== null && (await layout.edit(outcome.tr))).toBe(true)

			const xml = await partXml(await layout.save())

			expect(xml).not.toMatch(/<w:trPr><\/w:trPr>/)
			if (!accept) expect(xml).toBe(await partXml(docx(GRID3)))
		}
	})

	it("models new rows and cells on a copy of another part's, and reports a copied cell's fill and alignment", async () => {
		const copiedTable = tbl(
			[3000],
			[
				tr(
					[
						tc(
							"x1",
							`${W(3000)}<w:shd w:val="clear" w:color="auto" w:fill="DDDDDD" w:themeFill="accent1" w:themeFillTint="33"/><w:vAlign w:val="center"/>`
						)
					],
					'<w:cantSplit/><w:trHeight w:val="700"/>'
				)
			]
		)
		const opened = await openSpec({
			body: copiedTable + p("End") + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
			headers: { rIdH: p("Head") }
		})
		const story = opened.context.model.stories.find(entry => entry.kind === "header")

		if (story === undefined) throw new Error("no header")

		const body = new DocxEditorSession(opened.context)
		const header = new DocxEditorSession(opened.context, { story })
		const copied = body.state.doc.slice(0, body.state.doc.child(0).nodeSize)

		header.dispatch(header.state.tr.setSelection(TextSelection.create(header.state.doc, textPos(header.state.doc, "Head"))))
		expect(
			header.dispatch(
				header.state.tr.replaceSelection(
					freshSlice(copied, sourceCopies(opened.context), body.story.part.index, header.story.part.index)
				)
			)
		).toBe(true)
		select(header, "x1")
		// The copy's fill is a theme colour: reported as that.
		expect(header.snapshot().context.table).toMatchObject({ shading: "theme:accent1/tint:51", vAlign: "center" })

		expect(header.execute({ type: "table.row.insertBelow" })).toBe(true)
		select(header, "x1")
		expect(header.execute({ type: "table.column.insertRight" })).toBe(true)
		// While tracking too, and split.
		header.context.review.tracking = true
		header.context.identity.author = "Ann Author"
		select(header, "x1")
		expect(header.execute({ type: "table.row.insertAbove" })).toBe(true)
		header.context.review.tracking = false
		select(header, "x1")
		expect(header.execute({ type: "table.cell.split", rows: 1, cols: 2 })).toBe(true)

		const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })
		const xml = await partXml(result.bytes as Uint8Array, "word/header1.xml")

		// Three rows, each with the copied row's properties; seven cells, each with the copied cell's fill.
		expect(xml.match(/<w:trPr><w:cantSplit\/><w:trHeight w:val="700"\/>(?:<w:ins [^>]*\/>)?<\/w:trPr>/g)).toHaveLength(3)
		expect(xml.match(/w:fill="DDDDDD" w:themeFill="accent1" w:themeFillTint="33"\/><w:vAlign w:val="center"\/>/g)).toHaveLength(7)
	})

	describe("edits of a copy of another part's table", () => {
		const ROW = '<w:cantSplit/><w:trHeight w:val="700"/><w:tblHeader/>'
		const cells = (...texts: string[]): string[] => texts.map(text => tc(text, W(3000)))

		// `table`, the body's first block once `edit` ran, pasted into the header, the selection in x1, and the header
		// as saved.
		async function pasted(
			table: string,
			edit: (body: DocxEditorSession) => void = () => undefined
		): Promise<{ header: DocxEditorSession; save: () => Promise<string> }> {
			const opened = await openSpec({
				body: table + p("End") + '<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/></w:sectPr>',
				headers: { rIdH: p("Head") }
			})
			const story = opened.context.model.stories.find(entry => entry.kind === "header")

			if (story === undefined) throw new Error("no header")

			const body = new DocxEditorSession(opened.context)
			const header = new DocxEditorSession(opened.context, { story })

			edit(body)

			const copied = body.state.doc.slice(0, body.state.doc.child(0).nodeSize)

			header.dispatch(header.state.tr.setSelection(TextSelection.create(header.state.doc, textPos(header.state.doc, "Head"))))
			header.dispatch(
				header.state.tr.replaceSelection(
					freshSlice(copied, sourceCopies(opened.context), body.story.part.index, header.story.part.index)
				)
			)
			select(header, "x1")

			return {
				header,
				save: async () =>
					partXml(
						(await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [body, header] })).bytes as Uint8Array,
						"word/header1.xml"
					)
			}
		}

		it("takes the row properties it was copied with off", async () => {
			const { header, save } = await pasted(tbl([3000, 3000], [tr(cells("x1", "y1"), ROW), tr(cells("x2", "y2"))]))

			expect(header.snapshot().context.table).toMatchObject({
				headerRow: true,
				rowHeight: 700,
				rowHeightRule: "atLeast",
				rowBreaks: false
			})
			expect(await save()).toContain(`<w:trPr>${ROW}</w:trPr>`)

			for (const command of [
				{ type: "table.row.header" },
				{ type: "table.row.height", twips: 0, rule: "auto" },
				{ type: "table.row.allowBreak", allow: true }
			] as DocxEditorCommand[])
				expect(header.execute(command), command.type).toBe(true)

			expect(header.snapshot().context.table).toMatchObject({
				headerRow: false,
				rowHeight: 0,
				rowHeightRule: "auto",
				rowBreaks: true
			})
			expect(await save()).not.toMatch(/<w:trPr>/)
		})

		it("records the row properties it was copied with while tracking", async () => {
			const { header, save } = await pasted(tbl([3000], [tr(cells("x1"), ROW), tr(cells("x2"))]))

			header.context.review.tracking = true
			header.context.identity.author = "Ann Author"

			for (const command of [
				{ type: "table.row.header" },
				{ type: "table.row.height", twips: 0, rule: "auto" },
				{ type: "table.row.allowBreak", allow: true }
			] as DocxEditorCommand[])
				expect(header.execute(command), command.type).toBe(true)

			expect(await save()).toMatch(
				/<w:trPr><w:trPrChange [^>]*><w:trPr><w:cantSplit\/><w:trHeight w:val="700"\/><w:tblHeader\/><\/w:trPr><\/w:trPrChange><\/w:trPr>/
			)
		})

		it("reads a copied switch that is off as off", async () => {
			const { header } = await pasted(
				tbl(
					[3000],
					[tr(cells("x1"), '<w:cantSplit w:val="0"/><w:trHeight w:val="700" w:hRule="auto"/><w:tblHeader w:val="false"/>')]
				)
			)

			expect(header.snapshot().context.table).toMatchObject({
				headerRow: false,
				rowHeight: 0,
				rowHeightRule: "auto",
				rowBreaks: true
			})
		})

		it("writes a copied switch that is on without a value, one that is off not at all", async () => {
			const { header, save } = await pasted(
				tbl(
					[3000],
					[
						tr(
							[tc("x1", `${W(3000)}<w:noWrap w:val="on"/><w:hideMark w:val="0"/>`)],
							'<w:cantSplit w:val="1"/><w:tblHeader w:val="true"/><w:hidden w:val="false"/>'
						)
					]
				)
			)
			const rowProps = "<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>"
			const cellProps = `<w:tcPr>${W(3000)}<w:noWrap/></w:tcPr>`

			for (const rows of [1, 2]) {
				const xml = await save()

				expect(xml.match(/<w:trPr>.*?<\/w:trPr>/g)).toEqual(Array(rows).fill(rowProps))
				expect(xml.match(/<w:tcPr>.*?<\/w:tcPr>/g)).toEqual(Array(rows).fill(cellProps))

				// A row modelled on the copy too.
				if (rows === 1) expect(header.execute({ type: "table.row.insertBelow" })).toBe(true)
			}
		})

		it("reads the layout and cell margins it was copied with", async () => {
			const mar = '<w:tcMar><w:start w:w="600" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/></w:tcMar>'
			const { header, save } = await pasted(
				tbl(
					[3000, 3000],
					[tr([tc("x1", `${W(3000)}${mar}`), tc("y1", W(3000))])],
					'<w:tblW w:w="0" w:type="auto"/><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="70" w:type="dxa"/><w:right w:w="80" w:type="dxa"/></w:tblCellMar>'
				)
			)

			expect(header.snapshot().context.table).toMatchObject({
				autoFit: "fixed",
				cellMargins: { top: 0, bottom: 0, left: 70, right: 80 },
				ownMargins: { top: 0, bottom: 40, left: 600, right: 80 }
			})
			expect(header.execute({ type: "table.cell.margins", margins: null })).toBe(true)
			expect(header.snapshot().context.table?.ownMargins).toBeNull()
			expect(await save()).not.toContain("w:tcMar")

			const window = await pasted(tbl([3000], [tr(cells("x1"))], '<w:tblW w:w="5000" w:type="pct"/>'))

			expect(window.header.snapshot().context.table?.autoFit).toBe("window")
		})

		it("shows the borders it was copied with", async () => {
			const red = { style: "single", size: 8, color: "FF0000" } as const
			const { header, save } = await pasted(
				tbl(
					[3000],
					[tr([tc("x1", `${W(3000)}<w:tcBorders><w:top w:val="single" w:sz="8" w:space="0" w:color="FF0000"/></w:tcBorders>`)])]
				)
			)

			// Shown already: the preset takes it away.
			expect(header.execute({ type: "table.borders", preset: "top", border: red })).toBe(true)
			expect(await save()).toContain('<w:tcBorders><w:top w:val="nil"/></w:tcBorders>')
		})

		it("goes back to the properties it was copied with when a tracked change of them is rejected", async () => {
			const { header, save } = await pasted(
				tbl(
					[3000, 3000],
					[
						tr(
							[tc("x1", `${W(3000)}<w:shd w:val="clear" w:color="auto" w:fill="DDDDDD"/>`), tc("y1", W(3000))],
							'<w:cantSplit/><w:trHeight w:val="700"/>'
						)
					],
					'<w:tblW w:w="6000" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders><w:top w:val="double" w:sz="4" w:space="0" w:color="FF0000"/></w:tblBorders>'
				)
			)
			const before = await save()

			header.context.review.tracking = true
			header.context.identity.author = "Ann Author"

			for (const command of [
				{ type: "table.align", align: "end" },
				{ type: "table.cell.vAlign", align: "center" },
				{ type: "table.row.allowBreak", allow: true }
			] as DocxEditorCommand[])
				expect(header.execute(command), command.type).toBe(true)

			const outcome = resolveChanges(header, storyReviewIndex(header), { all: true }, false)

			expect(outcome.skipped).toBe(0)
			expect(outcome.tr !== null && header.dispatch(outcome.tr)).toBe(true)
			expect(await save()).toBe(before)
		})

		it("keeps the cell widths and row offsets of a copy of a copy", async () => {
			const table = `<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="500"/><w:gridCol w:w="3000"/><w:gridCol w:w="700"/></w:tblGrid>${tr(cells("x1"), '<w:gridBefore w:val="1"/><w:gridAfter w:val="1"/><w:tblHeader/>')}</w:tbl>`
			const { header, save } = await pasted(table, body => {
				const { doc } = body.state
				const size = doc.child(0).nodeSize
				const part = body.story.part.index

				expect(
					body.dispatch(
						body.state.tr.replaceWith(0, size, freshSlice(doc.slice(0, size), sourceCopies(body.context), part, part).content)
					)
				).toBe(true)
			})

			expect(header.snapshot().context.table?.headerRow).toBe(true)

			const xml = await save()

			expect(xml).toContain('<w:trPr><w:gridBefore w:val="1"/><w:gridAfter w:val="1"/><w:tblHeader/></w:trPr>')
			expect(xml).toContain(`<w:tcPr>${W(3000)}</w:tcPr>`)
		})

		it("leaves cells sized by their content so", async () => {
			const { save } = await pasted(tbl([3000, 3000], [tr(cells("x1", "y1"))]), body => {
				select(body, "x1")
				expect(body.execute({ type: "table.autoFit", mode: "contents" })).toBe(true)
			})

			expect((await save()).match(/<w:tcW [^>]*>/g)).toEqual(Array(2).fill('<w:tcW w:w="0" w:type="auto"/>'))
		})

		it("shares the heights rows were copied with out over them", async () => {
			const height = (twips: number): string => `<w:trHeight w:val="${twips}"/>`
			const { header, save } = await pasted(tbl([3000], [tr(cells("x1"), height(700)), tr(cells("x2"), height(300))]))

			expect(header.execute({ type: "table.distributeRows" })).toBe(true)
			expect((await save()).match(/<w:trHeight w:val="500"\/>/g)).toHaveLength(2)
		})

		it("changes its width with its columns only", async () => {
			const table = (width: string): string => tbl([3000, 3000], [tr(cells("x1", "y1"))], `<w:tblW ${width}/>`)

			// A width that is not the columns' stays as it is in a copy nobody resized.
			for (const width of ['w:w="5000" w:type="dxa"', 'w:w="2500" w:type="pct"'])
				expect(await (await pasted(table(width))).save()).toContain(`<w:tblW ${width}/>`)

			for (const [width, resized] of [
				['w:w="5000" w:type="dxa"', 'w:w="9000" w:type="dxa"'],
				['w:w="2500" w:type="pct"', 'w:w="3750" w:type="pct"'],
				['w:w="0" w:type="auto"', 'w:w="0" w:type="auto"']
			] as const) {
				const { header, save } = await pasted(table(width))

				expect(header.execute({ type: "table.column.width", index: 1, twips: 6000 })).toBe(true)

				const xml = await save()

				expect(xml).toContain(`<w:tblW ${resized}/>`)
				expect(xml).toContain('<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="6000"/></w:tblGrid>')
			}
		})
	})

	it("has the fuzz's tracked table commands leave the track switch as it was", async () => {
		const session = new DocxEditorSession((await openBytes(docx(GRID3))).context)
		const op = tableOps.find(entry => entry.name === "tableTracked")

		if (op === undefined) throw new Error("no op")

		for (const on of [true, false]) {
			session.context.review.tracking = on

			for (let seed = 0; seed < 4; seed++) {
				let state = seed + 1

				await op.run({
					rand: () => (state = (state * 16807) % 2147483647) / 2147483647,
					session,
					editor: undefined,
					numIds: [],
					styleIds: [],
					transact: () => "noop",
					execute: (_label, command) => String(session.execute(command))
				})
				expect(session.context.review.tracking).toBe(on)
			}
		}
	})

	it("drops the tracked state of a pasted copy of a tracked row", async () => {
		const opened = await openBytes(docx(GRID3))
		const session = new DocxEditorSession(opened.context)

		session.context.review.tracking = true
		session.context.identity.author = "Ann Author"
		select(session, "b2")
		expect(session.execute({ type: "table.row.insertBelow" })).toBe(true)
		select(session, "b1")
		expect(session.execute({ type: "table.row.delete" })).toBe(true)
		session.context.review.tracking = false

		// Rows 1 (deleted) to 3 (inserted), pasted after the table.
		const doc = session.state.doc
		const slice = inTableContext(doc.slice(textPos(doc, "a1"), textPos(doc, "c2") + 1))
		const after = textPos(doc, "After")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, after)))
		expect(session.dispatch(session.state.tr.replaceSelection(slice))).toBe(true)

		const tables: Node[] = []

		session.state.doc.descendants(node => {
			if (node.type === nodes.table) tables.push(node)

			return node.type !== nodes.table
		})

		const bits = (table: Node | undefined): number[] => {
			const out: number[] = []

			table?.forEach(row => {
				out.push(row.attrs["revision"] as number)
				row.forEach(cell => out.push(cell.attrs["revision"] as number))
			})

			return out
		}

		expect(tables).toHaveLength(2)
		expect(bits(tables[1]).every(value => value === 0)).toBe(true)

		const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

		expect(result.bytes).toBeDefined()
	})

	it("refuses rows a host's paste puts into a row a vertical merge runs through", async () => {
		const session = new DocxEditorSession((await openBytes(docx(`${GRID3}${p("")}${MERGED}`))).context)
		const doc = session.state.doc
		// Two rows of the first table, open at both ends (from inside b1 to inside b2).
		const rows = doc.slice(textPos(doc, "b1") + 1, textPos(doc, "b2") + 1)
		const pasteAt = (text: string): boolean => {
			const at = textPos(session.state.doc, text) + 1

			return session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at)).replaceSelection(rows))
		}

		expect(rows.content.firstChild?.type).toBe(nodes.table_row)
		// b4's row (of the second table) is one a2's merge runs through: splitting it would leave the merge
		// continuing under no merge. The first table has no merges.
		expect(pasteAt("b4")).toBe(false)
		expect(pasteAt("c3")).toBe(true)
	})

	it("leaves rows a merge runs through to the row command", async () => {
		const layout = await editedLayout(docx(MERGED))
		const doc = layout.session.state.doc
		const table = firstTable(doc)
		let tablePos = -1

		doc.descendants((node, pos) => {
			if (node === table) tablePos = pos

			return tablePos < 0
		})

		const map = tableMap(table, layout.session.story.part, layout.context.store)

		// A host's own steps removing the row the merge starts in, or the one above it (allowed), or the whole table.
		expect(await layout.edit(layout.session.state.tr.delete(map.rowPos(tablePos, 1), map.rowPos(tablePos, 2)))).toBe(false)
		// A cell taken out of a row under which a merge continues.
		expect(
			await layout.edit(
				layout.session.state.tr.delete(map.cellPos(tablePos, 1, 2), map.cellPos(tablePos, 1, 2) + map.cell(1, 2).nodeSize)
			)
		).toBe(false)
		expect(await layout.edit(layout.session.state.tr.delete(map.rowPos(tablePos, 0), map.rowPos(tablePos, 1)))).toBe(true)
		expect(shape(firstTable(layout.session.state.doc))).toEqual(["a2:1:r b2:1 c2:1", ":1:c b3:1 c3:1", ":1:c b4:1 c4:1"])

		const saved = await layout.save()

		expect(pageDigest(layout.layout)).toEqual(await savedDigest(saved))
		expect(shape((await reopen(saved)).table)).toEqual(["a2:1:r b2:1 c2:1", ":1:c b3:1 c3:1", ":1:c b4:1 c4:1"])

		const whole = layout.session.state.tr.delete(tablePos, tablePos + firstTable(layout.session.state.doc).nodeSize)

		expect(await layout.edit(whole)).toBe(true)
	})

	it("keeps spans and merges for table commands", async () => {
		const session = new DocxEditorSession((await openBytes(docx(GRID3))).context)
		const doc = session.state.doc
		let cellPos = -1

		doc.descendants((node, pos) => {
			if (cellPos < 0 && node.type === nodes.table_cell) cellPos = pos

			return cellPos < 0
		})

		expect(session.dispatch(session.state.tr.setNodeAttribute(cellPos, "colspan", 2))).toBe(false)
		expect(session.dispatch(session.state.tr.setNodeAttribute(cellPos, "vMerge", "restart"))).toBe(false)
		expect(session.dispatch(session.state.tr.step(new SetAttrsStep([{ pos: cellPos, attrs: { colspan: 2 } }])))).toBe(false)

		select(session, "a1")
		expect(session.execute({ type: "table.column.insertLeft" })).toBe(true)
		expect(session.execute({ type: "history.undo" })).toBe(true)
		expect(session.state.doc.eq(doc)).toBe(true)
	})

	it("reports the table at the selection, the same object while it is the same", async () => {
		const session = new DocxEditorSession((await openBytes(docx(MERGED))).context)

		select(session, "b3")

		const first = session.snapshot().context.table

		expect(first).toMatchObject({
			rows: 4,
			columns: 3,
			fromRow: 2,
			toRow: 3,
			fromColumn: 1,
			toColumn: 2,
			mergeable: false,
			splittable: true,
			headerRow: false,
			depth: 0,
			widths: [2000, 2000, 2000],
			align: null,
			vAlign: null,
			shading: null
		})

		session.dispatch(session.state.tr.insertText("x"))
		expect(session.snapshot().context.table).toBe(first)

		select(session, "b2", "c3")
		expect(session.snapshot().context.table).toMatchObject({ fromRow: 1, toRow: 3, mergeable: true, splittable: false })

		// The merge at a2 makes the selection grow to whole merged cells.
		select(session, "b1", "a2")
		expect(session.snapshot().context.table).toMatchObject({ fromColumn: 0, toColumn: 2, mergeable: true })
		expect(session.snapshot().enabled["table.cells.merge"]).toBe(true)

		select(session, "Before")
		expect(session.snapshot().context.table).toBeNull()
		expect(session.snapshot().enabled["table.row.insertBelow"]).toBe(false)
		expect(session.snapshot().enabled["table.insert"]).toBe(true)
	})

	it("reads the rows the selection touches only, however long the table", async () => {
		const rows = Array.from({ length: 300 }, (_, r) => tr([tc(`a${r}`, W(3000)), tc(`b${r}`, W(3000))]))
		const session = new DocxEditorSession((await openBytes(docx(tbl([3000, 3000], rows)))).context)
		const row = vi.spyOn(TableMap.prototype, "row")

		select(session, "b150")
		session.dispatch(session.state.tr.insertText("x"))
		row.mockClear()
		expect(session.snapshot().enabled["table.sort"]).toBe(true)

		const calls = row.mock.calls.map(([r]) => r)

		row.mockRestore()
		expect(calls.length).toBeGreaterThan(0)
		expect(calls.filter(r => r !== 150 && r !== 0)).toEqual([])
	})

	it("takes a rectangle to whole merged cells as defined, in time linear in its rows", async () => {
		const session = new DocxEditorSession((await openBytes(docx(""))).context)
		const part = session.story.part
		const store = session.context.store
		const cell = (span: number, vMerge: string | null): Node =>
			nodes.table_cell.create({ colspan: span, vMerge }, nodes.paragraph.create())
		let seed = 7
		const random = (below: number): number => {
			seed = (seed * 1103515245 + 12345) % 2147483648

			return Math.floor((seed / 2147483648) * below)
		}

		for (let round = 0; round < 300; round++) {
			const height = 2 + random(14)
			const width = 2 + random(4)
			const rows: { start: number; span: number; vMerge: string | null }[][] = []

			for (let r = 0; r < height; r++) {
				const row: { start: number; span: number; vMerge: string | null }[] = []

				for (let start = 0; start < width;) {
					const above = rows[r - 1]?.find(other => other.start === start)

					if (above !== undefined && above.vMerge !== null && random(3) > 0) row.push({ ...above, vMerge: "continue" })
					else row.push({ start, span: Math.min(width - start, 1 + random(2)), vMerge: random(3) === 0 ? "restart" : null })

					start += row[row.length - 1]?.span ?? 1
				}

				rows.push(row)
			}

			const table = nodes.table.create(
				{ grid: Array(width).fill(1000) },
				rows.map(row =>
					nodes.table_row.create(
						null,
						row.map(({ span, vMerge }) => cell(span, vMerge))
					)
				)
			)
			const goesOn = (r: number, { start, span, vMerge }: { start: number; span: number; vMerge: string | null }): boolean =>
				vMerge === "continue" && rows[r - 1]?.some(up => up.start === start && up.span === span && up.vMerge !== null) === true
			const top = random(height)
			const left = random(width)
			const rect = { top, bottom: top + 1 + random(height - top), left, right: left + 1 + random(width - left) }
			// By definition: grown a step at a time while a cell or a merge reaches out of it.
			const whole = { ...rect }

			for (let grew = true; grew;) {
				grew = false

				rows.forEach((row, r) => {
					for (const entry of row) {
						const end = entry.start + entry.span

						if (r < whole.top || r >= whole.bottom || end <= whole.left || entry.start >= whole.right) continue

						const below = rows[r + 1]?.find(other => other.start === entry.start && other.span === entry.span)
						const next = {
							top: goesOn(r, entry) ? Math.min(whole.top, r - 1) : whole.top,
							bottom:
								entry.vMerge !== null && below !== undefined && goesOn(r + 1, below)
									? Math.max(whole.bottom, r + 2)
									: whole.bottom,
							left: Math.min(whole.left, entry.start),
							right: Math.max(whole.right, end)
						}

						if (Object.entries(next).some(([key, value]) => whole[key as keyof typeof whole] !== value)) {
							Object.assign(whole, next)
							grew = true
						}
					}
				})
			}

			// (A map of its own each: its rows are read by the call.)
			expect(new TableMap(table, part, store).normalize(rect)).toEqual(whole)
		}

		const tall = nodes.table.create(
			{ grid: [1000, 1000] },
			Array.from({ length: 1000 }, (_, r) => nodes.table_row.create(null, [cell(1, r === 0 ? "restart" : "continue"), cell(1, null)]))
		)
		const continues = vi.spyOn(TableMap.prototype, "continues")

		expect(new TableMap(tall, part, store).normalize({ top: 500, bottom: 501, left: 0, right: 1 })).toEqual({
			top: 0,
			bottom: 1000,
			left: 0,
			right: 1
		})

		const calls = continues.mock.calls.length

		continues.mockRestore()
		expect(calls).toBeLessThan(10_000)
	})

	it("takes back a table a save refused as a unit", async () => {
		const opened = await openBytes(docx(GRID3))
		const session = new DocxEditorSession(opened.context)

		select(session, "After")
		expect(session.execute({ type: "table.insert", rows: 2, cols: 2 })).toBe(true)
		select(session, "b2")
		expect(session.execute({ type: "table.row.insertBelow" })).toBe(true)
		select(session, "b1")
		session.dispatch(session.state.tr.insertText("typed "))

		const keys = TABLE_UNITS.edited(session)

		expect(keys.filter(key => key < 0)).toHaveLength(1)
		expect(keys.filter(key => key >= 0)).toHaveLength(1)

		const trial = TABLE_UNITS.withReverted(session, keys)
		let tables = 0

		trial.state.doc.descendants(node => {
			if (node.type === nodes.table) tables++

			return true
		})

		expect(tables).toBe(1)
		expect(shape(firstTable(trial.state.doc))).toEqual(["a1:1 b1:1 c1:1", "a2:1 b2:1 c2:1", "a3:1 b3:1 c3:1"])
		expect(TABLE_UNITS.revert(session, keys)).toBe(2)
		expect(shape(firstTable(session.state.doc))).toEqual(["a1:1 b1:1 c1:1", "a2:1 b2:1 c2:1", "a3:1 b3:1 c3:1"])
	})
})

describe("hostile table grids", () => {
	// The grid length of every table laid out.
	async function gridLengths(bytes: Uint8Array): Promise<number[]> {
		const computed = vi.spyOn(TableLayout.prototype as unknown as { computeGrid(area: unknown): void }, "computeGrid")

		try {
			await layOut(bytes)

			return computed.mock.contexts.map(table => (Reflect.get(table as object, "grid") as readonly number[]).length)
		} finally {
			computed.mockRestore()
		}
	}

	it("lays out spans past any real table with a bounded grid", { timeout: 60_000 }, async () => {
		const spans = [
			tbl([2000], [tr([tc("a", '<w:gridSpan w:val="2147483647"/>')])]),
			tbl([2000], [tr([tc("a")], '<w:gridBefore w:val="2000000000"/><w:gridAfter w:val="2000000000"/>')]),
			// Spans within the bound each, past it together.
			tbl([2000], [tr(Array.from({ length: 300 }, () => tc("a", '<w:gridSpan w:val="1000"/>')))])
		]

		for (const table of spans) {
			const lengths = await gridLengths(docx(table))

			expect(lengths.length).toBeGreaterThan(0)

			for (const length of lengths) expect(length).toBeLessThanOrEqual(MAX_TABLE_COLUMNS)
		}
	})

	it("saves a document with a hostile span it did not touch", async () => {
		const source = docx(
			tbl(
				[2000, 2000],
				[tr([tc("a", '<w:gridSpan w:val="2147483647"/>')], '<w:gridBefore w:val="2000000000"/>'), tr([tc("b"), tc("c")])]
			)
		)
		const opened = await openBytes(source)
		const session = new DocxEditorSession(opened.context, { proof: writerProof(opened.context) })
		const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

		expect(result.bytes).toBeDefined()
		expect(await partXml(result.bytes as Uint8Array)).toBe(await partXml(source))
	})
})

describe("gate 2 table checks", () => {
	async function check(source: string, written: string): Promise<unknown> {
		const opened = await openBytes(docx(source))
		const part = opened.model.parts[opened.model.body?.part ?? 0]
		const document = parseXml(encodeUtf8((await partXml(docx(written))).replace("<w:body>", "<w:body>")))
		const input = { original: opened.pkg, changes: { stories: [] } } as unknown as CheckInput

		try {
			await tableChecks[0]?.part?.(input, { name: "word/document.xml", part, document, skeleton: false })

			return undefined
		} catch (error) {
			return error instanceof DocxVerifyError ? { reason: error.reason, message: error.message } : error
		}
	}

	const orphan = tbl([2000, 2000], [tr([tc("a"), tc("b")]), tr([tc("", "<w:vMerge/>"), tc("d")])])
	const wide = tbl([2000], [tr([tc("a"), tc("b")])])

	it("reads a long table a few rows at a time in a sliced save, merges carried across", async () => {
		const opened = await openBytes(docx(GRID3))
		const part = opened.model.parts[opened.model.body?.part ?? 0]
		// A merge from row 30 to row 34, across a slice; `orphanAt` continues one under no merge.
		const long = (orphanAt: number): string =>
			tbl(
				[2000, 2000],
				Array.from({ length: 200 }, (_, row) =>
					tr([
						tc(
							"",
							row === 30 ? '<w:vMerge w:val="restart"/>' : (row > 30 && row <= 34) || row === orphanAt ? "<w:vMerge/>" : ""
						),
						tc("b")
					])
				)
			)
		const run = async (orphanAt: number): Promise<{ pauses: number; refused: boolean }> => {
			let pauses = 0
			const clock = new SliceClock({ sliceMs: 0, now: () => 0, pause: () => Promise.resolve(void pauses++) })
			const document = parseXml(encodeUtf8(await partXml(docx(long(orphanAt)))))
			const input = { original: opened.pkg, changes: { stories: [] }, clock } as unknown as CheckInput

			try {
				await tableChecks[0]?.part?.(input, { name: "word/document.xml", part, document, skeleton: false })

				return { pauses, refused: false }
			} catch (error) {
				if (!(error instanceof DocxVerifyError)) throw error

				return { pauses, refused: true }
			}
		}

		const whole = await run(-1)

		expect(whole.refused).toBe(false)
		// 200 rows checked 32 at a time.
		expect(whole.pauses).toBeGreaterThanOrEqual(6)
		expect((await run(100)).refused).toBe(true)
	})

	it("refuses rows wider than the grid and merges continuing under no merge", async () => {
		expect(await check(GRID3, GRID3)).toBeUndefined()
		expect(await check(GRID3, orphan)).toEqual({
			reason: "content",
			message: "word/document.xml: a vertical merge continues under no merge"
		})
		expect(await check(GRID3, wide)).toEqual({ reason: "content", message: "word/document.xml: a table row is wider than its grid" })
		expect(
			await check(
				GRID3,
				tbl(
					[2000],
					[
						tr([
							'<w:tc><w:tcPr/><w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="10"/></w:tblGrid><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl></w:tc>'
						])
					]
				)
			)
		).toEqual({
			reason: "content",
			message: "word/document.xml: a table cell does not end with a paragraph"
		})
		expect(await check(GRID3, tbl([2000], [tr([tc("a")], '<w:ins w:id="5"/>')]))).toEqual({
			reason: "content",
			message: "word/document.xml: a tracked table, row or cell change has no id, author or previous properties"
		})
	})

	it("reads the source copies a rewritten table holds from the source part", async () => {
		const opened = await openBytes(docx(GRID3))
		const part = opened.model.parts[opened.model.body?.part ?? 0]

		if (part === undefined) throw new Error("No body part")

		const source = part.document
		const text = decoder.decode(source.bytes)
		// The source's w:tblPr through its first row: one span copied whole, as the writer copies it.
		const from = text.indexOf("<w:tblPr>")
		const to = text.indexOf("</w:tr>") + "</w:tr>".length
		const skeleton = (row: string): CheckInput["changes"]["stories"][number]["output"] => ({
			bytes: encodeUtf8(row),
			trusted: [0, 0, from, to],
			paragraphs: [],
			containers: []
		})
		const run = async (row: string): Promise<unknown> => {
			const document = parseXml(
				encodeUtf8(
					`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:tbl><_/>${row}</w:tbl></w:body></w:document>`
				)
			)
			const input = {
				original: opened.pkg,
				changes: { stories: [{ part, output: skeleton(row), session: { story: { story: opened.model.body } } }] }
			} as unknown as CheckInput

			try {
				await tableChecks[0]?.part?.(input, { name: "word/document.xml", part, document, skeleton: true })

				return undefined
			} catch (error) {
				return error instanceof DocxVerifyError ? error.message : error
			}
		}

		expect(await run(tr([tc("x"), tc("y"), tc("z")]))).toBeUndefined()
		// Under a source row whose cells take part in no merge, and one cell too many for the source's grid.
		expect(await run(tr([tc("x", "<w:vMerge/>"), tc("y"), tc("z")]))).toBe(
			"word/document.xml: a vertical merge continues under no merge"
		)
		expect(await run(tr([tc("x"), tc("y"), tc("z"), tc("w")]))).toBe("word/document.xml: a table row is wider than its grid")
	})

	it("lets through what the source had already", async () => {
		expect(await check(orphan, orphan)).toBeUndefined()
		expect(await check(wide, wide)).toBeUndefined()
		expect(await check(wide, wide + wide)).toEqual({
			reason: "content",
			message: "word/document.xml: a table row is wider than its grid"
		})
	})
})

// The licensed real-world corpus is kept out of the repository (pnpm run corpus:fetch).
const TABLE_FILES = ["docx", "docm", "dotx", "dotm"].flatMap(extension => {
	const directory = join(CORPUS_DIR, extension)

	return existsSync(directory)
		? readdirSync(directory)
				.sort()
				.map(name => join(directory, name))
		: []
})

describe.skipIf(TABLE_FILES.length === 0)("table commands over the real-world corpus", () => {
	it("deletes the row Word deleted in WC023 as Word did", async () => {
		const before = TABLE_FILES.find(file => file.endsWith("oxpt__WC023-Table-4-Row-Image-Before.docx"))
		const after = TABLE_FILES.find(file => file.endsWith("oxpt__WC023-Table-4-Row-Image-After-Delete-1-Row.docx"))

		if (before === undefined || after === undefined) return

		const opened = await openBytes(new Uint8Array(readFileSync(before)))
		const session = new DocxEditorSession(opened.context, { proof: writerProof(opened.context) })
		const structure = (table: Node): string[] => shape(table, false)
		const expected = structure((await reopen(new Uint8Array(readFileSync(after)))).table)
		const table = firstTable(session.state.doc)
		const rows = structure(table)
		// The row Word deleted, as far as the structure tells.
		const index = rows.findIndex((_row, k) => [...rows.slice(0, k), ...rows.slice(k + 1)].join("/") === expected.join("/"))
		let pos = -1

		expect(index).toBeGreaterThanOrEqual(0)
		session.state.doc.descendants((node, at) => {
			if (pos < 0 && node === table.child(index)) pos = at

			return pos < 0
		})

		session.dispatch(session.state.tr.setSelection(TextSelection.near(session.state.doc.resolve(pos + 3))))
		expect(session.execute({ type: "table.row.delete" })).toBe(true)

		const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

		expect(structure((await reopen(result.bytes as Uint8Array)).table)).toEqual(expected)
	})

	it("reads every table back as the editor holds it after the scripted table edits", { timeout: 600_000 }, async () => {
		const failures: string[] = []
		const scripts = tableOps.filter(op => op.script !== undefined).sort((a, b) => (a.script?.order ?? 0) - (b.script?.order ?? 0))
		const tables = (doc: Node): string[] => {
			const out: string[] = []

			doc.descendants(node => {
				if (node.type === nodes.table) out.push(shape(node, false).join("/"))

				return !node.isTextblock
			})

			return out
		}
		let edited = 0

		for (const file of TABLE_FILES) {
			let opened: Opened

			try {
				opened = await openBytes(new Uint8Array(readFileSync(file)))
			} catch {
				continue
			}

			if (opened.model.body === undefined || opened.context.gate.length > 0) continue

			const session = new DocxEditorSession(opened.context, { proof: writerProof(opened.context) })

			if (tables(session.state.doc).length === 0) continue

			const done = scripts.filter(op => op.script?.run({ session, story: () => undefined }) === true)

			if (done.length === 0) continue

			edited++

			try {
				const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })
				const back = await openBytes(result.bytes as Uint8Array)
				const body = back.model.body

				if (body === undefined) throw new Error("no body")

				const read = tables(new DocxDocBuilder(back.context).build(body).doc)

				if (read.join("|") !== tables(session.state.doc).join("|")) failures.push(`${file}: tables read back differently`)
			} catch (error) {
				failures.push(`${file}: ${error instanceof Error ? error.message : String(error)}`)
			}
		}

		expect(edited).toBeGreaterThan(0)
		expect(failures).toEqual([])
	})

	it("has the fuzz's own reader take a cell ending in a content control around a paragraph as Word writes it", () => {
		const cellEnding = (inner: string): number | undefined => {
			const xml = `<w:document xmlns:w="${W_NAMESPACE}"><w:body><w:tbl><w:tr><w:tc><w:tcPr/>${inner}</w:tc></w:tr></w:tbl><w:p/></w:body></w:document>`

			return violations(parseIndependent(new TextEncoder().encode(xml)), {}).counts.get("tc-notEndingInP")
		}
		const nested = "<w:tbl><w:tr><w:tc><w:p/></w:tc></w:tr></w:tbl>"

		expect(cellEnding(`${nested}<w:sdt><w:sdtPr/><w:sdtContent><w:p/></w:sdtContent></w:sdt>`)).toBeUndefined()
		expect(cellEnding('<w:customXml w:element="x"><w:p/></w:customXml>')).toBeUndefined()
		expect(cellEnding(nested)).toBe(1)
		expect(cellEnding(`<w:p/><w:sdt><w:sdtPr/><w:sdtContent>${nested}</w:sdtContent></w:sdt>`)).toBe(1)
	})
})
