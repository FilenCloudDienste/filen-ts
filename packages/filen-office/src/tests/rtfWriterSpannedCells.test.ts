import { strFromU8, unzipSync } from "fflate"
import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { readRtf } from "../core/rtf/index"
import { blockDigest } from "../core/rtf/write/digest"
import { parseXml } from "../core/xml/index"
import { editRtf, editsOf, latin1, paragraphs, saveRtf, type RtfEditing } from "./rtfWriteFixtures"

// A cell spanning grid columns is written as one wider cell (its \cellx at the span's right edge), as Word and
// LibreOffice write it, when the table's other rows have the edges inside the span; a reader rebuilds the span from
// those rows. The table then reads back editable, with the cells it had.

const HEADER = "{\\rtf1\\ansi\\ansicpg1252\\deff0{\\fonttbl{\\f0\\froman Times New Roman;}}"

const SPANNED = latin1(
	HEADER +
		"\\pard\\plain\\f0\\fs24 Before the table\\par\n" +
		"\\trowd\\trgaph108\\trleft0\\cellx6000\\pard\\plain\\intbl Title across\\cell\\row\n" +
		"\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000\\pard\\plain\\intbl Left cell\\cell Right cell\\cell\\row\n" +
		"\\pard\\plain\\f0\\fs24 After the table\\par\n}"
)

async function bodyXml(bytes: Uint8Array): Promise<string> {
	const read = await readRtf(bytes)

	if (!read.ok) throw new Error(read.reason)

	return strFromU8(unzipSync(read.docx)["word/document.xml"] ?? new Uint8Array())
}

// Each row's cells as their grid spans, and the table's grid.
function shape(xml: string): { grid: string[]; rows: number[][] } {
	const table = /<w:tbl>.*<\/w:tbl>/su.exec(xml)?.[0] ?? ""
	const grid = [...table.matchAll(/<w:gridCol w:w="(\d+)"\/>/gu)].map(match => match[1] ?? "")
	const rows = [...table.matchAll(/<w:tr[ >].*?<\/w:tr>/gsu)].map(row =>
		[...row[0].matchAll(/<w:tc>.*?<\/w:tc>/gsu)].map(cell => Number(/<w:gridSpan w:val="(\d+)"\/>/u.exec(cell[0])?.[1] ?? "1"))
	)

	return { grid, rows }
}

async function insertRowBelow(bytes: Uint8Array, cell: number): Promise<{ written: Uint8Array; edited: string }> {
	const editing = await editRtf(bytes)

	expect(editing.locked).toBe(0)

	const at = paragraphs(editing.session.state.doc, true)[cell]

	if (at === undefined) throw new Error("no cell")

	const session = editing.session

	session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at.pos + 1)))
	expect(await editing.editor.execute({ type: "table.row.insertBelow" })).toBe(true)

	const edited = strFromU8((await editsOf(editing)).parts.get("word/document.xml") ?? new Uint8Array())

	return { written: (await saveRtf(editing)).bytes, edited }
}

describe("RTF cells spanning grid columns", () => {
	it("writes a new row's spanning cell as one wider cell, so the table reopens editable with the same cells", async () => {
		const { written, edited } = await insertRowBelow(SPANNED, 0)
		const out = strFromU8(written, true)

		expect(out).not.toContain("\\clmgf")
		expect(out).not.toContain("\\clmrg")
		expect(shape(edited).rows).toEqual([[2], [2], [1, 1]])
		expect(shape(await bodyXml(written))).toEqual(shape(edited))
		expect((await editRtf(written)).locked).toBe(0)
	})

	it("writes a span no other row divides as merged cells, so the grid keeps its columns", async () => {
		const editing = await editRtf(
			latin1(
				HEADER +
					"\\trowd\\trgaph108\\trleft0\\cellx3000\\cellx6000\\pard\\plain\\intbl Left\\cell Right\\cell\\row\n" +
					"\\pard\\plain\\f0\\fs24 After the table\\par\n}"
			)
		)
		const session = editing.session
		const cells = paragraphs(session.state.doc, true)
		const [left, right] = cells

		if (left === undefined || right === undefined) throw new Error("no cells")

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, left.pos + 1, right.pos + 2)))
		expect(await editing.editor.execute({ type: "table.cells.merge" })).toBe(true)

		const edited = strFromU8((await editsOf(editing)).parts.get("word/document.xml") ?? new Uint8Array())
		const written = (await saveRtf(editing)).bytes

		expect(shape(edited)).toEqual({ grid: ["3000", "3000"], rows: [[2]] })
		expect(strFromU8(written, true)).toContain("\\clmgf")
		expect(shape(await bodyXml(written))).toEqual(shape(edited))
	})
})

