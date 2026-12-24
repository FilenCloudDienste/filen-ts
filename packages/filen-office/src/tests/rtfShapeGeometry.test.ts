import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { readRtf, type RtfReadResult } from "../core/rtf/index"
import { latin1 } from "./rtfLatin1"

// RTF shapes without a picture, text box or WordArt (RTF 1.9.1 "Shapes") drawn from their property list as Word draws
// them: the preset geometry of their shapeType with their fill and line, where they are placed.

async function read(body: string): Promise<RtfReadResult> {
	const result = await readRtf(latin1(`{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Times;}}${body}}`))

	if (!result.ok) throw new Error(result.reason)

	return result
}

function documentXml(result: RtfReadResult): string {
	return strFromU8(unzipSync(result.docx)["word/document.xml"] ?? new Uint8Array())
}

const sp = (name: string, value: string | number): string => `{\\sp{\\sn ${name}}{\\sv ${String(value)}}}`

describe("RTF shapes drawn from their properties", () => {
	it("draws an ellipse with its fill and line colours (COLORREF, blue in the high byte) where it is placed", async () => {
		const result = await read(
			"\\pard {\\shp{\\*\\shpinst\\shpleft1440\\shptop720\\shpright4320\\shpbottom2160\\shpbxpage\\shpbypage\\shpwr3" +
				`${sp("shapeType", 3)}${sp("fillColor", 0x0000ff)}${sp("lineColor", 0xff0000)}${sp("lineWidth", 25400)}}}Text\\par`
		)
		const xml = documentXml(result)

		expect(result.undrawn).toBe(0)
		expect(xml).toContain('<wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset>')
		expect(xml).toContain('<wp:positionV relativeFrom="page"><wp:posOffset>457200</wp:posOffset>')
		expect(xml).toContain('<wp:extent cx="1828800" cy="914400"/>')
		expect(xml).toContain("<wp:wrapNone/>")
		expect(xml).toContain('<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>')
		expect(xml).toContain('<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill><a:ln w="25400"><a:solidFill><a:srgbClr val="0000FF"/>')
		// The markup declares the namespaces it uses.
		expect(xml).toMatch(/<wp:anchor xmlns:a="[^"]+" xmlns:wps="[^"]+"/u)
		// The shape stays in the source, written again as it was.
		expect(result.preserved.map(entry => entry.kind)).toEqual(["shape"])
	})

	it("defaults to a white fill and a black line, and leaves out what fFilled and fLine turn off", async () => {
		const plain = documentXml(await read(`\\pard {\\shp{\\*\\shpinst\\shpright1440\\shpbottom1440${sp("shapeType", 1)}}}\\par`))

		expect(plain).toContain('<a:prstGeom prst="rect">')
		expect(plain).toContain('<a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/>')

		const bare = documentXml(
			await read(
				`\\pard {\\shp{\\*\\shpinst\\shpright1440\\shpbottom1440${sp("shapeType", 2)}${sp("fFilled", 0)}${sp("fLine", 0)}}}\\par`
			)
		)

		expect(bare).toContain('<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:noFill/><a:ln><a:noFill/></a:ln>')
	})

	it("draws a line unfilled with its flips, and a callout as its preset", async () => {
		const xml = documentXml(
			await read(
				`\\pard {\\shp{\\*\\shpinst\\shpright2880\\shpbottom1440${sp("shapeType", 20)}${sp("fFlipV", 1)}${sp("rotation", 90 * 65536)}}}` +
					`{\\shp{\\*\\shpinst\\shpright2880\\shpbottom1440${sp("shapeType", 61)}}}\\par`
			)
		)

		expect(xml).toContain('<a:xfrm rot="5400000" flipV="1">')
		expect(xml).toContain('<a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:noFill/>')
		expect(xml).toContain('<a:prstGeom prst="wedgeRectCallout">')
	})

	it("places a group's shapes in its coordinate space and counts only those it cannot draw", async () => {
		const member = (type: number, rel: readonly number[]): string =>
			`{\\shp{\\*\\shpinst${sp("shapeType", type)}${sp("relLeft", rel[0] ?? 0)}${sp("relTop", rel[1] ?? 0)}${sp("relRight", rel[2] ?? 0)}${sp("relBottom", rel[3] ?? 0)}}}`
		const result = await read(
			"\\pard {\\shpgrp{\\*\\shpinst\\shpleft1000\\shptop0\\shpright3000\\shpbottom1000" +
				`${sp("groupLeft", 0)}${sp("groupTop", 0)}${sp("groupRight", 200)}${sp("groupBottom", 100)}` +
				`${member(1, [100, 50, 200, 100])}${member(0, [0, 0, 100, 50])}}}\\par`
		)
		const xml = documentXml(result)

		// relLeft 100 of 200 across 2000 twips: 1000 twips in, 1000 wide, 500 high.
		expect(xml).toContain(`<wp:posOffset>${String(2000 * 635)}</wp:posOffset>`)
		expect(xml).toContain(`<wp:posOffset>${String(500 * 635)}</wp:posOffset>`)
		expect(xml).toContain(`<wp:extent cx="${String(1000 * 635)}" cy="${String(500 * 635)}"/>`)
		// The freeform (shapeType 0) has no preset: drawn nowhere.
		expect(result.undrawn).toBe(1)
		expect(xml.match(/<wps:wsp>/gu)?.length).toBe(1)
	})

	const place = "\\shpleft-1797\\shptop-720\\shpright1083\\shpbottom720\\shpbxcolumn\\shpbxignore\\shpbypara\\shpbyignore\\shpwr3"
	const placed = (posh: number, relh: number | undefined, posv: number, relv: number | undefined): string =>
		sp("posh", posh) +
		(relh === undefined ? "" : sp("posrelh", relh)) +
		sp("posv", posv) +
		(relv === undefined ? "" : sp("posrelv", relv))
	const png =
		"89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63fccf00010f00048501808a98c8210000000049454e44ae426082"

	it("aligns a shape and a picture by posh and posv", async () => {
		const aligned =
			'<wp:positionH relativeFrom="margin"><wp:align>center</wp:align></wp:positionH><wp:positionV relativeFrom="page"><wp:align>bottom</wp:align></wp:positionV>'

		for (const content of [sp("shapeType", 1), `{\\sp{\\sn pib}{\\sv {\\pict\\pngblip ${png}}}}`]) {
			const xml = documentXml(await read(`\\pard {\\shp{\\*\\shpinst${place}${placed(2, 0, 3, 1)}${content}}}\\par`))

			expect(xml).toContain(aligned)
		}

		// posh 0: at its offset. Without posrelh and posrelv the shape's own words say what from.
		const offset = documentXml(
			await read(`\\pard {\\shp{\\*\\shpinst${place}${placed(0, undefined, 1, undefined)}${sp("shapeType", 1)}}}\\par`)
		)

		expect(offset).toContain(
			`<wp:positionH relativeFrom="column"><wp:posOffset>${String(-1797 * 635)}</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:align>top</wp:align></wp:positionV>`
		)
	})

	it("places a text box from posrelh and posrelv, aligned by posh and posv", async () => {
		const frame = async (properties: string): Promise<string | undefined> =>
			/<w:framePr [^>]*>/u.exec(
				documentXml(await read(`\\pard {\\shp{\\*\\shpinst${place}${properties}{\\shptxt \\pard box\\par}}}text\\par`))
			)?.[0]

		expect(await frame(placed(2, 0, 2, 0))).toContain('w:hAnchor="margin" w:vAnchor="margin" w:xAlign="center" w:yAlign="center"')
		expect(await frame(placed(0, 1, 0, 1))).toContain('w:hAnchor="page" w:vAnchor="page" w:x="-1797" w:y="-720"')
		// A paragraph frame is not aligned vertically to its own paragraph; the left margin area is no frame's anchor.
		expect(await frame(placed(3, 4, 2, 2))).toContain('w:hAnchor="text" w:vAnchor="text" w:x="-1797" w:y="-720"')
		expect(await frame(placed(3, undefined, 2, undefined))).toContain('w:hAnchor="text" w:vAnchor="text" w:xAlign="right" w:y="-720"')
	})

	it("does not align the members of a group one by one", async () => {
		const member = `{\\shp{\\*\\shpinst${sp("shapeType", 1)}${sp("posh", 2)}${sp("posv", 2)}${sp("relRight", 100)}${sp("relBottom", 100)}}}`
		const xml = documentXml(await read(`\\pard {\\shpgrp{\\*\\shpinst${place}${sp("posh", 2)}${member}${member}}}\\par`))

		expect(xml.match(/<wp:posOffset>/gu)?.length).toBe(4)
		expect(xml).not.toContain("<wp:align>")
	})

	it("leaves a shape of an unknown type undrawn", async () => {
		const result = await read(`\\pard {\\shp{\\*\\shpinst\\shpright1440\\shpbottom1440${sp("shapeType", 0)}}}\\par`)

		expect(result.undrawn).toBe(1)
		expect(documentXml(result)).not.toContain("<w:drawing>")
	})
})
