import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { SMARTART_LAYOUTS } from "@filen/office/core/smartart"
import { DocxDrawings } from "../core/docx/drawing"
import { newDiagramParts, smartArtSampleOutline } from "../core/docx/objects/smartart"
import { SMARTART_PREVIEW_BOX } from "../core/smartart/gallery/index"
import { mediaInUse } from "../core/docx/objects/edit"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const LAYOUT = (SMARTART_LAYOUTS[0] as { uniqueId: string }).uniqueId
const OUTLINE = "Plan\n\tScope\nBuild\nShip"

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

function drawingAt(editor: PagedEditor): number {
	let at = -1

	editor.session.state.doc.descendants((node, pos) => {
		if (node.type === docxSchema.nodes.drawing && at < 0) at = pos

		return !node.isLeaf
	})

	return at
}

describe("docx SmartArt insertion", () => {
	it("inserts a SmartArt graphic of a gallery layout with its five parts, as Word writes one, and lays out what it saves", async () => {
		const opened = await pagedEditor(docx(p("One") + p("Two")))
		const { editor } = opened

		caret(editor, 2)
		expect(editor.canExecute("smartArt.insert")).toBe(true)
		expect(await run(editor, { type: "smartArt.insert", layout: LAYOUT, text: OUTLINE })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "diagram", wrap: "inline", text: OUTLINE })
		expect(editor.snapshot().enabled["drawing.text"]).toBe(true)
		expect(editor.snapshot().enabled["drawing.rotate"]).toBe(false)

		// Laid out before any save, the graphic is drawn from the parts the editor holds.
		const pending = editor.edits.model.drawings.find(drawing => drawing?.graphic === "smartArt")

		expect(pending).toBeDefined()

		const drawn = await (await DocxDrawings.open(editor.edits.model)).drawing(pending as DrawingInfo)

		expect(drawn.kind).toBe("drawing")

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ placement: "inline", graphic: "smartArt" })
		expect(after.xml).toContain("<dgm:relIds")

		const types = after.reopened.pkg.contentTypes

		expect(types.typeOf("word/diagrams/data1.xml")).toBe("application/vnd.openxmlformats-officedocument.drawingml.diagramData+xml")
		expect(types.typeOf("word/diagrams/layout1.xml")).toBe("application/vnd.openxmlformats-officedocument.drawingml.diagramLayout+xml")
		expect(types.typeOf("word/diagrams/quickStyle1.xml")).toBe(
			"application/vnd.openxmlformats-officedocument.drawingml.diagramStyle+xml"
		)
		expect(types.typeOf("word/diagrams/colors1.xml")).toBe("application/vnd.openxmlformats-officedocument.drawingml.diagramColors+xml")
		expect(types.typeOf("word/diagrams/drawing1.xml")).toBe("application/vnd.ms-office.drawingml.diagramDrawing+xml")

		const data = decoder.decode(await after.reopened.pkg.opc.read("word/diagrams/data1.xml"))

		for (const text of ["Plan", "Scope", "Build", "Ship"]) expect(data).toContain(`<a:t>${text}</a:t>`)
		expect(data).not.toContain("filenMedia")
		// The data names the drawing by a relationship of the document part.
		expect(await after.reopened.model.smartArtDrawingPart(after.drawings[0] as DrawingInfo)).toBe("word/diagrams/drawing1.xml")
		expect(decoder.decode(await after.reopened.pkg.opc.read("word/diagrams/drawing1.xml"))).toContain("<dsp:sp ")

		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))

		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(drawingAt(editor)).toBe(-1)
		expect((await saved(editor, opened)).drawings).toHaveLength(0)
	})

	it("lays the graphic out again when its outline or its size changes, keeping the old parts while an undo can bring them back", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "smartArt.insert", layout: LAYOUT, text: "A\nB" })).toBe(true)

		const first = mediaInUse(editor.sessions.map(session => session.state))

		expect(first.size).toBe(5)
		expect(await run(editor, { type: "drawing.text", text: "A\nB\nC" })).toBe(true)
		expect(editor.snapshot().context.drawing?.text).toBe("A\nB\nC")
		expect(mediaInUse(editor.sessions.map(session => session.state)).size).toBe(10)

		const cx = editor.snapshot().context.drawing?.cx ?? 0

		expect(await run(editor, { type: "drawing.resize", cx: Math.round(cx / 2), cy: 1600200 })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ cx: Math.round(cx / 2), cy: 1600200 })

		const after = await saved(editor, opened)
		const data = decoder.decode(await after.reopened.pkg.opc.read("word/diagrams/data1.xml"))

		expect(data).toContain("<a:t>C</a:t>")
		expect(after.drawings[0]).toMatchObject({ width: Math.round(cx / 2), height: 1600200 })
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
	})

	it("gives every copy of a graphic parts of its own", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "smartArt.insert", layout: LAYOUT, text: "A" })).toBe(true)

		const pos = drawingAt(editor)
		const state = editor.session.state
		const node = state.doc.nodeAt(pos)

		expect(node).not.toBeNull()
		editor.dispatch(state.tr.insert(state.doc.content.size - 1, node as NonNullable<typeof node>))
		await settleAll(editor)

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(2)

		const parts = await Promise.all(after.drawings.map(drawing => after.reopened.model.smartArtDrawingPart(drawing)))

		expect(new Set(parts).size).toBe(2)
		expect(new Set(after.drawings.map(drawing => drawing.docPr >= 0 && drawing.diagram?.data)).size).toBe(2)
	})

	it("refuses an unknown layout and a place outside a paragraph", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "smartArt.insert", layout: "urn:unknown", text: "A" } as DocxEditorCommand)).toBe(false)

		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, 0)))
		expect(editor.canExecute("smartArt.insert")).toBe(false)
	})
})

describe("docx SmartArt without a theme part, and the gallery's previews", () => {
	it("draws a document without a theme part in the default Office theme's colours, as Word does", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const drawings = await DocxDrawings.open(opened.editor.edits.model)

		expect(opened.editor.edits.model.package.part("theme")).toBeUndefined()
		expect(drawings.theme.scheme("accent1")).toBe("4472C4")
		expect(drawings.theme.scheme("tx1")).toBe("000000")
		expect(drawings.theme.scheme("bg1")).toBe("FFFFFF")
	})

	it("lays every gallery layout out over its sample text as an insert would, for its preview", () => {
		for (const layout of SMARTART_LAYOUTS) {
			const outline = smartArtSampleOutline(layout.uniqueId)

			expect(outline, layout.uniqueId).toBeDefined()
			expect(
				newDiagramParts(layout.uniqueId, outline ?? "", SMARTART_PREVIEW_BOX.w, SMARTART_PREVIEW_BOX.h),
				layout.uniqueId
			).toBeDefined()
		}
	})

	it("writes a sample outline a tab a level down, a node per line", () => {
		const layout = SMARTART_LAYOUTS.find(entry => entry.sample.some(node => node.level > 1))

		expect(layout).toBeDefined()

		const outline = smartArtSampleOutline(layout?.uniqueId ?? "") ?? ""

		expect(outline.split("\n")).toEqual(layout?.sample.map(node => `${"\t".repeat(node.level - 1)}${node.text}`))
	})
})
