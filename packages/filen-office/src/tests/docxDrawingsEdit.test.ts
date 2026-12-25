import { readFileSync } from "node:fs"
import type { Node } from "prosemirror-model"
import { NodeSelection, TextSelection, type EditorState } from "prosemirror-state"
import { describe, expect, it } from "vitest"
import { Item, type DrawingInfo } from "@filen/office/core/docx"
import { docxSchema, parseDocxEditorCommand, type DocxEditorCommand } from "@filen/office/core/docx/edit"
import { drawingPageBoxes, type PagedEditor } from "@filen/office/core/docx/paged"
import { saveDocx } from "@filen/office/core/docx/write"
import { parseXml } from "@filen/office/core/xml"
import type { PageBox } from "../core/docx/objects/hits"
import { changeDrawing, drawingState, mediaInUse, releaseUnusedMedia, settleMedia } from "../core/docx/objects/edit"
import { editHeader } from "../core/docx/stories/headers"
import { MAX_IMAGE_PIXELS, naturalExtent, sniffImage, type DocxImageInfo } from "../core/docx/objects/images"
import { editStyle } from "../core/docx/write/atoms/drawings"
import { openBytes } from "./docxEditFixtures"
import { buildDocx, p } from "./docxSynthetic"
import { pageDigest, pagedEditor, savedDigest, settleAll } from "./pagedFixtures"
import { CropDrag, DrawingDrag, cropSides, handlePoints, moveCommand, resizedBox } from "../react/docx/edit/objects"

const nodes = docxSchema.nodes
const decoder = new TextDecoder()

// ---- pictures --------------------------------------------------------------------------------------------

function u32(value: number): number[] {
	return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255]
}

function chunk(type: string, data: readonly number[]): number[] {
	return [...u32(data.length), ...[...type].map(c => c.charCodeAt(0)), ...data, 0, 0, 0, 0]
}

// A PNG header of a width x height picture (pHYs for `dpi`); the pixels are not needed to place it.
function png(width: number, height: number, dpi?: number): Uint8Array {
	const ppm = dpi === undefined ? 0 : Math.round(dpi / 0.0254)

	return new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk("IHDR", [...u32(width), ...u32(height), 8, 6, 0, 0, 0]),
		...(dpi === undefined ? [] : chunk("pHYs", [...u32(ppm), ...u32(ppm), 1])),
		...chunk("IEND", [])
	])
}

function jpeg(width: number, height: number, dpi: number): Uint8Array {
	return new Uint8Array([
		0xff,
		0xd8,
		0xff,
		0xe0,
		0,
		16,
		0x4a,
		0x46,
		0x49,
		0x46,
		0,
		1,
		1,
		1,
		dpi >> 8,
		dpi & 255,
		dpi >> 8,
		dpi & 255,
		0,
		0,
		0xff,
		0xc0,
		0,
		11,
		8,
		height >> 8,
		height & 255,
		width >> 8,
		width & 255,
		1,
		1,
		0x11,
		0,
		0xff,
		0xd9
	])
}

const SVG = new TextEncoder().encode(
	'<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="2in" height="1in" viewBox="0 0 200 100"/>'
)

function inlinePicture(cx: number, cy: number, id = 1, rel = "rIdImg", descr?: string): string {
	return (
		`<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" wp14:anchorId="1A2B3C4D"><wp:extent cx="${cx}" cy="${cy}"/>` +
		`<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${id}" name="Picture ${id}"${descr === undefined ? "" : ` descr="${descr}"`}/>` +
		'<wp:cNvGraphicFramePr><a:graphicFrameLocks noChangeAspect="1"/></wp:cNvGraphicFramePr>' +
		'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr>' +
		`<pic:cNvPr id="0" name="a.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rel}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
		`<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
		"</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
	)
}

const FLOATING =
	'<wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="5" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
	'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>1905000</wp:posOffset></wp:positionH>' +
	'<wp:positionV relativeFrom="paragraph"><wp:posOffset>1905000</wp:posOffset></wp:positionV>'

function anchoredShape(cx: number, cy: number): string {
	const choice =
		'<w:drawing><wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251659264" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>12700</wp:posOffset></wp:positionH>' +
		'<wp:positionV relativeFrom="paragraph"><wp:posOffset>25400</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/>` +
		'<wp:wrapTight wrapText="bothSides"><wp:wrapPolygon edited="1"><wp:start x="0" y="0"/><wp:lineTo x="0" y="21000"/><wp:lineTo x="21600" y="21600"/><wp:lineTo x="21600" y="0"/><wp:lineTo x="0" y="0"/></wp:wrapPolygon></wp:wrapTight>' +
		'<wp:docPr id="7" name="Rectangle 7"/><wp:cNvGraphicFramePr/>' +
		'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"><wps:wsp><wps:cNvSpPr/>' +
		`<wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>` +
		"<wps:bodyPr/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing>"
	const fallback =
		'<w:pict><v:rect id="Rectangle 7" o:spid="_x0000_s1026" style="position:absolute;margin-left:1pt;margin-top:2pt;width:150pt;height:75pt;z-index:251659264;mso-position-horizontal-relative:text;mso-position-vertical-relative:text">' +
		'<w10:wrap type="tight"/></v:rect></w:pict>'

	return `<w:r><mc:AlternateContent><mc:Choice Requires="wps">${choice}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent></w:r>`
}

const W10 = 'xmlns:w10="urn:schemas-microsoft-com:office:word"'

function docx(body: string, media = true, section = ""): Uint8Array {
	return buildDocx({
		document:
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" ' +
			'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" ' +
			'xmlns:wp14="http://schemas.microsoft.com/office/word/2010/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
			'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape" ' +
			'xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" ' +
			`${W10} mc:Ignorable="wp14"><w:body>${body}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>${section}</w:sectPr></w:body></w:document>`,
		...(media
			? {
					relationships: [{ id: "rIdImg", type: "image", target: "media/a.png" }],
					parts: [{ name: "word/media/a.png", data: png(200, 100) }]
				}
			: {})
	})
}

// An inline picture with a:srcRect `rect` after its blip.
function croppedPicture(cx: number, cy: number, rect: string): string {
	return inlinePicture(cx, cy).replace('<a:blip r:embed="rIdImg"/>', `<a:blip r:embed="rIdImg"/>${rect}`)
}

// A picture in mc:AlternateContent with the VML copy Word keeps for older readers.
function alternatePicture(cx: number, cy: number): string {
	const fallback =
		'<w:pict><v:shape id="Picture 1" o:spid="_x0000_i1025" type="#_x0000_t75" style="width:150pt;height:75pt">' +
		'<v:imagedata r:id="rIdImg" o:title=""/></v:shape></w:pict>'

	return inlinePicture(cx, cy).replace(
		/<w:drawing>.*<\/w:drawing>/,
		drawing =>
			`<mc:AlternateContent><mc:Choice Requires="wps">${drawing}</mc:Choice><mc:Fallback>${fallback}</mc:Fallback></mc:AlternateContent>`
	)
}

const INLINE = docx(
	p("Before") + `<w:p>${'<w:r><w:t xml:space="preserve">Picture </w:t></w:r>'}${inlinePicture(1905000, 952500)}</w:p>` + p("After")
)
const ANCHORED = docx(
	`<w:p>${anchoredShape(1905000, 952500)}<w:r><w:t>Text beside a shape that wraps tightly.</w:t></w:r></w:p>` + p("After")
)

// ---- helpers ---------------------------------------------------------------------------------------------

function drawingPos(doc: Node, index = 0): number {
	let found = -1
	let count = 0

	doc.descendants((node, pos) => {
		if (found >= 0) return false
		if (node.type === nodes.drawing) {
			if (count++ === index) found = pos
		}

		return true
	})

	if (found < 0) throw new Error("no drawing")

	return found
}

function select(editor: PagedEditor, index = 0): void {
	const doc = editor.session.state.doc

	editor.dispatch(editor.session.state.tr.setSelection(NodeSelection.create(doc, drawingPos(doc, index))))
}

async function run(editor: PagedEditor, command: DocxEditorCommand): Promise<boolean> {
	const result = await editor.execute(command)

	await settleAll(editor)

	return result
}

interface Saved {
	readonly bytes: Uint8Array
	readonly drawings: readonly DrawingInfo[]
}

async function saved(
	editor: PagedEditor,
	pkg: Parameters<typeof saveDocx>[0]["pkg"],
	context: Parameters<typeof saveDocx>[0]["context"]
): Promise<Saved> {
	const result = await saveDocx({ pkg, context, sessions: editor.sessions })
	const bytes = result.bytes as Uint8Array
	const opened = await openBytes(bytes)

	return {
		bytes,
		drawings: opened.model.drawings.filter((drawing): drawing is DrawingInfo => drawing !== undefined)
	}
}

async function partText(bytes: Uint8Array, name: string): Promise<string | undefined> {
	const opened = await openBytes(bytes)

	return opened.pkg.has(name) ? decoder.decode(await opened.pkg.opc.read(name)) : undefined
}

async function sameLayout(editor: PagedEditor, bytes: Uint8Array): Promise<void> {
	await settleAll(editor)
	expect(pageDigest(editor.layout)).toEqual(await savedDigest(bytes))
}

// ---- tests -----------------------------------------------------------------------------------------------

