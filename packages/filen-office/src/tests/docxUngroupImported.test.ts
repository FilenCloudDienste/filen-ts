import type { Node } from "prosemirror-model"
import { NodeSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { DrawingsSelection, drawingsSelection } from "../core/docx/objects/group"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Ungrouping a group of the source (wpg:wgp): each member a drawing of its own where the group showed it, its transform
// composed with the group's, undone whole, saved as Word writes drawings and laid out as saved.

const decoder = new TextDecoder()
const DRAWINGML = "http://schemas.openxmlformats.org/drawingml/2006/main"
const nodes = docxSchema.nodes

function docx(body: string): Uint8Array {
	return buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>'
	})
}

function member(id: number, x: number, color: string): string {
	return (
		`<wps:wsp><wps:cNvPr id="${String(id)}" name="Box ${String(id)}"/><wps:cNvSpPr/>` +
		`<wps:spPr><a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>` +
		`<a:solidFill><a:srgbClr val="${color}"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp>`
	)
}

const MEMBERS = member(11, 0, "FF0000") + member(12, 914400, "00FF00")

// A floating group of `members` 1828800 × 457200 EMUs at the column's start; `xfrm` its a:xfrm attributes.
function group(members: string, xfrm = "", locks = "", wrap = "anchor"): string {
	const space = '<a:off x="0" y="0"/><a:ext cx="1828800" cy="457200"/><a:chOff x="0" y="0"/><a:chExt cx="1828800" cy="457200"/>'
	const graphic =
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp>' +
		`<wpg:cNvGrpSpPr>${locks}</wpg:cNvGrpSpPr><wpg:grpSpPr><a:xfrm${xfrm}>${space}</a:xfrm></wpg:grpSpPr>${members}</wpg:wgp></a:graphicData></a:graphic>`

	if (wrap === "inline")
		return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="1828800" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="1" name="Group 1"/><wp:cNvGraphicFramePr/>${graphic}</wp:inline></w:drawing></w:r>`

	return (
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="1828800" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>' +
		`<wp:docPr id="1" name="Group 1"/><wp:cNvGraphicFramePr/>${graphic}</wp:anchor></w:drawing></w:r>`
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

function select(editor: PagedEditor, positions: readonly number[]): void {
	const selection = drawingsSelection(editor.session.state.doc, positions)

	if (selection === undefined) throw new Error("no drawings")

	editor.dispatch(editor.session.state.tr.setSelection(selection))
}

async function opened(body: string) {
	const result = await pagedEditor(docx(`<w:p>${body}<w:r><w:t>Text</w:t></w:r></w:p>`))

	select(result.editor, drawingPositions(result.editor.session.state.doc))

	return result
}

describe("docx ungrouping a group of the source", () => {
	it("makes each member a drawing of its own where the group showed it, lays out what it saves, and undoes whole", async () => {
		const open = await opened(group(MEMBERS))
		const { editor } = open
		const before = await saved(editor, open)

		expect(editor.canExecute("drawing.ungroup")).toBe(true)
		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(2)
		expect(editor.session.state.selection).toBeInstanceOf(DrawingsSelection)

		const after = await saved(editor, open)

		expect(after.xml).not.toContain("wpg:")
		expect(after.drawings.map(drawing => [drawing.graphic, drawing.width, drawing.anchor?.horizontal?.offset])).toEqual([
			["shape", 914400, 0],
			["shape", 914400, 914400]
		])
		// Each keeps its own markup: its fill, and its name on wp:docPr.
		expect(after.xml).toContain('<a:srgbClr val="FF0000"/>')
		expect(after.xml).toContain('<a:srgbClr val="00FF00"/>')
		expect(after.xml).toContain('name="Box 12"')
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))

		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(drawingPositions(editor.session.state.doc)).toHaveLength(1)
		expect((await saved(editor, open)).xml).toBe(before.xml)
	})

	it("composes a turned, mirrored group's transform into each member", async () => {
		const open = await opened(group(MEMBERS, ' rot="5400000" flipH="1"'))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const after = await saved(editor, open)
		const first = after.drawings[0]

		// The red box's middle (457200, 228600) mirrored about the group's (914400, 228600), then turned a quarter about it.
		expect(after.xml).toContain('<a:xfrm rot="5400000" flipH="1"><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm>')
		expect([first?.anchor?.horizontal?.offset, first?.anchor?.vertical?.offset]).toEqual([457200, 457200])
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
	})

	it("takes a nested group out as a group of its own, which comes apart again and groups again", async () => {
		const nested =
			'<wpg:grpSp><wpg:cNvPr id="20" name="Inner"/><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="914400" y="0"/><a:ext cx="914400" cy="457200"/>' +
			'<a:chOff x="0" y="0"/><a:chExt cx="1828800" cy="914400"/></a:xfrm></wpg:grpSpPr>' +
			member(21, 0, "0000FF").replace('cy="457200"', 'cy="914400"').replace('cx="914400"', 'cx="1828800"') +
			"</wpg:grpSp>"
		const open = await opened(group(member(11, 0, "FF0000") + nested))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const [, inner] = drawingPositions(editor.session.state.doc) as [number, number]

		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, inner)))
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "group" })

		const taken = await saved(editor, open)

		// The inner group is a wpg:wgp of its own, its child space kept.
		expect(taken.xml.match(/<wpg:wgp[ >]/g)).toHaveLength(1)
		expect(taken.xml).toContain('<a:chOff x="0" y="0"/><a:chExt cx="1828800" cy="914400"/>')
		expect(taken.drawings.map(drawing => drawing.graphic)).toEqual(["shape", "group"])

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const apart = await saved(editor, open)

		expect(apart.xml).not.toContain("wpg:")
		// The blue box fills the inner group: 914400 × 457200 at 914400.
		expect(apart.drawings.map(drawing => [drawing.width, drawing.height, drawing.anchor?.horizontal?.offset])).toEqual([
			[914400, 457200, 0],
			[914400, 457200, 914400]
		])

		select(editor, drawingPositions(editor.session.state.doc))
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const regrouped = await saved(editor, open)

		expect(regrouped.drawings).toHaveLength(1)
		expect(regrouped.xml.match(/<wps:wsp[ >]/g)).toHaveLength(2)
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(regrouped.bytes))
	})

	it("carries a member's hidden flag, title and hyperlink onto its own wp:docPr", async () => {
		// Its hyperlink's prefix is declared on an ancestor the written wp:docPr is not inside.
		const hidden = member(11, 0, "FF0000").replace(
			'<wps:wsp><wps:cNvPr id="11" name="Box 11"/>',
			`<wps:wsp xmlns:d="${DRAWINGML}"><wps:cNvPr id="11" name="Box 11" title="Red &amp; boxed" hidden="1"><d:hlinkClick r:id="rId1"/></wps:cNvPr>`
		)
		const open = await opened(group(hidden + member(12, 914400, "00FF00")))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const after = await saved(editor, open)

		expect(after.drawings.map(drawing => drawing.hidden)).toEqual([true, false])
		expect(after.xml).toContain(
			`<wp:docPr id="2" name="Box 11" hidden="1" title="Red &amp; boxed"><d:hlinkClick xmlns:d="${DRAWINGML}" r:id="rId1"/></wp:docPr>`
		)
		expect(after.xml).toMatch(/<wp:docPr id="\d+" name="Box 12"\/>/)
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
	})

	it("carries a member's decorative flag onto its own wp:docPr, not its creationId, and drops it once described", async () => {
		const extensions = (id: number): string =>
			`<d:extLst xmlns:d="${DRAWINGML}">` +
			`<d:ext uri="{FF2B5EF4-FFF2-40B4-BE49-F238E27FC236}"><a16:creationId xmlns:a16="http://schemas.microsoft.com/office/drawing/2014/main" id="{0000000${String(id)}-0000-0000-0000-000000000000}"/></d:ext>` +
			'<d:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></d:ext>' +
			"</d:extLst>"
		const decorative = (id: number, x: number, color: string): string =>
			member(id, x, color).replace(
				`<wps:cNvPr id="${String(id)}" name="Box ${String(id)}"/>`,
				`<wps:cNvPr id="${String(id)}" name="Box ${String(id)}">${extensions(id)}</wps:cNvPr>`
			)
		const open = await opened(group(decorative(11, 0, "FF0000") + decorative(12, 914400, "00FF00")))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const [, second] = drawingPositions(editor.session.state.doc) as [number, number]

		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, second)))
		expect(await run(editor, { type: "drawing.altText", text: "Green box" })).toBe(true)

		const after = await saved(editor, open)
		const docPrs = after.xml.match(/<wp:docPr[ >][\s\S]*?(?:\/>|<\/wp:docPr>)/g) ?? []

		expect(docPrs).toHaveLength(2)
		expect(docPrs[0]).toContain(
			'<d:extLst xmlns:d="' + DRAWINGML + '"><d:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative'
		)
		expect(docPrs[0]).not.toContain("creationId")
		expect(docPrs[1]).toMatch(/^<wp:docPr id="\d+" name="Box 12" descr="Green box"\/>$/)
		// Each member's own cNvPr keeps its creationId.
		expect(after.xml.match(/a16:creationId /g)).toHaveLength(2)
	})

	it("changes a member's fill once it is out of its group", async () => {
		const open = await opened(group(MEMBERS))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const [first] = drawingPositions(editor.session.state.doc) as [number]

		editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(editor.session.state.doc, first)))
		expect(await run(editor, { type: "drawing.fill", color: "0000FF" })).toBe(true)

		const after = await saved(editor, open)

		expect(after.xml).toContain('<a:srgbClr val="0000FF"/>')
		expect(after.xml).not.toContain('<a:srgbClr val="FF0000"/>')
	})

	it("leaves whole a group the file locks against ungrouping, and an inline one", async () => {
		const locked = await opened(group(MEMBERS, "", '<a:grpSpLocks noUngrp="1"/>'))

		expect(locked.editor.canExecute("drawing.ungroup")).toBe(false)

		const inline = await opened(group(MEMBERS, "", "", "inline"))

		expect(inline.editor.canExecute("drawing.ungroup")).toBe(false)
	})
})
