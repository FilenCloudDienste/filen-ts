import { describe, expect, it } from "vitest"
import { convertText } from "../core/convert/text/index"
import { bytesSource, ZipArchive } from "../core/opc/index"
import { translateOdt } from "../core/odt/index"
import { decodeUtf8, encodeUtf8, parseXml } from "../core/xml/index"
import { buildDocx, p, type ExtraPart, type ExtraRelationship, type SyntheticDocx } from "./docxSynthetic"

// DOCX → ODT draws shapes, groups, canvases, charts and SmartArt: shapes as draw:custom-shape or draw:line with
// their text, outline, fill and line ends, groups as draw:g, charts as embedded chart objects, SmartArt from the
// drawing Office caches beside its data.

const THEME = `<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="t"><a:themeElements>
	<a:clrScheme name="c"><a:dk1><a:srgbClr val="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="44546A"/></a:dk2><a:lt2><a:srgbClr val="E7E6E6"/></a:lt2>
	<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
	<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
	<a:fontScheme name="f"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
	<a:fmtScheme name="m"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
	<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
</a:themeElements></a:theme>`

const CHART = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
	<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>
		<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:strRef><c:f>Sheet1!$B$1</c:f><c:strCache><c:ptCount val="1"/><c:pt idx="0"><c:v>Sales</c:v></c:pt></c:strCache></c:strRef></c:tx>
			<c:cat><c:strRef><c:f>Sheet1!$A$2:$A$3</c:f><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>North</c:v></c:pt><c:pt idx="1"><c:v>South</c:v></c:pt></c:strCache></c:strRef></c:cat>
			<c:val><c:numRef><c:f>Sheet1!$B$2:$B$3</c:f><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>
		<c:axId val="1"/><c:axId val="2"/></c:barChart>
		<c:catAx><c:axId val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>
	</c:plotArea></c:chart></c:chartSpace>`

const SHAPE_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
const GROUP_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"
const CANVAS_URI = "http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"

// A PNG header naming a 2 × 1 picture.
const PNG = Uint8Array.of(
	...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
	...[0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 2, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0, 0, 0, 0],
	...[0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]
)

function anchored(graphicUri: string, graphic: string, cx: number, cy: number, docPr = '<wp:docPr id="1" name="Drawing 1"/>'): string {
	return (
		'<w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="1" behindDoc="0" locked="0" layoutInCell="1" allowOverlap="1">' +
		'<wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="column"><wp:posOffset>360000</wp:posOffset></wp:positionH><wp:positionV relativeFrom="paragraph"><wp:posOffset>0</wp:posOffset></wp:positionV>' +
		`<wp:extent cx="${String(cx)}" cy="${String(cy)}"/><wp:wrapSquare wrapText="bothSides"/>${docPr}` +
		`<a:graphic><a:graphicData uri="${graphicUri}">${graphic}</a:graphicData></a:graphic></wp:anchor></w:drawing></w:r>`
	)
}

function inline(graphicUri: string, graphic: string, cx: number, cy: number): string {
	return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${String(cx)}" cy="${String(cy)}"/><wp:docPr id="2" name="Drawing 2"/><a:graphic><a:graphicData uri="${graphicUri}">${graphic}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
}

function wsp(xfrm: string, geometry: string, rest: string, text = "", nv = "<wps:cNvSpPr/>"): string {
	return `<wps:wsp>${nv}<wps:spPr>${xfrm}${geometry}${rest}</wps:spPr>${text === "" ? "" : `<wps:txbx><w:txbxContent>${p(text)}</w:txbxContent></wps:txbx>`}<wps:bodyPr anchor="ctr"/></wps:wsp>`
}

function box(x: number, y: number, cx: number, cy: number): string {
	return `<a:xfrm><a:off x="${String(x)}" y="${String(y)}"/><a:ext cx="${String(cx)}" cy="${String(cy)}"/></a:xfrm>`
}

const STYLE =
	'<wps:style><a:lnRef idx="2"><a:schemeClr val="accent1"><a:shade val="50000"/></a:schemeClr></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef>' +
	'<a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></wps:style>'

interface Converted {
	readonly content: string
	readonly styles: string
	readonly manifest: string
	readonly files: ReadonlyMap<string, Uint8Array>
	readonly lossy: readonly { kind: string; count: number }[]
	readonly bytes: Uint8Array
}

async function converted(
	body: string,
	relationships: ExtraRelationship[] = [],
	parts: ExtraPart[] = [],
	extra: SyntheticDocx = {},
	sectPr = ""
): Promise<Converted> {
	const source = buildDocx({
		...extra,
		body: `${body}${p("After")}${sectPr}`,
		relationships: [{ id: "rIdTheme", type: "theme", target: "theme/theme1.xml" }, ...relationships],
		parts: [
			{ name: "word/theme/theme1.xml", contentType: "application/vnd.openxmlformats-officedocument.theme+xml", data: THEME },
			...parts
		]
	})
	const result = await convertText(source, "docx", "odt")

	if (!result.ok) throw new Error(result.refusal.message)

	const archive = await ZipArchive.open(bytesSource(result.bytes))
	const files = new Map<string, Uint8Array>()

	for (const entry of archive.entries) files.set(entry.name, await archive.read(entry))

	const text = (name: string): string => decodeUtf8(files.get(name) ?? new Uint8Array())
	const content = text("content.xml")
	const styles = text("styles.xml")

	// Well-formed, and the package opens.
	expect(() => parseXml(encodeUtf8(content))).not.toThrow()
	expect(() => parseXml(encodeUtf8(styles))).not.toThrow()
	expect((await translateOdt(bytesSource(result.bytes), { strict: true })).ok).toBe(true)

	return { content, styles, manifest: text("META-INF/manifest.xml"), files, lossy: [...result.lossy.features], bytes: result.bytes }
}

// A style's start tag and properties markup, by name.
function style(markup: string, name: string): string {
	return new RegExp(`<style:style style:name="${name}"[^>]*>.*?</style:style>`, "u").exec(markup)?.[0] ?? ""
}

describe("DOCX → ODT shapes, groups, charts and SmartArt", () => {
	it("draws a shape with its outline, fill, line and text, anchored where Word places it", async () => {
		const { content, styles, lossy } = await converted(
			`<w:p>${anchored(
				SHAPE_URI,
				wsp(
					box(0, 0, 1_800_000, 900_000),
					'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>',
					'<a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill></a:ln>',
					"Inside"
				).replace("<wps:bodyPr", `${STYLE}<wps:bodyPr`),
				1_800_000,
				900_000,
				'<wp:docPr id="1" name="Oval 1" descr="An oval"/>'
			)}</w:p>`
		)
		const shape = /<draw:custom-shape draw:style-name="([^"]+)" text:anchor-type="char"[^>]*>(.*?)<\/draw:custom-shape>/u.exec(content)
		const own = style(content, shape?.[1] ?? "")
		const parent = /style:parent-style-name="([^"]+)"/u.exec(own)?.[1] ?? ""

		expect(shape?.[2]).toMatch(
			/^<svg:desc>An oval<\/svg:desc><text:p[^>]*>Inside<\/text:p><draw:enhanced-geometry [^>]*draw:type="ellipse"/u
		)
		expect(own).toContain('style:wrap="parallel"')
		expect(own).toContain('draw:textarea-vertical-align="middle"')
		expect(own).toContain('fo:color="#ffffff"')
		expect(style(styles, parent)).toContain('draw:fill-color="#4472c4"')
		expect(style(styles, parent)).toContain('svg:stroke-color="#ff0000"')
		expect(lossy).toEqual([])
	})

	it("writes a heading in a shape as the paragraph a shape holds", async () => {
		const shape = wsp(
			box(0, 0, 1_800_000, 900_000),
			'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>',
			'<a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>',
			"Inside"
		).replace("<w:p>", '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr>')
		const { content, lossy } = await converted(`<w:p>${inline(SHAPE_URI, shape, 1_800_000, 900_000)}</w:p>`)

		expect(shape).toContain("<w:outlineLvl")
		expect(content).toMatch(/<text:p[^>]*>Inside<\/text:p><draw:enhanced-geometry/u)
		expect(lossy).toEqual([])
	})

	it("places a shape Word positions by a percentage where its fallback offsets put it", async () => {
		const percent = (axis: "H" | "V", offset: number): string =>
			`<mc:AlternateContent><mc:Choice Requires="wp14"><wp:position${axis} relativeFrom="page"><wp14:pctPos${axis}Offset>45500</wp14:pctPos${axis}Offset></wp:position${axis}></mc:Choice>` +
			`<mc:Fallback><wp:position${axis} relativeFrom="page"><wp:posOffset>${String(offset)}</wp:posOffset></wp:position${axis}></mc:Fallback></mc:AlternateContent>`
		const shape = wsp(box(0, 0, 1_800_000, 900_000), '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>', "")
		const { content, lossy } = await converted(
			`<w:p>${anchored(SHAPE_URI, shape, 1_800_000, 900_000).replace(
				/<wp:positionH .*<\/wp:positionV>/u,
				percent("H", 3_600_000) + percent("V", 720_000)
			)}</w:p>`
		)
		const drawn = /<draw:custom-shape draw:style-name="([^"]+)"([^>]*)>/u.exec(content)

		expect(drawn?.[2]).toContain('svg:x="10cm" svg:y="2cm"')
		expect(style(content, drawn?.[1] ?? "")).toContain('style:horizontal-rel="page"')
		expect(style(content, drawn?.[1] ?? "")).toContain('style:vertical-rel="page"')
		expect(lossy).toEqual([])
	})

	it("draws a group's members in its child space, a connector's arrow as a marker", async () => {
		const group =
			'<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1800000" cy="900000"/><a:chOff x="0" y="0"/><a:chExt cx="3600000" cy="1800000"/></a:xfrm></wpg:grpSpPr>' +
			wsp(box(0, 0, 1_000_000, 1_000_000), '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', "", "First") +
			wsp(
				box(1_000_000, 500_000, 1_000_000, 0),
				'<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom>',
				'<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:tailEnd type="triangle"/></a:ln>',
				"",
				"<wps:cNvCnPr/>"
			) +
			wsp(box(2_000_000, 0, 1_000_000, 1_000_000), '<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom>', "", "Second") +
			"</wpg:wgp>"
		const { content, styles, lossy } = await converted(`<w:p>${anchored(GROUP_URI, group, 1_800_000, 900_000)}</w:p>`)
		const drawn = /<draw:g draw:style-name="[^"]+" text:anchor-type="char">(.*?)<\/draw:g>/u.exec(content)?.[1] ?? ""
		const line = /<draw:line draw:style-name="([^"]+)"([^>]*)>/u.exec(drawn)

		expect(drawn).toMatch(/<draw:custom-shape [^>]*>.*First.*<\/draw:custom-shape><draw:line .*<draw:custom-shape [^>]*>.*Second/u)
		// The member at 2,000,000 EMU of a child space twice the group's size: 1,000,000 EMU from the group's left.
		expect(drawn).toContain('svg:x="3.778cm"')
		expect(line?.[2]).toContain('svg:x1="2.389cm"')
		expect(style(content, line?.[1] ?? "")).toContain('draw:marker-end="Line_20_end_20_triangle"')
		expect(styles).toContain('<draw:marker draw:name="Line_20_end_20_triangle"')
		expect(lossy).toEqual([])
	})

	it("scales a group's member on its side along the group's axes", async () => {
		// Half as wide as its child space, as high: 900,000 long on its side, as high as the group.
		const group =
			'<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1800000" cy="900000"/><a:chOff x="0" y="0"/><a:chExt cx="3600000" cy="900000"/></a:xfrm></wpg:grpSpPr>' +
			wsp(
				box(450_000, 270_000, 900_000, 360_000).replace("<a:xfrm>", '<a:xfrm rot="5400000">'),
				'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>',
				"",
				"Upright"
			) +
			"</wpg:wgp>"
		const { content, lossy } = await converted(`<w:p>${anchored(GROUP_URI, group, 1_800_000, 900_000)}</w:p>`)

		expect(/<draw:custom-shape [^>]*>/u.exec(content)?.[0]).toMatch(/svg:width="2\.5cm" svg:height="0\.5cm"/u)
		// Its top left corner the group's right of it: 360,000 from the group's left and 90,000 more across, at its top.
		expect(/rotate \([^)]*\) translate \(([-\d.]+)cm ([-\d.]+)cm\)/u.exec(content)?.slice(1)).toEqual(["2.5", "0"])
		expect(lossy).toEqual([])
	})

	it("leaves out a group's hidden members and their text, counted", async () => {
		const group = (members: string, nv = ""): string =>
			`<wpg:wgp>${nv}<wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1800000" cy="900000"/><a:chOff x="0" y="0"/><a:chExt cx="1800000" cy="900000"/></a:xfrm></wpg:grpSpPr>${members}</wpg:wgp>`
		const member = (text: string, hidden: boolean): string =>
			wsp(
				box(0, 0, 900_000, 900_000),
				'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>',
				"",
				text,
				`<wps:cNvPr id="3" name=""${hidden ? ' hidden="1"' : ""}/><wps:cNvSpPr/>`
			)
		const nested = group(member("Secret", false), '<wpg:cNvPr id="4" name="" hidden="true"/>').replaceAll("wpg:wgp", "wpg:grpSp")

		for (const hidden of [member("Secret", true), nested]) {
			const { content, lossy } = await converted(
				`<w:p>${anchored(GROUP_URI, group(member("Shown", false) + hidden), 1_800_000, 900_000)}</w:p>`
			)

			expect(content.match(/<draw:custom-shape /gu)).toHaveLength(1)
			expect(content).toContain("Shown")
			expect(content).not.toContain("Secret")
			expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
		}

		// Nothing of the group is shown.
		const { content, lossy } = await converted(`<w:p>${anchored(GROUP_URI, group(member("Secret", true)), 1_800_000, 900_000)}</w:p>`)

		expect(content).not.toContain("<draw:custom-shape")
		expect(content).not.toContain("Secret")
		expect(lossy.map(({ kind }) => kind)).toEqual(["drawing"])
	})

	it("leaves out a hidden drawing and its text, counted", async () => {
		const docPr = '<wp:docPr id="1" name="Drawing 1" hidden="1"/>'
		const geometry = (prst: string): string => `<a:prstGeom prst="${prst}"><a:avLst/></a:prstGeom>`
		const secret = (prst: string): string => wsp(box(0, 0, 900_000, 900_000), geometry(prst), "", "Secret")

		// A drawn shape, a text box and a picture.
		for (const [uri, graphic] of [
			[SHAPE_URI, secret("ellipse")],
			[SHAPE_URI, secret("rect")],
			[
				"http://schemas.openxmlformats.org/drawingml/2006/picture",
				`<pic:pic><pic:blipFill><a:blip r:embed="rIdPicture"/></pic:blipFill><pic:spPr>${box(0, 0, 900_000, 900_000)}${geometry("rect")}</pic:spPr></pic:pic>`
			]
		] as const) {
			const { content, lossy } = await converted(
				`<w:p><w:r><w:t>Before</w:t></w:r>${anchored(uri, graphic, 900_000, 900_000, docPr)}</w:p>`,
				[{ id: "rIdPicture", type: "image", target: "media/image1.png" }],
				[{ name: "word/media/image1.png", data: PNG }]
			)

			expect(content).toContain("Before")
			expect(content).not.toMatch(/Secret|<draw:/u)
			expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
		}
	})

	it("sizes a line's ends by the theme line its style names, and writes opacities", async () => {
		const line = wsp(
			box(0, 0, 900_000, 0),
			'<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom>',
			'<a:ln><a:solidFill><a:srgbClr val="000000"><a:alpha val="50000"/></a:srgbClr></a:solidFill><a:tailEnd type="triangle"/></a:ln>',
			"",
			"<wps:cNvCnPr/>"
		).replace("<wps:bodyPr", `${STYLE.replace('lnRef idx="2"', 'lnRef idx="1"')}<wps:bodyPr`)
		const { content, styles, lossy } = await converted(`<w:p>${inline(SHAPE_URI, line, 900_000, 0)}</w:p>`)
		const own = style(content, /<draw:line draw:style-name="([^"]+)"/u.exec(content)?.[1] ?? "")
		const parent = style(styles, /style:parent-style-name="([^"]+)"/u.exec(own)?.[1] ?? "")

		// The theme's first line is 6350 EMU wide, below the 2 pt an end is sized by at least: a medium one is 6 pt.
		expect(parent).toContain('svg:stroke-opacity="50%" svg:stroke-width="0.018cm"')
		expect(own).toContain('draw:marker-end-width="0.212cm"')
		expect(lossy).toEqual([])
	})

	it("draws a custom outline as its paths", async () => {
		const outline =
			'<a:custGeom><a:avLst/><a:gdLst/><a:ahLst/><a:cxnLst/><a:rect l="0" t="0" r="r" b="b"/><a:pathLst><a:path w="100" h="100">' +
			'<a:moveTo><a:pt x="50" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo><a:lnTo><a:pt x="0" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>'
		const { content, lossy } = await converted(
			`<w:p>${inline(SHAPE_URI, wsp(box(0, 0, 900_000, 900_000), outline, '<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>'), 900_000, 900_000)}</w:p>`
		)

		expect(content).toMatch(
			/<draw:custom-shape [^>]*text:anchor-type="as-char"[^>]*><draw:enhanced-geometry [^>]*draw:type="non-primitive"[^>]*draw:enhanced-path="M /u
		)
		expect(lossy).toEqual([])
	})

	it("embeds a chart as a chart object reading a table of its own", async () => {
		const { content, manifest, files, lossy } = await converted(
			`<w:p>${inline("http://schemas.openxmlformats.org/drawingml/2006/chart", '<c:chart r:id="rIdChart"/>', 3_600_000, 1_800_000)}</w:p>`,
			[{ id: "rIdChart", type: "chart", target: "charts/chart1.xml" }],
			[
				{
					name: "word/charts/chart1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
					data: CHART
				}
			]
		)
		const object = decodeUtf8(files.get("Object 1/content.xml") ?? new Uint8Array())

		expect(content).toMatch(
			/<draw:frame draw:style-name="[^"]+" text:anchor-type="as-char" svg:width="10cm" svg:height="5cm"><draw:object xlink:href="\.\/Object 1"/u
		)
		expect(manifest).toContain(
			'manifest:full-path="Object 1/" manifest:version="1.3" manifest:media-type="application/vnd.oasis.opendocument.chart"'
		)
		expect(manifest).toContain('manifest:full-path="Object 1/content.xml"')
		expect(object).toContain("<chart:chart")
		expect(object).toContain("North")
		expect(() => parseXml(encodeUtf8(object))).not.toThrow()
		expect(lossy).toEqual([])
	})

	it("draws SmartArt from the drawing Office caches beside its data", async () => {
		const data =
			'<dgm:dataModel xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
			'<dgm:ptLst/><dgm:extLst><a:ext uri="http://schemas.microsoft.com/office/drawing/2008/diagram"><dsp:dataModelExt relId="rIdDsp" minVer="http://schemas.openxmlformats.org/drawingml/2006/diagram"/></a:ext></dgm:extLst></dgm:dataModel>'
		const step = (x: number, label: string): string =>
			`<dsp:sp modelId="{${label}}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr><dsp:spPr>${box(x, 0, 1_000_000, 600_000)}<a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></dsp:spPr>` +
			'<dsp:style><a:lnRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:lnRef><a:fillRef idx="1"><a:scrgbClr r="0" g="0" b="0"/></a:fillRef><a:effectRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></dsp:style>' +
			`<dsp:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1800"/><a:t>${label}</a:t></a:r></a:p></dsp:txBody></dsp:sp>`
		const drawing =
			'<dsp:drawing xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram" xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">' +
			`<dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>${step(0, "Plan")}${step(1_400_000, "Build")}</dsp:spTree></dsp:drawing>`
		const { content, lossy } = await converted(
			`<w:p>${inline(
				"http://schemas.openxmlformats.org/drawingml/2006/diagram",
				'<dgm:relIds r:dm="rIdDm" r:lo="rIdLo" r:qs="rIdQs" r:cs="rIdCs"/>',
				2_400_000,
				600_000
			)}</w:p>`,
			[
				{ id: "rIdDm", type: "diagramData", target: "diagrams/data1.xml" },
				{
					id: "rIdDsp",
					type: "http://schemas.microsoft.com/office/2007/relationships/diagramDrawing",
					target: "diagrams/drawing1.xml"
				}
			],
			[
				{ name: "word/diagrams/data1.xml", data },
				{ name: "word/diagrams/drawing1.xml", data: drawing }
			]
		)
		const drawn = /<draw:g draw:style-name="[^"]+" text:anchor-type="as-char">(.*?)<\/draw:g>/u.exec(content)?.[1] ?? ""

		expect(drawn).toMatch(/<draw:custom-shape [^>]*svg:x="0cm"[^>]*>.*Plan.*<draw:custom-shape [^>]*svg:x="3.889cm"[^>]*>.*Build/u)
		expect(drawn).toContain('draw:type="round-rectangle"')
		expect(lossy).toEqual([])
	})

	it("counts a drawing it has no form for", async () => {
		const { lossy } = await converted(
			`<w:p>${inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingInk",
				'<w14:contentPart r:id="rIdInk"/>',
				900_000,
				900_000
			)}</w:p>`
		)

		expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("writes the text of a line, which holds none, after the paragraph, counted", async () => {
		const { content, lossy } = await converted(
			`<w:p>${inline(
				SHAPE_URI,
				wsp(
					box(0, 0, 900_000, 0),
					'<a:prstGeom prst="line"><a:avLst/></a:prstGeom>',
					'<a:ln w="12700"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>',
					"Caption"
				),
				900_000,
				0
			)}<w:r><w:t>Line</w:t></w:r></w:p>`
		)

		expect(content).toMatch(/<draw:line [^>]*>.*?<\/draw:line>Line<\/text:p><text:p[^>]*>Caption<\/text:p>/u)
		expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("draws a header's shape in styles.xml, its style derived from a common one", async () => {
		const shape = wsp(
			box(0, 0, 900_000, 900_000),
			'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>',
			'<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>',
			"Head"
		)
		const { content, styles, lossy } = await converted(
			p("Body"),
			[],
			[],
			{ headers: { rIdHeader: `<w:p>${anchored(SHAPE_URI, shape, 900_000, 900_000)}</w:p>` } },
			'<w:sectPr><w:headerReference w:type="default" r:id="rIdHeader"/></w:sectPr>'
		)
		const header = /<style:header>(.*?)<\/style:header>/u.exec(styles)?.[1] ?? ""
		const name = /<draw:custom-shape draw:style-name="([^"]+)" text:anchor-type="char"/u.exec(header)?.[1] ?? ""
		const automatic = /<office:automatic-styles>(.*?)<\/office:automatic-styles>/u.exec(styles)?.[1] ?? ""
		const common = /<office:styles>(.*?)<\/office:styles>/u.exec(styles)?.[1] ?? ""
		const parent = /style:parent-style-name="([^"]+)"/u.exec(style(automatic, name))?.[1] ?? ""

		expect(header).toContain("Head")
		expect(content).not.toContain("<draw:custom-shape")
		expect(style(automatic, name)).toContain('style:wrap="parallel"')
		expect(style(common, parent)).toContain('draw:fill-color="#00ff00"')
		expect(lossy).toEqual([])
	})

	it("draws a canvas's shapes in its own space, counting a background it does not draw", async () => {
		const canvas =
			'<wpc:wpc xmlns:wpc="http://schemas.microsoft.com/office/word/2010/wordprocessingCanvas"><wpc:bg><a:solidFill><a:srgbClr val="FFFF00"/></a:solidFill></wpc:bg><wpc:whole><a:ln><a:noFill/></a:ln></wpc:whole>' +
			wsp(box(900_000, 0, 900_000, 900_000), '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', "", "Member") +
			"</wpc:wpc>"
		const { content, lossy } = await converted(`<w:p>${inline(CANVAS_URI, canvas, 1_800_000, 900_000)}</w:p>`)
		const drawn = /<draw:g draw:style-name="[^"]+" text:anchor-type="as-char">(.*?)<\/draw:g>/u.exec(content)?.[1] ?? ""

		expect(drawn).toMatch(/<draw:custom-shape [^>]*svg:x="2.5cm"[^>]*>.*Member/u)
		expect(lossy).toEqual([{ kind: "drawing", count: 1 }])
	})

	it("draws a group's picture turned and mirrored, counting its crop and a shape's picture fill", async () => {
		const picture =
			'<pic:pic><pic:nvPicPr><pic:cNvPr id="2" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/><a:srcRect l="10000"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>' +
			'<pic:spPr><a:xfrm rot="5400000" flipH="1"><a:off x="0" y="0"/><a:ext cx="900000" cy="450000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>'
		const group =
			'<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1800000" cy="900000"/><a:chOff x="0" y="0"/><a:chExt cx="1800000" cy="900000"/></a:xfrm></wpg:grpSpPr>' +
			picture +
			wsp(
				box(900_000, 0, 900_000, 900_000),
				'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>',
				'<a:blipFill><a:blip r:embed="rIdImg"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>'
			) +
			"</wpg:wgp>"
		const { content, files, lossy } = await converted(
			`<w:p>${inline(GROUP_URI, group, 1_800_000, 900_000)}</w:p>`,
			[{ id: "rIdImg", type: "image", target: "media/image1.png" }],
			[{ name: "word/media/image1.png", data: PNG }]
		)
		const frame = /<draw:frame draw:style-name="([^"]+)"([^>]*)><draw:image xlink:href="([^"]+)"/u.exec(content)

		expect(style(content, frame?.[1] ?? "")).toContain('style:mirror="horizontal"')
		expect(frame?.[2]).toContain('draw:transform="rotate (')
		expect(frame?.[2]).not.toContain("svg:x=")
		expect(files.has(frame?.[3] ?? "")).toBe(true)
		// The crop and the picture fill.
		expect(lossy).toEqual([{ kind: "drawing", count: 2 }])
	})

	it("counts nothing for a group's picture with an empty or zero crop", async () => {
		for (const crop of ["<a:srcRect/>", '<a:srcRect l="0" t="0" r="0" b="0"/>']) {
			const group =
				'<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="900000" cy="450000"/><a:chOff x="0" y="0"/><a:chExt cx="900000" cy="450000"/></a:xfrm></wpg:grpSpPr>' +
				`<pic:pic><pic:nvPicPr><pic:cNvPr id="2" name="p.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdImg"/>${crop}<a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
				'<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="900000" cy="450000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic>' +
				"</wpg:wgp>"
			const { content, lossy } = await converted(
				`<w:p>${inline(GROUP_URI, group, 900_000, 450_000)}</w:p>`,
				[{ id: "rIdImg", type: "image", target: "media/image1.png" }],
				[{ name: "word/media/image1.png", data: PNG }]
			)

			expect(content).toContain("<draw:image ")
			expect(lossy).toEqual([])
		}
	})

	it("writes a table a shape holds as its paragraphs, its notes numbered once", async () => {
		const note = (id: number): string => `<w:r><w:footnoteReference w:id="${String(id)}"/></w:r>`
		const table = `<w:tbl><w:tblGrid><w:gridCol w:w="2000"/></w:tblGrid><w:tr><w:tc><w:p><w:r><w:t>Cell</w:t></w:r>${note(1)}</w:p></w:tc></w:tr></w:tbl>`
		const shape = `<wps:wsp><wps:cNvSpPr/><wps:spPr>${box(0, 0, 1_800_000, 900_000)}<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom></wps:spPr><wps:txbx><w:txbxContent>${table}${p("Under")}</w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`
		const footnote = (id: number, text: string): string =>
			`<w:footnote w:id="${String(id)}"><w:p><w:r><w:footnoteRef/></w:r><w:r><w:t>${text}</w:t></w:r></w:p></w:footnote>`
		const { content, lossy } = await converted(
			`<w:p>${inline(SHAPE_URI, shape, 1_800_000, 900_000)}</w:p><w:p><w:r><w:t>Later</w:t></w:r>${note(2)}</w:p>`,
			[],
			[],
			{ footnotes: `${footnote(1, "First note")}${footnote(2, "Second note")}` }
		)
		const notes = [...content.matchAll(/<text:note [^>]*text:id="([^"]+)"/gu)].map(([, id]) => id)

		expect(content).toMatch(/<draw:custom-shape [^>]*>.*Cell.*Under.*<\/draw:custom-shape>/u)
		expect(content).not.toContain("<table:table")
		expect(content).not.toContain("text:note-ref")
		expect(content).toContain("Second note")
		expect(content.split("First note")).toHaveLength(2)
		expect(notes).toEqual(["filen-footnote-1", "filen-footnote-2"])
		expect(lossy).toContainEqual({ kind: "drawing", count: 1 })
	})

	it("names the shapes' common styles apart from the document's own", async () => {
		const shape = wsp(
			box(0, 0, 900_000, 900_000),
			'<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>',
			'<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>',
			"Text"
		).replace("<wps:bodyPr", `${STYLE}<wps:bodyPr`)
		const own = (type: string, id: string): string =>
			`<w:style w:type="${type}" w:styleId="${id}"><w:name w:val="${id}"/>${type === "character" ? "<w:rPr><w:b/></w:rPr>" : '<w:pPr><w:jc w:val="center"/></w:pPr>'}</w:style>`
		const { styles, lossy } = await converted(
			`<w:p><w:pPr><w:pStyle w:val="ShapeP1"/></w:pPr>${inline(SHAPE_URI, shape, 900_000, 900_000)}<w:r><w:rPr><w:rStyle w:val="ShapeT1"/></w:rPr><w:t>Run</w:t></w:r></w:p>`,
			[{ id: "rIdStyles", type: "styles", target: "styles.xml" }],
			[
				{
					name: "word/styles.xml",
					contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml",
					data: `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${own("paragraph", "ShapeP1")}${own("character", "ShapeT1")}${own("paragraph", "Shape1")}</w:styles>`
				}
			]
		)
		const common = /<office:styles>(.*?)<\/office:styles>/u.exec(styles)?.[1] ?? ""
		const names = [...common.matchAll(/<style:style style:name="([^"]+)"[^>]* style:family="([^"]+)"/gu)].map(
			([, name, family]) => `${family ?? ""}:${name ?? ""}`
		)

		expect(names).toContain("paragraph:ShapeP1_2")
		expect(names).toContain("text:ShapeT1_2")
		expect(names).toContain("paragraph:Shape1_2")
		expect(names).toContain("graphic:Shape1")
		expect(new Set(names).size).toBe(names.length)
		expect(lossy).toEqual([])
	})

	it("draws a canvas its markup compatibility names wpc", async () => {
		const canvas =
			`<wpc:wpc xmlns:wpc="${CANVAS_URI}"><wpc:bg/><wpc:whole/>` +
			wsp(box(0, 0, 900_000, 900_000), '<a:prstGeom prst="ellipse"><a:avLst/></a:prstGeom>', "", "Member") +
			"</wpc:wpc>"
		const { content, lossy } = await converted(
			`<w:p><w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice Requires="wpc">${/<w:drawing>.*<\/w:drawing>/u.exec(inline(CANVAS_URI, canvas, 1_800_000, 900_000))?.[0] ?? ""}</mc:Choice>` +
				`<mc:Fallback><w:pict><v:group><v:shape><v:textbox><w:txbxContent>${p("Member")}</w:txbxContent></v:textbox></v:shape></v:group></w:pict></mc:Fallback></mc:AlternateContent></w:r></w:p>`
		)

		expect(content).toMatch(/<draw:g [^>]*>.*<draw:custom-shape [^>]*>.*Member.*<\/draw:g>/u)
		expect(content.split("Member")).toHaveLength(2)
		expect(lossy).toEqual([])
	})

	it("writes a text box with its fill and line, its own over its style's, and its style's text colour", async () => {
		const textBox = (rest: string, shapeStyle: string, content: string): string =>
			`<w:p>${inline(
				SHAPE_URI,
				wsp(box(0, 0, 1_800_000, 900_000), '<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>', rest, "TEXT")
					.replace(p("TEXT"), content)
					.replace("<wps:bodyPr", `${shapeStyle}<wps:bodyPr`),
				1_800_000,
				900_000
			)}</w:p>`
		const refs = (line: number, fill: number): string =>
			`<wps:style><a:lnRef idx="${String(line)}"><a:prstClr val="red"/></a:lnRef><a:fillRef idx="${String(fill)}"><a:srgbClr val="4472C4"/></a:fillRef><a:effectRef idx="0"><a:srgbClr val="000000"/></a:effectRef><a:fontRef idx="minor"><a:prstClr val="white"/></a:fontRef></wps:style>`
		const solid = (color: string): string => `<a:solidFill><a:prstClr val="${color}"/></a:solidFill>`
		const cases: readonly (readonly [string, string, string | undefined, string, number])[] = [
			[`${solid("white")}<a:ln w="6350">${solid("black")}</a:ln>`, "", "#ffffff", "0.5pt solid #000000", 0],
			['<a:ln w="9525"/>', refs(1, 1), "#4472c4", "0.75pt solid #ff0000", 0],
			["", refs(0, 0), undefined, "none", 0],
			['<a:noFill/><a:ln w="25400"/>', refs(1, 1), undefined, "2pt solid #ff0000", 0],
			["<a:ln><a:noFill/></a:ln>", refs(1, 1), "#4472c4", "none", 0],
			[
				`<a:gradFill><a:gsLst><a:gs pos="0"><a:prstClr val="lime"/></a:gs><a:gs pos="100000"><a:prstClr val="blue"/></a:gs></a:gsLst></a:gradFill><a:ln>${solid("black")}<a:prstDash val="dash"/></a:ln>`,
				"",
				"#00ff00",
				"0.75pt solid #000000",
				2
			]
		]

		for (const [rest, shapeStyle, fill, line, lost] of cases) {
			const { content, lossy } = await converted(textBox(rest, shapeStyle, p("Inside")))
			const own = style(content, /<draw:frame draw:style-name="([^"]+)"[^>]*><draw:text-box>/u.exec(content)?.[1] ?? "")

			expect(own).toContain(fill === undefined ? 'draw:fill="none"' : `draw:fill="solid" draw:fill-color="${fill}"`)
			expect(own).toContain(`fo:border="${line}"`)
			expect(lossy).toEqual(lost === 0 ? [] : [{ kind: "drawing", count: lost }])
		}

		// The style's text colour, for the text that states none: the same runs outside the box have none.
		const runs =
			'<w:p><w:r><w:t>plain</w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>bold</w:t></w:r><w:r><w:rPr><w:b/><w:color w:val="00FF00"/></w:rPr><w:t>green</w:t></w:r></w:p>'
		const { content } = await converted(`${runs}${textBox("", refs(1, 1), runs)}${runs}`)
		const colours = ["plain", "bold", "green"].map(text =>
			[...content.matchAll(new RegExp(`<text:(?:span|p)(?: text:style-name="([^"]*)")?>(?:<text:span>)?${text}<`, "gu"))].map(
				match =>
					new RegExp(`style:name="${match[1] ?? "none"}"[^>]*><style:text-properties [^>]*fo:color="([^"]*)"`, "u").exec(
						content
					)?.[1]
			)
		)

		expect(colours).toEqual([
			[undefined, "#ffffff", undefined],
			[undefined, "#ffffff", undefined],
			["#00ff00", "#00ff00", "#00ff00"]
		])
	})

	it("takes a text box's fill, line and text colour from the theme", async () => {
		const textBox = wsp(
			box(0, 0, 1_800_000, 900_000),
			'<a:prstGeom prst="rect"><a:avLst/></a:prstGeom>',
			'<a:solidFill><a:schemeClr val="accent1"><a:alpha val="50000"/></a:schemeClr></a:solidFill>',
			"Inside"
		).replace("<wps:bodyPr", `${STYLE.replace('lnRef idx="2"', 'lnRef idx="1"')}<wps:bodyPr`)
		const { content, lossy } = await converted(`<w:p>${inline(SHAPE_URI, textBox, 1_800_000, 900_000)}</w:p>`)
		const own = style(content, /<draw:frame draw:style-name="([^"]+)"[^>]*><draw:text-box>/u.exec(content)?.[1] ?? "")
		const text = /style-name="([^"]*)">(?:<text:span>)?Inside</u.exec(content)?.[1] ?? "none"

		expect(own).toContain('draw:fill="solid" draw:fill-color="#4472c4" draw:opacity="50%"')
		expect(own).toMatch(/fo:border="0.5pt solid #(?!4472c4)[0-9a-f]{6}"/u)
		expect(style(content, text)).toContain('fo:color="#ffffff"')
		expect(lossy).toEqual([])
	})
})
