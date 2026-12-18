import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { DrawingsSelection, drawingsSelection } from "../core/docx/objects/group"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const nodes = docxSchema.nodes

function docx(body: string): Uint8Array {
	return buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>'
	})
}

// A floating rectangle (wps) `x` EMUs from its column, filled red.
function shape(id: number, x: number): string {
	return (
		`<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="${String(251658240 + id)}" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">` +
		`<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>${String(x)}</wp:posOffset></wp:positionH>` +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="914400" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>' +
		`<wp:docPr id="${String(id)}" name="Rectangle ${String(id)}"/><wp:cNvGraphicFramePr/>` +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/>' +
		'<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>' +
		'<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></wps:spPr>' +
		"<wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>"
	)
}

// A floating text box (wps with a story) `x` EMUs from its column.
function textBox(id: number, x: number, text: string): string {
	return shape(id, x).replace(
		"<wps:bodyPr/>",
		`<wps:txbx><w:txbxContent><w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/>`
	)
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
		xml: decoder.decode(await reopened.pkg.opc.read("word/document.xml")),
		drawings: reopened.model.drawings.filter((drawing): drawing is DrawingInfo => drawing !== undefined)
	}
}

function drawingPositions(doc: Node): number[] {
	const out: number[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.drawing) out.push(pos)

		return !node.isLeaf
	})

	return out
}

function selectAll(editor: PagedEditor): void {
	const doc = editor.session.state.doc
	const selection = drawingsSelection(doc, drawingPositions(doc))

	if (selection === undefined) throw new Error("no drawings")

	editor.dispatch(editor.session.state.tr.setSelection(selection))
}

describe("docx grouping drawings", () => {
	it("selects several drawings with shift and a press, and takes one out again", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 0)}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened
		const [first, second] = drawingPositions(editor.session.state.doc) as [number, number]

		editor.select({ pos: first, affinity: 1, page: 0, line: 0, atom: true })
		editor.select({ pos: second, affinity: 1, page: 0, line: 0, atom: true }, true)
		expect(editor.session.state.selection).toBeInstanceOf(DrawingsSelection)
		expect(editor.snapshot().context.drawings).toEqual([first, second])
		expect(editor.snapshot().context.drawing).toBeNull()
		expect(editor.canExecute("drawing.group")).toBe(true)

		editor.select({ pos: first, affinity: 1, page: 0, line: 0, atom: true }, true)
		expect(editor.session.state.selection).toBeInstanceOf(NodeSelection)
		expect(editor.session.state.selection.from).toBe(second)
		expect(editor.canExecute("drawing.group")).toBe(false)
	})

	it("groups source and new shapes into one wpg group where they were, saves it as Word writes one, and ungroups it", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 0)}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>` + p("More")))
		const { editor } = opened

		// A new shape beside them.
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 4)))
		expect(await run(editor, { type: "shape.insert", preset: "ellipse" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(3)

		const before = await saved(editor, opened)

		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(1)
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "group", wrap: "inFront" })
		expect(editor.canExecute("drawing.ungroup")).toBe(true)

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ graphic: "group", placement: "anchor" })
		expect(after.xml).toContain("<wpg:wgp ")
		expect(after.xml.match(/<wps:wsp[ >]/g)).toHaveLength(3)
		// The source shapes keep their fill and the members are placed in the group's space.
		expect(after.xml.match(/<a:srgbClr val="FF0000"\/>/g)).toHaveLength(2)
		expect(after.xml).toMatch(/<a:chOff x="0" y="0"\/><a:chExt cx="\d+" cy="\d+"\/>/)
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))

		// Back into its members, where the group showed them.
		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(3)
		expect(editor.session.state.selection).toBeInstanceOf(DrawingsSelection)

		const ungrouped = await saved(editor, opened)

		expect(ungrouped.drawings).toHaveLength(3)
		expect(ungrouped.xml).not.toContain("wpg:wgp")
		expect(ungrouped.drawings.map(drawing => [drawing.width, drawing.height]).sort()).toEqual(
			before.drawings.map(drawing => [drawing.width, drawing.height]).sort()
		)

		// Undo takes the ungrouping and the grouping back.
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(1)
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(3)
	})

	it("groups a source text box with its story, edited, and lays out what it saves", async () => {
		const opened = await pagedEditor(docx(`<w:p>${textBox(1, 0, "Inside")}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened

		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(1)
		expect(after.xml.match(/<w:t>Inside<\/w:t>/g)).toHaveLength(1)
		expect(after.xml).toContain("<wps:txbx>")
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
	})

	it("resizes a group as one, its members scaled with it", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 0)}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened

		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const group = editor.snapshot().context.drawing

		expect(group?.resizable).toBe(true)
		expect(await run(editor, { type: "drawing.resize", cx: Math.round((group?.cx ?? 0) / 2), cy: group?.cy ?? 0 })).toBe(true)

		const after = await saved(editor, opened)

		expect(after.drawings[0]?.width).toBe(Math.round((group?.cx ?? 0) / 2))
		expect(after.xml).toContain(`<a:chExt cx="${String(group?.cx)}"`)

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const ungrouped = await saved(editor, opened)

		expect(ungrouped.drawings.map(drawing => drawing.width)).toEqual([457200, 457200])
	})

	it("refuses inline drawings, a single drawing, and deletes all of the drawings selected", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 0)}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened
		const [first] = drawingPositions(editor.session.state.doc) as [number]

		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, first)))
		expect(editor.canExecute("drawing.group")).toBe(false)
		expect(await run(editor, { type: "drawing.wrap", mode: "inline" })).toBe(true)
		selectAll(editor)
		expect(editor.canExecute("drawing.group")).toBe(false)
		expect(editor.canExecute("drawing.delete")).toBe(true)
		expect(await run(editor, { type: "drawing.delete" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(0)
		expect(editor.session.state.doc.textContent).toBe("Text")
	})
})
