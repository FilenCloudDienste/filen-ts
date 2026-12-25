import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { ZipArchive, bytesSource, type PartBytes } from "@filen/office/core/opc"
import { decodeUtf8, parseXml } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
import { convertText } from "../core/convert/text/index"
import { translateOdt } from "../core/odt/index"
import { blipEffects } from "../core/odt/write/drawings"
import { releasedPictures } from "../core/odt/write/pictures"
import { OdtWriteRefusal, proveOdtWritten, writeOdt } from "../core/odt/write/writer"
import { exifJpeg, odtBytes, type OdtParts } from "./odtFixtures"
import {
	editOdt,
	enterStory,
	firstText,
	odtEditsOf,
	odtSource,
	paragraphAt,
	saveOdt,
	zipPartText,
	type OdtEditing
} from "./odtWriteFixtures"
import { PNG, paragraphs } from "./rtfWriteFixtures"
import { RtfAborted, jobOf } from "../core/rtf/turns"

// Drawings an edit makes or changes in an ODF text document: shapes as custom shapes of their preset, text boxes as
// frames holding their text, pictures turned (draw:transform), cropped (fo:clip of the picture's own size), mirrored
// (style:mirror) and placed or wrapped as floating frames; each read back as the edit has it.

const BODY = "<text:p>One two</text:p><text:p>Three</text:p>"
const GROUP =
	'<draw:g draw:style-name="g" text:anchor-type="paragraph"><draw:rect svg:x="1cm" svg:y="1cm" svg:width="1cm" svg:height="1cm"/><draw:rect svg:x="3cm" svg:y="1cm" svg:width="1cm" svg:height="1cm"/></draw:g>'
const TEXT_BOX = (text: string): string =>
	`<draw:frame svg:width="2cm" svg:height="1cm"><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>`
const ALIGNED_GROUP: OdtParts = {
	automatic:
		'<style:style style:name="g" style:family="graphic"><style:graphic-properties style:wrap="run-through" style:horizontal-pos="right" style:horizontal-rel="page"/></style:style>',
	body: `<text:p>One ${GROUP} two</text:p><text:p>Three</text:p>`
}

async function editing(parts: OdtParts = { body: BODY }, format: "docx" | "odt" = "odt"): Promise<OdtEditing> {
	const opened = await editOdt(odtBytes(parts), { format })
	const first = paragraphs(opened.session.state.doc)[0]

	if (first === undefined) throw new Error("no paragraph")

	opened.session.dispatch(opened.session.state.tr.setSelection(TextSelection.create(opened.session.state.doc, first.pos + 4)))

	return opened
}

async function run(opened: OdtEditing, command: DocxEditorCommand): Promise<void> {
	expect(await opened.editor.execute(command)).toBe(true)
}

// A picture inserted where the caret is, selected.
async function picture(opened: OdtEditing): Promise<void> {
	const at = opened.session.state.selection.from
	const media = opened.session.context.media.add(PNG)

	if (media === undefined) throw new Error("no picture")

	await run(opened, { type: "image.insert", media })
	opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
}

// The saved file's content.xml and styles.xml, and its translation read back.
async function saved(opened: OdtEditing): Promise<{ content: string; styles: string; document: string }> {
	const bytes = (await saveOdt(opened)).bytes
	const read = await translateOdt(bytesSource(bytes))

	if (!read.ok) throw new Error(read.message)

	return {
		content: await zipPartText(bytes),
		styles: await zipPartText(bytes, "styles.xml"),
		document: decodeUtf8(read.translation.parts.get("word/document.xml") as Uint8Array)
	}
}

// The source's first drawing, selected.
function selectDrawing(opened: OdtEditing): void {
	let at = -1

	opened.session.state.doc.descendants((node, pos) => {
		if (node.type.name === "drawing") at = pos

		return at < 0
	})

	if (at < 0) throw new Error("no drawing")

	opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
}

// A picture of graphic properties `graphic` (paragraph-anchored where `floating`), its picture a camera JPEG of 40 × 20
// px (30 × 15 pt) whose frame header follows a long EXIF segment.
function sourcePicture(graphic: string, floating = false): OdtParts {
	const place = floating ? 'text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm"' : 'text:anchor-type="as-char"'

	return {
		automatic: `<style:style style:name="fr1" style:family="graphic"><style:graphic-properties ${graphic}/></style:style>`,
		body: `<text:p>One <draw:frame draw:style-name="fr1" draw:name="Image1" ${place} svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.jpg"/></draw:frame> two</text:p><text:p>Three</text:p>`,
		extra: [{ name: "Pictures/a.jpg", data: exifJpeg(40, 20, 20_000) }]
	}
}

// A JPEG of 40 × 20 px whose frame header lies past the first MiB (seventeen full application segments before it).
function farJpeg(): Uint8Array {
	const segment = 65_537
	const out = new Uint8Array(2 + 17 * segment + 4)

	out.set([0xff, 0xd8])

	for (let k = 0; k < 17; k++) out.set([0xff, 0xe2, 0xff, 0xff], 2 + k * segment)

	return Uint8Array.from([...out.subarray(0, out.length - 4), ...exifJpeg(40, 20, 16).subarray(2)])
}

// Two camera JPEGs neither cropped by the source, `plain` and `crop` (last: the one selectDrawing selects); how often a
// save asks the source for each.
async function twoPictures(): Promise<{ opened: OdtEditing; reads: () => Promise<{ plain: number; crop: number }> }> {
	const frame = (name: string): string =>
		`<draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/${name}"/></draw:frame>`
	const opened = await editing({
		body: `<text:p>One ${frame("plain.jpg")} two ${frame("crop.jpg")}</text:p><text:p>Three</text:p>`,
		extra: [
			{ name: "Pictures/plain.jpg", data: exifJpeg(40, 20, 20_000) },
			{ name: "Pictures/crop.jpg", data: exifJpeg(40, 20, 20_000) }
		]
	})
	const reads = async (): Promise<{ plain: number; crop: number }> => {
		const get = vi.spyOn(opened.source.archive, "get")

		try {
			const { content } = await saved(opened)

			expect(content).toContain('fo:clip="rect(3.75pt, 0pt, 0pt, 15pt)"')

			const names = get.mock.calls.map(call => call[0])

			return {
				plain: names.filter(name => name === "Pictures/plain.jpg").length,
				crop: names.filter(name => name === "Pictures/crop.jpg").length
			}
		} finally {
			get.mockRestore()
		}
	}

	return { opened, reads }
}

function graphicStyle(content: string, name: string): string {
	return new RegExp(`<style:style style:name="${name}" style:family="graphic"[^>]*>(.*?)</style:style>`, "u").exec(content)?.[1] ?? ""
}

