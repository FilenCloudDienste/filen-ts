import { unzipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic } from "@filen/office/core/docx"
import { DocxEditorSession, docxSchema, parseDocxEditorCommand, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { tableBorderOf, type PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { ref } from "../core/docx/layout/edits"
import { LaidTables } from "../core/docx/layout/laidTables"
import { openSpec } from "./docxEditFixtures"
import { buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Table Layout tools that rearrange or measure a table: AutoFit modes switched in turn, Distribute Rows, Sort,
// Split Table, converting text to a table and back, the cells' own margins and the Borders toggles, each written as
// Word writes it and laid out as saved.

const nodes = docxSchema.nodes
const LONG = "a long sentence that needs much more room than a single short word"
const cell = (text: string, tcPr = '<w:tcW w:w="3000" w:type="dxa"/>'): string => `<w:tc><w:tcPr>${tcPr}</w:tcPr>${p(text)}</w:tc>`
const auto = (text: string): string => cell(text, '<w:tcW w:w="0" w:type="auto"/>')

function tbl(
	rows: readonly (readonly string[])[],
	options: { grid?: number; cell?: (text: string) => string; tblPr?: string } = {}
): string {
	const columns = rows[0]?.length ?? 0
	const make = options.cell ?? (text => cell(text))

	return (
		`<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/>${options.tblPr ?? ""}</w:tblPr>` +
		`<w:tblGrid>${`<w:gridCol w:w="${String(options.grid ?? 3000)}"/>`.repeat(columns)}</w:tblGrid>` +
		rows.map(row => `<w:tr>${row.map(make).join("")}</w:tr>`).join("") +
		"</w:tbl>"
	)
}

function find(editor: PagedEditor, text: string): number {
	let at = -1

	editor.state.doc.descendants((node, pos) => {
		if (at < 0 && node.type === nodes.paragraph && node.textContent === text) at = pos + 1

		return at < 0
	})

	if (at < 0) throw new Error(`no paragraph "${text}"`)

	return at
}

function caretIn(editor: PagedEditor, text: string): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, text))))
}

function select(editor: PagedEditor, from: string, to: string): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, from), find(editor, to) + to.length)))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	return await editor.execute(command)
}

type Opened = Awaited<ReturnType<typeof pagedEditor>>

async function open(body: string, spec: Omit<SyntheticDocx, "body"> = {}): Promise<Opened> {
	const opened = await pagedEditor(buildDocx({ ...spec, body }))

	await settleAll(opened.editor)

	return opened
}

async function saved(opened: Opened): Promise<string> {
	await settleAll(opened.editor)

	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	if (result.bytes === undefined) throw new Error("no bytes")

	expect(pageDigest(opened.editor.layout)).toEqual(await savedDigest(result.bytes))

	return new TextDecoder().decode(unzipSync(result.bytes)["word/document.xml"])
}

const numbers = (xml: string, pattern: RegExp): number[] => [...xml.matchAll(pattern)].map(match => Number(match[1]))
const gridCols = (xml: string): number[] => numbers(xml, /<w:gridCol w:w="(\d+)"\/>/g)
const table = (editor: PagedEditor) => editor.snapshot().context.table
const TRACKED = '<w:documentProtection w:edit="trackedChanges" w:enforcement="1"/>'

function rowOrder(editor: PagedEditor, column = 0): string[] {
	const out: string[] = []

	editor.state.doc.descendants(node => {
		if (node.type === nodes.table_row) out.push(node.child(column).textContent)

		return node.type !== nodes.table_row
	})

	return out
}

const stylesWithLanguage = (lang: string): Omit<SyntheticDocx, "body"> => ({
	parts: [
		{
			name: "word/styles.xml",
			contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
			data:
				'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
				`<w:docDefaults><w:rPrDefault><w:rPr><w:lang w:val="${lang}"/></w:rPr></w:rPrDefault></w:docDefaults></w:styles>`
		}
	],
	relationships: [{ id: "rIdStyles", type: "styles", target: "styles.xml" }]
})

