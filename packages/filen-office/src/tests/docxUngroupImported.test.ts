import type { Node } from "prosemirror-model"
import { NodeSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { DrawingsSelection, drawingsSelection } from "../core/docx/objects/group"
import { drawingPageBoxes } from "../core/docx/objects/hits"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

// Ungrouping a group of the source (wpg:wgp): each member a drawing of its own where the group showed it, its transform
// composed with the group's, undone whole, saved as Word writes drawings and laid out as saved.

const decoder = new TextDecoder()
const DRAWINGML = "http://schemas.openxmlformats.org/drawingml/2006/main"
const nodes = docxSchema.nodes

// `section`: more of its properties.
function docx(body: string, section = ""): Uint8Array {
	return buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			`<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${section}</w:sectPr></w:body></w:document>`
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

// `content` in the second cell of a table's only row, after a paragraph.
function inSecondCell(content: string): string {
	const cell = (inner: string): string => `<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>${inner}</w:tc>`

	return (
		'<w:p><w:r><w:t>Before</w:t></w:r></w:p><w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>' +
		`<w:tr>${cell("<w:p/>")}${cell(content)}</w:tr></w:tbl><w:p/>`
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

	it("scales a member on its side along the group's axes", async () => {
		// Half as wide as its child space, as high: the member, 457200 wide on its side, is as high as the group.
		const upright = member(11, 228600, "FF0000")
			.replace('<a:xfrm><a:off x="228600" y="0"/>', '<a:xfrm rot="5400000"><a:off x="228600" y="114300"/>')
			.replace('<a:ext cx="914400" cy="457200"/>', '<a:ext cx="457200" cy="228600"/>')
		const open = await opened(group(upright).replace('<a:chExt cx="1828800"', '<a:chExt cx="3657600"'))
		const { editor } = open

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		const after = await saved(editor, open)
		const first = after.drawings[0]

		expect(after.xml).toMatch(/<a:xfrm rot="5400000"><a:off [^>]*\/><a:ext cx="457200" cy="114300"\/><\/a:xfrm>/)
		// Its middle at half of 457200 across, and down the middle of the group.
		expect([first?.anchor?.horizontal?.offset, first?.anchor?.vertical?.offset]).toEqual([0, 171450])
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

	it("saves a member turned by a fraction of a degree as it was turned", async () => {
		// 15.5 and 359.8333 degrees.
		for (const rot of ["930000", "21590000"]) {
			const turned = member(11, 0, "FF0000").replace("<a:xfrm>", `<a:xfrm rot="${rot}">`)
			const open = await opened(group(turned + member(12, 914400, "00FF00")))
			const { editor } = open

			expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

			const after = await saved(editor, open)

			expect(after.xml).toContain(`<a:xfrm rot="${rot}">`)
			expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
		}
	})

	it("keeps the proportions of a picture locked to them, and those of a shape free", async () => {
		const picture =
			'<pic:pic><pic:nvPicPr><pic:cNvPr id="21" name="Photo"/><pic:cNvPicPr><a:picLocks noChangeAspect="1"/></pic:cNvPicPr></pic:nvPicPr>' +
			'<pic:blipFill><a:blip/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm>' +
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
		const open = await opened(group(picture + member(12, 914400, "00FF00")))
		const { editor } = open
		const locks = (): (boolean | undefined)[] =>
			drawingPositions(editor.session.state.doc).map(pos => {
				select(editor, [pos])

				return editor.snapshot().context.drawing?.lockAspect
			})

		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
		expect(locks()).toEqual([true, false])

		const { xml } = await saved(editor, open)
		const frames = xml.match(/<wp:cNvGraphicFramePr.*?<a:graphic[ >]/g) ?? []

		expect(frames).toHaveLength(2)
		expect(frames[0]).toMatch(/<a:graphicFrameLocks [^>]*noChangeAspect="1"\/>/)
		expect(frames[1]).not.toContain("graphicFrameLocks")
	})

	it("keeps text boxes and groups free of the lock of a picture they hold", async () => {
		const locked = '<pic:cNvPicPr><a:picLocks noChangeAspect="1"/></pic:cNvPicPr>'
		const inline =
			'<w:p><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="457200" cy="228600"/><wp:docPr id="31" name="Logo"/>' +
			`<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="32" name="Logo"/>${locked}</pic:nvPicPr>` +
			'<pic:blipFill><a:blip/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="457200" cy="228600"/></a:xfrm>' +
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>'
		const box = member(11, 0, "FF0000").replace(
			"<wps:bodyPr/>",
			`<wps:txbx><w:txbxContent>${inline}</w:txbxContent></wps:txbx><wps:bodyPr/>`
		)
		const picture =
			`<pic:pic><pic:nvPicPr><pic:cNvPr id="21" name="Photo"/>${locked}</pic:nvPicPr>` +
			'<pic:blipFill><a:blip/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm>' +
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
		const inner =
			'<wpg:grpSp><wpg:cNvPr id="22" name="Inner"/><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="914400" y="0"/><a:ext cx="914400" cy="457200"/><a:chOff x="0" y="0"/><a:chExt cx="914400" cy="457200"/></a:xfrm></wpg:grpSpPr>' +
			`${picture}</wpg:grpSp>`

		expect(box).toContain("txbxContent")

		const open = await opened(group(box + inner))
		const { editor } = open
		const locks = (from: PagedEditor): (boolean | undefined)[] =>
			drawingPositions(from.session.state.doc).map(pos => {
				select(from, [pos])

				return from.snapshot().context.drawing?.lockAspect
			})

		expect(locks(editor)).toEqual([false])
		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
		expect(locks(editor)).toEqual([false, false])

		const after = await saved(editor, open)

		expect(after.xml).not.toContain("graphicFrameLocks")
		// Alike once read back.
		expect(locks((await pagedEditor(after.bytes)).editor)).toEqual([false, false])
	})

	it("leaves the members of a group in a table cell or a sideways section where it showed them", async () => {
		const offsetH = '<wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>'
		const offsetV = '<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>'
		const centred = '<wp:positionH relativeFrom="column"><wp:align>center</wp:align></wp:positionH>'
		const source = group(MEMBERS)
		const inCell = [
			source.replace(offsetH, centred),
			// The text starts below a group it does not stand beside.
			source.replace(offsetH, centred).replace("<wp:wrapNone/>", "<wp:wrapTopAndBottom/>"),
			source.replace(offsetV, '<wp:positionV relativeFrom="margin"><wp:align>top</wp:align></wp:positionV>'),
			source
				.replace(offsetH, centred)
				.replace("<wp:wrapNone/>", "<wp:wrapTopAndBottom/>")
				.replace('allowOverlap="1"', 'allowOverlap="0"'),
			source
				.replace(offsetV, '<wp:positionV relativeFrom="paragraph"><wp:align>center</wp:align></wp:positionV>')
				.replace("<wp:wrapNone/>", "<wp:wrapTopAndBottom/>"),
			// Placed on the page, whatever cell it is in.
			source
				.replace('layoutInCell="1"', 'layoutInCell="0"')
				.replace(offsetH, '<wp:positionH relativeFrom="page"><wp:posOffset>3810000</wp:posOffset></wp:positionH>')
				.replace(offsetV, '<wp:positionV relativeFrom="page"><wp:posOffset>2540000</wp:posOffset></wp:positionV>')
		]
		const paragraph = (drawn: string): string => `<w:p>${drawn}<w:r><w:t>Text</w:t></w:r></w:p>`
		const cases: readonly (readonly [string, string?])[] = [
			...inCell.map(drawn => [inSecondCell(paragraph(drawn))] as const),
			// In a section whose text runs sideways, in a cell and out of one.
			...["tbRl", "btLr", "tbLrV"].flatMap(value =>
				[inSecondCell(paragraph(source)), paragraph(source)].map(body => [body, `<w:textDirection w:val="${value}"/>`] as const)
			)
		]

		for (const [body, section] of cases) {
			const open = await pagedEditor(docx(body, section))
			const { editor } = open
			const boxes = () => {
				const positions = drawingPositions(editor.session.state.doc)
				const found = drawingPageBoxes(editor, positions)

				return positions.map(pos => found.get(pos)?.box)
			}

			await settleAll(editor)

			const [whole] = boxes()

			select(editor, drawingPositions(editor.session.state.doc))
			expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

			const [left, right] = boxes()

			expect(left?.x).toBeCloseTo(whole?.x ?? Number.NaN, 2)
			expect(left?.y).toBeCloseTo(whole?.y ?? Number.NaN, 2)
			expect(right?.x).toBeCloseTo((whole?.x ?? Number.NaN) + 96, 2)
			expect(right?.y).toBeCloseTo(whole?.y ?? Number.NaN, 2)

			const after = await saved(editor, open)

			expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
		}
	})
})
