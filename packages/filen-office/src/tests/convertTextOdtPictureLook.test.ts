import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { translateOdt } from "../core/odt/index"
import { decodeUtf8 } from "../core/xml/index"
import { buildDocx, p } from "./docxSynthetic"

// DOCX → ODT keeps a picture's crop (a:srcRect as fo:clip), turn (draw:transform), flips (style:mirror) and the
// adjustments ODF has a form for; an effect it has none for is counted.

// A PNG header naming a 200 × 100 picture (no pHYs: 96 per inch, so 150 × 75 points).
const PNG = Uint8Array.of(
	0x89,
	0x50,
	0x4e,
	0x47,
	0x0d,
	0x0a,
	0x1a,
	0x0a,
	...[0, 0, 0, 13],
	...[0x49, 0x48, 0x44, 0x52],
	...[0, 0, 0, 200],
	...[0, 0, 0, 100],
	...[8, 6, 0, 0, 0],
	...[0, 0, 0, 0],
	...[0, 0, 0, 0],
	...[0x49, 0x45, 0x4e, 0x44],
	...[0xae, 0x42, 0x60, 0x82]
)

function picture(blip: string, blipFill: string = "", xfrm: string = ""): string {
	return (
		'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="457200"/><wp:docPr id="1" name="Picture 1"/>' +
		'<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr>' +
		`<pic:blipFill>${blip}${blipFill}<a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm${xfrm}><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
	)
}

async function converted(
	run: string,
	contentType?: string
): Promise<{ content: string; bytes: Uint8Array; lossy: { kind: string; count: number }[] }> {
	const source = buildDocx({
		body: `<w:p>${run}</w:p>${p("After")}`,
		parts: [{ name: "word/media/image1.png", data: PNG, ...(contentType === undefined ? {} : { contentType }) }],
		relationships: [{ id: "rIdImg", type: "image", target: "media/image1.png" }]
	})
	const result = await convertText(source, "docx", "odt")

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const entry = archive.entries.find(candidate => candidate.name === "content.xml")
	const content = entry === undefined ? "" : decodeUtf8(await archive.read(entry))

	return { content, bytes: result.bytes, lossy: [...result.lossy.features] }
}

// The frame's graphic style properties.
function graphicOf(content: string): string {
	const style = /<draw:frame draw:style-name="([^"]+)"/u.exec(content)?.[1] ?? ""

	return new RegExp(`<style:style style:name="${style}"[^>]*><style:graphic-properties([^>]*)/>`, "u").exec(content)?.[1] ?? ""
}

describe("DOCX → ODT picture look", () => {
	it("writes a crop as fo:clip in lengths of the picture's own size", async () => {
		const { content, lossy } = await converted(picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000" t="20000" r="30000"/>'))

		// Top 20% of 75pt, right 30% of 150pt, bottom 0, left 10% of 150pt.
		expect(graphicOf(content)).toContain('fo:clip="rect(0.5292cm, 1.5875cm, 0cm, 0.5292cm)"')
		expect(lossy).toEqual([])
	})

	it.each(["image/jpg", "IMAGE/PNG"])("keeps the crop of a picture typed %s", async contentType => {
		// The header decides the size; the type only says that one states it.
		const { content, lossy } = await converted(
			picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000" t="20000" r="30000"/>'),
			contentType
		)

		expect(graphicOf(content)).toContain('fo:clip="rect(0.5292cm, 1.5875cm, 0cm, 0.5292cm)"')
		expect(lossy).toEqual([])
	})

	it("writes the adjustments ODF has a form for and counts the others", async () => {
		const adjusted = await converted(
			picture('<a:blip r:embed="rIdImg"><a:alphaModFix amt="50000"/><a:grayscl/><a:lum bright="20000" contrast="-10000"/></a:blip>')
		)
		const graphic = graphicOf(adjusted.content)

		expect(graphic).toContain('draw:image-opacity="50%"')
		expect(graphic).toContain('draw:color-mode="greyscale"')
		expect(graphic).toContain('draw:luminance="20%"')
		expect(graphic).toContain('draw:contrast="-10%"')
		expect(adjusted.lossy).toEqual([])

		const duotone = await converted(
			picture('<a:blip r:embed="rIdImg"><a:duotone><a:srgbClr val="000000"/><a:srgbClr val="FFFFFF"/></a:duotone></a:blip>')
		)

		expect(duotone.content).toContain("<draw:image ")
		expect(duotone.lossy).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("reads Strict percentages and keeps an unreadable opacity opaque", async () => {
		const strict = graphicOf(
			(await converted(picture('<a:blip r:embed="rIdImg"><a:alphaModFix amt="40%"/><a:lum bright="15%"/></a:blip>'))).content
		)

		expect(strict).toContain('draw:image-opacity="40%"')
		expect(strict).toContain('draw:luminance="15%"')

		const unreadable = await converted(picture('<a:blip r:embed="rIdImg"><a:alphaModFix amt="half"/></a:blip>'))

		expect(unreadable.content).toContain("<draw:image ")
		expect(graphicOf(unreadable.content)).not.toContain("draw:image-opacity")
	})

	it("writes flips as style:mirror and a turn as draw:transform the ODT reader reads back", async () => {
		const flipped = await converted(picture('<a:blip r:embed="rIdImg"/>', "", ' flipH="1"'))

		expect(graphicOf(flipped.content)).toContain('style:mirror="horizontal"')

		const turned = await converted(picture('<a:blip r:embed="rIdImg"/>', "", ' rot="5400000" flipV="1"'))

		expect(graphicOf(turned.content)).toContain('style:mirror="vertical"')
		expect(turned.content).toMatch(
			/<draw:frame [^>]*svg:width="2.54cm" svg:height="1.27cm" draw:transform="rotate \(-1.5707963268\) translate \([^)]*\)">/u
		)

		const read = await translateOdt(bytesSource(turned.bytes), { strict: true })

		if (!read.ok) throw new Error(read.message)

		const document = read.translation.parts.get("word/document.xml")

		expect(document instanceof Uint8Array ? decodeUtf8(document) : "").toMatch(/<a:xfrm rot="5400000" flipV="1">/u)
	})

	// LibreOffice 25.8 reads these frames as it reads the source DOCX: re-saved as ODT, both give the same rotation,
	// draw:transform and anchoring. An as-char frame and one placed by alignment turn their box at (0, 0), without
	// svg:x and svg:y; the alignment stays in the graphic style.
	it("turns inline and alignment-placed frames as LibreOffice reads them", async () => {
		const turn = 'draw:transform="rotate \\(-0\\.7853981634\\) translate \\(0\\.820986cm -0\\.712039cm\\)"'
		const inline = await converted(picture('<a:blip r:embed="rIdImg"/>', "", ' rot="2700000"'))

		expect(inline.content).toMatch(
			new RegExp(`<draw:frame [^>]*text:anchor-type="as-char" svg:width="2.54cm" svg:height="1.27cm" ${turn}>`, "u")
		)

		const graphic = /<a:graphic>.*<\/a:graphic>/u.exec(picture('<a:blip r:embed="rIdImg"/>', "", ' rot="2700000"'))?.[0] ?? ""
		const aligned = await converted(
			'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
				'<wp:positionH relativeFrom="margin"><wp:align>center</wp:align></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:align>top</wp:align></wp:positionV>' +
				'<wp:extent cx="914400" cy="457200"/><wp:wrapNone/><wp:docPr id="2" name="Picture 2"/>' +
				graphic +
				"</wp:anchor></w:drawing></w:r>"
		)
		const frame = /<draw:frame [^>]*>/u.exec(aligned.content)?.[0] ?? ""

		expect(frame).toMatch(new RegExp(`text:anchor-type="char" svg:width="2.54cm" svg:height="1.27cm" ${turn}>$`, "u"))
		expect(frame).not.toMatch(/svg:[xy]=/u)
		expect(graphicOf(aligned.content)).toContain('style:horizontal-pos="center"')
		expect(graphicOf(aligned.content)).toContain('style:vertical-pos="top"')
	})

	it("counts a crop of a picture whose size no header states", async () => {
		const source = buildDocx({
			body: `<w:p>${picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000"/>')}</w:p>`,
			parts: [{ name: "word/media/image1.png", data: Uint8Array.of(1, 2, 3) }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.png" }]
		})
		const result = await convertText(source, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		expect([...result.lossy.features]).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("reads a header only for the picture types that state a size", async () => {
		// PNG bytes declared a metafile: no header is read, so the crop is counted as for any unsized picture.
		const source = buildDocx({
			body: `<w:p>${picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000"/>')}</w:p>`,
			parts: [{ name: "word/media/image1.emf", data: PNG, contentType: "image/x-emf" }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.emf" }]
		})
		const result = await convertText(source, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		expect([...result.lossy.features]).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("sizes a picture whose header lies past the first stream chunk", async () => {
		// A 600 KiB ancillary chunk before pHYs (5669 per metre, about 144 per inch): 200 × 100 pixels are about 100 × 50 points.
		const filler = new Uint8Array(600 * 1024)
		const chunk = (type: string, data: Uint8Array): Uint8Array => {
			const out = new Uint8Array(12 + data.length)
			const view = new DataView(out.buffer)

			view.setUint32(0, data.length)

			for (let k = 0; k < 4; k++) out[4 + k] = type.charCodeAt(k)

			out.set(data, 8)

			return out
		}
		const phys = new Uint8Array(9)

		new DataView(phys.buffer).setUint32(0, 5669)
		new DataView(phys.buffer).setUint32(4, 5669)
		phys[8] = 1

		const ihdr = PNG.subarray(0, 33)
		const tail = [chunk("teXt", filler), chunk("pHYs", phys), chunk("IEND", new Uint8Array())]
		const data = new Uint8Array(ihdr.length + tail.reduce((sum, part) => sum + part.length, 0))
		let at = ihdr.length

		data.set(ihdr)

		for (const part of tail) {
			data.set(part, at)
			at += part.length
		}

		const source = buildDocx({
			body: `<w:p>${picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000" t="20000" r="30000"/>')}</w:p>`,
			parts: [{ name: "word/media/image1.png", data }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.png" }]
		})
		const result = await convertText(source, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		const archive = await ZipArchive.open(bytesSource(result.bytes))
		const entry = archive.entries.find(candidate => candidate.name === "content.xml")
		const content = entry === undefined ? "" : decodeUtf8(await archive.read(entry))

		// Top 20% of 50pt, right 30% of 100pt, left 10% of 100pt.
		expect(graphicOf(content)).toContain('fo:clip="rect(0.3528cm, 1.0584cm, 0cm, 0.3528cm)"')
	})
	it("sizes a JPEG whose frame header lies past the first MiB", async () => {
		// Twenty 64 KiB APP1 segments before the SOF0 header of a 200 × 100 picture (96 per inch: 150 × 75 points).
		const segment = 0xffff
		const count = 20
		const data = new Uint8Array(2 + count * (2 + segment) + 11 + 2)
		let at = 2

		data[0] = 0xff
		data[1] = 0xd8

		for (let k = 0; k < count; k++) {
			data[at] = 0xff
			data[at + 1] = 0xe1
			data[at + 2] = 0xff
			data[at + 3] = 0xff
			at += 2 + segment
		}

		data.set([0xff, 0xc0, 0, 11, 8, 0, 100, 0, 200, 1, 0], at)
		data.set([0xff, 0xd9], at + 11)

		const source = buildDocx({
			body: `<w:p>${picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000" t="20000" r="30000"/>')}</w:p>`,
			parts: [{ name: "word/media/image1.jpeg", data }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.jpeg" }]
		})
		const result = await convertText(source, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		const archive = await ZipArchive.open(bytesSource(result.bytes))
		const entry = archive.entries.find(candidate => candidate.name === "content.xml")
		const content = entry === undefined ? "" : decodeUtf8(await archive.read(entry))

		expect(graphicOf(content)).toContain('fo:clip="rect(0.5292cm, 1.5875cm, 0cm, 0.5292cm)"')
		expect([...result.lossy.features]).toEqual([])
	})

	it("stops looking for a JPEG's frame header after 4 MiB", async () => {
		// Seventy 64 KiB APP1 segments (past 4 MiB) and no SOFn: the crop is counted, the entry is not buffered whole.
		const segment = 0xffff
		const count = 70
		const data = new Uint8Array(2 + count * (2 + segment) + 2)
		let at = 2

		data[0] = 0xff
		data[1] = 0xd8

		for (let k = 0; k < count; k++) {
			data[at] = 0xff
			data[at + 1] = 0xe1
			data[at + 2] = 0xff
			data[at + 3] = 0xff
			at += 2 + segment
		}

		data.set([0xff, 0xd9], at)

		const source = buildDocx({
			body: `<w:p>${picture('<a:blip r:embed="rIdImg"/>', '<a:srcRect l="10000"/>')}</w:p>`,
			parts: [{ name: "word/media/image1.jpeg", data }],
			relationships: [{ id: "rIdImg", type: "image", target: "media/image1.jpeg" }]
		})
		const result = await convertText(source, "docx", "odt")

		if (!result.ok) throw new Error(result.refusal.message)

		expect([...result.lossy.features]).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("takes the crop and turn from the picture, not from another shape in its group", async () => {
		const pic = /<pic:pic>.*<\/pic:pic>/u.exec(picture('<a:blip r:embed="rIdImg"/>'))?.[0] ?? ""
		const { content } = await converted(
			'<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="914400" cy="457200"/><wp:docPr id="3" name="Group 3"/>' +
				'<a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"><wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr/>' +
				'<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm rot="5400000" flipH="1"><a:off x="0" y="0"/><a:ext cx="914400" cy="457200"/></a:xfrm>' +
				'<a:blipFill><a:blip r:embed="rIdOther"/><a:srcRect l="40000"/></a:blipFill><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr><wps:bodyPr/></wps:wsp>' +
				pic +
				"</wpg:wgp></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>"
		)
		const frame = /<draw:frame[^>]*><draw:image /u.exec(content)?.[0] ?? ""

		expect(frame).not.toBe("")
		// Neither a style (a crop, a flip) nor a turn of its own.
		expect(frame).not.toContain("draw:style-name")
		expect(frame).not.toContain("draw:transform")
		expect(content).not.toContain("fo:clip")
		// The turned shape is drawn as itself, beside the picture.
		expect(content).toMatch(/<draw:g [^>]*><draw:custom-shape [^>]*draw:transform="rotate/u)
	})
})