describe("ODT writer: new and changed drawings", () => {
	it("writes a new shape as a custom shape of its preset in front of the text, in the default theme's colours", async () => {
		const opened = await editing()

		await run(opened, { type: "shape.insert", preset: "rect" })

		// The edit states the colours itself: the translation has no theme its style references could name.
		const edited = decodeUtf8((await odtEditsOf(opened)).parts.get("word/document.xml") as Uint8Array)

		expect(edited).toContain(
			'<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="2F528F"/>'
		)

		const { content, document } = await saved(opened)
		const shape = /<draw:custom-shape draw:style-name="(\w+)"[^>]*>(.*?)<\/draw:custom-shape>/u.exec(content)

		expect(shape?.[0]).toMatch(/text:anchor-type="paragraph" svg:x="19\.992205pt" svg:y="0pt" svg:width="72pt" svg:height="72pt"/u)
		expect(shape?.[2]).toBe('<draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/>')
		expect(graphicStyle(content, shape?.[1] ?? "")).toContain(
			'draw:fill="solid" draw:fill-color="#4472c4" draw:stroke="solid" svg:stroke-color="#2f528f" svg:stroke-width="1pt" style:wrap="run-through" style:run-through="foreground"'
		)
		expect(document).toContain('<a:prstGeom prst="rect">')
		expect(document).toContain('<a:solidFill><a:srgbClr val="4472C4"/></a:solidFill><a:ln w="12700">')
	})

	it("writes a preset ODF names no type for under LibreOffice's ooxml name, turned, and reads the preset back", async () => {
		const opened = await editing()

		await run(opened, { type: "shape.insert", preset: "rightArrow" })
		await run(opened, { type: "drawing.rotate", by: 90 })

		const { content, document } = await saved(opened)

		expect(content).toContain('draw:type="ooxml-rightArrow"')
		expect(content).toContain('draw:transform="rotate (-1.5707963267948966) translate (91.992205pt 0pt)"')
		expect(document).toContain('<a:prstGeom prst="rightArrow">')
		expect(document).toMatch(/<a:xfrm rot="5400000">/u)
	})

	it("writes a line's arrowhead as a marker of the document's styles", async () => {
		const opened = await editing()

		await run(opened, { type: "shape.insert", preset: "lineArrow" })

		const { content, styles, document } = await saved(opened)

		expect(styles).toContain(
			'<draw:marker draw:name="Arrow" draw:display-name="Arrow" svg:viewBox="0 0 20 20" svg:d="M10 0L20 20H0Z"/>'
		)
		expect(content).toContain('draw:marker-end="Arrow" draw:marker-end-width="6pt" draw:marker-end-center="false"')
		expect(document).toContain('<a:tailEnd type="triangle"/>')
	})

	it("writes a text box as a frame holding its text, growing with it", async () => {
		const opened = await editing()

		await run(opened, { type: "textBox.insert", text: "Hello\nWorld" })

		const { content, document } = await saved(opened)

		expect(content).toMatch(
			/<draw:frame draw:style-name="\w+" draw:name="Frame1" text:anchor-type="paragraph" svg:x="[\d.]+pt" svg:y="0pt" svg:width="144pt" draw:z-index="\d+"><draw:text-box fo:min-height="[\d.]+pt"><text:p>Hello<\/text:p><text:p>World<\/text:p><\/draw:text-box><\/draw:frame>/u
		)
		expect(content).toContain('fo:border="0.5pt solid #000000"')
		expect(document).toContain('<wps:cNvSpPr txBox="1"/>')
		expect(document).toMatch(/<w:txbxContent>.*Hello.*World.*<\/w:txbxContent>/u)
	})

	it("writes a turned picture with draw:transform", async () => {
		const opened = await editing()

		await picture(opened)
		await run(opened, { type: "drawing.rotate", by: 90 })

		const { content, document } = await saved(opened)

		expect(content).toContain(
			'text:anchor-type="as-char" svg:width="1.5pt" svg:height="1.5pt" draw:transform="rotate (-1.5707963267948966) translate (1.5pt 0pt)"'
		)
		expect(document).toContain('<a:xfrm rot="5400000">')
	})

	it("writes a picture's crop as fo:clip of the picture's own size", async () => {
		const opened = await editing()

		await picture(opened)
		await run(opened, { type: "drawing.crop", left: 25000, top: 0, right: 0, bottom: 10000 })

		const { content, document } = await saved(opened)

		// 2 px at 96 dpi: 1.5 pt a side.
		expect(content).toContain('fo:clip="rect(0pt, 0pt, 0.15pt, 0.375pt)"')
		expect(document).toContain('<a:srcRect l="25000" b="10000"/>')
	})

	it("writes a floating picture where it was placed, its wrap and its distance from the text", async () => {
		const opened = await editing()

		await picture(opened)
		await run(opened, { type: "drawing.wrap", mode: "square" })

		const { content, document } = await saved(opened)
		const frame = /<draw:frame draw:style-name="(\w+)"[^>]*>/u.exec(content)

		expect(frame?.[0]).toContain('text:anchor-type="paragraph" svg:x="19.992205pt" svg:y="0pt"')
		expect(graphicStyle(content, frame?.[1] ?? "")).toContain(
			'style:wrap="parallel" fo:margin-top="0pt" fo:margin-bottom="0pt" fo:margin-left="9pt" fo:margin-right="9pt" style:horizontal-pos="from-left" style:horizontal-rel="paragraph" style:vertical-pos="from-top" style:vertical-rel="paragraph"'
		)
		expect(document).toContain('<wp:wrapSquare wrapText="bothSides"/>')
	})

	it("writes a picture behind the text as running through in the background", async () => {
		const opened = await editing()

		await picture(opened)
		await run(opened, { type: "drawing.wrap", mode: "behind" })

		const { content, document } = await saved(opened)

		expect(content).toContain('style:wrap="run-through" style:run-through="background"')
		expect(document).toContain('behindDoc="1"')
	})

	it("keeps a mirrored picture mirrored when it is changed", async () => {
		const opened = await editing({
			automatic:
				'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties style:mirror="horizontal"/></style:style>',
			body: '<text:p>One <draw:frame draw:style-name="fr1" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame> two</text:p><text:p>Three</text:p>',
			extra: [{ name: "Pictures/a.png", data: PNG }]
		})
		let at = -1

		opened.session.state.doc.descendants((node, pos) => {
			if (node.type.name === "drawing") at = pos

			return at < 0
		})
		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
		await run(opened, { type: "drawing.resize", cx: 720_000, cy: 720_000 })

		const { content, document } = await saved(opened)

		expect(content).toContain('style:mirror="horizontal"')
		expect(content).toContain('svg:width="56.692913pt"')
		expect(document).toMatch(/<a:xfrm flipH="1">/u)
	})

	// LibreOffice draws fo:border round a picture whose style has a parent, draw:stroke round one whose style has none.
	it.each([
		["resized", { type: "drawing.resize", cx: 720_000, cy: 720_000 }],
		["moved", { type: "drawing.position", x: 254_000, y: 127_000 }],
		["cropped", { type: "drawing.crop", left: 50000, top: 25000, right: 0, bottom: 0 }]
	] as const)("keeps the border of a %s picture", async (_, command) => {
		const opened = await editing(sourcePicture('fo:border="2pt solid #ff0000" style:wrap="none"', true))

		selectDrawing(opened)
		await run(opened, command)

		const { content, document } = await saved(opened)
		const frame = /<draw:frame draw:style-name="(\w+)"/u.exec(content)?.[1] ?? ""

		// The source's frame with its style, or a copy of that.
		expect(graphicStyle(content, frame)).toContain('fo:border="2pt solid #ff0000"')
		expect(document.match(/<a:ln\b.*?<\/a:ln>/gu)).toEqual([
			'<a:ln w="25400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>'
		])
	})

	it("saves a resized picture whose stroke has line ends", async () => {
		const opened = await editing(
			sourcePicture(
				'draw:stroke="solid" svg:stroke-width="1pt" svg:stroke-color="#00ff00" draw:marker-start="Arrow" style:wrap="none"'
			)
		)

		selectDrawing(opened)
		await run(opened, { type: "drawing.resize", cx: 720_000, cy: 720_000 })
		expect((await saved(opened)).document.match(/<a:ln\b.*?<\/a:ln>/gu)).toEqual([
			'<a:ln w="12700"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln>'
		])
	})

	// Still none, it shows as the source's frame does, which stays.
	it.each<[string, DocxEditorCommand, RegExp, string]>([
		[
			"the colour",
			{ type: "drawing.outline", color: "FF0000" },
			/fo:border="0.75pt solid #FF0000"/iu,
			'<a:ln w="9525"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'
		],
		["the width", { type: "drawing.outline", width: 6350 }, /<draw:frame draw:style-name="fr1" /u, "<a:noFill/></a:ln>"],
		["a width of nothing", { type: "drawing.outline", width: 0 }, /<draw:frame draw:style-name="fr1" /u, "<a:noFill/></a:ln>"],
		[
			"both",
			{ type: "drawing.outline", color: "FF0000", width: 25_400 },
			/fo:border="2pt solid #FF0000"/iu,
			'<a:ln w="25400"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'
		]
	])("saves %s set of an inline picture's outline that is none of a width, as Word writes it", async (_name, command, written, line) => {
		const opened = await editing(sourcePicture('fo:border="0.01042in none"'))

		selectDrawing(opened)
		await run(opened, command)

		const { content, document } = await saved(opened)

		expect(content).toMatch(written)
		expect(document.match(/<a:ln\b.*?<\/a:ln>/gu)).toEqual([expect.stringContaining(line)])
	})

	it.each(["dynamic", "biggest"])("saves a page setup beside a group of %s wrap", async wrap => {
		const group = GROUP.replace('svg:x="1cm"', 'svg:x="8cm"').replace('svg:x="3cm"', 'svg:x="9.5cm"')
		const opened = await editOdt(
			odtBytes({
				automatic: `<style:style style:name="g" style:family="graphic"><style:graphic-properties style:wrap="${wrap}" style:horizontal-rel="paragraph"/></style:style>`,
				body: `<text:p>One ${group} two</text:p><text:p>Three</text:p>`
			})
		)

		await run(opened, { type: "page.setup", orientation: "landscape" })
		expect(await zipPartText((await saveOdt(opened)).bytes)).toContain(group)
	})

	it.each([
		["two text boxes", TEXT_BOX("aa") + TEXT_BOX("bb"), 1],
		[
			"a text box after a shape that can hold text",
			`<draw:rect svg:width="1cm" svg:height="1cm"><text:p/></draw:rect>${TEXT_BOX("bb")}`,
			1
		],
		[
			"a shape's text",
			'<draw:g><draw:rect svg:width="1cm" svg:height="1cm"><text:p>bb</text:p></draw:rect></draw:g><draw:rect svg:width="1cm" svg:height="1cm"/>',
			0
		],
		["one text box", `${TEXT_BOX("bb")}<draw:rect svg:width="1cm" svg:height="1cm"/>`, 0]
	])("saves text typed in an aligned group: %s", async (_, members, nth) => {
		const group = GROUP.replace(/<draw:rect.*<\/draw:g>/u, `${members}</draw:g>`)
		const opened = await editOdt(odtBytes({ ...ALIGNED_GROUP, body: `<text:p>One ${group} two</text:p><text:p>Three</text:p>` }))
		const { editor } = opened

		enterStory(opened, "textbox", nth)
		editor.dispatch(editor.state.tr.insertText("Z", firstText(editor.state.doc) + 1))
		expect(await zipPartText((await saveOdt(opened)).bytes)).toContain("<text:p>bZb</text:p>")
	})

	it("offers no text in the empty shapes of a group read as one drawing, and saves the text beside it", async () => {
		const empty = '<draw:rect svg:width="1cm" svg:height="1cm"><text:p/></draw:rect>'

		for (const group of [
			GROUP.replace(/<draw:rect.*<\/draw:g>/u, `${empty}${empty.replace("<text:p/>", "<text:p><text:span/></text:p>")}</draw:g>`),
			`<draw:g text:anchor-type="as-char">${empty}${empty}</draw:g>`
		]) {
			const opened = await editOdt(odtBytes({ ...ALIGNED_GROUP, body: `<text:p>One ${group} two</text:p><text:p>Three</text:p>` }))

			expect(opened.editor.edits.model.stories.filter(story => story?.kind === "textbox")).toEqual([])
			opened.session.dispatch(opened.session.state.tr.insertText("Z", firstText(opened.session.state.doc)))
			expect(await zipPartText((await saveOdt(opened)).bytes)).toContain(group)
		}
	})

	// Read as one group drawing: the save has no form for it placed, sized or turned otherwise.
	it.each([
		["aligned", ALIGNED_GROUP],
		["in the line", { body: `<text:p>One ${GROUP.replace(/<draw:g [^>]*>/u, '<draw:g text:anchor-type="as-char">')} two</text:p>` }]
	])("offers no other place, size or turn for a group %s", async (_, parts) => {
		const opened = await editOdt(odtBytes(parts))

		selectDrawing(opened)
		expect(opened.editor.snapshot().context.drawing).toMatchObject({
			kind: "group",
			placeable: false,
			resizable: false,
			rotatable: false
		})

		for (const command of [
			{ type: "drawing.position", x: 254_000, y: 127_000 },
			{ type: "drawing.resize", cx: 720_000, cy: 720_000 },
			{ type: "drawing.rotate", by: 90 }
		] as const) {
			expect(opened.editor.canExecute(command.type)).toBe(false)
			expect(await opened.editor.execute(command)).toBe(false)
		}

		expect(opened.editor.canExecute("drawing.wrap")).toBe(parts === ALIGNED_GROUP)
	})

	it.each([
		["", (inner: string) => `<text:p>${inner}</text:p>`],
		[
			" in a table's cell",
			(inner: string) =>
				`<table:table><table:table-column/><table:table-row><table:table-cell><text:p>${inner}</text:p></table:table-cell></table:table-row></table:table><text:p>end</text:p>`
		]
	])("takes an aligned group%s apart, its members where it shows them, and turns one", async (_name, wrap) => {
		const opened = await editOdt(odtBytes({ ...ALIGNED_GROUP, body: wrap(`One ${GROUP} two`) }))

		selectDrawing(opened)
		await run(opened, { type: "drawing.ungroup" })
		selectDrawing(opened)
		await run(opened, { type: "drawing.rotate", by: 90 })

		const { content, document } = await saved(opened)
		const places = [...document.matchAll(/<wp:positionH [^>]*><wp:posOffset>(-?\d+)/gu)].map(match => Number(match[1]))

		expect(content).not.toContain("<draw:g")
		expect(places).toHaveLength(2)
		// 2 cm apart, as in it.
		expect(Math.abs((places[1] ?? 0) - (places[0] ?? 0) - 720_000)).toBeLessThan(200)
		expect(document).toContain('rot="5400000"')
	})

	it.each(["center", "right"])("keeps an aligned group anchored to the page, its paragraph written anew, %s", async align => {
		const page = GROUP.replace('anchor-type="paragraph"', 'anchor-type="page"')
		const automatic = (ALIGNED_GROUP.automatic ?? "").replace('"right"', `"${align}"`)

		for (const before of ["", "<text:p>Before</text:p>"]) {
			const opened = await editOdt(odtBytes({ automatic, body: `${before}${page}<text:p>Text</text:p>` }))
			const { session } = opened
			const own = paragraphAt(opened, before === "" ? 0 : 1)

			// At its end, past the group's drawings, then before them.
			session.dispatch(session.state.tr.insertText("x", own + (session.state.doc.nodeAt(own)?.nodeSize ?? 0) - 1))
			session.dispatch(session.state.tr.setSelection(TextSelection.create(session.state.doc, own + 1)))

			const pressed = splitParagraph(session.state, session.formats)

			expect(pressed !== null && session.dispatch(pressed)).toBe(true)

			const { content, document } = await saved(opened)

			expect(content).toContain("<draw:g ")
			expect(document.match(/<wp:anchor /gu)).toHaveLength(2)
		}
	})

	it.each([
		["group", GROUP],
		[
			"picture",
			'<draw:frame draw:style-name="g" text:anchor-type="paragraph" svg:width="5cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.png"/></draw:frame>'
		],
		["shape", '<draw:rect draw:style-name="g" text:anchor-type="paragraph" svg:width="5cm" svg:height="1cm"/>'],
		["text box", TEXT_BOX("in").replace("<draw:frame ", '<draw:frame draw:style-name="g" text:anchor-type="paragraph" ')]
	])("keeps the side a %s of optimal wrapping leaves its text where it is put in a narrower place", async (_name, drawing) => {
		for (const wrap of ["dynamic", "biggest"])
			for (const align of ["right", "center"]) {
				const opened = await editOdt(
					odtBytes({
						automatic: `<style:style style:name="g" style:family="graphic"><style:graphic-properties style:wrap="${wrap}" style:horizontal-pos="${align}" style:vertical-pos="from-top" style:horizontal-rel="paragraph" style:vertical-rel="paragraph"/></style:style><style:style style:name="T" style:family="table"><style:table-properties style:width="6cm" table:align="left"/></style:style>`,
						body: `<text:p>One</text:p><text:p>${drawing}Two</text:p><table:table table:style-name="T"><table:table-column/><table:table-row><table:table-cell><text:p>cell</text:p></table:table-cell></table:table-row></table:table><text:p>End</text:p>`,
						extra: [{ name: "Pictures/a.png", data: PNG }]
					})
				)
				const { session } = opened
				const own = paragraphAt(opened, 1)
				const end = own + (session.state.doc.nodeAt(own)?.nodeSize ?? 0) - 1
				const content = session.state.doc.slice(own + 1, end)

				session.dispatch(session.state.tr.delete(own + 1, end))
				session.dispatch(session.state.tr.replace(paragraphAt(opened, 2) + 1, paragraphAt(opened, 2) + 1, content))

				const { document } = await saved(opened)

				expect(document.slice(document.indexOf("<w:tbl>"))).toMatch(/<wp:wrap(?:Square wrapText="(?:left|right)"|TopAndBottom)/u)
			}
	})

	it("saves the description and the wrapping of an aligned group in its own element", async () => {
		const opened = await editOdt(odtBytes(ALIGNED_GROUP))

		selectDrawing(opened)
		await run(opened, { type: "drawing.altText", text: "Logo" })
		await run(opened, { type: "drawing.wrap", mode: "topAndBottom" })

		const { content, document } = await saved(opened)

		expect(content).toContain(`><svg:desc>Logo</svg:desc>${GROUP.slice(GROUP.indexOf(">") + 1)}`)
		expect(content).toContain('style:wrap="none"')
		expect(document.match(/<wp:anchor /gu)).toHaveLength(1)
		expect(document).toContain("<wp:wrapTopAndBottom")
		expect(document).toContain('descr="Logo"')
	})

	it("saves the description of a group in the line, and an aligned one put there", async () => {
		const inline = await editOdt(
			odtBytes({ body: `<text:p>One ${GROUP.replace(/<draw:g [^>]*>/u, '<draw:g text:anchor-type="as-char">')} two</text:p>` })
		)

		selectDrawing(inline)
		await run(inline, { type: "drawing.altText", text: "Logo" })
		expect((await saved(inline)).content).toContain('<draw:g text:anchor-type="as-char"><svg:desc>Logo</svg:desc>')

		const aligned = await editOdt(odtBytes(ALIGNED_GROUP))

		selectDrawing(aligned)
		await run(aligned, { type: "drawing.wrap", mode: "inline" })
		expect((await saved(aligned)).document).toContain("<wp:inline ")
	})

	it.each([
		[
			"a shape whose outline does not evaluate",
			'<draw:custom-shape text:anchor-type="paragraph" svg:width="2cm" svg:height="1cm"><text:p>inside</text:p><draw:enhanced-geometry svg:viewBox="0 0 100 100" draw:enhanced-path="M 0 ?f0 L 100 100 N"><draw:equation draw:name="f0" draw:formula="(1"/></draw:enhanced-geometry></draw:custom-shape>'
		],
		["an aligned group", GROUP]
	])("keeps %s when the text beside it is edited", async (_, drawing) => {
		const opened = await editOdt(odtBytes({ ...ALIGNED_GROUP, body: `<text:p>One ${drawing} two</text:p><text:p>Three</text:p>` }))
		const block = firstText(opened.session.state.doc)

		opened.session.dispatch(opened.session.state.tr.insertText("Z", block))
		expect(await zipPartText((await saveOdt(opened)).bytes)).toContain(drawing)
	})

	it("crops a camera JPEG the source holds, its size read past its EXIF segment", async () => {
		const opened = await editing(sourcePicture('style:wrap="none"'))

		selectDrawing(opened)
		await run(opened, { type: "drawing.crop", left: 50000, top: 25000, right: 0, bottom: 0 })

		const { content, document } = await saved(opened)

		expect(content).toContain('fo:clip="rect(3.75pt, 0pt, 0pt, 15pt)"')
		expect(document).toContain('<a:srcRect l="50000" t="25000"/>')
	})

	it("crops a newly inserted camera JPEG", async () => {
		const opened = await editing()
		const at = opened.session.state.selection.from
		const media = opened.session.context.media.add(exifJpeg(40, 20, 20_000))

		if (media === undefined) throw new Error("no picture")

		await run(opened, { type: "image.insert", media })
		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, at)))
		await run(opened, { type: "drawing.crop", left: 50000, top: 25000, right: 0, bottom: 0 })

		const { content } = await saved(opened)

		expect(content).toContain('fo:clip="rect(3.75pt, 0pt, 0pt, 15pt)"')
	})

	it("keeps a floating picture's opacity when it is moved", async () => {
		const opened = await editing(sourcePicture('draw:image-opacity="40%" style:wrap="none"', true))

		selectDrawing(opened)
		await run(opened, { type: "drawing.position", x: 254_000, y: 127_000 })

		const { content, document } = await saved(opened)
		const frame = /<draw:frame draw:style-name="(\w+)"[^>]*svg:x="20pt"[^>]*>/u.exec(content)

		expect(graphicStyle(content, frame?.[1] ?? "")).toContain('draw:image-opacity="40%"')
		expect(document).toContain('<a:alphaModFix amt="40000"/>')
	})

	it.each([
		["center", "from-top", 0, 720_000],
		["from-left", "top", 360_000, 0],
		["left", "top", 0, 0]
	])("moves a picture aligned %s, %s whose frame also states a place", async (horizontal, vertical, x, y) => {
		const opened = await editing({
			...sourcePicture(`style:horizontal-pos="${horizontal}" style:vertical-pos="${vertical}" style:wrap="none"`),
			body: '<text:p>One <draw:frame draw:style-name="fr1" draw:name="Image1" text:anchor-type="paragraph" svg:x="3cm" svg:y="2cm" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.jpg"/></draw:frame> two</text:p>'
		})

		selectDrawing(opened)
		await run(opened, { type: "drawing.position", x, y })

		const { document } = await saved(opened)

		expect([...document.matchAll(/<wp:posOffset>(-?\d+)</gu)].map(match => Number(match[1]))).toEqual([x, y])
	})

	it("reads a picture's alpha modulation and other effects off its blip", () => {
		const document = parseXml(
			new TextEncoder().encode(
				'<a:blip xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:alphaModFix amt="25000"/><a:lum bright="20000"/><a:extLst/></a:blip>'
			)
		)

		expect(blipEffects(document, document.documentElement())).toEqual({ alpha: 25000, others: ["lum"] })
	})

	it("writes a turned floating picture placed by alignment, the alignment kept", async () => {
		const opened = await editing(
			sourcePicture(
				'style:wrap="none" style:horizontal-pos="center" style:horizontal-rel="paragraph" style:vertical-pos="top" style:vertical-rel="paragraph"',
				true
			)
		)

		selectDrawing(opened)
		await run(opened, { type: "drawing.rotate", by: 90 })

		const { content, document } = await saved(opened)
		const frame = /<draw:frame draw:style-name="(\w+)"[^>]*>/u.exec(content)

		expect(frame?.[0]).toContain('draw:transform="rotate (-1.5707963267948966) translate (')
		expect(frame?.[0]).not.toContain("svg:x=")
		expect(graphicStyle(content, frame?.[1] ?? "")).toContain('style:horizontal-pos="center" style:horizontal-rel="paragraph"')
		expect(graphicStyle(content, frame?.[1] ?? "")).toContain('style:vertical-pos="top"')
		expect(document).toContain("<wp:align>center</wp:align>")
		expect(document).toMatch(/<a:xfrm rot="5400000">/u)
	})

	it("writes a mirrored, turned source shape's turn the other way, as ODF mirrors after turning", async () => {
		const opened = await editing({
			automatic:
				'<style:style style:name="gr1" style:family="graphic"><style:graphic-properties draw:fill="solid" draw:fill-color="#4472c4" draw:stroke="none" style:wrap="none"/></style:style>',
			body: '<text:p>One <draw:custom-shape draw:style-name="gr1" draw:name="Shape1" text:anchor-type="paragraph" svg:width="2cm" svg:height="1cm" draw:transform="rotate (-0.5235987755982988) translate (1cm 0cm)"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="right-arrow" draw:mirror-horizontal="true"/></draw:custom-shape> two</text:p><text:p>Three</text:p>'
		})

		selectDrawing(opened)
		await run(opened, { type: "drawing.resize", cx: 1_440_000, cy: 720_000 })

		const edited = decodeUtf8((await odtEditsOf(opened)).parts.get("word/document.xml") as Uint8Array)

		const { content, document } = await saved(opened)

		// 30° clockwise in ODF reads as 330° under DrawingML's mirror, and is written back as 30°.
		expect(edited).toContain('<a:xfrm rot="19800000" flipH="1">')
		expect(content).toMatch(
			/<draw:custom-shape [^>]*svg:width="113\.385827pt" svg:height="56\.692913pt" draw:transform="rotate \(-0\.5235987755982988\) /u
		)
		expect(content).toContain('draw:mirror-horizontal="true"')
		expect(document).toContain('<a:xfrm rot="19800000" flipH="1">')
	})

	it("still refuses a drawing ODF's frames and shapes do not hold", async () => {
		// The editor offers it in a WordprocessingML document alone.
		const opened = await editing({ body: BODY }, "docx")

		await run(opened, {
			type: "chart.insert",
			chart: "bar",
			cells: [
				[null, "A"],
				["x", 1]
			]
		})

		await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
	})

	// A gradient or hatch reads as a:gradFill or a:pattFill, which ODF's graphic style holds only through a drawing
	// resource: a moved or resized one is refused rather than saved as a flat colour.
	it.each([
		[
			"gradient",
			'<draw:gradient draw:name="G" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:angle="0" draw:border="0%"/>',
			'draw:fill="gradient" draw:fill-gradient-name="G"',
			"gradFill"
		],
		[
			"hatch",
			'<draw:hatch draw:name="H" draw:style="single" draw:color="#000000" draw:distance="0.1cm" draw:rotation="450"/>',
			'draw:fill="hatch" draw:fill-hatch-name="H"',
			"pattFill"
		]
	])("refuses to save a moved shape of a %s fill", async (_, resource, fill, element) => {
		const opened = await editing({
			styles: resource,
			automatic: `<style:style style:name="gr1" style:family="graphic"><style:graphic-properties ${fill} draw:stroke="none" style:wrap="none"/></style:style>`,
			body: '<text:p>One <draw:custom-shape draw:style-name="gr1" draw:name="Shape1" text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="2cm" svg:height="1cm"><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape> two</text:p><text:p>Three</text:p>'
		})

		selectDrawing(opened)
		await run(opened, { type: "drawing.position", x: 254_000, y: 127_000 })

		const edited = decodeUtf8((await odtEditsOf(opened)).parts.get("word/document.xml") as Uint8Array)

		expect(edited).toContain(`<a:${element}`)
		await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
	})

	it("saves a text edit in a gradient text box, the frame as the source has it", async () => {
		const opened = await editOdt(
			odtBytes({
				styles: '<draw:gradient draw:name="G" draw:style="linear" draw:start-color="#ff0000" draw:end-color="#0000ff" draw:angle="0" draw:border="0%"/>',
				automatic:
					'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties draw:fill="gradient" draw:fill-gradient-name="G"/></style:style>',
				body: '<text:p>One <draw:frame draw:style-name="fr1" draw:name="Box1" text:anchor-type="paragraph" svg:width="4cm" svg:height="2cm"><draw:text-box><text:p>box</text:p></draw:text-box></draw:frame> two</text:p><text:p>Three</text:p>'
			})
		)
		const translated = decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array)
		const edited = translated.replace(/(<w:t(?: xml:space="preserve")?>)box<\/w:t>/u, "$1text box</w:t>")

		expect(translated).toContain("<a:gradFill")
		expect(edited).not.toBe(translated)

		const content = await zipPartText(
			(await writeOdt(opened.source, { parts: new Map([["word/document.xml", new TextEncoder().encode(edited)]]) })).bytes
		)

		expect(content).toContain("text box")
		expect(content).toContain('draw:style-name="fr1"')
	})

	it("reads past the first bytes only the JPEG an edit crops, once per source", async () => {
		const { opened, reads } = await twoPictures()

		selectDrawing(opened)
		await run(opened, { type: "drawing.crop", left: 50000, top: 25000, right: 0, bottom: 0 })

		const first = await reads()

		expect(first.crop).toBeGreaterThan(first.plain)

		const second = await reads()

		expect(second.crop).toBe(second.plain)
	})

	it("reads no JPEG again that the translation found no size in, refusing its crop", async () => {
		const source = await odtSource(
			odtBytes({
				automatic:
					'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties fo:clip="rect(1pt, 0pt, 0pt, 0pt)"/></style:style>',
				body: '<text:p>One <draw:frame draw:style-name="fr1" text:anchor-type="as-char" svg:width="1cm" svg:height="1cm"><draw:image xlink:href="Pictures/a.jpg"/></draw:frame> two</text:p>',
				extra: [{ name: "Pictures/a.jpg", data: farJpeg() }]
			})
		)

		expect(source.translation.unsizedPictures?.has("Pictures/a.jpg")).toBe(true)

		const opened = await editOdt(source)

		selectDrawing(opened)
		await run(opened, { type: "drawing.crop", left: 50000, top: 25000, right: 0, bottom: 0 })

		const get = vi.spyOn(source.archive, "get")

		try {
			await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
			expect(get.mock.calls.filter(call => call[0] === "Pictures/a.jpg")).toHaveLength(0)
		} finally {
			get.mockRestore()
		}
	})
})

