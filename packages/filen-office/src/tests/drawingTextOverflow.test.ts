import { describe, expect, it, vi } from "vitest"
import { paintDrawingCanvas, patternMask } from "../core/drawingml/canvas"
import { drawingTheme } from "../core/drawingml/color"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import {
	DrawingList,
	IDENTITY,
	ItemKind,
	PATTERN_PRESETS,
	rgba,
	type TextBodyProps,
	type TextParagraph,
	type TextRun,
	type TextWarp
} from "../core/drawingml/displayList"
import { bodyFrame, ELLIPSIS, placeLines, warpedBody, type BodyMeasure } from "../core/drawingml/paintShared"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import { drawingReader } from "../core/drawingml/reader"
import { convertGraphic, type ShapeContext } from "../core/drawingml/shape"
import { readBodyProps } from "../core/drawingml/text"
import { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import { PdfWriter } from "../core/pdfwrite/writer"
import { parseXml, type XmlDocument } from "../core/xml/index"
import { RecordingCanvas } from "./presentationCanvasRecorder"
import { nodeFontAssets, pdfBytes } from "./sheetPdfFixtures"

// a:bodyPr vertOverflow and horzOverflow on DrawingML text bodies, and the preset pattern masks.

const NS = [
	'xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"',
	'xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing"'
].join(" ")

const EMU = 9525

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

// 9px a character at 12pt (16px); a line is 19.2px high.
const measure: BodyMeasure = (text, _run, px) => ([...text].length * 9 * px) / 16

// Five one-word paragraphs in a 100 × 50 px box at (10, 20): two lines fit.
function frameOf(props: Partial<TextBodyProps>, words = ["alpha", "beta", "gamma", "delta", "omega"]) {
	return bodyFrame(
		body(props),
		words.map(word => paragraph(word)),
		[10, 20, 100, 50],
		{ left: 1000 },
		measure
	)
}

function shownText(props: Partial<TextBodyProps>, words?: string[]): string[] {
	const frame = frameOf(props, words)

	if (frame === null) throw new Error("no frame")

	return placeLines(frame, measure).map(line => line.pieces.map(piece => piece.text).join(""))
}

function drawing(props: Partial<TextBodyProps>, warp?: TextWarp): DrawingData {
	const list = new DrawingList()

	list.width = 120
	list.height = 80
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		10,
		20,
		100,
		50,
		0,
		0,
		-1,
		-1,
		list.text({
			kind: "body",
			body: body(props),
			paragraphs: ["alpha", "beta", "gamma"].map(word => paragraph(word)),
			...(warp === undefined ? {} : { warp })
		}),
		-1,
		0,
		0
	)

	return drawingDataOf(list)
}

