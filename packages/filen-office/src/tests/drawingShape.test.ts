import { describe, expect, it } from "vitest"
import { drawingTheme, type DrawingTheme } from "../core/drawingml/color"
import {
	DrawingList,
	IDENTITY,
	ItemFlag,
	ItemFloat,
	ItemInt,
	ItemKind,
	rgba,
	rgbaAlpha,
	rgbaHex,
	type Paint
} from "../core/drawingml/displayList"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import { drawingDataOf } from "../core/drawingml/data"
import { convertGraphic, type ShapeContext } from "../core/drawingml/shape"
import { convertSmartArt } from "../core/drawingml/smartart"
import { childInParent } from "../core/presentation/groupSpace"
import type { Xfrm } from "../core/presentation/model"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { RecordingCanvas } from "./presentationCanvasRecorder"

const NS = [
	'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
	'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
	'xmlns:wpg="http://schemas.microsoft.com/office/word/2010/wordprocessingGroup"',
	'xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"',
	'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"',
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
	'xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"'
].join(" ")

const EMU = 9525

const THEME = `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="T"><a:themeElements>
	<a:clrScheme name="c"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:srgbClr val="FFFFFF"/></a:lt1>
		<a:accent1><a:srgbClr val="4472C4"/></a:accent1><a:accent2><a:srgbClr val="ED7D31"/></a:accent2></a:clrScheme>
	<a:fontScheme name="f"><a:majorFont><a:latin typeface="Major Face"/><a:ea typeface=""/><a:cs typeface=""/></a:majorFont>
		<a:minorFont><a:latin typeface="Minor Face"/><a:ea typeface=""/><a:cs typeface=""/></a:minorFont></a:fontScheme>
	<a:fmtScheme name="m">
		<a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"><a:tint val="50000"/></a:schemeClr></a:solidFill><a:noFill/></a:fillStyleLst>
		<a:lnStyleLst><a:ln w="6350"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="12700"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:prstDash val="dash"/></a:ln></a:lnStyleLst>
		<a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst><a:outerShdw blurRad="38100" dist="25400" dir="5400000"><a:srgbClr val="000000"><a:alpha val="40000"/></a:srgbClr></a:outerShdw></a:effectLst></a:effectStyle></a:effectStyleLst>
		<a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst>
	</a:fmtScheme></a:themeElements></a:theme>`

function xml(source: string): XmlDocument {
	return parseXml(new TextEncoder().encode(source))
}

function theme(): DrawingTheme {
	const colors: Record<string, string> = {
		accent1: "4472C4",
		accent2: "ED7D31",
		tx1: "000000",
		bg1: "FFFFFF",
		dk1: "000000",
		lt1: "FFFFFF"
	}

	return drawingTheme(xml(THEME), name => colors[name])
}

function context(effects: boolean = false): ShapeContext {
	return {
		list: new DrawingList(),
		theme: theme(),
		images: id =>
			id === "rId5"
				? { partName: "/word/media/image1.png", contentType: "image/png" }
				: id === "rId6"
					? { partName: "/word/media/image2.svg", contentType: "image/svg+xml" }
					: undefined,
		effects,
		story: node => 1000 + node
	}
}

function graphic(
	inner: string,
	width: number = 100 * EMU,
	height: number = 50 * EMU,
	ctx: ShapeContext = context()
): ReturnType<typeof convertGraphic> {
	const document = xml(`<a:graphicData ${NS} uri="x">${inner}</a:graphicData>`)

	return convertGraphic(ctx, document, document.documentElement(), width, height)
}

function items(list: DrawingList, kind: number): number[] {
	const out: number[] = []

	for (let item = 0; item < list.itemCount; item++) if (list.kind(item) === kind) out.push(item)

	return out
}

function paintOf(list: DrawingList, item: number): Paint | undefined {
	return list.paints[list.itemInt(item, ItemInt.FILL)]
}

function wsp(spPr: string, extra: string = ""): string {
	return `<wps:wsp><wps:cNvSpPr/><wps:spPr>${spPr}</wps:spPr>${extra}<wps:bodyPr/></wps:wsp>`
}

const XFRM = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>'

