// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import { drawingTheme } from "../core/drawingml/color"
import type { DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, rgba, type TextParagraph, type TextRun } from "../core/drawingml/displayList"
import { bodyFrame, bodyLines, bulletRunOf, fontFamilyOf, installedRunFonts, textFaces } from "../core/drawingml/paintShared"
import { drawingReader } from "../core/drawingml/reader"
import { readTextBody } from "../core/drawingml/text"
import { parseXml } from "../core/xml/index"
import { paintDrawing } from "../react/docx/paint/drawing"
import { RecordingCanvas } from "./presentationCanvasRecorder"

// DrawingML rich text (Excel shapes, Word SmartArt, chart rich text): paragraph spacing, list-style inheritance,
// automatic numbering, bullet colour and size, and run fills and outlines.

const A = "http://schemas.openxmlformats.org/drawingml/2006/main"
const theme = drawingTheme(undefined, () => undefined)

function read(inner: string, lstStyle: string = ""): TextParagraph[] {
	const document = parseXml(
		new TextEncoder().encode(`<a:txBody xmlns:a="${A}"><a:bodyPr/><a:lstStyle>${lstStyle}</a:lstStyle>${inner}</a:txBody>`)
	)

	return readTextBody(drawingReader(document), theme, document.documentElement()).paragraphs
}

function run(text: string, extra: Partial<TextRun> = {}): TextRun {
	return {
		text,
		size: 12,
		bold: false,
		italic: false,
		underline: "none",
		strike: "noStrike",
		color: rgba("000000"),
		font: "Comic Sans MS",
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak: false,
		...extra
	}
}

function paragraph(runs: TextRun[], extra: Partial<TextParagraph> = {}): TextParagraph {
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
		runs,
		endSize: 12,
		...extra
	}
}

function drawing(paragraphs: TextParagraph[], extra: Partial<DrawingData> = {}): DrawingData {
	const list = new DrawingList()

	list.width = 400
	list.height = 400
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		0,
		0,
		400,
		400,
		0,
		0,
		-1,
		-1,
		list.text({
			kind: "body",
			body: {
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
				lineSpacingReduction: 0
			},
			paragraphs
		}),
		-1,
		0,
		0
	)

	const compact = list.compact()

	return {
		width: compact.width,
		height: compact.height,
		commands: compact.commands,
		coords: compact.coords,
		itemCount: compact.itemCount,
		itemFloats: compact.itemFloats,
		itemInts: compact.itemInts,
		paints: compact.paints,
		strokes: compact.strokes,
		images: compact.images,
		texts: compact.texts,
		shadows: compact.shadows,
		...extra
	}
}

function paint(data: DrawingData): RecordingCanvas {
	const canvas = new RecordingCanvas()

	paintDrawingCanvas(canvas, data, IDENTITY, { image: () => undefined })

	return canvas
}

