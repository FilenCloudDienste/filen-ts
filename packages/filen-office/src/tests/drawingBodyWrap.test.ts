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
import { bodyFrame, bodyLines, placeLines, warpedBody, type BodyMeasure, type BodyPiece } from "../core/drawingml/paintShared"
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

// 8px a character, 16px an East Asian one, at any size.
const advance: BodyMeasure = text => [...text].reduce((width, character) => width + (character >= "\u2e80" ? 16 : 8), 0)

function placed(
	paragraphs: TextParagraph[],
	width: number,
	props: Partial<TextBodyProps> = {},
	measure: BodyMeasure = advance
): (readonly BodyPiece[])[] {
	const frame = bodyFrame(body(props), paragraphs, [0, 0, width, 400], { left: 1000 }, measure)

	if (frame === null) throw new Error("no frame")

	return placeLines(frame, measure).map(line => line.pieces)
}

const at = (lines: (readonly BodyPiece[])[]): [string, number][][] =>
	lines.map(pieces => pieces.map((piece): [string, number] => [piece.text, piece.x]))

const texts = (lines: (readonly BodyPiece[])[]): string[] => lines.map(pieces => pieces.map(piece => piece.text).join(""))

describe("DrawingML body text line breaks", () => {
	it("fills a line with East Asian text and starts none with a closing mark", () => {
		expect(texts(placed([paragraph([run("売上は Excelで集計したデータを使用しています。")])], 160))).toEqual([
			"売上は Excelで集計し",
			"たデータを使用してい",
			"ます。"
		])
		expect(texts(placed([paragraph([run("一二三四五六七八九十。次の文")])], 160))).toEqual(["一二三四五六七八九", "十。次の文"])
		expect(texts(placed([paragraph([run("これはテスト「重要」です")])], 112))).toEqual(["これはテスト", "「重要」です"])
	})

	it("breaks after a hyphen, also where the word is split across runs", () => {
		expect(texts(placed([paragraph([run("a state-of-the-art-solution")])], 120))).toEqual(["a state-of-the-", "art-solution"])
		expect(texts(placed([paragraph([run("a state-of"), run("-the-art-solution", true)])], 120))).toEqual([
			"a state-of-the-",
			"art-solution"
		])
	})

	it("lets the space before an empty run hang at a break", () => {
		expect(at(placed([paragraph([run("a-b "), run(""), run("ccc")], "r")], 40))).toEqual([[["a-b", 16]], [["ccc", 16]]])
	})

	it("keeps Korean words whole", () => {
		expect(texts(placed([paragraph([run("안녕하세요 데이터를 사용")])], 144))).toEqual(["안녕하세요", "데이터를 사용"])
	})

	it("does not break at a soft hyphen, which it would have to draw", () => {
		expect(texts(placed([paragraph([run("aa bbbb\u00adcccc")])], 80))).toEqual(["aa", "bbbb\u00adcccc"])
	})

	it("still breaks a segment wider than the line between characters", () => {
		expect(texts(placed([paragraph([run("ab-cdefghijkl")])], 40))).toEqual(["ab-", "cdefg", "hijkl"])
	})
})

describe("DrawingML body text indents", () => {
	it("starts a hanging bullet's text at the paragraph's margin, as its wrapped lines", () => {
		const list = { ...paragraph([run("alpha beta gamma delta")]), bullet: "•", marginLeft: 30, indent: -30 }

		expect(at(placed([list], 170))).toEqual([
			[
				["• ", 0],
				["alpha beta gamma", 30]
			],
			[["delta", 30]]
		])
	})

	it("fits a marker without its trailing space, and lets a wider one push the text", () => {
		const item = (bullet: string): TextParagraph => ({ ...paragraph([run("ten")]), bullet, marginLeft: 24, indent: -24 })

		// "9." is 16px, "10." 24px: as wide as the hang.
		expect(at(placed([item("9."), item("10.")], 200))).toEqual([
			[
				["9. ", 0],
				["ten", 24]
			],
			[
				["10. ", 0],
				["ten", 32]
			]
		])
		expect(at(placed([{ ...item("9."), marginLeft: 20, indent: -20 }], 200))[0]?.[1]).toEqual(["ten", 20])
	})

	it("starts a first line hanging past the margin at the text rectangle's edge", () => {
		expect(at(placed([{ ...paragraph([run("abc")]), marginLeft: 10, indent: -40 }], 200))).toEqual([[["abc", 0]]])
	})

	it("keeps a hanging bullet whole on a line distributed between characters", () => {
		const list = { ...paragraph([run("abc")], "dist"), bullet: "•", marginLeft: 30, indent: -30 }

		expect(at(placed([list], 94))).toEqual([
			[
				["• ", 0],
				["a", 30],
				["b", 58],
				["c", 86]
			]
		])
	})

	it("centres, right-aligns and wraps between both margins (marL, marR)", () => {
		const text = (align: TextAlign, marginLeft: number, marginRight?: number): TextParagraph => ({
			...paragraph([run("abc")], align),
			marginLeft,
			...(marginRight === undefined ? {} : { marginRight })
		})

		expect(at(placed([text("ctr", 60), text("ctr", 0), text("ctr", 60, 40), text("r", 60, 40), text("l", 60, 40)], 160))).toEqual([
			[["abc", 98]],
			[["abc", 68]],
			[["abc", 78]],
			[["abc", 96]],
			[["abc", 60]]
		])
		expect(texts(placed([{ ...paragraph([run("aaa bbb")]), marginRight: 20 }], 70))).toEqual(["aaa", "bbb"])
		expect(at(placed([{ ...paragraph([run("aa bb cc")], "just"), marginRight: 20 }], 70))[0]).toEqual([
			["aa", 0],
			["bb", 34]
		])
	})

	it("centres and right-aligns an unwrapped body's lines on the text rectangle itself", () => {
		const text = (align: TextAlign): TextParagraph => ({ ...paragraph([run("abc")], align), marginLeft: 60, marginRight: 40 })

		expect(at(placed([text("ctr"), text("r"), text("l")], 160, { wrap: false }))).toEqual([
			[["abc", 68]],
			[["abc", 136]],
			[["abc", 60]]
		])
	})
})