describe("DrawingML shapes", () => {
	it("fills and strokes a preset shape with transforms and alpha", () => {
		const { list } = graphic(
			wsp(
				`<a:xfrm rot="5400000" flipH="1"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom>
				<a:solidFill><a:srgbClr val="FF0000"><a:alpha val="50000"/></a:srgbClr></a:solidFill>
				<a:ln w="12700"><a:solidFill><a:schemeClr val="accent1"/></a:solidFill><a:tailEnd type="triangle"/></a:ln>`
			)
		)
		const paths = items(list, ItemKind.PATH)

		expect(paths).toHaveLength(1)

		const item = paths[0] ?? 0
		const paint = paintOf(list, item)

		expect(paint).toEqual({ kind: "solid", color: rgba("FF0000", 0.5) })
		expect(rgbaAlpha(paint?.kind === "solid" ? paint.color : 0)).toBeCloseTo(0.5, 2)
		expect(list.strokes[list.itemInt(item, ItemInt.STROKE)]?.width).toBeCloseTo(12700 / EMU, 6)
		// Rotated 90 degrees and mirrored: a = cos * -1 = 0, b = sin * -1 = -1.
		expect(list.itemFloat(item, ItemFloat.A)).toBeCloseTo(0, 6)
		expect(list.itemFloat(item, ItemFloat.B)).toBeCloseTo(-1, 6)
		expect(list.itemInt(item, ItemInt.FLAGS) & ItemFlag.EVEN_ODD).toBe(ItemFlag.EVEN_ODD)

		// Rotated about its centre, the 100x50 box spans 25..75 horizontally.
		const box = list.bounds()

		expect(box[0]).toBeCloseTo(25 - 12700 / EMU / 2, 3)
		expect(box[2]).toBeCloseTo(75 + 12700 / EMU / 2, 3)
	})

	it("adds arrowheads to open paths only", () => {
		const { list } = graphic(
			wsp(
				`${XFRM}<a:prstGeom prst="line"/><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="arrow"/><a:tailEnd type="oval" w="lg" len="lg"/></a:ln>`
			)
		)
		const decorations = items(list, ItemKind.PATH).filter(item => (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.DECORATION) !== 0)

		expect(decorations).toHaveLength(2)
		// The open arrow is stroked, the oval filled.
		expect(list.itemInt(decorations[0] ?? 0, ItemInt.FILL)).toBe(-1)
		expect(list.itemInt(decorations[1] ?? 0, ItemInt.FILL)).toBeGreaterThanOrEqual(0)

		const closed = graphic(
			wsp(
				`${XFRM}<a:prstGeom prst="rect"/><a:ln><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:tailEnd type="triangle"/></a:ln>`
			)
		)

		expect(items(closed.list, ItemKind.PATH)).toHaveLength(1)
	})

	it("resolves fill, line and effect references through the theme", () => {
		const style = `<wps:style><a:lnRef idx="2"><a:schemeClr val="accent1"/></a:lnRef><a:fillRef idx="2"><a:schemeClr val="accent2"/></a:fillRef>
			<a:effectRef idx="2"><a:schemeClr val="accent1"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></wps:style>`
		const plain = graphic(wsp(`${XFRM}<a:prstGeom prst="ellipse"/>`, style))
		const item = items(plain.list, ItemKind.PATH)[0] ?? 0
		const paint = paintOf(plain.list, item)
		const stroke = plain.list.strokes[plain.list.itemInt(item, ItemInt.STROKE)]

		// fillStyleLst[1] tints phClr = accent2 toward white.
		expect(paint?.kind).toBe("solid")
		expect(paint?.kind === "solid" ? rgbaHex(paint.color) : "").not.toBe("ED7D31")
		expect(stroke?.width).toBeCloseTo(12700 / EMU, 6)
		expect(stroke?.dash).toBe("dash")
		expect(plain.list.paints[stroke?.paint ?? -1]).toEqual({ kind: "solid", color: rgba("4472C4") })
		// Shadows only when effects are on.
		expect(plain.list.itemInt(item, ItemInt.SHADOW)).toBe(-1)

		const shaded = graphic(wsp(`${XFRM}<a:prstGeom prst="ellipse"/>`, style), 100 * EMU, 50 * EMU, context(true))
		const shadow = shaded.list.shadows[shaded.list.itemInt(items(shaded.list, ItemKind.PATH)[0] ?? 0, ItemInt.SHADOW)]

		expect(shadow?.dy).toBeCloseTo(25400 / EMU, 3)
		expect(rgbaAlpha(shadow?.color ?? 0)).toBeCloseTo(0.4, 2)
	})

	it("reads gradient, pattern and picture fills", () => {
		const gradient = graphic(
			wsp(
				`${XFRM}<a:gradFill><a:gsLst><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs></a:gsLst><a:lin ang="2700000" scaled="1"/></a:gradFill>`
			)
		)
		const linear = paintOf(gradient.list, 0)

		expect(linear?.kind).toBe("linear")

		if (linear?.kind === "linear") {
			expect(linear.angle).toBe(45)
			expect(linear.scaled).toBe(true)
			expect([...linear.stops.offsets]).toEqual([0, 1])
			expect(rgbaHex(linear.stops.colors[0] ?? 0)).toBe("FF0000")
		}

		const radial = graphic(
			wsp(
				`${XFRM}<a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FFFFFF"/></a:gs><a:gs pos="100000"><a:srgbClr val="000000"/></a:gs></a:gsLst><a:path path="circle"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill>`
			)
		)

		expect(paintOf(radial.list, 0)).toMatchObject({
			kind: "path",
			shape: "circle",
			focus: { left: 0.5, top: 0.5, right: 0.5, bottom: 0.5 }
		})

		const pattern = graphic(
			wsp(
				`${XFRM}<a:pattFill prst="dkUpDiag"><a:fgClr><a:srgbClr val="112233"/></a:fgClr><a:bgClr><a:srgbClr val="FFFFFF"/></a:bgClr></a:pattFill>`
			)
		)

		expect(paintOf(pattern.list, 0)).toEqual({
			kind: "pattern",
			pattern: "dkUpDiag",
			foreground: rgba("112233"),
			background: rgba("FFFFFF")
		})

		const tiled = graphic(
			wsp(
				`${XFRM}<a:blipFill><a:blip r:embed="rId5"/><a:tile tx="9525" ty="0" sx="50000" sy="50000" flip="xy" algn="ctr"/></a:blipFill>`
			)
		)
		const tile = paintOf(tiled.list, 0)

		expect(tile).toMatchObject({ kind: "image", tile: { tx: 1, sx: 0.5, flip: "xy", align: "ctr" } })
		expect(tiled.list.images[0]?.partName).toBe("/word/media/image1.png")
	})

	it("places group children through the child coordinate system", () => {
		const { list } = graphic(
			`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/><a:chOff x="0" y="0"/><a:chExt cx="3810000" cy="1905000"/></a:xfrm></wpg:grpSpPr>
				${wsp('<a:xfrm><a:off x="1905000" y="0"/><a:ext cx="1905000" cy="1905000"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>')}
				<wpg:grpSp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:solidFill><a:srgbClr val="0000FF"/></a:solidFill></wpg:grpSpPr>
					${wsp('<a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/></a:xfrm><a:prstGeom prst="rect"/><a:grpFill/>')}
				</wpg:grpSp>
			</wpg:wgp>`,
			200 * EMU,
			100 * EMU
		)
		const paths = items(list, ItemKind.PATH)

		expect(paths).toHaveLength(2)

		// The group's 400x200 child space maps onto the 200x100 frame: the child lands at x 100, 100 px wide.
		const first = list.itemBounds.subarray(0, 4)

		expect([...first].map(value => Math.round(value))).toEqual([100, 0, 200, 100])
		// The nested group's fill reaches the child through a:grpFill.
		expect(paintOf(list, paths[1] ?? 0)).toEqual({ kind: "solid", color: rgba("0000FF") })
	})

	it("scales a member on its side along its group's axes, and a graphic on its side as its own box", () => {
		const boxes = (list: DrawingList): number[][] =>
			items(list, ItemKind.PATH).map(item =>
				[...list.itemBounds.subarray(item * 4, item * 4 + 4)].map(value => Math.round(value) + 0)
			)
		const shape = (rot: number, x: number, y: number, w: number, h: number): string =>
			wsp(
				`<a:xfrm rot="${String(rot * 60_000)}"><a:off x="${String(x * EMU)}" y="${String(y * EMU)}"/><a:ext cx="${String(w * EMU)}" cy="${String(h * EMU)}"/></a:xfrm>` +
					'<a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>'
			)
		// Twice as wide as its child space, as high; on their sides the members are as high as it.
		const group = `<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${String(400 * EMU)}" cy="${String(100 * EMU)}"/><a:chOff x="0" y="0"/><a:chExt cx="${String(200 * EMU)}" cy="${String(100 * EMU)}"/></a:xfrm></wpg:grpSpPr>${shape(90, -30, 30, 100, 40)}${shape(270, 70, 30, 100, 40)}</wpg:wgp>`

		expect(boxes(graphic(group, 400 * EMU, 100 * EMU).list)).toEqual([
			[0, 0, 80, 100],
			[200, 0, 280, 100]
		])
		// The host's extent is the graphic's box before its turn: 200 by 40 about (100, 20).
		expect(boxes(graphic(shape(90, 0, 0, 100, 40), 200 * EMU, 40 * EMU).list)).toEqual([[80, -80, 120, 120]])
	})

	it("places the members of a group without height or width through its child space", () => {
		// [x, y] of each member line's start and end on the page.
		const lines = (list: DrawingList): number[][] =>
			items(list, ItemKind.PATH).map(item => {
				const f = (field: number): number => list.itemFloat(item, field)
				const at = (x: number, y: number): number[] => [
					f(ItemFloat.A) * x + f(ItemFloat.C) * y + f(ItemFloat.E),
					f(ItemFloat.B) * x + f(ItemFloat.D) * y + f(ItemFloat.F)
				]

				return [...at(0, 0), ...at(f(ItemFloat.WIDTH), f(ItemFloat.HEIGHT))].map(value => Math.round(value * 1000) / 1000 + 0)
			})
		const box = (name: string, extent: string, x: number, y: number, w: number, h: number): string =>
			`<a:${name} x="${String(x * EMU)}" y="${String(y * EMU)}"/><a:${extent} cx="${String(w * EMU)}" cy="${String(h * EMU)}"/>`
		const line = (x: number, y: number, w: number, h: number): string =>
			wsp(
				`<a:xfrm>${box("off", "ext", x, y, w, h)}</a:xfrm><a:prstGeom prst="line"/><a:ln w="9525"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln>`
			)
		const group = (tag: string, attributes: string, own: string, child: string, members: string): string =>
			`<wpg:${tag}><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm${attributes}>${own}${child}</a:xfrm></wpg:grpSpPr>${members}</wpg:${tag}>`
		const top = (own: string, child: string, members: string, width: number, height: number): number[][] =>
			lines(graphic(group("wgp", "", own, child, members), width * EMU, height * EMU).list)
		const nested = (attributes: string, own: string, child: string, members: string): number[][] =>
			top(
				box("off", "ext", 0, 0, 400, 400),
				box("chOff", "chExt", 0, 0, 200, 200),
				group("grpSp", attributes, own, child, members),
				400,
				400
			)
		const across = line(100, 100, 80, 0) + line(220, 100, 80, 0)
		const down = line(100, 100, 0, 80) + line(100, 220, 0, 80)

		// The whole graphic, wherever its box lies in the host's space.
		expect(top(box("off", "ext", 100, 100, 200, 0), box("chOff", "chExt", 100, 100, 200, 0), across, 200, 0)).toEqual([
			[0, 0, 80, 0],
			[120, 0, 200, 0]
		])
		expect(top(box("off", "ext", 0, 0, 0, 100), box("chOff", "chExt", 100, 100, 0, 200), down, 0, 100)).toEqual([
			[0, 0, 0, 40],
			[0, 60, 0, 100]
		])
		// In a group that doubles, moved from its child space and scaled along its length: the flat axis keeps the outer
		// group's scale.
		expect(nested("", box("off", "ext", 10, 20, 100, 0), box("chOff", "chExt", 100, 100, 200, 0), across)).toEqual([
			[20, 40, 100, 40],
			[140, 40, 220, 40]
		])
		expect(nested("", box("off", "ext", 10, 20, 0, 100), box("chOff", "chExt", 100, 100, 0, 200), down)).toEqual([
			[20, 40, 20, 120],
			[20, 160, 20, 240]
		])
		// Its turn and flips count too.
		expect(nested(' rot="5400000"', box("off", "ext", 50, 50, 100, 0), box("chOff", "chExt", 100, 100, 200, 0), across)).toEqual([
			[200, 0, 200, 80],
			[200, 120, 200, 200]
		])
		expect(nested(' flipH="1"', box("off", "ext", 10, 20, 100, 0), box("chOff", "chExt", 100, 100, 200, 0), across)).toEqual([
			[220, 40, 140, 40],
			[100, 40, 20, 40]
		])
		// No box at all: the members lie in the outer group's space.
		expect(nested("", box("off", "ext", 0, 0, 0, 0), box("chOff", "chExt", 0, 0, 0, 0), across)).toEqual([
			[200, 200, 360, 200],
			[440, 200, 600, 200]
		])
		expect(top(box("off", "ext", 0, 0, 0, 0), box("chOff", "chExt", 0, 0, 0, 0), across, 200, 0)).toEqual([
			[100, 100, 180, 100],
			[220, 100, 300, 100]
		])
		// A line of its own.
		expect(lines(graphic(line(100, 100, 80, 0), 160 * EMU, 0).list)).toEqual([[0, 0, 160, 0]])
		expect(lines(graphic(line(100, 100, 0, 80), 0, 160 * EMU).list)).toEqual([[0, 0, 0, 160]])
	})

	it("skips hidden shapes", () => {
		const { list } = graphic(
			`<wps:wsp><wps:cNvPr id="1" name="x" hidden="1"/><wps:spPr>${XFRM}<a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></wps:spPr><wps:bodyPr/></wps:wsp>`
		)

		expect(list.itemCount).toBe(0)
	})

	it("emits text box stories and DrawingML text bodies as placeholders", () => {
		const document = xml(
			`<a:graphicData ${NS} uri="x">${wsp(
				`${XFRM}<a:prstGeom prst="rect"/>`,
				"<wps:txbx><w:txbxContent><w:p><w:r><w:t>Hi</w:t></w:r></w:p></w:txbxContent></wps:txbx>"
			).replace("<wps:bodyPr/>", '<wps:bodyPr lIns="0" anchor="ctr" vert="vert270"/>')}</a:graphicData>`
		)
		const result = convertGraphic(context(), document, document.documentElement(), 100 * EMU, 50 * EMU)
		const texts = items(result.list, ItemKind.TEXT)

		expect(texts).toHaveLength(1)
		expect(result.textboxes).toHaveLength(1)

		const text = result.list.texts[result.list.itemInt(texts[0] ?? 0, ItemInt.REF)]

		expect(text?.kind).toBe("story")

		if (text?.kind === "story") {
			expect(text.story).toBe(1000 + (result.textboxes[0] ?? 0))
			expect(text.body.insets.left).toBe(0)
			expect(text.body.anchor).toBe("ctr")
			expect(text.body.vertical).toBe("vert270")
		}
	})

	it("draws a picture with crop, flips and a clipping geometry", () => {
		const { list } = graphic(
			`<pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="p"/><pic:cNvPicPr/></pic:nvPicPr>
				<pic:blipFill><a:blip r:embed="rId5"><a:alphaModFix amt="60000"/><a:grayscl/><a:extLst><a:ext uri="{96DAC541-7B7A-43D3-8B79-37D633B846F1}"><asvg:svgBlip xmlns:asvg="http://schemas.microsoft.com/office/drawing/2016/SVG/main" r:embed="rId6"/></a:ext></a:extLst></a:blip><a:srcRect l="10000" b="-5000"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
				<pic:spPr><a:xfrm flipV="1"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="ellipse"/><a:ln w="19050"><a:solidFill><a:srgbClr val="000000"/></a:solidFill></a:ln></pic:spPr></pic:pic>`
		)
		const images = items(list, ItemKind.IMAGE)

		expect(images).toHaveLength(1)

		const item = images[0] ?? 0
		const image = list.images[list.itemInt(item, ItemInt.REF)]

		expect(image?.partName).toBe("/word/media/image1.png")
		expect(image?.svgPartName).toBe("/word/media/image2.svg")
		expect(image?.handling).toBe("native")
		expect(image?.crop).toEqual({ left: 0.1, top: 0, right: 0, bottom: -0.05 })
		expect(image?.alpha).toBeCloseTo(0.6, 6)
		expect(image?.grayscale).toBe(true)
		// The ellipse clips the image; flipV mirrors it.
		expect(list.itemInt(item, ItemInt.COMMAND_COUNT)).toBeGreaterThan(0)
		expect(list.itemFloat(item, ItemFloat.D)).toBeCloseTo(-1, 6)
		// The outline follows the picture.
		expect(items(list, ItemKind.PATH)).toHaveLength(1)
	})

	it("draws external pictures as placeholders", () => {
		const { list } = graphic(`<pic:pic><pic:blipFill><a:blip r:link="rId9"/></pic:blipFill><pic:spPr>${XFRM}</pic:spPr></pic:pic>`)

		expect(list.images[0]?.handling).toBe("placeholder")
		expect(list.images[0]?.partName).toBeUndefined()
	})

	it("survives malformed values", () => {
		const { list } = graphic(
			wsp(
				'<a:xfrm rot="abc"><a:off x="1in" y="x"/><a:ext cx="-5" cy="2.5cm"/></a:xfrm><a:prstGeom prst="nope"/><a:solidFill><a:srgbClr val="ZZZ"/></a:solidFill>'
			)
		)

		expect(list.itemCount).toBe(0)
	})
})

