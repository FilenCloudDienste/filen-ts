import { describe, expect, it } from "vitest"
import type { DocumentLayout } from "@filen/office/core/docx"
import { buildDocx, p } from "./docxSynthetic"
import { layOut, pageLines } from "./layoutFixtures"

// Legacy VML drawings (w:pict without a DrawingML choice) as the pages place them: lines by their points, floats by
// their anchor frame, wrap distances, wrap side and cell, text boxes by their insets and text direction. The page is
// Word's default Letter with one inch margins: 816 x 1056 px, the text band from 96 to 720.

const W10 = 'xmlns:w10="urn:schemas-microsoft-com:office:word"'
const ABOVE_TEXT = "mso-position-horizontal-relative:text;mso-position-vertical-relative:text"
const ON_PAGE = "mso-position-horizontal-relative:page;mso-position-vertical-relative:page"

function picture(shape: string, text = "text"): string {
	return `<w:p><w:r><w:pict>${shape}</w:pict></w:r><w:r><w:t xml:space="preserve">${text}</w:t></w:r></w:p>`
}

// A 200 x 100 px floating rectangle.
function float(style: string, inner = "", attributes = ""): string {
	return `<v:rect ${W10} style="position:absolute;width:150pt;height:75pt;${style}" ${attributes}>${inner}</v:rect>`
}

function boxes(layout: DocumentLayout): number[][] {
	const page = layout.pages[0]
	const out: number[][] = []

	if (page === undefined) return out

	for (let o = 0; o < page.objectCount; o++)
		out.push(Array.from(page.objectFloats.subarray(o * 4, o * 4 + 4), value => Math.round(value * 10) / 10))

	return out
}

async function boxOf(shape: string): Promise<number[] | undefined> {
	return boxes(await layOut(buildDocx({ body: picture(shape) })))[0]
}

describe("VML lines", () => {
	const style = `position:absolute;${ABOVE_TEXT}`

	it.each([
		["a horizontal line", `<v:line style="${style}" from="252pt,146.8pt" to="525.6pt,146.8pt"/>`, [432, 291.7, 364.8, 0]],
		["a vertical line", `<v:line style="${style}" from="75pt,60pt" to="75pt,30pt"/>`, [196, 136, 0, 40]],
		["a line with margins too", `<v:line style="${style};margin-left:15pt" from="75pt,30pt" to="150pt,60pt"/>`, [216, 136, 100, 40]],
		["a polyline", `<v:polyline style="${style}" points="75pt,60pt,150pt,30pt,225pt,45pt"/>`, [196, 136, 200, 40]],
		[
			"a curve",
			`<v:curve style="${style}" from="75pt,30pt" control1="90pt,60pt" control2="120pt,60pt" to="150pt,30pt"/>`,
			[196, 136, 100, 40]
		],
		["a polyline without points", `<v:polyline style="${style};margin-left:75pt;width:75pt;height:30pt"/>`, [196, 96, 100, 40]]
	])("places %s", async (_name, shape, box) => {
		expect(await boxOf(shape)).toEqual(box)
	})

	it("gives an inline line its width on the text line, and no offset", async () => {
		const layout = await layOut(buildDocx({ body: picture('<v:line from="15pt,15pt" to="90pt,15pt"/>') }))
		const line = pageLines(layout, 0)[0]
		const plain = pageLines(await layOut(buildDocx({ body: p("text") })), 0)[0]

		expect(layout.objects.widths[0]).toBeCloseTo(100)
		expect(line?.width).toBeCloseTo((plain?.width ?? 0) + 100)
		expect(line?.x).toBe(96)
	})
})

describe("VML anchor frames", () => {
	it.each([
		["left-margin-area", "top-margin-area", "", [0, 0]],
		["right-margin-area", "bottom-margin-area", "", [720, 960]],
		["inner-margin-area", "inner-margin-area", "", [0, 0]],
		["outer-margin-area", "outer-margin-area", "", [720, 0]],
		["right-margin-area", "page", "mso-position-horizontal:center;", [668, 0]],
		["margin", "margin", "", [96, 96]],
		["text", "text", "", [96, 96]]
	])("places a float in %s, %s %s", async (horizontal, vertical, align, corner) => {
		const box = await boxOf(
			float(
				`margin-left:0;margin-top:0;${align}mso-position-horizontal-relative:${horizontal};mso-position-vertical-relative:${vertical}`
			)
		)

		expect(box?.slice(0, 2)).toEqual(corner)
	})

	it("places a float at its anchor character", async () => {
		const shape = float("margin-left:0;margin-top:0;mso-position-horizontal-relative:char;mso-position-vertical-relative:line")
		const layout = await layOut(
			buildDocx({ body: `<w:p><w:r><w:t>before</w:t></w:r><w:r><w:pict>${shape}</w:pict></w:r><w:r><w:t>after</w:t></w:r></w:p>` })
		)

		expect(boxes(layout)[0]?.[0]).toBeGreaterThan(110)
	})

	it.each([
		["", [120, 120]],
		['o:allowincell="t"', [120, 120]],
		['o:allowincell="f"', [0, 0]]
	])("keeps a page-anchored float in its table cell unless told otherwise (%s)", async (attribute, corner) => {
		const cell = picture(float(`margin-left:0;margin-top:0;${ON_PAGE}`, "", attribute))
		const table =
			'<w:tbl><w:tblPr><w:tblW w:w="4000" w:type="dxa"/><w:tblInd w:w="360" w:type="dxa"/><w:tblCellMar><w:left w:w="0" w:type="dxa"/>' +
			'<w:top w:w="360" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid><w:gridCol w:w="4000"/></w:tblGrid><w:tr><w:tc><w:tcPr>' +
			`<w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${cell}</w:tc></w:tr></w:tbl>${p("")}`
		const box = boxes(await layOut(buildDocx({ body: table })))[0]

		expect(box?.slice(0, 2)).toEqual(corner)
	})
})