describe("a:bodyPr vertOverflow and horzOverflow", () => {
	it("reads both attributes, overflow when absent or unknown", () => {
		const read = (attributes: string): TextBodyProps => {
			const document = xml(`<a:bodyPr ${NS} ${attributes}/>`)

			return readBodyProps(drawingReader(document), document.documentElement())
		}

		expect(read('vertOverflow="ellipsis" horzOverflow="clip"')).toMatchObject({
			verticalOverflow: "ellipsis",
			horizontalOverflow: "clip"
		})
		expect(read('vertOverflow="clip"').verticalOverflow).toBe("clip")
		expect(read("")).toMatchObject({ verticalOverflow: "overflow", horizontalOverflow: "overflow" })
		expect(read('vertOverflow="bogus" horzOverflow="ellipsis"')).toMatchObject({
			verticalOverflow: "overflow",
			horizontalOverflow: "overflow"
		})
	})

	it("carries them from a sheet shape's body into the display list", () => {
		const document = xml(
			`<a:graphicData ${NS} uri="x"><xdr:sp><xdr:nvSpPr/><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="952500" cy="476250"/></a:xfrm>` +
				'<a:prstGeom prst="rect"/></xdr:spPr><xdr:txBody><a:bodyPr vertOverflow="clip" horzOverflow="clip"/>' +
				"<a:p><a:r><a:t>Text</a:t></a:r></a:p></xdr:txBody></xdr:sp></a:graphicData>"
		)
		const text = convertGraphic(context(), document, document.documentElement(), 100 * EMU, 50 * EMU).list.texts[0]

		expect(text?.kind === "body" ? [text.body.verticalOverflow, text.body.horizontalOverflow] : undefined).toEqual(["clip", "clip"])
	})

	it("lets text spill past the box without either", () => {
		expect(shownText({})).toEqual(["alpha", "beta", "gamma", "delta", "omega"])
		expect(frameOf({})?.clip).toBeUndefined()
	})

	it("ends at the last line that fits with an ellipsis", () => {
		expect(shownText({ verticalOverflow: "ellipsis" })).toEqual(["alpha", `beta${ELLIPSIS}`])
		expect(frameOf({ verticalOverflow: "ellipsis" })?.clip).toEqual([10 - 100_000, 20, 110 + 100_000, 70])
	})

	it("drops characters until the ellipsis fits the line, trailing spaces too", () => {
		// "abcdefghijk" fills 99 of the 100px: the second line keeps ten characters and the ellipsis (99px).
		expect(shownText({ verticalOverflow: "ellipsis" }, ["one", "abcdefghijk", "three"])).toEqual(["one", `abcdefghij${ELLIPSIS}`])
		expect(shownText({ verticalOverflow: "ellipsis" }, ["one", "abcdefgh  ijk", "three"])[1]).toBe(`abcdefgh${ELLIPSIS}`)
	})

	it("fits a long unwrapped run's ellipsis in a logarithmic number of measures, the ellipsis measured with its text", () => {
		let calls = 0
		// Each character 9px, plus 6px once the ellipsis follows text (a kerning pair the sum of its parts misses).
		const kerned: BodyMeasure = (text, run, px) => {
			calls++

			return measure(text, run, px) + (text.length > 1 && text.endsWith(ELLIPSIS) ? 6 : 0)
		}
		const frame = bodyFrame(
			body({ verticalOverflow: "ellipsis", wrap: false }),
			[paragraph("one"), paragraph("x".repeat(100_000)), paragraph("three")],
			[10, 20, 100, 50],
			{ left: 1000 },
			kerned
		)
		const last = frame?.lines[1]

		expect(calls).toBeLessThan(100)
		// Ten characters and the ellipsis would be 105px with the pair; nine fit in the 100px column (96px).
		expect(last?.spans.map(span => span.text).join("")).toBe(`${"x".repeat(9)}${ELLIPSIS}`)
		expect(last?.width).toBe(96)
	})

	it("keeps a first line taller than the box, and adds nothing when everything fits", () => {
		const tall = bodyFrame(
			body({ verticalOverflow: "ellipsis" }),
			[paragraph("ab"), paragraph("cd")],
			[0, 0, 100, 10],
			{ left: 1000 },
			measure
		)

		expect(tall?.lines.map(line => line.spans.map(span => span.text).join(""))).toEqual([`ab${ELLIPSIS}`])
		expect(shownText({ verticalOverflow: "ellipsis" }, ["one", "two"])).toEqual(["one", "two"])
	})

	it("anchors the lines that remain", () => {
		const frame = frameOf({ verticalOverflow: "ellipsis", anchor: "b" })

		// Two 19.2px lines anchored to the bottom of the 50px rectangle.
		expect(frame?.top).toBeCloseTo(20 + 50 - 2 * 19.2, 6)
	})

	it("clips at the text rectangle's sides each attribute names", () => {
		expect(frameOf({ verticalOverflow: "clip" })?.clip).toEqual([10 - 100_000, 20, 110 + 100_000, 70])
		expect(frameOf({ horizontalOverflow: "clip" })?.clip).toEqual([10, 20 - 100_000, 110, 70 + 100_000])
		expect(
			frameOf({ verticalOverflow: "clip", horizontalOverflow: "clip", insets: { left: 5, top: 4, right: 5, bottom: 4 } })?.clip
		).toEqual([15, 24, 105, 66])
		expect(shownText({ verticalOverflow: "clip" })).toHaveLength(5)
	})

	it("lays a warped body out whole, and cuts it when the warp does not apply", () => {
		const words = ["alpha", "beta", "gamma", "delta", "omega"].map(word => paragraph(word))
		const warp: TextWarp = { preset: "textArchUp", adjust: new Map() }
		const shown = (props: Partial<TextBodyProps>, textWarp: TextWarp | undefined): string[] =>
			warpedBody(body(props), words, textWarp, [10, 20, 100, 50], { left: 1000 }, measure)?.lines.map(line =>
				line.pieces.map(piece => piece.text).join("")
			) ?? []

		expect(shown({ verticalOverflow: "ellipsis" }, warp)).toEqual(["alpha", "beta", "gamma", "delta", "omega"])
		expect(shown({ verticalOverflow: "ellipsis" }, undefined)).toEqual(["alpha", `beta${ELLIPSIS}`])
		// Turned text is not warped: cut as an unwarped body (five lines fit the turned 50 × 100 px rectangle).
		const turned = { verticalOverflow: "ellipsis", vertical: "vert" } as const

		words.push(...["one", "two", "three"].map(word => paragraph(word)))
		expect(shown(turned, warp)).toEqual(shown(turned, undefined))
		expect(shown(turned, warp)).toHaveLength(5)
	})

	it("lays out a body whose warp does not apply once, charging its runs to the budget once", () => {
		const words = ["alpha", "beta", "gamma", "delta", "omega"].map(word => paragraph(word))
		const run = (textWarp: TextWarp | undefined, paragraphs = words) => {
			let calls = 0
			const counting: BodyMeasure = (text, textRun, px) => {
				calls++

				return measure(text, textRun, px)
			}
			const budget = { left: 1000 }
			const lines =
				warpedBody(body({ verticalOverflow: "ellipsis" }), paragraphs, textWarp, [10, 20, 100, 50], budget, counting)?.lines.map(
					line => line.pieces.map(piece => piece.text).join("")
				) ?? []

			return { lines, calls, spent: 1000 - budget.left }
		}
		const plain = run(undefined)

		// An unknown preset is cut as an unwarped body, measured and charged exactly as one.
		expect(run({ preset: "textNotAPreset", adjust: new Map() })).toEqual(plain)

		// A known warp whose fit fails (no text to place) hands back the runs its whole layout spent.
		const blank = [paragraph(""), paragraph("")]

		expect(run({ preset: "textArchUp", adjust: new Map() }, blank).spent).toBe(run(undefined, blank).spent)
	})

	it("clips the canvas painter's text to the rectangle", () => {
		const clipped = new RecordingCanvas()

		paintDrawingCanvas(clipped, drawing({ verticalOverflow: "clip", horizontalOverflow: "clip" }), IDENTITY, { image: () => undefined })

		expect(clipped.ops("rect").map(op => op.args)).toEqual([[10, 20, 100, 50]])
		expect(clipped.ops("clip")).toHaveLength(1)
		expect(clipped.ops("fillText")).toHaveLength(3)

		const spilling = new RecordingCanvas()

		paintDrawingCanvas(spilling, drawing({}), IDENTITY, { image: () => undefined })

		expect(spilling.ops("clip")).toHaveLength(0)
	})
})