describe("hostile DrawingML", () => {
	it("cuts group nesting past the depth limit instead of overflowing the stack", () => {
		const depth = 20000
		const open =
			'<wpg:grpSp><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="100" cy="100"/><a:chOff x="0" y="0"/><a:chExt cx="100" cy="100"/></a:xfrm></wpg:grpSpPr>'
		const result = graphic(
			`<wpg:wgp><wpg:grpSpPr/>${open.repeat(depth)}${wsp(`${XFRM}<a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>`)}${"</wpg:grpSp>".repeat(depth)}</wpg:wgp>`
		)

		expect(result.unsupported).toBe(1)
		expect(result.list.itemCount).toBe(0)
	})

	it("clamps coordinates beyond ST_Coordinate and the float range", () => {
		const { list } = graphic(
			`<wpg:wgp><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="952500"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="952500"/></a:xfrm></wpg:grpSpPr>
				${wsp('<a:xfrm><a:off x="0" y="0"/><a:ext cx="1e40" cy="1e40"/></a:xfrm><a:prstGeom prst="ellipse"/><a:solidFill><a:srgbClr val="FF0000"/></a:solidFill>')}</wpg:wgp>`
		)

		for (let k = 0; k < list.coordCount; k++) expect(Number.isFinite(list.coords[k])).toBe(true)
		for (const value of list.bounds()) expect(Number.isFinite(value)).toBe(true)
	})

	it("resolves theme picture fills against the theme's relationships", () => {
		const themed = THEME.replace(
			"<a:fillStyleLst>",
			'<a:fillStyleLst><a:blipFill xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><a:blip r:embed="rId1"/><a:stretch/></a:blipFill>'
		)
		const ctx: ShapeContext = {
			...context(),
			theme: drawingTheme(
				xml(themed),
				() => "000000",
				id => (id === "rId1" ? { partName: "word/media/theme.png", contentType: "image/png" } : undefined)
			)
		}
		const { list } = graphic(
			wsp(
				`${XFRM}<a:prstGeom prst="rect"/>`,
				'<wps:style><a:lnRef idx="0"/><a:fillRef idx="1"><a:schemeClr val="accent1"/></a:fillRef><a:effectRef idx="0"/><a:fontRef idx="minor"/></wps:style>'
			),
			100 * EMU,
			50 * EMU,
			ctx
		)

		expect(list.images[0]?.partName).toBe("word/media/theme.png")
	})

	it("reads unknown underline values as none", () => {
		const document = xml(
			`<dsp:drawing ${NS}><dsp:spTree><dsp:sp><dsp:spPr>${XFRM}<a:prstGeom prst="rect"/></dsp:spPr><dsp:txBody><a:bodyPr/><a:p><a:r><a:rPr u="url(x)"/><a:t>a</a:t></a:r><a:r><a:rPr u="wavyDbl"/><a:t>b</a:t></a:r></a:p></dsp:txBody></dsp:sp></dsp:spTree></dsp:drawing>`
		)
		const text = convertSmartArt(context(), document, 100 * EMU, 50 * EMU)?.list.texts[0]
		const runs = text?.kind === "body" ? text.paragraphs[0]?.runs : undefined

		expect(runs?.map(run => run.underline)).toEqual(["none", "wavyDbl"])
	})
})

