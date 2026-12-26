import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { DrawingsSelection, drawingsSelection } from "../core/docx/objects/group"
import { drawingPageBoxes } from "../core/docx/objects/hits"
import { editHeader } from "../core/docx/stories/headers"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p, type SyntheticDocx } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const decoder = new TextDecoder()
const nodes = docxSchema.nodes

// `section`: more of its properties, and `more` of its package.
function docx(body: string, section = "", more: SyntheticDocx = {}): Uint8Array {
	return buildDocx({
		...more,
		relationships: [{ id: "rIdImg", type: "image", target: "media/a.png" }],
		parts: [{ name: "word/media/a.png", data: png(200, 100) }],
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			`<w:sectPr>${more.headers === undefined ? "" : '<w:headerReference w:type="default" r:id="rIdHeader"/>'}<w:pgSz w:w="12240" w:h="15840"/>` +
			`<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="${more.settings === undefined ? "1440" : "2880"}" w:header="720" w:footer="720" w:gutter="0"/>${section}</w:sectPr></w:body></w:document>`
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

// A floating picture `x` EMUs from its column, its pic:cNvPr's attributes `own` and its wp:docPr's `docPr`.
function picture(id: number, x: number, docPr = "", own = ""): string {
	return shape(id, x)
		.replace(`name="Rectangle ${String(id)}"/>`, `name="Photo ${String(id)}"${docPr}/>`)
		.replace(
			/<a:graphic>.*<\/a:graphic>/,
			'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr>' +
				`<pic:cNvPr id="0" name="a.png"${own}/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
				'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>'
		)
}

// A PNG header of a width x height picture.
function png(width: number, height: number): Uint8Array {
	const u32 = (value: number): number[] => [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
	const chunk = (type: string, data: readonly number[]): number[] => [
		...u32(data.length),
		...[...type].map(c => c.charCodeAt(0)),
		...data,
		...u32(0)
	]

	return new Uint8Array([
		...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
		...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
		...chunk("IEND", [])
	])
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

function selectDrawing(editor: PagedEditor, index: number): void {
	const doc = editor.session.state.doc

	editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(doc, drawingPositions(doc)[index] ?? -1)))
}

async function describeDrawing(editor: PagedEditor, index: number, text: string): Promise<void> {
	selectDrawing(editor, index)
	expect(await run(editor, { type: "drawing.altText", text })).toBe(true)
}

// The alt text and title of each drawing as the file reads, in document order, after taking its group apart.
async function ungroupedNames(bytes: Uint8Array): Promise<(readonly [string, string])[]> {
	const opened = await pagedEditor(bytes)

	selectDrawing(opened.editor, 0)
	expect(await run(opened.editor, { type: "drawing.ungroup" })).toBe(true)

	const { xml } = await saved(opened.editor, opened)

	return [...xml.matchAll(/<wp:docPr ([^>]*)>/g)].map(
		([, attributes = ""]) => [/ descr="([^"]*)"/.exec(attributes)?.[1] ?? "", / title="([^"]*)"/.exec(attributes)?.[1] ?? ""] as const
	)
}

function selectAll(editor: PagedEditor): void {
	const doc = editor.session.state.doc
	const selection = drawingsSelection(doc, drawingPositions(doc))

	if (selection === undefined) throw new Error("no drawings")

	editor.dispatch(editor.session.state.tr.setSelection(selection))
}

// The position of an anchor along an axis: `value` EMUs from `from`.
function offset(axis: "H" | "V", from: string, value: number): string {
	return `<wp:position${axis} relativeFrom="${from}"><wp:posOffset>${String(value)}</wp:posOffset></wp:position${axis}>`
}

// A table of one row of two cells, `content` in cell `index`.
function inCell(index: number, content: string, tcPr = ""): string {
	const cell = (inner: string, own = ""): string => `<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/>${own}</w:tcPr>${inner}</w:tc>`
	const cells = [0, 1].map(k => (k === index ? cell(content, tcPr) : cell("<w:p/>")))

	return (
		'<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>' +
		`<w:tr><w:trPr><w:trHeight w:val="3000" w:hRule="atLeast"/></w:trPr>${cells.join("")}</w:tr></w:tbl><w:p/>`
	)
}

function textAfter(drawings: string, pPr = ""): string {
	return `<w:p>${pPr}${drawings}<w:r><w:t>Text</w:t></w:r></w:p>`
}

// A shape placed on the page whatever cell it is in.
function onPage(id: number, x: number, y: number): string {
	return shape(id, x)
		.replace('layoutInCell="1"', 'layoutInCell="0"')
		.replace(offset("H", "column", x), offset("H", "page", x))
		.replace(offset("V", "paragraph", 0), offset("V", "page", y))
}

// The boxes of the drawings of the story being edited (x, y, width, height), on `page` when given.
function drawnBoxes(editor: PagedEditor, page?: number): number[][] {
	const positions = drawingPositions(editor.session.state.doc)
	const found = drawingPageBoxes(editor, positions, page)

	return positions.map(pos => {
		const box = found.get(pos)?.box

		return box === undefined ? [] : [box.x, box.y, box.width, box.height].map(value => Math.round(value * 10) / 10)
	})
}

function union(boxes: readonly (readonly number[])[]): number[] {
	const x = Math.min(...boxes.map(([left = 0]) => left))
	const y = Math.min(...boxes.map(([, top = 0]) => top))
	const right = Math.max(...boxes.map(([left = 0, , width = 0]) => left + width))
	const bottom = Math.max(...boxes.map(([, top = 0, , height = 0]) => top + height))

	return [x, y, right - x, bottom - y].map(value => Math.round(value * 10) / 10)
}

// Groups the two drawings of the story being edited, as page `page` shows them, and takes the group apart again: they
// stay where they are throughout, and the file lays out so.
async function expectKeptInPlace(opened: Awaited<ReturnType<typeof pagedEditor>>, page?: number): Promise<void> {
	const { editor } = opened
	const boxes = drawnBoxes(editor, page)

	expect(boxes.map(box => box.length)).toEqual([4, 4])
	selectAll(editor)
	expect(await run(editor, { type: "drawing.group" })).toBe(true)
	expect(drawnBoxes(editor, page)).toEqual([union(boxes)])

	const grouped = await saved(editor, opened)

	expect(pageDigest(editor.layout)).toEqual(await savedDigest(grouped.bytes))
	expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)
	expect(drawnBoxes(editor, page)).toEqual(boxes)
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

	it("takes a member on its side out of a group made and stretched where the group shows it", async () => {
		const upright = shape(1, 0).replace("<a:xfrm>", '<a:xfrm rot="5400000">')
		const opened = await pagedEditor(docx(`<w:p>${upright}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened

		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const group = editor.snapshot().context.drawing

		expect(await run(editor, { type: "drawing.resize", cx: Math.round((group?.cx ?? 0) / 2), cy: group?.cy ?? 0 })).toBe(true)

		const [before] = (await saved(editor, opened)).drawings

		expect(before?.graphic).toBe("group")
		expect(await run(editor, { type: "drawing.ungroup" })).toBe(true)

		// Half as wide on the page: the upright one half as thick, as long as it was.
		expect((await saved(editor, opened)).drawings.map(drawing => [drawing.width, drawing.height])).toEqual([
			[914400, 228600],
			[457200, 457200]
		])
	})

	it("keeps the alternative texts and titles of the drawings it groups on their own elements", async () => {
		const described = shape(1, 0).replace('name="Rectangle 1"/>', 'name="Rectangle 1" descr="From &amp; file" title="First"/>')
		const opened = await pagedEditor(
			docx(
				`<w:p>${described}${shape(2, 1828800)}${picture(3, 3657600, ' descr="Old"', ' descr="Old"')}${picture(4, 0, ' descr="On the frame"')}` +
					`${picture(5, 914400, "", ' descr="On the picture"')}${shape(6, 0)}<w:r><w:t>Text</w:t></w:r></w:p>`
			)
		)
		const { editor } = opened

		await describeDrawing(editor, 1, "Typed")
		await describeDrawing(editor, 2, "Typed anew")
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.atEnd(editor.session.state.doc)))
		expect(await run(editor, { type: "shape.insert", preset: "ellipse" })).toBe(true)
		await describeDrawing(editor, 6, "A new one")
		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const after = await saved(editor, opened)
		const shapes = after.xml.match(/<wps:wsp[ >].*?<wps:cNvSpPr/g) ?? []

		expect(after.drawings).toHaveLength(1)
		expect(shapes[0]).toMatch(/><wps:cNvPr id="\d+" name="Rectangle 1" descr="From &amp; file" title="First"\/><wps:cNvSpPr$/)
		expect(shapes[1]).toMatch(/><wps:cNvPr id="\d+" name="Rectangle 2" descr="Typed"\/><wps:cNvSpPr$/)
		// One without a text gets no element for it.
		expect(shapes[2]).not.toContain("cNvPr ")
		expect(shapes[3]).toMatch(/name="Shape \d+" descr="A new one"\/>/)
		expect(after.xml.match(/<pic:cNvPr [^>]*>/g)).toEqual([
			'<pic:cNvPr id="0" name="a.png" descr="Typed anew"/>',
			'<pic:cNvPr id="0" name="a.png" descr="On the frame"/>',
			'<pic:cNvPr id="0" name="a.png" descr="On the picture"/>'
		])

		const ids = [...after.xml.matchAll(/<(?:wp:docPr|wps:cNvPr) id="(\d+)"/g)].map(match => match[1])

		expect(new Set(ids).size).toBe(ids.length)
		// Saved again, the same bytes.
		expect((await saved(editor, opened)).xml).toBe(after.xml)
		expect(await ungroupedNames(after.bytes)).toEqual([
			["From &amp; file", "First"],
			["Typed", ""],
			["Typed anew", ""],
			["On the frame", ""],
			["On the picture", ""],
			["", ""],
			["A new one", ""]
		])
		await settleAll(editor)
		expect(pageDigest(editor.layout)).toEqual(await savedDigest(after.bytes))
	})

	it("clears a text taken off a drawing and the decorative flag of one described anew", async () => {
		const decorative =
			'<a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst>'
		const opened = await pagedEditor(
			docx(
				`<w:p>${picture(1, 0, ' descr="Old"', ' descr="Old"')}` +
					`${picture(2, 1828800).replace('name="a.png"/>', `name="a.png">${decorative}</pic:cNvPr>`)}<w:r><w:t>Text</w:t></w:r></w:p>`
			)
		)
		const { editor } = opened

		await describeDrawing(editor, 0, "")
		await describeDrawing(editor, 1, "A photo")
		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const { xml } = await saved(editor, opened)

		expect(xml.match(/<pic:cNvPr [^>]*>/g)).toEqual([
			'<pic:cNvPr id="0" name="a.png"/>',
			'<pic:cNvPr id="0" name="a.png" descr="A photo">'
		])
		expect(xml).toMatch(/<adec:decorative [^>]*val="0"\/>/)
	})

	it("keeps a drawing taken out of its group described as it was last, also grouped again", async () => {
		const decorative =
			'<a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst>'
		const source = docx(
			`<w:p>${shape(1, 0)}${shape(2, 1828800)}${picture(3, 3657600)}` +
				`${picture(4, 0).replace('name="a.png"/>', `name="a.png">${decorative}</pic:cNvPr>`)}<w:r><w:t>Text</w:t></w:r></w:p>`
		)
		const descriptions = (xml: string, element: string): string[] =>
			[...xml.matchAll(new RegExp(`<${element} ([^>]*)>`, "g"))].map(
				([, attributes = ""]) => / descr="([^"]*)"/.exec(attributes)?.[1] ?? ""
			)

		// The texts changed in the session that takes the group apart, then in one after it.
		for (const reopen of [false, true]) {
			let opened = await pagedEditor(source)

			await describeDrawing(opened.editor, 0, "First")
			await describeDrawing(opened.editor, 1, "Second")
			await describeDrawing(opened.editor, 2, "Third")
			selectAll(opened.editor)
			expect(await run(opened.editor, { type: "drawing.group" })).toBe(true)
			opened = await pagedEditor((await saved(opened.editor, opened)).bytes)
			selectDrawing(opened.editor, 0)
			expect(await run(opened.editor, { type: "drawing.ungroup" })).toBe(true)

			if (reopen) opened = await pagedEditor((await saved(opened.editor, opened)).bytes)

			await describeDrawing(opened.editor, 0, "")
			await describeDrawing(opened.editor, 1, "Second anew")
			await describeDrawing(opened.editor, 2, "")
			await describeDrawing(opened.editor, 3, "Fourth")

			const apart = await saved(opened.editor, opened)

			expect(descriptions(apart.xml, "wp:docPr")).toEqual(["", "Second anew", "", "Fourth"])
			expect(descriptions(apart.xml, "wps:cNvPr")).toEqual(["", "Second anew"])
			expect(descriptions(apart.xml, "pic:cNvPr")).toEqual(["", "Fourth"])
			expect(apart.xml).not.toMatch(/<adec:decorative [^>]*val="1"/)

			opened = await pagedEditor(apart.bytes)
			selectAll(opened.editor)
			expect(await run(opened.editor, { type: "drawing.group" })).toBe(true)

			const { xml } = await saved(opened.editor, opened)

			expect(descriptions(xml, "wps:cNvPr")).toEqual(["", "Second anew"])
			expect(descriptions(xml, "pic:cNvPr")).toEqual(["", "Fourth"])
		}
	})

	it("keeps a group taken out of its group described as it was last", async () => {
		let opened = await pagedEditor(docx(`<w:p>${shape(1, 0)}${shape(2, 1828800)}${shape(3, 0)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const groupIndex = (editor: PagedEditor): number =>
			drawingPositions(editor.session.state.doc).findIndex((_, index) => {
				selectDrawing(editor, index)

				return editor.snapshot().context.drawing?.kind === "group"
			})
		const doc = opened.editor.session.state.doc
		const pair = drawingsSelection(doc, drawingPositions(doc).slice(0, 2))

		if (pair === undefined) throw new Error("no drawings")

		opened.editor.dispatch(opened.editor.session.state.tr.setSelection(pair))
		expect(await run(opened.editor, { type: "drawing.group" })).toBe(true)
		await describeDrawing(opened.editor, groupIndex(opened.editor), "The pair")
		selectAll(opened.editor)
		expect(await run(opened.editor, { type: "drawing.group" })).toBe(true)
		opened = await pagedEditor((await saved(opened.editor, opened)).bytes)
		selectDrawing(opened.editor, 0)
		expect(await run(opened.editor, { type: "drawing.ungroup" })).toBe(true)
		opened = await pagedEditor((await saved(opened.editor, opened)).bytes)
		await describeDrawing(opened.editor, groupIndex(opened.editor), "")
		expect((await saved(opened.editor, opened)).xml).not.toContain("descr=")
	})

	it("keeps the texts of a group put into a group, never on a member of it", async () => {
		const opened = await pagedEditor(docx(`<w:p>${picture(1, 0)}${shape(2, 1828800)}${shape(3, 0)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened
		const positions = drawingPositions(editor.session.state.doc)
		const pair = drawingsSelection(editor.session.state.doc, positions.slice(0, 2))

		if (pair === undefined) throw new Error("no drawings")

		editor.dispatch(editor.session.state.tr.setSelection(pair))
		expect(await run(editor, { type: "drawing.group" })).toBe(true)

		const grouped = await saved(editor, opened)
		const nested = /<wpg:grpSp[^>]*><wpg:cNvPr id="\d+" name="[^"]*" descr="The pair"\/><wpg:cNvGrpSpPr/
		const outer = async (source: Awaited<ReturnType<typeof pagedEditor>>): Promise<string> => {
			const doc = source.editor.session.state.doc
			const kinds = drawingPositions(doc).map(pos => {
				source.editor.dispatch(source.editor.session.state.tr.setSelection(NodeSelection.create(doc, pos)))

				return source.editor.snapshot().context.drawing?.kind
			})

			await describeDrawing(source.editor, kinds.indexOf("group"), "The pair")
			expect((await saved(source.editor, source)).xml).toContain('<pic:cNvPr id="0" name="a.png"/>')
			selectAll(source.editor)
			expect(await run(source.editor, { type: "drawing.group" })).toBe(true)

			return (await saved(source.editor, source)).xml
		}

		// A group made in the session, then one the file has.
		for (const xml of [await outer(opened), await outer(await pagedEditor(grouped.bytes))]) {
			expect(xml).toMatch(nested)
			expect(xml).toContain('<pic:cNvPr id="0" name="a.png"/>')
			expect(xml.match(/descr=/g)).toHaveLength(1)
		}
	})

	it("keeps the crop of a swapped picture it groups", async () => {
		const opened = await pagedEditor(docx(`<w:p>${picture(1, 0)}${shape(2, 1828800)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened

		selectDrawing(editor, 0)
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(100, 100)) as number })).toBe(true)
		selectDrawing(editor, 0)
		expect(await run(editor, { type: "drawing.crop", left: 25000, top: 0, right: 25000, bottom: 0 })).toBe(true)
		selectAll(editor)
		expect(await run(editor, { type: "drawing.group" })).toBe(true)
		expect((await saved(editor, opened)).xml).toMatch(/<a:blip r:embed="rId\d+"\/><a:srcRect l="25000" r="25000"\/><a:stretch>/)
	})

	it("groups drawings anchored in a table cell where they are, and ungroups them there", async () => {
		const lower = shape(2, 1100000).replace(offset("V", "paragraph", 0), offset("V", "paragraph", 200000))
		const pair = shape(1, 0) + lower
		const above = pair.replaceAll("<wp:wrapNone/>", "<wp:wrapTopAndBottom/>")
		const cases: readonly (readonly [string, string?])[] = [
			[inCell(0, textAfter(pair))],
			[inCell(1, textAfter(pair))],
			// Indented and spaced text, in the middle of its cell.
			[
				inCell(
					1,
					p("Above") + textAfter(pair, '<w:pPr><w:spacing w:before="240"/><w:ind w:left="400" w:firstLine="300"/></w:pPr>'),
					'<w:vAlign w:val="center"/>'
				)
			],
			// Text that starts below the drawings, those kept off one another too.
			[inCell(1, textAfter(above))],
			[inCell(1, textAfter(above.replaceAll('allowOverlap="1"', 'allowOverlap="0"')))],
			// One aligned across its cell, the other along it.
			[
				inCell(
					1,
					textAfter(
						shape(1, 0).replace(
							offset("H", "column", 0),
							'<wp:positionH relativeFrom="margin"><wp:align>right</wp:align></wp:positionH>'
						) +
							lower.replace(
								offset("V", "paragraph", 200000),
								'<wp:positionV relativeFrom="margin"><wp:align>top</wp:align></wp:positionV>'
							)
					)
				)
			],
			// Placed on the page, whatever cell they are in.
			[inCell(1, textAfter(onPage(1, 4000000, 1300000) + onPage(2, 5200000, 1500000)))],
			// And with the text below them.
			...["<wp:wrapTopAndBottom/>", '<wp:wrapSquare wrapText="bothSides"/>'].map(
				wrap =>
					[
						inCell(1, textAfter((onPage(1, 4000000, 1080000) + onPage(2, 5200000, 1280000)).replaceAll("<wp:wrapNone/>", wrap)))
					] as const
			),
			// Sideways text, of the cell and of the section.
			...["btLr", "tbLrV"].map(value => [inCell(1, textAfter(pair), `<w:textDirection w:val="${value}"/>`)] as const),
			...["tbRl", "btLr", "tbLrV"].flatMap(value =>
				[pair, above].map(drawings => [inCell(1, textAfter(drawings)), `<w:textDirection w:val="${value}"/>`] as const)
			)
		]

		for (const [body, section] of cases) {
			const opened = await pagedEditor(docx(p("Before") + body, section))

			await settleAll(opened.editor)
			await expectKeptInPlace(opened)
		}
	})

	it("groups drawings in a table of a header where the page it is edited from shows them", async () => {
		const pages = p("One") + "<w:p><w:pPr><w:pageBreakBefore/></w:pPr></w:p>".repeat(2)
		const cases = [
			// Placed on the page, whatever cell they are in.
			{ drawings: onPage(1, 4000000, 600000) + onPage(2, 5200000, 700000) },
			// Pages whose cells stand elsewhere than on those beside them.
			{ drawings: shape(1, 0) + shape(2, 1100000), settings: "<w:mirrorMargins/>" }
		]

		for (const { drawings, settings } of cases) {
			const opened = await pagedEditor(
				docx(pages, "", { headers: { rIdHeader: inCell(1, textAfter(drawings)) }, ...(settings === undefined ? {} : { settings }) })
			)
			const { editor } = opened

			await settleAll(editor)
			expect(editHeader(editor, "header", 2)).toBe(true)
			await expectKeptInPlace(opened, 2)
		}
	})

	it("groups drawings beside text a drawing of the paragraph before pushes down", async () => {
		const wrapping = onPage(3, 4000000, 1300000).replaceAll("<wp:wrapNone/>", "<wp:wrapTopAndBottom/>")
		const opened = await pagedEditor(
			docx(p("Before") + inCell(1, textAfter(wrapping) + textAfter(onPage(1, 4000000, 2300000) + onPage(2, 5200000, 2500000))))
		)
		const { editor } = opened
		const [pushing, ...boxes] = drawnBoxes(editor)
		const selection = drawingsSelection(editor.session.state.doc, drawingPositions(editor.session.state.doc).slice(1))

		if (selection === undefined) throw new Error("no selection")

		editor.dispatch(editor.session.state.tr.setSelection(selection))
		expect(await run(editor, { type: "drawing.group" })).toBe(true)
		expect(drawnBoxes(editor)).toEqual([pushing, union(boxes)])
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