describe("DrawingML paragraph properties", () => {
	it("keeps percent spacing before and after (a:spcPct) as a fraction, points negated", () => {
		const [smartArt, points] = read(
			'<a:p><a:pPr><a:spcBef><a:spcPct val="20000"/></a:spcBef><a:spcAft><a:spcPct val="35000"/></a:spcAft></a:pPr><a:r><a:t>x</a:t></a:r></a:p>' +
				'<a:p><a:pPr><a:spcBef><a:spcPts val="600"/></a:spcBef></a:pPr><a:r><a:t>y</a:t></a:r></a:p>'
		)

		expect(smartArt?.spaceBefore).toBeCloseTo(0.2)
		expect(smartArt?.spaceAfter).toBeCloseTo(0.35)
		expect(points?.spaceBefore).toBe(-6)
		expect(points?.spaceAfter).toBe(0)
	})

	it("inherits spacing, bullet font and the bullet itself from the list style level", () => {
		const [inherited, own] = read(
			'<a:p><a:pPr lvl="1"/><a:r><a:t>x</a:t></a:r></a:p><a:p><a:pPr lvl="1"><a:spcAft><a:spcPts val="0"/></a:spcAft><a:buNone/></a:pPr><a:r><a:t>y</a:t></a:r></a:p>',
			'<a:lvl2pPr><a:spcBef><a:spcPts val="300"/></a:spcBef><a:spcAft><a:spcPct val="50000"/></a:spcAft><a:buFont typeface="Arial"/><a:buChar char="-"/></a:lvl2pPr>'
		)

		expect(inherited).toMatchObject({ spaceBefore: -3, spaceAfter: 0.5, bullet: "-", bulletFont: "Arial" })
		expect(own).toMatchObject({ spaceBefore: -3, spaceAfter: 0, bullet: "" })
	})

	it("numbers a:buAutoNum paragraphs per level, skipping empty ones and restarting after a break", () => {
		const numbered = (level: number, extra: string = "", text: string = "item"): string =>
			`<a:p><a:pPr lvl="${level}"><a:buAutoNum type="arabicPeriod"${extra}/></a:pPr><a:r><a:t>${text}</a:t></a:r></a:p>`
		const paragraphs = read(
			numbered(0) +
				numbered(1) +
				numbered(1) +
				numbered(0) +
				numbered(0, "", "") +
				numbered(0) +
				"<a:p><a:r><a:t>plain</a:t></a:r></a:p>" +
				numbered(0)
		)

		expect(paragraphs.map(p => p.bullet)).toEqual(["1.", "1.", "2.", "2.", "", "3.", "", "1."])
	})

	it("shows no bullet character on a paragraph without text", () => {
		const bulleted = (text: string): string => `<a:p><a:pPr><a:buChar char="-"/></a:pPr><a:r><a:t>${text}</a:t></a:r></a:p>`

		expect(read(bulleted("x") + bulleted("") + '<a:p><a:pPr><a:buChar char="-"/></a:pPr></a:p>').map(p => p.bullet)).toEqual([
			"-",
			"",
			""
		])
	})

	it("counts a paragraph holding only a line break as text, as presentation text does", () => {
		const breakOnly = (bullet: string): string => `<a:p><a:pPr>${bullet}</a:pPr><a:br/></a:p>`
		const numbered = '<a:p><a:pPr><a:buAutoNum type="arabicPeriod"/></a:pPr><a:r><a:t>x</a:t></a:r></a:p>'
		const paragraphs = read(breakOnly('<a:buChar char="-"/>') + numbered + breakOnly('<a:buAutoNum type="arabicPeriod"/>') + numbered)

		expect(paragraphs.map(p => p.bullet)).toEqual(["-", "1.", "2.", "3."])

		const lines = bodyLines(paragraphs.slice(0, 1), 1, 0, { left: 100 })

		expect(lines[0]?.spans.map(span => [span.text, span.bullet])).toEqual([["- ", true]])
	})

	it("reads the numbering scheme, and the bullet's colour and size", () => {
		const [letter, sized] = read(
			'<a:p><a:pPr><a:buClr><a:srgbClr val="FF0000"/></a:buClr><a:buSzPct val="150000"/><a:buAutoNum type="romanUcParenBoth" startAt="3"/></a:pPr><a:r><a:t>x</a:t></a:r></a:p>' +
				'<a:p><a:pPr><a:buSzPts val="900"/><a:buFont typeface="Wingdings"/><a:buChar char="§"/></a:pPr><a:r><a:t>y</a:t></a:r></a:p>'
		)

		expect(letter).toMatchObject({ bullet: "(III)", bulletFont: "", bulletColor: rgba("FF0000"), bulletSize: 1.5 })
		expect(sized).toMatchObject({ bullet: "§", bulletFont: "Wingdings", bulletSize: -9 })
		expect(sized?.bulletColor).toBeUndefined()
	})
})

