import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it, vi } from "vitest"
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection } from "prosemirror-state"
import type { DocxEditorCommand } from "@filen/office/core/docx/edit"
import { ZipArchive, bytesSource, type PartBytes } from "@filen/office/core/opc"
import { decodeUtf8, parseXml } from "@filen/office/core/xml"
import { splitParagraph } from "../core/docx/paged/index"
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
	return new RegExp(`<style:style style:name="${name}" style:family="graphic">(.*?)</style:style>`, "u").exec(content)?.[1] ?? ""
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

		expect(frame).not.toBe("fr1")
		expect(graphicStyle(content, frame)).toContain(
			'draw:stroke="solid" svg:stroke-color="#ff0000" svg:stroke-width="2pt" draw:fill="none" fo:border="2pt solid #ff0000"'
		)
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

	it.each<[string, DocxEditorCommand, RegExp]>([
		["the colour", { type: "drawing.outline", color: "FF0000" }, /fo:border="0.75pt solid #FF0000"/iu],
		["the width", { type: "drawing.outline", width: 6350 }, /draw:stroke="none"/u],
		["a width of nothing", { type: "drawing.outline", width: 0 }, /draw:stroke="none"/u],
		["both", { type: "drawing.outline", color: "FF0000", width: 25_400 }, /fo:border="2pt solid #FF0000"/iu]
	])("saves %s set of an inline picture's outline that is none of a width, as Word writes it", async (_name, command, written) => {
		const opened = await editing(sourcePicture('fo:border="0.01042in none"'))

		selectDrawing(opened)
		await run(opened, command)

		const { content } = await saved(opened)

		expect(content).toMatch(written)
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

	// Read as one group drawing, which the writer has no form for: refused rather than written as something else.
	it.each([
		["moved", { type: "drawing.position", x: 254_000, y: 127_000 }],
		["resized", { type: "drawing.resize", cx: 720_000, cy: 720_000 }],
		["described", { type: "drawing.altText", text: "Logo" }]
	] as const)("refuses an aligned group that is %s", async (_, command) => {
		const opened = await editOdt(odtBytes(ALIGNED_GROUP))

		selectDrawing(opened)
		await run(opened, command)
		await expect(saveOdt(opened)).rejects.toThrow("a new or changed chart, group or diagram")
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