describe("table layout tools", () => {
	it("parses the new commands' arguments and refuses what does not hold", () => {
		expect(parseDocxEditorCommand({ type: "table.sort", column: 0, kind: "number", descending: true, header: false })).toBeDefined()
		expect(parseDocxEditorCommand({ type: "table.sort", column: 0, kind: "colour", descending: true, header: false })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.fromText", separator: { char: "|" }, columns: 3 })).toBeDefined()
		expect(parseDocxEditorCommand({ type: "table.fromText", separator: { char: " " } })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.toText", separator: "pipe" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.cell.margins", margins: null })).toEqual({ type: "table.cell.margins", margins: null })
		expect(parseDocxEditorCommand({ type: "table.distributeRows", heights: [-1] })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.autoFit", mode: "fixed", widths: [1.5] })).toBeUndefined()
	})

	it("keeps the widths AutoFit Contents laid out when the columns are then fixed", async () => {
		const opened = await open(tbl([["1", LONG]]) + p("After"))
		const { editor } = opened

		caretIn(editor, "1")
		expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
		await settleAll(editor)
		expect(await run(editor, { type: "table.autoFit", mode: "fixed" })).toBe(true)

		const xml = await saved(opened)
		const grid = gridCols(xml)

		expect(xml).toContain('<w:tblLayout w:type="fixed"/>')
		expect(grid.length).toBe(2)
		// The digit's column stays narrow, the sentence's wide: as Contents sized them, not equal shares.
		expect(grid[0] ?? 0).toBeGreaterThan(0)
		expect((grid[1] ?? 0) / (grid[0] ?? 1)).toBeGreaterThan(3)
		expect(numbers(xml, /<w:tcW w:w="(\d+)" w:type="dxa"\/>/g)).toEqual(grid)
		editor.dispose()
	})

	it("fixes a generator's table whose grid gives no widths at the widths it shows", async () => {
		const opened = await open(tbl([["1", LONG]], { grid: 0, cell: auto }) + p("After"))
		const { editor } = opened

		caretIn(editor, "1")
		expect(await run(editor, { type: "table.autoFit", mode: "fixed" })).toBe(true)

		const grid = gridCols(await saved(opened))

		expect(grid.every(width => width > 0)).toBe(true)
		expect((grid[1] ?? 0) / (grid[0] ?? 1)).toBeGreaterThan(3)
		editor.dispose()
	})

	it("scales the columns to the window in proportion after Contents", async () => {
		const opened = await open(
			tbl([["1", LONG]], { cell: text => cell(text, `<w:tcW w:w="${text === "1" ? 1000 : 3000}" w:type="dxa"/>`) })
		)
		const { editor } = opened

		caretIn(editor, "1")
		expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
		await settleAll(editor)
		expect(await run(editor, { type: "table.autoFit", mode: "window" })).toBe(true)
		expect(table(editor)?.autoFit).toBe("window")

		const xml = await saved(opened)
		const grid = gridCols(xml)

		expect(xml).toContain('<w:tblW w:w="5000" w:type="pct"/>')
		expect(grid.every(width => width > 0)).toBe(true)
		expect(grid[0]).not.toBe(grid[1])
		editor.dispose()
	})

	describe("columns whose grid gives no widths", () => {
		const HEADERS = ["Name", "City", "Quantity", "Price", "Date", "Unit", "Code", "Notice"]
		const NARROW = tbl([HEADERS, HEADERS.map(text => `${text.slice(0, 1)}1`)], {
			grid: 1170,
			cell: text => cell(text, '<w:tcW w:w="1170" w:type="dxa"/>')
		})

		// The right edge (px) of the table's cells and the lines its header row's cells hold.
		async function measured(editor: PagedEditor): Promise<{ right: number; lines: number; page: number }> {
			await settleAll(editor)

			const page = editor.page(0)
			let right = 0

			for (let k = 0; k < (page?.graphicCount ?? 0); k++)
				if (page?.graphicInts[k * GRAPHIC_INTS] === PageGraphic.CELL)
					right = Math.max(
						right,
						(page.graphicFloats[k * GRAPHIC_FLOATS] ?? 0) + (page.graphicFloats[k * GRAPHIC_FLOATS + 2] ?? 0)
					)

			return { right, lines: page?.text.lineCount ?? 0, page: page?.width ?? 0 }
		}

		it("keep the widths they show when a column is inserted, dragged, split, merged or distributed", async () => {
			const commands: readonly [string, DocxEditorCommand][] = [
				["Name", { type: "table.column.insertRight" }],
				["Name", { type: "table.column.insertLeft" }],
				["Name", { type: "table.column.width", index: 7, twips: 1500 }],
				["N1", { type: "table.cell.split", rows: 1, cols: 2 }],
				["Name", { type: "table.distributeColumns" }]
			]

			for (const [at, command] of commands) {
				const opened = await open(p("Before") + NARROW + p("After"))
				const { editor } = opened

				caretIn(editor, at)
				expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)

				const before = await measured(editor)

				expect(await run(editor, command)).toBe(true)

				const after = await measured(editor)

				// Near the width it had (a dragged column is 100 px, a new one about as wide as its margins).
				expect(after.right, command.type).toBeGreaterThan(before.right - 10)
				expect(after.right, command.type).toBeLessThan(before.right + 70)

				// No word wraps where no column gets narrower: the new cells' lines are the only ones added.
				if (command.type.startsWith("table.column."))
					expect(after.lines, command.type).toBe(before.lines + (command.type === "table.column.width" ? 0 : 2))

				await saved(opened)
				editor.dispose()
			}
		})

		it("stay sized by their content when a column is inserted", async () => {
			const opened = await open(NARROW + p("After"))
			const { editor } = opened

			caretIn(editor, "City")
			expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
			expect(await run(editor, { type: "table.column.insertRight" })).toBe(true)
			expect(table(editor)?.autoFit).toBe("contents")

			const xml = await saved(opened)

			expect(gridCols(xml)).toEqual(Array(9).fill(0))
			expect(xml.match(/<w:tcW [^>]*>/g)).toEqual(Array(18).fill('<w:tcW w:w="0" w:type="auto"/>'))
			editor.dispose()
		})

		it("give a merged cell the width it shows", async () => {
			const opened = await open(NARROW + p("After"))
			const { editor } = opened

			caretIn(editor, "Name")
			expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
			await settleAll(editor)
			select(editor, "Name", "City")
			expect(await run(editor, { type: "table.cells.merge" })).toBe(true)

			const width = numbers(await saved(opened), /<w:tcW w:w="(\d+)" w:type="dxa"\/>/g)[0] ?? 0

			expect(width).toBeGreaterThan(600)
			expect(width).toBeLessThan(1700)
			editor.dispose()
		})

		it("are dragged from the widths the drag starts with", async () => {
			const opened = await open(NARROW + p("After"))
			const { editor } = opened

			caretIn(editor, "Name")
			expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
			await settleAll(editor)

			let pos = -1

			editor.state.doc.descendants((node, at) => {
				if (node.type === nodes.table) pos = at

				return pos < 0
			})

			const box = { x: 0, y: 0, width: 0, height: 0 }
			const border = tableBorderOf(editor, { kind: "tableBorder", story: editor.activeStory, pos, box, part: "column:2" })
			const page = editor.page(0)
			const laid: number[] = []

			for (let k = 0; k < (page?.graphicCount ?? 0) && laid.length < 8; k++)
				if (page?.graphicInts[k * GRAPHIC_INTS] === PageGraphic.CELL)
					laid.push((page.graphicFloats[k * GRAPHIC_FLOATS + 2] ?? 0) * 15)

			expect(border?.widths).toHaveLength(8)
			border?.widths.forEach((width, k) => expect(Math.abs(width - (laid[k] ?? 0))).toBeLessThanOrEqual(1))
			expect(await run(editor, { type: "table.column.width", index: 2, twips: (border?.widths[2] ?? 0) + 60 })).toBe(true)

			const grid = gridCols(await saved(opened))

			expect(grid).toEqual(border?.widths.map((width, k) => (k === 2 ? width + 60 : k === 3 ? width - 60 : width)))
			editor.dispose()
		})

		it("go by their cells' widths, or fit the page, in a story not laid out", async () => {
			const session = async (body: string): Promise<DocxEditorSession> => {
				const opened = new DocxEditorSession((await openSpec({ body: body + p("After") })).context)

				opened.dispatch(opened.state.tr.setSelection(TextSelection.create(opened.state.doc, 4)))

				return opened
			}
			const grid = (from: DocxEditorSession): readonly number[] => from.state.doc.child(0).attrs["grid"] as readonly number[]
			const many = Array.from({ length: 12 }, (_, k) => `h${String(k)}`)
			const split = { type: "table.cell.split", rows: 1, cols: 2 } as const

			const sized = await session(
				tbl([["a", "b"]], { grid: 0, cell: text => cell(text, `<w:tcW w:w="${text === "a" ? 1000 : 2600}" w:type="dxa"/>`) })
			)

			expect(sized.execute(split)).toBe(true)
			expect(grid(sized)).toEqual([500, 500, 2600])

			const unsized = await session(tbl([many], { grid: 0, cell: auto }))

			expect(unsized.execute({ type: "table.column.width", index: 0, twips: 700 })).toBe(true)
			expect(grid(unsized)).toHaveLength(12)
			expect(grid(unsized).reduce((sum, width) => sum + width, 0)).toBeLessThanOrEqual(9360)

			// Cells with widths of their own: the table grows with the column, as far as the page has room.
			const grown = await session(tbl([["a", "b"]], { grid: 0, cell: text => cell(text, '<w:tcW w:w="2000" w:type="dxa"/>') }))

			expect(grown.execute({ type: "table.column.insertRight" })).toBe(true)
			expect(grid(grown)).toEqual([2000, 2000, 2000])

			const full = await session(tbl([["a", "b"]], { grid: 0, cell: text => cell(text, '<w:tcW w:w="4680" w:type="dxa"/>') }))

			expect(full.execute({ type: "table.column.insertRight" })).toBe(true)
			expect(grid(full)).toEqual([3120, 3120, 3120])
		})

		it("are given by the paged editor with commands on them", () => {
			for (const command of [
				{ type: "table.column.insertLeft" },
				{ type: "table.column.insertRight" },
				{ type: "table.column.width", index: 0, twips: 700 },
				{ type: "table.distributeColumns" },
				{ type: "table.cells.merge" },
				{ type: "table.cell.split", rows: 1, cols: 2 }
			]) {
				expect(parseDocxEditorCommand(command)).toEqual(command)
				expect(parseDocxEditorCommand({ ...command, widths: [100, 200] })).toEqual({ ...command, widths: [100, 200] })
				expect(parseDocxEditorCommand({ ...command, widths: [-1] })).toBeUndefined()
			}
		})
	})

	it("reports AutoFit Contents only for a table whose cells have no preferred widths", async () => {
		const opened = await open(tbl([["a", "b"]]) + tbl([["c", "d"]], { grid: 0, cell: auto }))
		const { editor } = opened

		caretIn(editor, "a")
		expect(table(editor)?.autoFit).toBeNull()
		caretIn(editor, "c")
		expect(table(editor)?.autoFit).toBe("contents")
		editor.dispose()
	})

	it("distributes the selected rows' laid-out heights evenly", async () => {
		const opened = await open(
			tbl([
				["one", "x"],
				[`${LONG} ${LONG} ${LONG}`, "y"]
			]) + p("After")
		)
		const { editor } = opened

		select(editor, "one", "y")
		expect(editor.snapshot().enabled["table.distributeRows"]).toBe(true)
		expect(await run(editor, { type: "table.distributeRows" })).toBe(true)

		const heights = numbers(await saved(opened), /<w:trHeight w:val="(\d+)"\/>/g)

		expect(heights.length).toBe(2)
		expect(heights[0]).toBe(heights[1])
		expect(heights[0] ?? 0).toBeGreaterThan(300)
		editor.dispose()
	})

	it("sorts rows by text or number, keeping a header row", async () => {
		const opened = await open(
			tbl([
				["Name", "Count"],
				["pear", "10"],
				["Apple", "9"],
				["fig", "100"]
			]) + p("After")
		)
		const { editor } = opened
		const order = (): string[] => {
			const out: string[] = []

			editor.state.doc.descendants(node => {
				if (node.type === nodes.table_row) out.push(node.firstChild?.textContent ?? "")

				return node.type !== nodes.table_row
			})

			return out
		}

		caretIn(editor, "pear")
		expect(await run(editor, { type: "table.sort", column: 0, kind: "text", descending: false, header: true })).toBe(true)
		expect(order()).toEqual(["Name", "Apple", "fig", "pear"])
		expect(await run(editor, { type: "table.sort", column: 1, kind: "number", descending: true, header: true })).toBe(true)
		expect(order()).toEqual(["Name", "fig", "pear", "Apple"])
		await saved(opened)
		editor.dispose()
	})

	it("reads numbers with the document's decimal symbol and digit grouping", async () => {
		const rows = [["Value"], ["10"], ["3,5"], ["1.000"], ["1 2"]]
		const comma = await open(tbl(rows) + p("After"), { settings: '<w:decimalSymbol w:val=","/>' })

		caretIn(comma.editor, "10")
		expect(await run(comma.editor, { type: "table.sort", column: 0, kind: "number", descending: false, header: true })).toBe(true)
		// 1, 3.5, 10, 1000: "1 2" is 1 (a space groups only three digits), "1.000" a thousand.
		expect(rowOrder(comma.editor)).toEqual(["Value", "1 2", "3,5", "10", "1.000"])
		comma.editor.dispose()

		const point = await open(tbl([["Value"], ["10"], ["3,5"], ["1,000.5"], ["2.5"]]) + p("After"))

		caretIn(point.editor, "10")
		expect(await run(point.editor, { type: "table.sort", column: 0, kind: "number", descending: false, header: true })).toBe(true)
		// 2.5, 3 ("3,5": no group of three), 10, 1000.5.
		expect(rowOrder(point.editor)).toEqual(["Value", "2.5", "3,5", "10", "1,000.5"])
		point.editor.dispose()
	})

	it("reads numeric dates in the order of the document's language", async () => {
		const rows = [["When"], ["12/01/2024"], ["05/02/2024"], ["2024-01-20"]]

		for (const [lang, expected] of [
			["en-GB", ["When", "12/01/2024", "2024-01-20", "05/02/2024"]],
			["en-US", ["When", "2024-01-20", "05/02/2024", "12/01/2024"]]
		] as const) {
			const opened = await open(tbl(rows) + p("After"), stylesWithLanguage(lang))

			caretIn(opened.editor, "12/01/2024")
			expect(await run(opened.editor, { type: "table.sort", column: 0, kind: "date", descending: false, header: true })).toBe(true)
			expect(rowOrder(opened.editor)).toEqual(expected)
			opened.editor.dispose()
		}
	})

	it("sorts text that is no date first and keys one day written two ways equal", async () => {
		const rows = [["When"], ["2024-03-01"], ["January 20, 2024"], ["Room 12"], ["2024-01-20"], ["5"], ["20 Feb 2024"]]
		const opened = await open(tbl(rows) + p("After"), stylesWithLanguage("en-US"))

		caretIn(opened.editor, "Room 12")
		expect(await run(opened.editor, { type: "table.sort", column: 0, kind: "date", descending: false, header: true })).toBe(true)
		expect(rowOrder(opened.editor)).toEqual(["When", "Room 12", "5", "January 20, 2024", "2024-01-20", "20 Feb 2024", "2024-03-01"])
		opened.editor.dispose()
	})

	it("refuses to sort, merge or split cells under tracked-changes protection, and tracks a split", async () => {
		const opened = await open(
			tbl([
				["b", "x"],
				["a", "y"]
			]) + p("After"),
			{ settings: TRACKED }
		)
		const { editor, context } = opened

		context.identity.author = "Ann"
		caretIn(editor, "a")
		expect(context.review.tracking).toBe(true)

		for (const type of ["table.sort", "table.cells.merge", "table.cell.split"] as const)
			expect(editor.snapshot().enabled[type]).toBe(false)

		expect(await run(editor, { type: "table.sort", column: 0, kind: "text", descending: false, header: false })).toBe(false)
		expect(rowOrder(editor)).toEqual(["b", "a"])
		expect(await run(editor, { type: "table.split" })).toBe(true)

		const xml = await saved(opened)

		expect(xml.match(/<w:tbl>/g)?.length).toBe(2)
		// The paragraph between the tables is the author's insertion.
		expect(xml).toMatch(/<\/w:tbl><w:p><w:pPr><w:rPr><w:ins [^>]*w:author="Ann"[^>]*\/><\/w:rPr><\/w:pPr><\/w:p><w:tbl>/)
		editor.dispose()
	})

	it("sorts rows untracked when tracking is merely on", async () => {
		const opened = await open(tbl([["b"], ["a"]]) + p("After"))
		const { editor, context } = opened

		context.identity.author = "Ann"
		context.review.tracking = true
		caretIn(editor, "a")
		expect(await run(editor, { type: "table.sort", column: 0, kind: "text", descending: false, header: false })).toBe(true)
		expect(rowOrder(editor)).toEqual(["a", "b"])
		editor.dispose()
	})

	it("refuses to sort rows a vertical merge crosses", async () => {
		const merged = (vMerge: string) => (text: string) =>
			cell(text, `<w:tcW w:w="3000" w:type="dxa"/>${text.startsWith("m") ? vMerge : ""}`)
		const body =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
			`<w:tr>${merged('<w:vMerge w:val="restart"/>')("m1")}${cell("b")}</w:tr><w:tr>${merged("<w:vMerge/>")("m2")}${cell("a")}</w:tr></w:tbl>` +
			p("After")
		const opened = await open(body)

		caretIn(opened.editor, "b")
		expect(opened.editor.snapshot().enabled["table.sort"]).toBe(false)
		opened.editor.dispose()
	})

	it("splits a table above the selected row, and above the first row inserts a paragraph", async () => {
		const opened = await open(
			p("Before") +
				tbl([
					["a1", "b1"],
					["a2", "b2"],
					["a3", "b3"]
				]) +
				p("After")
		)
		const { editor } = opened

		caretIn(editor, "a2")
		expect(await run(editor, { type: "table.split" })).toBe(true)

		let xml = await saved(opened)

		expect(xml.match(/<w:tbl>/g)?.length).toBe(2)
		expect(xml.match(/<w:tblStyle w:val="TableGrid"\/>/g)?.length).toBe(2)
		expect(xml.indexOf("a1")).toBeLessThan(xml.lastIndexOf("<w:tbl>"))
		expect(xml.indexOf("a2")).toBeGreaterThan(xml.lastIndexOf("<w:tbl>"))

		caretIn(editor, "a1")
		expect(await run(editor, { type: "table.split" })).toBe(true)
		xml = await saved(opened)
		expect(xml.match(/<w:tbl>/g)?.length).toBe(2)
		// Before, the new empty paragraph, the first table.
		expect(editor.state.doc.child(1).type).toBe(nodes.paragraph)
		expect(editor.state.doc.child(1).content.size).toBe(0)
		expect(editor.state.doc.child(2).type).toBe(nodes.table)
		editor.dispose()
	})

	it("ends a vertical merge at a split and starts it again below", async () => {
		const row = (vMerge: string, text: string): string =>
			`<w:tr>${cell(text === "b1" ? "m" : "", `<w:tcW w:w="3000" w:type="dxa"/>${vMerge}`)}${cell(text)}</w:tr>`
		const body =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
			row('<w:vMerge w:val="restart"/>', "b1") +
			row("<w:vMerge/>", "b2") +
			row("<w:vMerge/>", "b3") +
			row("<w:vMerge/>", "b4") +
			"</w:tbl>" +
			p("After")
		const opened = await open(body)
		const { editor } = opened

		caretIn(editor, "b3")
		expect(await run(editor, { type: "table.split" })).toBe(true)

		const xml = await saved(opened)
		const [first = "", second = ""] = xml.split("</w:tbl>")

		expect(xml.match(/<w:tbl>/g)?.length).toBe(2)
		// Above: the merge of the first two rows goes on; below: it starts again and continues.
		expect(first.match(/<w:vMerge w:val="restart"\/>/g)?.length).toBe(1)
		expect(first.match(/<w:vMerge\/>/g)?.length).toBe(1)
		expect(second).toContain("b3")
		expect(second.match(/<w:vMerge w:val="restart"\/>/g)?.length).toBe(1)
		expect(second.match(/<w:vMerge\/>/g)?.length).toBe(1)
		editor.dispose()
	})

	it("ends a vertical merge of two rows at a split between them", async () => {
		const body =
			'<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
			`<w:tr>${cell("m", '<w:tcW w:w="3000" w:type="dxa"/><w:vMerge w:val="restart"/>')}${cell("b1")}</w:tr>` +
			`<w:tr>${cell("", '<w:tcW w:w="3000" w:type="dxa"/><w:vMerge/>')}${cell("b2")}</w:tr></w:tbl>` +
			p("After")
		const opened = await open(body)

		caretIn(opened.editor, "b2")
		expect(await run(opened.editor, { type: "table.split" })).toBe(true)
		expect(await saved(opened)).not.toContain("w:vMerge")
		opened.editor.dispose()
	})

	it("converts tab-separated paragraphs to a table and the table back to text", async () => {
		const opened = await open(p("Before") + p("a\tb") + p("c\td") + p("After"))
		const { editor } = opened

		select(editor, "a\tb", "c\td")
		expect(await run(editor, { type: "table.fromText", separator: "tab" })).toBe(true)

		let xml = await saved(opened)

		expect(xml.match(/<w:tc>/g)?.length).toBe(4)
		expect(xml).not.toContain("<w:tab/>")

		caretIn(editor, "a")
		expect(await run(editor, { type: "table.toText", separator: "comma" })).toBe(true)
		xml = await saved(opened)
		expect(xml).not.toContain("<w:tbl>")
		expect(find(editor, "a,b")).toBeGreaterThan(0)
		expect(find(editor, "c,d")).toBeGreaterThan(0)
		editor.dispose()
	})

	it("records converting text to a table as a tracked change", async () => {
		const opened = await open(p("a;b") + p("After"))
		const { editor, context } = opened

		context.identity.author = "Ann"
		context.review.tracking = true
		caretIn(editor, "a;b")
		expect(await run(editor, { type: "table.fromText", separator: "semicolon" })).toBe(true)

		const xml = await saved(opened)

		expect(xml).toMatch(/<w:del [^>]*w:author="Ann"/)
		expect(xml).toMatch(/<w:trPr><w:ins [^>]*w:author="Ann"/)
		editor.dispose()
	})

	it("records converting a table to text as a tracked change", async () => {
		const opened = await open(
			tbl([
				["a1", "b1"],
				["a2", "b2"]
			]) + p("After")
		)
		const { editor, context } = opened

		context.identity.author = "Ann"
		context.review.tracking = true
		caretIn(editor, "a1")
		expect(await run(editor, { type: "table.toText", separator: "comma" })).toBe(true)

		const xml = await saved(opened)

		// The rows stay, deleted; the text follows them, inserted.
		expect(xml.match(/<w:trPr><w:del [^>]*w:author="Ann"[^>]*\/><\/w:trPr>/g)?.length).toBe(2)
		expect(xml).toMatch(/<w:del [^>]*><w:r><w:delText>a1<\/w:delText><\/w:r><\/w:del>/)
		expect(xml).toMatch(/<\/w:tbl><w:p><w:pPr><w:rPr><w:ins [^>]*w:author="Ann"/)
		expect(xml).toMatch(/<w:ins [^>]*><w:r><w:t>a1<\/w:t><\/w:r><w:r><w:t>,<\/w:t><\/w:r><w:r><w:t>b1<\/w:t><\/w:r><\/w:ins>/)
		editor.dispose()
	})

	it("records converting a table to text under tracked-changes protection", async () => {
		const opened = await open(tbl([["a1", "b1"]]) + p("After"), { settings: TRACKED })
		const { editor, context } = opened

		context.identity.author = "Ann"
		caretIn(editor, "a1")
		expect(await run(editor, { type: "table.toText", separator: "tab" })).toBe(true)

		const xml = await saved(opened)

		expect(xml).toMatch(/<w:trPr><w:del [^>]*w:author="Ann"/)
		expect(xml).toMatch(/<w:ins [^>]*w:author="Ann"[^>]*><w:r><w:t>a1<\/w:t><\/w:r>/)
		editor.dispose()
	})

	it("sets and clears the selected cells' own margins", async () => {
		const opened = await open(tbl([["a", "b"]]) + p("After"))
		const { editor } = opened

		caretIn(editor, "a")
		expect(await run(editor, { type: "table.cell.margins", margins: { top: 20, bottom: 20, left: 300, right: 300 } })).toBe(true)
		expect(await saved(opened)).toContain(
			'<w:tcMar><w:top w:w="20" w:type="dxa"/><w:left w:w="300" w:type="dxa"/><w:bottom w:w="20" w:type="dxa"/><w:right w:w="300" w:type="dxa"/></w:tcMar>'
		)
		expect(await run(editor, { type: "table.cell.margins", margins: null })).toBe(true)
		expect(await saved(opened)).not.toContain("w:tcMar")
		editor.dispose()
	})

	it("takes a border away when the preset's edges show it already", async () => {
		const opened = await open(tbl([["a", "b"]]) + p("After"))
		const { editor } = opened
		const red = { style: "single", size: 8, color: "FF0000" } as const

		caretIn(editor, "a")
		expect(await run(editor, { type: "table.borders", preset: "top", border: red })).toBe(true)
		expect(await saved(opened)).toContain('<w:top w:val="single" w:sz="8" w:space="0" w:color="FF0000"/>')
		expect(await run(editor, { type: "table.borders", preset: "top", border: red })).toBe(true)
		expect(await saved(opened)).toContain('<w:top w:val="nil"/>')
		editor.dispose()
	})

	it("writes a row height whose rule changes from automatic to at least", async () => {
		const row = `<w:tr><w:trPr><w:trHeight w:val="500" w:hRule="auto"/></w:trPr>${cell("a")}</w:tr>`
		const opened = await open(
			`<w:tbl><w:tblPr><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>${row}</w:tbl>` +
				p("After")
		)
		const { editor } = opened

		caretIn(editor, "a")
		expect(table(editor)?.rowHeightRule).toBe("auto")
		expect(await run(editor, { type: "table.row.height", twips: 500, rule: "atLeast" })).toBe(true)
		expect(await saved(opened)).toContain('<w:trHeight w:val="500"/>')
		editor.dispose()
	})
})

describe("laid-out table rows", () => {
	it("sums a split row's parts and keeps those a layout meeting an earlier one did not lay out again", () => {
		const laid = new LaidTables()
		const grid = [100, 200]

		laid.record(7, grid, 300, 0, false)
		laid.record(7, grid, 120, 1, true)
		expect(laid.row(7)?.height).toBe(420)
		// The continuation laid out again alone.
		laid.record(7, grid, 150, 1, true)
		expect(laid.row(7)?.height).toBe(450)
		// The first part laid out again, the layout meeting the earlier one at the next page.
		laid.record(7, grid, 280, 0, false)
		expect(laid.row(7)?.height).toBe(430)
		// The row fits one page now.
		laid.record(7, grid, 200, 0, true)
		expect(laid.row(7)?.height).toBe(200)
	})

	it("forgets the rows of parts the edits dropped", () => {
		const laid = new LaidTables()

		laid.record(ref(0, 5), [1], 10, 0, true)
		laid.record(ref(2, 5), [1], 20, 0, true)
		laid.release(part => part !== 0)
		expect(laid.row(ref(0, 5))?.height).toBe(10)
		expect(laid.row(ref(2, 5))).toBeUndefined()
	})
})
