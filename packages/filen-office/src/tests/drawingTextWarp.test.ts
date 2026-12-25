import { describe, expect, it } from "vitest"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import { drawingTheme } from "../core/drawingml/color"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import {
	DrawingList,
	IDENTITY,
	ItemKind,
	rgba,
	type TextBodyProps,
	type TextParagraph,
	type TextRun,
	type TextWarp
} from "../core/drawingml/displayList"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import { convertGraphic, type ShapeContext, type ShapeConversion } from "../core/drawingml/shape"
import { convertSmartArt } from "../core/drawingml/smartart"
import type { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import type { PdfPage } from "../core/pdfwrite/page"
import { drawingReader } from "../core/drawingml/reader"
import { bodyFrame, bodyWarp, placeLines, type BodyMeasure } from "../core/drawingml/paintShared"
import { fitWarp, readWarp, warpApproximated, warpPaths } from "../core/drawingml/warp"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// WordArt text warps (a:prstTxWarp) on shapes outside presentations: readable from Word's wps:bodyPr for the host that
// lays out a text box story, read into the shared display list for DrawingML bodies (Excel shapes, diagram drawings),
// drawn through by the canvas and PDF painters, and reported where they are drawn only approximately.

const NS = [
	'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
	'xmlns:wps="http://schemas.microsoft.com/office/word/2010/wordprocessingShape"',
	'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"',
	'xmlns:dsp="http://schemas.microsoft.com/office/drawing/2008/diagram"',
	'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
].join(" ")

const EMU = 9525
const XFRM = '<a:xfrm><a:off x="0" y="0"/><a:ext cx="1905000" cy="952500"/></a:xfrm>'
const ARCH = '<a:prstTxWarp prst="textArchUp"><a:avLst><a:gd name="adj" fmla="val 10800000"/></a:avLst></a:prstTxWarp>'

function xml(source: string): XmlDocument {
	return parseXml(new TextEncoder().encode(source))
}

function context(): ShapeContext {
	const theme = drawingTheme(
		xml(
			`<a:theme ${NS} name="T"><a:themeElements><a:clrScheme name="c"><a:dk1><a:srgbClr val="000000"/></a:dk1></a:clrScheme></a:themeElements></a:theme>`
		),
		() => "000000"
	)

	return { list: new DrawingList(), theme, images: () => undefined, effects: false, story: node => 1000 + node }
}

function wordArt(bodyPr: string): ShapeConversion {
	const document = xml(
		`<a:graphicData ${NS} uri="x"><wps:wsp><wps:cNvSpPr/><wps:spPr>${XFRM}<a:prstGeom prst="rect"/></wps:spPr>` +
			`<wps:txbx><w:txbxContent><w:p><w:r><w:t>WordArt</w:t></w:r></w:p></w:txbxContent></wps:txbx>${bodyPr}</wps:wsp></a:graphicData>`
	)

	return convertGraphic(context(), document, document.documentElement(), 200 * EMU, 100 * EMU)
}

function sheetShape(bodyPr: string): ShapeConversion {
	const document = xml(
		`<a:graphicData ${NS} uri="x"><xdr:sp><xdr:nvSpPr/><xdr:spPr>${XFRM}<a:prstGeom prst="rect"/></xdr:spPr>` +
			`<xdr:txBody>${bodyPr}<a:p><a:r><a:t>WordArt</a:t></a:r></a:p></xdr:txBody></xdr:sp></a:graphicData>`
	)

	return convertGraphic(context(), document, document.documentElement(), 200 * EMU, 100 * EMU)
}

function run(text: string): TextRun {
	return {
		text,
		size: 12,
		bold: false,
		italic: false,
		underline: "none",
		strike: "noStrike",
		color: rgba("000000"),
		font: "Arial",
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak: false
	}
}

function paragraph(text: string): TextParagraph {
	return {
		align: "l",
		level: 0,
		marginLeft: 0,
		indent: 0,
		lineSpacing: 0,
		spaceBefore: 0,
		spaceAfter: 0,
		rtl: false,
		bullet: "",
		bulletFont: "",
		runs: [run(text)],
		endSize: 12
	}
}

function body(props: Partial<TextBodyProps> = {}): TextBodyProps {
	return {
		insets: { left: 0, top: 0, right: 0, bottom: 0 },
		anchor: "t",
		anchorCenter: false,
		vertical: "horz",
		wrap: true,
		rotation: 0,
		upright: false,
		columns: 1,
		columnSpacing: 0,
		autofit: "none",
		fontScale: 1,
		lineSpacingReduction: 0,
		...props
	}
}

// One body text item in a 200 × 100 px box at (10, 20).
function drawing(warp: TextWarp | undefined, props: Partial<TextBodyProps> = {}): DrawingData {
	const list = new DrawingList()

	list.width = 220
	list.height = 120
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		10,
		20,
		200,
		100,
		0,
		0,
		-1,
		-1,
		list.text({ kind: "body", body: body(props), paragraphs: [paragraph("abcdefghij")], ...(warp === undefined ? {} : { warp }) }),
		-1,
		0,
		0
	)

	return drawingDataOf(list)
}