// A character-anchored frame of `images` (package entries, the first the one shown).
function framed(...images: string[]): string {
	return `<draw:frame text:anchor-type="as-char" svg:width="1cm" svg:height="1cm">${images.map(image => `<draw:image xlink:href="${image}"/>`).join("")}</draw:frame>`
}

// The body's top-level block `index` deleted.
function deleteBlock(opened: OdtEditing, index: number): void {
	const doc = opened.session.state.doc
	let from = 0

	for (let k = 0; k < index; k++) from += doc.child(k).nodeSize

	expect(opened.session.dispatch(opened.session.state.tr.delete(from, from + doc.child(index).nodeSize))).toBe(true)
}

// The saved package's pictures, as entries and as its manifest lists them, with its body and proof.
async function savedPictures(
	opened: OdtEditing
): Promise<{ bytes: Uint8Array; entries: string[]; listed: string[]; body: string; proof: string | undefined }> {
	const { bytes, proof } = await saveOdt(opened)
	const archive = await ZipArchive.open(bytesSource(bytes))
	const picture = /\.(?:png|jpg|svg)$/u
	const content = await zipPartText(bytes)
	const read = await translateOdt(bytesSource(bytes))

	expect(read.ok).toBe(true)

	return {
		bytes,
		entries: archive.entries.map(entry => entry.name).filter(name => picture.test(name)),
		listed: [...(await zipPartText(bytes, "META-INF/manifest.xml")).matchAll(/full-path="([^"]*)"/gu)]
			.map(match => match[1] ?? "")
			.filter(name => picture.test(name)),
		body: /<office:text>(.*)<\/office:text>/u.exec(content)?.[1] ?? "",
		proof
	}
}

