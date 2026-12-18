import type { Node } from "prosemirror-model"
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { sampleChartCells } from "@filen/office/core/presentation"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { openXlsx } from "@filen/office/core/xlsx"
import { bytesSource } from "@filen/office/core/opc"
import { mediaInUse } from "../core/docx/objects/edit"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const cells = sampleChartCells({ categories: ["Q1", "Q2", "Q3", "Q4"], series: ["North", "South", "East"] })

function docx(body: string): Uint8Array {
	return buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>'
	})
}

function caret(editor: PagedEditor, pos: number): void {
	editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, pos)))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	const result = await editor.execute(command)

	await settleAll(editor)

	return result
}

async function saved(editor: PagedEditor, opened: Awaited<ReturnType<typeof pagedEditor>>) {
	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })
	const bytes = result.bytes as Uint8Array
	const reopened = await openBytes(bytes)

	return {
		bytes,
		reopened,
		xml: decoder.decode(await reopened.pkg.opc.read("word/document.xml")),
		drawings: reopened.model.drawings.filter((drawing): drawing is DrawingInfo => drawing !== undefined)
	}
}

function chartCount(editor: PagedEditor): number {
	let count = 0

	editor.session.state.doc.descendants(node => {
		if (node.type === docxSchema.nodes.drawing) count++

		return !node.isLeaf
	})

	return count
}