describe("SmartArt", () => {
	it("carries its shapes' own effects when asked, as no host draws around them", () => {
		const document = xml(
			`<dsp:drawing ${NS}><dsp:spTree>
				<dsp:sp modelId="{1}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr>
					<dsp:spPr><a:xfrm><a:off x="95250" y="95250"/><a:ext cx="476250" cy="285750"/></a:xfrm><a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill>
					<a:effectLst><a:glow rad="19050"><a:srgbClr val="FF0000"/></a:glow></a:effectLst></dsp:spPr></dsp:sp>
			</dsp:spTree></dsp:drawing>`
		)
		const own = convertSmartArt(context(true), document, 100 * EMU, 50 * EMU, { ownEffects: true })
		const hosted = convertSmartArt(context(true), document, 100 * EMU, 50 * EMU)

		expect(own?.list.elementEffects).toEqual([
			{ effects: [{ kind: "glow", color: rgba("FF0000"), radius: 2 }], parent: -1, x: 10, y: 10, width: 50, height: 30 }
		])
		expect(own?.list.itemEffect(0)).toBe(0)
		expect(hosted?.list.elementEffects).toEqual([])
	})

	it("draws the cached dsp:drawing with its text", () => {
		const document = xml(
			`<dsp:drawing ${NS}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>
				<dsp:sp modelId="{1}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr>
					<dsp:spPr><a:xfrm><a:off x="95250" y="95250"/><a:ext cx="476250" cy="285750"/></a:xfrm><a:prstGeom prst="roundRect"><a:avLst/></a:prstGeom><a:solidFill><a:schemeClr val="accent1"/></a:solidFill></dsp:spPr>
					<dsp:style><a:lnRef idx="2"><a:scrgbClr r="0" g="0" b="0"/></a:lnRef><a:fillRef idx="1"><a:scrgbClr r="0" g="0" b="0"/></a:fillRef><a:effectRef idx="0"><a:scrgbClr r="0" g="0" b="0"/></a:effectRef><a:fontRef idx="minor"><a:schemeClr val="lt1"/></a:fontRef></dsp:style>
					<dsp:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr lang="en-US" sz="1800" b="1"/><a:t>Step one</a:t></a:r></a:p></dsp:txBody>
					<dsp:txXfrm><a:off x="104775" y="104775"/><a:ext cx="457200" cy="266700"/></dsp:txXfrm></dsp:sp>
			</dsp:spTree></dsp:drawing>`
		)
		const result = convertSmartArt(context(), document, 100 * EMU, 50 * EMU)

		expect(result).toBeDefined()

		const list = result?.list ?? new DrawingList()
		const paths = items(list, ItemKind.PATH)
		const texts = items(list, ItemKind.TEXT)

		expect(paths).toHaveLength(1)
		expect(paintOf(list, paths[0] ?? 0)).toEqual({ kind: "solid", color: rgba("4472C4") })
		expect(texts).toHaveLength(1)

		const text = list.texts[list.itemInt(texts[0] ?? 0, ItemInt.REF)]

		expect(text?.kind).toBe("body")

		if (text?.kind === "body") {
			const run = text.paragraphs[0]?.runs[0]

			expect(run?.text).toBe("Step one")
			expect(run?.size).toBe(18)
			expect(run?.bold).toBe(true)
			// The font reference: minor theme font, lt1 colour.
			expect(run?.font).toBe("Minor Face")
			expect(rgbaHex(run?.color ?? 0)).toBe("FFFFFF")
			expect(text.paragraphs[0]?.align).toBe("ctr")
			expect(text.body.anchor).toBe("ctr")
		}

		// The text sits in its own txXfrm box: 11 px in, 48 px wide.
		expect(list.itemFloat(texts[0] ?? 0, ItemFloat.E)).toBeCloseTo(11, 3)
		expect(list.itemFloat(texts[0] ?? 0, ItemFloat.WIDTH)).toBeCloseTo(48, 3)
	})

	it("turns a text box by the shape's turn plus its own (txXfrm rot is relative)", () => {
		// The Gear layout's cache: a shape turned 345 degrees whose text turns back by 345, so it reads upright.
		const shape = (rot: string, textRot: string) =>
			xml(
				`<dsp:drawing ${NS}><dsp:spTree><dsp:nvGrpSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvGrpSpPr/></dsp:nvGrpSpPr><dsp:grpSpPr/>
				<dsp:sp modelId="{1}"><dsp:nvSpPr><dsp:cNvPr id="0" name=""/><dsp:cNvSpPr/></dsp:nvSpPr>
					<dsp:spPr><a:xfrm${rot}><a:off x="95250" y="95250"/><a:ext cx="476250" cy="285750"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></dsp:spPr>
					<dsp:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US"/><a:t>Three</a:t></a:r></a:p></dsp:txBody>
					<dsp:txXfrm${textRot}><a:off x="104775" y="104775"/><a:ext cx="457200" cy="266700"/></dsp:txXfrm></dsp:sp>
			</dsp:spTree></dsp:drawing>`
			)
		const turn = (rot: string, textRot: string) => {
			const list = convertSmartArt(context(), shape(rot, textRot), 100 * EMU, 50 * EMU)?.list ?? new DrawingList()
			const text = items(list, ItemKind.TEXT)[0] ?? 0

			return (Math.atan2(list.itemFloat(text, ItemFloat.B), list.itemFloat(text, ItemFloat.A)) * 180) / Math.PI
		}

		expect(turn(' rot="20700000"', ' rot="-20700000"')).toBeCloseTo(0, 3)
		// Upright text on a shape turned half way round (an up-arrow callout pointing down).
		expect(turn(' rot="10800000"', ' rot="-10800000"')).toBeCloseTo(0, 3)
		// No txXfrm turn: the text turns with the shape.
		expect(turn(' rot="5400000"', "")).toBeCloseTo(90, 3)
	})

	it("rejects parts that are not drawings", () => {
		const document = xml(`<dsp:other ${NS}/>`)

		expect(convertSmartArt(context(), document, 1, 1)).toBeUndefined()
	})
})

// The text item of a converted shape: its matrix applied to a point of its rectangle, and the rectangle.
function textItem(list: DrawingList): {
	readonly at: (x: number, y: number) => [number, number]
	readonly rect: [number, number, number, number]
	readonly turn: number
} {
	const item = items(list, ItemKind.TEXT)[0] ?? -1
	const f = (field: number): number => list.itemFloat(item, field)
	const x = f(ItemFloat.X)
	const y = f(ItemFloat.Y)

	return {
		at: (px, py) => [
			f(ItemFloat.A) * px + f(ItemFloat.C) * py + f(ItemFloat.E),
			f(ItemFloat.B) * px + f(ItemFloat.D) * py + f(ItemFloat.F)
		],
		rect: [x, y, x + f(ItemFloat.WIDTH), y + f(ItemFloat.HEIGHT)],
		turn: ((((Math.atan2(f(ItemFloat.B), f(ItemFloat.A)) * 180) / Math.PI) % 360) + 360) % 360
	}
}

// The page-space bounds of a text item's rectangle.
function textBounds(list: DrawingList): [number, number, number, number] {
	const { at, rect } = textItem(list)
	const corners = [at(rect[0], rect[1]), at(rect[2], rect[1]), at(rect[0], rect[3]), at(rect[2], rect[3])]
	const xs = corners.map(point => point[0])
	const ys = corners.map(point => point[1])

	return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
}

function textShape(xfrm: string, preset: string, bodyPr: string = "<wps:bodyPr/>"): DrawingList {
	return graphic(
		wsp(
			`<a:xfrm${xfrm}><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="${preset}"/>`,
			"<wps:txbx><w:txbxContent><w:p><w:r><w:t>Hi</w:t></w:r></w:p></w:txbxContent></wps:txbx>"
		).replace("<wps:bodyPr/>", bodyPr)
	).list
}

