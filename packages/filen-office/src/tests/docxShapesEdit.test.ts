import { NodeSelection, TextSelection } from "prosemirror-state"
import type { Node } from "prosemirror-model"
import { describe, expect, it } from "vitest"
import type { DrawingInfo } from "@filen/office/core/docx"
import { DOCX_SHAPE_GALLERY, docxSchema, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { parseXml } from "@filen/office/core/xml"
import { drawingState } from "../core/docx/objects/edit"
import { editHeader } from "../core/docx/stories/headers"
import { openBytes } from "./docxEditFixtures"
import { NAMESPACES, buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"

const nodes = docxSchema.nodes
const decoder = new TextDecoder()
const encoder = new TextEncoder()

function docx(body: string): Uint8Array {
	return buildDocx({
		document:
			`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${NAMESPACES}><w:body>${body}` +
			'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>'
	})
}

// A floating rectangle (wps) at z order `z`, with `spPr` after its geometry, in mc:AlternateContent with a VML copy.
function shape(id: number, z: number, spPr = "", behind = false): string {
	const choice =
		`<w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="${z}" behindDoc="${behind ? 1 : 0}" locked="0" layoutInCell="1" allowOverlap="1">` +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>0</wp:posOffset></wp:positionH>' +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="914400" cy="457200"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/>' +
		`<wp:docPr id="${id}" name="Rectangle ${id}"/><wp:cNvGraphicFramePr/>` +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/>' +
		`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${spPr}</wps:spPr>` +
		"<wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>"
	const fallback = `<w:pict><v:rect id="Rectangle ${id}" style="position:absolute;width:72pt;height:36pt;z-index:${behind ? -z : z}"/></w:pict>`

	return `<w:r><mc:AlternateContent><mc:Choice Requires="wps">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent></w:r>`
}

function drawingPositions(doc: Node): number[] {
	const out: number[] = []

	doc.descendants((node, pos) => {
		if (node.type === nodes.drawing) out.push(pos)

		return !node.isLeaf
	})

	return out
}

function select(editor: PagedEditor, index = 0): void {
	const doc = editor.session.state.doc
	const pos = drawingPositions(doc)[index]

	if (pos === undefined) throw new Error("no drawing")

	editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(doc, pos)))
}

function caret(editor: PagedEditor, pos: number): void {
	editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, pos)))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	const result = await editor.execute(command)

	await settleAll(editor)

	return result
}

interface Saved {
	readonly bytes: Uint8Array
	readonly xml: string
	readonly drawings: readonly DrawingInfo[]
	readonly texts: readonly string[]
}

async function saved(editor: PagedEditor, opened: Awaited<ReturnType<typeof pagedEditor>>): Promise<Saved> {
	const result = await saveDocx({ pkg: opened.pkg, context: opened.context, sessions: editor.sessions })
	const bytes = result.bytes as Uint8Array
	const reopened = await openBytes(bytes)
	const xml = decoder.decode(await reopened.pkg.opc.read("word/document.xml"))
	const texts = reopened.model.stories
		.filter(story => story?.kind === "textbox")
		.map(story => {
			const part = story === undefined ? undefined : reopened.model.parts[story.part]

			if (story === undefined || part === undefined) return ""

			const node = part.node(story.item)
			const document = part.document
			const out: string[] = []

			for (let at = node + 1; at < document.count && document.start(at) < document.end(node); at++) {
				if (document.localName(at) === "p") out.push("\n")
				if (document.localName(at) === "t")
					out.push(
						decoder.decode(document.bytes.slice(document.contentStart(at), document.contentEnd(at))).replaceAll("&amp;", "&")
					)
			}

			return out.join("").trim()
		})

	expect(parseXml(encoder.encode(xml)).count).toBeGreaterThan(0)

	return {
		bytes,
		xml,
		drawings: reopened.model.drawings.filter((drawing): drawing is DrawingInfo => drawing !== undefined),
		texts
	}
}

