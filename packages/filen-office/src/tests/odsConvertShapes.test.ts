import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { convertSheet, type SheetConversion } from "../core/ods/convert/index"
import { buildWorkbook } from "./xlsxReadFixtures"

// The drawing objects of an .xlsx sheet in its .ods copy: their boxes, fills, outlines and descriptions, and what the
// loss report says of them.

const RELS = '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
const REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
const LOST = [{ kind: "picture", count: 1, sheets: ["S"] }]

// Its lines 9525, 25400 (the 2007 theme's second) and one naming no width.
const THEME =
	'<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="t"><a:themeElements><a:clrScheme name="c">' +
	["dk1", "lt1", "dk2", "lt2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]
		.map(name => `<a:${name}><a:srgbClr val="4472C4"/></a:${name}>`)
		.join("") +
	'</a:clrScheme><a:fontScheme name="f"><a:majorFont><a:latin typeface="Calibri"/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/></a:minorFont></a:fontScheme>' +
	`<a:fmtScheme name="m"><a:fillStyleLst/><a:lnStyleLst>${[' w="9525"', ' w="25400"', ""].map(w => `<a:ln${w}><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln>`).join("")}</a:lnStyleLst>` +
	"<a:effectStyleLst/><a:bgFillStyleLst/></a:fmtScheme></a:themeElements></a:theme>"

const PNG = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), c =>
	c.charCodeAt(0)
)

function oneCell(inner: string, cx = 720_000, cy = 360_000): string {
	return `<xdr:oneCellAnchor><xdr:from><xdr:col>1</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>1</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from><xdr:ext cx="${String(cx)}" cy="${String(cy)}"/>${inner}<xdr:clientData/></xdr:oneCellAnchor>`
}

interface Cell {
	readonly col: number
	readonly row: number
}

// One column wide, ten rows tall, unless named.
function twoCell(inner: string, from: Cell = { col: 1, row: 1 }, to: Cell = { col: 2, row: 11 }): string {
	const marker = (name: string, { col, row }: Cell): string =>
		`<xdr:${name}><xdr:col>${String(col)}</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:${name}>`

	return `<xdr:twoCellAnchor>${marker("from", from)}${marker("to", to)}${inner}<xdr:clientData/></xdr:twoCellAnchor>`
}

interface ShapeParts {
	readonly name?: string
	// cNvPr's attributes and children.
	readonly attributes?: string
	readonly link?: string
	readonly prst?: string
	readonly rot?: number
	// spPr's children after its geometry.
	readonly look?: string
	readonly style?: string
	readonly text?: string
	readonly cx?: number
	readonly cy?: number
}

function shape(kind: "sp" | "cxnSp", parts: ShapeParts): string {
	const nv = kind === "sp" ? "nvSpPr" : "nvCxnSpPr"

	return (
		`<xdr:${kind}><xdr:${nv}><xdr:cNvPr id="2" name="${parts.name ?? "It"}"${parts.attributes ?? ""}>${parts.link ?? ""}</xdr:cNvPr></xdr:${nv}>` +
		`<xdr:spPr><a:xfrm${parts.rot === undefined ? "" : ` rot="${String(parts.rot * 60_000)}"`}><a:off x="0" y="0"/><a:ext cx="${String(parts.cx ?? 720_000)}" cy="${String(parts.cy ?? 360_000)}"/></a:xfrm>` +
		`<a:prstGeom prst="${parts.prst ?? (kind === "sp" ? "rect" : "straightConnector1")}"><a:avLst/></a:prstGeom>${parts.look ?? ""}</xdr:spPr>${parts.style ?? ""}${parts.text ?? ""}</xdr:${kind}>`
	)
}

function group(members: string, attributes = "", link = "", rot = 0): string {
	return (
		`<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="9" name="Group"${attributes}>${link}</xdr:cNvPr><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr>` +
		`<xdr:grpSpPr><a:xfrm rot="${String(rot * 60_000)}"><a:off x="0" y="0"/><a:ext cx="720000" cy="360000"/><a:chOff x="0" y="0"/><a:chExt cx="720000" cy="360000"/></a:xfrm></xdr:grpSpPr>${members}</xdr:grpSp>`
	)
}