describe("text in flipped shapes", () => {
	it("mirrors the geometry's text rectangle with flipH and keeps the text unmirrored", () => {
		const plain = textBounds(textShape("", "rtTriangle"))
		const flipped = textShape(' flipH="1"', "rtTriangle")
		const bounds = textBounds(flipped)

		// rtTriangle's text rectangle sits towards its right angle, so mirroring moves it.
		expect(plain[0]).not.toBeCloseTo(100 - plain[2], 1)
		expect(bounds[0]).toBeCloseTo(100 - plain[2], 3)
		expect(bounds[2]).toBeCloseTo(100 - plain[0], 3)
		expect(bounds[1]).toBeCloseTo(plain[1], 3)
		expect(bounds[3]).toBeCloseTo(plain[3], 3)
		expect(textItem(flipped).turn).toBeCloseTo(0, 3)
		// Never mirrored: the determinant stays positive.
		const { at } = textItem(flipped)
		const origin = at(0, 0)
		const right = at(1, 0)
		const down = at(0, 1)

		expect((right[0] - origin[0]) * (down[1] - origin[1]) - (right[1] - origin[1]) * (down[0] - origin[0])).toBeGreaterThan(0)
	})

	it("turns the text half round with flipV, over the vertically mirrored text rectangle", () => {
		const rect = textShape(' flipV="1"', "rect")

		expect(textItem(rect).turn).toBeCloseTo(180, 3)
		expect(textBounds(rect).map(value => Math.round(value * 1000) / 1000)).toEqual([0, 0, 100, 50])

		const plain = textBounds(textShape("", "rtTriangle"))
		const flipped = textShape(' flipV="1"', "rtTriangle")
		const bounds = textBounds(flipped)

		expect(textItem(flipped).turn).toBeCloseTo(180, 3)
		expect(bounds[0]).toBeCloseTo(plain[0], 3)
		expect(bounds[2]).toBeCloseTo(plain[2], 3)
		expect(bounds[1]).toBeCloseTo(50 - plain[3], 3)
		expect(bounds[3]).toBeCloseTo(50 - plain[1], 3)
		// The text's top edge (its rectangle's first row) faces down the page.
		const { at, rect: local } = textItem(flipped)

		expect(at(local[0], local[1])[1]).toBeCloseTo(bounds[3], 3)
	})

	it("turns once round for flipH and flipV together, over the point-mirrored text rectangle", () => {
		const plain = textBounds(textShape("", "rtTriangle"))
		const flipped = textShape(' flipH="1" flipV="1"', "rtTriangle")
		const bounds = textBounds(flipped)

		expect(textItem(flipped).turn).toBeCloseTo(180, 3)
		expect(bounds[0]).toBeCloseTo(100 - plain[2], 3)
		expect(bounds[1]).toBeCloseTo(50 - plain[3], 3)
	})
})

describe("text in flipped groups", () => {
	const BODY = "<wps:txbx><w:txbxContent><w:p><w:r><w:t>Hi</w:t></w:r></w:p></w:txbxContent></wps:txbx>"
	const degrees = 60_000
	const own = (x: number, y: number, w: number, h: number, extra: Partial<Xfrm> = {}): Xfrm => ({
		x: x * EMU,
		y: y * EMU,
		cx: w * EMU,
		cy: h * EMU,
		rot: 0,
		flipH: false,
		flipV: false,
		...extra
	})
	const flips = (box: Xfrm): string =>
		`${box.rot === 0 ? "" : ` rot="${String(box.rot)}"`}${box.flipH ? ' flipH="1"' : ""}${box.flipV ? ' flipV="1"' : ""}`
	const placed = (box: Xfrm): string =>
		`<a:off x="${String(box.x)}" y="${String(box.y)}"/><a:ext cx="${String(box.cx)}" cy="${String(box.cy)}"/>`
	const shape = (box: Xfrm, bodyPr: string): string =>
		wsp(`<a:xfrm${flips(box)}>${placed(box)}</a:xfrm><a:prstGeom prst="rtTriangle"/>`, BODY).replace("<wps:bodyPr/>", bodyPr)
	const group = (tag: string, box: Xfrm, members: string): string =>
		`<wpg:${tag}><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm${flips(box)}>${placed(box)}<a:chOff x="${String(box.x)}" y="${String(box.y)}"/><a:chExt cx="${String(box.cx)}" cy="${String(box.cy)}"/></a:xfrm></wpg:grpSpPr>${members}</wpg:${tag}>`
	const page = own(0, 0, 400, 200)
	// The text's corners as it reads them (its top left first), in the shape's groups and out of them.
	const corners = (member: string): number[][] => {
		const { at, rect } = textItem(graphic(group("wgp", page, member), page.cx, page.cy).list)

		return [at(rect[0], rect[1]), at(rect[2], rect[1]), at(rect[2], rect[3]), at(rect[0], rect[3])]
	}
	const expectSame = (groups: readonly Xfrm[], child: Xfrm, bodyPr: string): void => {
		const inside = corners(groups.reduceRight((member, box) => group("grpSp", box, member), shape(child, bodyPr)))
		const outside = corners(
			shape(
				groups.reduceRight((box, parent) => childInParent(parent, box), child),
				bodyPr
			)
		)
		const label = JSON.stringify({ groups, child, bodyPr })

		inside.forEach((point, k) => {
			expect(point[0], label).toBeCloseTo(outside[k]?.[0] ?? NaN, 2)
			expect(point[1], label).toBeCloseTo(outside[k]?.[1] ?? NaN, 2)
		})

		const [[ax = 0, ay = 0] = [], [bx = 0, by = 0] = [], , [dx = 0, dy = 0] = []] = inside

		// Never mirrored: its right and its down turn the way the page's do.
		expect((bx - ax) * (dy - ay) - (by - ay) * (dx - ax), label).toBeGreaterThan(0)
	}
	const FLIPS: readonly Partial<Xfrm>[] = [{}, { flipH: true }, { flipV: true }, { flipH: true, flipV: true }]
	const TURNS = [0, 30, 90, 200]

	it("lays the text as the shape shows it once ungrouped, never mirrored", () => {
		for (const grouped of FLIPS)
			for (const turn of [0, 40])
				for (const member of FLIPS)
					for (const rot of TURNS)
						for (const bodyPr of ["<wps:bodyPr/>", '<wps:bodyPr rot="1800000"/>'])
							expectSame(
								[own(20, 20, 200, 120, { ...grouped, rot: turn * degrees })],
								own(40, 30, 100, 50, { ...member, rot: rot * degrees }),
								bodyPr
							)
	})

	it("reads the flips of nested groups together", () => {
		for (const outer of FLIPS)
			for (const inner of FLIPS)
				expectSame(
					[own(20, 20, 200, 120, outer), own(30, 30, 140, 80, { ...inner, rot: 20 * degrees })],
					own(40, 40, 100, 50, { rot: 30 * degrees }),
					"<wps:bodyPr/>"
				)
	})

	it("keeps upright text level in a flipped group", () => {
		for (const grouped of FLIPS)
			for (const member of FLIPS)
				for (const rot of TURNS)
					for (const bodyPr of ['<wps:bodyPr upright="1"/>', '<wps:bodyPr upright="1" rot="1800000"/>'])
						expectSame([own(20, 20, 200, 120, grouped)], own(40, 30, 100, 50, { ...member, rot: rot * degrees }), bodyPr)
	})

	it("turns the text of a group flipped vertically half round and leaves that of one flipped horizontally level", () => {
		const turn = (box: Partial<Xfrm>): number =>
			textItem(graphic(group("wgp", { ...page, ...box }, shape(own(40, 30, 100, 50), "<wps:bodyPr/>")), page.cx, page.cy).list).turn

		expect(turn({ flipH: true })).toBeCloseTo(0, 3)
		expect(turn({ flipV: true })).toBeCloseTo(180, 3)
		expect(turn({ flipH: true, flipV: true })).toBeCloseTo(180, 3)
	})

	it("keeps the text of a dsp:txXfrm box unmirrored in its place", () => {
		const diagram = (flip: string): DrawingList =>
			convertSmartArt(
				context(),
				xml(
					`<dsp:drawing ${NS}><dsp:spTree><dsp:grpSpPr/><dsp:grpSp><dsp:grpSpPr><a:xfrm${flip}><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/><a:chOff x="0" y="0"/><a:chExt cx="1905000" cy="952500"/></a:xfrm></dsp:grpSpPr>` +
						'<dsp:sp modelId="{1}"><dsp:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></dsp:spPr>' +
						"<dsp:txBody><a:bodyPr/><a:p><a:r><a:t>Hi</a:t></a:r></a:p></dsp:txBody>" +
						'<dsp:txXfrm><a:off x="95250" y="95250"/><a:ext cx="476250" cy="190500"/></dsp:txXfrm></dsp:sp></dsp:grpSp></dsp:spTree></dsp:drawing>'
				),
				200 * EMU,
				100 * EMU
			)?.list ?? new DrawingList()
		const corner = (list: DrawingList): number[] => {
			const { at, rect } = textItem(list)

			return [...at(rect[0], rect[1]), ...at(rect[2], rect[3])].map(value => Math.round(value * 1000) / 1000)
		}

		expect(corner(diagram(""))).toEqual([10, 10, 60, 30])
		expect(corner(diagram(' flipH="1"'))).toEqual([140, 10, 190, 30])
		expect(corner(diagram(' flipV="1"'))).toEqual([60, 90, 10, 70])
	})
})