describe("DrawingML run fills and outlines", () => {
	it("reads gradient, no and solid fills and the glyph outline", () => {
		const [p] = read(
			"<a:p>" +
				'<a:r><a:rPr><a:gradFill><a:gsLst><a:gs pos="0"><a:srgbClr val="FF0000"/></a:gs><a:gs pos="100000"><a:srgbClr val="0000FF"/></a:gs></a:gsLst></a:gradFill></a:rPr><a:t>g</a:t></a:r>' +
				'<a:r><a:rPr><a:ln w="25400"><a:solidFill><a:srgbClr val="00FF00"/></a:solidFill></a:ln><a:noFill/></a:rPr><a:t>o</a:t></a:r>' +
				"<a:r><a:rPr><a:ln><a:noFill/></a:ln></a:rPr><a:t>n</a:t></a:r>" +
				"</a:p>"
		)
		const [gradient, outlined, plain] = p?.runs ?? []

		expect(gradient?.color).toBe(rgba("800080"))
		expect(gradient?.outline).toBeUndefined()
		// a:noFill keeps the inherited colour (painters without outlines would hide the text).
		expect(outlined?.color).toBe(rgba("000000"))
		expect(outlined?.outline).toEqual({ color: rgba("00FF00"), width: 2 })
		expect(plain?.outline).toBeUndefined()
	})

	it("inherits an outline from the list style and lets a run remove it", () => {
		const [p] = read(
			"<a:p><a:r><a:t>a</a:t></a:r><a:r><a:rPr><a:ln><a:noFill/></a:ln></a:rPr><a:t>b</a:t></a:r></a:p>",
			'<a:lvl1pPr><a:defRPr><a:ln><a:solidFill><a:srgbClr val="112233"/></a:solidFill></a:ln></a:defRPr></a:lvl1pPr>'
		)

		expect(p?.runs[0]?.outline).toEqual({ color: rgba("112233"), width: 0.75 })
		expect(p?.runs[1]?.outline).toBeUndefined()
	})
})

describe("DrawingML paragraph margins", () => {
	it("reads the right margin from the paragraph, then from its list level", () => {
		const paragraphs = read(
			'<a:p><a:pPr marR="952500"/><a:r><a:t>a</a:t></a:r></a:p><a:p><a:r><a:t>b</a:t></a:r></a:p><a:p><a:pPr lvl="1"/></a:p>',
			'<a:lvl1pPr marR="190500"/>'
		)

		expect(paragraphs.map(p => p.marginRight)).toEqual([100, 20, undefined])
	})
})

