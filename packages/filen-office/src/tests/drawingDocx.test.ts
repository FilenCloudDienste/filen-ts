import { describe, expect, it } from "vitest"
import { DocxDrawings } from "../core/docx/drawing"
import { Item } from "../core/docx/index"
import { ItemFloat, ItemInt, ItemKind, rgba, rgbaHex } from "../core/drawingml/displayList"
import { buildDocx, modelOf } from "./docxSynthetic"
import { editedLayout } from "./pagedFixtures"

const THEME = `<?xml version="1.0" encoding="UTF-8"?><a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="T"><a:themeElements>
	<a:clrScheme name="c"><a:dk1><a:srgbClr val="111111"/></a:dk1><a:lt1><a:srgbClr val="FEFEFE"/></a:lt1><a:dk2><a:srgbClr val="222222"/></a:dk2><a:lt2><a:srgbClr val="EEEEEE"/></a:lt2>
		<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2><a:accent3><a:srgbClr val="A5A5A5"/></a:accent3><a:accent4><a:srgbClr val="FFC000"/></a:accent4>
		<a:accent5><a:srgbClr val="5B9BD5"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme>
	<a:fontScheme name="f"><a:majorFont><a:latin typeface="Calibri Light"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
	<a:fmtScheme name="m"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst>
	<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme>
</a:themeElements></a:theme>`

const CHART = `<?xml version="1.0" encoding="UTF-8"?><c:chartSpace xmlns:c="http://schemas.openxmlformats.org/drawingml/2006/chart" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
	<c:chart><c:plotArea><c:barChart><c:barDir val="col"/><c:grouping val="clustered"/>
		<c:ser><c:idx val="0"/><c:order val="0"/><c:tx><c:v>Sales</c:v></c:tx>
			<c:cat><c:strRef><c:strCache><c:ptCount val="2"/><c:pt idx="0"><c:v>A</c:v></c:pt><c:pt idx="1"><c:v>B</c:v></c:pt></c:strCache></c:strRef></c:cat>
			<c:val><c:numRef><c:numCache><c:ptCount val="2"/><c:pt idx="0"><c:v>3</c:v></c:pt><c:pt idx="1"><c:v>5</c:v></c:pt></c:numCache></c:numRef></c:val></c:ser>
		<c:axId val="1"/><c:axId val="2"/></c:barChart>
		<c:catAx><c:axId val="1"/><c:axPos val="b"/><c:crossAx val="2"/></c:catAx><c:valAx><c:axId val="2"/><c:axPos val="l"/><c:crossAx val="1"/></c:valAx>
	</c:plotArea></c:chart></c:chartSpace>`

function inline(graphicUri: string, graphic: string, cx: number = 952500, cy: number = 476250): string {
	return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="1" name="d"/><a:graphic><a:graphicData uri="${graphicUri}">${graphic}</a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
}

const PICTURE = "http://schemas.openxmlformats.org/drawingml/2006/picture"
const SHAPE = "http://schemas.microsoft.com/office/word/2010/wordprocessingShape"
const CHART_URI = "http://schemas.openxmlformats.org/drawingml/2006/chart"

function pic(embed: string): string {
	return `<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip ${embed}/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic>`
}

