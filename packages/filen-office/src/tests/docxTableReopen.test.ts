import { unzipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { DocxEditorSession, docxSchema, freshSlice } from "@filen/office/core/docx/edit"
import { saveDocx } from "@filen/office/core/docx/write"
import { sourceCopies } from "../core/docx/edit/session"
import { openBytes } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"

// A deletion ending inside a row or cell it did not start in opens that row or cell again: ProseMirror's
// fitting rebuilds it from its type and attributes, without its node marks. What commands recorded on it (a
// tracked deletion's stamp, its properties) stays with it all the same, so the save writes it whoever edits
// after (the stamp's author, not the editor's, which may be none).

const cell = (text: string): string => `<w:tc><w:p><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p></w:tc>`
const rows = Array.from({ length: 4 }, (_, r) => `<w:tr>${cell(`a${r} text`)}${cell(`b${r} text`)}${cell(`c${r} text`)}</w:tr>`).join("")
const BYTES = buildDocx({
	body: `<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>${rows}</w:tbl><w:p/>`
})

// The start of the text of the first paragraph starting with `text`.
function textAt(session: DocxEditorSession, text: string): number {
	let found = -1

	session.state.doc.descendants((node, pos) => {
		if (found < 0 && node.type === docxSchema.nodes.paragraph && node.textContent.startsWith(text)) found = pos + 1

		return found < 0
	})

	if (found < 0) throw new Error(`no ${text}`)

	return found
}

function selectRange(session: DocxEditorSession, from: number, to = from): void {
	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, from, to)))
}

async function editing(): Promise<{
	session: DocxEditorSession
	opened: Awaited<ReturnType<typeof openBytes>>
	at: (text: string) => number
	select: (from: number, to?: number) => void
	// Inside the empty cell a column inserted right of `a<row>`.
	inserted: (row: number) => number
}> {
	const opened = await openBytes(BYTES)
	const session = new DocxEditorSession(opened.context)
	const at = (text: string): number => textAt(session, text)
	const select = (from: number, to = from): void => selectRange(session, from, to)

	select(at("a1") + 1)
	expect(session.execute({ type: "table.column.insertRight" })).toBe(true)

	return {
		session,
		opened,
		at,
		select,
		inserted: row => {
			const $a = session.state.doc.resolve(at(`a${String(row)}`))

			return $a.after($a.depth - 1) + 2
		}
	}
}

async function saved(session: DocxEditorSession, opened: Awaited<ReturnType<typeof openBytes>>): Promise<string> {
	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: [session] })

	if (result.bytes === undefined) throw new Error("no bytes")

	return new TextDecoder().decode(unzipSync(result.bytes)["word/document.xml"])
}

describe("rows and cells a deletion opens again", () => {
	it("keep a tracked deletion's stamp: the save writes it after edits by no one", async () => {
		const { session, opened, at, select, inserted } = await editing()

		// A tracked column deletion by a reviewer, then no author and tracking off.
		opened.context.review.tracking = true
		opened.context.identity.author = "Reviewer"
		select(at("b1") + 1)
		expect(session.execute({ type: "table.column.delete" })).toBe(true)
		opened.context.review.tracking = false
		opened.context.identity.author = undefined

		// From the empty new cell into the tracked-deleted one after it.
		select(inserted(2), at("b2") + 3)
		session.dispatch(session.state.tr.deleteSelection())

		const xml = await saved(session, opened)

		expect(xml.match(/<w:cellDel [^>]*w:author="Reviewer"/g)?.length).toBe(4)
		expect(xml).not.toMatch(/<w:cellDel(?![^>]*w:author=)/)
	})

	it("keep the properties a command gave them", async () => {
		const { session, opened, at, select, inserted } = await editing()

		select(at("b1") + 1)
		expect(session.execute({ type: "table.cell.shading", fill: "FFCC00" })).toBe(true)
		select(inserted(1), at("b1") + 3)
		session.dispatch(session.state.tr.deleteSelection())

		expect(await saved(session, opened)).toMatch(/w:fill="FFCC00"/)
	})
})

