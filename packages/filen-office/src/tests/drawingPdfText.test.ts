import { describe, expect, it, vi } from "vitest"
import { drawingDataOf, type DrawingData } from "../core/drawingml/data"
import { DrawingList, IDENTITY, ItemKind, type TextBodyProps, type TextParagraph, type TextRun } from "../core/drawingml/displayList"
import { paintDrawingPdf } from "../core/drawingml/pdf"
import { PdfFontSet } from "../core/pdfwrite/fonts/fontSet"
import type { PdfTextOptions, PdfTextRun } from "../core/pdfwrite/page"
import { PdfWriter } from "../core/pdfwrite/writer"
import { nodeFontAssets } from "./sheetPdfFixtures"

// Rich text of a drawing as the PDF painter draws it: small capitals, and right-to-left pieces.

// 20 px.
const SIZE = 15
const PX = 20

function run(text: string, extra: Partial<TextRun> = {}): TextRun {
	return {
		text,
		size: SIZE,
		bold: false,
		italic: false,
		underline: "none",
		strike: "noStrike",
		color: 0x112233ff,
		font: "Arial",
		baseline: 0,
		caps: "none",
		spacing: 0,
		lineBreak: false,
		...extra
	}
}

function drawing(runs: TextRun[], extra: Partial<TextParagraph> = {}): DrawingData {
	const paragraph: TextParagraph = {
		align: "l",
		level: 0,
		marginLeft: 0,
		indent: 0,
		lineSpacing: 0,
		spaceBefore: 0,
		spaceAfter: 0,
		bullet: "",
		bulletFont: "",
		endSize: SIZE,
		rtl: false,
		runs,
		...extra
	}
	const body: TextBodyProps = {
		anchor: "t",
		anchorCenter: false,
		insets: { left: 0, top: 0, right: 0, bottom: 0 },
		wrap: true,
		vertical: "horz",
		autofit: "none",
		fontScale: 1,
		lineSpacingReduction: 0,
		columns: 1,
		columnSpacing: 0,
		rotation: 0,
		upright: false
	}
	const list = new DrawingList()

	list.width = 400
	list.height = 100
	list.addItem(
		ItemKind.TEXT,
		IDENTITY,
		0,
		0,
		400,
		100,
		0,
		0,
		-1,
		-1,
		list.text({ kind: "body", body, paragraphs: [paragraph] }),
		-1,
		0,
		0
	)

	return drawingDataOf(list)
}

interface Shown {
	readonly runs: readonly PdfTextRun[]
	readonly options: PdfTextOptions
	readonly width: number
}

// The page.text calls and rectangles a drawing's text makes in PDF, and the bidi level each text was last shaped at.
async function shown(data: DrawingData): Promise<{ texts: Shown[]; rects: number[][]; levels: Map<string, number> }> {
	const { shadows: _shadows, textFonts: _textFonts, runFonts: _runFonts, ...rest } = data
	const writer = await PdfWriter.create({ deterministic: true, deflate: null })
	const fonts = new PdfFontSet({ assets: nodeFontAssets })
	const page = writer.beginPage(400, 100)
	const text = vi.spyOn(page, "text")
	const rect = vi.spyOn(page, "rect")
	const shape = vi.spyOn(fonts, "shape")

	await paintDrawingPdf({ page, fonts, image: () => Promise.resolve(undefined), defaultFamily: "Arial" }, rest, [1, 0, 0, 1, 0, 0])

	const texts = text.mock.calls.map(([runs, options]) => ({
		runs,
		options,
		width: runs.reduce(
			(sum, { advances }) =>
				sum + advances.reduce((total, advance) => total + (advance * options.size) / 1000 + (options.letterSpacing ?? 0), 0),
			0
		)
	}))
	const rects = rect.mock.calls.map(call => [...call])
	const levels = new Map(shape.mock.calls.map(([source, start, end, , { level }]) => [source.slice(start, end), level]))

	fonts.close()

	return { texts, rects, levels }
}

