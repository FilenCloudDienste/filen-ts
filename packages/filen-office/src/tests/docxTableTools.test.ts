import { unzipSync } from "fflate"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { docxSchema, parseDocxEditorCommand, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { tableCellEdgeOf, type PagedEditor } from "@filen/office/core/docx/paged"
import { GRAPHIC_FLOATS, GRAPHIC_INTS, PageGraphic } from "@filen/office/core/docx"
import { saveDocx } from "@filen/office/core/docx/write"
import { editHeader } from "../core/docx/stories/headers"
import { buildDocx, p } from "./docxSynthetic"
import { odtBytes } from "./odtFixtures"
import { odtSource } from "./odtWriteFixtures"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Table Design and Layout tools: cell borders, row height and breaking, cell margins, AutoFit, the style options
// and text direction, each written as Word writes it, laid out as saved, read back by the Table tab and recorded
// while tracking.

const nodes = docxSchema.nodes
const cell = (text: string, tcPr = ""): string => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${tcPr}</w:tcPr>${p(text)}</w:tc>`
const TABLE =
	'<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>' +
	'<w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>' +
	`<w:tr>${cell("a1", '<w:tcBorders><w:tl2br w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>')}${cell("b1")}</w:tr>` +
	`<w:tr>${cell("a2")}${cell("b2")}</w:tr></w:tbl>`

function bytes(): Uint8Array {
	return buildDocx({ body: p("Before") + TABLE + p("After") })
}

function find(editor: PagedEditor, text: string): number {
	let at = -1

	editor.state.doc.descendants((node, pos) => {
		if (at < 0 && node.type === nodes.paragraph && node.textContent === text) at = pos + 1

		return at < 0
	})

	return at
}

function caretIn(editor: PagedEditor, text: string): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, text))))
}

// A selection from the first cell to the last.
function selectAll(editor: PagedEditor): void {
	editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, "a1"), find(editor, "b2") + 2)))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	return await editor.execute(command)
}

async function saved(opened: Awaited<ReturnType<typeof pagedEditor>>): Promise<{ bytes: Uint8Array; xml: string }> {
	await settleAll(opened.editor)

	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: opened.editor.sessions })

	if (result.bytes === undefined) throw new Error("no bytes")

	expect(pageDigest(opened.editor.layout)).toEqual(await savedDigest(result.bytes))

	return { bytes: result.bytes, xml: new TextDecoder().decode(unzipSync(result.bytes)["word/document.xml"]) }
}

const table = (editor: PagedEditor) => editor.snapshot().context.table

describe("table tools", () => {
	it("parses the commands' arguments and refuses what does not hold", () => {
		expect(parseDocxEditorCommand({ type: "table.borders", preset: "all" })).toEqual({ type: "table.borders", preset: "all" })
		expect(parseDocxEditorCommand({ type: "table.borders", preset: "diagonal" })).toBeUndefined()
		expect(
			parseDocxEditorCommand({ type: "table.borders", preset: "all", border: { style: "single", size: 1, color: "auto" } })
		).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.row.height", twips: 0, rule: "exact" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.row.height", twips: 500, rule: "auto" })).toEqual({
			type: "table.row.height",
			twips: 0,
			rule: "auto"
		})
		expect(parseDocxEditorCommand({ type: "table.cellMargins", top: 0, bottom: 0, left: -1, right: 0 })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.autoFit", mode: "page" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.styleOption", option: "totalRow" })).toBeUndefined()
		expect(parseDocxEditorCommand({ type: "table.cell.textDirection", direction: "rlTb" })).toBeUndefined()
	})

	it("sets cell borders by preset, keeping the sides it does not set", async () => {
		const opened = await pagedEditor(bytes())
		const { editor } = opened

		selectAll(editor)
		expect(await run(editor, { type: "table.borders", preset: "outside", border: { style: "double", size: 6, color: "FF0000" } })).toBe(
			true
		)

		let { xml } = await saved(opened)
		const borders = xml.match(/<w:tcBorders>.*?<\/w:tcBorders>/g) ?? []
		const line = '"double" w:sz="6" w:space="0" w:color="FF0000"/>'

		// a1: top and left, its diagonal kept; b2: bottom and right.
		expect(borders[0]).toBe(
			`<w:tcBorders><w:top w:val=${line}<w:left w:val=${line}<w:tl2br w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>`
		)
		expect(borders[3]).toBe(`<w:tcBorders><w:bottom w:val=${line}<w:right w:val=${line}</w:tcBorders>`)

		// Inside borders of one cell: nothing to set.
		caretIn(editor, "a1")
		expect(editor.snapshot().enabled["table.borders"]).toBe(true)
		expect(await run(editor, { type: "table.borders", preset: "inside" })).toBe(false)

		selectAll(editor)
		expect(await run(editor, { type: "table.borders", preset: "none" })).toBe(true)
		xml = (await saved(opened)).xml
		expect(xml.match(/<w:tcBorders>.*?<\/w:tcBorders>/g)?.[1]).toBe(
			'<w:tcBorders><w:top w:val="nil"/><w:left w:val="nil"/><w:bottom w:val="nil"/><w:right w:val="nil"/></w:tcBorders>'
		)
		editor.dispose()
	})

	it("paints one edge of a cell on the cells either side of it", async () => {
		expect(
			parseDocxEditorCommand({ type: "table.cell.border", edge: "left", border: { style: "single", size: 4, color: "auto" } })
		).toEqual({ type: "table.cell.border", edge: "left", border: { style: "single", size: 4, color: "auto" } })
		expect(parseDocxEditorCommand({ type: "table.cell.border", edge: "left" })).toBeUndefined()
		expect(
			parseDocxEditorCommand({ type: "table.cell.border", edge: "start", border: { style: "single", size: 4, color: "auto" } })
		).toBeUndefined()

		const opened = await pagedEditor(bytes())
		const { editor } = opened
		const pen = { style: "double", size: 6, color: "FF0000" } as const
		const line = 'w:val="double" w:sz="6" w:space="0" w:color="FF0000"/>'

		caretIn(editor, "a1")
		expect(await run(editor, { type: "table.cell.border", edge: "right", border: pen })).toBe(true)
		caretIn(editor, "b2")
		expect(await run(editor, { type: "table.cell.border", edge: "top", border: pen })).toBe(true)

		const borders = (await saved(opened)).xml.match(/<w:tcBorders>.*?<\/w:tcBorders>/g) ?? []

		// a1 right and b1 left; b1 bottom and b2 top.
		expect(borders[0]).toBe(`<w:tcBorders><w:right ${line}<w:tl2br w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>`)
		expect(borders[1]).toBe(`<w:tcBorders><w:left ${line}<w:bottom ${line}</w:tcBorders>`)
		expect(borders[2]).toBe(`<w:tcBorders><w:top ${line}</w:tcBorders>`)
		expect(borders).toHaveLength(3)
		editor.dispose()
	})

	describe("the edges two cells share", () => {
		const red = { style: "single", size: 4, color: "FF0000" } as const
		const thick = { style: "single", size: 24, color: "auto" } as const
		const grid = (rows: readonly string[], tblPr: string, insideH = 4): Uint8Array =>
			buildDocx({
				body: `${p("Before")}<w:tbl><w:tblPr>${tblPr}<w:tblW w:w="0" w:type="auto"/><w:tblBorders>${[
					"top",
					"left",
					"bottom",
					"right",
					"insideH",
					"insideV"
				]
					.map(
						side => `<w:${side} w:val="single" w:sz="${String(side === "insideH" ? insideH : 4)}" w:space="0" w:color="auto"/>`
					)
					.join(
						""
					)}</w:tblBorders></w:tblPr><w:tblGrid>${'<w:gridCol w:w="3000"/>'.repeat(3)}</w:tblGrid>${rows.join("")}</w:tbl>${p("After")}`
			})
		const row = (r: number): string => `<w:tr>${["a", "b", "c"].map(column => cell(`${column}${String(r)}`)).join("")}</w:tr>`
		const plain = (tblPr = ""): Uint8Array => grid([row(1), row(2), row(3)], tblPr)
		const select = (editor: PagedEditor, from: string, to: string): void => {
			editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, from), find(editor, to) + 2)))
		}

		// The border lines on the page: which way they run, where and how they look.
		async function lines(editor: PagedEditor): Promise<string[]> {
			await settleAll(editor)

			const page = editor.page(0)
			const out: string[] = []

			for (let k = 0; k < (page?.graphicCount ?? 0); k++) {
				if (page?.graphicInts[k * GRAPHIC_INTS] !== PageGraphic.BORDER) continue

				const [x = 0, y = 0, width = 0, height = 0] = page.graphicFloats.subarray(k * GRAPHIC_FLOATS, (k + 1) * GRAPHIC_FLOATS)
				const style = editor.layout.decorations[(page.graphicInts[k * GRAPHIC_INTS + 1] ?? 0) - 1]

				out.push(
					`${width > height ? "h" : "v"} ${Math.round(x + (width > height ? 0 : width / 2))},${Math.round(y + (width > height ? height / 2 : 0))} ${JSON.stringify(style)}`
				)
			}

			return out
		}
		const drawn = async (editor: PagedEditor, before: readonly string[]): Promise<number> =>
			(await lines(editor)).filter(line => !before.includes(line)).length

		it("show a border set on cells whose neighbours had none", async () => {
			const opened = await pagedEditor(plain())
			const { editor } = opened

			select(editor, "a1", "c3")
			expect(await run(editor, { type: "table.borders", preset: "none" })).toBe(true)
			expect(await lines(editor)).toEqual([])

			// A header row's bottom border, over row 2's top.
			select(editor, "a1", "c1")
			expect(await run(editor, { type: "table.borders", preset: "bottom" })).toBe(true)
			expect(await lines(editor)).toHaveLength(3)

			// All four of a cell in the middle: one is there already.
			caretIn(editor, "b2")
			expect(await run(editor, { type: "table.borders", preset: "all" })).toBe(true)
			expect(await lines(editor)).toHaveLength(6)
			await saved(opened)

			// Shown, the command takes them away again, on both sides.
			expect(await run(editor, { type: "table.borders", preset: "all" })).toBe(true)
			expect(await lines(editor)).toHaveLength(2)
			caretIn(editor, "b1")
			expect(await run(editor, { type: "table.borders", preset: "bottom" })).toBe(true)
			expect(await lines(editor)).toHaveLength(3)
			editor.dispose()
		})

		it("show another colour or a thinner line on every side, in either direction", async () => {
			for (const tblPr of ["", "<w:bidiVisual/>"]) {
				const { editor } = await pagedEditor(plain(tblPr))
				const before = await lines(editor)

				caretIn(editor, "b2")
				expect(await run(editor, { type: "table.borders", preset: "all", border: red })).toBe(true)
				expect(await drawn(editor, before)).toBe(4)
				editor.dispose()

				const other = (await pagedEditor(plain(tblPr))).editor

				select(other, "a1", "c3")
				expect(await run(other, { type: "table.borders", preset: "all", border: thick })).toBe(true)

				const heavy = await lines(other)

				caretIn(other, "b2")
				expect(await run(other, { type: "table.borders", preset: "all", border: red })).toBe(true)
				expect(await drawn(other, heavy)).toBe(4)
				other.dispose()
			}
		})

		it("draw a border over one a neighbour hides, before they take it away", async () => {
			// As saved before: b1 with a bottom border, b2 with none on top.
			const line = '<w:tcBorders><w:bottom w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>'
			const { editor } = await pagedEditor(
				grid(
					[
						`<w:tr>${cell("a1")}${cell("b1", line)}${cell("c1")}</w:tr>`,
						`<w:tr>${cell("a2")}${cell("b2", '<w:tcBorders><w:top w:val="nil"/></w:tcBorders>')}${cell("c2")}</w:tr>`
					],
					""
				)
			)
			const before = await lines(editor)

			caretIn(editor, "b1")
			expect(await run(editor, { type: "table.borders", preset: "bottom" })).toBe(true)
			expect((await lines(editor)).length).toBe(before.length + 1)
			expect(await run(editor, { type: "table.borders", preset: "bottom" })).toBe(true)
			expect((await lines(editor)).length).toBe(before.length)
			editor.dispose()
		})

		it("take away a border drawn over the table's heavier one between the rows", async () => {
			const thin = '<w:tcBorders><w:bottom w:val="single" w:sz="4" w:space="0" w:color="FF0000"/></w:tcBorders>'
			const { editor } = await pagedEditor(
				grid([row(1), `<w:tr>${cell("a2")}${cell("b2", thin)}${cell("c2")}</w:tr>`, row(3)], "", 24)
			)
			const before = await lines(editor)

			expect(before.filter(line => line.includes("FF0000"))).toHaveLength(1)
			caretIn(editor, "b2")
			expect(await run(editor, { type: "table.borders", preset: "bottom", border: red })).toBe(true)
			expect((await lines(editor)).filter(line => line.includes("FF0000"))).toEqual([])
			editor.dispose()
		})

		it("take in a merged cell within the selection's extent, and leave one reaching beyond it", async () => {
			const title = `<w:tr>${cell("title", '<w:gridSpan w:val="3"/>')}</w:tr>`
			const start = `<w:tr>${cell("a2")}${cell("b2")}${cell("c2", '<w:vMerge w:val="restart"/>')}</w:tr>`
			const end = `<w:tr>${cell("a3")}${cell("b3")}${cell("", "<w:vMerge/>")}</w:tr>`
			const opened = await pagedEditor(grid([title, start, end], ""))
			const { editor } = opened

			editor.dispatch(
				editor.state.tr.setSelection(TextSelection.create(editor.state.doc, find(editor, "title"), find(editor, "b3") + 2))
			)
			expect(await run(editor, { type: "table.borders", preset: "none" })).toBe(true)
			expect(await lines(editor)).toEqual([])

			// The title above the whole row is not wider than it.
			select(editor, "a2", "c2")
			expect(await run(editor, { type: "table.borders", preset: "top" })).toBe(true)
			expect(await lines(editor)).toHaveLength(1)

			// Beside b3, the second row of the merge alone.
			caretIn(editor, "b3")
			expect(await run(editor, { type: "table.borders", preset: "right" })).toBe(true)
			expect(await lines(editor)).toHaveLength(2)

			// The title is wider than b2, whose top is not its own to draw.
			const firstRow = (xml: string): string => /<w:tr>.*?<\/w:tr>/s.exec(xml)?.[0] ?? ""
			const before = firstRow((await saved(opened)).xml)

			caretIn(editor, "b2")
			expect(await run(editor, { type: "table.borders", preset: "top", border: red })).toBe(true)
			expect(firstRow((await saved(opened)).xml)).toBe(before)
			editor.dispose()
		})

		it("are each cell's own where the table keeps its cells apart", async () => {
			const three = (tblPr: string, trPr = ""): string =>
				`${p("Before")}<w:tbl><w:tblPr>${tblPr}<w:tblW w:w="9000" w:type="dxa"/></w:tblPr><w:tblGrid>${'<w:gridCol w:w="3000"/>'.repeat(3)}</w:tblGrid>${[1, 2, 3].map(r => row(r).replace("<w:tr>", `<w:tr>${trPr}`)).join("")}</w:tbl>${p("After")}`
			const spacing = (width: number): string => `<w:tblCellSpacing w:w="${String(width)}" w:type="dxa"/>`
			const styled = {
				relationships: [{ id: "rIdS", type: "styles", target: "styles.xml" }],
				parts: [
					{
						name: "word/styles.xml",
						contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
						data: `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="table" w:styleId="Spaced"><w:name w:val="Spaced"/><w:tblPr>${spacing(60)}</w:tblPr></w:style></w:styles>`
					}
				]
			}
			const odt = async (model: string): Promise<Uint8Array> =>
				(
					await odtSource(
						odtBytes({
							automatic: `<style:style style:name="T" style:family="table"><style:table-properties style:width="6in"${model}/></style:style>`,
							body: `<text:p>Before</text:p><table:table table:name="T" table:style-name="T"><table:table-column table:number-columns-repeated="3"/>${[
								1, 2, 3
							]
								.map(
									r =>
										`<table:table-row>${["a", "b", "c"].map(column => `<table:table-cell office:value-type="string"><text:p>${column}${String(r)}</text:p></table:table-cell>`).join("")}</table:table-row>`
								)
								.join("")}</table:table><text:p>After</text:p>`
						})
					)
				).docx
			const pages: readonly [string, Parameters<typeof pagedEditor>, boolean][] = [
				["spaced", [buildDocx({ body: three(spacing(60)) })], false],
				["spaced by its rows", [buildDocx({ body: three("", `<w:trPr>${spacing(60)}</w:trPr>`) })], false],
				["spaced by its style", [buildDocx({ body: three('<w:tblStyle w:val="Spaced"/>'), ...styled })], false],
				["its rows not spaced", [buildDocx({ body: three(spacing(60), `<w:trPr>${spacing(0)}</w:trPr>`) })], true],
				["spaced by nothing", [buildDocx({ body: three(spacing(0)) })], true],
				["separate borders", [await odt(""), Infinity, "odt"], false],
				["collapsing borders", [await odt(' table:border-model="collapsing"'), Infinity, "odt"], true]
			]

			for (const [name, options, shared] of pages) {
				const { editor } = await pagedEditor(...options)
				const count = async (): Promise<number> => (await lines(editor)).length

				expect(await count(), name).toBe(0)

				caretIn(editor, "b1")
				expect(await run(editor, { type: "table.borders", preset: "bottom", border: red }), name).toBe(true)
				expect(await count(), name).toBe(1)

				// The cell below has none of its own to take away.
				caretIn(editor, "b2")
				await run(editor, { type: "table.borders", preset: "none" })
				expect(await count(), name).toBe(shared ? 0 : 1)

				// A border b2 hides on its own side does not count against b1's: the command takes b1's away.
				if (!shared) {
					caretIn(editor, "b1")
					expect(await run(editor, { type: "table.borders", preset: "bottom", border: red }), name).toBe(true)
					expect(await count(), name).toBe(0)
				}

				editor.dispose()
			}

			// Beside each other, cells with separate borders in an OpenDocument table still share one line.
			const { editor } = await pagedEditor(await odt(""), Infinity, "odt")

			caretIn(editor, "c1")
			expect(await run(editor, { type: "table.borders", preset: "left", border: thick })).toBe(true)
			caretIn(editor, "b1")
			expect(await run(editor, { type: "table.borders", preset: "right", border: red })).toBe(true)

			const drawnLines = await lines(editor)

			expect(drawnLines).toHaveLength(1)
			expect(drawnLines[0]).toContain("v ")
			caretIn(editor, "c1")
			expect(await run(editor, { type: "table.borders", preset: "left", border: red })).toBe(true)
			expect(await lines(editor)).toEqual([])
			editor.dispose()
		})

		it("come back when a tracked border is rejected", async () => {
			const opened = await pagedEditor(plain())
			const { editor, context } = opened
			const before = (await saved(opened)).xml

			context.identity.author = "Ann"
			context.review.tracking = true
			caretIn(editor, "b2")
			expect(await run(editor, { type: "table.borders", preset: "all", border: red })).toBe(true)
			// b2 and its four neighbours.
			expect((await saved(opened)).xml.match(/<w:tcPrChange /g)).toHaveLength(5)
			expect(await run(editor, { type: "review.rejectAll" })).toBe(true)
			context.review.tracking = false
			expect((await saved(opened)).xml).toBe(before)
			editor.dispose()
		})
	})

	it("finds the cell edge nearest a point on the pages", async () => {
		const opened = await pagedEditor(bytes())
		const { editor } = opened

		await settleAll(editor)

		const page = editor.page(0)
		const boxes: { x: number; y: number; width: number; height: number }[] = []

		for (let k = 0; k < (page?.graphicCount ?? 0); k++) {
			if (page?.graphicInts[k * GRAPHIC_INTS] !== PageGraphic.CELL) continue

			const f = k * GRAPHIC_FLOATS

			boxes.push({
				x: page.graphicFloats[f] ?? 0,
				y: page.graphicFloats[f + 1] ?? 0,
				width: page.graphicFloats[f + 2] ?? 0,
				height: page.graphicFloats[f + 3] ?? 0
			})
		}

		// a1, b1, a2, b2.
		expect(boxes).toHaveLength(4)

		const b1 = boxes[1] ?? { x: 0, y: 0, width: 0, height: 0 }
		const hit = editor.hitObject(0, b1.x + 3, b1.y + b1.height / 2, 1, kind => kind === "tableCell")
		const target = hit === undefined ? undefined : tableCellEdgeOf(editor, hit, 0)

		expect(target?.edge).toBe("left")
		const b2 = boxes[3] ?? b1

		// Just below b1 is b2's top; just below the table, within reach, b2's bottom.
		expect(editor.hitObject(0, b1.x + b1.width / 2, b1.y + b1.height + 1, 1, kind => kind === "tableCell")?.part).toBe("edge:top")
		expect(editor.hitObject(0, b2.x + b2.width / 2, b2.y + b2.height + 2, 1, kind => kind === "tableCell")?.part).toBe("edge:bottom")
		expect(editor.hitObject(0, b2.x + b2.width / 2, b2.y + b2.height + 20, 1, kind => kind === "tableCell")).toBeUndefined()
		// Other kinds' providers are not asked.
		expect(editor.hitObject(0, b1.x + 3, b1.y + b1.height / 2, 1, kind => kind === "drawing")).toBeUndefined()

		if (target === undefined) throw new Error("no target")

		editor.select(target.caret)
		expect(editor.state.doc.resolve(editor.state.selection.from).parent.textContent).toBe("b1")
		expect(
			await run(editor, { type: "table.cell.border", edge: target.edge, border: { style: "single", size: 12, color: "auto" } })
		).toBe(true)
		expect((await saved(opened)).xml).toContain('<w:tcBorders><w:right w:val="single" w:sz="12" w:space="0" w:color="auto"/>')
		editor.dispose()
	})

	it("sets row height, row breaking, cell margins, AutoFit, style options and text direction", async () => {
		const opened = await pagedEditor(bytes())
		const { editor } = opened

		caretIn(editor, "a2")
		expect(table(editor)?.rowHeightRule).toBe("auto")
		expect(table(editor)?.rowBreaks).toBe(true)
		expect(table(editor)?.styleOptions).toEqual({
			headerRow: true,
			totalRow: false,
			bandedRows: true,
			firstColumn: true,
			lastColumn: false,
			bandedColumns: false
		})
		// Cells with preferred widths (w:tcW in twips): no AutoFit mode describes the table.
		expect(table(editor)?.autoFit).toBeNull()
		expect(table(editor)?.cellMargins).toEqual({ top: 0, bottom: 0, left: 115, right: 115 })

		expect(await run(editor, { type: "table.row.height", twips: 900, rule: "exact" })).toBe(true)
		expect(await run(editor, { type: "table.row.allowBreak", allow: false })).toBe(true)
		expect(await run(editor, { type: "table.cellMargins", top: 40, bottom: 40, left: 200, right: 100 })).toBe(true)
		expect(await run(editor, { type: "table.styleOption", option: "bandedColumns", on: true })).toBe(true)
		expect(await run(editor, { type: "table.styleOption", option: "headerRow", on: false })).toBe(true)
		expect(await run(editor, { type: "table.cell.textDirection", direction: "btLr" })).toBe(true)
		expect(await run(editor, { type: "table.autoFit", mode: "fixed" })).toBe(true)

		const snapshot = table(editor)

		expect(snapshot?.rowHeight).toBe(900)
		expect(snapshot?.rowHeightRule).toBe("exact")
		expect(snapshot?.rowBreaks).toBe(false)
		expect(snapshot?.cellMargins).toEqual({ top: 40, bottom: 40, left: 200, right: 100 })
		expect(snapshot?.styleOptions.headerRow).toBe(false)
		expect(snapshot?.styleOptions.bandedColumns).toBe(true)
		expect(snapshot?.textDirection).toBe("btLr")
		expect(snapshot?.autoFit).toBe("fixed")

		const first = await saved(opened)
		const out = first.bytes
		let xml = first.xml

		expect(xml).toContain('<w:trPr><w:cantSplit/><w:trHeight w:val="900" w:hRule="exact"/></w:trPr>')
		expect(xml).toContain(
			'<w:tblLayout w:type="fixed"/><w:tblCellMar><w:top w:w="40" w:type="dxa"/><w:left w:w="200" w:type="dxa"/><w:bottom w:w="40" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tblCellMar>'
		)
		expect(xml).toContain(
			'<w:tblLook w:val="0080" w:firstRow="0" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="0"/>'
		)
		expect(xml).toContain('<w:textDirection w:val="btLr"/>')

		// Reopened, the Table tab reads them back.
		const reopened = await pagedEditor(out)

		caretIn(reopened.editor, "a2")
		expect(table(reopened.editor)).toMatchObject({
			rowHeight: 900,
			rowHeightRule: "exact",
			rowBreaks: false,
			textDirection: "btLr",
			autoFit: "fixed",
			cellMargins: { top: 40, bottom: 40, left: 200, right: 100 }
		})
		reopened.editor.dispose()

		// AutoFit to the window: 100% wide; to contents: no preferred widths at all.
		expect(await run(editor, { type: "table.autoFit", mode: "window" })).toBe(true)
		expect(table(editor)?.autoFit).toBe("window")
		xml = (await saved(opened)).xml
		expect(xml).toContain('<w:tblW w:w="5000" w:type="pct"/>')
		expect(xml).toContain('<w:tblLayout w:type="autofit"/>')
		expect(await run(editor, { type: "table.autoFit", mode: "contents" })).toBe(true)
		expect(table(editor)?.autoFit).toBe("contents")
		xml = (await saved(opened)).xml
		expect(xml).toContain('<w:tblW w:w="0" w:type="auto"/>')
		expect(xml.match(/<w:tcW [^>]*\/>/g)).toEqual(Array.from({ length: 4 }, () => '<w:tcW w:w="0" w:type="auto"/>'))
		expect(await run(editor, { type: "table.row.height", twips: 0, rule: "auto" })).toBe(true)
		expect((await saved(opened)).xml).not.toContain("w:trHeight")
		editor.dispose()
	})

	it("records the properties before a tracked edit, and rejecting it brings them back", async () => {
		const opened = await pagedEditor(bytes())
		const { editor, context } = opened

		context.identity.author = "Ann"
		context.review.tracking = true
		caretIn(editor, "a1")
		expect(await run(editor, { type: "table.borders", preset: "all" })).toBe(true)
		expect(await run(editor, { type: "table.row.height", twips: 600, rule: "atLeast" })).toBe(true)
		expect(await run(editor, { type: "table.styleOption", option: "totalRow", on: true })).toBe(true)

		const { xml } = await saved(opened)

		expect(xml).toMatch(
			/<w:tcPrChange [^>]*w:author="Ann"[^>]*><w:tcPr><w:tcW w:w="3000" w:type="dxa"\/><w:tcBorders><w:tl2br [^>]*\/><\/w:tcBorders><\/w:tcPr><\/w:tcPrChange>/
		)
		expect(xml).toMatch(/<w:trHeight w:val="600"\/><w:trPrChange [^>]*><w:trPr\/><\/w:trPrChange>/)
		expect(xml).toMatch(
			/<w:tblPrChange [^>]*><w:tblPr><w:tblStyle w:val="TableGrid"\/><w:tblW w:w="0" w:type="auto"\/><w:tblLook w:val="04A0"/
		)

		expect(await run(editor, { type: "review.rejectAll" })).toBe(true)
		context.review.tracking = false

		const after = (await saved(opened)).xml

		expect(after).not.toContain("w:trHeight")
		expect(after).not.toContain("Change ")
		expect(after).toContain('<w:tcBorders><w:tl2br w:val="single" w:sz="4" w:space="0" w:color="auto"/></w:tcBorders>')
		expect(after).toContain('w:lastRow="0"')
		editor.dispose()
	})

	it("fits a new table into the page and the columns as they are set up now", async () => {
		const grid = async (commands: readonly DocxEditorCommand[], text: string): Promise<unknown> => {
			const { editor } = await pagedEditor(buildDocx({ body: p("One") + p("Two") }))

			caretIn(editor, "Two")

			for (const command of commands) {
				expect(await run(editor, command)).toBe(true)
				await settleAll(editor)
			}

			caretIn(editor, text)
			expect(await run(editor, { type: "table.insert", rows: 1, cols: 2 })).toBe(true)

			let found: unknown

			editor.state.doc.descendants(node => {
				if (node.type === nodes.table) found = node.attrs["grid"]

				return found === undefined
			})

			return found
		}
		const letter: DocxEditorCommand = {
			type: "page.setup",
			size: { width: 12240, height: 15840 },
			margins: { left: 1440, right: 1440 }
		}
		const columns: DocxEditorCommand = { type: "page.setup", columns: { count: 2, space: 720 } }
		const split: DocxEditorCommand = { type: "insert.sectionBreak", kind: "nextPage" }

		// The file gives no page size.
		expect(await grid([], "Two")).toEqual([4680, 4680])
		expect(await grid([columns], "Two")).toEqual([2160, 2160])
		expect(await grid([letter], "Two")).toEqual([4680, 4680])
		expect(await grid([letter, columns], "Two")).toEqual([2160, 2160])
		expect(await grid([letter, { type: "page.setup", orientation: "landscape" }], "Two")).toEqual([6480, 6480])
		// The columns are the second section's.
		expect(await grid([letter, split, columns], "Two")).toEqual([2160, 2160])
		expect(await grid([letter, split, columns], "One")).toEqual([4680, 4680])
	})

	it("fits a new table into the text of its header as the pages are set up now", async () => {
		const references = (header: string): string =>
			`<w:headerReference w:type="default" r:id="${header}"/><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>`
		const { editor } = await pagedEditor(
			buildDocx({
				body: `<w:p><w:pPr><w:sectPr>${references("rId1st")}</w:sectPr></w:pPr><w:r><w:t>One</w:t></w:r></w:p>${p("Two")}<w:sectPr>${references("rId2nd")}</w:sectPr>`,
				headers: { rId1st: p("First header"), rId2nd: p("Second header") }
			})
		)
		const grid = async (): Promise<unknown> => {
			expect(await run(editor, { type: "table.insert", rows: 1, cols: 2 })).toBe(true)

			let found: unknown

			editor.session.state.doc.descendants(node => {
				if (node.type === nodes.table) found = node.attrs["grid"]

				return found === undefined
			})

			return found
		}

		// The first section is on its side, in two columns, which its header lies across.
		caretIn(editor, "One")
		expect(await run(editor, { type: "page.setup", orientation: "landscape" })).toBe(true)
		expect(await run(editor, { type: "page.setup", columns: { count: 2, space: 720 } })).toBe(true)
		await settleAll(editor)

		expect(editHeader(editor, "header", 0)).toBe(true)
		expect(await grid()).toEqual([6480, 6480])

		// The body's caret is in the first section still.
		await settleAll(editor)
		expect(editHeader(editor, "header", 1)).toBe(true)
		expect(await grid()).toEqual([4680, 4680])
		editor.dispose()
	})
})