describe("docx picture sniffing", () => {
	it("reads format, pixel size and resolution from headers only", () => {
		expect(sniffImage(png(300, 150, 300))).toMatchObject({ format: "png", width: 300, height: 150, contentType: "image/png" })
		expect((sniffImage(png(300, 150, 300)) as DocxImageInfo).dpiX).toBeCloseTo(300, 0)
		expect(sniffImage(jpeg(640, 480, 72))).toMatchObject({ format: "jpeg", width: 640, height: 480, dpiX: 72, extension: "jpeg" })
		expect(sniffImage(SVG)).toMatchObject({ format: "svg", width: 192, height: 96 })
		expect(naturalExtent(sniffImage(png(96, 48)) as DocxImageInfo)).toEqual({ cx: 914400, cy: 457200 })
		expect(naturalExtent(sniffImage(png(300, 150, 300)) as DocxImageInfo).cx).toBeCloseTo(914400, -3)

		// An EXIF orientation of a quarter turn (6: turned clockwise) shows the frame turned.
		const exif = (orientation: number): Uint8Array => {
			const frame = jpeg(640, 480, 72)
			// APP1 "Exif": a big-endian TIFF header, IFD0 with the orientation (a SHORT) alone.
			const app1 = [0xff, 0xe1, 0, 34, ..."Exif\0\0", ..."MM\0*"].map(value =>
				typeof value === "string" ? value.charCodeAt(0) : value
			)

			return new Uint8Array([
				...frame.slice(0, 2),
				...app1,
				0,
				0,
				0,
				8,
				0,
				1,
				0x01,
				0x12,
				0,
				3,
				0,
				0,
				0,
				1,
				0,
				orientation,
				0,
				0,
				0,
				0,
				0,
				0,
				...frame.slice(2)
			])
		}

		expect(sniffImage(exif(6))).toMatchObject({ format: "jpeg", width: 480, height: 640 })
		expect(sniffImage(exif(3))).toMatchObject({ format: "jpeg", width: 640, height: 480 })
	})

	it("refuses what Word does not read, and pictures past the limits", () => {
		expect(sniffImage(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 "))).toBe("webp")
		expect(sniffImage(new Uint8Array([1, 2, 3, 4]))).toBe("format")
		expect(sniffImage(png(5000, 5000))).toBe("pixels")
		expect(5000 * 5000).toBeGreaterThan(MAX_IMAGE_PIXELS)
		expect(sniffImage(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("corrupt")

		const svg = (text: string): ReturnType<typeof sniffImage> => sniffImage(new TextEncoder().encode(text))

		// A DOCTYPE that could expand is refused, judged over its whole subset; plain string entities are fine.
		expect(svg('<?xml version="1.0"?><!DOCTYPE svg [<!ENTITY a "x"><!ENTITY b "&a;&a;">]><svg width="10" height="10"/>')).toBe("format")
		expect(svg('<!DOCTYPE svg [<!ENTITY a "]>"><!ENTITY % p "x">]><svg width="10" height="10"/>')).toBe("format")
		expect(svg('<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]><svg/>')).toBe("format")
		expect(svg('<!DOCTYPE svg [<!ENTITY ns_svg "http://www.w3.org/2000/svg">]><svg width="10" height="20"/>')).toMatchObject({
			format: "svg",
			width: 10,
			height: 20
		})
		expect(svg('<!DOCTYPE svg [<!ENTITY a "<svg">')).toBe("corrupt")
		// Vector pictures are not held to the pixel limit by the size they declare.
		expect(svg('<svg xmlns="http://www.w3.org/2000/svg" width="10000" height="10000"/>')).toMatchObject({ format: "svg" })
	})

	it("edits VML styles property by property", () => {
		expect(
			editStyle(
				"position:absolute;width:10pt;height:5pt",
				new Map([
					["width", "20pt"],
					["rotation", "90"]
				])
			)
		).toBe("position:absolute;width:20pt;height:5pt;rotation:90")
		expect(editStyle("width:1pt;Margin-Left:3pt", new Map([["margin-left", null]]))).toBe("width:1pt")
	})
})

describe("docx drawing commands", () => {
	it("resizes an inline picture keeping its proportions, writes extent and transform, and undoes to the source", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		select(editor)
		expect(editor.snapshot().context.drawing).toMatchObject({
			kind: "picture",
			wrap: "inline",
			cx: 1905000,
			cy: 952500,
			resizable: true
		})
		expect(editor.canExecute("drawing.resize")).toBe(true)
		expect(editor.canExecute("drawing.position")).toBe(false)

		expect(await run(editor, { type: "drawing.resize", cx: 3810000, cy: 100, keepRatio: true })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ cx: 3810000, cy: 1905000 })

		const after = await saved(editor, pkg, context)

		expect(after.drawings[0]).toMatchObject({ width: 3810000, height: 1905000, placement: "inline" })

		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:ext cx="3810000" cy="1905000"/>')
		expect(xml).toContain('wp14:anchorId="1A2B3C4D"')
		await sameLayout(editor, after.bytes)

		expect(await run(editor, { type: "history.undo" })).toBe(true)

		const back = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(await partText(back.bytes as Uint8Array, "word/document.xml")).toBe(await partText(INLINE, "word/document.xml"))
	})

	// A percentage as thousandths of a percent, or as Strict writes it ("NN%").
	for (const height of ["20000", "20%"]) {
		it(`turns a relative size (${height}) absolute along the axis a resize sets, as Word writes an absolute size`, async () => {
			const relative = docx(
				`<w:p>${anchoredShape(1905000, 952500)
					.replace(
						"</wp:anchor>",
						`<wp14:sizeRelH relativeFrom="margin"><wp14:pctWidth>40000</wp14:pctWidth></wp14:sizeRelH><wp14:sizeRelV relativeFrom="margin"><wp14:pctHeight>${height}</wp14:pctHeight></wp14:sizeRelV></wp:anchor>`
					)
					.replace("height:75pt;", "height:75pt;mso-width-percent:400;mso-height-percent:200;mso-height-percent:200;")}</w:p>` +
					p("After")
			)
			const { editor, pkg, context } = await pagedEditor(relative)

			select(editor)
			expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 1905000 })).toBe(true)

			const after = await saved(editor, pkg, context)
			const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

			expect(xml).toContain("<wp14:pctWidth>40000</wp14:pctWidth>")
			expect(xml).toContain("<wp14:pctHeight>0</wp14:pctHeight>")
			expect(xml).toContain("height:150pt;mso-width-percent:400;mso-height-percent:0;")
			await sameLayout(editor, after.bytes)
		})
	}

	it("saves a drawing of a relative size resized and set inline, in either order", async () => {
		const sizes = (local: "H" | "V", child: string): string =>
			`<wp14:sizeRel${local} relativeFrom="margin"><wp14:${child}>40000</wp14:${child}></wp14:sizeRel${local}>`

		for (const relative of [sizes("H", "pctWidth") + sizes("V", "pctHeight"), sizes("V", "pctHeight")]) {
			const source = docx(
				`<w:p>${anchoredShape(1905000, 952500).replace("</wp:anchor>", `${relative}</wp:anchor>`)}</w:p>` + p("After")
			)
			const resize: DocxEditorCommand = { type: "drawing.resize", cx: 3810000, cy: 1905000 }
			const inline: DocxEditorCommand = { type: "drawing.wrap", mode: "inline" }

			for (const commands of [
				[resize, inline],
				[inline, resize]
			]) {
				const { editor, pkg, context } = await pagedEditor(source)

				for (const command of commands) {
					select(editor)
					expect(await run(editor, command)).toBe(true)
				}

				const after = await saved(editor, pkg, context)

				expect(after.drawings[0]).toMatchObject({ placement: "inline", width: 3810000, height: 1905000 })
				expect(await partText(after.bytes, "word/document.xml")).not.toContain("wp14:sizeRel")
				await sameLayout(editor, after.bytes)
			}
		}
	})

	it("sets and clears alt text on wp:docPr and the picture", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		select(editor)
		expect(await run(editor, { type: "drawing.altText", text: 'A "bar" chart & <more>' })).toBe(true)

		const xml = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('descr="A &quot;bar&quot; chart &amp; &lt;more>"')
		expect(xml.match(/descr=/g)).toHaveLength(2)
		expect(editor.snapshot().context.drawing?.altText).toBe('A "bar" chart & <more>')

		select(editor)
		expect(await run(editor, { type: "drawing.altText", text: "" })).toBe(true)
		expect(editor.snapshot().context.drawing?.altText).toBe("")

		// Described, a picture marked decorative is no longer marked so.
		const decorative = await pagedEditor(
			docx(
				`<w:p>${inlinePicture(1905000, 952500).replace(
					'name="Picture 1"/>',
					'name="Picture 1"><a:extLst><a:ext uri="{C183D7F6-B498-43B3-948B-1728B52AA6E4}"><adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="1"/></a:ext></a:extLst></wp:docPr>'
				)}</w:p>`
			)
		)

		select(decorative.editor)
		expect(await run(decorative.editor, { type: "drawing.altText", text: "A logo" })).toBe(true)

		const described =
			(await partText((await saved(decorative.editor, decorative.pkg, decorative.context)).bytes, "word/document.xml")) ?? ""

		expect(described).toContain('name="Picture 1" descr="A logo"><a:extLst>')
		expect(described).toContain('<adec:decorative xmlns:adec="http://schemas.microsoft.com/office/drawing/2017/decorative" val="0"/>')
	})

	it("rotates in quarter turns, the inline effect extent covering the turned box", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		select(editor)
		expect(await run(editor, { type: "drawing.rotate", by: 90 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:xfrm rot="5400000">')
		expect(xml).toContain('<wp:effectExtent l="-476250" t="476250" r="-476250" b="476250"/>')
		expect(after.drawings[0]).toMatchObject({ effectLeft: -476250, effectTop: 476250 })
		await sameLayout(editor, after.bytes)

		select(editor)
		expect(await run(editor, { type: "drawing.rotate", by: 270 })).toBe(true)
		expect(editor.snapshot().context.drawing?.rotation).toBe(0)
		expect(editor.session.state.selection instanceof NodeSelection).toBe(true)
	})

	it("turns an inline picture into a floating one and back, wrapping and moving it", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "square" })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ wrap: "square", anchored: true, relH: "column", relV: "paragraph" })

		let after = await saved(editor, pkg, context)

		expect(after.drawings[0]).toMatchObject({ placement: "anchor", anchor: { wrap: "square", behindDoc: false } })
		await sameLayout(editor, after.bytes)
		// The z order it is laid out with in the editor is the one saved, and saved again, the same bytes.
		await settleAll(editor)
		expect(editor.layout.objects.floats.map(float => float?.zOrder).filter(z => z !== undefined)).toEqual([
			after.drawings[0]?.anchor?.relativeHeight
		])
		expect(await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")).toBe(
			await partText(after.bytes, "word/document.xml")
		)

		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 914400, y: 457200, relH: "page", relV: "page" })).toBe(true)
		after = await saved(editor, pkg, context)
		expect(after.drawings[0]?.anchor).toMatchObject({
			horizontal: { relativeFrom: "page", offset: 914400 },
			vertical: { relativeFrom: "page", offset: 457200 }
		})
		await sameLayout(editor, after.bytes)

		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "behind" })).toBe(true)
		after = await saved(editor, pkg, context)
		expect(after.drawings[0]?.anchor).toMatchObject({ wrap: "none", behindDoc: true })
		await sameLayout(editor, after.bytes)

		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "inline" })).toBe(true)
		after = await saved(editor, pkg, context)
		expect(after.drawings[0]).toMatchObject({ placement: "inline", width: 1905000 })

		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('wp14:anchorId="1A2B3C4D"')
		expect(xml).not.toContain("positionH")
		await sameLayout(editor, after.bytes)
	})

	// A picture taller than the page above and below which nothing wraps leaves pages showing none of the body
	// before its paragraph: made small again, the paragraph comes back to the first of them.
	it("lays a paragraph out again from empty pages before it that a picture too tall for them left", async () => {
		const { editor, pkg, context } = await pagedEditor(
			docx(`<w:p>${inlinePicture(1905000, 952500)}<w:r><w:t xml:space="preserve"> Picture</w:t></w:r></w:p>` + p("After"))
		)

		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "topAndBottom" })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 24000000, keepRatio: false })).toBe(true)
		await sameLayout(editor, (await saved(editor, pkg, context)).bytes)
		select(editor)
		expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 952500, keepRatio: false })).toBe(true)
		await sameLayout(editor, (await saved(editor, pkg, context)).bytes)
		expect(editor.pageCount).toBe(1)
	})

	it("keeps a tight wrap's polygon and brings the VML fallback in line", async () => {
		const { editor, pkg, context } = await pagedEditor(ANCHORED)

		select(editor)
		expect(editor.snapshot().context.drawing).toMatchObject({ kind: "shape", wrap: "tight", x: 12700, y: 25400 })
		expect(await run(editor, { type: "drawing.resize", cx: 3810000, cy: 1905000 })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "through" })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 63500, y: 127000 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain(
			'<wp:wrapThrough wrapText="bothSides"><wp:wrapPolygon edited="1"><wp:start x="0" y="0"/><wp:lineTo x="0" y="21000"/>'
		)
		expect(xml).toContain("width:300pt;height:150pt")
		expect(xml).toContain("margin-left:5pt;margin-top:10pt")
		expect(xml).toContain('<w10:wrap type="through"/>')
		expect(xml).toContain("<mc:Fallback>")
		expect(after.drawings[0]).toMatchObject({ width: 3810000, anchor: { wrap: "through", horizontal: { offset: 63500 } } })
		await sameLayout(editor, after.bytes)
	})

	it("keeps an aligned drawing's VML copy aligned when only its wrapping changes, and moves it once moved", async () => {
		const aligned = docx(
			`<w:p>${anchoredShape(1905000, 952500)
				.replace(
					'<wp:positionH relativeFrom="column"><wp:posOffset>12700</wp:posOffset>',
					'<wp:positionH relativeFrom="margin"><wp:align>center</wp:align>'
				)
				.replace(
					"margin-left:1pt;margin-top:2pt;width:150pt;height:75pt;z-index:251659264;mso-position-horizontal-relative:text",
					"margin-left:0;margin-top:2pt;width:150pt;height:75pt;z-index:251659264;mso-position-horizontal:center;mso-position-horizontal-relative:margin"
				)}</w:p>` + p("After")
		)
		const { editor, pkg, context } = await pagedEditor(aligned)

		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "behind" })).toBe(true)

		const wrapped = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(wrapped).toContain('<wp:positionH relativeFrom="margin"><wp:align>center</wp:align></wp:positionH>')
		expect(wrapped).toContain(
			'style="position:absolute;margin-left:0;margin-top:2pt;width:150pt;height:75pt;z-index:-251658240;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical-relative:text"'
		)

		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 63500, y: 127000 })).toBe(true)

		const moved = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(moved).toContain("margin-left:5pt;margin-top:10pt")
		expect(moved).toContain("mso-position-horizontal:absolute")
	})

	it("deletes the selected drawing, and with it the part only it used; undone, all of it is written again", async () => {
		// The picture's part with its own Override: Word writes neither once nothing uses the part.
		const { editor, pkg, context } = await pagedEditor(
			buildDocx({
				body: p("Before") + `<w:p>${inlinePicture(1905000, 952500)}</w:p>` + p("After"),
				relationships: [{ id: "rIdImg", type: "image", target: "media/a.png" }],
				parts: [{ name: "word/media/a.png", contentType: "image/png", data: png(200, 100) }]
			})
		)

		select(editor)
		expect(await run(editor, { type: "drawing.delete" })).toBe(true)

		const after = await saved(editor, pkg, context)

		expect(after.drawings).toHaveLength(0)
		expect(await partText(after.bytes, "word/media/a.png")).toBeUndefined()
		expect(await partText(after.bytes, "word/_rels/document.xml.rels")).not.toContain('Id="rIdImg"')
		expect(await partText(after.bytes, "[Content_Types].xml")).not.toContain('PartName="/word/media/a.png"')
		expect(await partText(after.bytes, "word/document.xml")).toContain("After")

		expect(await run(editor, { type: "history.undo" })).toBe(true)

		const undone = await saved(editor, pkg, context)
		const reopened = await openBytes(undone.bytes)
		const ref = reopened.model.mediaRef(undone.drawings[0]?.part ?? -1, undone.drawings[0]?.embedId ?? "")

		expect(undone.drawings).toHaveLength(1)
		expect(await partText(undone.bytes, "word/_rels/document.xml.rels")).toContain('Id="rIdImg"')
		expect(await partText(undone.bytes, "[Content_Types].xml")).toContain('PartName="/word/media/a.png"')
		expect(ref).toMatchObject({ partName: "word/media/a.png", contentType: "image/png" })
		expect(await reopened.model.media(ref as NonNullable<typeof ref>)).toEqual(png(200, 100))
	})

	it("keeps a picture part another story still uses when one use of it is deleted", async () => {
		const logo = (rel: string): string =>
			`<w:p><w:r><w:t xml:space="preserve">Logo </w:t></w:r>${inlinePicture(914400, 457200, 3, rel)}</w:p>`
		const shared = (): Uint8Array =>
			buildDocx({
				body:
					p("Body") +
					logo("rIdImg") +
					'<w:sectPr><w:headerReference w:type="default" r:id="rIdH"/><w:pgSz w:w="12240" w:h="15840"/>' +
					'<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
				headers: { rIdH: logo("rIdLogo") },
				relationships: [{ id: "rIdImg", type: "image", target: "media/a.png" }],
				parts: [
					{ name: "word/media/a.png", contentType: "image/png", data: png(96, 48) },
					{
						name: "word/_rels/header1.xml.rels",
						data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/></Relationships>'
					}
				]
			})
		const kept = async (bytes: Uint8Array): Promise<void> => {
			expect(await partText(bytes, "word/media/a.png")).toBeDefined()
			expect(await partText(bytes, "[Content_Types].xml")).toContain('PartName="/word/media/a.png"')
		}

		// The body's use deleted: its relationship goes, the header's and the part stay.
		const body = await pagedEditor(shared())

		select(body.editor)
		expect(await run(body.editor, { type: "drawing.delete" })).toBe(true)

		const withoutBody = (await saved(body.editor, body.pkg, body.context)).bytes

		await kept(withoutBody)
		expect(await partText(withoutBody, "word/_rels/document.xml.rels")).not.toContain('Id="rIdImg"')
		expect(await partText(withoutBody, "word/_rels/header1.xml.rels")).toContain('Id="rIdLogo"')
		expect(await partText(withoutBody, "word/header1.xml")).toContain('r:embed="rIdLogo"')
		body.editor.dispose()

		// The header's use deleted: the body's relationship and the part stay.
		const header = await pagedEditor(shared())

		await settleAll(header.editor)
		expect(editHeader(header.editor, "header", 0)).toBe(true)
		select(header.editor)
		expect(await run(header.editor, { type: "drawing.delete" })).toBe(true)

		const withoutHeader = (await saved(header.editor, header.pkg, header.context)).bytes

		await kept(withoutHeader)
		expect(await partText(withoutHeader, "word/_rels/document.xml.rels")).toContain('Id="rIdImg"')
		expect(await partText(withoutHeader, "word/document.xml")).toContain('r:embed="rIdImg"')
		expect(await partText(withoutHeader, "word/header1.xml")).not.toContain("rIdLogo")
		header.editor.dispose()
	})
})