// A deletion that joins the end's text into a cell or row that was there before opens nothing again: what the
// end's cell or row had goes with it. Every cell of a table the editor made has the same attributes.
describe("a cell or row a deletion joins another into", () => {
	async function made(): Promise<{ session: DocxEditorSession; opened: Awaited<ReturnType<typeof openBytes>> }> {
		const opened = await openBytes(buildDocx({ body: `${p("start")}<w:p/>` }))
		const session = new DocxEditorSession(opened.context)

		selectRange(session, textAt(session, "start") + 5)
		expect(session.execute({ type: "table.insert", rows: 2, cols: 2 })).toBe(true)

		const cells: number[] = []

		session.state.doc.descendants((node, pos) => {
			if (node.type === docxSchema.nodes.table_cell) cells.push(pos)
		})

		for (let index = cells.length - 1; index >= 0; index--)
			session.dispatch(session.state.tr.insertText(`c${String(index)}xx`, (cells[index] ?? 0) + 2))

		return { session, opened }
	}
	const remove = (session: DocxEditorSession, from: number, to: number): void => {
		selectRange(session, from, to)
		session.dispatch(session.state.tr.deleteSelection())
	}

	it("does not take the shading of the cell after it", async () => {
		const { session, opened } = await made()

		selectRange(session, textAt(session, "c1") + 1)
		expect(session.execute({ type: "table.cell.shading", fill: "FFCC00" })).toBe(true)
		remove(session, textAt(session, "c0") + 2, textAt(session, "c1") + 2)
		expect(textAt(session, "c0xx")).toBeGreaterThan(0)
		expect(await saved(session, opened)).not.toContain("FFCC00")
	})

	it("does not take the height of the row below it", async () => {
		const { session, opened } = await made()

		selectRange(session, textAt(session, "c2") + 1)
		expect(session.execute({ type: "table.row.height", twips: 1440, rule: "exact" })).toBe(true)
		remove(session, textAt(session, "c1") + 2, textAt(session, "c2") + 2)
		expect(await saved(session, opened)).not.toContain("<w:trHeight")
	})

	it("keeps its shading when the deletion starts in a paragraph before the table", async () => {
		const { session, opened } = await made()

		selectRange(session, textAt(session, "c0") + 1)
		expect(session.execute({ type: "table.cell.shading", fill: "FFCC00" })).toBe(true)
		remove(session, textAt(session, "start"), textAt(session, "c0") + 2)

		const xml = await saved(session, opened)

		expect(xml).not.toContain("c0xx")
		expect(xml).toContain('w:fill="FFCC00"')
	})
})

// Cells of one merge lie in the same grid columns, which start after a row's w:gridBefore; a copy of the row
// keeps it.
describe("the vertical merges of a pasted copy with indented rows", () => {
	const RESTART = '<w:vMerge w:val="restart"/>'
	const CONTINUE = "<w:vMerge/>"
	const tc = (text: string, merge = ""): string =>
		`<w:tc><w:tcPr><w:tcW w:w="2000" w:type="dxa"/>${merge}</w:tcPr>${text === "" ? "<w:p/>" : p(text)}</w:tc>`
	const plain = (...cells: string[]): string => `<w:tr>${cells.join("")}</w:tr>`
	const indented = (...cells: string[]): string =>
		`<w:tr><w:trPr><w:gridBefore w:val="1"/><w:wBefore w:w="2000" w:type="dxa"/></w:trPr>${cells.join("")}</w:tr>`

	// Per table of the saved document its rows: ">" for an indented one, then per cell R (restart), C (continue)
	// or "." (no merge). Copied from the start of `from` to the paragraph after the table, pasted before the last
	// one.
	async function copied(from: string, ...tableRows: string[]): Promise<string[][]> {
		const opened = await openBytes(
			buildDocx({
				body: `${p("top")}<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>${tableRows.join("")}</w:tbl>${p("mid")}${p("end")}`
			})
		)
		const session = new DocxEditorSession(opened.context)

		selectRange(session, textAt(session, from), textAt(session, "mid") + 3)

		const slice = freshSlice(session.state.selection.content(), sourceCopies(opened.context))

		expect(session.dispatch(session.state.tr.insert(textAt(session, "end") - 1, slice.content))).toBe(true)

		const xml = await saved(session, opened)

		return (xml.match(/<w:tbl>.*?<\/w:tbl>/gs) ?? []).map(table =>
			(table.match(/<w:tr>.*?<\/w:tr>/gs) ?? []).map(
				row =>
					(row.includes("<w:gridBefore") ? ">" : "") +
					(row.match(/<w:tc>.*?<\/w:tc>/gs) ?? [])
						.map(found => (found.includes(RESTART) ? "R" : found.includes("<w:vMerge") ? "C" : "."))
						.join("")
			)
		)
	}

	it.each([
		["second", [plain(tc("a"), tc("b"), tc("M", RESTART)), indented(tc("b1"), tc("", CONTINUE))], ["..R", ">.C"]],
		["first", [indented(tc("b"), tc("M", RESTART)), plain(tc("a1"), tc("b1"), tc("", CONTINUE))], [">.R", "..C"]],
		[
			"in the middle",
			[plain(tc("a"), tc("b"), tc("M", RESTART)), indented(tc("b1"), tc("", CONTINUE)), plain(tc("a2"), tc("b2"), tc("", CONTINUE))],
			["..R", ">.C", "..C"]
		],
		[
			"second and third",
			[plain(tc("a"), tc("b"), tc("M", RESTART)), indented(tc("b1"), tc("", CONTINUE)), indented(tc("b2"), tc("", CONTINUE))],
			["..R", ">.C", ">.C"]
		]
	])("stay with the indented row %s", async (_where, tableRows, merges) => {
		expect(await copied("top", ...tableRows)).toEqual([merges, merges])
	})

	it("start where a copy of part of the table starts, in the columns they are in", async () => {
		// Read from the first column, the last row's cell would continue the merge N starts.
		const merges = await copied(
			"N",
			plain(tc("a"), tc("M", RESTART), tc("z1")),
			plain(tc("N", RESTART), tc("", CONTINUE), tc("z2")),
			indented(tc("", CONTINUE), tc("z3"))
		)

		expect(merges[1]).toEqual(["RR.", ">C."])
	})
})
