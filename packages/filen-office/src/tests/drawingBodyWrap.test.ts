import { describe, expect, it } from "vitest"
import { paintDrawingCanvas } from "../core/drawingml/canvas"
import type { DrawingData } from "../core/drawingml/data"
import {
	DrawingList,
	IDENTITY,
	ItemKind,
	rgba,
	type TextAlign,
	type TextBodyProps,
	type TextParagraph,
	type TextRun
} from "../core/drawingml/displayList"
import { bodyLines } from "../core/drawingml/paintShared"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import type { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import type { PdfPage } from "../core/pdfwrite/page"
import { RECORDED_ADVANCE, RecordingCanvas } from "./presentationCanvasRecorder"

// DrawingML text bodies the host does not lay out (Excel shapes and text boxes, SmartArt drawings) wrap at their
// text rectangle in the canvas and PDF painters, justify and flow into columns.

function run(text: string, bold: boolean = false): TextRun {
	return {
		text,
		size: 12,
		bold,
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

function paragraph(runs: TextRun[], align: TextAlign = "l"): TextParagraph {
	return {
		align,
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

function drawing(paragraphs: TextParagraph[], width: number, height: number, props: Partial<TextBodyProps> = {}): DrawingData {
	const list = new DrawingList()

	list.width = width
	list.height = height
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		0,
		0,
		width,
		height,
		0,
		0,
		-1,
		-1,
		list.text({ kind: "body", body: body(props), paragraphs }),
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
		shadows: compact.shadows
	}
}

// Each fillText as [text, x, y].
function painted(data: DrawingData): [string, number, number][] {
	const canvas = new RecordingCanvas()

	paintDrawingCanvas(canvas, data, IDENTITY, { image: () => undefined })

	return canvas.ops("fillText").map(op => [String(op.args[0]), Number(op.args[1]), Number(op.args[2])])
}

// 12pt is 16px; a single line 1.2 em high puts the baseline 0.95 em below its top.
const LINE = 16 * 1.2
const FIRST = 16 * 0.95

describe("DrawingML body text wrapping", () => {
	it("wraps a paragraph at the text rectangle's width in the canvas painter", () => {
		// 9px a character: "aaa bbb" is 63px, "aaa bbb ccc" 99px.
		expect(painted(drawing([paragraph([run("aaa bbb ccc")])], 80, 100))).toEqual([
			["aaa bbb", 0, FIRST],
			["ccc", 0, FIRST + LINE]
		])
	})

	it("keeps one line per paragraph when the body does not wrap", () => {
		expect(painted(drawing([paragraph([run("aaa bbb ccc")])], 80, 100, { wrap: false }))).toEqual([["aaa bbb ccc", 0, FIRST]])
	})

	it("keeps a word split across runs together and breaks a word wider than the line between characters", () => {
		expect(painted(drawing([paragraph([run("aaa b"), run("bb ccc", true)])], 60, 100))).toEqual([
			["aaa", 0, FIRST],
			["b", 0, FIRST + LINE],
			["bb", 9, FIRST + LINE],
			["ccc", 0, FIRST + 2 * LINE]
		])
		expect(painted(drawing([paragraph([run("abcdefghij")])], 5 * RECORDED_ADVANCE, 100))).toEqual([
			["abcde", 0, FIRST],
			["fghij", 0, FIRST + LINE]
		])
	})

	it("caps the lines a word broken between characters makes", () => {
		const lines = bodyLines(
			[paragraph([run("a".repeat(50_000))])],
			1,
			0,
			{ left: 1000 },
			{ measure: text => text.length, width: 5, wrap: true }
		)

		expect(lines.length).toBe(10_000)
		expect(lines[lines.length - 1]?.spans.map(span => span.text)).toEqual(["aaaaa"])
	})

	it("breaks a word wider than the line between grapheme clusters, not inside one", () => {
		const options = { measure: (text: string) => [...text].length, width: 1, wrap: true }
		const lines = bodyLines([paragraph([run("e\u0301\u{1F469}\u200D\u{1F4BB}a")])], 1, 0, { left: 1000 }, options)

		expect(lines.map(line => line.spans.map(span => span.text).join(""))).toEqual(["e\u0301", "\u{1F469}\u200D\u{1F4BB}", "a"])
	})

	it("lets spaces after a paragraph's last word hang instead of starting a line", () => {
		const shown = (text: string): { text: string; justify: boolean }[] =>
			bodyLines(
				[paragraph([run(text)], "just")],
				1,
				0,
				{ left: 1000 },
				{ measure: value => value.length * 10, width: 110, wrap: true }
			).map(line => ({ text: line.spans.map(span => span.text).join(""), justify: line.justify }))

		expect(shown("Hello world ")).toEqual([{ text: "Hello world", justify: false }])
		expect(shown("Hello world   ")).toEqual([{ text: "Hello world", justify: false }])
		expect(shown("Hello world x")).toEqual([
			{ text: "Hello world", justify: true },
			{ text: "x", justify: false }
		])
	})

	it("breaks at spaces and tabs only, never at a no-break space", () => {
		// 9px a character: "aa bb" fits in 60px, "aa bb\u00a0cc" does not, and "bb\u00a0cc" stays whole.
		for (const space of ["\u00a0", "\u202f", "\u2007"])
			expect(painted(drawing([paragraph([run(`aa bb${space}cc`)])], 60, 100))).toEqual([
				["aa", 0, FIRST],
				[`bb${space}cc`, 0, FIRST + LINE]
			])

		expect(painted(drawing([paragraph([run("aaa\tbbb")])], 40, 100))).toEqual([
			["aaa", 0, FIRST],
			["bbb", 0, FIRST + LINE]
		])
	})

	it("right-aligns and centres each wrapped line in its own width", () => {
		expect(painted(drawing([paragraph([run("aaa bbb ccc")], "r")], 80, 100))).toEqual([
			["aaa bbb", 80 - 63, FIRST],
			["ccc", 80 - 27, FIRST + LINE]
		])
		expect(painted(drawing([paragraph([run("aaa bbb ccc")], "ctr")], 80, 100))[1]).toEqual(["ccc", 40 - 13.5, FIRST + LINE])
	})

	it("justifies every wrapped line but the last, and distributes the last too", () => {
		expect(painted(drawing([paragraph([run("aaa bbb ccc")], "just")], 80, 100))).toEqual([
			["aaa", 0, FIRST],
			["bbb", 80 - 27, FIRST],
			["ccc", 0, FIRST + LINE]
		])
		expect(painted(drawing([paragraph([run("aaa bbb ccc")], "dist")], 80, 100))[2]).toEqual(["c", 0, FIRST + LINE])
		expect(painted(drawing([paragraph([run("aaa bbb ccc")], "dist")], 80, 100))[4]).toEqual(["c", 80 - 9, FIRST + LINE])
	})

	it("flows lines into the next column (a:bodyPr numCol, spcCol) once one is full", () => {
		// Two 60px columns 10px apart; the box holds one line a column.
		expect(painted(drawing([paragraph([run("aaa bbb")])], 130, LINE, { columns: 2, columnSpacing: 10 }))).toEqual([
			["aaa", 0, FIRST],
			["bbb", 70, FIRST]
		])
	})

	it("wraps in the PDF painter as in the canvas painter", async () => {
		const shaped: string[] = []
		// 500/1000 em: 8px a character at 16px.
		const fonts = {
			prepare: () => undefined,
			shape: (text: string, start: number, end: number) => {
				shaped.push(text.slice(start, end))

				return { runs: [], width: (end - start) * 500 }
			}
		}
		const page: object = new Proxy({}, { get: () => () => page })
		const { shadows: _shadows, ...data } = drawing([paragraph([run("aaa bbb ccc")])], 70, 100)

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

		// "aaa bbb" is 56px; the words are measured first, then each line is shaped to draw.
		expect(shaped.slice(-2)).toEqual(["aaa bbb", "ccc"])
	})

	it("skips a null paragraph, a paragraph without runs and a null run in the PDF painter", async () => {
		const shaped: string[] = []
		const fonts = {
			prepare: () => undefined,
			shape: (text: string, start: number, end: number) => {
				shaped.push(text.slice(start, end))

				return { runs: [], width: (end - start) * 500 }
			}
		}
		const page: object = new Proxy({}, { get: () => () => page })
		const hostile = [
			null,
			{ ...paragraph([]), runs: undefined },
			paragraph([null, run("ok")] as unknown as TextRun[])
		] as unknown as TextParagraph[]
		const { shadows: _shadows, ...data } = drawing(hostile, 70, 100)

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

		expect(shaped.at(-1)).toBe("ok")
	})
})