async function sameLayout(editor: PagedEditor, bytes: Uint8Array): Promise<void> {
	await settleAll(editor)
	expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
}

function relativeHeights(xml: string): number[] {
	return [...xml.matchAll(/relativeHeight="(\d+)"/g)].map(match => Number(match[1]))
}

describe("docx shape insertion", () => {
	it("offers Word's gallery without PowerPoint's action buttons", () => {
		expect(Object.keys(DOCX_SHAPE_GALLERY)).toEqual([
			"lines",
			"rectangles",
			"basic",
			"arrows",
			"equation",
			"flowchart",
			"stars",
			"callouts"
		])
	})

	it("inserts a shape floating in front of the text at the caret, as Word writes one, and undoes it", async () => {
		const opened = await pagedEditor(docx(p("One") + p("Two")))
		const { editor } = opened

		caret(editor, 2)
		expect(editor.canExecute("shape.insert")).toBe(true)
		expect(await run(editor, { type: "shape.insert", preset: "ellipse" })).toBe(true)

		const drawing = editor.snapshot().context.drawing

		expect(drawing).toMatchObject({ kind: "shape", wrap: "inFront", cx: 914400, cy: 914400, placeable: true })
		expect(editor.snapshot().enabled["drawing.fill"]).toBe(true)
		expect(editor.snapshot().enabled["drawing.order"]).toBe(true)

		const after = await saved(editor, opened)

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ placement: "anchor", graphic: "shape", width: 914400, height: 914400, docPrId: 1 })
		expect(after.drawings[0]?.anchor).toMatchObject({ behindDoc: false, wrap: "none" })
		expect(after.xml).toContain('<a:prstGeom prst="ellipse">')
		expect(after.xml).toContain('<a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>')
		expect(after.xml).toMatch(/<wps:wsp xmlns:wps="[^"]+"><wps:cNvSpPr\/><wps:spPr>/)
		await sameLayout(editor, after.bytes)

		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect((await saved(editor, opened)).drawings).toHaveLength(0)
	})

	it("draws a gallery line as a connector with its arrowheads, an outline and no fill", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "shape.insert", preset: "lineDoubleArrow" })).toBe(true)
		expect(editor.snapshot().enabled["drawing.fill"]).toBe(false)
		expect(editor.snapshot().enabled["drawing.outline"]).toBe(true)
		expect(await run(editor, { type: "drawing.fill", color: "FF0000" })).toBe(false)
		expect(await run(editor, { type: "drawing.outline", color: "00FF00", width: 25400 })).toBe(true)

		const after = await saved(editor, opened)

		expect(after.xml).toContain("<wps:cNvCnPr/>")
		expect(after.xml).toContain('<a:prstGeom prst="straightConnector1">')
		expect(after.xml).toContain(
			'<a:ln w="25400"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:headEnd type="triangle"/><a:tailEnd type="triangle"/></a:ln>'
		)
		expect(after.xml).not.toContain('<a:solidFill><a:srgbClr val="FF0000"/>')
	})

	it("inserts a text box and WordArt holding their text, changes a new box's text, and lays out what it saves", async () => {
		const opened = await pagedEditor(docx(p("One") + p("Two")))
		const { editor } = opened

		caret(editor, 2)
		expect(await run(editor, { type: "textBox.insert", text: "First line\nSecond\tline & more" })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "textbox" })
		expect(
			drawingState(
				editor.session.context,
				editor.session.state.doc.nodeAt(drawingPositions(editor.session.state.doc)[0] ?? 0) as Node
			).text
		).toBe("First line\nSecond\tline & more")
		expect(editor.snapshot().enabled["drawing.text"]).toBe(true)

		let after = await saved(editor, opened)

		expect(after.drawings[0]).toMatchObject({ graphic: "shape", placement: "anchor", textboxes: 1 })
		expect(after.texts).toEqual(["First line\nSecondline & more"])
		expect(after.xml).toContain('<wps:cNvSpPr txBox="1"/>')
		expect(after.xml).toContain("<w:tab/>")
		expect(after.xml).toContain("<a:spAutoFit/>")
		await sameLayout(editor, after.bytes)

		expect(await run(editor, { type: "drawing.text", text: "Changed" })).toBe(true)
		after = await saved(editor, opened)
		expect(after.texts).toEqual(["Changed"])
		await sameLayout(editor, after.bytes)

		caret(editor, 1)
		expect(await run(editor, { type: "textBox.insert", text: "Headline", wordArt: true })).toBe(true)
		// WordArt is its text.
		expect(await run(editor, { type: "drawing.text", text: " " })).toBe(false)

		after = await saved(editor, opened)
		expect(after.texts).toContain("Headline")
		expect(after.xml).toMatch(/<wps:spPr>.*?<a:noFill\/><a:ln><a:noFill\/><\/a:ln><\/wps:spPr><wps:txbx>/)
		expect(after.xml).toContain('<w:sz w:val="72"/>')
		expect(after.xml).toContain('wrap="none"')
		await sameLayout(editor, after.bytes)
	})

	it("refuses drawing.text on a text box the document had", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(3, 251659264)}</w:p>`))

		select(opened.editor)
		expect(opened.editor.snapshot().enabled["drawing.text"]).toBe(false)
		expect(await run(opened.editor, { type: "drawing.text", text: "x" })).toBe(false)
	})

	it("inserts no shape or text box inside a text box", async () => {
		const opened = await pagedEditor(docx(p("One")))

		caret(opened.editor, 1)
		expect(await run(opened.editor, { type: "textBox.insert", text: "Outer" })).toBe(true)

		const { editor } = await pagedEditor((await saved(opened.editor, opened)).bytes)
		const box = editor.edits.model.stories.find(story => story?.kind === "textbox")

		expect(editor.enterStory(box?.index ?? -1, 0)).toBe(true)
		expect(editor.session.readOnly).toBe(false)
		expect(editor.snapshot().enabled["insert.symbol"]).toBe(true)
		expect(editor.canExecute("shape.insert")).toBe(false)
		expect(editor.canExecute("textBox.insert")).toBe(false)
		expect(await run(editor, { type: "textBox.insert", text: "Inner" })).toBe(false)
		expect(await run(editor, { type: "shape.insert", preset: "rect" })).toBe(false)
	})

	it("keeps a new text box's 0.5 pt outline when only its colour changes", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "textBox.insert", text: "Box" })).toBe(true)
		expect(editor.snapshot().context.drawing?.lineWidth).toBe(6350)
		expect(await run(editor, { type: "drawing.outline", color: "FF0000" })).toBe(true)
		expect(editor.snapshot().context.drawing?.lineWidth).toBe(6350)
		expect((await saved(editor, opened)).xml).toContain('<a:ln w="6350"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>')
	})
})

describe("docx shape fill and outline", () => {
	it("fills and outlines a shape of the document in place: a:spPr in schema order, the VML copy in line", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(3, 251659264)}<w:r><w:t>Text</w:t></w:r></w:p>`))
		const { editor } = opened

		select(editor)
		expect(await run(editor, { type: "drawing.fill", color: "FF8800" })).toBe(true)
		expect(await run(editor, { type: "drawing.outline", color: "none" })).toBe(true)

		let after = await saved(editor, opened)

		expect(after.xml).toContain(
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="FF8800"/></a:solidFill><a:ln><a:noFill/></a:ln></wps:spPr>'
		)
		expect(after.xml).toMatch(/<v:rect [^>]*filled="t"[^>]*fillcolor="#FF8800"[^>]*stroked="f"/)
		await sameLayout(editor, after.bytes)

		// Changed again: the fill and outline written replace those there.
		const again = await pagedEditor(after.bytes)

		select(again.editor)
		expect(await run(again.editor, { type: "drawing.fill", color: "none" })).toBe(true)
		expect(await run(again.editor, { type: "drawing.outline", color: "0000FF", width: 38100 })).toBe(true)
		after = await saved(again.editor, again)
		expect(after.xml).toContain(
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/><a:ln w="38100"><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></a:ln></wps:spPr>'
		)
		expect(after.xml).toMatch(/strokeweight="3pt"/)
	})

	it("keeps an existing outline's other properties when only its colour changes", async () => {
		const opened = await pagedEditor(
			docx(
				`<w:p>${shape(3, 251659264, '<a:ln w="12700"><a:solidFill><a:schemeClr val="accent2"/></a:solidFill><a:prstDash val="dash"/></a:ln>')}</w:p>`
			)
		)

		select(opened.editor)
		expect(await run(opened.editor, { type: "drawing.outline", color: "123456" })).toBe(true)

		const after = await saved(opened.editor, opened)

		expect(after.xml).toContain('<a:ln w="12700"><a:solidFill><a:srgbClr val="123456"/></a:solidFill><a:prstDash val="dash"/></a:ln>')
	})

	it("fills a new shape and undoes to the style's look", async () => {
		const opened = await pagedEditor(docx(p("One")))
		const { editor } = opened

		caret(editor, 1)
		expect(await run(editor, { type: "shape.insert", preset: "rect" })).toBe(true)
		expect(await run(editor, { type: "drawing.fill", color: "00AA00" })).toBe(true)
		expect((await saved(editor, opened)).xml).toContain(
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:solidFill><a:srgbClr val="00AA00"/>'
		)
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect((await saved(editor, opened)).xml).not.toContain("00AA00")
	})
})