// The drawing printed through the PDF painter: the page's content stream (uncompressed), and the texts the painter
// asked the font set to prepare.
async function pdfOf(data: DrawingData): Promise<{ text: string; prepared: string[] }> {
	const writer = await PdfWriter.create({ deterministic: true, deflate: null })
	const fonts = new PdfFontSet({ assets: nodeFontAssets })
	const prepare = vi.spyOn(fonts, "prepare")
	const pdfPage = writer.beginPage(200, 200)
	const { shadows: _shadows, textFonts: _textFonts, runFonts: _runFonts, ...rest } = data

	await paintDrawingPdf(
		{ page: pdfPage, fonts, image: () => Promise.resolve(undefined), defaultFamily: "Arial" },
		rest,
		[1, 0, 0, 1, 0, 0]
	)
	await writer.endPage(pdfPage)

	const text = Buffer.from(pdfBytes((await writer.finish()).parts)).toString("latin1")
	const prepared = prepare.mock.calls.map(call => call[0])

	fonts.close()

	return { text, prepared }
}

describe("a:bodyPr overflow in the PDF painter", () => {
	it("clips the text to the rectangle inside the item's saved state, not when warped", async () => {
		const clipped = await pdfOf(drawing({ verticalOverflow: "clip", horizontalOverflow: "clip" }))

		expect(clipped.text).toMatch(/\nq\n(?:(?!\nQ\n)[\s\S])*\n10 20 100 50 re\nW n\n(?:(?!\nQ\n)[\s\S])*BT/)

		const warped = await pdfOf(
			drawing({ verticalOverflow: "clip", horizontalOverflow: "clip" }, { preset: "textPlain", adjust: new Map() })
		)

		expect(warped.text).not.toContain("10 20 100 50 re\nW n")

		const spilling = await pdfOf(drawing({}))

		expect(spilling.text).not.toMatch(/re\nW n/)
	})

	it("loads the ellipsis glyph before measuring a body that may end with one", async () => {
		const cut = await pdfOf(drawing({ verticalOverflow: "ellipsis" }))

		expect(cut.prepared.slice(0, cut.prepared.indexOf("gamma") + 2)).toContain(ELLIPSIS)
		// The ToUnicode CMap maps the shown ellipsis glyph back to U+2026.
		expect(cut.text).toMatch(/<[0-9A-F]+> <2026>/)

		const plain = await pdfOf(drawing({ verticalOverflow: "clip" }))

		expect(plain.prepared).not.toContain(ELLIPSIS)
		expect(plain.text).not.toMatch(/<[0-9A-F]+> <2026>/)
	})
})