// A selection deleted across cells joins the cells it starts and ends in: a row with fewer cells than the grid has
// columns, stated by no w:gridAfter in the edit and by one where a row that short is read.
describe("RTF rows shorter than the grid", () => {
	const row = (text: string, edges: readonly number[] = [2000, 4000]): string =>
		`\\trowd${edges.map(edge => `\\cellx${edge}`).join("")}${edges.map((_, k) => `\\pard\\intbl ${text}${k + 1}\\cell`).join("")}\\row\n`
	const file = (rows: string): Uint8Array => latin1(`{\\rtf1\\ansi before\\par\n${rows}\\pard after\\par}`)
	const cellsOf = (doc: Node): string[][] => {
		const out: string[][] = []

		doc.descendants(node => {
			if (node.type.name === "table_row") out.push(node.children.map(cell => cell.textContent))

			return node.type.name !== "table_row"
		})

		return out
	}
	const find = (doc: Node, text: string): number => {
		let found = -1

		doc.descendants((node, pos) => {
			const at = node.isText ? (node.text ?? "").indexOf(text) : -1

			if (found < 0 && at >= 0) found = pos + at
		})

		return found
	}

	it.each([
		["a paragraph and the first cell", "ore", "a1", ["a2"]],
		["a cell of the second row", "b1", "b2", ["2"]],
		["every row but one", "a1", "c2", ["2"]]
	] as const)("save a deletion over %s", async (_, from, to, short) => {
		for (const typed of ["", "Q"]) {
			const editing = await editRtf(file(row("a") + row("b") + row("c")))
			const { session } = editing
			const { doc } = session.state

			session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, find(doc, from), find(doc, to) + 1)))
			session.dispatch(typed === "" ? session.state.tr.deleteSelection() : session.state.tr.insertText(typed))

			const back = await editRtf((await saveRtf(editing)).bytes)

			expect(cellsOf(back.session.state.doc)).toEqual(cellsOf(session.state.doc))
			expect(back.session.state.doc.textContent).toBe(session.state.doc.textContent)

			if (typed === "") expect(cellsOf(session.state.doc)).toContainEqual(short)
		}
	})

	it("save where the grid keeps a column no cell ends at", async () => {
		const editing = await editRtf(file(row("a", [1500, 3000]) + row("b", [2000, 4000]) + row("c", [2000, 4000])))
		const { session } = editing
		const { doc } = session.state

		session.dispatch(session.state.tr.setSelection(TextSelection.create(doc, find(doc, "a1"), find(doc, "b2"))))
		session.dispatch(session.state.tr.deleteSelection())

		const xml = await bodyXml((await saveRtf(editing)).bytes)

		expect(cellsOf(session.state.doc)).toEqual([["b2"], ["c1", "c2"]])
		expect([...xml.matchAll(/<w:t>([^<]*)<\/w:t>/gu)].map(match => match[1])).toEqual(["before", "b2", "c1", "c2", "after"])
	})

	const digestOf = (grid: readonly number[], rows: readonly (readonly [string, readonly string[]])[]): string => {
		const document = parseXml(
			new TextEncoder().encode(
				`<w:tbl xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:tblPr/><w:tblGrid>${grid.map(width => `<w:gridCol w:w="${width}"/>`).join("")}</w:tblGrid>${rows
					.map(
						([trPr, cells]) =>
							`<w:tr>${trPr === "" ? "" : `<w:trPr>${trPr}</w:trPr>`}${cells.map(tcPr => `<w:tc><w:tcPr>${tcPr}</w:tcPr><w:p/></w:tc>`).join("")}</w:tr>`
					)
					.join("")}</w:tbl>`
			)
		)

		return blockDigest(document, document.documentElement(), { target: id => id })
	}
	const FULL = ["", ["", ""]] as const
	const SPAN = '<w:gridSpan w:val="2"/>'

	it("mean the same with the columns after them stated, and a grid the same without columns no cell uses", () => {
		expect(digestOf([1000, 2000], [["", [""]], FULL])).toBe(digestOf([1000, 2000], [['<w:gridAfter w:val="1"/>', [""]], FULL]))
		expect(digestOf([1000, 2000], [["", [""]]])).toBe(digestOf([1000], [["", [""]]]))
		expect(digestOf([1000, 2000], [["", [SPAN]]])).toBe(digestOf([3000], [["", [""]]]))
	})

	it("differ from ones a cell, a span, an offset or a column's width was lost of", () => {
		const table = digestOf([1000, 2000], [["", [""]], FULL])

		expect(digestOf([1000, 2000], [FULL, FULL])).not.toBe(table)
		expect(digestOf([1000, 2000], [["", [SPAN]], FULL])).not.toBe(table)
		expect(digestOf([1000, 2000], [['<w:gridBefore w:val="1"/>', [""]], FULL])).not.toBe(table)
		expect(digestOf([1000, 2500], [["", [""]], FULL])).not.toBe(table)
		expect(digestOf([1000, 2000], [FULL])).not.toBe(table)
	})
})

