import { describe, expect, it } from "vitest"
import { buildDocx } from "./docxSynthetic"
import { openPdf, pdfOf, snapshotOf } from "./docxPdfFixtures"

// The PDF export draws a sideways table cell's text turned as the page shows it (w:textDirection): read bottom to
// top for btLr, top to bottom for tbRl, upright text unturned.

const SECTION =
	'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>'

function docx(direction: string): Uint8Array {
	const cell = (text: string, tcPr = ""): string =>
		`<w:tc>${tcPr === "" ? "" : `<w:tcPr>${tcPr}</w:tcPr>`}<w:p><w:r><w:t>${text}</w:t></w:r></w:p></w:tc>`

	return buildDocx({
		body:
			'<w:tbl><w:tblPr/><w:tblGrid><w:gridCol w:w="2880"/><w:gridCol w:w="2880"/></w:tblGrid>' +
			`<w:tr>${cell("Sideways", `<w:textDirection w:val="${direction}"/>`)}${cell("Upright")}</w:tr></w:tbl>${SECTION}`
	})
}

// The text matrix of each text item, by its text.
async function transforms(direction: string): Promise<Map<string, number[]>> {
	const pdf = await openPdf((await pdfOf(await snapshotOf(docx(direction)))).bytes)
	const content = await (await pdf.getPage(1)).getTextContent()
	const out = new Map<string, number[]>()

	for (const item of content.items) if ("str" in item && item.str.trim() !== "") out.set(item.str.trim(), item.transform as number[])

	return out
}

describe("sideways cells in the PDF export", () => {
	it("turns bottom to top text a quarter turn anticlockwise and top to bottom text clockwise", async () => {
		const up = await transforms("btLr")
		const down = await transforms("tbRl")
		const [ua, ub] = up.get("Sideways") ?? []
		const [da, db] = down.get("Sideways") ?? []
		const [ra, rb] = up.get("Upright") ?? []

		// PDF space has y up: a run read bottom to top advances along +y, one read top to bottom along -y.
		expect(Math.abs(ua ?? 1)).toBeLessThan(1e-6)
		expect(ub ?? 0).toBeGreaterThan(0)
		expect(Math.abs(da ?? 1)).toBeLessThan(1e-6)
		expect(db ?? 0).toBeLessThan(0)
		expect(ra ?? 0).toBeGreaterThan(0)
		expect(Math.abs(rb ?? 1)).toBeLessThan(1e-6)
	})
})

describe("sideways sections in the PDF export", () => {
	const turned =
		'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/><w:textDirection w:val="tbRl"/></w:sectPr>'
	// A horizontal text box anchored to the page, its text upright on the sideways page.
	const box =
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="2" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/>' +
		'<wp:positionH relativeFrom="page"><wp:posOffset>914400</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>1828800</wp:posOffset></wp:positionV>' +
		'<wp:extent cx="1828800" cy="914400"/><wp:wrapNone/><wp:docPr id="2" name="t"/><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/word/2010/wordprocessingShape">' +
		'<wps:wsp><wps:cNvSpPr txBox="1"/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></wps:spPr>' +
		'<wps:txbx><w:txbxContent><w:p><w:r><w:t>Boxed</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr lIns="0" tIns="0" rIns="0" bIns="0"/></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>'

	it("draws the body top to bottom and a horizontal text box's text upright", async () => {
		const bytes = buildDocx({ body: `<w:p>${box}<w:r><w:t>Vertical</w:t></w:r></w:p>${turned}` })
		const pdf = await openPdf((await pdfOf(await snapshotOf(bytes))).bytes)
		const content = await (await pdf.getPage(1)).getTextContent()
		const out = new Map<string, number[]>()

		for (const item of content.items) if ("str" in item && item.str.trim() !== "") out.set(item.str.trim(), item.transform as number[])

		const [va, vb] = out.get("Vertical") ?? []
		const [ba, bb, , , bx, by] = out.get("Boxed") ?? []

		expect(Math.abs(va ?? 1)).toBeLessThan(1e-6)
		expect(vb ?? 0).toBeLessThan(0)
		expect(ba ?? 0).toBeGreaterThan(0)
		expect(Math.abs(bb ?? 1)).toBeLessThan(1e-6)
		// Inside the box: 1 in from the page's left, 2 to 3 in from its top (PDF points, y up from 11 in).
		expect(bx ?? 0).toBeGreaterThanOrEqual(72 - 0.5)
		expect(bx ?? 0).toBeLessThan(72 + 144)
		expect(by ?? 0).toBeLessThanOrEqual(792 - 144 + 0.5)
		expect(by ?? 0).toBeGreaterThanOrEqual(792 - 216 - 0.5)
	})
})