// A position in percent as Word writes one: an mc:AlternateContent child of the anchor per axis, its fallback holding the
// offset Word worked out.
function percentPosition(axis: "H" | "V", percent: number, offset: number): string {
	return (
		`<mc:AlternateContent><mc:Choice Requires="wp14"><wp:position${axis} relativeFrom="page"><wp14:pctPos${axis}Offset>${percent}</wp14:pctPos${axis}Offset></wp:position${axis}></mc:Choice>` +
		`<mc:Fallback><wp:position${axis} relativeFrom="page"><wp:posOffset>${offset}</wp:posOffset></wp:position${axis}></mc:Fallback></mc:AlternateContent>`
	)
}

const POSITION_H = '<wp:positionH relativeFrom="column"><wp:posOffset>12700</wp:posOffset></wp:positionH>'
const POSITION_V = '<wp:positionV relativeFrom="paragraph"><wp:posOffset>25400</wp:posOffset></wp:positionV>'

describe("docx drawings placed by a percentage of the page", () => {
	it("reads them where Word's fallback offsets put them and moves them without a second position", async () => {
		const bytes = new Uint8Array(readFileSync(new URL("./fixtures/docx-corpus/oxpt__HC031-Complicated-Document.docx", import.meta.url)))
		const { editor, pkg, context } = await pagedEditor(bytes)
		// The drawing before them is aligned.
		const placed = [1, 2].map(index => {
			select(editor, index)

			return editor.snapshot().context.drawing
		})

		expect(placed).toMatchObject([
			{ x: 3536315, y: 6939915, relH: "page", relV: "page" },
			{ x: 3536315, y: 3520440, relH: "page", relV: "page" }
		])
		expect(context.model.drawings.find(drawing => drawing?.anchor?.vertical?.offset === 6939915)?.anchor).toMatchObject({
			horizontal: { percentOffset: 45500 },
			vertical: { percentOffset: 69000 }
		})

		select(editor, 1)
		expect(await run(editor, { type: "drawing.position", x: 914400, y: 1828800 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""
		const [, first, second] = [...xml.matchAll(/<wp:anchor [\s\S]*?<wp:extent/g)].map(match => match[0])

		expect(first).toContain(
			'<wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1828800</wp:posOffset></wp:positionV>'
		)
		expect(first).not.toContain("mc:AlternateContent")
		expect(second?.match(/<mc:AlternateContent>/g)).toHaveLength(2)
	})

	it("moves one with an axis placed by an offset, its VML copy out of its percentages too", async () => {
		const source = docx(
			`<w:p>${anchoredShape(1905000, 952500)
				.replace(POSITION_H, percentPosition("H", 50000, 3886200))
				.replace("z-index:251659264;", "z-index:251659264;mso-left-percent:500;mso-top-percent:500;")}</w:p>` + p("After")
		)
		const { editor, pkg, context } = await pagedEditor(source)

		select(editor)
		expect(editor.snapshot().context.drawing).toMatchObject({ x: 3886200, y: 25400, relH: "page", relV: "paragraph" })
		// Another change leaves the percentage.
		expect(await run(editor, { type: "drawing.altText", text: "Box" })).toBe(true)

		const described = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(described).toContain(percentPosition("H", 50000, 3886200))
		expect(described).toContain("mso-left-percent:500")

		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 63500, y: 127000 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain(
			'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>63500</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>127000</wp:posOffset></wp:positionV><wp:extent'
		)
		expect(xml).not.toMatch(/mso-(left|top)-percent/)
		await sameLayout(editor, after.bytes)
	})

	it("takes a position written beside a percentage as the drawing's, and drops the percentage when it moves", async () => {
		const both = docx(
			`<w:p>${anchoredShape(1905000, 952500).replace(
				POSITION_H + POSITION_V,
				percentPosition("H", 50000, 3886200) + percentPosition("V", 50000, 5029200) + POSITION_H + POSITION_V
			)}</w:p>` + p("After")
		)
		const { editor, pkg, context } = await pagedEditor(both)

		select(editor)
		expect(editor.snapshot().context.drawing).toMatchObject({ x: 12700, y: 25400, relH: "column", relV: "paragraph" })
		expect(await run(editor, { type: "drawing.position", x: 63500, y: 127000 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml.match(/<wp:position[HV]/g)).toHaveLength(2)
		expect(xml).not.toContain("pctPos")
		await sameLayout(editor, after.bytes)
	})
})

describe("docx drawings of added parts", () => {
	it("reads a drawing of a header copy from the copy, its alt text included", async () => {
		const margins =
			'<w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>'
		const bytes = buildDocx({
			body:
				p("First section") +
				`<w:p><w:pPr><w:sectPr><w:headerReference w:type="default" r:id="rIdH"/>${margins}</w:sectPr></w:pPr></w:p>` +
				p("Second section") +
				`<w:sectPr>${margins}</w:sectPr>`,
			headers: {
				rIdH: `<w:p><w:r><w:t xml:space="preserve">Head </w:t></w:r>${inlinePicture(914400, 457200, 5, "rIdImg", "The logo")}</w:p>`
			},
			parts: [
				{ name: "word/media/a.png", data: png(96, 48) },
				{
					name: "word/_rels/header1.xml.rels",
					data: '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/></Relationships>'
				}
			]
		})
		const { editor, pkg, context } = await pagedEditor(bytes)

		await settleAll(editor)
		expect(editHeader(editor, "header", editor.pageCount - 1)).toBe(true)
		expect(await editor.execute({ type: "header.linkToPrevious" })).toBe(true)
		editor.session.dispatch(editor.session.state.tr.insertText("X", 2))
		await settleAll(editor)

		let drawing: Node | undefined

		editor.session.state.doc.descendants(node => {
			if (node.type === nodes.drawing) drawing = node

			return drawing === undefined
		})
		expect(drawing === undefined ? undefined : drawingState(context, drawing)).toMatchObject({ descr: "The logo", resizable: true })

		const after = await saved(editor, pkg, context)

		expect(after.drawings.filter(found => found.docPrId > 0)).not.toHaveLength(0)
	})
})

describe("docx picture insertion", () => {
	it("inserts a picture as Word does: media part, relationship, Default content type, unique docPr id, its own size", async () => {
		const bytes = docx(p("One") + p("Two"), false)
		const { editor, pkg, context } = await pagedEditor(bytes)
		const media = editor.addMedia(png(96, 48))

		expect(media).toBeDefined()
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 4)))
		expect(editor.canExecute("image.insert")).toBe(true)
		expect(await run(editor, { type: "image.insert", media: media as number, altText: "Logo" })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""
		const rels = (await partText(after.bytes, "word/_rels/document.xml.rels")) ?? ""
		const types = (await partText(after.bytes, "[Content_Types].xml")) ?? ""

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ placement: "inline", graphic: "picture", width: 914400, height: 457200, docPrId: 1 })
		expect(rels).toMatch(/Target="media\/image1\.png"/)
		expect(types).toContain('Extension="png"')
		expect(xml).toContain('descr="Logo"')
		expect(parseXml(new TextEncoder().encode(xml)).count).toBeGreaterThan(0)

		const reopened = await openBytes(after.bytes)
		const ref = reopened.model.mediaRef(after.drawings[0]?.part ?? -1, after.drawings[0]?.embedId ?? "")

		expect(ref).toMatchObject({ partName: "word/media/image1.png", contentType: "image/png" })
		expect(await reopened.model.media(ref as NonNullable<typeof ref>)).toEqual(png(96, 48))
		await sameLayout(editor, after.bytes)

		// Laid out while edited, it is drawn from the editor's media store.
		const shown = editor.edits.model.drawings.find(drawing => drawing?.embedId?.startsWith("filenMedia") === true)
		const pending = shown === undefined ? undefined : editor.edits.model.mediaRef(shown.part, shown.embedId ?? "")

		expect(pending).toMatchObject({ contentType: "image/png", external: false })
		expect(await editor.edits.model.media(pending as NonNullable<typeof pending>)).toEqual(png(96, 48))

		// Undone, nothing of it is written.
		expect(await run(editor, { type: "history.undo" })).toBe(true)

		const undone = await saveDocx({ pkg, context, sessions: editor.sessions })

		expect(await partText(undone.bytes as Uint8Array, "word/media/image1.png")).toBeUndefined()
		// The undo history can bring it back: its bytes stay.
		expect(mediaInUse(editor.sessions.map(session => session.state)).has(media as number)).toBe(true)
	})

	it("writes a picture inserted twice as one media part that both relationships target", async () => {
		const { editor, pkg, context } = await pagedEditor(docx(p("One") + p("Two"), false))

		// The same bytes twice, then other bytes of the same length.
		for (const picture of [png(96, 48), png(96, 48), png(48, 96)]) {
			editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 1)))
			expect(await run(editor, { type: "image.insert", media: editor.addMedia(picture) as number })).toBe(true)
		}

		const after = await saved(editor, pkg, context)
		const rels = (await partText(after.bytes, "word/_rels/document.xml.rels")) ?? ""
		const reopened = await openBytes(after.bytes)
		const parts = after.drawings.map(drawing => reopened.model.mediaRef(drawing.part, drawing.embedId ?? "")?.partName)

		expect(after.drawings).toHaveLength(3)
		expect([...rels.matchAll(/Target="media\/(image\d+\.png)"/g)].map(match => match[1]).sort()).toEqual([
			"image1.png",
			"image2.png",
			"image2.png"
		])
		// Inserted at the start each time, the other picture comes first and the repeated one shares a part.
		expect(parts).toEqual(["word/media/image1.png", "word/media/image2.png", "word/media/image2.png"])
		expect(await partText(after.bytes, "word/media/image3.png")).toBeUndefined()
	})

	it("keeps a registered picture through saves until a picture insertion names it or it is given up", async () => {
		const { editor } = await pagedEditor(docx(p("One"), false))
		const context = editor.session.context
		const states = (): EditorState[] => editor.sessions.map(session => session.state)
		const used = editor.addMedia(png(96, 48)) as number
		const waiting = editor.addMedia(png(96, 48)) as number
		const refused = editor.addMedia(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")) as number

		// A save while the host still asks for the second picture's alt text: neither goes.
		releaseUnusedMedia(context, states())
		expect(await run(editor, { type: "image.insert", media: used })).toBe(true)
		expect(await run(editor, { type: "image.insert", media: refused })).toBe(false)
		releaseUnusedMedia(context, states())
		expect(context.media.bytes(used)).toBeDefined()
		expect(context.media.bytes(waiting)).toBeDefined()
		expect(context.media.bytes(refused)).toBeUndefined()

		settleMedia(context, [waiting])
		releaseUnusedMedia(context, states())
		expect(context.media.bytes(waiting)).toBeUndefined()
		expect(context.media.bytes(used)).toBeDefined()
	})

	it("gives a copied new picture an id of its own, the same at every save", async () => {
		const { editor, pkg, context } = await pagedEditor(docx(p("One") + p("Two"), false))

		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 1)))
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(96, 48)) as number })).toBe(true)

		// Copied without the paste sanitiser (a drag copy): the same node, the same id, twice.
		const at = drawingPos(editor.session.state.doc)
		const copy = editor.session.state.doc.slice(at, at + 1)
		const end = editor.session.state.doc.content.size - 1

		editor.dispatch(editor.session.state.tr.replace(end, end, copy))
		await settleAll(editor)

		const first = await saved(editor, pkg, context)
		const ids = first.drawings.map(drawing => drawing.docPrId)

		expect(ids).toHaveLength(2)
		expect(new Set(ids).size).toBe(2)
		expect(await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")).toBe(
			await partText(first.bytes, "word/document.xml")
		)
	})

	it("fits a large picture to the text width and gives each new drawing its own id", async () => {
		const bytes = docx(`<w:p>${inlinePicture(1905000, 952500, 5)}</w:p>${p("Two")}`)
		const { editor, pkg, context } = await pagedEditor(bytes)
		const media = editor.addMedia(png(1600, 800)) as number

		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.atEnd(editor.session.state.doc)))
		expect(await run(editor, { type: "image.insert", media })).toBe(true)

		const after = await saved(editor, pkg, context)
		const added = after.drawings.find(drawing => drawing.docPrId !== 5)

		// 6.5 in of text width.
		expect(added).toMatchObject({ width: 5943600, height: 2971800, docPrId: 6 })
		expect(await partText(after.bytes, "word/media/image1.png")).toBeDefined()
		expect(await partText(after.bytes, "word/media/a.png")).toBeDefined()

		// A tall one fits the page's text height (9 in) too.
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(500, 2000)) as number })).toBe(true)
		expect(editor.snapshot().context.drawing).toBeNull()

		const tall = (await saved(editor, pkg, context)).drawings.find(drawing => drawing.docPrId === 7)

		expect(tall).toMatchObject({ width: 2057400, height: 8229600 })
	})

	it("writes an SVG picture with its PNG fallback (asvg:svgBlip), and refuses one without", async () => {
		const { editor, pkg, context } = await pagedEditor(docx(p("One"), false))
		const svg = editor.addMedia(SVG) as number
		const fallback = editor.addMedia(png(192, 96)) as number

		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 2)))
		expect(await run(editor, { type: "image.insert", media: svg })).toBe(false)
		expect(await run(editor, { type: "image.insert", media: svg, fallback })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""
		const types = (await partText(after.bytes, "[Content_Types].xml")) ?? ""

		expect(xml).toMatch(/<a:blip r:embed="rId\d+"><a:extLst><a:ext uri="\{96DAC541-7B7A-43D3-8B79-37D633B846F1\}"><asvg:svgBlip/)
		expect(types).toContain('Extension="svg" ContentType="image/svg+xml"')
		expect(await partText(after.bytes, "word/media/image1.svg")).toBeDefined()
		expect(await partText(after.bytes, "word/media/image1.png")).toBeDefined()
		expect(after.drawings[0]).toMatchObject({ width: 1828800, height: 914400 })
	})

	it("changes a selected picture in place as Word's Change Picture: placement, turn, format and alt text kept, crop reset", async () => {
		// A floating, turned, outlined, cropped and described picture with its VML copy.
		const source = docx(
			`<w:p>${alternatePicture(1905000, 952500)
				.replace(
					/<wp:inline [^>]*>/,
					'<wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251660000" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="margin"><wp:align>center</wp:align></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>'
				)
				.replace("</wp:inline>", "</wp:anchor>")
				.replace(
					'<wp:effectExtent l="0" t="0" r="0" b="0"/>',
					'<wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapSquare wrapText="bothSides"/>'
				)
				.replace('name="Picture 1"/>', 'name="Logo" descr="The logo"/>')
				.replace(
					'<a:blip r:embed="rIdImg"/>',
					'<a:blip r:embed="rIdImg" cstate="print"><a:lum bright="10000"/></a:blip><a:srcRect l="10000" r="10000"/>'
				)
				.replace("<a:xfrm>", '<a:xfrm rot="5400000">')
				.replace("</a:prstGeom>", '</a:prstGeom><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>')
				.replace(
					'<v:imagedata r:id="rIdImg" o:title=""/>',
					'<v:imagedata r:id="rIdImg" o:title="" cropleft="6554f" cropright="6554f"/>'
				)}</w:p>` + p("After")
		)
		const { editor, pkg, context } = await pagedEditor(source)

		select(editor)

		const marks = editor.session.state.doc.nodeAt(drawingPos(editor.session.state.doc))?.marks

		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(400, 400)) as number })).toBe(true)

		const node = editor.session.state.doc.nodeAt(drawingPos(editor.session.state.doc))

		expect(node?.attrs["src"]).not.toBe(-1)
		expect(node?.marks).toEqual(marks)
		expect(editor.snapshot().context.drawing).toMatchObject({
			kind: "picture",
			cx: 952500,
			cy: 952500,
			rotation: 90,
			altText: "The logo"
		})

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(after.drawings).toHaveLength(1)
		expect(after.drawings[0]).toMatchObject({ width: 952500, height: 952500, placement: "anchor" })
		expect(xml).toContain('<wp:positionH relativeFrom="margin"><wp:align>center</wp:align></wp:positionH>')
		expect(xml).toContain('relativeHeight="251660000"')
		expect(xml).toContain('name="Logo" descr="The logo"')
		expect(xml).toContain('<a:xfrm rot="5400000">')
		expect(xml).toContain('<a:ln w="12700">')
		expect(xml).toMatch(/<a:blip r:embed="(rId\d+)" cstate="print"><a:lum bright="10000"\/><\/a:blip><a:stretch>/)
		expect(xml).not.toContain("srcRect")
		expect(xml).not.toContain("cropleft")

		const embed = /<a:blip r:embed="(rId\d+)"/.exec(xml)?.[1]

		expect(embed).not.toBe("rIdImg")
		expect(xml).toContain(`<v:imagedata r:id="${embed ?? ""}" o:title=""/>`)
		await sameLayout(editor, after.bytes)

		// What is no picture is replaced by the new picture, as a new one.
		const shape = await pagedEditor(ANCHORED)

		select(shape.editor)
		expect(await run(shape.editor, { type: "image.insert", media: shape.editor.addMedia(png(400, 400)) as number })).toBe(true)
		expect(shape.editor.session.state.doc.nodeAt(drawingPos(shape.editor.session.state.doc))?.attrs["src"]).toBe(-1)
	})

	it("refuses WebP and pictures over the limits without changing the document", async () => {
		const { editor } = await pagedEditor(docx(p("One"), false))
		const doc = editor.session.state.doc
		const webp = editor.addMedia(new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ")) as number
		const huge = editor.addMedia(png(6000, 4000)) as number

		expect(await editor.execute({ type: "image.insert", media: webp })).toBe(false)
		expect(await editor.execute({ type: "image.insert", media: huge })).toBe(false)
		expect(await editor.execute({ type: "image.insert", media: 999 })).toBe(false)
		expect(editor.session.state.doc).toBe(doc)
		expect(editor.addMedia(new Uint8Array(26 * 1024 * 1024))).toBeUndefined()
	})

	it("records a picture inserted while tracking as an insertion", async () => {
		const { editor, pkg, context } = await pagedEditor(docx(p("One"), false))

		context.review.tracking = true
		context.identity.author = "Ada"
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.create(editor.session.state.doc, 2)))
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(96, 96)) as number })).toBe(true)

		const xml = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(xml).toMatch(/<w:ins [^>]*w:author="Ada"[^>]*><w:r>(<w:rPr>.*?<\/w:rPr>)?<w:drawing>/)
	})
})