describe("docx drawing stacking order", () => {
	const three = docx(`<w:p>${shape(1, 1000)}${shape(2, 2000)}${shape(3, 3000)}<w:r><w:t>Text</w:t></w:r></w:p>`)

	it("brings a drawing to the front and sends it to the back past the others", async () => {
		const opened = await pagedEditor(three)
		const { editor } = opened

		select(editor, 0)
		expect(await run(editor, { type: "drawing.order", to: "front" })).toBe(true)
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([3001, 2000, 3000])
		// At the front already.
		expect(await run(editor, { type: "drawing.order", to: "front" })).toBe(false)

		select(editor, 2)
		expect(await run(editor, { type: "drawing.order", to: "back" })).toBe(true)
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([3001, 2000, 1999])
		expect(editor.snapshot().context.drawing?.pos).toBe(drawingPositions(editor.session.state.doc)[2])
	})

	it("moves one step forward and backward over the next drawing", async () => {
		const opened = await pagedEditor(three)
		const { editor } = opened

		select(editor, 0)
		expect(await run(editor, { type: "drawing.order", to: "forward" })).toBe(true)
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([2001, 2000, 3000])

		select(editor, 2)
		expect(await run(editor, { type: "drawing.order", to: "backward" })).toBe(true)
		// No z order between the second and the first: the first goes up one.
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([2002, 2000, 2001])
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([2001, 2000, 3000])
	})

	it("raises the drawings above where there is no z order between neighbours", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 5)}${shape(2, 5)}${shape(3, 6)}</w:p>`))
		const { editor } = opened

		select(editor, 0)
		expect(await run(editor, { type: "drawing.order", to: "forward" })).toBe(true)
		// The order is second, first, third: each above the one before it.
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([6, 5, 7])
	})

	it("orders drawings behind the text among themselves only, and not inline ones", async () => {
		const opened = await pagedEditor(docx(`<w:p>${shape(1, 1000, "", true)}${shape(2, 2000)}${shape(3, 500, "", true)}</w:p>`))
		const { editor } = opened

		select(editor, 2)
		expect(await run(editor, { type: "drawing.order", to: "front" })).toBe(true)
		expect(relativeHeights((await saved(editor, opened)).xml)).toEqual([1000, 2000, 1001])
		expect((await saved(editor, opened)).xml).toContain("z-index:-1001")

		select(editor, 1)
		expect(await run(editor, { type: "drawing.wrap", mode: "inline" })).toBe(true)
		expect(editor.snapshot().enabled["drawing.order"]).toBe(false)
	})
})

describe("docx new objects after a page setup change", () => {
	// A PNG header of a width x height picture.
	const png = (width: number, height: number): Uint8Array => {
		const out = new Uint8Array(33)
		const view = new DataView(out.buffer)

		out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
		view.setUint32(16, width)
		view.setUint32(20, height)
		out.set([8, 6], 24)

		return out
	}
	// The extent (inches) a picture of `width` x `height` pixels takes at `pos` after `commands`.
	const inserted = async (commands: readonly DocxEditorCommand[], width: number, height: number, pos = 2): Promise<number[]> => {
		const { editor } = await pagedEditor(docx(p("One") + p("Two")))

		caret(editor, pos)

		for (const command of commands) expect(await run(editor, command)).toBe(true)

		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(width, height)) as number })).toBe(true)

		const node = editor.session.state.doc.nodeAt(drawingPositions(editor.session.state.doc)[0] ?? -1)
		const overrides = node?.attrs["overrides"] as { cx: number; cy: number }

		return [overrides.cx, overrides.cy].map(value => Math.round((value / 914400) * 100) / 100)
	}

	it("fits a picture into the page as it is set up now", async () => {
		const landscape: DocxEditorCommand = { type: "page.setup", orientation: "landscape" }
		const columns: DocxEditorCommand = { type: "page.setup", columns: { count: 2, space: 720 } }

		expect(await inserted([], 1500, 3000)).toEqual([4.5, 9])
		expect(await inserted([landscape], 1500, 3000)).toEqual([3.25, 6.5])
		expect(await inserted([landscape], 4000, 2000)).toEqual([9, 4.5])
		expect(await inserted([columns], 4000, 2000)).toEqual([3, 1.5])
	})

	it("fits a picture in a header into the page's text, across its columns", async () => {
		const { editor } = await pagedEditor(docx(p("One")))

		caret(editor, 2)
		expect(await run(editor, { type: "page.setup", columns: { count: 2, space: 720 } })).toBe(true)
		expect(editHeader(editor, "header", 0)).toBe(true)
		await settleAll(editor)
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(4000, 2000)) as number })).toBe(true)

		const doc = editor.session.state.doc

		expect(doc.nodeAt(drawingPositions(doc)[0] ?? -1)?.attrs["overrides"]).toMatchObject({ cx: 6.5 * 914400, cy: 3.25 * 914400 })
		editor.dispose()
	})

	it("fits a picture into the section a break put it in, also where two share a page", async () => {
		const split: DocxEditorCommand = { type: "insert.sectionBreak", kind: "continuous" }
		const columns: DocxEditorCommand = { type: "page.setup", columns: { count: 2, space: 720 } }
		const { editor } = await pagedEditor(docx(p("One") + p("Two")))

		caret(editor, 2)
		expect(await run(editor, split)).toBe(true)
		expect(await run(editor, columns)).toBe(true)

		const media = editor.addMedia(png(4000, 2000)) as number
		const doc = editor.session.state.doc

		// The caret is after the break, in the section of two columns; the start of the document is before it.
		expect(await run(editor, { type: "image.insert", media })).toBe(true)
		caret(editor, 1)
		expect(await run(editor, { type: "image.insert", media })).toBe(true)
		expect(editor.session.state.doc).not.toBe(doc)

		const widths = drawingPositions(editor.session.state.doc).map(pos =>
			((editor.session.state.doc.nodeAt(pos)?.attrs["overrides"] as { cx: number }).cx / 914400).toFixed(2)
		)

		expect(widths).toEqual(["6.50", "3.00"])
	})
})