describe("DrawingML body text right to left", () => {
	const rtl = (runs: TextRun[], align: TextAlign = "r", extra: Partial<TextParagraph> = {}): TextParagraph => ({
		...paragraph(runs, align),
		rtl: true,
		...extra
	})

	it("places the runs of a right-to-left paragraph from the right", () => {
		expect(placed([rtl([run("שלום "), run("עולם", true), run(" טוב")])], 200)).toMatchObject([
			[
				{ text: " טוב", x: 96, rtl: true },
				{ text: "עולם", x: 128, rtl: true },
				{ text: "שלום ", x: 160, rtl: true }
			]
		])
	})

	it("justifies words from the right and leaves the last line at the right edge", () => {
		const lines = at(placed([rtl([run("אחת שתים שלוש ארבע חמש")], "just")], 160))

		expect(lines).toEqual([
			[
				["ארבע", 0],
				["שלוש", 45 + 1 / 3],
				["שתים", 90 + 2 / 3],
				["אחת", 136]
			].map(([text, x]) => [text, expect.closeTo(Number(x), 6)]),
			[["חמש", 136]]
		])
	})

	it("keeps l and r physical and measures marL, indent and the bullet from the right", () => {
		const list = { bullet: "•", marginLeft: 30, indent: -30, marginRight: 10 }

		expect(at(placed([rtl([run("שלום")], "r", list), rtl([run("שלום")], "l", list)], 200))).toEqual([
			[
				["שלום", 138],
				["• ", 184]
			],
			[
				["שלום", 10],
				["• ", 56]
			]
		])
	})

	it("splits a line where the direction changes, numbers and Latin text reading left to right", () => {
		expect(placed([rtl([run("שלום 123 abc")])], 200)).toMatchObject([
			[
				{ text: "abc", x: 104 },
				{ text: " ", x: 128, rtl: true },
				{ text: "123", x: 136 },
				{ text: "שלום ", x: 160, rtl: true }
			]
		])
		expect(placed([paragraph([run("abc שלום עולם!")])], 200)).toMatchObject([
			[
				{ text: "abc ", x: 0 },
				{ text: "שלום עולם", x: 32, rtl: true },
				{ text: "!", x: 104 }
			]
		])
		expect(placed([paragraph([run("abc")])], 200)[0]?.[0]).not.toHaveProperty("rtl")
	})

	it("distributes Hebrew by character from the right, never splitting a joined Arabic word", () => {
		expect(at(placed([rtl([run("אבג")], "dist")], 100))).toEqual([
			[
				["ג", 0],
				["ב", 46],
				["א", 92]
			]
		])
		expect(at(placed([rtl([run("سلام")], "dist")], 100))).toEqual([[["سلام", 68]]])
	})
})

describe("DrawingML body text anchored at the centre (a:bodyPr anchorCtr)", () => {
	it("centres the block as a whole, its lines keeping their common edge", () => {
		const lines = [paragraph([run("abcdef ")]), paragraph([run("abc")])]

		expect(at(placed(lines, 200, { anchorCenter: true, insets: { left: 40, top: 0, right: 0, bottom: 0 } }))).toEqual([
			[["abcdef", 96]],
			[["abc", 96]]
		])
	})

	it("leaves a justified line that fills the width in place", () => {
		expect(at(placed([paragraph([run("aa bb cc")], "just")], 50, { anchorCenter: true }))[0]).toEqual([
			["aa", 0],
			["bb", 34]
		])
	})

	it("centres over every column and lets an unwrapped line overhang both sides", () => {
		const frame = bodyFrame(
			body({ anchorCenter: true, columns: 2, columnSpacing: 20 }),
			[paragraph([run("abc")]), paragraph([run("abc")])],
			[0, 0, 220, LINE],
			{ left: 1000 },
			advance
		)

		if (frame === null) throw new Error("no frame")

		// The block runs from the first column's left (0) to the second line's right (120 + 24).
		expect(placeLines(frame, advance).map(line => line.pieces[0]?.x)).toEqual([38, 158])
		expect(at(placed([paragraph([run("abcdefghij")])], 40, { anchorCenter: true, wrap: false }))).toEqual([[["abcdefghij", -20]]])
	})

	it("moves the block before a warp is fitted to it", () => {
		const warp = { preset: "textPlain", adjust: new Map<string, number>() }
		const warped = warpedBody(body({ anchorCenter: true }), [paragraph([run("abc")])], warp, [0, 0, 200, 100], { left: 1000 }, advance)
		const x = warped?.lines[0]?.pieces[0]?.x ?? Number.NaN
		const [a, , , , e] = warped?.warp ?? [Number.NaN, 0, 0, 0, Number.NaN]

		expect(x).toBe(88)
		expect(a * x + e).toBeCloseTo(0, 6)
		expect(a * (x + 24) + e).toBeCloseTo(200, 6)
	})
})