describe("docx drawings on the pages", () => {
	it("finds a picture under a point, and its handles once selected", async () => {
		const { editor } = await pagedEditor(INLINE)
		const pos = drawingPos(editor.session.state.doc)
		const caret = editor.geometry.locate(pos)

		if (caret === undefined) throw new Error("not laid out")

		// 1905000 x 952500 EMU: 200 x 100 px.
		const hit = editor.hitObject(caret.page, caret.x + 100, caret.top + caret.height - 20)

		expect(hit).toMatchObject({ kind: "drawing", pos, box: { x: caret.x, width: 200, height: 100 } })
		expect(hit?.part).toBeUndefined()

		const box = hit?.box ?? { x: 0, y: 0, width: 0, height: 0 }

		expect(editor.hitObject(caret.page, box.x - 50, box.y - 50)).toBeUndefined()
		select(editor)
		expect(editor.hitObject(caret.page, box.x + box.width + 2, box.y + box.height + 2)).toMatchObject({
			kind: "drawing",
			pos,
			part: "handle:se"
		})
		expect(editor.hitObject(caret.page, box.x + box.width / 2, box.y - 3, 2)?.part).toBe("handle:n")
	})

	it("hits, frames and resizes a turned floating shape by the bounds it is drawn in", async () => {
		// 288 x 48 px.
		const { editor } = await pagedEditor(docx(`<w:p>${anchoredShape(2743200, 457200)}</w:p>${p("After")}`))
		const pos = drawingPos(editor.session.state.doc)
		const flat = drawingPageBoxes(editor, [pos]).get(pos)

		if (flat === undefined) throw new Error("not laid out")

		const { page } = flat
		const x = flat.box.x + 144
		const y = flat.box.y + 24

		expect(flat.box).toMatchObject({ width: 288, height: 48 })
		select(editor)
		expect(await run(editor, { type: "drawing.rotate", by: 180 })).toBe(true)
		expect(drawingPageBoxes(editor, [pos]).get(pos)?.box).toEqual(flat.box)
		expect(await run(editor, { type: "drawing.rotate", by: 90 })).toBe(true)

		const box = drawingPageBoxes(editor, [pos]).get(pos)?.box

		if (box === undefined) throw new Error("not laid out")

		expect(box.x).toBeCloseTo(x - 24, 3)
		expect(box.y).toBeCloseTo(y - 144, 3)
		expect(box.width).toBeCloseTo(48, 3)
		expect(box.height).toBeCloseTo(288, 3)

		const drawing = editor.snapshot().context.drawing

		if (drawing === null) throw new Error("not selected")

		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.atEnd(editor.session.state.doc)))
		expect(editor.hitObject(page, x, y - 100)).toMatchObject({ kind: "drawing", pos, box })
		expect(editor.hitObject(page, x, y + 100)).toMatchObject({ kind: "drawing", pos, box })
		expect(editor.hitObject(page, x - 120, y)).toBeUndefined()

		select(editor)
		expect(editor.hitObject(page, box.x + box.width, y)?.part).toBe("handle:e")
		expect(editor.hitObject(page, x + 144, y)).toBeUndefined()

		const drag = new DrawingDrag(drawing, box, "e")

		drag.move(48, 0)

		const command = drag.end()

		expect(command).toEqual({ type: "drawing.resize", cx: 2743200, cy: 914400 })
		expect(await run(editor, command as DocxEditorCommand)).toBe(true)
		expect(drawingPageBoxes(editor, [pos]).get(pos)?.box.width).toBeCloseTo(96, 3)
	})

	it("leaves a floating shape where a handle's drag shows it, however it is turned", async () => {
		for (const degrees of [0, 30, 90, 180, 270])
			for (const [handle, dx, dy] of [
				["e", 48, 0],
				["w", -48, 0],
				["n", 0, -24],
				["nw", -24, -12],
				["se", 24, 12]
			] as const) {
				const shape = anchoredShape(2743200, 457200).replace("<a:xfrm>", `<a:xfrm rot="${String(degrees * 60000)}">`)
				const { editor } = await pagedEditor(docx(`${p("Before")}<w:p>${shape}</w:p>${p("After")}`))
				const pos = drawingPos(editor.session.state.doc)
				const from = drawingPageBoxes(editor, [pos]).get(pos)?.box

				select(editor)

				const drawing = editor.snapshot().context.drawing

				if (from === undefined || drawing === null) throw new Error("not laid out")

				const drag = new DrawingDrag(drawing, from, handle)
				const shown = drag.move(dx, dy)

				expect(await run(editor, drag.end() as DocxEditorCommand)).toBe(true)

				const box = drawingPageBoxes(editor, [pos]).get(pos)?.box

				if (box === undefined) throw new Error("not laid out")

				const [left, top] = [handle.includes("w") ? 1 : 0, handle.includes("n") ? 1 : 0]
				const at = `${handle} at ${String(degrees)}`

				// The edges opposite the handle stay. Off the quarter turns a side alone cannot always follow the pointer.
				expect(box.x + left * box.width, at).toBeCloseTo(from.x + left * from.width, 2)
				expect(box.y + top * box.height, at).toBeCloseTo(from.y + top * from.height, 2)

				if (degrees % 90 === 0)
					for (const key of ["x", "y", "width", "height"] as const) expect(box[key], `${at}: ${key}`).toBeCloseTo(shown[key], 2)

				// One undo step for both.
				expect(await run(editor, { type: "history.undo" })).toBe(true)
				expect(drawingPageBoxes(editor, [pos]).get(pos)?.box).toEqual(from)
			}
	})

	it("resizes and moves a shape placed by wp:simplePos from there, not from the offsets that do not count", async () => {
		const shape = anchoredShape(2743200, 457200)
			.replace('simplePos="0"', 'simplePos="1"')
			.replace('<wp:simplePos x="0" y="0"/>', '<wp:simplePos x="2743200" y="3657600"/>')
		const { editor, pkg, context } = await pagedEditor(docx(`${p("Before")}<w:p>${shape}</w:p>${p("After")}`))
		const pos = drawingPos(editor.session.state.doc)
		const boxOf = () => drawingPageBoxes(editor, [pos]).get(pos)?.box
		const from = boxOf()

		select(editor)

		const drawing = editor.snapshot().context.drawing

		if (from === undefined || drawing === null) throw new Error("not laid out")

		expect(from).toMatchObject({ x: 288, y: 384 })
		expect(drawing).toMatchObject({ x: 2743200, y: 3657600, relH: "page", relV: "page" })

		for (const handle of ["nw", "se", undefined] as const) {
			const drag = new DrawingDrag(drawing, from, handle)
			const shown = drag.move(-24, -12)

			expect(await run(editor, drag.end() as DocxEditorCommand)).toBe(true)
			expect(boxOf()).toEqual(shown)
			await sameLayout(editor, (await saved(editor, pkg, context)).bytes)
			expect(await run(editor, { type: "history.undo" })).toBe(true)
		}
	})

	it("keeps an aligned floating shape aligned when it is resized", async () => {
		const shape = anchoredShape(2743200, 457200).replace("<wp:posOffset>12700</wp:posOffset>", "<wp:align>center</wp:align>")
		const { editor } = await pagedEditor(docx(`<w:p>${shape}</w:p>${p("After")}`))

		select(editor)
		expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 914400, keepRight: true, keepBottom: true })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ cx: 1905000, cy: 914400, x: null, y: 25400 })
	})

	it("keeps the right and bottom edges of a floating shape anchored in sideways text when it is resized", async () => {
		const { editor } = await pagedEditor(
			docx(
				`<w:p>${anchoredShape(2743200, 457200)}</w:p><w:p><w:pPr><w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:textDirection w:val="tbRl"/></w:sectPr></w:pPr></w:p>${p("After")}`
			)
		)

		const from = boxOf(editor)

		select(editor)
		expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 914400, keepRight: true, keepBottom: true })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ cx: 1905000, cy: 914400 })
		near(boxOf(editor), { x: from.x + from.width - 200, y: from.y + from.height - 96, width: 200, height: 96 })
	})

	it("hits a floating drawing turned by any angle where it is drawn, not in the empty corners of its bounds", async () => {
		const turned = async (shape: string, degrees: number, height: number) => {
			const xfrm = `<a:xfrm rot="${String(degrees * 60000)}">`
			const { editor } = await pagedEditor(docx(`<w:p>${shape.replace("<a:xfrm>", xfrm)}</w:p>${p("After")}`))
			const pos = drawingPos(editor.session.state.doc)
			const found = drawingPageBoxes(editor, [pos]).get(pos)

			if (found === undefined) throw new Error("not laid out")

			const { page, box } = found
			const angle = (degrees * Math.PI) / 180
			const [cos, sin] = [Math.cos(angle), Math.sin(angle)]

			expect(box.width).toBeCloseTo(288 * cos + height * sin, 3)
			expect(box.height).toBeCloseTo(288 * sin + height * cos, 3)

			return {
				pos,
				box,
				corner: () => editor.hitObject(page, box.x + 12, box.y + box.height - 12),
				// The object `along` the drawing's own length and `across` it from its middle.
				at: (along: number, across: number) =>
					editor.hitObject(
						page,
						box.x + box.width / 2 + along * cos - across * sin,
						box.y + box.height / 2 + along * sin + across * cos
					)
			}
		}
		const bar = await turned(anchoredShape(2743200, 457200), 45, 48)

		for (const [along, across] of [
			[-140, 0],
			[140, 0],
			[100, 20],
			[0, -20]
		] as const)
			expect(bar.at(along, across)).toMatchObject({ kind: "drawing", pos: bar.pos, box: bar.box })

		expect(bar.corner()).toBeUndefined()
		expect(bar.at(100, 40)).toBeUndefined()
		expect(bar.at(0, -40)).toBeUndefined()

		const line = await turned(anchoredShape(2743200, 0), 30, 0)

		expect(line.at(100, 3)).toMatchObject({ kind: "drawing", pos: line.pos, box: line.box })
		expect(line.at(-100, -3)?.pos).toBe(line.pos)
		expect(line.at(100, 20)).toBeUndefined()
		expect(line.corner()).toBeUndefined()

		// A text box is grabbed along the edges it is drawn with, and entered inside them.
		const boxed = await turned(
			anchoredShape(2743200, 1371600).replace(
				"<wps:bodyPr/>",
				`<wps:txbx><w:txbxContent>${p("Inside")}</w:txbxContent></wps:txbx><wps:bodyPr/>`
			),
			10,
			144
		)

		for (const [along, across] of [
			[-100, -68],
			[0, -68],
			[100, -68],
			[0, 68],
			[-140, 0],
			[140, 0]
		] as const)
			expect(boxed.at(along, across)).toMatchObject({ kind: "drawing", pos: boxed.pos, box: boxed.box })

		expect(boxed.at(0, 0)).toBeUndefined()
		expect(boxed.at(100, -50)).toBeUndefined()
		expect(boxed.at(0, -76)).toBeUndefined()
	})

	it("hits a flat line within a few px on screen, and drags it as a whole", async () => {
		for (const across of [true, false]) {
			const shape = across ? anchoredShape(2743200, 0) : anchoredShape(0, 2743200)
			const { editor } = await pagedEditor(docx(`<w:p>${shape}</w:p>${p("After")}`))
			const pos = drawingPos(editor.session.state.doc)
			const found = drawingPageBoxes(editor, [pos]).get(pos)

			if (found === undefined) throw new Error("not laid out")

			const { page, box } = found
			// The object `along` the line's length from its start, `off` it.
			const at = (along: number, off: number, zoom = 1): ReturnType<PagedEditor["hitObject"]> =>
				editor.hitObject(page, box.x + (across ? along : off), box.y + (across ? off : along), zoom)

			expect(box).toMatchObject(across ? { width: 288, height: 0 } : { width: 0, height: 288 })

			for (const off of [-3, 3]) expect(at(80, off)).toMatchObject({ kind: "drawing", pos, box })

			for (const off of [-20, 20]) expect(at(80, off)).toBeUndefined()

			expect(at(80, 3, 4)).toBeUndefined()
			expect(at(-3, 0)).toBeUndefined()

			// Selected, it has no handles: its middle and ends move it.
			select(editor)

			const drawing = editor.snapshot().context.drawing

			if (drawing === null) throw new Error("not selected")

			for (const along of [1, 144, 287]) {
				const hit = at(along, 2)

				expect(hit).toMatchObject({ kind: "drawing", pos })
				expect(hit?.part).toBeUndefined()
			}

			expect(handlePoints(box)).toEqual([])

			const drag = new DrawingDrag(drawing, box, undefined)

			drag.move(0, 48)
			expect(drag.end()).toEqual({ type: "drawing.position", x: 12700, y: 25400 + 457200 })
		}
	})

	it("does not hit a floating drawing without an extent", async () => {
		const { editor } = await pagedEditor(docx(`<w:p>${anchoredShape(0, 0)}</w:p>${p("After")}`))
		const pos = drawingPos(editor.session.state.doc)
		const found = drawingPageBoxes(editor, [pos]).get(pos)

		if (found === undefined) throw new Error("not laid out")

		const { page, box } = found

		expect(box).toMatchObject({ width: 0, height: 0 })

		for (const off of [0, 3]) expect(editor.hitObject(page, box.x + off, box.y + off)).toBeUndefined()
	})

	it("hits the drawing a point is in before a thin one beside it in the same layer", async () => {
		// A line 3 px below a shape 48 px high, in front of it.
		const line = anchoredShape(2743200, 0)
			.replace('relativeHeight="251659264"', 'relativeHeight="251659265"')
			.replace("<wp:posOffset>25400<", `<wp:posOffset>${String(25400 + 51 * 9525)}<`)
			.replace('id="7"', 'id="8"')
		const { editor } = await pagedEditor(docx(`<w:p>${anchoredShape(2743200, 457200)}${line}</w:p>${p("After")}`))
		const doc = editor.session.state.doc
		const [first, second] = [drawingPos(doc, 0), drawingPos(doc, 1)]
		const found = drawingPageBoxes(editor, [first]).get(first)

		if (found === undefined) throw new Error("not laid out")

		const { page, box } = found

		expect(editor.hitObject(page, box.x + 80, box.y + 47)?.pos).toBe(first)
		expect(editor.hitObject(page, box.x + 80, box.y + 49)?.pos).toBe(second)
	})

	it("works out a drag's box and the one command it ends with", () => {
		const box = { x: 10, y: 20, width: 100, height: 50 }

		expect(handlePoints(box).find(point => point.handle === "se")).toMatchObject({ x: 110, y: 70 })
		expect(resizedBox(box, "se", 50, 0, true)).toEqual({ x: 10, y: 20, width: 150, height: 75 })
		expect(resizedBox(box, "nw", 10, 10, false)).toEqual({ x: 20, y: 30, width: 90, height: 40 })
		expect(resizedBox(box, "e", -500, 0, false).width).toBe(4)

		const drawing = {
			kind: "picture",
			anchored: true,
			wrap: "square",
			cx: 952500,
			cy: 476250,
			x: 0,
			y: 0,
			relH: "column",
			relV: "paragraph",
			rotation: 0,
			flipH: false,
			flipV: false,
			crop: { left: 0, top: 0, right: 0, bottom: 0 },
			altText: "",
			resizable: true,
			rotatable: true,
			placeable: true,
			croppable: true,
			fillable: false,
			outlinable: true,
			orderable: false,
			fill: null,
			line: null,
			lineWidth: null,
			text: null,
			lockAspect: true,
			pos: 3
		} as const
		const resize = new DrawingDrag(drawing, box, "se")

		resize.move(100, 10)
		expect(resize.transform).toBe("translate(0px, 0px) scale(2, 2)")
		expect(resize.end()).toEqual({ type: "drawing.resize", cx: 1905000, cy: 952500 })

		const free = new DrawingDrag(drawing, box, "se")

		free.move(100, 10, true)
		expect(free.end()).toEqual({ type: "drawing.resize", cx: 1905000, cy: 571500 })

		const move = new DrawingDrag(drawing, box, undefined)

		move.move(96, -48)
		expect(move.end()).toEqual({ type: "drawing.position", x: 914400, y: -457200 })
		expect(moveCommand({ ...drawing, anchored: false }, 5, 5)).toBeUndefined()

		// A quarter-turned drawing's box is its extent across: a drag across resizes it up and down.
		const turned = { x: 10, y: 20, width: 50, height: 100 }

		for (const rotation of [90, 270]) {
			const across = new DrawingDrag({ ...drawing, rotation }, turned, "e")

			across.move(50, 0, true)
			expect(across.end()).toEqual({ type: "drawing.resize", cx: 952500, cy: 952500 })
		}

		// Turned by another angle, the extent whose bounds the box became; a corner keeps proportions.
		const tilted = { ...drawing, rotation: 30 }
		const bounds = { x: 0, y: 0, width: 100 * Math.cos(Math.PI / 6) + 50 * 0.5, height: 100 * 0.5 + 50 * Math.cos(Math.PI / 6) }
		const corner = new DrawingDrag(tilted, bounds, "se")

		corner.move(bounds.width, 0)
		expect(corner.end()).toEqual({ type: "drawing.resize", cx: 1905000, cy: 952500 })
	})
})