describe("docx chart insertion", () => {
	it("inserts a chart inline over its data with an embedded workbook, as Word writes one, and lays out what it saves", async () => {
		const opened = await pagedEditor(docx(p("One") + p("Two")))
		const { editor } = opened

		caret(editor, 2)
		expect(editor.canExecute("chart.insert")).toBe(true)
		expect(await run(editor, { type: "chart.insert", chart: "column", cells })).toBe(true)
		expect(chartCount(editor)).toBe(1)
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "chart", wrap: "inline", cx: 5486400, cy: 3200400 })
		expect(editor.snapshot().enabled["drawing.resize"]).toBe(true)
		expect(editor.snapshot().enabled["drawing.wrap"]).toBe(true)
		expect(editor.snapshot().enabled["drawing.rotate"]).toBe(false)
		expect(editor.snapshot().enabled["drawing.fill"]).toBe(false)

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ placement: "inline", graphic: "chart", width: 5486400, height: 3200400 })

		const chartPart = after.reopened.model.chartPart(after.drawings[0] as DrawingInfo)

		expect(chartPart).toBe("word/charts/chart1.xml")
		expect(after.reopened.pkg.contentTypes.typeOf("word/charts/chart1.xml")).toBe(
			"application/vnd.openxmlformats-officedocument.drawingml.chart+xml"
		)

		const chart = decoder.decode(await after.reopened.pkg.opc.read("word/charts/chart1.xml"))

		expect(chart).toContain("<c:barChart>")
		expect(chart).toContain("<c:f>Sheet1!$B$1</c:f>")
		expect(chart).toContain("<c:v>North</c:v>")
		expect(chart).toContain('<c:externalData r:id="rId1">')

		const rels = await after.reopened.pkg.relationships("word/charts/chart1.xml")
		const workbookPart = rels.byId("rId1")?.partName

		expect(workbookPart).toBe("word/embeddings/Microsoft_Excel_Worksheet.xlsx")

		const workbook = await openXlsx(bytesSource(await after.reopened.pkg.opc.read(workbookPart as string)))

		expect(workbook.ok && workbook.workbook.sheets.map(sheet => sheet.name)).toEqual(["Sheet1"])
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))

		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(chartCount(editor)).toBe(0)
		expect((await saved(editor, opened)).drawings).toHaveLength(0)
	})

	it("keeps the chart's parts in use while an undo can bring it back", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "chart.insert", chart: "pie", cells })).toBe(true)

		const used = mediaInUse(editor.sessions.map(session => session.state))

		expect(used.size).toBe(2)
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(mediaInUse(editor.sessions.map(session => session.state))).toEqual(used)
	})

	it("gives every chart frame parts of its own", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "chart.insert", chart: "line", grouping: "stacked", cells })).toBe(true)
		caret(editor, 1)
		expect(
			await run(editor, {
				type: "chart.insert",
				chart: "scatter",
				cells: [
					["x", "y"],
					[1, 2],
					[2, 3]
				]
			})
		).toBe(true)

		const after = await saved(editor, opened)
		const parts = after.drawings.map(drawing => after.reopened.model.chartPart(drawing)).sort()

		expect(parts).toEqual(["word/charts/chart1.xml", "word/charts/chart2.xml"])
		expect(decoder.decode(await after.reopened.pkg.opc.read("word/charts/chart1.xml"))).toMatch(/<c:(lineChart|scatterChart)>/)
		expect(await after.reopened.pkg.relationships("word/charts/chart2.xml")).toBeDefined()
	})

	it("gives each copy of one chart frame parts of its own", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "chart.insert", chart: "column", cells })).toBe(true)

		const frame = editor.session.state.doc.nodeAt(1)

		expect(frame?.type).toBe(docxSchema.nodes.drawing)
		editor.dispatch(editor.session.state.tr.insert(editor.session.state.doc.content.size - 1, frame as Node))
		await settleAll(editor)
		expect(chartCount(editor)).toBe(2)

		const after = await saved(editor, opened)
		const parts = after.drawings.map(drawing => after.reopened.model.chartPart(drawing)).sort()

		expect(parts).toEqual(["word/charts/chart1.xml", "word/charts/chart2.xml"])

		const workbooks = await Promise.all(
			parts.map(async part => (await after.reopened.pkg.relationships(part as string)).byId("rId1")?.partName)
		)

		expect(new Set(workbooks).size).toBe(2)
		expect(new Set(after.drawings.map(drawing => drawing.docPrId)).size).toBe(2)
	})

	it("inserts a chart into a header, related from the header's part", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "header.edit" })).toBe(true)
		expect(editor.session.story.story.kind).toBe("header")
		expect(editor.canExecute("chart.insert")).toBe(true)
		expect(await run(editor, { type: "chart.insert", chart: "bar", cells })).toBe(true)
		expect(chartCount(editor)).toBe(1)

		const after = await saved(editor, opened)
		const rels = await after.reopened.pkg.relationships("word/header1.xml")
		const chartPart = rels.all.find(rel => rel.partName?.startsWith("word/charts/") === true)?.partName

		expect(chartPart).toBe("word/charts/chart1.xml")
		expect(decoder.decode(await after.reopened.pkg.opc.read("word/header1.xml"))).toContain("<c:chart ")
		expect((await after.reopened.pkg.relationships(chartPart as string)).byId("rId1")?.partName).toMatch(/^word\/embeddings\//)
	})

	it("leaves a new chart out of content put into a text box", async () => {
		const opened = await pagedEditor(docx(p("One")))

		caret(opened.editor, 1)
		expect(await run(opened.editor, { type: "textBox.insert", text: "Box" })).toBe(true)

		const { editor } = await pagedEditor((await saved(opened.editor, opened)).bytes)

		caret(editor, 1)
		expect(await run(editor, { type: "chart.insert", chart: "column", cells })).toBe(true)

		let frame: Node | undefined

		editor.session.state.doc.descendants(node => {
			if (node.type === docxSchema.nodes.drawing && (node.attrs["overrides"] as { chart?: unknown } | null)?.chart !== undefined)
				frame = node

			return frame === undefined && !node.isLeaf
		})

		const box = editor.edits.model.stories.find(story => story?.kind === "textbox")

		expect(frame).toBeDefined()
		expect(editor.enterStory(box?.index ?? -1, 0)).toBe(true)
		editor.dispatch(editor.session.state.tr.insert(1, frame as Node))
		await settleAll(editor)
		expect(chartCount(editor)).toBe(0)
	})

	it("inserts no chart inside a text box", async () => {
		const opened = await pagedEditor(docx(p("One")))

		caret(opened.editor, 1)
		expect(await run(opened.editor, { type: "textBox.insert", text: "Box" })).toBe(true)

		const { editor } = await pagedEditor((await saved(opened.editor, opened)).bytes)
		const box = editor.edits.model.stories.find(story => story?.kind === "textbox")

		expect(editor.enterStory(box?.index ?? -1, 0)).toBe(true)
		expect(editor.session.readOnly).toBe(false)
		expect(editor.canExecute("chart.insert")).toBe(false)
		expect(await run(editor, { type: "chart.insert", chart: "column", cells })).toBe(false)
	})
})