describe("bodyPr rot and upright", () => {
	it("turns the text by bodyPr rot about its rectangle's centre", () => {
		const list = textShape("", "rect", '<wps:bodyPr rot="5400000"/>')

		expect(textItem(list).turn).toBeCloseTo(90, 3)

		const { at, rect } = textItem(list)
		const centre = at((rect[0] + rect[2]) / 2, (rect[1] + rect[3]) / 2)

		expect(centre[0]).toBeCloseTo(50, 3)
		expect(centre[1]).toBeCloseTo(25, 3)
	})

	it("keeps upright text level on a turned shape, its box swapped on a quarter turn", () => {
		const list = textShape(' rot="5400000"', "rect", '<wps:bodyPr upright="1"/>')
		const { rect } = textItem(list)

		expect(textItem(list).turn).toBeCloseTo(0, 3)
		// The 100 x 50 shape stands 50 wide and 100 tall on the page; the upright text fills that.
		expect(rect[2] - rect[0]).toBeCloseTo(50, 3)
		expect(rect[3] - rect[1]).toBeCloseTo(100, 3)
		expect(textBounds(list).map(value => Math.round(value * 1000) / 1000)).toEqual([25, -25, 75, 75])

		// Upright on a vertically flipped shape cancels the half turn too.
		expect(textItem(textShape(' flipV="1"', "rect", '<wps:bodyPr upright="1"/>')).turn).toBeCloseTo(0, 3)
		// Upright plus its own rot turns by rot from the page.
		expect(textItem(textShape(' rot="2700000"', "rect", '<wps:bodyPr upright="1" rot="1800000"/>')).turn).toBeCloseTo(30, 3)
	})
})

describe("bodyPr rot of text the painters lay out", () => {
	// How far the painted text is turned, degrees.
	function paintedTurn(list: DrawingList): number {
		const canvas = new RecordingCanvas()

		paintDrawingCanvas(canvas, drawingDataOf(list), IDENTITY, { image: () => undefined })

		const [a = 0, b = 0] = canvas.ops("fillText")[0]?.transform ?? []

		return Math.round((Math.atan2(b, a) * 180) / Math.PI) + 0
	}

	function turned(xfrm: string, bodyPr: string): number {
		return paintedTurn(
			graphic(
				`<dsp:sp><dsp:spPr><a:xfrm${xfrm}><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></dsp:spPr>` +
					`<dsp:txBody><a:bodyPr ${bodyPr}/><a:p><a:r><a:t>Hi</a:t></a:r></a:p></dsp:txBody></dsp:sp>`
			).list
		)
	}

	it("turns the text once", () => {
		expect(turned("", "")).toBe(0)
		expect(turned("", 'rot="5400000"')).toBe(90)
		expect(turned("", 'rot="-2700000"')).toBe(-45)
		// Turned back on a vertically flipped shape.
		expect(turned(' flipV="1"', 'rot="10800000"')).toBe(0)
		expect(turned(' rot="2700000"', 'upright="1" rot="1800000"')).toBe(30)
	})

	it("adds the turn of vertical text to it", () => {
		expect(turned("", 'vert="vert"')).toBe(90)
		expect(turned("", 'rot="-5400000" vert="vert"')).toBe(0)
		expect(turned("", 'rot="2700000" vert="vert270"')).toBe(-45)
	})

	it("turns text in a dsp:txXfrm box once", () => {
		const document = xml(
			`<dsp:drawing ${NS}><dsp:spTree><dsp:grpSpPr/><dsp:sp modelId="{1}"><dsp:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm><a:prstGeom prst="rect"/></dsp:spPr>` +
				'<dsp:txBody><a:bodyPr rot="5400000"/><a:p><a:r><a:t>Hi</a:t></a:r></a:p></dsp:txBody>' +
				'<dsp:txXfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></dsp:txXfrm></dsp:sp></dsp:spTree></dsp:drawing>'
		)

		expect(paintedTurn(convertSmartArt(context(), document, 100 * EMU, 50 * EMU)?.list ?? new DrawingList())).toBe(90)
	})
})

describe("arrowheads", () => {
	// A horizontal 100 px line `w` EMU (5 px unless given) thick with the given tail end.
	function arrowLine(tail: string, fill: string = "", w: number = 47_625): DrawingList {
		return graphic(
			wsp(
				`<a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="0"/></a:xfrm><a:prstGeom prst="line"/>${fill}<a:ln w="${w}"><a:solidFill><a:srgbClr val="000000"/></a:solidFill>${tail}</a:ln>`
			)
		).list
	}

	function strokeEnd(list: DrawingList): [number, number] {
		const line = items(list, ItemKind.PATH).find(item => (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.DECORATION) === 0) ?? 0
		const end = list.itemInt(line, ItemInt.FIRST_COORD) + 2

		return [list.coords[end] ?? Number.NaN, list.coords[end + 1] ?? Number.NaN]
	}

	function decoration(list: DrawingList): number {
		return items(list, ItemKind.PATH).find(item => (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.DECORATION) !== 0) ?? -1
	}

	it("ends the line at a triangle's base so its tip stays sharp", () => {
		const list = arrowLine('<a:tailEnd type="triangle"/>')
		// Medium: three line widths deep.
		const [x, y] = strokeEnd(list)

		expect(x).toBeCloseTo(100 - 15, 3)
		expect(y).toBeCloseTo(0, 3)
		// The head's tip is still at the original end.
		const head = decoration(list)

		expect(list.coords[list.itemInt(head, ItemInt.FIRST_COORD)]).toBeCloseTo(100, 3)
	})

	it("sizes the ends of a line thinner than 2 pt as a 2 pt line's", () => {
		for (const [w, depth] of [
			[6350, 8],
			[12_700, 8],
			[25_400, 8],
			[38_100, 12]
		] as const) {
			const list = arrowLine('<a:tailEnd type="triangle"/>', "", w)
			const first = list.itemInt(decoration(list), ItemInt.FIRST_COORD)
			const [tipX, , leftX, leftY, rightX, rightY] = list.coords.subarray(first, first + 6)

			expect(strokeEnd(list)[0], String(w)).toBeCloseTo(100 - depth, 3)
			expect(tipX, String(w)).toBeCloseTo(100, 3)
			expect(leftX, String(w)).toBeCloseTo(100 - depth, 3)
			expect(rightX, String(w)).toBeCloseTo(100 - depth, 3)
			expect(Math.abs((leftY ?? 0) - (rightY ?? 0)), String(w)).toBeCloseTo(depth, 3)
		}

		expect(strokeEnd(arrowLine('<a:tailEnd type="stealth"/>', "", 6350))[0]).toBeCloseTo(100 - 4.8, 3)
	})

	it("draws an open end on a thin line in the line's own width", () => {
		const list = arrowLine('<a:tailEnd type="arrow"/>', "", 6350)
		const head = decoration(list)

		expect(list.coords[list.itemInt(head, ItemInt.FIRST_COORD)]).toBeCloseTo(100 - 8, 3)
		expect(list.strokes[list.itemInt(head, ItemInt.STROKE)]?.width).toBeCloseTo(6350 / EMU, 6)
	})

	it("pulls a stealth back 0.6 of its depth and leaves open, oval and diamond ends full length", () => {
		expect(strokeEnd(arrowLine('<a:tailEnd type="stealth"/>'))[0]).toBeCloseTo(100 - 9, 3)
		expect(strokeEnd(arrowLine('<a:tailEnd type="arrow"/>'))[0]).toBeCloseTo(100, 3)
		expect(strokeEnd(arrowLine('<a:tailEnd type="oval"/>'))[0]).toBeCloseTo(100, 3)
		expect(strokeEnd(arrowLine('<a:tailEnd type="diamond"/>'))[0]).toBeCloseTo(100, 3)
	})

	it("trims the head end forwards and never past the other end", () => {
		const list = arrowLine('<a:headEnd type="triangle" len="lg"/><a:tailEnd type="triangle" len="lg"/>')
		const line = items(list, ItemKind.PATH).find(item => (list.itemInt(item, ItemInt.FLAGS) & ItemFlag.DECORATION) === 0) ?? 0
		const start = list.itemInt(line, ItemInt.FIRST_COORD)

		// Large: five widths, 25 px from either end.
		expect(list.coords[start]).toBeCloseTo(25, 3)
		expect(list.coords[start + 2]).toBeCloseTo(75, 3)

		const short = graphic(
			wsp(
				'<a:xfrm><a:off x="0" y="0"/><a:ext cx="190500" cy="0"/></a:xfrm><a:prstGeom prst="line"/><a:ln w="47625"><a:solidFill><a:srgbClr val="000000"/></a:solidFill><a:headEnd type="triangle" len="lg"/><a:tailEnd type="triangle" len="lg"/></a:ln>'
			)
		).list
		const shortLine = items(short, ItemKind.PATH).find(item => (short.itemInt(item, ItemInt.FLAGS) & ItemFlag.DECORATION) === 0) ?? 0
		const shortStart = short.itemInt(shortLine, ItemInt.FIRST_COORD)

		// A 20 px line under two 25 px heads collapses rather than crossing over.
		expect(short.coords[shortStart] ?? 0).toBeLessThanOrEqual((short.coords[shortStart + 2] ?? 0) + 1e-6)
	})

	it("centres a diamond on the line's end", () => {
		const list = arrowLine('<a:tailEnd type="diamond"/>')
		const head = decoration(list)
		const first = list.itemInt(head, ItemInt.FIRST_COORD)

		// Tip, side, back, side: the tip half the depth past the end, the back half the depth before it.
		expect(list.coords[first]).toBeCloseTo(100 + 7.5, 3)
		expect(list.coords[first + 4]).toBeCloseTo(100 - 7.5, 3)
	})
})