describe("RTF edits made with changes tracked", () => {
	const TABLE =
		"\\trowd\\cellx2000\\cellx4000\\pard\\intbl a1\\cell\\intbl a2\\cell\\row\n\\trowd\\cellx2000\\cellx4000\\pard\\intbl b1\\cell\\intbl b2\\cell\\row\n"
	const open = async (): Promise<RtfEditing> => {
		const editing = await editRtf(latin1(`{\\rtf1\\ansi hello\\par world\\par\n${TABLE}\\pard after\\par end\\par}`))

		editing.opened.context.review.tracking = true

		return editing
	}
	const texts = (editing: RtfEditing): string[] => {
		const out: string[] = []

		editing.session.state.doc.descendants(node => {
			if (node.isTextblock) out.push(node.textContent)

			return !node.isTextblock
		})

		return out
	}
	const at = (editing: RtfEditing, text: string): number => {
		let found = -1

		editing.session.state.doc.descendants((node, pos) => {
			const place = node.isText ? (node.text ?? "").indexOf(text) : -1

			if (found < 0 && place >= 0) found = pos + place
		})

		return found
	}
	const resolved = async (bytes: Uint8Array, type: "review.acceptAll" | "review.rejectAll"): Promise<string[]> => {
		const back = await editRtf(bytes)

		expect(back.locked).toBe(0)
		await back.editor.execute({ type })

		return texts(back)
	}
	const ORIGINAL = ["hello", "world", "a1", "a2", "b1", "b2", "after", "end"]

	it("save a deletion over whole rows as that of their text", async () => {
		const editing = await open()
		const { session } = editing

		session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, at(editing, "orld"), at(editing, "b2"))))
		session.dispatch(session.state.tr.deleteSelection())

		const { bytes } = await saveRtf(editing)

		expect((await resolved(bytes, "review.acceptAll")).join("")).toBe("hellowb2afterend")
		expect(await resolved(bytes, "review.rejectAll")).toEqual(ORIGINAL)
	})

	it("save a paragraph moved as a deletion and an insertion", async () => {
		const editing = await open()

		editing.session.dispatch(
			editing.session.state.tr.setSelection(TextSelection.create(editing.session.state.doc, at(editing, "hello")))
		)
		expect(await editing.editor.execute({ type: "paragraph.move", direction: 1 })).toBe(true)

		const { bytes } = await saveRtf(editing)

		expect((await resolved(bytes, "review.acceptAll")).slice(0, 2)).toEqual(["world", "hello"])
		expect(await resolved(bytes, "review.rejectAll")).toEqual(ORIGINAL)
	})

	it("save a deletion, a move and a joined paragraph over a bookmark", async () => {
		const source = `{\\rtf1\\ansi h{\\*\\bkmkstart b}el{\\*\\bkmkend b}lo\\par world\\par\n${TABLE}\\pard after\\par end\\par}`

		for (const [from, to, accepted] of [
			["h", "lo", "hloworlda1a2b1b2afterend"],
			["h", "orld", "horlda1a2b1b2afterend"],
			["h", "fter", "hfterend"],
			["h", undefined, "worldhelloa1a2b1b2afterend"]
		] as const) {
			const editing = await editRtf(latin1(source))
			const { session } = editing
			const start = at(editing, from) + (to === undefined ? 0 : 1)

			editing.opened.context.review.tracking = true
			session.dispatch(
				session.state.tr.setSelection(TextSelection.create(session.state.doc, start, to === undefined ? start : at(editing, to)))
			)

			if (to === undefined) expect(await editing.editor.execute({ type: "paragraph.move", direction: 1 })).toBe(true)
			else session.dispatch(session.state.tr.deleteSelection())

			const { bytes } = await saveRtf(editing)

			expect((await resolved(bytes, "review.acceptAll")).join("")).toBe(accepted)
			expect(await resolved(bytes, "review.rejectAll")).toEqual(ORIGINAL)
		}
	})

	it("save a table row pasted with its text", async () => {
		const editing = await open()
		const { state } = editing.session
		const table = state.doc.children.findIndex(node => node.type.name === "table")
		const start = state.doc.children.slice(0, table).reduce((sum, node) => sum + node.nodeSize, 0)
		const slice = state.doc.slice(start, start + state.doc.child(table).nodeSize)
		const end = at(editing, "after") - 1

		editing.session.dispatch(state.tr.replace(end, end, slice).setMeta("uiEvent", "paste"))

		const { bytes } = await saveRtf(editing)

		expect((await resolved(bytes, "review.acceptAll")).join("")).toBe("helloworlda1a2b1b2a1a2b1b2afterend")
		expect((await resolved(bytes, "review.rejectAll")).join("")).toBe(ORIGINAL.join(""))
	})
})