describe("VML wrapping", () => {
	const words = "word ".repeat(120)

	async function wrapped(style: string, wrap: string): Promise<{ readonly xs: number[]; readonly tops: number[] }> {
		const layout = await layOut(buildDocx({ body: picture(float(`${style};${ABOVE_TEXT}`, wrap), words) }))
		const lines = pageLines(layout, 0)

		return { xs: lines.map(line => Math.round(line.x * 10) / 10), tops: lines.map(line => line.top) }
	}

	it("keeps text the wrap distances away, a nine point gap at the sides by default", async () => {
		const square = '<w10:wrap type="square"/>'

		expect((await wrapped("margin-left:0;margin-top:0", square)).xs[0]).toBe(308)
		expect((await wrapped("margin-left:0;margin-top:0;mso-wrap-distance-right:0", square)).xs[0]).toBe(296)
		expect((await wrapped("margin-left:0;margin-top:0;mso-wrap-distance-right:30pt", square)).xs[0]).toBe(336)
	})

	it("keeps text below a float the bottom distance away", async () => {
		const above = '<w10:wrap type="topAndBottom"/>'

		expect((await wrapped("margin-left:0;margin-top:0", above)).tops[0]).toBeCloseTo(196)
		expect((await wrapped("margin-left:0;margin-top:0;mso-wrap-distance-bottom:30pt", above)).tops[0]).toBeCloseTo(236)
	})

	it("puts text only on the wrap side", async () => {
		// 150 px left of the float, 274 px right of it.
		const style = "margin-left:112.5pt;margin-top:0;mso-wrap-distance-left:0;mso-wrap-distance-right:0"
		const beside = async (side: string): Promise<number[]> => {
			const { xs, tops } = await wrapped(style, `<w10:wrap type="square"${side}/>`)

			return [...new Set(xs.filter((_, k) => (tops[k] ?? 0) < 180))]
		}

		expect(await beside("")).toEqual([96, 446])
		expect(await beside(' side="both"')).toEqual([96, 446])
		expect(await beside(' side="left"')).toEqual([96])
		expect(await beside(' side="right"')).toEqual([446])
		expect(await beside(' side="largest"')).toEqual([446])
	})
})

describe("VML text boxes", () => {
	const textbox = (attributes: string, text = "boxed"): string =>
		`<v:textbox ${attributes}><w:txbxContent>${p(text)}</w:txbxContent></v:textbox>`
	const at = `margin-left:0;margin-top:200pt;${ON_PAGE}`

	it.each([
		["", 9.6, 4.8],
		['inset="0,0,0,0"', 0, 0],
		['inset="36pt,,10.8pt,0"', 48, 4.8],
		['inset=",3mm"', 9.6, 11.3]
	])("insets its text (%s)", async (inset, left, top) => {
		const layout = await layOut(buildDocx({ body: picture(float(at, textbox(inset))) }))
		const line = pageLines(layout, 0).find(entry => entry.text === "boxed")

		expect(line?.x).toBeCloseTo(left, 1)
		expect(line?.top).toBeCloseTo(266.67 + top, 1)
	})

	it("reads the text box's own attributes, not those of a shape type or an enclosing group", async () => {
		const shape =
			`<v:shapetype id="t"><v:textbox inset="50pt,50pt,0,0"/></v:shapetype><v:group style="position:absolute;width:150pt;height:75pt;${at}">` +
			`<v:rect style="width:1000;height:1000">${textbox('inset="0,0,0,0"')}</v:rect></v:group>`
		const layout = await layOut(buildDocx({ body: picture(shape) }))

		expect(layout.objects.insets[0]).toEqual([0, 0, 0, 0])
	})

	it.each([
		["layout-flow:vertical", "vert"],
		["layout-flow:vertical;mso-layout-flow-alt:bottom-to-top", "vert270"]
	])("turns its text (%s)", async (style, vertical) => {
		const words = "one two"
		const layout = await layOut(
			buildDocx({ body: picture(float(at, textbox(`style="${style}"`, words)).replace("width:150pt", "width:30pt")) })
		)

		expect(layout.objects.verticals[0]).toBe(vertical)
		expect(layout.pages[0]?.turnCount).toBe(1)
		// On one line along the box's height.
		expect(pageLines(layout, 0).map(line => line.text)).toContain(words)
	})

	it("leaves horizontal text unturned", async () => {
		const layout = await layOut(buildDocx({ body: picture(float(at, textbox('style="layout-flow:horizontal"'))) }))

		expect(layout.objects.verticals[0]).toBeUndefined()
		expect(layout.pages[0]?.turnCount).toBe(0)
	})
})