describe("small capitals of drawing text in PDF", () => {
	it("draws lower-case letters as smaller capitals, one stretch after another", async () => {
		const { texts } = await shown(drawing([run("Hello World", { caps: "small" })]))
		const capitals = await shown(drawing([run("H", { caps: "none" }), run("ELLO")]))

		expect(texts.map(({ options }) => options.size)).toEqual([PX, PX * 0.7, PX, PX * 0.7])
		// The capitals' own glyphs, set at 0.7 of their size.
		expect(texts[1]?.width).toBeCloseTo((capitals.texts[1]?.width ?? 0) * 0.7, 4)

		let x = 0

		for (const { options, width } of texts) {
			expect(options.x).toBeCloseTo(x, 4)
			x += width
		}

		// The text extracted is the source's.
		expect(texts.map(({ options }) => options.text)).toEqual(["H", "ello", " W", "orld"])
		expect(texts[1]?.runs.map(({ actualText }) => actualText ?? "ello").join("")).toBe("ello")
	})

	it("measures the stretches as it draws them, letter spacing included", async () => {
		const { texts } = await shown(drawing([run("Hello", { caps: "small", spacing: 3 })], { align: "r" }))
		const last = texts[1]

		expect(texts).toHaveLength(2)
		expect((last?.options.x ?? 0) + (last?.width ?? 0)).toBeCloseTo(400, 3)
	})

	it("underlines and strikes the text once, over its whole width at its full size", async () => {
		const { texts, rects } = await shown(drawing([run("Hello", { caps: "small", underline: "sng", strike: "sngStrike" })]))
		const width = texts.reduce((sum, text) => sum + text.width, 0)

		expect(rects).toHaveLength(2)

		for (const [x, , w, h] of rects) {
			expect(x).toBe(0)
			expect(w).toBeCloseTo(width, 4)
			expect(h).toBeCloseTo(PX / 14, 4)
		}
	})

	it("keeps an outline's width, and a combining mark on its letter", async () => {
		const outlined = await shown(drawing([run("Hi", { caps: "small", outline: { color: 0xff0000ff, width: 2 } })]))

		expect(outlined.texts[1]?.options.strokeWidth).toBe(outlined.texts[0]?.options.strokeWidth)

		const marked = await shown(drawing([run("Re\u0301", { caps: "small" })]))

		expect(marked.texts.map(({ options }) => options.size)).toEqual([PX, PX * 0.7])
	})

	it("leaves a run with right-to-left text whole", async () => {
		const { texts } = await shown(drawing([run("abc שלום", { caps: "small" })]))

		expect(texts.every(({ options }) => options.size === PX)).toBe(true)
	})
})

describe("glyph runs in PDF", () => {
	it("anchor letter-spaced text by the width it draws", async () => {
		const placed = async (anchor: "start" | "middle" | "end"): Promise<Shown | undefined> => {
			const list = new DrawingList()

			list.width = 400
			list.height = 100

			const text = list.text({ kind: "glyphs", run: run("Hello", { spacing: 3 }), positions: null, anchor })

			list.addItem(ItemKind.TEXT, IDENTITY, 0, 0, 400, 100, 0, 0, -1, -1, text, -1, 0, 0)

			return (await shown(drawingDataOf(list))).texts[0]
		}
		const width = (await placed("start"))?.width ?? 0

		// Five characters, 4 px apart.
		expect(width).toBeGreaterThan(20)
		expect((await placed("middle"))?.options.x).toBeCloseTo(-width / 2, 4)
		expect((await placed("end"))?.options.x).toBeCloseTo(-width, 4)
	})
})

describe("right-to-left pieces of drawing text in PDF", () => {
	it("are placed by their left edge and shaped right to left", async () => {
		const { texts } = await shown(drawing([run("שלום, "), run("abc", { bold: true }), run(" עולם.")], { rtl: true, align: "r" }))
		const placed = [...texts].sort((a, b) => a.options.x - b.options.x)
		const last = placed.at(-1)

		// The first logical word is rightmost, its comma to its left.
		expect(last?.options.text).toContain("שלום")
		expect((last?.options.x ?? 0) + (last?.width ?? 0)).toBeCloseTo(400, 3)
		expect(last?.runs.flatMap(({ clusters }) => Array.from(clusters))).toEqual(
			[5, 4, 3, 2, 1, 0].slice(6 - (last?.options.text?.length ?? 0))
		)

		const latin = texts.find(({ options }) => options.text === "abc")

		expect(latin?.runs.flatMap(({ clusters }) => Array.from(clusters))).toEqual([0, 1, 2])

		for (const [index, { options, width }] of placed.entries())
			expect(options.x + width).toBeLessThanOrEqual((placed[index + 1]?.options.x ?? 400) + 0.001)
	})

	it("take their own direction, not their paragraph's", async () => {
		// A bracket between Hebrew words is mirrored in a left-to-right paragraph too, and Latin text in a right-to-left
		// one is not.
		expect((await shown(drawing([run("שלום "), run("(", { bold: true }), run("עולם")]))).levels.get("(")).toBe(1)
		expect((await shown(drawing([run("שלום "), run("abc", { bold: true })], { rtl: true }))).levels.get("abc")).toBe(0)
	})
})

describe("drawing text whose parts need different faces in PDF", () => {
	it("slants and thickens only the parts whose face lacks the style, spacing included", async () => {
		const { texts } = await shown(drawing([run("✓ Done", { bold: true, italic: true, font: "Calibri", spacing: 3 })]))
		const [mark, word] = texts

		expect(texts).toHaveLength(2)
		expect(mark?.options).toMatchObject({ render: "fillStroke", transform: [1, 0, -0.21, 1] })
		expect(word?.options.render).toBeUndefined()
		expect(word?.options.transform).toBeUndefined()
		expect(word?.options.x).toBeCloseTo((mark?.options.x ?? 0) + (mark?.width ?? 0), 3)
	})

	it("keeps an outline on every part, in place of the synthetic bold", async () => {
		const { texts } = await shown(drawing([run("✓ Done", { bold: true, font: "Calibri", outline: { width: 1, color: 0xff0000ff } })]))

		expect(texts).toHaveLength(2)

		for (const { options } of texts)
			expect(options).toMatchObject({ render: "fillStroke", strokeColor: 0xff0000ff, strokeWidth: PX / SIZE })
	})
})
