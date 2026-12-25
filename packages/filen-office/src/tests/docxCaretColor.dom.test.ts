// @vitest-environment happy-dom
import { TextSelection } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import type { PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxTextStyle } from "../dom/docx/protocol"
import { EditSurface } from "../react/docx/edit/surface"
import { DocxMediaCache } from "../react/docx/media"
import { emptyDocxSession } from "./docxDocumentStubs.dom"
import { FIXTURE_STYLE } from "./docxPageFixture"
import { buildDocx } from "./docxSynthetic"
import { pagedEditor } from "./pagedDomFixtures"

// The caret is drawn in the text's colour where the text stands on a dark fill, and in the default (black) elsewhere.

const shd = (fill: string): string => `<w:shd w:val="clear" w:color="auto" w:fill="${fill}"/>`
const para = (text: string, rPr = "", pPr = ""): string =>
	`<w:p><w:pPr>${pPr}${rPr === "" ? "" : `<w:rPr>${rPr}</w:rPr>`}</w:pPr>${text === "" ? "" : `<w:r><w:rPr>${rPr}</w:rPr><w:t>${text}</w:t></w:r>`}</w:p>`
const table = (tcPr: string, body: string): string =>
	'<w:tbl><w:tblPr><w:tblW w:w="3000" w:type="dxa"/></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/></w:tblGrid>' +
	`<w:tr><w:trPr><w:trHeight w:val="3000" w:hRule="exact"/></w:trPr><w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/>${tcPr}</w:tcPr>${body}</w:tc></w:tr></w:tbl>`
const color = (value: string): string => `<w:color w:val="${value}"/>`
const SOLID = (value: string): string => `<a:solidFill><a:srgbClr val="${value}"/></a:solidFill>`
// A shape holding `content`, 1 in from the page's left and 2 in from its top: `fill` in its wps:spPr.
const shape = (fill: string, content: string): string =>
	'<w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
	'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1828800</wp:posOffset></wp:positionV>' +
	'<wp:extent cx="2880000" cy="1440000"/><wp:wrapNone/><wp:docPr id="5" name="Shape"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr txBox="1"/>' +
	`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="2880000" cy="1440000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>${fill}</wps:spPr>` +
	`<wps:txbx><w:txbxContent>${content}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r></w:p>`

// The position inside the document's `index`th paragraph, `offset` characters in.
function inside(editor: PagedEditor, index: number, offset: number): number {
	const found: number[] = []

	editor.state.doc.descendants((node, pos) => {
		if (node.isTextblock) found.push(pos + 1)
	})

	return (found[index] ?? 0) + offset
}

function styles(editor: PagedEditor): DocxTextStyle[] {
	return Array.from({ length: editor.layout.styles.count }, (_, id) => ({
		...FIXTURE_STYLE,
		color: editor.layout.styleInfo[id]?.color ?? ""
	}))
}

// The caret's --fo-caret with the caret `offset` characters into each paragraph of `body` (`box`: of its first text
// box), "" for the default.
async function carets(body: string, offset = 1, box = false): Promise<string[]> {
	const { editor, context } = await pagedEditor(buildDocx({ body }))

	if (box)
		expect(
			editor.enterStory(
				context.model.stories.findIndex(story => story.kind === "textbox"),
				0
			)
		).toBe(true)

	const surface = new EditSurface(editor)
	const layer = document.createElement("div")
	const session = emptyDocxSession()
	const out: string[] = []
	let count = 0

	editor.state.doc.descendants(node => {
		if (node.isTextblock) count++
	})
	surface.mount(0, document.createElement("div"), layer)
	surface.update([], { session, media: new DocxMediaCache(session), tables: { styles: styles(editor), decorations: [], links: [] } })

	for (let index = 0; index < count; index++) {
		editor.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, inside(editor, index, offset))))
		surface.draw()

		const caret = layer.querySelector<HTMLElement>(".fo-docx-caret")

		if (caret === null) throw new Error("no caret")

		out.push(caret.style.getPropertyValue("--fo-caret"))
	}

	surface.dispose()
	editor.dispose()

	return out
}