// A square-wrapped floating picture placed by the two axes given, 200 x 100 px.
function floatingPicture(horizontal: string, vertical: string, xfrm = "<a:xfrm>"): string {
	return inlinePicture(1905000, 952500)
		.replace(
			/<wp:inline [^>]*>/,
			`<wp:anchor distT="0" distB="0" distL="114300" distR="114300" simplePos="0" relativeHeight="251660000" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH ${horizontal}</wp:positionH><wp:positionV ${vertical}</wp:positionV>`
		)
		.replace("</wp:inline>", "</wp:anchor>")
		.replace("<wp:docPr ", '<wp:wrapSquare wrapText="bothSides"/><wp:docPr ')
		.replace("<a:xfrm>", xfrm)
}

const aligned = (from: string, align: string): string => `relativeFrom="${from}"><wp:align>${align}</wp:align>`
const offset = (from: string, px: number): string => `relativeFrom="${from}"><wp:posOffset>${String(px * 9525)}</wp:posOffset>`

// The picture as the second paragraph of the body, or of the second cell of a table.
function floatingDocument(picture: string, inCell = false, section = ""): Uint8Array {
	const paragraph = `<w:p>${picture}<w:r><w:t>Beside the picture.</w:t></w:r></w:p>`
	const cell = (content: string): string => `<w:tc><w:tcPr><w:tcW w:w="4500" w:type="dxa"/></w:tcPr>${content}</w:tc>`

	return docx(
		p("Before") +
			(inCell
				? '<w:tbl><w:tblPr><w:tblW w:w="9000" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid><w:gridCol w:w="4500"/><w:gridCol w:w="4500"/></w:tblGrid>' +
					`<w:tr>${cell(p("One"))}${cell(p("Two") + paragraph)}</w:tr></w:tbl>`
				: paragraph) +
			p("After"),
		true,
		section
	)
}