describe("preset pattern masks", () => {
	it("has an 8x8 mask for every ST_PresetPatternVal", () => {
		for (const preset of PATTERN_PRESETS) expect(patternMask(preset), preset).toHaveLength(64)

		expect(patternMask("notAPattern")).toBeUndefined()
	})

	it("draws plaid, sphere, weave, divot, shingle and wave as their hatch bitmaps", () => {
		const rows = (preset: string): string[] => {
			const mask = patternMask(preset) ?? new Uint8Array(64)

			return Array.from({ length: 8 }, (_, y) => [...mask.subarray(y * 8, y * 8 + 8)].join(""))
		}

		expect(rows("plaid")).toEqual(["10101010", "01010101", "10101010", "01010101", "11110000", "11110000", "11110000", "11110000"])
		expect(rows("wave")).toEqual(["00000000", "00011000", "00100101", "11000000", "00000000", "00011000", "00100101", "11000000"])
		expect(rows("divot")).toEqual(["00000000", "00010000", "00001000", "00010000", "00000000", "10000000", "00000001", "10000000"])
		expect(rows("shingle")[0]).toBe("00000011")
		expect(rows("weave")[0]).toBe("10001000")
		expect(rows("sphere")[0]).toBe("01110111")
	})
})

describe("DrawingML body text rectangle and anchoring", () => {
	const spaced = (text: string, spaceAfter: number): TextParagraph => ({ ...paragraph(text), spaceAfter })
	const top = (paragraphs: TextParagraph[], anchor: TextBodyProps["anchor"]): number | undefined =>
		bodyFrame(body({ anchor }), paragraphs, [0, 0, 100, 100], { left: 1000 }, measure)?.top

	it("leaves the space after the last paragraph out of the anchored height", () => {
		for (const anchor of ["ctr", "b"] as const) {
			expect(top([spaced("one", 0.5)], anchor)).toBe(top([spaced("one", 0)], anchor))
			// Between paragraphs it still counts: 8px.
			expect(top([spaced("one", 0.5), spaced("two", 0.5)], anchor)).toBeCloseTo(
				(top([spaced("one", 0), spaced("two", 0)], anchor) ?? Number.NaN) - (anchor === "ctr" ? 4 : 8),
				6
			)
		}
	})

	it("keeps a line in its column when only the space after it does not fit", () => {
		const columns = (height: number): number[] | undefined =>
			bodyFrame(body({ columns: 2 }), [spaced("a", 1), spaced("b", 1)], [0, 0, 200, height], { left: 1000 }, measure)?.lines.map(
				line => line.column
			)

		// Two 19.2px lines 16px apart are 54.4px high.
		expect(columns(55)).toEqual([0, 0])
		expect(columns(54)).toEqual([0, 1])
	})

	it("takes the insets of sideways text off the shape's own sides", () => {
		const insets = { left: 1, top: 2, right: 3, bottom: 4 }
		// The clip rectangle's corners in the shape (100 × 50 at 10, 20), turned back about its centre.
		const sides = (vertical: TextBodyProps["vertical"], rotation: number = 0): number[] => {
			const frame = frameOf({ vertical, rotation, insets, verticalOverflow: "clip", horizontalOverflow: "clip" })

			if (frame?.clip === undefined) throw new Error("no clip")

			const [left, topEdge, right, bottom] = frame.clip
			const radians = ((frame.rotation - rotation) * Math.PI) / 180
			const turned = [
				[left, topEdge],
				[right, bottom]
			].map(([x = 0, y = 0]) => [
				frame.cx + (x - frame.cx) * Math.cos(radians) - (y - frame.cy) * Math.sin(radians),
				frame.cy + (x - frame.cx) * Math.sin(radians) + (y - frame.cy) * Math.cos(radians)
			])
			const xs = turned.map(point => point[0] ?? 0)
			const ys = turned.map(point => point[1] ?? 0)

			return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)].map(value => Math.round(value * 1e6) / 1e6)
		}

		expect(sides("horz")).toEqual([11, 22, 107, 66])
		expect(sides("vert")).toEqual([11, 22, 107, 66])
		expect(sides("vert270")).toEqual([11, 22, 107, 66])
		expect(sides("vert", 90)).toEqual([11, 22, 107, 66])
		expect(sides("horz", 90)).toEqual([11, 22, 107, 66])
	})
})