describe("caret colour", () => {
	it("follows light text on dark fills and stays the default on light ones", async () => {
		expect(
			await carets(
				para("plain") +
					table(shd("000000"), para("cell")) +
					para("shaded", "", shd("1F3864")) +
					para("marked", '<w:highlight w:val="darkBlue"/>') +
					para("light", "", shd("FFF2CC"))
			)
		).toEqual(["", "#FFFFFF", "#FFFFFF", "#FFFFFF", ""])
	})

	it("follows a colour given to text on a dark fill, not one on the white page", async () => {
		expect(
			await carets(
				para("pale", color("FFFF00")) +
					para("white", color("FFFFFF")) +
					table(shd("203864"), para("header", color("FFFFFF")) + para("accent", color("FFC000"))) +
					// The light highlight is what lies behind the text.
					table(shd("000000"), para("lit", color("FFFFFF") + '<w:highlight w:val="yellow"/>'))
			)
		).toEqual(["", "", "#FFFFFF", "#FFC000", ""])
	})

	it("reads the paragraph mark where a line has no text", async () => {
		expect(await carets(para("") + table(shd("000000"), para("") + para("", color("FFC000"))) + para("", color("FFFFFF")), 0)).toEqual([
			"",
			"#FFFFFF",
			"#FFC000",
			""
		])
	})

	it("takes the text under the caret of a sideways line", async () => {
		const run = (text: string, value: string): string => `<w:r><w:rPr>${color(value)}</w:rPr><w:t>${text}</w:t></w:r>`

		expect(
			await carets(
				table(`${shd("000000")}<w:textDirection w:val="btLr"/>`, `<w:p>${run("aaaaaa", "FFFFFF")}${run("bbbbbb", "FFC000")}</w:p>`),
				8
			)
		).toEqual(["#FFC000"])
	})

	it("follows light text in a dark shape, whose fill the drawing paints", async () => {
		const white = para("typed", color("FFFFFF"))

		expect(await carets(shape(SOLID("1F3864"), white + para("", color("FFC000"))), 0, true)).toEqual(["#FFFFFF", "#FFC000"])
		expect(await carets(shape('<a:solidFill><a:schemeClr val="accent1"/></a:solidFill>', white), 1, true)).toEqual(["#FFFFFF"])
		expect(await carets(shape(SOLID("FFF2CC"), white), 1, true)).toEqual([""])
		expect(await carets(shape("<a:noFill/>", white), 1, true)).toEqual([""])
	})

	it("takes the text under the caret of upright text on a sideways page", async () => {
		const plain = (text: string): string => `<w:r><w:t>${text}</w:t></w:r>`
		const marked = `<w:r><w:rPr>${color("FFFFFF")}<w:highlight w:val="black"/></w:rPr><w:t>marked</w:t></w:r>`
		const body = `${shape("<a:noFill/>", `<w:p>${plain("before")}${marked}${plain("after")}</w:p>`)}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:textDirection w:val="tbRl"/></w:sectPr>`

		expect(await carets(body, 3, true)).toEqual([""])
		expect(await carets(body, 9, true)).toEqual(["#FFFFFF"])
		expect(await carets(body, 15, true)).toEqual([""])
	})

	it("keeps the default until the page's styles are known", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: para("dark", "", shd("000000")) }))
		const surface = new EditSurface(editor)
		const layer = document.createElement("div")
		const session = emptyDocxSession()

		surface.mount(0, document.createElement("div"), layer)
		surface.draw()

		const caret = layer.querySelector<HTMLElement>(".fo-docx-caret")

		expect(caret?.style.getPropertyValue("--fo-caret")).toBe("")
		surface.update([], { session, media: new DocxMediaCache(session), tables: { styles: styles(editor), decorations: [], links: [] } })
		surface.draw()
		expect(caret?.style.getPropertyValue("--fo-caret")).toBe("#FFFFFF")
		expect(caret?.style.left).not.toBe("")
		surface.dispose()
		editor.dispose()
	})
})