describe("ODT writer: deleted pictures", () => {
	it("saves a deleted picture, its file and manifest entry gone with it, and an undo of it", async () => {
		const opened = await editing({
			body: `<text:p>One ${framed("Pictures/a.png")} two</text:p><text:p>Three</text:p>`,
			extra: [{ name: "Pictures/a.png", data: PNG }]
		})

		selectDrawing(opened)
		await run(opened, { type: "drawing.delete" })

		const after = await savedPictures(opened)

		expect(after.body).toBe("<text:p>One <text:s/>two</text:p><text:p>Three</text:p>")
		expect(after.entries).toEqual([])
		expect(after.listed).toEqual([])

		await run(opened, { type: "history.undo" })

		const undone = await savedPictures(opened)

		expect(undone.body).toContain('xlink:href="Pictures/a.png"')
		expect(undone.entries).toEqual(["Pictures/a.png"])
	})

	it("saves a deleted picture's paragraph with what was typed elsewhere, other pictures kept", async () => {
		// As Word writes them, one entry nothing named before the edit.
		const opened = await editing({
			body: `<text:p>One</text:p><text:p>${framed("media/image1.png")}</text:p><text:p>Three ${framed("media/image2.png")}</text:p>`,
			extra: [
				{ name: "media/image1.png", data: PNG },
				{ name: "media/image2.png", data: exifJpeg(40, 20, 16) },
				{ name: "media/image3.png", data: PNG }
			]
		})

		expect(opened.session.dispatch(opened.session.state.tr.insertText("typed ", 1))).toBe(true)
		deleteBlock(opened, 1)

		const after = await savedPictures(opened)

		expect(after.body).toMatch(/^<text:p>typed One<\/text:p><text:p>Three <draw:frame/u)
		expect(after.entries).toEqual(["media/image2.png", "media/image3.png"])
		expect(after.listed).toEqual(["media/image2.png", "media/image3.png"])
	})

	it("keeps a picture another frame, a header or an embedded object still names", async () => {
		const parts = (named: Partial<OdtParts>, object = ""): OdtParts => ({
			...named,
			body: `<text:p>One ${framed("Pictures/a%20b.png")} two</text:p>${named.body ?? "<text:p>Three</text:p>"}`,
			extra: [
				{ name: "Pictures/a b.png", data: PNG },
				{
					name: "Object 1/content.xml",
					data: new TextEncoder().encode(`<a xmlns:xlink="http://www.w3.org/1999/xlink">${object}</a>`)
				}
			]
		})
		const kept = async (source: OdtParts): Promise<string[]> => {
			const opened = await editing(source)

			deleteBlock(opened, 0)

			return (await savedPictures(opened)).entries
		}

		expect(await kept(parts({}))).toEqual([])
		expect(await kept(parts({ body: `<text:p>Three ${framed("./Pictures/a b.png")}</text:p>` }))).toEqual(["Pictures/a b.png"])
		// Text that starts an href, its quote closed in the frame after it.
		expect(await kept(parts({ body: `<text:p>&lt;a href="${framed("Pictures/a%20b.png")}</text:p>` }))).toEqual(["Pictures/a b.png"])
		expect(
			await kept(
				parts({
					masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>${framed("Pictures/a%20b.png")}</text:p></style:header></style:master-page>`
				})
			)
		).toEqual(["Pictures/a b.png"])
		expect(await kept(parts({}, '<b xlink:href="../Pictures/a%20b.png"/>'))).toEqual(["Pictures/a b.png"])
	})

	it("keeps a picture a form button still shows", async () => {
		const opened = await editing({
			body: `<office:forms><form:form xmlns:form="urn:oasis:names:tc:opendocument:xmlns:form:1.0" form:name="F"><form:button form:name="B" form:id="c1" form:image-data="Pictures/a.png"/></form:form></office:forms><text:p>One ${framed("Pictures/a.png")} two</text:p><text:p>Three ${framed("Pictures/b.png")}</text:p><text:p><draw:control text:anchor-type="as-char" svg:width="2cm" svg:height="1cm" draw:control="c1"/></text:p>`,
			extra: [
				{ name: "Pictures/a.png", data: PNG },
				{ name: "Pictures/b.png", data: PNG }
			]
		})

		deleteBlock(opened, 1)
		deleteBlock(opened, 0)

		const after = await savedPictures(opened)

		expect(await zipPartText(after.bytes)).toContain('form:image-data="Pictures/a.png"')
		expect(after.entries).toEqual(["Pictures/a.png"])
		expect(after.listed).toEqual(["Pictures/a.png"])
	})

	it("lets go of every picture a deleted frame offered", async () => {
		const opened = await editing({
			body: `<text:p>One ${framed("Pictures/a.png", "Pictures/b.png")} two</text:p><text:p>Three</text:p>`,
			extra: [
				{ name: "Pictures/a.png", data: PNG },
				{ name: "Pictures/b.png", data: PNG }
			]
		})

		deleteBlock(opened, 0)

		expect((await savedPictures(opened)).entries).toEqual([])
	})

	it("refuses a file that lost a picture the edit kept", async () => {
		const opened = await editing({
			body: `<text:p>One ${framed("Pictures/a.png")} two</text:p><text:p>Three</text:p>`,
			extra: [{ name: "Pictures/a.png", data: PNG }]
		})

		expect(opened.session.dispatch(opened.session.state.tr.insertText("typed ", 1 + opened.session.state.doc.child(0).nodeSize))).toBe(
			true
		)

		const { bytes, proof } = await saveOdt(opened)

		expect(proof).toBe("span")

		const entries = unzipSync(bytes)

		delete entries["Pictures/a.png"]
		entries["META-INF/manifest.xml"] = strToU8(
			strFromU8(entries["META-INF/manifest.xml"] ?? new Uint8Array()).replace(
				/<manifest:file-entry[^>]*Pictures\/a\.png[^>]*\/>/u,
				""
			)
		)

		const verdict = await proveOdtWritten(opened.source, await odtEditsOf(opened), zipSync(entries))

		expect(verdict.span).toBe(false)
		expect(verdict.whole).not.toBe("done")
	})

	it("still refuses other parts the edit removed", async () => {
		const opened = await editing()

		await expect(writeOdt(opened.source, { ...(await odtEditsOf(opened)), removed: ["word/header1.xml"] })).rejects.toThrow(
			"the edit removed word/header1.xml"
		)
	})
})

// Content whose first tag runs over `count` chunks of 64 KB, naming Pictures/a.png across the last two. The buffer is
// one, as a chunk is the reader's only until the next one is asked for. `onChunk` runs before each.
function longTag(count: number, onChunk: (index: number) => void = () => undefined): PartBytes {
	const size = 64 * 1024

	return {
		length: count * size,
		async *chunks() {
			const buffer = new Uint8Array(size)

			for (let k = 0; k < count; k++) {
				onChunk(k)
				buffer.fill(0x20)

				if (k === 0) buffer.set(strToU8("<a"))
				if (k === count - 2) buffer.set(strToU8(' b="Pictures/'), size - 13)
				if (k === count - 1) buffer.set(strToU8('a.png"/>'))

				yield buffer
			}
		}
	}
}

describe("ODT writer: pictures the written content names", () => {
	const archived = async (): Promise<ZipArchive> =>
		ZipArchive.open(
			bytesSource(
				odtBytes({
					body: `<text:p>${framed("Pictures/a.png")}${framed("Pictures/b.png")}</text:p>`,
					extra: [
						{ name: "Pictures/a.png", data: PNG },
						{ name: "Pictures/b.png", data: PNG }
					]
				})
			)
		)

	it("copies a run without a tag no more often than its length asks for", async () => {
		const source = await archived()
		const content = longTag(200)
		const set = vi.spyOn(Object.getPrototypeOf(Uint8Array.prototype) as Uint8Array, "set")

		try {
			expect(await releasedPictures(source, content, undefined, undefined)).toEqual(["Pictures/b.png"])

			const copied = set.mock.calls.reduce((sum, [bytes]) => sum + bytes.length, 0)

			expect(copied).toBeLessThan(4 * content.length)
		} finally {
			set.mockRestore()
		}
	})

	it("ends within a run without a tag once the document closes", async () => {
		const signal = { aborted: false }
		let given = 0
		const content = longTag(200, index => {
			given++
			signal.aborted = index >= 3
		})
		const job = jobOf({ signal, slicing: { pause: () => Promise.resolve(), sliceMs: 0, now: () => 0 } })

		await expect(releasedPictures(await archived(), content, undefined, job)).rejects.toThrow(RtfAborted)
		expect(given).toBe(4)
	})

	it("ends within one long tag once the document closes", async () => {
		const signal = { aborted: false }
		let pauses = 0
		const pause = (): Promise<void> => {
			signal.aborted = ++pauses === 3

			return Promise.resolve()
		}
		const job = jobOf({ signal, slicing: { pause, sliceMs: 0, now: () => 0 } })
		const content = strToU8(`<a${' b="/"'.repeat(20_000)} c="Pictures/a.png"/>`)

		await expect(releasedPictures(await archived(), content, undefined, job)).rejects.toThrow(RtfAborted)
		expect(pauses).toBe(3)
	})
})

describe("ODT writer: frames anchored to the page", () => {
	const frame = (name: string, x: number, page = ""): string =>
		`<draw:frame draw:style-name="fr1" draw:name="${name}" text:anchor-type="page"${page} svg:x="${x}cm" svg:y="2cm" svg:width="3cm" svg:height="2cm" draw:z-index="0"><draw:image xlink:href="Pictures/a.png"/></draw:frame>`
	const box = (text: string): string =>
		`<draw:frame draw:style-name="fr1" draw:name="Box" text:anchor-type="page" svg:x="1cm" svg:y="2cm" svg:width="4cm" svg:height="2cm" draw:z-index="0"><draw:text-box><text:p>${text}</text:p></draw:text-box></draw:frame>`
	const parts = (frames: string, rest = "<text:p>First words</text:p><text:p>Second</text:p>"): OdtParts => ({
		automatic:
			'<style:style style:name="fr1" style:family="graphic"><style:graphic-properties style:wrap="none" style:horizontal-pos="from-left" style:horizontal-rel="page" style:vertical-pos="from-top" style:vertical-rel="page"/></style:style>',
		body: `<text:sequence-decls><text:sequence-decl text:display-outline-level="0" text:name="Table"/></text:sequence-decls>${frames}${rest}`,
		extra: [{ name: "Pictures/a.png", data: PNG }]
	})
	const selectNth = (opened: OdtEditing, nth: number): void => {
		const found: number[] = []

		opened.session.state.doc.descendants((node, pos) => {
			if (node.type.name === "drawing") found.push(pos)

			return true
		})
		opened.session.dispatch(opened.session.state.tr.setSelection(NodeSelection.create(opened.session.state.doc, found[nth] ?? -1)))
	}
	const text = (content: string): string => content.slice(content.indexOf("<office:text>")).replace(/ xmlns:\w+="[^"]*"/gu, "")
	const drawings = (xml: string): number => xml.split("<w:drawing>").length - 1
	const deleteNth = (opened: OdtEditing, nth: number): void => {
		selectNth(opened, nth)
		opened.session.dispatch(opened.session.state.tr.deleteSelection())
	}

	it.each([
		["moved", { type: "drawing.position", x: 720_000, y: 1_440_000 }],
		["resized", { type: "drawing.resize", cx: 720_000, cy: 720_000 }],
		["described", { type: "drawing.altText", text: "A dot" }]
	])("one %s stays on its page, once", async (_name, command) => {
		for (const [frames, nth, page] of [
			[frame("A", 1), 0, ""],
			[frame("A", 1) + frame("B", 9) + frame("C", 1), 1, ""],
			[frame("A", 1, ' text:anchor-page-number="2"'), 0, ' text:anchor-page-number="2"']
		] as const) {
			const opened = await editing(parts(frames))

			selectNth(opened, nth)
			await run(opened, command as DocxEditorCommand)

			const { content, document } = await saved(opened)
			const written = text(content)
			const count = frames.split("<draw:frame").length - 1

			expect(drawings(document)).toBe(count)
			expect(written.match(/<draw:frame [^>]*text:anchor-type="page"/gu)).toHaveLength(count)
			expect(written).toMatch(/<\/text:sequence-decls>(<draw:frame [^>]*>.*?<\/draw:frame>)+<text:p/u)
			expect(written).toContain(`text:anchor-type="page"${page}`)
		}
	})

	it("one deleted goes, the others stay; the only one takes its picture along", async () => {
		const opened = await editing(parts(frame("A", 1) + frame("B", 1) + frame("C", 9)))

		deleteNth(opened, 0)

		const left = await saved(opened)

		expect(drawings(left.document)).toBe(2)
		expect(left.content).toContain('draw:name="C"')

		const alone = await editing(parts(frame("A", 1)))

		deleteNth(alone, 0)

		const none = await saved(alone)

		expect(none.content).not.toContain("<draw:frame")
		expect(none.content).toContain("<text:sequence-decls>")
	})

	it("one goes with its paragraph, and stays when that is split before it, or text comes after it", async () => {
		const gone = await editing(parts(frame("A", 1)))

		gone.session.dispatch(gone.session.state.tr.delete(paragraphAt(gone, 0), paragraphAt(gone, 1)))
		expect((await saved(gone)).content).not.toContain("<draw:frame")

		for (const typed of ["", "More "]) {
			const split = await editing(parts(frame("A", 1)))

			split.session.dispatch(
				split.session.state.tr.setSelection(TextSelection.create(split.session.state.doc, paragraphAt(split, 0) + 1))
			)

			const tr = splitParagraph(split.session.state, split.session.formats)

			if (tr === null) throw new Error("no split")

			split.session.dispatch(tr)

			if (typed !== "") split.session.dispatch(split.session.state.tr.insertText(typed, paragraphAt(split, 2) - 1))

			const { document } = await saved(split)

			expect(drawings(document)).toBe(1)
			expect(document.indexOf("<w:drawing>")).toBeGreaterThan(document.indexOf("</w:p>"))
		}
	})

	it("one moved into another paragraph is anchored there", async () => {
		const opened = await editing(parts(frame("A", 1)))
		let drawing: Node | undefined

		opened.session.state.doc.descendants(node => {
			if (node.type.name === "drawing") drawing = node

			return true
		})
		deleteNth(opened, 0)

		if (drawing === undefined) throw new Error("nothing to move")

		opened.session.dispatch(opened.session.state.tr.insert(paragraphAt(opened, 1) + 1, drawing))

		const { content, document } = await saved(opened)

		expect(drawings(document)).toBe(1)
		expect(text(content)).toMatch(/<text:p[^>]*>First words<\/text:p><text:p[^>]*><draw:frame [^>]*text:anchor-type="paragraph"/u)
	})

	it("a text box typed into keeps its frame, and one moved its place on the page", async () => {
		const opened = await editing(parts(box("Inside") + frame("B", 9)))
		const edits = await odtEditsOf(opened)
		const xml = decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array)
		const typed = new Map([...edits.parts, ["word/document.xml", new TextEncoder().encode(xml.replace(">Inside<", ">Inside, more<"))]])
		const written = text(await zipPartText((await writeOdt(opened.source, { parts: typed })).bytes))

		expect(written).toMatch(
			/<draw:frame draw:style-name="fr1" draw:name="Box" [^>]*><draw:text-box><text:p>Inside, more<\/text:p><\/draw:text-box><\/draw:frame><draw:frame [^>]*draw:name="B"/u
		)

		selectNth(opened, 0)
		await run(opened, { type: "drawing.position", x: 720_000, y: 1_440_000 } as unknown as DocxEditorCommand)
		expect(text((await saved(opened)).content)).toMatch(/<draw:frame [^>]*text:anchor-type="page"[^>]*><draw:text-box>/u)
	})

	it("a picture before a text box is read beside it, and each saves moved, deleted and with text typed after them", async () => {
		const frames = frame("A", 9) + box("Inside")
		const opened = await editing(parts(frames))
		const translated = decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array)

		expect(translated.match(/<w:txbxContent>.*?<\/w:txbxContent>/su)?.[0]).toContain("Inside")
		expect(translated.match(/<w:txbxContent>.*?<\/w:txbxContent>/su)?.[0]).not.toContain("<w:drawing>")

		for (const nth of [0, 1]) {
			const moved = await editing(parts(frames))

			selectNth(moved, nth)
			await run(moved, { type: "drawing.position", x: 720_000, y: 1_440_000 } as unknown as DocxEditorCommand)

			const { content, document } = await saved(moved)

			expect(drawings(document)).toBe(2)
			expect(text(content).match(/<draw:frame [^>]*text:anchor-type="page"/gu)).toHaveLength(2)

			const deleted = await editing(parts(frames))

			deleteNth(deleted, nth)

			const left = text((await saved(deleted)).content)

			expect(left.match(/<draw:frame /gu)).toHaveLength(1)
			expect(left).toContain(nth === 0 ? 'draw:name="Box"' : 'draw:name="A"')
		}

		const typed = await editing(parts(frames))

		typed.session.dispatch(typed.session.state.tr.insertText("Typed ", firstText(typed.session.state.doc)))

		const { content } = await saved(typed)

		expect(text(content)).toContain(`${frames}<text:p>Typed First words</text:p>`)

		// Before them, where the caret goes first.
		const first = await editing(parts(frames))

		first.session.dispatch(first.session.state.tr.insertText("Typed ", paragraphAt(first, 0) + 1))
		expect(drawings((await saved(first)).document)).toBe(2)
	})

	it("those before a table save with a paragraph more in its first cell, or a row above", async () => {
		const table =
			'<table:table table:name="T"><table:table-column table:number-columns-repeated="2"/><table:table-row><table:table-cell><text:p>a1</text:p></table:table-cell><table:table-cell><text:p>b1</text:p></table:table-cell></table:table-row></table:table><text:p>After</text:p>'

		for (const row of [false, true]) {
			const opened = await editing(parts(frame("A", 1) + frame("B", 9), table))

			opened.session.dispatch(
				opened.session.state.tr.setSelection(TextSelection.create(opened.session.state.doc, paragraphAt(opened, 0) + 1))
			)

			if (row) await run(opened, { type: "table.row.insertAbove" })
			else {
				const tr = splitParagraph(opened.session.state, opened.session.formats)

				if (tr === null) throw new Error("no split")

				opened.session.dispatch(tr)
			}

			const { content, document } = await saved(opened)

			expect(drawings(document)).toBe(2)
			expect(content).toContain('table:name="T"')
		}
	})

	it("those before a paragraph whose list the edit changed stay before it", async () => {
		const opened = await editing(parts(frame("A", 1), "<text:p>First words</text:p><text:p>Second</text:p>"))

		opened.session.dispatch(
			opened.session.state.tr.setSelection(
				TextSelection.create(opened.session.state.doc, paragraphAt(opened, 0) + 3, paragraphAt(opened, 1) + 2)
			)
		)
		await run(opened, { type: "list.bullet" })

		const { content, document } = await saved(opened)

		expect(drawings(document)).toBe(1)
		expect(text(content)).toMatch(/<draw:frame [^>]*text:anchor-type="page".*<\/draw:frame><text:list /u)
	})
})

describe("ODT writer: changed drawings written into their source frames", () => {
	const PLACED =
		'style:wrap="parallel" style:horizontal-pos="from-left" style:horizontal-rel="paragraph" style:vertical-pos="from-top" style:vertical-rel="paragraph"'
	const FLOATING = 'text:anchor-type="paragraph" svg:x="1cm" svg:y="0cm" svg:width="4cm" svg:height="3cm" draw:z-index="0"'
	const INLINE = 'text:anchor-type="as-char" svg:y="-1cm" svg:width="4cm" svg:height="3cm" draw:z-index="0"'
	const OBJECT = '<draw:object xlink:href="./Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
	const REPLACEMENT =
		'<draw:image xlink:href="./ObjectReplacements/Object 1" xlink:type="simple" xlink:show="embed" xlink:actuate="onLoad"/>'
	const IMAGE = '<draw:image xlink:href="Pictures/a.png"/>'
	const CHART = strToU8(
		'<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:chart="urn:oasis:names:tc:opendocument:xmlns:chart:1.0" office:version="1.3"><office:body><office:chart><chart:chart chart:class="chart:bar"/></office:chart></office:body></office:document-content>'
	)
	const extra = [
		{ name: "ObjectReplacements/Object 1", data: PNG },
		{ name: "Object 1/content.xml", data: CHART },
		{ name: "Pictures/a.png", data: PNG },
		{ name: "Pictures/a.svg", data: strToU8('<svg xmlns="http://www.w3.org/2000/svg"/>') }
	]
	const MOVE: DocxEditorCommand = { type: "drawing.position", x: 254_000, y: 127_000 }
	const RESIZE: DocxEditorCommand = { type: "drawing.resize", cx: 1_800_000, cy: 1_200_000 }
	const frame = (place: string, inner: string, name = "Source"): string =>
		`<draw:frame draw:style-name="fr1" draw:name="${name}" ${place}>${inner}</draw:frame>`
	const link = (inner: string): string => `<draw:a xlink:type="simple" xlink:href="https://a.example/">${inner}</draw:a>`
	const document = (body: string, graphic = PLACED): OdtParts => ({
		automatic: `<style:style style:name="fr1" style:family="graphic"><style:graphic-properties ${graphic}/></style:style>`,
		body: `<text:p>One ${body} two</text:p><text:p>Three</text:p>`,
		extra
	})
	// The file saved after `commands` on the last drawing: its body, and the graphic properties of the frame "Source".
	const changed = async (
		parts: OdtParts,
		...commands: DocxEditorCommand[]
	): Promise<{ body: string; graphic: string; document: string }> => {
		const opened = await editing(parts)

		selectDrawing(opened)

		for (const command of commands) await run(opened, command)

		const result = await saved(opened)
		const body = (/<office:text>(.*)<\/office:text>/su.exec(result.content)?.[1] ?? "").replace(/ xmlns:\w+="[^"]*"/gu, "")

		return {
			body,
			graphic: graphicStyle(result.content, /draw:style-name="([^"]*)" draw:name="Source"/u.exec(body)?.[1] ?? ""),
			document: result.document
		}
	}

	it.each([
		["moved", FLOATING, MOVE, 'svg:x="20pt" svg:y="10pt" svg:width="4cm" svg:height="3cm"'],
		["resized", FLOATING, RESIZE, 'svg:x="1cm" svg:y="0cm" svg:width="141.732283pt" svg:height="94.488189pt"'],
		// Its bottom stays 2 cm below the baseline.
		["resized in the line", INLINE, RESIZE, 'svg:y="-37.795276pt" svg:width="141.732283pt" svg:height="94.488189pt"'],
		["described", INLINE, { type: "drawing.altText", text: "Sales" }, 'svg:y="-1cm" svg:width="4cm" svg:height="3cm"']
	] as const)("keeps the embedded object of a chart %s", async (_name, place, command, geometry) => {
		const { body } = await changed(document(frame(place, OBJECT + REPLACEMENT)), command)

		expect(body).toContain(
			`${OBJECT}${REPLACEMENT}${command.type === "drawing.altText" ? "<svg:desc>Sales</svg:desc>" : ""}</draw:frame>`
		)
		expect(body).toContain('draw:name="Source"')
		expect(body).toContain(geometry)
	})

	it("keeps the link around a moved picture, and around a moved shape", async () => {
		const picture = await changed(document(link(frame(FLOATING, IMAGE))), MOVE)

		expect(picture.body).toMatch(
			/<draw:a xlink:type="simple" xlink:href="https:\/\/a\.example\/"><draw:frame [^>]*svg:x="20pt" svg:y="10pt"[^>]*><draw:image xlink:href="Pictures\/a\.png"\/><\/draw:frame><\/draw:a>/u
		)

		const shape = await changed(
			document(
				link(
					`<draw:custom-shape draw:style-name="fr1" ${FLOATING}><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
				),
				`${PLACED} draw:fill="none" draw:stroke="none"`
			),
			MOVE
		)

		expect(shape.body).toMatch(
			/<draw:a xlink:type="simple" xlink:href="https:\/\/a\.example\/"><draw:custom-shape .*<\/draw:custom-shape><\/draw:a>/u
		)
	})

	it("keeps the look and the other pictures of a moved picture, its style shared with one that stays", async () => {
		const own =
			'draw:color-mode="greyscale" draw:luminance="20%" fo:border="1pt solid #ff0000" fo:padding="0.2cm" style:shadow="#808080 0.1cm 0.1cm"'
		const second = '<draw:image xlink:href="Pictures/a.svg"/>'
		const { body, graphic } = await changed(
			document(`${frame(FLOATING, IMAGE, "Other")} and ${frame(FLOATING, IMAGE + second)}`, `${PLACED} ${own}`),
			MOVE
		)

		expect(graphic).toContain(own)
		expect(body).toContain(`${IMAGE}${second}</draw:frame>`)
		expect(body).toContain(`<draw:frame draw:style-name="fr1" draw:name="Other" ${FLOATING}>`)
	})

	it("writes a new wrap and distances over the source's, and drops a size relative to the text", async () => {
		const wrapped = await changed(
			document(frame(FLOATING, OBJECT + REPLACEMENT), `${PLACED} fo:margin="0.3cm" fo:border="1pt solid #ff0000"`),
			{ type: "drawing.wrap", mode: "behind" }
		)

		expect(wrapped.graphic).toContain('style:wrap="run-through"')
		expect(wrapped.graphic).toContain('style:run-through="background"')
		expect(wrapped.graphic).toContain('fo:border="1pt solid #ff0000"')
		expect(wrapped.document).toContain('behindDoc="1"')

		const inline = await changed(document(frame(FLOATING, OBJECT + REPLACEMENT)), { type: "drawing.wrap", mode: "inline" })

		expect(inline.body).toContain('text:anchor-type="as-char" svg:width="4cm"')
		expect(inline.body).toContain(OBJECT)
		expect(inline.document).toContain("<wp:inline")

		const sized = await changed(document(frame(`${FLOATING} style:rel-width="50%" style:rel-height="scale"`, IMAGE)), RESIZE)

		expect(sized.body).not.toContain("style:rel-")
	})

	it("states the side an optimally wrapped frame shows its text on once it is moved, and leaves it for a description", async () => {
		const parts = document(frame(FLOATING, IMAGE), PLACED.replace("parallel", "dynamic"))
		const described = await changed(parts, { type: "drawing.altText", text: "A dot" })

		expect(described.graphic).toContain('style:wrap="dynamic"')

		const moved = await changed(parts, { type: "drawing.position", x: 3_600_000, y: 0 })

		expect(moved.graphic).not.toContain('style:wrap="dynamic"')
	})

	it.each(["none", "run-through"])("wraps text squarely around a frame of wrap %s with a contour it does not show", async wrap => {
		const contour = `${PLACED.replace("parallel", wrap)} style:wrap-contour="true" style:wrap-contour-mode="outside"`
		const square: DocxEditorCommand = { type: "drawing.wrap", mode: "square" }
		const own = await changed(document(frame(FLOATING, IMAGE), contour), square)
		const parts = document(frame(FLOATING, IMAGE), PLACED.replace("parallel", wrap))
		const inherited = await changed(
			{
				...parts,
				automatic: `${parts.automatic}`.replace(
					'style:family="graphic"',
					'style:family="graphic" style:parent-style-name="Graphics"'
				),
				styles: `<style:style style:name="Graphics" style:family="graphic"><style:graphic-properties ${contour}/></style:style>`
			},
			square
		)

		for (const { graphic, document: read } of [own, inherited]) {
			expect(graphic).toContain('style:wrap-contour="false"')
			expect(read).toContain("<wp:wrapSquare ")
		}
	})

	it("changes the title or description that shows, before the frame's contour, and clears both", async () => {
		const contour =
			'<draw:contour-polygon svg:width="1cm" svg:height="1cm" svg:viewBox="0 0 1 1" draw:points="0,0 1,1" draw:recreate-on-edit="false"/>'
		const text = (value: string): DocxEditorCommand => ({ type: "drawing.altText", text: value })
		const added = await changed(document(frame(FLOATING, `${IMAGE}<svg:title/>${contour}`)), text("A < B"))
		const titled = await changed(document(frame(FLOATING, `${IMAGE}<svg:title>Old</svg:title><svg:desc>More</svg:desc>`)), text("New"))
		const cleared = await changed(document(frame(FLOATING, `${IMAGE}<svg:title>Old</svg:title><svg:desc>More</svg:desc>`)), text(""))

		expect(added.body).toContain(`${IMAGE}<svg:desc>A &lt; B</svg:desc>${contour}`)
		expect(titled.body).toContain(`${IMAGE}<svg:title>New</svg:title><svg:desc>More</svg:desc></draw:frame>`)
		expect(cleared.body).toContain(`${IMAGE}</draw:frame>`)
	})

	it("moves and turns a frame the source turned", async () => {
		const place =
			'text:anchor-type="paragraph" svg:width="4cm" svg:height="3cm" draw:transform="rotate (-0.5235987755982988) translate (3cm 1cm)"'
		const moved = await changed(document(frame(place, OBJECT + REPLACEMENT)), MOVE)

		expect(moved.body).toContain(OBJECT)
		expect(moved.body).toMatch(
			/svg:width="113\.385827pt" svg:height="85\.03937pt" draw:transform="rotate \(-0\.5235987755982988\) translate \(/u
		)
		expect(moved.document).toContain('<a:xfrm rot="1800000">')

		const turned = await changed(document(frame(FLOATING, IMAGE)), { type: "drawing.rotate", by: 90 })

		expect(turned.body).not.toContain("svg:x=")
		expect(turned.document).toContain('<a:xfrm rot="5400000">')
	})

	it.each([
		["turned", { type: "drawing.rotate", by: 90 }],
		["cropped", { type: "drawing.crop", left: 25_000, top: 0, right: 0, bottom: 0 }]
	] as const)("neither offers nor saves an embedded object %s", async (_name, command) => {
		const parts = document(frame(FLOATING, OBJECT + REPLACEMENT))
		const opened = await editing(parts)

		selectDrawing(opened)
		expect(opened.editor.snapshot().enabled[command.type]).toBe(false)
		expect(opened.editor.snapshot().context.drawing).toMatchObject({ rotatable: false, croppable: false, resizable: true })
		expect(await opened.editor.execute(command)).toBe(false)

		const picture = await editing(document(frame(FLOATING, IMAGE)))

		selectDrawing(picture)
		expect(picture.editor.snapshot().enabled[command.type]).toBe(true)

		const forced = await editOdt(odtBytes(parts), { format: "docx" })

		selectDrawing(forced)
		await run(forced, command)
		await expect(saveOdt(forced)).rejects.toThrow(OdtWriteRefusal)
	})

	it("locks an embedded object's picture in the editor alone, not in a converted document", async () => {
		const parts = document(frame(FLOATING, OBJECT + REPLACEMENT))
		const locks = /<a:picLocks [^>]*noRot="1"/u

		expect(decodeUtf8((await odtSource(odtBytes(parts))).translation.parts.get("word/document.xml") as Uint8Array)).toMatch(locks)

		const converted = await convertText(odtBytes(parts), "odt", "docx")

		if (!converted.ok) throw new Error("not converted")

		expect(await zipPartText(converted.bytes, "word/document.xml")).not.toMatch(locks)
	})

	it("keeps an object shown as a box when it is moved", async () => {
		const { body } = await changed(document(frame(FLOATING, OBJECT)), MOVE)

		expect(body).toMatch(/<draw:frame [^>]*svg:x="20pt" svg:y="10pt"[^>]*><draw:object /u)
		expect(body).not.toContain("draw:custom-shape")
	})

	it("fills the box of a missing picture as a shape, and refuses to for an object", async () => {
		const fill: DocxEditorCommand = { type: "drawing.fill", color: "112233" }
		const { body } = await changed(document(frame(FLOATING, '<draw:image xlink:href="Pictures/none.png"/>')), fill)

		expect(body).toContain("<draw:custom-shape ")
		await expect(changed(document(frame(FLOATING, OBJECT)), fill)).rejects.toThrow(OdtWriteRefusal)
	})

	it.each([
		["resized", RESIZE],
		["turned", { type: "drawing.rotate", by: 90 }],
		["moved", MOVE]
	] as const)("keeps the mirror of the box of a missing picture %s", async (_name, command) => {
		const place =
			'text:anchor-type="paragraph" svg:width="4cm" svg:height="3cm" draw:transform="scale (-1 1) rotate (0.5) translate (3cm 1cm)"'
		const { body, document: read } = await changed(document(frame(place, '<draw:image xlink:href="Pictures/none.png"/>')), command)

		expect(body).toMatch(/draw:transform="scale \(1 -1\) translate \(0pt [\d.]+pt\) rotate /u)
		expect(read).toMatch(/<a:xfrm rot="\d+" flipV="1">/u)
	})

	// A copy of an object would share its directory: it is the object's picture alone.
	it.each([
		["after", "$1$2"],
		["before", "$2$1"]
	])("writes a moved copy placed %s its source as a picture, the source as it was", async (_name, order) => {
		const source = frame(FLOATING, OBJECT + REPLACEMENT)
		const opened = await editing(document(source))
		const translated = decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array)
		const edited = translated.replace(/<w:drawing>.*?<\/w:drawing>/su, drawing => {
			const copy = drawing.replace(/<wp:docPr id="\d+"/u, '<wp:docPr id="9001"').replace(/<wp:posOffset>\d+/u, "<wp:posOffset>254000")

			return order.replace("$1", () => drawing).replace("$2", () => copy)
		})
		const content = await zipPartText(
			(await writeOdt(opened.source, { parts: new Map([["word/document.xml", strToU8(edited)]]) })).bytes
		)

		expect(content.match(/<draw:object /gu)).toHaveLength(1)
		expect(content.match(/<draw:frame /gu)).toHaveLength(2)
		expect(content).toContain(source)
	})

	it("keeps the object of a chart taken to another paragraph and moved there", async () => {
		const opened = await editing({
			...document(""),
			body: `<text:p>One</text:p><text:p>Two</text:p><text:p>Three</text:p><text:p>Four ${frame(FLOATING, OBJECT + REPLACEMENT)}</text:p>`
		})
		let drawing: Node | undefined

		selectDrawing(opened)
		opened.session.state.doc.descendants(node => {
			if (node.type.name === "drawing") drawing = node

			return true
		})
		opened.session.dispatch(opened.session.state.tr.deleteSelection())

		if (drawing === undefined) throw new Error("no drawing")

		opened.session.dispatch(opened.session.state.tr.insert(paragraphAt(opened, 0) + 1, drawing))
		selectDrawing(opened)
		await run(opened, MOVE)

		const { content } = await saved(opened)

		expect(content).toMatch(/<text:p[^>]*><draw:frame [^>]*svg:x="20pt"[^>]*><draw:object /u)
	})

	it.each([
		["on its page", MOVE, /text:anchor-type="page" text:anchor-page-number="1" svg:x="20pt"/u],
		["into the text", { ...MOVE, relH: "column", relV: "paragraph" } as DocxEditorCommand, /text:anchor-type="paragraph" svg:x="20pt"/u]
	])("keeps the object of a chart anchored to the page, moved %s", async (_name, command, place) => {
		const { body } = await changed(
			{
				...document("", PLACED.replaceAll('rel="paragraph"', 'rel="page"')),
				body: `${frame(FLOATING.replace('"paragraph"', '"page" text:anchor-page-number="1"'), OBJECT + REPLACEMENT)}<text:p>One</text:p><text:p>Two</text:p>`
			},
			command
		)

		expect(body.match(/<draw:frame /gu)).toHaveLength(1)
		expect(body).toMatch(place)
		expect(body).toContain(OBJECT)
	})

	const RECT = (place: string): string =>
		`<draw:custom-shape draw:style-name="gr1" ${place}><draw:enhanced-geometry svg:viewBox="0 0 21600 21600" draw:type="rectangle"/></draw:custom-shape>`
	const MEMBER = 'svg:x="6cm" svg:y="0cm" svg:width="1cm" svg:height="1cm"'
	const group = (inner: string): string => `<draw:g text:anchor-type="paragraph" draw:style-name="gr1">${inner}</draw:g>`
	const CONTROL = `<draw:control ${MEMBER}/>`
	const shapes = group(RECT(MEMBER) + RECT(MEMBER))
	const chart = frame(FLOATING, OBJECT + REPLACEMENT)
	const beside = (body: string): OdtParts => {
		const parts = document("")

		return {
			...parts,
			automatic: `${parts.automatic}<style:style style:name="gr1" style:family="graphic"><style:graphic-properties ${PLACED} draw:fill="none" draw:stroke="none"/></style:style>`,
			body
		}
	}

	it.each([
		["a group in its paragraph", `<text:p>One ${shapes} and ${chart} two</text:p>`],
		[
			"a group elsewhere in its section",
			`<text:section text:name="S"><text:p>One ${chart}</text:p><text:p>Two ${shapes}</text:p></text:section>`
		],
		[
			"a group elsewhere in its list",
			`<text:list><text:list-item><text:p>One ${chart}</text:p></text:list-item><text:list-item><text:p>Two ${shapes}</text:p></text:list-item></text:list>`
		],
		[
			"a group elsewhere in its table",
			`<text:p>Zero</text:p><table:table table:name="T"><table:table-column/><table:table-row><table:table-cell><text:p>One ${chart}</text:p></table:table-cell></table:table-row><table:table-row><table:table-cell><text:p>Two ${shapes}</text:p></table:table-cell></table:table-row></table:table>`
		],
		["a group that holds it", `<text:p>One ${group(RECT(MEMBER) + frame(MEMBER, OBJECT + REPLACEMENT))} two</text:p>`],
		[
			"two pictures in one link",
			`<text:p>One ${link(frame(FLOATING, IMAGE, "A") + frame(FLOATING, IMAGE, "B"))} and ${chart} two</text:p>`
		],
		["a group of a control not drawn", `<text:p>One ${group(CONTROL)} and ${chart} two</text:p>`]
	])("keeps the object of a chart beside %s, moved or described", async (_name, body) => {
		for (const command of [MOVE, { type: "drawing.altText", text: "Sales" }] as DocxEditorCommand[]) {
			const result = await changed(beside(body), command)

			expect(result.body.match(/<draw:object /gu)).toHaveLength(1)
			expect(result.body).toMatch(/<draw:frame [^>]*draw:name="Source"[^>]*><draw:object /u)
			expect(result.body.includes("<draw:a ")).toBe(body.includes("<draw:a "))
		}
	})

	it("keeps the link around each of two pictures in it, one of them moved", async () => {
		const { body } = await changed(
			beside(`<text:p>One ${link(frame(FLOATING, IMAGE, "A") + frame(FLOATING, IMAGE))} two</text:p>`),
			MOVE
		)

		expect(body).toMatch(/<draw:a [^>]*><draw:frame [^>]*draw:name="A"[^>]*><draw:image [^>]*\/><\/draw:frame><\/draw:a>/u)
		expect(body).toMatch(
			/<draw:a [^>]*><draw:frame [^>]*draw:name="Source"[^>]*svg:x="20pt"[^>]*><draw:image [^>]*\/><\/draw:frame><\/draw:a>/u
		)
	})

	it("moves, sizes and wraps a shape of an outline of its own, which stays the source's", async () => {
		const geometry =
			'<draw:enhanced-geometry draw:type="non-primitive" svg:viewBox="0 0 100 100" draw:enhanced-path="M 0 0 L 100 20 60 100 Z N"/>'
		const outline = `<draw:custom-shape draw:style-name="fr1" ${FLOATING}>${geometry}</draw:custom-shape>`

		for (const command of [
			MOVE,
			{ type: "drawing.resize", cx: 720_000, cy: 360_000 },
			{ type: "drawing.wrap", mode: "topAndBottom" }
		] as DocxEditorCommand[])
			expect((await changed(document(outline), command)).body).toContain(`${geometry}</draw:custom-shape>`)
	})

	it("describes a shape of an outline of its own before what it holds, after its title", async () => {
		const geometry =
			'<draw:enhanced-geometry draw:type="non-primitive" svg:viewBox="0 0 100 100" draw:enhanced-path="M 0 0 L 100 20 60 100 Z N"/>'

		for (const [held, want] of [
			["", "<svg:desc>Sales</svg:desc>"],
			["<svg:title/>", "<svg:desc>Sales</svg:desc>"],
			["<svg:desc/>", "<svg:desc>Sales</svg:desc>"],
			["<svg:title>Old</svg:title>", "<svg:title>Sales</svg:title>"]
		] as const) {
			const shape = `<draw:custom-shape draw:style-name="fr1" ${FLOATING}>${held}${geometry}</draw:custom-shape>`
			const { body } = await changed(document(shape), { type: "drawing.altText", text: "Sales" })

			expect(body).toMatch(new RegExp(`<draw:custom-shape [^>]*>${want}<draw:enhanced-geometry `, "u"))
		}
	})

	it("moves a flat line drawn at the far side of its frame as far as the edit does", async () => {
		const line =
			'<draw:custom-shape draw:style-name="fr1" text:anchor-type="paragraph" svg:x="1cm" svg:y="1cm" svg:width="4cm" svg:height="0.5cm"><draw:enhanced-geometry draw:type="non-primitive" svg:viewBox="0 0 100 10" draw:enhanced-path="M 0 0 L 100 0 N" draw:mirror-vertical="true"/></draw:custom-shape>'
		const opened = await editing(document(line))
		const offset = (markup: string): number => Number(/<wp:positionV [^>]*><wp:posOffset>(\d+)/u.exec(markup)?.[1] ?? "-1")
		const was = offset(decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array))

		// 1.5 cm: the line's place, not the frame's.
		expect(was).toBe(540_000)
		selectDrawing(opened)
		await run(opened, { type: "drawing.position", x: 360_000, y: was + 360_000 })

		const { content, document: read } = await saved(opened)

		expect(offset(read)).toBe(was + 360_000)
		expect(content).toMatch(/svg:y="56\.6929\d+pt"/u)
	})

	const turnedPicture = (anchor: string): string =>
		`<draw:frame draw:style-name="fr1" draw:name="Source" text:anchor-type="${anchor}" svg:width="2cm" svg:height="2.21cm" draw:transform="rotate (1.5707963) translate (2.13cm 1.37cm)">${IMAGE}</draw:frame>`
	const offsets = (markup: string): string[] => [...markup.matchAll(/<wp:posOffset>(-?\d+)/gu)].map(match => match[1] ?? "")

	it.each(["square", "tight", "behind", "inFront", "topAndBottom"] as const)(
		"wraps a turned picture that begins its paragraph as a character (%s)",
		async mode => {
			const { document: read } = await changed(
				{ ...document(""), body: `<text:p>${turnedPicture("as-char")}text</text:p><text:p>Three</text:p>` },
				{ type: "drawing.wrap", mode }
			)

			expect(offsets(read)).toEqual(["0", "0"])
			expect(read).toContain('<a:xfrm rot="16200000">')
		}
	)

	it.each(["left", "center"])("moves a turned picture aligned %s to the corner of its paragraph", async align => {
		const aligned = PLACED.replace('horizontal-pos="from-left"', `horizontal-pos="${align}"`).replace("from-top", "top")
		const { document: read } = await changed(document(turnedPicture("paragraph"), aligned), { type: "drawing.position", x: 0, y: 0 })

		expect(offsets(read)).toEqual(["0", "0"])
	})

	// Its path leaves 1 of 1000 parts free at the right and below, as Word writes them, or (`far`) lies within its view box.
	const OUTLINE = (far = false): string =>
		`<draw:enhanced-geometry draw:type="non-primitive" svg:viewBox="0 0 1000 1000" draw:enhanced-path="${far ? "M 200 100 L 700 100 700 600 Z N" : "M 0 0 L 999 0 999 999 Z N"}"/>`
	const outlined = (place: string, far = false): string =>
		`<draw:custom-shape draw:style-name="fr1" ${place}>${OUTLINE(far)}</draw:custom-shape>`
	const STROKE = 'draw:stroke="solid" svg:stroke-width="2pt" svg:stroke-color="#112233"'
	const extent = (markup: string): string => /<wp:extent [^>]*>/u.exec(markup)?.[0] ?? ""

	it.each([
		["leaving a little room", outlined(FLOATING)],
		["within its frame", outlined(FLOATING, true)],
		["as a path", `<draw:path draw:style-name="fr1" ${FLOATING} svg:viewBox="0 0 4000 3000" svg:d="M100 100L3900 200 2000 2900Z"/>`],
		[
			"following its size",
			`<draw:custom-shape draw:style-name="fr1" ${FLOATING}><draw:enhanced-geometry draw:type="non-primitive" svg:viewBox="0 0 100 100" draw:enhanced-path="M 0 0 L ?f0 0 50 90 Z N"><draw:equation draw:name="f0" draw:formula="logwidth/60"/></draw:enhanced-geometry></draw:custom-shape>`
		]
	])("sizes and places a shape of an outline of its own %s as the edit does", async (_name, shape) => {
		const { document: read } = await changed(
			document(shape, `${PLACED} ${STROKE}`),
			{ type: "drawing.resize", cx: 1_045_435, cy: 500_000 },
			{ type: "drawing.position", x: 700_000, y: 300_000 }
		)

		expect(extent(read)).toBe('<wp:extent cx="1045435" cy="500000"/>')
		expect(offsets(read)).toEqual(["700000", "300000"])
	})

	it("sets a shape of an outline of its own in the line, turns it, and floats one in the line", async () => {
		const inline = await changed(document(outlined(FLOATING), `${PLACED} ${STROKE}`), { type: "drawing.wrap", mode: "inline" })

		expect(inline.document).toContain("<wp:inline ")
		expect(inline.body).toContain(OUTLINE())

		const turned = await changed(document(outlined(FLOATING), `${PLACED} ${STROKE}`), { type: "drawing.rotate", by: 90 })

		expect(turned.document).toContain('<a:xfrm rot="5400000">')
		expect(turned.body).toContain(OUTLINE())

		const mirrored = OUTLINE().replace("/>", ' draw:mirror-horizontal="true"/>')
		const other = await changed(document(`<draw:custom-shape draw:style-name="fr1" ${FLOATING}>${mirrored}</draw:custom-shape>`), {
			type: "drawing.rotate",
			by: 90
		})

		expect(other.document).toContain('<a:xfrm rot="5400000">')

		const floating = await changed(document(outlined(INLINE), STROKE), { type: "drawing.wrap", mode: "square" })

		// Half the stroke is part of the distance the text keeps (114300 EMU).
		expect(floating.document).toMatch(/<wp:anchor distT="\d+" distB="\d+" distL="114300" distR="114300"/u)
		expect(floating.graphic).not.toContain('fo:margin-top="-')
	})

	const SIZED =
		'xmlns:drawooo="http://openoffice.org/2010/draw" draw:type="ooxml-non-primitive" svg:viewBox="0 0 0 0" drawooo:sub-view-size'
	const freeform = (attributes: string): string =>
		`<draw:custom-shape draw:style-name="fr1" ${FLOATING}><draw:enhanced-geometry ${attributes}/></draw:custom-shape>`

	it.each([
		["within its frame", outlined(FLOATING, true), 'svg:viewBox="200 100 500 500"'],
		["mirrored in it", outlined(FLOATING, true).replace("/>", ' draw:mirror-horizontal="true"/>'), 'svg:viewBox="200 100 500 500"'],
		[
			"as a path",
			`<draw:path draw:style-name="fr1" ${FLOATING} svg:viewBox="0 0 4000 3000" svg:d="M1000 100L3900 200 2000 1900Z"/>`,
			'svg:viewBox="1000 100 2900 1800"'
		],
		[
			"in an empty view box",
			freeform(
				`${SIZED}="1800000 900000" draw:enhanced-path="M 0 0 L 1800000 900000 N" drawooo:enhanced-path="M 0 450000 G 900000 450000 180 180 N"`
			),
			'svg:viewBox="0 0 1800000 450000"'
		]
	])("turns a shape of an outline of its own %s, and sets it in the line, as the size it draws", async (_name, shape, viewBox) => {
		const opened = await editing(document(shape))
		const shown = extent(decodeUtf8(opened.source.translation.parts.get("word/document.xml") as Uint8Array))

		for (const command of [
			{ type: "drawing.rotate", by: 90 },
			{ type: "drawing.rotate", by: 30 },
			{ type: "drawing.wrap", mode: "inline" }
		] as DocxEditorCommand[]) {
			const { document: read, body } = await changed(document(shape), command)

			expect(extent(read)).toBe(shown)
			expect(body).toContain(viewBox)
			expect(body).not.toContain("sub-view-size")
		}
	})

	it("refuses to turn a shape or set it in the line whose parts each have a size of their own", async () => {
		const parts = freeform(`${SIZED}="1000 1000 100 100" draw:enhanced-path="M 0 0 L 500 500 N M 0 0 L 40 60 N"`)

		for (const command of [
			{ type: "drawing.rotate", by: 90 },
			{ type: "drawing.wrap", mode: "inline" }
		] as DocxEditorCommand[])
			await expect(changed(document(parts), command)).rejects.toThrow(OdtWriteRefusal)
	})

	it.each(["center", "right"])("moves a shape of an outline of its own aligned %s whose frame also states a place", async align => {
		const aligned = PLACED.replace('horizontal-pos="from-left"', `horizontal-pos="${align}"`)

		for (const far of [false, true]) {
			const { document: read } = await changed(document(outlined(FLOATING, far), aligned), {
				type: "drawing.position",
				x: 500_000,
				y: 300_000
			})

			expect(offsets(read)).toEqual(["500000", "300000"])
		}
	})

	it.each([
		["line", 'svg:x1="1cm" svg:y1="0.5cm" svg:x2="4cm" svg:y2="2cm"'],
		["line", 'svg:x1="4cm" svg:y1="0.5cm" svg:x2="1cm" svg:y2="2cm"'],
		["line", 'svg:x1="4cm" svg:y1="0.5cm" svg:x2="1cm" svg:y2="0.5cm"'],
		["connector", 'svg:x1="1cm" svg:y1="0.5cm" svg:x2="4cm" svg:y2="2cm" draw:start-shape="id1" svg:d="M1000 500h1500v1500h1500"']
	])("moves, sizes, turns and wraps a %s of ends %s", async (name, ends) => {
		const line = (anchor: string): OdtParts =>
			document(`<draw:${name} draw:style-name="fr1" text:anchor-type="${anchor}" ${ends}/>`, `${PLACED} ${STROKE}`)
		const flat = !ends.includes("2cm")
		const moved = await changed(line("paragraph"), MOVE)

		expect(offsets(moved.document)).toEqual(["254000", "127000"])
		expect(moved.body).not.toMatch(/ svg:(?:x|y|width|height|d)=| draw:start-shape=/u)
		// Its ends keep their sides.
		expect(moved.body).toContain(/x1="4cm"/u.test(ends) ? 'svg:x1="105.03937pt"' : 'svg:x1="20pt"')

		if (!flat) {
			const sized = await changed(line("paragraph"), RESIZE)

			expect(extent(sized.document)).toBe('<wp:extent cx="1800000" cy="1200000"/>')
			expect(offsets(sized.document)).toEqual(["360000", "180000"])
		}

		const turned = await changed(line("paragraph"), { type: "drawing.rotate", by: 90 })

		expect(turned.document).toContain('<a:xfrm rot="5400000">')
		expect(offsets(turned.document)).toEqual(["360000", "180000"])

		const wrapped = await changed(line("paragraph"), { type: "drawing.wrap", mode: "behind" })

		expect(wrapped.body).toContain(ends)
		expect((await changed(line("as-char"), { type: "drawing.wrap", mode: "square" })).document).toContain("<wp:wrapSquare ")
	})

	it("refuses a chart when nothing says which frame of the source it is", async () => {
		const nameless = chart.replace(' draw:name="Source"', "")
		const opened = await editOdt(odtBytes(beside(`<text:p>One ${group(CONTROL)} and ${nameless} two</text:p>`)), { prove: false })

		selectDrawing(opened)
		await run(opened, MOVE)
		await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
	})

	it("keeps the style of a moved picture that states its wrap and place already", async () => {
		const { body } = await changed(document(frame(FLOATING, IMAGE)), MOVE)

		expect(body).toMatch(/<draw:frame [^>]*draw:style-name="fr1" [^>]*svg:x="20pt"/u)
	})

	it("takes the dashed outline off a picture, with its line ends", async () => {
		const dashed = `${PLACED} draw:stroke="dash" draw:stroke-dash="Dash" svg:stroke-width="0.1cm" svg:stroke-color="#ff0000" draw:marker-start="Arrow"`
		const none = await changed(document(frame(FLOATING, IMAGE), dashed), { type: "drawing.outline", color: "none" })

		expect(none.graphic).toContain('draw:stroke="none"')
		expect(none.graphic).not.toContain("draw:marker-start=")
	})

	const noted = (inner: string, kind = "footnote"): OdtParts => ({
		...document(""),
		body: `<text:p>One<text:note text:id="n1" text:note-class="${kind}"><text:note-citation>1</text:note-citation><text:note-body><text:p>Note ${inner}</text:p></text:note-body></text:note> two</text:p><text:p>Three</text:p>`
	})

	it.each(["footnote", "endnote"])("keeps the object of a chart in a %s whose text or whose chart is changed", async kind => {
		const inline = frame(INLINE, OBJECT + REPLACEMENT)
		const typed = await editing(noted(inline, kind))

		enterStory(typed, kind)
		typed.editor.dispatch(typed.editor.state.tr.insertText("My ", typed.editor.state.doc.content.size - 1))
		expect((await saved(typed)).content).toContain(inline)

		const described = await editing(noted(inline, kind))
		let at = -1

		enterStory(described, kind)
		described.editor.state.doc.descendants((node, pos) => {
			if (node.type.name === "drawing") at = pos

			return at < 0
		})
		described.editor.dispatch(described.editor.state.tr.setSelection(NodeSelection.create(described.editor.state.doc, at)))
		await run(described, { type: "drawing.altText", text: "Sales" })
		expect((await saved(described)).content).toContain(`${OBJECT}${REPLACEMENT}<svg:desc>Sales</svg:desc></draw:frame>`)
	})

	it("keeps the object of a chart taken from a footnote into the text of an earlier paragraph and described", async () => {
		const note = noted(frame(INLINE, OBJECT + REPLACEMENT))
		const opened = await editing({ ...note, body: `<text:p>Zero</text:p><text:p>Kept</text:p>${note.body}` })
		const part = (name: string): string => decodeUtf8(opened.source.translation.parts.get(name) as Uint8Array)
		const drawing = /<w:drawing>.*<\/w:drawing>/su.exec(part("word/footnotes.xml"))?.[0] ?? ""
		const described = drawing.replace(/(<wp:docPr [^>]*?)\/>/u, '$1 descr="Sales"/>')
		const { bytes } = await writeOdt(opened.source, {
			parts: new Map([
				["word/document.xml", strToU8(part("word/document.xml").replace("<w:r>", () => `<w:r>${described}</w:r><w:r>`))],
				["word/footnotes.xml", strToU8(part("word/footnotes.xml").replace(drawing, ""))]
			])
		})

		expect(await zipPartText(bytes)).toMatch(
			/<text:p><draw:frame [^>]*><draw:object [^>]*\/><draw:image [^>]*\/><svg:desc>Sales<\/svg:desc><\/draw:frame>Zero/u
		)
	})

	it("refuses a footnote written anew when nothing says which of its frames a chart is", async () => {
		const nameless = frame(INLINE, OBJECT + REPLACEMENT).replace(' draw:name="Source"', "")
		const opened = await editOdt(odtBytes({ ...noted(`${group(CONTROL)} and ${nameless}`) }), { prove: false })

		enterStory(opened, "footnote")
		opened.editor.dispatch(opened.editor.state.tr.insertText("My ", firstText(opened.editor.state.doc)))
		await expect(saveOdt(opened)).rejects.toThrow(OdtWriteRefusal)
	})

	it.each([
		["", ""],
		[" beside a group", shapes]
	])("keeps the object of a chart moved in a header%s", async (_name, other) => {
		const opened = await editOdt(
			odtBytes({
				body: BODY,
				stylesAutomatic: `<style:style style:name="fr1" style:family="graphic"><style:graphic-properties ${PLACED.replace(' style:vertical-pos="from-top"', "")} fo:border="1pt solid #ff0000"/></style:style><style:style style:name="gr1" style:family="graphic"><style:graphic-properties ${PLACED} draw:fill="none" draw:stroke="none"/></style:style><style:page-layout style:name="pm1"><style:page-layout-properties fo:page-width="21cm" fo:page-height="29.7cm" fo:margin-top="2cm" fo:margin-bottom="2cm" fo:margin-left="2cm" fo:margin-right="2cm"/><style:header-style><style:header-footer-properties fo:min-height="0cm" fo:margin-bottom="0.5cm"/></style:header-style></style:page-layout>`,
				masters: `<style:master-page style:name="Standard" style:page-layout-name="pm1"><style:header><text:p>Head ${other}${frame(FLOATING, OBJECT + REPLACEMENT)}</text:p></style:header></style:master-page>`,
				extra
			})
		)

		enterStory(opened, "header")

		let at = -1

		opened.editor.state.doc.descendants((node, pos) => {
			if (node.type.name === "drawing") at = pos

			return at < 0
		})
		opened.editor.dispatch(opened.editor.state.tr.setSelection(NodeSelection.create(opened.editor.state.doc, at)))
		await run(opened, MOVE)

		const { styles } = await saved(opened)

		expect(styles).toMatch(/<draw:frame draw:style-name="fr\d+" [^>]*svg:x="20pt" svg:y="10pt"[^>]*><draw:object /u)
		expect(styles.match(/fo:border="1pt solid #ff0000"/gu)?.length).toBeGreaterThan(1)
	})
})