// Two pages, the second in a landscape section or the first one's, with the picture in their header.
function headerDocument(picture: string, landscape: boolean): Uint8Array {
	const size = (wide: boolean): string => `<w:pgSz w:w="${wide ? "15840" : "12240"}" w:h="${wide ? "12240" : "15840"}"/>`
	const section = (wide: boolean): string =>
		`<w:sectPr>${wide ? "" : '<w:headerReference w:type="default" r:id="rIdHeader"/>'}${size(wide)}<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>`
	const namespaces =
		'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ' +
		'xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ' +
		'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"'

	return buildDocx({
		document: `<w:document ${namespaces}><w:body>${
			landscape ? `${p("One")}<w:p><w:pPr>${section(false)}</w:pPr></w:p>` : `${p("One")}<w:p><w:r><w:br w:type="page"/></w:r></w:p>`
		}${p("Two")}${section(landscape)}</w:body></w:document>`,
		relationships: [{ id: "rIdHeader", type: "header", target: "header1.xml" }],
		parts: [
			{
				name: "word/header1.xml",
				data: `<w:hdr ${namespaces}><w:p>${picture}<w:r><w:t>Header</w:t></w:r></w:p></w:hdr>`,
				contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"
			},
			{
				name: "word/_rels/header1.xml.rels",
				data: '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/></Relationships>'
			},
			{ name: "word/media/a.png", data: png(200, 100) }
		]
	})
}

function boxOf(editor: PagedEditor, onPage?: number): PageBox {
	const pos = drawingPos(editor.state.doc)
	const found = drawingPageBoxes(editor, [pos], onPage).get(pos)

	if (found === undefined) throw new Error("not laid out")

	return found.box
}

function near(box: PageBox, to: PageBox): void {
	for (const key of ["x", "y", "width", "height"] as const) expect(box[key], key).toBeCloseTo(to[key], 1)
}

type Drag = (drawing: NonNullable<ReturnType<PagedEditor["snapshot"]>["context"]["drawing"]>, box: PageBox) => DrawingDrag | CropDrag

// Drags the picture by (dx, dy) and expects it laid out, and in the file saved, where the drag showed it.
async function dragged(
	bytes: Uint8Array,
	drag: Drag,
	dx: number,
	dy: number
): Promise<{ readonly editor: PagedEditor; readonly before: PageBox; readonly after: Saved }> {
	const { editor, pkg, context } = await pagedEditor(bytes)

	select(editor)

	const drawing = editor.snapshot().context.drawing
	const before = boxOf(editor)

	if (drawing === null) throw new Error("no drawing")

	const active = drag(drawing, before)
	const preview = active.move(dx, dy)

	expect(await run(editor, active.end() as DocxEditorCommand)).toBe(true)
	near(boxOf(editor), preview)

	const after = await saved(editor, pkg, context)

	await sameLayout(editor, after.bytes)

	return { editor, before, after }
}