function warp(preset: string, adjust: Record<string, number> = {}): TextWarp {
	return { preset, adjust: new Map(Object.entries(adjust)) }
}

// The transform each fillText ran in.
function textTransforms(data: DrawingData): (readonly number[])[] {
	const canvas = new RecordingCanvas()

	paintDrawingCanvas(canvas, data, IDENTITY, { image: () => undefined })

	return canvas.ops("fillText").map(op => op.transform)
}

function apply(m: readonly number[], x: number, y: number): [number, number] {
	const [a = 1, b = 0, c = 0, d = 1, e = 0, f = 0] = m

	return [a * x + c * y + e, b * x + d * y + f]
}

// 12pt is 16px; "abcdefghij" is 90px (9px a character); its em box runs 0.95 em above the baseline (15.2px below
// the box top) and 0.25 em below.
const EXTENT = { x0: 10, y0: 20, x1: 100, y1: 20 + 16 * 1.2 }

describe("WordArt warps outside presentations", () => {
	it("reads a Word shape's warp from wps:bodyPr, and leaves its text box story's warp to the host", () => {
		const document = xml(`<wps:bodyPr ${NS}>${ARCH}</wps:bodyPr>`)
		const conversion = wordArt(`<wps:bodyPr>${ARCH}</wps:bodyPr>`)

		expect(readWarp(drawingReader(document), document.documentElement())).toEqual({
			preset: "textArchUp",
			adjust: new Map([["adj", 10800000]])
		})
		expect(conversion.list.texts[0]?.kind).toBe("story")
		expect(conversion.approximateWarps).toEqual([])
	})

	it("reads no warp for textNoShape or a body without one", () => {
		expect(wordArt('<wps:bodyPr><a:prstTxWarp prst="textNoShape"><a:avLst/></a:prstTxWarp></wps:bodyPr>').approximateWarps).toEqual([])
		expect(wordArt("<wps:bodyPr/>").approximateWarps).toEqual([])
		expect(sheetShape("<a:bodyPr/>").list.texts[0]).not.toHaveProperty("warp")
	})

	it("reports curved, unknown and sideways warps on a sheet shape as approximated, straight-path ones as exact", () => {
		const plain = sheetShape('<a:bodyPr><a:prstTxWarp prst="textPlain"><a:avLst/></a:prstTxWarp></a:bodyPr>')
		const slant = sheetShape('<a:bodyPr><a:prstTxWarp prst="textSlantUp"><a:avLst/></a:prstTxWarp></a:bodyPr>')
		const arch = sheetShape(`<a:bodyPr>${ARCH}</a:bodyPr>`)
		const wave = sheetShape('<a:bodyPr><a:prstTxWarp prst="textWave1"><a:avLst/></a:prstTxWarp></a:bodyPr>')
		const unknown = sheetShape('<a:bodyPr><a:prstTxWarp prst="notAWarp"><a:avLst/></a:prstTxWarp></a:bodyPr>')
		const sideways = sheetShape('<a:bodyPr vert="vert"><a:prstTxWarp prst="textPlain"><a:avLst/></a:prstTxWarp></a:bodyPr>')

		expect(plain.list.texts[0]?.kind === "body" ? plain.list.texts[0].warp?.preset : undefined).toBe("textPlain")
		expect(plain.approximateWarps).toEqual([])
		expect(slant.approximateWarps).toEqual([])
		expect(arch.approximateWarps).toEqual(["textArchUp"])
		expect(wave.approximateWarps).toEqual(["textWave1"])
		expect(unknown.approximateWarps).toEqual(["notAWarp"])
		expect(sideways.approximateWarps).toEqual(["textPlain"])
	})

	it("tells the straight, parallel presets from the ones one affine map only fits", () => {
		for (const preset of ["textPlain", "textSlantUp", "textSlantDown"])
			expect(warpApproximated(warp(preset), 200, 100), preset).toBe(false)

		for (const preset of [
			"textArchDown",
			"textCircle",
			"textInflate",
			"textDeflateInflate",
			"textDeflateInflateDeflate",
			"textChevron",
			"textTriangle",
			"textFadeRight",
			"textWave1"
		])
			expect(warpApproximated(warp(preset), 200, 100), preset).toBe(true)

		// Unknown presets and empty text rectangles are drawn straight.
		expect(warpApproximated(warp("notAWarp"), 200, 100)).toBe(true)
		expect(warpApproximated(warp("textPlain"), 200, 0)).toBe(true)
		expect(warpApproximated(warp("textPlain"), 0, 100)).toBe(true)
	})

	it("leaves text straight where the fit would collapse it onto a line, and reports it", () => {
		// textButton's top and bottom arcs share their end points: their fit has no height.
		expect(fitWarp(warp("textButton"), [0, 0, 200, 100], 200, 100)).toBeUndefined()
		expect(warpApproximated(warp("textButton"), 200, 100)).toBe(true)
		expect(fitWarp(warp("textPlain"), [0, 0, 200, 100], 200, 100)).toBeDefined()
	})

	it("evaluates a warp's paths once per text rectangle size", () => {
		const plain = warp("textSlantUp")
		const paths = warpPaths(plain, 200, 100)

		expect(paths).toBeDefined()
		expect(warpPaths(plain, 200, 100)).toBe(paths)
		expect(warpApproximated(plain, 200, 100)).toBe(false)
		expect(warpPaths(plain, 200, 100)).toBe(paths)

		const wider = warpPaths(plain, 400, 100)

		expect(wider).not.toBe(paths)
		expect(wider?.[0]?.[2]).toBeCloseTo(2 * (paths?.[0]?.[2] ?? 0), 6)
		expect(warpPaths(warp("textSlantUp"), 200, 100)).toEqual(paths)
	})

	it("reads a DrawingML body's warp from its own a:bodyPr", () => {
		const document = xml(
			`<dsp:drawing ${NS}><dsp:spTree><dsp:sp><dsp:spPr>${XFRM}<a:prstGeom prst="rect"/></dsp:spPr>` +
				`<dsp:txBody><a:bodyPr>${ARCH}</a:bodyPr><a:p><a:r><a:t>Arch</a:t></a:r></a:p></dsp:txBody></dsp:sp></dsp:spTree></dsp:drawing>`
		)
		const text = convertSmartArt(context(), document, 200 * EMU, 100 * EMU)?.list.texts[0]

		expect(text?.kind).toBe("body")
		expect(text?.kind === "body" ? text.warp?.preset : undefined).toBe("textArchUp")
		expect(convertSmartArt(context(), document, 200 * EMU, 100 * EMU)?.approximateWarps).toEqual(["textArchUp"])
	})

	it("fits a warp over every column of a multi-column body", () => {
		// 9px a character at 16px; seven 19.2px lines fill five in the first 100px column and two in the second.
		const measure: BodyMeasure = (text, _run, px) => (text.length * 9 * px) / 16
		const box = [10, 20, 200, 100] as const
		const frame = bodyFrame(
			body({ columns: 2 }),
			Array.from({ length: 7 }, () => paragraph("ab")),
			box,
			{ left: 1000 },
			measure
		)

		if (frame === null) throw new Error("no frame")

		const lines = placeLines(frame, measure)

		expect(lines.map(placed => placed.line.column)).toEqual([0, 0, 0, 0, 0, 1, 1])
		expect(lines[5]?.baseline).toBeCloseTo(lines[0]?.baseline ?? 0, 6)
		expect(lines[5]?.pieces[0]?.x).toBeCloseTo(110, 6)

		const matrix = bodyWarp(warp("textPlain"), lines, box, "horz")

		if (matrix === undefined) throw new Error("no warp")

		const top = (lines[0]?.baseline ?? 0) - 16 * 0.95
		const bottom = (lines[4]?.baseline ?? 0) + 16 * 0.25

		expect(apply(matrix, 10, top)[0]).toBeCloseTo(10, 6)
		expect(apply(matrix, 10, top)[1]).toBeCloseTo(20, 6)
		expect(apply(matrix, 128, bottom)[0]).toBeCloseTo(210, 6)
		expect(apply(matrix, 128, bottom)[1]).toBeCloseTo(120, 6)
	})

	it("draws a body in an empty text rectangle straight, as reported", () => {
		const measure: BodyMeasure = (text, _run, px) => (text.length * 9 * px) / 16
		const box = [10, 20, 200, 0] as const
		const frame = bodyFrame(body(), [paragraph("abc")], box, { left: 1000 }, measure)

		if (frame === null) throw new Error("no frame")

		expect(bodyWarp(warp("textPlain"), placeLines(frame, measure), box, "horz")).toBeUndefined()
		expect(warpApproximated(warp("textPlain"), 200, 0)).toBe(true)
	})

	it("stretches a textPlain body over its whole text rectangle in the canvas painter", () => {
		expect(textTransforms(drawing(undefined))).toEqual([[1, 0, 0, 1, 0, 0]])

		const [transform = IDENTITY] = textTransforms(drawing(warp("textPlain")))
		const [left, top] = apply(transform, EXTENT.x0, EXTENT.y0)
		const [right, bottom] = apply(transform, EXTENT.x1, EXTENT.y1)

		expect(left).toBeCloseTo(10, 6)
		expect(top).toBeCloseTo(20, 6)
		expect(right).toBeCloseTo(210, 6)
		expect(bottom).toBeCloseTo(120, 6)
	})

	it("slants a textSlantUp body: its right end rises", () => {
		const [transform = IDENTITY] = textTransforms(drawing(warp("textSlantUp")))
		const [, leftBaseline] = apply(transform, EXTENT.x0, EXTENT.y1)
		const [, rightBaseline] = apply(transform, EXTENT.x1, EXTENT.y1)

		expect(rightBaseline).toBeLessThan(leftBaseline - 10)
	})

	it("draws a sideways, hostile or unknown warp straight", () => {
		const hostile = { preset: "__proto__", adjust: { get: () => 1 } } as unknown as TextWarp

		expect(textTransforms(drawing(warp("textPlain"), { vertical: "vert" }))[0]?.[1]).toBeCloseTo(1, 6)
		expect(textTransforms(drawing(hostile))).toEqual([[1, 0, 0, 1, 0, 0]])
		expect(textTransforms(drawing(warp("notAWarp")))).toEqual([[1, 0, 0, 1, 0, 0]])
		expect(textTransforms(drawing({ preset: "textPlain", adjust: "x" } as unknown as TextWarp))[0]?.[0]).toBeCloseTo(200 / 90, 6)
	})

	it("concatenates the same warp in the PDF painter", async () => {
		const concat: (readonly number[])[] = []
		// 562.5/1000 em: 9px a character at 16px, as the canvas recorder measures.
		const fonts = {
			prepare: () => undefined,
			shape: (_text: string, start: number, end: number) => ({ runs: [], width: (end - start) * 562.5 })
		}
		const page: object = new Proxy(
			{},
			{
				get: (_target, key) =>
					key === "concat"
						? (m: readonly number[]) => {
								concat.push(m)

								return page
							}
						: () => page
			}
		)
		const { shadows: _shadows, ...data } = drawing(warp("textPlain"))

		await paintDrawingPdf(
			{
				page: page as PdfPage,
				fonts: fonts as unknown as PdfFontSet,
				image: () => Promise.resolve(undefined),
				defaultFamily: "Arial"
			},
			data,
			[1, 0, 0, 1, 0, 0]
		)

		const [canvas = IDENTITY] = textTransforms(drawing(warp("textPlain")))
		const fitted = concat.at(-1) ?? IDENTITY

		for (let k = 0; k < 6; k++) expect(fitted[k]).toBeCloseTo(canvas[k] ?? 0, 6)
	})
})