describe("rotWithShape and the shadow's shape", () => {
	const RECT = '<a:prstGeom prst="rect"/><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill>'
	const xfrm = (attributes: string): string => `<a:xfrm${attributes}><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>`
	const shadowOf = (spPr: string) => {
		const { list } = graphic(wsp(spPr), 100 * EMU, 50 * EMU, context(true))

		return list.shadows[list.itemInt(items(list, ItemKind.PATH)[0] ?? 0, ItemInt.SHADOW)]
	}
	const apply = (m: readonly number[] | undefined, x: number, y: number): [number, number] => [
		(m?.[0] ?? 1) * x + (m?.[2] ?? 0) * y + (m?.[4] ?? 0),
		(m?.[1] ?? 0) * x + (m?.[3] ?? 1) * y + (m?.[5] ?? 0)
	]
	const shadowXml = (attributes: string): string =>
		`<a:effectLst><a:outerShdw dist="95250" dir="0"${attributes}><a:srgbClr val="000000"/></a:outerShdw></a:effectLst>`

	it("keeps a plain shadow a plain offset copy", () => {
		const shadow = shadowOf(`${xfrm("")}${RECT}${shadowXml("")}`)

		expect(shadow?.dx).toBeCloseTo(10, 6)
		expect(shadow?.matrix).toBeUndefined()
	})

	it("scales a shadow about its alignment point", () => {
		// Perspective below: flipped and flattened to 23% about the bottom edge.
		const shadow = shadowOf(`${xfrm("")}${RECT}${shadowXml(' sy="-23000" algn="b" rotWithShape="0"')}`)
		const [x, y] = apply(shadow?.matrix, 50, 0)
		const [bx, by] = apply(shadow?.matrix, 20, 50)

		expect(x).toBeCloseTo(50, 6)
		expect(y).toBeCloseTo(50 + 0.23 * 50, 6)
		expect(bx).toBeCloseTo(20, 6)
		expect(by).toBeCloseTo(50, 6)
	})

	it("skews a shadow by kx about its alignment point", () => {
		const shadow = shadowOf(`${xfrm("")}${RECT}${shadowXml(' kx="2700000" algn="bl"')}`)
		const [x, y] = apply(shadow?.matrix, 0, 0)

		// 45 degrees: the top edge, 50 px above the anchor, moves 50 px left.
		expect(x).toBeCloseTo(-50, 6)
		expect(y).toBeCloseTo(0, 6)
	})

	it("turns the offset with the shape unless rotWithShape is 0", () => {
		const turned = shadowOf(`${xfrm(' rot="5400000"')}${RECT}${shadowXml("")}`)
		const fixed = shadowOf(`${xfrm(' rot="5400000"')}${RECT}${shadowXml(' rotWithShape="0"')}`)

		expect(turned?.dx).toBeCloseTo(0, 6)
		expect(turned?.dy).toBeCloseTo(10, 6)
		expect(fixed?.dx).toBeCloseTo(10, 6)
		expect(fixed?.dy).toBeCloseTo(0, 6)
	})

	it("scales a turned shadow in the shape's frame with rotWithShape", () => {
		// Turned 90 degrees: the shape's own bottom edge is on the drawing's left.
		const { list } = graphic(
			wsp(`${xfrm(' rot="5400000"')}${RECT}${shadowXml(' sy="50000" algn="b"')}`),
			100 * EMU,
			50 * EMU,
			context(true)
		)
		const item = items(list, ItemKind.PATH)[0] ?? 0
		const shadow = list.shadows[list.itemInt(item, ItemInt.SHADOW)]
		const itemMatrix = [
			list.itemFloat(item, ItemFloat.A),
			list.itemFloat(item, ItemFloat.B),
			list.itemFloat(item, ItemFloat.C),
			list.itemFloat(item, ItemFloat.D),
			list.itemFloat(item, ItemFloat.E),
			list.itemFloat(item, ItemFloat.F)
		]
		const [lx, ly] = apply(shadow?.matrix, 50, 0)
		const [x, y] = apply(itemMatrix, lx, ly)
		const [topX, topY] = apply(itemMatrix, 50, 0)
		const [bottomX, bottomY] = apply(itemMatrix, 50, 50)

		// The shape's top-centre moves half way toward its bottom-centre, in drawing space.
		expect(x).toBeCloseTo((topX + bottomX) / 2, 4)
		expect(y).toBeCloseTo((topY + bottomY) / 2, 4)
	})

	it("keeps rotWithShape=0 gradients in the page's orientation", () => {
		const gradient = (attributes: string, rotWithShape: string): Paint | undefined =>
			paintOf(
				graphic(
					wsp(
						`${xfrm(attributes)}<a:prstGeom prst="rect"/><a:gradFill${rotWithShape}><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>`
					)
				).list,
				0
			)

		expect(gradient(' rot="5400000"', "")).toMatchObject({ kind: "linear", angle: 0 })
		expect(gradient(' rot="5400000"', ' rotWithShape="1"')).toMatchObject({ kind: "linear", angle: 0 })
		expect(gradient(' rot="5400000"', ' rotWithShape="0"')).toMatchObject({ kind: "linear", angle: -90 })
		// Mirrored, the local space turns the other way.
		expect(gradient(' rot="5400000" flipH="1"', ' rotWithShape="0"')).toMatchObject({ kind: "linear", angle: 90 })
		expect(gradient("", ' rotWithShape="0"')).toMatchObject({ kind: "linear", angle: 0 })
	})

	it("reads rotWithShape on the page through the host's outer transform (a presentation layer's turn)", () => {
		// A top-level slide shape: drawn unturned, its 90 degree turn carried by the layer matrix.
		const outer = [0, 1, -1, 0, 75, -25]
		const turned = (spPr: string): ReturnType<typeof convertGraphic> =>
			graphic(wsp(`${xfrm("")}${spPr}`), 100 * EMU, 50 * EMU, { ...context(true), outer })
		const shadowIn = (attributes: string) => {
			const { list } = turned(`${RECT}${shadowXml(attributes)}`)

			return list.shadows[list.itemInt(items(list, ItemKind.PATH)[0] ?? 0, ItemInt.SHADOW)]
		}
		// The shadow's offset as the page sees it (through the outer transform's linear part).
		const onPage = (dx: number | undefined, dy: number | undefined): [number, number] => [
			apply(outer, dx ?? 0, dy ?? 0)[0] - 75,
			apply(outer, dx ?? 0, dy ?? 0)[1] + 25
		]
		const own = shadowIn("")
		const fixed = shadowIn(' rotWithShape="0"')

		// Turning with the shape: unchanged in the drawing, so the layer turns it to the page's down.
		expect(own?.dx).toBeCloseTo(10, 6)
		expect(own?.dy).toBeCloseTo(0, 6)
		// rotWithShape="0": still to the page's right once the layer has turned it.
		expect(onPage(fixed?.dx, fixed?.dy)[0]).toBeCloseTo(10, 6)
		expect(onPage(fixed?.dx, fixed?.dy)[1]).toBeCloseTo(0, 6)

		// Flattened toward the page's bottom edge of the turned shape's bounds, not the shape's own bottom edge.
		const flat = shadowIn(' sy="50000" algn="b" rotWithShape="0"')
		const page = (x: number, y: number): [number, number] => {
			const [lx, ly] = apply(flat?.matrix, x, y)

			return apply(outer, lx, ly)
		}
		// On the page the turned shape spans x 25..75, y -25..75; its local top edge (y 0) is the page's top-right
		// corner (75, -25) to the bottom-right one (75, 75). Halved toward y 75, x unchanged.
		const [topX, topY] = page(0, 0)
		const [bottomX, bottomY] = page(100, 0)
		const [leftX, leftY] = page(0, 50)

		expect(apply(outer, 0, 0)).toEqual([75, -25])
		expect(topX).toBeCloseTo(75, 4)
		expect(topY).toBeCloseTo(25, 4)
		expect(bottomX).toBeCloseTo(75, 4)
		expect(bottomY).toBeCloseTo(75, 4)
		expect(leftX).toBeCloseTo(25, 4)
		expect(leftY).toBeCloseTo(25, 4)

		// Gradients with rotWithShape="0" undo the layer's turn as well.
		const gradient = paintOf(
			turned(
				'<a:prstGeom prst="rect"/><a:gradFill rotWithShape="0"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>'
			).list,
			0
		)

		expect(gradient).toMatchObject({ kind: "linear", angle: -90 })
	})

	it("keeps rotWithShape=0 stretched pictures upright", () => {
		const picture = (rotWithShape: string): Paint | undefined =>
			paintOf(
				graphic(
					wsp(
						`${xfrm(' rot="5400000"')}<a:prstGeom prst="rect"/><a:blipFill${rotWithShape}><a:blip r:embed="rId5"/><a:stretch><a:fillRect/></a:stretch></a:blipFill>`
					)
				).list,
				0
			)

		expect(picture("")).toMatchObject({ kind: "image", tile: undefined })

		const upright = picture(' rotWithShape="0"')
		const tile = upright?.kind === "image" ? upright.tile : undefined

		expect(tile).toMatchObject({ width: 100, height: 50, clamp: true })

		// Turned back 90 degrees about the box's centre (50, 25): the picture's centre stays there.
		const [cx, cy] = apply(tile?.matrix, 50, 25)
		const [ax, ay] = apply(tile?.matrix, 1, 0)
		const [ox, oy] = apply(tile?.matrix, 0, 0)

		expect(cx).toBeCloseTo(50, 6)
		expect(cy).toBeCloseTo(25, 6)
		expect(ax - ox).toBeCloseTo(0, 6)
		expect(ay - oy).toBeCloseTo(-1, 6)
	})

	// A shape turned 90 degrees inside a group flipped horizontally: it shows flipped and turned -90 degrees.
	const flippedGroup = (spPr: string, effects: boolean = false): DrawingList =>
		graphic(
			`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm flipH="1"><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm></wpg:grpSpPr>${wsp(spPr)}</wpg:wgp>`,
			100 * EMU,
			50 * EMU,
			context(effects)
		).list
	const GRADIENT =
		'<a:gradFill rotWithShape="0"><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill>'

	it("reads the turn of a shape a flipped group mirrors", () => {
		const inGroup = paintOf(flippedGroup(`${xfrm(' rot="5400000"')}<a:prstGeom prst="rect"/>${GRADIENT}`), 0)
		const own = paintOf(graphic(wsp(`${xfrm(' rot="16200000" flipH="1"')}<a:prstGeom prst="rect"/>${GRADIENT}`)).list, 0)

		// The same as the shape flipped and turned 270 degrees on its own.
		expect(own?.kind === "linear" ? own.angle : NaN).toBeCloseTo(-90, 6)
		expect(inGroup?.kind === "linear" ? inGroup.angle : NaN).toBeCloseTo(-90, 6)

		const list = flippedGroup(`${xfrm(' rot="5400000"')}${RECT}${shadowXml("")}`, true)
		const shadow = list.shadows[list.itemInt(items(list, ItemKind.PATH)[0] ?? 0, ItemInt.SHADOW)]

		// The offset turns with the shape as it shows: -90 degrees.
		expect(shadow?.dx).toBeCloseTo(0, 6)
		expect(shadow?.dy).toBeCloseTo(-10, 6)
	})

	it("keeps rotWithShape=0 path gradients upright", () => {
		const path = (rotWithShape: string): Paint | undefined =>
			paintOf(
				graphic(
					wsp(
						`${xfrm(' rot="5400000"')}<a:prstGeom prst="rect"/><a:gradFill${rotWithShape}><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:path path="rect"><a:fillToRect l="50000" t="50000" r="50000" b="50000"/></a:path></a:gradFill>`
					)
				).list,
				0
			)

		expect(path("")).toMatchObject({ kind: "path", shape: "rect" })

		const upright = path(' rotWithShape="0"')
		const matrix = upright?.kind === "gradient" ? upright.matrix : undefined

		expect(upright).toMatchObject({ kind: "gradient", type: "radial", spread: "pad" })
		// Centred on the box, its x radius (half the 100 px width) turned back 90 degrees.
		const [ox, oy] = apply(matrix, 0, 0)
		const [ax, ay] = apply(matrix, 1, 0)

		expect(ox).toBeCloseTo(50, 6)
		expect(oy).toBeCloseTo(25, 6)
		expect(ax - ox).toBeCloseTo(0, 6)
		expect(ay - oy).toBeCloseTo(-50, 6)
	})

	it("keeps rotWithShape=0 tiled pictures upright", () => {
		const tiled = (rotWithShape: string): Paint | undefined =>
			paintOf(
				graphic(
					wsp(
						`${xfrm(' rot="5400000"')}<a:prstGeom prst="rect"/><a:blipFill${rotWithShape}><a:blip r:embed="rId5"/><a:tile algn="tl"/></a:blipFill>`
					)
				).list,
				0
			)
		const turned = tiled("")
		const upright = tiled(' rotWithShape="0"')
		const plane = upright?.kind === "image" ? upright.tile?.matrix : undefined

		expect(turned?.kind === "image" ? turned.tile?.matrix : null).toBeUndefined()
		expect(upright?.kind === "image" ? upright.tile?.width : null).toBeUndefined()

		// The tiling plane turned back 90 degrees about the box's centre.
		const [cx, cy] = apply(plane, 50, 25)
		const [ax, ay] = apply(plane, 1, 0)
		const [ox, oy] = apply(plane, 0, 0)

		expect(cx).toBeCloseTo(50, 6)
		expect(cy).toBeCloseTo(25, 6)
		expect(ax - ox).toBeCloseTo(0, 6)
		expect(ay - oy).toBeCloseTo(-1, 6)
	})

	it("keeps a rotWithShape=0 group fill upright in each turned child", () => {
		const grouped = (rotWithShape: string, children: string): DrawingList =>
			graphic(
				`<wpg:wgp><wpg:cNvGrpSpPr/><wpg:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/><a:chOff x="0" y="0"/><a:chExt cx="952500" cy="476250"/></a:xfrm><a:gradFill${rotWithShape}><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst><a:lin ang="0"/></a:gradFill></wpg:grpSpPr>${children}</wpg:wgp>`
			).list
		const child = (attributes: string): string => wsp(`${xfrm(attributes)}<a:prstGeom prst="rect"/><a:grpFill/>`)
		const angles = (list: DrawingList): number[] =>
			items(list, ItemKind.PATH).map(item => {
				const paint = paintOf(list, item)

				return paint?.kind === "linear" ? paint.angle : NaN
			})

		// Turning with each child: the group's one paint.
		expect(angles(grouped("", `${child(' rot="5400000"')}${child("")}`))).toEqual([0, 0])

		// rotWithShape="0": each child undoes its own turn; an unturned child keeps the group's paint.
		const upright = grouped(' rotWithShape="0"', `${child(' rot="5400000"')}${child("")}${child(' rot="5400000" flipH="1"')}`)
		const [turned = NaN, plain = NaN, mirrored = NaN] = angles(upright)
		const [first = 0, second = 0] = items(upright, ItemKind.PATH)

		expect(turned).toBeCloseTo(-90, 6)
		expect(plain).toBeCloseTo(0, 6)
		expect(mirrored).toBeCloseTo(90, 6)
		expect(upright.itemInt(first, ItemInt.FILL)).not.toBe(upright.itemInt(second, ItemInt.FILL))
	})

	it("keeps a rotWithShape=0 picture with no area its own fill", () => {
		const list = graphic(
			wsp(
				`${xfrm(' rot="5400000"')}<a:prstGeom prst="rect"/><a:blipFill rotWithShape="0"><a:blip r:embed="rId5"/><a:stretch><a:fillRect l="60000" r="60000"/></a:stretch></a:blipFill>`,
				'<wps:style><a:lnRef idx="0"><a:srgbClr val="000000"/></a:lnRef><a:fillRef idx="1"><a:srgbClr val="00FF00"/></a:fillRef><a:effectRef idx="0"><a:srgbClr val="000000"/></a:effectRef><a:fontRef idx="minor"/></wps:style>'
			)
		).list

		expect(paintOf(list, 0)).toMatchObject({ kind: "image", tile: undefined })
	})
})