describe("docx drawing drags as laid out", () => {
	const body: Drag = (drawing, box) => new DrawingDrag(drawing, box, undefined)

	it.each([
		["centred between the margins", aligned("margin", "center"), offset("paragraph", 0), "margin", "paragraph"],
		["at the right and bottom margins", aligned("margin", "right"), aligned("margin", "bottom"), "margin", "margin"],
		["centred on the page, below its paragraph's start", aligned("page", "center"), offset("paragraph", 30), "page", "paragraph"],
		["at the column's right, over its paragraph", aligned("column", "right"), aligned("paragraph", "bottom"), "column", "paragraph"],
		["placed by offsets", offset("column", 100), offset("paragraph", 0), "column", "paragraph"]
	])("moves a picture %s from where it stands", async (_name, horizontal, vertical, relH, relV) => {
		for (const inCell of [false, true]) {
			for (const [dx, dy] of [
				[0, 10],
				[-10, -5]
			] as const) {
				const { after } = await dragged(floatingDocument(floatingPicture(horizontal, vertical), inCell), body, dx, dy)

				expect(after.drawings[0]?.anchor).toMatchObject({
					horizontal: { relativeFrom: relH, align: undefined },
					vertical: { relativeFrom: relV, align: undefined }
				})
			}
		}
	})

	it("moves a turned picture from where it stands", async () => {
		const picture = floatingPicture(aligned("margin", "center"), aligned("margin", "center"), '<a:xfrm rot="5400000">')

		await dragged(floatingDocument(picture), body, 20, 10)
	})

	it("moves an aligned picture in a sideways section, or with the text only above and below it, from where it stands", async () => {
		const picture = floatingPicture(aligned("margin", "center"), aligned("margin", "center"))
		const alone = floatingPicture(aligned("margin", "right"), aligned("paragraph", "top")).replace(
			'<wp:wrapSquare wrapText="bothSides"/>',
			"<wp:wrapTopAndBottom/>"
		)

		await dragged(floatingDocument(picture, false, '<w:textDirection w:val="tbRl"/>'), body, 20, 10)
		await dragged(floatingDocument(alone), body, -20, 10)
		await dragged(floatingDocument(alone, true), body, -20, 10)
	})

	describe.each(["tbRl", "btLr", "tbLrV"])("in a section of %s text", direction => {
		const section = `<w:textDirection w:val="${direction}"/>`

		it.each([
			["placed from its column and paragraph", offset("column", 100), offset("paragraph", 60)],
			["placed from its column and the page", offset("column", 20), offset("page", 300)],
			["placed from the margin and its paragraph", offset("margin", 30), offset("paragraph", 20)],
			["placed from the page", offset("page", 250), offset("page", 300)],
			["at the column's right, placed from its paragraph", aligned("column", "right"), offset("paragraph", 20)],
			["placed from its column, centred between the margins", offset("column", 20), aligned("margin", "center")],
			["centred in its column and paragraph", aligned("column", "center"), aligned("paragraph", "bottom")]
		])("moves, resizes and crops a picture %s as the drag showed", async (_name, horizontal, vertical) => {
			// Text wrapping around it would move its paragraph with it.
			const bytes = floatingDocument(
				floatingPicture(horizontal, vertical).replace('<wp:wrapSquare wrapText="bothSides"/>', "<wp:wrapNone/>"),
				false,
				section
			)

			await dragged(bytes, body, 20, 10)

			// Resized, an aligned one keeps its alignment.
			if ((horizontal + vertical).includes("wp:align")) return

			for (const [handle, dx, dy] of [
				["w", -30, 0],
				["n", 0, -20],
				["nw", -30, -15],
				["ne", 30, -15],
				["sw", -30, 15],
				["e", 30, 0],
				["s", 0, 20]
			] as const) {
				await dragged(bytes, (drawing, box) => new DrawingDrag(drawing, box, handle), dx, dy)
				await dragged(bytes, (drawing, box) => new CropDrag(drawing, box, handle), -dx, -dy)
			}
		})

		it("moves a turned picture with a shadow, placed from its column and the page, as the drag showed", async () => {
			const picture = floatingPicture(offset("column", 20), offset("page", 300), '<a:xfrm rot="5400000">').replace(
				'<wp:effectExtent l="0" t="0" r="0" b="0"/>',
				'<wp:effectExtent l="19050" t="0" r="190500" b="95250"/>'
			)

			await dragged(floatingDocument(picture, false, section), body, 20, 10)
		})

		it("keeps a picture placed from its column and the page as it is where nothing moves", async () => {
			const { editor } = await pagedEditor(
				floatingDocument(floatingPicture(offset("column", 20), offset("page", 300)), false, section)
			)

			select(editor)

			const { state } = editor

			expect(await run(editor, { type: "drawing.position", x: 20 * 9525, y: 300 * 9525 })).toBe(false)
			expect(await run(editor, { type: "drawing.resize", cx: 1905000, cy: 952500 })).toBe(false)
			expect(editor.state.doc).toBe(state.doc)
		})

		it("keeps a picture following its text where it is placed from it", async () => {
			const { after } = await dragged(
				floatingDocument(floatingPicture(offset("column", 100), offset("paragraph", 60)), false, section),
				(drawing, box) => new DrawingDrag(drawing, box, "nw"),
				-30,
				-15
			)

			expect(after.drawings[0]?.anchor).toMatchObject({
				horizontal: { relativeFrom: "column" },
				vertical: { relativeFrom: "paragraph" }
			})
		})

		it.each([
			["placed from its column and paragraph", offset("column", 20), offset("paragraph", 10)],
			["centred in its cell", aligned("margin", "center"), offset("paragraph", 10)]
		])("moves a picture in a table cell %s as the drag showed", async (_name, horizontal, vertical) => {
			await dragged(floatingDocument(floatingPicture(horizontal, vertical), true, section), body, 10, 12)
		})
	})

	it("drags a picture placed by its simple position from there", async () => {
		const bytes = floatingDocument(
			floatingPicture(offset("column", 100), offset("paragraph", 60))
				.replace('simplePos="0"', 'simplePos="1"')
				.replace('<wp:simplePos x="0" y="0"/>', '<wp:simplePos x="2857500" y="1905000"/>')
		)
		const { before } = await dragged(bytes, body, 20, 10)

		expect(before).toMatchObject({ x: 300, y: 200 })
		await dragged(bytes, (drawing, box) => new DrawingDrag(drawing, box, "w"), -50, 0)
		await dragged(bytes, (drawing, box) => new CropDrag(drawing, box, "nw"), 20, 10)
	})

	it.each([
		["centred on its character and line", aligned("character", "center"), aligned("line", "center")],
		["at the right of its character", aligned("character", "right"), offset("paragraph", 0)]
	])("moves a picture in front of the text %s from where it stands", async (_name, horizontal, vertical) => {
		// Text wrapping around it would move its character with it.
		const picture = floatingPicture(horizontal, vertical).replace('<wp:wrapSquare wrapText="bothSides"/>', "<wp:wrapNone/>")

		await dragged(floatingDocument(picture), body, 12, 9)
	})

	it.each([
		["at the right margin, of a portrait and a landscape page", aligned("margin", "right"), true],
		["at the outside margin", aligned("margin", "outside"), false],
		["at the inside margin", aligned("margin", "inside"), false],
		["centred in the column, of a portrait and a landscape page", aligned("column", "center"), true]
	])("moves a header's picture %s from where it stands on the page it is dragged on", async (_name, horizontal, landscape) => {
		for (const page of [0, 1]) {
			const { editor } = await pagedEditor(headerDocument(floatingPicture(horizontal, offset("paragraph", 0)), landscape))
			const header = editor.edits.model.stories.findIndex(story => story.kind === "header")

			expect(editor.enterStory(header, page)).toBe(true)
			editor.dispatch(editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, drawingPos(editor.state.doc))))

			const drawing = editor.snapshot().context.drawing

			if (drawing === null) throw new Error("no drawing")

			const drag = body(drawing, boxOf(editor, page))
			const preview = drag.move(-10, 10)

			expect(await run(editor, drag.end() as DocxEditorCommand)).toBe(true)
			near(boxOf(editor, page), preview)
		}
	})

	it("places an aligned picture where a command naming what it is placed against puts it", async () => {
		const { editor } = await pagedEditor(floatingDocument(floatingPicture(aligned("margin", "center"), offset("paragraph", 0))))

		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 952500, y: 0, relH: "page", drawn: true })).toBe(true)
		expect(boxOf(editor).x).toBeCloseTo(100, 1)
	})

	it.each([
		["w", -50, 0],
		["n", 0, -40],
		["nw", -50, -20],
		["ne", 30, -40],
		["sw", 30, 10],
		["e", 50, 0],
		["se", 20, 10]
	] as const)("keeps the edges a resize or crop by the %s handle holds", async (handle, dx, dy) => {
		const picture = floatingPicture(offset("column", 100), offset("paragraph", 60))

		for (const xfrm of ["<a:xfrm>", '<a:xfrm rot="10800000">']) {
			const bytes = floatingDocument(picture.replace("<a:xfrm>", xfrm))
			const { editor, before } = await dragged(bytes, (drawing, box) => new DrawingDrag(drawing, box, handle), dx, dy)

			// One step undoes the size and the place.
			expect(await run(editor, { type: "history.undo" })).toBe(true)
			near(boxOf(editor), before)

			await dragged(bytes, (drawing, box) => new CropDrag(drawing, box, handle), dx / 2, dy / 2)
		}
	})

	it("keeps the alignment of a picture resized or cropped", async () => {
		for (const command of [
			{ type: "drawing.resize", cx: 952500, cy: 476250, keepRight: true, keepBottom: true },
			{ type: "drawing.crop", left: 25000, top: 0, right: 0, bottom: 0, keepRight: true, keepBottom: true }
		] as const) {
			const { editor, pkg, context } = await pagedEditor(
				floatingDocument(floatingPicture(aligned("margin", "center"), offset("paragraph", 20)))
			)

			select(editor)
			expect(await run(editor, command)).toBe(true)
			expect((await saved(editor, pkg, context)).drawings[0]?.anchor).toMatchObject({
				horizontal: { relativeFrom: "margin", align: "center" },
				vertical: { relativeFrom: "paragraph", offset: 190500 }
			})
		}

		const { editor } = await pagedEditor(floatingDocument(floatingPicture(aligned("margin", "center"), offset("paragraph", 20))))

		select(editor)

		const drawing = editor.snapshot().context.drawing

		if (drawing === null) throw new Error("no drawing")

		const drag = new DrawingDrag(drawing, boxOf(editor), "w")

		drag.move(-50, 0)
		expect(drag.end()).toEqual({ type: "drawing.resize", cx: 2381250, cy: 952500, keepRight: true })
	})

	it("reads the place of a position and the edges a resize and a crop keep", () => {
		const resize = { type: "drawing.resize", cx: 1, cy: 1 }
		const crop = { type: "drawing.crop", left: 1, top: 0, right: 0, bottom: 0 }

		const position = { type: "drawing.position", x: 1, y: 2 }

		expect(parseDocxEditorCommand({ ...position, drawn: true })).toEqual({ ...position, drawn: true })
		expect(parseDocxEditorCommand({ ...position, drawn: 1 })).toBeUndefined()

		for (const command of [resize, crop]) {
			expect(parseDocxEditorCommand({ ...command, keepRight: true, keepBottom: false })).toEqual({
				...command,
				keepRight: true,
				keepBottom: false
			})
			expect(parseDocxEditorCommand(command)).toEqual(command)
			expect(parseDocxEditorCommand({ ...command, keepRight: 1 })).toBeUndefined()
			expect(parseDocxEditorCommand({ ...command, keepBottom: "true" })).toBeUndefined()
		}
	})
})

describe("docx drawing state", () => {
	it("reads what a source drawing is without overrides", async () => {
		const opened = await openBytes(ANCHORED)
		const session = new (await import("@filen/office/core/docx/edit")).DocxEditorSession(opened.context)
		const node = session.state.doc.nodeAt(drawingPos(session.state.doc)) as Node

		expect(drawingState(opened.context, node)).toMatchObject({
			kind: "shape",
			wrap: "tight",
			posX: 12700,
			posY: 25400,
			rotatable: true
		})
		expect(opened.model.parts[0]?.kinds.includes(Item.AlternateContent)).toBe(true)
	})

	it("reads xsd:boolean locks and flips in either spelling", async () => {
		const stateOf = async (locks: string, flip: string): Promise<{ lockAspect: boolean; flipH: boolean }> => {
			const picture = inlinePicture(1905000, 952500)
				.replace('<a:graphicFrameLocks noChangeAspect="1"/>', locks)
				.replace("<a:xfrm>", `<a:xfrm${flip}>`)
			const opened = await openBytes(docx(`<w:p>${picture}</w:p>`))
			const session = new (await import("@filen/office/core/docx/edit")).DocxEditorSession(opened.context)

			return drawingState(opened.context, session.state.doc.nodeAt(drawingPos(session.state.doc)) as Node)
		}

		expect(await stateOf('<a:graphicFrameLocks noChangeAspect="true"/>', ' flipH="true"')).toMatchObject({
			lockAspect: true,
			flipH: true
		})
		expect(await stateOf('<a:graphicFrameLocks noChangeAspect="1"/>', ' flipH="1"')).toMatchObject({ lockAspect: true, flipH: true })
		expect(await stateOf('<a:graphicFrameLocks noChangeAspect="false"/>', ' flipH="false"')).toMatchObject({
			lockAspect: false,
			flipH: false
		})
		expect(await stateOf('<a:graphicFrameLocks noChangeAspect="0"/>', ' flipH="0"')).toMatchObject({ lockAspect: false, flipH: false })
		expect(await stateOf("<a:graphicFrameLocks/>", "")).toMatchObject({ lockAspect: false, flipH: false })
	})
})