describe("docx drawing bridge", () => {
	it("draws an unnamed chart series in the texts the host opened the document with", async () => {
		const unnamed = CHART.replace("<c:tx><c:v>Sales</c:v></c:tx>", "").replace(
			"</c:plotArea>",
			'</c:plotArea><c:legend><c:legendPos val="r"/></c:legend>'
		)
		const model = await modelOf({
			body: `<w:p>${inline(CHART_URI, '<c:chart r:id="rId12"/>', 3048000, 1905000)}</w:p>`,
			relationships: [{ id: "rId12", type: "chart", target: "charts/chart1.xml" }],
			parts: [
				{
					name: "word/charts/chart1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
					data: unnamed
				}
			]
		})
		const shown = async (bridge: DocxDrawings): Promise<string> => {
			const info = model.drawings[0]
			const result = info === undefined ? undefined : await bridge.drawing(info)

			if (result?.kind !== "drawing") throw new Error("the chart converts")

			return JSON.stringify(result.list.texts)
		}

		expect(await shown(await DocxDrawings.open(model))).toContain("Series1")

		const german = await shown(
			await DocxDrawings.open(model, {
				chartText: { series: "Datenreihe{n}", chartTitle: "Diagrammtitel", axisTitle: "Achsentitel" }
			})
		)

		expect(german).toContain("Datenreihe1")
		expect(german).not.toContain("Series1")
	})

	it("converts pictures, shapes with text boxes, charts, VML and equations of a document", async () => {
		const model = await modelOf({
			body:
				`<w:p>${inline(PICTURE, pic('r:embed="rId10"'))}${inline(PICTURE, pic('r:link="rId11"'))}</w:p>` +
				`<w:p>${inline(
					SHAPE,
					`<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></wps:spPr>
						<wps:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="1"><a:schemeClr val="accent2"/></a:fillRef><a:effectRef idx="0"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"/></wps:style>
						<wps:txbx><w:txbxContent><w:p><w:r><w:t>Inside</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>`
				)}</w:p>` +
				`<w:p>${inline(CHART_URI, '<c:chart r:id="rId12"/>', 3048000, 1905000)}</w:p>` +
				'<w:p><w:r><w:pict><v:rect style="width:100pt;height:50pt" fillcolor="#00ff00"/></w:pict></w:r></w:p>' +
				"<w:p><m:oMath><m:r><m:t>x</m:t></m:r></m:oMath></w:p>",
			relationships: [
				{ id: "rId10", type: "image", target: "media/image1.png" },
				{ id: "rId11", type: "image", target: "https://example.invalid/a.png", external: true },
				{ id: "rId12", type: "chart", target: "charts/chart1.xml" },
				{ id: "rId13", type: "theme", target: "theme/theme1.xml" }
			],
			parts: [
				{ name: "word/media/image1.png", data: new Uint8Array([137, 80, 78, 71]) },
				{ name: "word/theme/theme1.xml", contentType: "application/vnd.openxmlformats-officedocument.theme+xml", data: THEME },
				{
					name: "word/charts/chart1.xml",
					contentType: "application/vnd.openxmlformats-officedocument.drawingml.chart+xml",
					data: CHART
				}
			]
		})
		const bridge = await DocxDrawings.open(model)

		expect(model.drawings).toHaveLength(4)

		const [internal, external, shape, chart] = await Promise.all(model.drawings.map(info => bridge.drawing(info)))

		if (internal?.kind !== "drawing" || external?.kind !== "drawing" || shape?.kind !== "drawing" || chart?.kind !== "drawing") {
			throw new Error("every drawing converts")
		}

		expect(internal.list.images[0]?.partName).toBe("word/media/image1.png")
		expect(internal.list.images[0]?.format).toBe("png")
		expect(external.list.images[0]?.handling).toBe("placeholder")

		// The style's fill reference resolves to accent2 through the theme part, the text box to its story.
		const path = shape.list.itemInt(0, ItemInt.FILL)

		expect(shape.list.paints[path]).toEqual({ kind: "solid", color: rgba("ED7D31") })

		const story = model.stories.find(candidate => candidate.kind === "textbox")

		expect(shape.textboxes).toEqual([story?.index])

		const text = shape.list.texts[0]

		expect(text?.kind === "story" ? text.story : -2).toBe(story?.index)
		expect(chart.list.itemCount).toBeGreaterThan(0)

		const vmlInfo = model.vml[0]

		if (vmlInfo === undefined) throw new Error("the w:pict is read")

		const vml = bridge.vml(vmlInfo)

		expect(vml.kind).toBe("drawing")

		if (vml.kind === "drawing") {
			const fill = vml.list.paints[vml.list.itemInt(0, ItemInt.FILL)]

			expect(vml.list.kind(0)).toBe(ItemKind.PATH)
			expect(fill?.kind === "solid" ? rgbaHex(fill.color) : "").toBe("00FF00")
		}

		const body = model.body
		const part = body === undefined ? undefined : model.partOf(body)
		let mathItem = -1

		for (let item = 0; part !== undefined && item < part.count; item++) if (part.kinds[item] === Item.Math) mathItem = item

		const tree = part === undefined ? undefined : bridge.math(part.index, part.nodes[mathItem] ?? -1)

		expect(tree?.tag).toBe("math")
	})

	it("draws a picture style's shadow, glow, soft edge and reflection unless the host turns effects off", async () => {
		const effects =
			'<a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow><a:outerShdw blurRad="50800" dist="38100" dir="2700000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw><a:reflection blurRad="6350" stA="50000" endA="300" endPos="55000" dist="12700" dir="5400000"/><a:softEdge rad="31750"/></a:effectLst>'
		const model = await modelOf({
			body:
				`<w:p>${inline(PICTURE, pic('r:embed="rId10"').replace("</pic:spPr>", `${effects}</pic:spPr>`))}</w:p>` +
				`<w:p>${inline(PICTURE, pic('r:embed="rId10"'))}</w:p>`,
			relationships: [{ id: "rId10", type: "image", target: "media/image1.png" }],
			parts: [{ name: "word/media/image1.png", data: new Uint8Array([137, 80, 78, 71]) }]
		})
		const [styled, plain] = model.drawings

		if (styled === undefined || plain === undefined) throw new Error("both pictures are read")

		const result = await (await DocxDrawings.open(model)).drawing(styled)

		if (result.kind !== "drawing") throw new Error("the picture converts")

		// The list carries the outer shadow; the rest is drawn around the drawing.
		expect(result.list.shadows).toHaveLength(1)
		expect(result.effects?.map(effect => effect.kind)).toEqual(["glow", "reflection", "softEdge"])
		expect(result.effects?.[0]).toMatchObject({ kind: "glow", color: rgba("FF0000") })

		const none = await (await DocxDrawings.open(model)).drawing(plain)

		expect(none.kind === "drawing" ? none.effects : "placeholder").toBeUndefined()

		const off = await (await DocxDrawings.open(model, { effects: false })).drawing(styled)

		if (off.kind !== "drawing") throw new Error("the picture converts")

		expect(off.list.shadows).toHaveLength(0)
		expect(off.effects).toBeUndefined()
	})

	it("draws the first outer shadow around a shape whose list carries none (no fill, no line)", async () => {
		const shadow = '<a:effectLst><a:outerShdw blurRad="0" dist="38100" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>'
		const shape = (fill: string): string =>
			inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingShape",
				`<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/>${fill}${shadow}</wps:spPr><wps:bodyPr/></wps:wsp>`
			)
		const model = await modelOf({
			body:
				`<w:p>${shape("<a:noFill/><a:ln><a:noFill/></a:ln>")}</w:p>` +
				`<w:p>${shape('<a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>')}</w:p>`
		})
		const [bare, filled] = model.drawings

		if (bare === undefined || filled === undefined) throw new Error("both shapes are read")

		const drawings = await DocxDrawings.open(model)
		const uncarried = await drawings.drawing(bare)
		const carried = await drawings.drawing(filled)

		if (uncarried.kind !== "drawing" || carried.kind !== "drawing") throw new Error("the shapes convert")

		expect(uncarried.effects?.map(effect => effect.kind)).toEqual(["outerShadow"])
		expect(carried.effects).toBeUndefined()
	})

	it("draws every effect of a group around it", async () => {
		const model = await modelOf({
			body: `<w:p>${inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
				`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm><a:effectLst><a:outerShdw blurRad="0" dist="38100" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst></wpg:grpSpPr>
					<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp></wpg:wgp>`
			)}</w:p>`
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the group is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the group converts")

		expect(result.effects).toEqual([{ kind: "outerShadow", color: rgba("000000"), blur: 0, dx: 4, dy: 0, sx: 1, sy: 1 }])
	})

	it("draws a picture's shadow that only its theme effect style gives around it", async () => {
		const theme = THEME.replace(
			"<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst>",
			'<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst><a:outerShdw blurRad="0" dist="38100" dir="0"><a:schemeClr val="phClr"/></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>'
		)
		const styled = pic('r:embed="rId10"').replace(
			"</pic:spPr>",
			'</pic:spPr><pic:style><a:lnRef idx="0"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="0"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="2"><a:srgbClr val="0000FF"/></a:effectRef><a:fontRef idx="minor"/></pic:style>'
		)
		const model = await modelOf({
			body: `<w:p>${inline(PICTURE, styled)}</w:p>`,
			relationships: [
				{ id: "rId10", type: "image", target: "media/image1.png" },
				{ id: "rId13", type: "theme", target: "theme/theme1.xml" }
			],
			parts: [
				{ name: "word/media/image1.png", data: new Uint8Array([137, 80, 78, 71]) },
				{ name: "word/theme/theme1.xml", contentType: "application/vnd.openxmlformats-officedocument.theme+xml", data: theme }
			]
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the picture is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the picture converts")

		// The list draws no style shadow for a picture, so it is drawn around the drawing in the reference's colour.
		expect(result.list.shadows).toHaveLength(0)
		expect(result.effects).toEqual([{ kind: "outerShadow", color: rgba("0000FF"), blur: 0, dx: 4, dy: 0, sx: 1, sy: 1 }])
	})

	it("draws a locked canvas's effects around it", async () => {
		const LC = "http://schemas.openxmlformats.org/drawingml/2006/lockedCanvas"
		const model = await modelOf({
			body: `<w:p>${inline(
				LC,
				`<lc:lockedCanvas xmlns:lc="${LC}"><a:nvGrpSpPr><a:cNvPr id="1" name="c"/><a:cNvGrpSpPr/></a:nvGrpSpPr><a:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm><a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow></a:effectLst></a:grpSpPr>
					<a:sp><a:nvSpPr><a:cNvPr id="2" name="s"/><a:cNvSpPr/></a:nvSpPr><a:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:spPr></a:sp></lc:lockedCanvas>`
			)}</w:p>`
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the canvas is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the canvas converts")

		expect(result.effects?.map(effect => effect.kind)).toEqual(["glow"])
	})

	it("carries the effects of grouped shapes in the list, around each one's items", async () => {
		const member = (effects: string, x: number = 0): string =>
			`<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="${String(x)}" y="0"/><a:ext cx="476250" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>${effects}</wps:spPr><wps:bodyPr/></wps:wsp>`
		const group = (members: string, effects: string = ""): string =>
			`<wpg:grpSp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm>${effects}</wpg:grpSpPr>${members}</wpg:grpSp>`
		const wgp = (body: string): string =>
			inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
				`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm></wpg:grpSpPr>${body}</wpg:wgp>`
			)
		const glow = '<a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow><a:softEdge rad="31750"/></a:effectLst>'
		const shadow = '<a:effectLst><a:outerShdw dist="9525" dir="0"><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>'
		const model = await modelOf({
			body:
				`<w:p>${wgp(member(glow) + member("", 476250))}</w:p>` +
				`<w:p>${wgp(member(""))}</w:p>` +
				`<w:p>${wgp(group(member(shadow) + member(glow, 476250), '<a:effectLst><a:reflection stA="50000" endPos="50000" dist="0"/></a:effectLst>'))}</w:p>`
		})
		const [lossy, plain, nested] = model.drawings

		if (lossy === undefined || plain === undefined || nested === undefined) throw new Error("the groups are read")

		const drawings = await DocxDrawings.open(model)
		const result = await drawings.drawing(lossy)
		const none = await drawings.drawing(plain)
		const inner = await drawings.drawing(nested)

		if (result.kind !== "drawing" || none.kind !== "drawing" || inner.kind !== "drawing") throw new Error("the groups convert")

		expect(result.effects).toBeUndefined()
		expect(result.lostEffects).toBeUndefined()

		const list = result.list

		expect(list.elementEffects).toEqual([
			{
				effects: [
					{ kind: "glow", color: rgba("FF0000"), radius: 6.666666666666667 },
					{ kind: "softEdge", radius: 3.3333333333333335 }
				],
				parent: -1,
				x: 0,
				y: 0,
				width: 50,
				height: 50
			}
		])
		// The first member's items, not the second's.
		expect([0, 1].map(item => list.itemEffect(item))).toEqual([0, -1])
		expect(none.list.itemEffects).toBeNull()

		// A nested group's effects hold its members' own: the shadowed member's shadow stays on its item.
		expect(inner.list.elementEffects.map(entry => [entry.effects.map(effect => effect.kind), entry.parent])).toEqual([
			[["reflection"], -1],
			[["glow", "softEdge"], 0]
		])
		expect([0, 1].map(item => inner.list.itemEffect(item))).toEqual([0, 1])
		expect(inner.list.itemInt(0, ItemInt.SHADOW)).toBeGreaterThanOrEqual(0)

		const off = await (await DocxDrawings.open(model, { effects: false })).drawing(lossy)

		expect(off.kind === "drawing" ? [off.lostEffects, off.list.itemEffects] : "placeholder").toEqual([undefined, null])
	})

	it("counts a grouped shape's effect DAG as drawn nowhere", async () => {
		const model = await modelOf({
			body: `<w:p>${inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
				'<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm></wpg:grpSpPr>' +
					'<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill><a:effectDag/></wps:spPr><wps:bodyPr/></wps:wsp></wpg:wgp>'
			)}</w:p>`
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the group is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		expect(result.kind === "drawing" ? result.lostEffects : "placeholder").toBe(1)
	})

	it("draws a group of lines without height in its frame", async () => {
		const line = (x: number): string =>
			`<wps:wsp><wps:cNvCnPr/><wps:spPr><a:xfrm><a:off x="${String(x)}" y="3780000"/><a:ext cx="381000" cy="0"/></a:xfrm><a:prstGeom prst="line"/><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></wps:spPr><wps:bodyPr/></wps:wsp>`
		const model = await modelOf({
			body: `<w:p>${inline(
				"http://schemas.microsoft.com/office/word/2010/wordprocessingGroup",
				`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="0"/><a:chOff x="4286250" y="3780000"/><a:chExt cx="952500" cy="0"/></a:xfrm></wpg:grpSpPr>${line(4286250)}${line(4857750)}</wpg:wgp>`,
				952500,
				0
			)}</w:p>`
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the group is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the group converts")

		const { list } = result

		expect(
			Array.from({ length: list.itemCount }, (_, item) =>
				[ItemFloat.E, ItemFloat.F].map(field => Math.round(list.itemFloat(item, field)))
			)
		).toEqual([
			[0, 0],
			[60, 0]
		])
	})

	it("reads the effects of the graphic's first element only", async () => {
		const shape =
			'<wps:wsp><wps:cNvSpPr/><wps:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/><a:effectLst><a:glow rad="63500"><a:srgbClr val="FF0000"/></a:glow></a:effectLst></wps:spPr><wps:bodyPr/></wps:wsp>'
		const model = await modelOf({ body: `<w:p>${inline(SHAPE, shape.repeat(200))}</w:p>` })
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the shape is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the shape converts")

		expect(result.effects?.map(effect => effect.kind)).toEqual(["glow"])
	})

	it("draws placeholders for missing parts", async () => {
		const model = await modelOf({
			body: `<w:p>${inline(CHART_URI, '<c:chart r:id="rId12"/>')}</w:p>`,
			relationships: [{ id: "rId12", type: "chart", target: "charts/missing.xml" }]
		})
		const bridge = await DocxDrawings.open(model)
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the drawing is read")

		const result = await bridge.drawing(info)

		expect(result).toEqual({ kind: "placeholder", reason: "missing" })
	})

	it("turns unexpected failures into placeholders", async () => {
		const model = await modelOf({
			body: `<w:p>${inline(SHAPE, '<wps:wsp><wps:cNvSpPr/><wps:spPr><a:prstGeom prst="rect"/><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp>')}</w:p><w:p><w:r><w:pict><v:rect style="width:10pt;height:10pt" fillcolor="accent1"/></w:pict></w:r></w:p>`
		})
		const failing = new DocxDrawings(model, {
			scheme: () => {
				throw new RangeError("boom")
			},
			majorFont: { latin: "", eastAsia: "", complex: "" },
			minorFont: { latin: "", eastAsia: "", complex: "" },
			formats: undefined
		})
		const info = model.drawings[0]

		if (info === undefined) throw new Error("the drawing is read")

		expect(await failing.drawing(info)).toEqual({ kind: "placeholder", reason: "failed" })
	})
})

const CHARTEX_NS = "http://schemas.microsoft.com/office/drawing/2014/chartex"
const CHARTEX_CX1 = "http://schemas.microsoft.com/office/drawing/2015/9/8/chartex"
const CHARTEX_TYPE = "http://schemas.microsoft.com/office/2014/relationships/chartEx"

function chartexPart(layout: string): string {
	const values = [10, -4, 6]
	const points = (items: readonly (string | number)[]): string =>
		items.map((value, index) => `<cx:pt idx="${index}">${value}</cx:pt>`).join("")

	return `<?xml version="1.0" encoding="UTF-8"?><cx:chartSpace xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:cx="${CHARTEX_NS}"><cx:chartData><cx:data id="0"><cx:strDim type="cat"><cx:f>S!A1</cx:f><cx:lvl ptCount="3">${points(["Start", "Loss", "Gain"])}</cx:lvl></cx:strDim><cx:numDim type="val"><cx:f>S!B1</cx:f><cx:lvl ptCount="3" formatCode="General">${points(values)}</cx:lvl></cx:numDim></cx:data></cx:chartData><cx:chart><cx:plotArea><cx:plotAreaRegion><cx:series layoutId="${layout}"><cx:tx><cx:txData><cx:f>S!B1</cx:f><cx:v>Flow</cx:v></cx:txData></cx:tx><cx:dataId val="0"/></cx:series></cx:plotAreaRegion><cx:axis id="0"><cx:catScaling gapWidth="0.5"/><cx:tickLabels/></cx:axis><cx:axis id="1"><cx:valScaling/><cx:tickLabels/></cx:axis></cx:plotArea></cx:chart></cx:chartSpace>`
}

// An Office 2016 chart as Word writes it: the cx:chart in an mc:Choice requiring a chartex namespace, a "chart not
// available" text box in the mc:Fallback.
function chartexRun(): string {
	const choice = `<mc:Choice Requires="cx1"><w:drawing><wp:inline><wp:extent cx="3048000" cy="1905000"/><wp:docPr id="1" name="Chart 1"/><a:graphic><a:graphicData uri="${CHARTEX_NS}"><cx:chart xmlns:cx="${CHARTEX_NS}" r:id="rId20"/></a:graphicData></a:graphic></wp:inline></w:drawing></mc:Choice>`
	const fallback = `<mc:Fallback>${inline(
		SHAPE,
		'<wps:wsp><wps:cNvSpPr/><wps:spPr><a:prstGeom prst="rect"/></wps:spPr><wps:txbx><w:txbxContent><w:p><w:r><w:t>This chart isn\'t available in your version of Word.</w:t></w:r></w:p></w:txbxContent></wps:txbx><wps:bodyPr/></wps:wsp>',
		3048000,
		1905000
	).slice("<w:r>".length, -"</w:r>".length)}</mc:Fallback>`

	return `<w:r><mc:AlternateContent xmlns:cx1="${CHARTEX_CX1}">${choice}${fallback}</mc:AlternateContent></w:r>`
}

describe("docx Office 2016 charts", () => {
	const open = (layout: string | undefined) =>
		modelOf({
			body: `<w:p>${chartexRun()}</w:p>`,
			relationships: [{ id: "rId20", type: CHARTEX_TYPE, target: "charts/chartEx1.xml" }],
			parts:
				layout === undefined
					? []
					: [
							{
								name: "word/charts/chartEx1.xml",
								contentType: "application/vnd.ms-office.chartex+xml",
								data: chartexPart(layout)
							}
						]
		})

	it("reads the chartex choice and draws the chart where its part draws", async () => {
		const model = await open("waterfall")
		const info = model.drawings[0]

		expect(model.drawings).toHaveLength(1)
		expect(info?.graphic).toBe("chartEx")
		expect(model.stories.some(story => story.kind === "textbox")).toBe(false)

		if (info === undefined) throw new Error("the chart is read")

		const result = await (await DocxDrawings.open(model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the chart converts")

		expect(result.list.itemCount).toBeGreaterThan(0)
		expect(JSON.stringify(result.list.texts)).toContain("Loss")
	})

	it("keeps drawing the chart after an edit lays its paragraph out again", async () => {
		const edited = await editedLayout(
			buildDocx({
				body: `<w:p><w:r><w:t xml:space="preserve">Before </w:t></w:r>${chartexRun()}</w:p>`,
				relationships: [{ id: "rId20", type: CHARTEX_TYPE, target: "charts/chartEx1.xml" }],
				parts: [
					{
						name: "word/charts/chartEx1.xml",
						contentType: "application/vnd.ms-office.chartex+xml",
						data: chartexPart("waterfall")
					}
				]
			})
		)
		let at = -1

		edited.session.state.doc.descendants((node, pos) => {
			if (at < 0 && node.isText) at = pos

			return at < 0
		})

		await edited.edit(edited.session.state.tr.insertText("typed ", at))

		const extension = edited.edits.extension

		expect([...edited.edits.overlayRecords()].length).toBeGreaterThan(0)
		// The document's drawing and the overlay's, both read from the chartex choice.
		expect(extension.drawings.length).toBeGreaterThan(1)
		expect(extension.drawings.every(drawing => drawing?.graphic === "chartEx")).toBe(true)
		expect(extension.stories.some(story => story?.kind === "textbox")).toBe(false)

		const info = extension.drawings.at(-1)

		if (info === undefined) throw new Error("the chart is read again")

		const result = await (await DocxDrawings.open(edited.edits.model)).drawing(info)

		if (result.kind !== "drawing") throw new Error("the chart converts")

		expect(JSON.stringify(result.list.texts)).toContain("Loss")
	})

	it("keeps Word's fallback where the chart part does not draw or is missing", async () => {
		for (const layout of ["regionMap", undefined]) {
			const model = await open(layout)

			expect(model.drawings.map(drawing => drawing.graphic)).toEqual(["shape"])
			expect(model.stories.some(story => story.kind === "textbox")).toBe(true)
		}
	})
})