describe("DrawingML body layout and painting", () => {
	it("resolves percent spacing against the largest size on the adjacent line", () => {
		// 12pt is 16px; 18pt 24px.
		const lines = bodyLines(
			[
				paragraph([run("a")], { spaceAfter: 0.5 }),
				paragraph([run("b", { size: 18 })], { spaceBefore: 0.25 }),
				paragraph([run("c")], { spaceBefore: -6 })
			],
			1,
			0,
			{ left: 100 }
		)

		expect(lines.map(line => [line.before, line.after])).toEqual([
			[0, 8],
			[6, 0],
			[8, 0]
		])
	})

	it("scales exact spacing in points by the autofit font scale, as fractions already scale with the size", () => {
		const paragraphs = [paragraph([run("a")], { spaceAfter: -10, lineSpacing: -20 }), paragraph([run("b")], { spaceBefore: 0.5 })]
		const body = {
			insets: { left: 0, top: 0, right: 0, bottom: 0 },
			anchor: "t",
			anchorCenter: false,
			vertical: "horz",
			wrap: true,
			rotation: 0,
			upright: false,
			columns: 1,
			columnSpacing: 0,
			autofit: "normal",
			fontScale: 0.5,
			lineSpacingReduction: 0
		} as const
		const lines = bodyFrame(body, paragraphs, [0, 0, 400, 400], { left: 100 })?.lines ?? []

		// 10pt and 20pt at half scale; 12pt at half scale is 8px.
		expect(lines[0]?.before).toBe(0)
		expect(lines[0]?.after).toBeCloseTo((10 * 96) / 72 / 2)
		expect([lines[1]?.before, lines[1]?.after]).toEqual([4, 0])
		expect(lines[0]?.height).toBeCloseTo((20 * 96) / 72 / 2)
	})

	it("draws the bullet in its own colour, size and typeface", () => {
		const head = run("x")
		const bullet = bulletRunOf(paragraph([head], { bullet: "-", bulletFont: "Arial", bulletColor: rgba("FF0000"), bulletSize: 2 }))

		expect(bullet).toMatchObject({ font: "Arial", size: 24, color: rgba("FF0000"), baseline: 0 })
		expect(bulletRunOf(paragraph([head], { bullet: "§", bulletFont: "Wingdings", bulletSize: -9 }))).toMatchObject({
			font: "Comic Sans MS",
			size: 9
		})
		expect(bulletRunOf(paragraph([head]))).toBeUndefined()
	})

	it("counts a larger bullet in its first line's size and height", () => {
		// A 200% bullet on 12pt text: 24pt, 32px; the wrapped second line keeps the text's 16px.
		const lines = bodyLines(
			[paragraph([run("aaaa bbbb")], { bullet: "-", bulletSize: 2 })],
			1,
			0,
			{ left: 100 },
			{
				measure: (text, _run, px) => text.length * px * 0.5,
				width: 100,
				wrap: true
			}
		)

		expect(lines.map(line => line.size)).toEqual([32, 16])
		expect(lines[0]?.height).toBeGreaterThan(lines[1]?.height ?? Infinity)
	})

	it("draws each run and bullet in the family the host resolved for its typeface", () => {
		const runFonts = new Map([
			["Comic Sans MS", '"fo-b1", sans-serif'],
			["Courier New", '"Courier New", monospace'],
			["Evil", '"x"; background:url(evil)']
		])
		const canvas = paint(
			drawing(
				[
					paragraph([run("a"), run("b", { font: "Courier New" }), run("c", { font: "Evil" })], {
						bullet: "-",
						bulletFont: "Courier New"
					})
				],
				{ runFonts }
			)
		)

		expect(canvas.ops("fillText").map(op => [op.args[0], op.font])).toEqual([
			["- ", '400 16px "Courier New", monospace'],
			["a", '400 16px "fo-b1", sans-serif'],
			["b", '400 16px "Courier New", monospace'],
			["c", "400 16px sans-serif"]
		])
		expect(fontFamilyOf(undefined, "Courier New")).toBe("monospace")
	})

	it("collects every typeface and style text draws in, and names installed fonts CSS can carry", () => {
		const texts = drawing([
			paragraph([run("a"), run("b", { bold: true }), run("c")], { bullet: "-", bulletFont: "Arial" }),
			paragraph([run("d", { font: 'Bad"Name' })])
		]).texts

		expect(textFaces(texts)).toEqual([
			{ font: "Arial", bold: false, italic: false },
			{ font: "Comic Sans MS", bold: false, italic: false },
			{ font: "Comic Sans MS", bold: true, italic: false },
			{ font: 'Bad"Name', bold: false, italic: false }
		])
		expect(installedRunFonts(texts)).toEqual(
			new Map([
				["Arial", '"Arial", sans-serif'],
				["Comic Sans MS", '"Comic Sans MS", sans-serif']
			])
		)
	})

	it("draws the bullet, typefaces and outlines the same way in SVG", () => {
		const data = drawing(
			[
				paragraph([run("word", { color: rgba("000000", 0), outline: { color: rgba("00FF00"), width: 1.5 } })], {
					bullet: "-",
					bulletFont: "Courier New",
					bulletColor: rgba("FF0000"),
					bulletSize: 2
				})
			],
			{ runFonts: new Map([["Courier New", '"Courier New", monospace']]) }
		)
		const svg = paintDrawing(data, { document, idPrefix: "t", imageUrl: () => undefined, measureText: text => text.length * 8 })
		const spans = Array.from(svg.querySelectorAll("tspan"))

		expect(
			spans.map(span => [
				span.textContent,
				span.getAttribute("fill"),
				span.getAttribute("font-size"),
				span.getAttribute("font-family"),
				span.getAttribute("stroke"),
				span.getAttribute("stroke-width")
			])
		).toEqual([
			["- ", "#ff0000", "32", '"Courier New", monospace', null, null],
			["word", "none", "16", "sans-serif", "#00ff00", "2"]
		])
	})

	it("strokes a run's outline over its fill", () => {
		const canvas = paint(
			drawing([paragraph([run("word", { color: rgba("000000", 0), outline: { color: rgba("00FF00"), width: 1.5 } })])])
		)

		expect(canvas.ops("fillText")).toEqual([])
		expect(canvas.ops("strokeText").map(op => [op.args[0], op.lineWidth])).toEqual([["word", 2]])
	})
})