function picture(parts: {
	geometry?: string
	crop?: string
	effects?: string
	look?: string
	xfrm?: string
	style?: string
	link?: string
}): string {
	return (
		`<xdr:pic><xdr:nvPicPr><xdr:cNvPr id="2" name="Logo">${parts.link ?? ""}</xdr:cNvPr><xdr:cNvPicPr/></xdr:nvPicPr>` +
		`<xdr:blipFill><a:blip r:embed="rId1">${parts.effects ?? ""}</a:blip>${parts.crop ?? ""}<a:stretch><a:fillRect/></a:stretch></xdr:blipFill>` +
		`<xdr:spPr>${parts.xfrm ?? ""}${parts.geometry ?? '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>'}${parts.look ?? ""}</xdr:spPr>${parts.style ?? ""}</xdr:pic>`
	)
}

function lineStyle(idx: number): string {
	return `<xdr:style><a:lnRef idx="${String(idx)}"><a:srgbClr val="0000FF"/></a:lnRef><a:fillRef idx="0"/><a:effectRef idx="0"/><a:fontRef idx="minor"/></xdr:style>`
}

async function drawn(anchors: string): Promise<{ content: string; styles: string; lossy: unknown; bytes: Uint8Array }> {
	const source = buildWorkbook({
		sheets: [{ name: "S", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><drawing r:id="rId1"/>' }],
		workbookRelationships: `<Relationship Id="rIdTheme" Type="${REL}/theme" Target="theme/theme1.xml"/>`,
		extra: {
			"[Content_Types].xml":
				'<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/>' +
				'<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>',
			"xl/theme/theme1.xml": THEME,
			"xl/media/image1.png": PNG,
			"xl/worksheets/_rels/sheet1.xml.rels": `${RELS}<Relationship Id="rId1" Type="${REL}/drawing" Target="../drawings/drawing1.xml"/></Relationships>`,
			"xl/drawings/_rels/drawing1.xml.rels": `${RELS}<Relationship Id="rId1" Type="${REL}/image" Target="../media/image1.png"/><Relationship Id="rId2" Type="${REL}/hyperlink" Target="#S!A1"/></Relationships>`,
			"xl/drawings/drawing1.xml": `<?xml version="1.0" encoding="UTF-8"?><xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="${REL}" xmlns:a14="http://schemas.microsoft.com/office/drawing/2010/main">${anchors}</xdr:wsDr>`
		}
	})
	const result: SheetConversion = await convertSheet(source, "xlsx", "ods")

	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	const files = unzipSync(result.bytes)

	return {
		content: strFromU8(files["content.xml"] ?? new Uint8Array(0)),
		styles: strFromU8(files["styles.xml"] ?? new Uint8Array(0)),
		lossy: result.lossy,
		bytes: result.bytes
	}
}

// The width and height a named shape is written with.
function size(content: string, name: string): string[] {
	const [, width = "", height = ""] =
		new RegExp(`draw:name="${name}"[^>]* svg:width="([^"]+)" svg:height="([^"]+)"`, "u").exec(content) ?? []

	return [width, height]
}

describe("XLSX → ODS drawing objects", () => {
	it("writes a shape turned onto its side with the sides its cell anchor gives turned", async () => {
		const turned = async (rot: number, prst = "rightArrow"): Promise<{ content: string; lossy: unknown }> =>
			drawn(twoCell(shape("sp", { rot, prst })))
		const upright = await turned(0)
		const [column = "", rows = ""] = size(upright.content, "It")

		expect(Number.parseFloat(rows)).toBeGreaterThan(Number.parseFloat(column))

		for (const rot of [90, 270, 45, 134, -90]) expect(size((await turned(rot)).content, "It")).toEqual([rows, column])
		for (const rot of [30, 135, 180, 315]) expect(size((await turned(rot)).content, "It")).toEqual([column, rows])

		// Turned about the centre of the rectangle the anchor gives: its top left corner is that rectangle's top right, from
		// the cell its unturned box starts in (A5; that box itself starts just before the sheet).
		const quarter = await turned(90)
		const [, x = "", y = ""] =
			/draw:transform="rotate \(-1\.5707\d*\) translate \(([-\d.]+)cm ([-\d.]+)cm\)"/u.exec(quarter.content) ?? []

		expect(Number.parseFloat(x)).toBeCloseTo(2 * Number.parseFloat(column), 2)
		expect(Number.parseFloat(y)).toBeCloseTo(-0.3 * Number.parseFloat(rows), 2)
		expect(quarter.lossy).toEqual([])
	})

	it("puts a turned shape back where it was when its copy is read", async () => {
		const [column = "", rows = ""] = size((await drawn(twoCell(shape("sp", {})))).content, "It")
		const width = Number.parseFloat(column) * 360_000
		const height = Number.parseFloat(rows) * 36_000

		// Taller than wide (its unturned box starts left of its cells) and wider than tall (above them).
		for (const [from, to] of [
			[
				{ col: 5, row: 5 },
				{ col: 6, row: 15 }
			],
			[
				{ col: 5, row: 20 },
				{ col: 9, row: 21 }
			]
		] as const) {
			const { bytes } = await drawn(twoCell(shape("sp", { rot: 90, prst: "rightArrow" }), from, to))
			const back = await convertSheet(bytes, "ods", "xlsx")

			if (!back.ok) throw new Error(back.message)

			const drawing = strFromU8(unzipSync(back.bytes)["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))
			const [, col = 0, colOff = 0, row = 0, rowOff = 0, cx = 0, cy = 0] = (
				/<xdr:oneCellAnchor><xdr:from><xdr:col>(\d+)<\/xdr:col><xdr:colOff>(-?\d+)<\/xdr:colOff><xdr:row>(\d+)<\/xdr:row><xdr:rowOff>(-?\d+)<\/xdr:rowOff><\/xdr:from><xdr:ext cx="(\d+)" cy="(\d+)"/u.exec(
					drawing
				) ?? []
			).map(Number)

			// An offset past its cell ends at the cell's far edge.
			expect(colOff).toBeLessThanOrEqual(width)
			expect(rowOff).toBeLessThanOrEqual(height)
			expect(Math.abs(col * width + colOff + cx / 2 - ((from.col + to.col) / 2) * width)).toBeLessThan(9525)
			expect(Math.abs(row * height + rowOff + cy / 2 - ((from.row + to.row) / 2) * height)).toBeLessThan(9525)
		}
	})

	it("keeps the box of what is written unturned, sized by its anchor, or placed in a group", async () => {
		const [column = "", rows = ""] = size((await drawn(twoCell(shape("sp", {})))).content, "It")
		const line = async (kind: "sp" | "cxnSp", prst: string): Promise<string> =>
			/<draw:line [^>]*>/u.exec((await drawn(twoCell(shape(kind, { rot: 90, prst })))).content)?.[0] ?? ""

		for (const written of [await line("cxnSp", "straightConnector1"), await line("sp", "line")])
			expect(written).toContain(`svg:x1="0cm" svg:y1="0cm" svg:x2="${column}"`)

		expect(size((await drawn(oneCell(shape("sp", { rot: 90 })))).content, "It")).toEqual(["2cm", "1cm"])

		const member = shape("sp", { rot: 90 })
		const inGroup = async (rot: number): Promise<string[]> => size((await drawn(twoCell(group(member, "", "", rot)))).content, "It")
		const [width = "", height = ""] = await inGroup(0)

		// Scaled by its group, along the group's axes (its anchor turns nothing): 720,000 long in a group 360,000 high.
		expect(Number.parseFloat(width)).toBeCloseTo(2 * Number.parseFloat(rows), 2)
		expect(Number.parseFloat(height)).toBeCloseTo(Number.parseFloat(column) / 2, 2)
		expect(await inGroup(90)).toEqual(await inGroup(0))
	})

	it("scales a group's member on its side along the group's axes", async () => {
		// Twice as wide as its child space, as high.
		const wide = (rot: number): string =>
			group(shape("sp", { rot, cx: 360_000, cy: 180_000 })).replace('<a:chExt cx="720000"', '<a:chExt cx="360000"')

		expect(size((await drawn(oneCell(wide(0)))).content, "It")).toEqual(["2cm", "0.5cm"])
		expect(size((await drawn(oneCell(wide(90)))).content, "It")).toEqual(["1cm", "1cm"])
	})

	it("writes the opacity of a fill and an outline from the colour each is drawn with", async () => {
		const solid = (alpha: string): string =>
			`<a:solidFill><a:srgbClr val="FFFF00">${alpha === "" ? "" : `<a:alpha val="${alpha}"/>`}</a:srgbClr></a:solidFill>`
		const properties = async (parts: ShapeParts): Promise<string> => {
			const { content, styles } = await drawn(oneCell(shape("sp", parts)))
			const name = /<draw:custom-shape [^>]*draw:style-name="([^"]+)"/u.exec(content)?.[1] ?? ""

			return new RegExp(`style:name="${name}"[^>]*><style:graphic-properties([^>]*)/>`, "u").exec(styles)?.[1] ?? ""
		}

		expect(await properties({ look: `${solid("30000")}<a:ln w="12700">${solid("50000")}</a:ln>` })).toBe(
			' draw:fill="solid" draw:fill-color="#ffff00" draw:opacity="30%" draw:stroke="solid" svg:stroke-color="#ffff00" svg:stroke-opacity="50%" svg:stroke-width="0.035cm"'
		)
		expect(await properties({ look: solid("0") })).toContain('draw:opacity="0%"')
		expect(await properties({ look: `${solid("")}<a:ln>${solid("100000")}</a:ln>` })).not.toContain("opacity")

		// A gradient drawn as its first colour, and the style's colours.
		const gradient =
			'<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"><a:alpha val="20000"/></a:srgbClr></a:gs><a:gs pos="100000"><a:srgbClr val="00FF00"/></a:gs></a:gsLst></a:gradFill>'
		const reference = (alpha: number): string => `idx="1"><a:srgbClr val="0000FF"><a:alpha val="${String(alpha)}"/></a:srgbClr>`

		expect(await properties({ look: gradient })).toContain('draw:fill-color="#ff0000" draw:opacity="20%"')

		const styled = await properties({
			style: `<xdr:style><a:lnRef ${reference(60_000)}</a:lnRef><a:fillRef ${reference(40_000)}</a:fillRef><a:effectRef idx="0"/><a:fontRef idx="minor"/></xdr:style>`
		})

		expect(styled).toContain('draw:fill-color="#0000ff" draw:opacity="40%"')
		expect(styled).toContain('svg:stroke-color="#0000ff" svg:stroke-opacity="60%"')
	})

	it("draws an outline as wide as the theme line its style names", async () => {
		const width = async (style: string, look = ""): Promise<string | undefined> =>
			/svg:stroke-width="([^"]+)"/u.exec((await drawn(oneCell(shape("sp", { look, style })))).styles)?.[1]

		expect(await width(lineStyle(1))).toBe("0.026cm")
		expect(await width(lineStyle(2))).toBe("0.071cm")
		expect(await width(lineStyle(2), "<a:ln/>")).toBe("0.071cm")
		expect(await width(lineStyle(2), '<a:ln w="12700"/>')).toBe("0.035cm")
		// A theme line of no width, and none at all.
		expect(await width(lineStyle(3))).toBe("0.026cm")
		expect(await width(lineStyle(7))).toBe("0.026cm")
	})

	it("writes the description of a shape, a line, a group and its members first in each", async () => {
		const { content, lossy } = await drawn(
			oneCell(
				shape("sp", { name: "Box", attributes: ' descr="A &lt;box&gt;"', text: "<xdr:txBody><a:bodyPr/><a:p/></xdr:txBody>" })
			) +
				oneCell(shape("cxnSp", { name: "Line", attributes: ' descr="A line"' })) +
				oneCell(
					group(
						shape("sp", { name: "Titled", attributes: ' descr="" title="A title"' }) + shape("sp", { name: "Plain" }),
						' descr="A group" title="Not this"'
					)
				)
		)

		expect(content).toMatch(/<draw:custom-shape [^>]*draw:name="Box"[^>]*><svg:desc>A &lt;box(?:>|&gt;)<\/svg:desc><text:p/u)
		expect(content).toMatch(/<draw:line [^>]*><svg:desc>A line<\/svg:desc><text:p\/><\/draw:line>/u)
		expect(content).toMatch(/<draw:g [^>]*><svg:desc>A group<\/svg:desc><draw:custom-shape/u)
		expect(content).toMatch(/draw:name="Titled"[^>]*><svg:desc>A title<\/svg:desc><draw:enhanced-geometry/u)
		expect(content).toMatch(/draw:name="Plain"[^>]*><draw:enhanced-geometry/u)
		expect(content.match(/<svg:desc>/gu)).toHaveLength(4)
		expect(lossy).toEqual([])
	})

	it("leaves out a group's hidden members, counted", async () => {
		const shown = shape("sp", { name: "Shown" })

		for (const hidden of [
			shape("sp", { name: "Hidden", attributes: ' hidden="1"' }),
			group(shape("sp", { name: "Hidden" }), ' hidden="true"')
		]) {
			const { content, lossy } = await drawn(oneCell(group(shown + hidden)))

			expect(content).toContain('draw:name="Shown"')
			expect(content).not.toContain('draw:name="Hidden"')
			expect(lossy).toEqual(LOST)
		}
	})

	it("reports a line's end at either side and a shape's links, and nothing for a line of no ends", async () => {
		const line = (ends: string): string => shape("cxnSp", { look: `<a:ln w="12700">${ends}</a:ln>` })
		const click = '<a:hlinkClick r:id="rId2"/>'
		const text = `<xdr:txBody><a:bodyPr/><a:p><a:r><a:rPr lang="en-GB">${click}</a:rPr><a:t>Go</a:t></a:r></a:p></xdr:txBody>`

		for (const lost of [
			line('<a:headEnd type="triangle"/>'),
			line('<a:tailEnd type="triangle"/>'),
			shape("sp", { link: click }),
			shape("sp", { link: '<a:hlinkHover r:id="rId2"/>' }),
			shape("cxnSp", { link: click }),
			shape("sp", { text }),
			group(shape("sp", {}), "", click),
			group(shape("sp", { link: click }))
		])
			expect((await drawn(oneCell(lost))).lossy).toEqual(LOST)

		expect((await drawn(oneCell(line('<a:headEnd type="none"/><a:tailEnd/>')))).lossy).toEqual([])
	})

	it("reports what a picture shows besides its image, not markup that shows nothing", async () => {
		const fill = '<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>'
		const extension = `<a:extLst><a:ext uri="{X}"><a14:hiddenEffects><a:effectLst><a:outerShdw/></a:effectLst></a14:hiddenEffects><a14:hiddenLine w="9525">${fill}</a14:hiddenLine></a:ext></a:extLst>`

		for (const none of [
			picture({ geometry: "" }),
			picture({ crop: "<a:srcRect/>" }),
			picture({ crop: '<a:srcRect l="0" t="0%"/>' }),
			picture({ look: '<a:ln w="0"><a:noFill/></a:ln>', style: lineStyle(2) }),
			picture({ look: "<a:ln/>" }),
			picture({ look: '<a:ln w="9525"/>', style: lineStyle(0) }),
			picture({ look: `<a:noFill/><a:effectLst/>${extension}` }),
			picture({ effects: "<a:alphaModFix/><a:lum/>" }),
			picture({ effects: '<a:alphaModFix amt="100%"/><a:extLst/>' }),
			picture({ xfrm: '<a:xfrm rot="0" flipH="false" flipV="0"/>' })
		])
			expect((await drawn(oneCell(none))).lossy).toEqual([])

		for (const lost of [
			picture({ geometry: '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>' }),
			picture({ geometry: "<a:custGeom><a:pathLst/></a:custGeom>" }),
			picture({ crop: '<a:srcRect l="10000"/>' }),
			picture({ crop: '<a:srcRect b="-5%"/>' }),
			picture({ look: `<a:ln>${fill}</a:ln>` }),
			picture({ look: '<a:ln w="9525"/>', style: lineStyle(1) }),
			picture({ look: "<a:effectLst><a:outerShdw/></a:effectLst>" }),
			picture({ look: "<a:scene3d/>" }),
			picture({ effects: "<a:grayscl/>" }),
			picture({ effects: '<a:alphaModFix amt="50000"/>' }),
			picture({ effects: '<a:lum bright="20000"/>' }),
			picture({ xfrm: '<a:xfrm rot="5400000"/>' }),
			picture({ xfrm: '<a:xfrm flipH="true"/>' }),
			picture({ link: '<a:hlinkClick r:id="rId2"/>' })
		])
			expect((await drawn(oneCell(lost))).lossy).toEqual(LOST)
	})
})