describe("docx picture crop", () => {
	it("leaves a floating picture where a crop handle's drag shows it, turned or not", async () => {
		for (const degrees of [0, 90, 180])
			for (const [handle, dx, dy] of [
				["w", 24, 0],
				["e", -24, 0],
				["n", 0, 24],
				["se", -24, -12]
			] as const) {
				const picture = inlinePicture(2743200, 1371600)
					.replace(/<wp:inline[^>]*>/, FLOATING)
					.replace("</wp:inline>", "</wp:anchor>")
					.replace(/(<wp:docPr )/, "<wp:wrapNone/>$1")
					.replace("<a:xfrm>", `<a:xfrm rot="${String(degrees * 60000)}">`)
				const { editor } = await pagedEditor(docx(`${p("Before")}<w:p>${picture}</w:p>${p("After")}`))
				const pos = drawingPos(editor.session.state.doc)
				const from = drawingPageBoxes(editor, [pos]).get(pos)?.box

				select(editor)

				const drawing = editor.snapshot().context.drawing

				if (from === undefined || drawing === null) throw new Error("not laid out")

				const drag = new CropDrag(drawing, from, handle)
				const shown = drag.move(dx, dy)

				expect(await run(editor, drag.end() as DocxEditorCommand)).toBe(true)

				const box = drawingPageBoxes(editor, [pos]).get(pos)?.box

				for (const key of ["x", "y", "width", "height"] as const)
					expect(box?.[key], `${handle} at ${String(degrees)}: ${key}`).toBeCloseTo(shown[key], 1)
			}
	})

	it("crops as Word does: a:srcRect after the blip, the extent the part shown at the same scale, back to the source exactly", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		select(editor)
		expect(editor.snapshot().context.drawing).toMatchObject({ croppable: true, crop: { left: 0, top: 0, right: 0, bottom: 0 } })
		expect(editor.canExecute("drawing.crop")).toBe(true)
		expect(await run(editor, { type: "drawing.crop", left: 25000, top: 0, right: 0, bottom: 10000 })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({
			cx: 1428750,
			cy: 857250,
			crop: { left: 25000, top: 0, right: 0, bottom: 10000 }
		})
		// The same crop again changes nothing.
		expect(await run(editor, { type: "drawing.crop", left: 25000, top: 0, right: 0, bottom: 10000 })).toBe(false)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:blip r:embed="rIdImg"/><a:srcRect l="25000" b="10000"/><a:stretch>')
		expect(xml).toContain('<wp:extent cx="1428750" cy="857250"/>')
		expect(xml).toContain('<a:ext cx="1428750" cy="857250"/>')
		expect(after.drawings[0]).toMatchObject({ width: 1428750, height: 857250 })

		const reopened = await openBytes(after.bytes)
		const session = new (await import("@filen/office/core/docx/edit")).DocxEditorSession(reopened.context)

		expect(drawingState(reopened.context, session.state.doc.nodeAt(drawingPos(session.state.doc)) as Node).crop).toEqual({
			left: 25000,
			top: 0,
			right: 0,
			bottom: 10000
		})
		await sameLayout(editor, after.bytes)

		// The editor lays the cropped picture out from the markup the save writes.
		const shown = editor.edits.model.drawings.find(drawing => drawing !== undefined && drawing.part !== 0)
		const part = shown === undefined ? undefined : editor.edits.model.parts[shown.part]

		expect(part === undefined ? "" : decoder.decode(part.document.bytes)).toContain('<a:srcRect l="25000" b="10000"/>')

		// Uncropped, it is the source again (its size too); so is it undone.
		select(editor)
		expect(await run(editor, { type: "drawing.crop", left: 0, top: 0, right: 0, bottom: 0 })).toBe(true)
		expect(editor.snapshot().context.drawing).toMatchObject({ cx: 1905000, cy: 952500 })
		expect(await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")).toBe(
			await partText(INLINE, "word/document.xml")
		)
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(await run(editor, { type: "history.undo" })).toBe(true)
		expect(await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")).toBe(
			await partText(INLINE, "word/document.xml")
		)
	})

	it("reads a source crop, keeps it as it is through other changes and uncrops to the whole picture", async () => {
		const rect = '<a:srcRect l="16417" t="24879" r="16294" b="22041"/>'
		const bytes = docx(`<w:p>${croppedPicture(1717720, 900000, rect)}</w:p>`)
		const { editor, pkg, context } = await pagedEditor(bytes)

		select(editor)
		expect(editor.snapshot().context.drawing?.crop).toEqual({ left: 16417, top: 24879, right: 16294, bottom: 22041 })
		expect(await run(editor, { type: "drawing.altText", text: "Logo" })).toBe(true)
		expect((await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? "").toContain(rect)

		select(editor)
		expect(await run(editor, { type: "drawing.crop", left: 0, top: 0, right: 0, bottom: 0 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		// The whole picture at the scale it was shown at: 1717720 / (1 - 0.32711), 900000 / (1 - 0.4692).
		expect(xml).toContain('<a:blip r:embed="rIdImg"/><a:srcRect/><a:stretch>')
		expect(after.drawings[0]).toMatchObject({ width: 2552750, height: 1695554 })
		await sameLayout(editor, after.bytes)
	})

	it("crops a picture Change Picture swapped, whatever crop its source had", async () => {
		for (const rect of ["", '<a:srcRect l="25000" r="25000"/>', '<a:srcRect t="10000"/>']) {
			const { editor, pkg, context } = await pagedEditor(docx(`<w:p>${croppedPicture(1905000, 952500, rect)}</w:p>` + p("After")))

			select(editor)
			expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(100, 100)) as number })).toBe(true)
			select(editor)
			expect(await run(editor, { type: "drawing.crop", left: 25000, top: 0, right: 25000, bottom: 0 })).toBe(true)

			const after = await saved(editor, pkg, context)
			const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

			expect(xml).toMatch(/<a:blip r:embed="rId\d+"\/><a:srcRect l="25000" r="25000"\/><a:stretch>/)
			expect(xml.match(/<a:srcRect/g)).toHaveLength(1)
			expect(after.drawings[0]).toMatchObject({ width: 476250, height: 952500 })
			await sameLayout(editor, after.bytes)
		}
	})

	it("pads with a negative crop, crops new pictures and keeps the VML copy in line", async () => {
		const { editor, pkg, context } = await pagedEditor(docx(`<w:p>${alternatePicture(1905000, 952500)}</w:p>`))

		select(editor)
		expect(await run(editor, { type: "drawing.crop", left: 25000, top: -10000, right: 0, bottom: 0 })).toBe(true)
		editor.dispatch(editor.session.state.tr.setSelection(TextSelection.atEnd(editor.session.state.doc)))
		expect(await run(editor, { type: "image.insert", media: editor.addMedia(png(96, 48)) as number })).toBe(true)
		select(editor, 1)
		expect(await run(editor, { type: "drawing.crop", left: 0, top: 0, right: 50000, bottom: 0 })).toBe(true)

		const after = await saved(editor, pkg, context)
		const xml = (await partText(after.bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:srcRect l="25000" t="-10000"/>')
		expect(xml).toContain('<v:imagedata r:id="rIdImg" o:title="" cropleft="16384f" croptop="-6554f"/>')
		expect(xml).toContain("width:112.5pt;height:82.5pt")
		expect(xml).toMatch(/<a:blip r:embed="rId\d+"\/><a:srcRect r="50000"\/><a:stretch>/)
		expect(after.drawings.map(drawing => [drawing.width, drawing.height])).toEqual([
			[1428750, 1047750],
			[457200, 457200]
		])
		await sameLayout(editor, after.bytes)
	})

	it("crops pictures only", async () => {
		const { editor } = await pagedEditor(ANCHORED)

		select(editor)
		expect(editor.snapshot().context.drawing?.croppable).toBe(false)
		expect(editor.canExecute("drawing.crop")).toBe(false)
		expect(await run(editor, { type: "drawing.crop", left: 1000, top: 0, right: 0, bottom: 0 })).toBe(false)
	})

	it("refuses a written crop that leaves nothing, but not one copied from the source", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)
		const session = editor.session
		const pos = drawingPos(session.state.doc)
		const tr = changeDrawing(session.state, session.context, pos, session.state.doc.nodeAt(pos) as Node, {
			cropLeft: 60000,
			cropRight: 50000
		})

		expect(tr !== null && session.dispatch(tr)).toBe(true)
		await expect(saveDocx({ pkg, context, sessions: editor.sessions })).rejects.toMatchObject({
			reason: "content",
			message: expect.stringContaining("crop leaves nothing") as string
		})

		const copied = await pagedEditor(docx(`<w:p>${croppedPicture(1905000, 952500, '<a:srcRect l="60000" r="50000"/>')}</w:p>`))

		select(copied.editor)
		expect(copied.editor.snapshot().context.drawing?.croppable).toBe(false)
		expect(await run(copied.editor, { type: "drawing.resize", cx: 952500, cy: 476250 })).toBe(true)

		const xml = (await partText((await saved(copied.editor, copied.pkg, copied.context)).bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:srcRect l="60000" r="50000"/>')
	})

	// Word records no revision for a picture's size, place, wrapping or crop: there is no markup for one.
	it("does not track changes to a drawing's size, place, wrapping or crop", async () => {
		const { editor, pkg, context } = await pagedEditor(INLINE)

		context.review.tracking = true
		context.identity.author = "Ada"
		select(editor)
		expect(await run(editor, { type: "drawing.resize", cx: 3810000, cy: 1905000 })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.crop", left: 10000, top: 0, right: 0, bottom: 0 })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.wrap", mode: "square" })).toBe(true)
		select(editor)
		expect(await run(editor, { type: "drawing.position", x: 914400, y: 0 })).toBe(true)

		const xml = (await partText((await saved(editor, pkg, context)).bytes, "word/document.xml")) ?? ""

		expect(xml).toContain('<a:srcRect l="10000"/>')
		expect(xml).not.toMatch(/<w:(ins|del|rPrChange|pPrChange)\b/)
		expect(editor.snapshot().review.revisionCount).toBe(0)
	})

	it("works out a crop drag: edges, corners, moving the picture under it, turned and mirrored pictures", () => {
		const base = {
			kind: "picture",
			anchored: false,
			wrap: "inline",
			cx: 952500,
			cy: 476250,
			x: null,
			y: null,
			relH: "column",
			relV: "paragraph",
			rotation: 0,
			flipH: false,
			flipV: false,
			crop: { left: 0, top: 0, right: 0, bottom: 0 },
			altText: "",
			resizable: true,
			rotatable: true,
			placeable: true,
			croppable: true,
			fillable: false,
			outlinable: true,
			orderable: false,
			fill: null,
			line: null,
			lineWidth: null,
			text: null,
			lockAspect: true,
			pos: 3
		} as const
		const box = { x: 10, y: 20, width: 100, height: 50 }
		const edge = new CropDrag(base, box, "e")

		expect(edge.move(-25, 7)).toEqual({ x: 10, y: 20, width: 75, height: 50 })
		expect(edge.picture).toEqual(box)
		expect(edge.end()).toEqual({ type: "drawing.crop", left: 0, top: 0, right: 25000, bottom: 0 })

		const corner = new CropDrag(base, box, "nw")

		expect(corner.move(10, 5)).toEqual({ x: 20, y: 25, width: 90, height: 45 })
		expect(corner.end()).toEqual({ type: "drawing.crop", left: 10000, top: 10000, right: 0, bottom: 0 })

		// Out past the picture: padded. Past the other edge: what shows keeps its smallest size.
		const out = new CropDrag(base, box, "w")

		out.move(-10, 0)
		expect(out.end()).toEqual({ type: "drawing.crop", left: -10000, top: 0, right: 0, bottom: 0 })
		expect(out.move(500, 0).width).toBeCloseTo(4, 6)
		expect(out.end()).toEqual({ type: "drawing.crop", left: 96000, top: 0, right: 0, bottom: 0 })

		// A quarter of the picture cut off its left: 75 px show of 100. Moved right by 10 px under the frame.
		const cropped = { ...base, crop: { left: 25000, top: 0, right: 0, bottom: 0 } }
		const pan = new CropDrag(cropped, { x: 10, y: 20, width: 75, height: 50 }, undefined)

		expect(pan.picture).toEqual({ x: -15, y: 20, width: 100, height: 50 })
		expect(pan.move(10, 0)).toEqual({ x: 10, y: 20, width: 75, height: 50 })
		expect(pan.picture).toEqual({ x: -5, y: 20, width: 100, height: 50 })
		expect(pan.end()).toEqual({ type: "drawing.crop", left: 15000, top: 0, right: 10000, bottom: 0 })

		// Turned a quarter clockwise, the picture's top shows on the right; mirrored, its right on the left.
		expect(cropSides({ ...base, rotation: 90 })).toEqual({ top: "left", right: "top", bottom: "right", left: "bottom" })
		expect(cropSides({ ...base, flipH: true })).toEqual({ top: "top", right: "left", bottom: "bottom", left: "right" })

		const turned = new CropDrag({ ...base, rotation: 90 }, { x: 0, y: 0, width: 50, height: 100 }, "e")

		turned.move(-25, 0)
		expect(turned.end()).toEqual({ type: "drawing.crop", left: 0, top: 50000, right: 0, bottom: 0 })
		expect(new CropDrag({ ...base, rotation: 45 }, box, "e").active).toBe(false)
		expect(new CropDrag({ ...base, croppable: false }, box, "e").end()).toBeUndefined()
	})
})
