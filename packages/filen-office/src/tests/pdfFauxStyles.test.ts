import { describe, expect, it, vi } from "vitest"
import { drawShapedLine, PX_PER_PT } from "../core/pdfedit/textLayout"
import { runGroups } from "../core/pdfwrite/fonts/faux"
import { PdfFontSet, type PdfFontFaceRequest, type PdfGlyphRun } from "../core/pdfwrite/fonts/fontSet"
import type { PdfPage, PdfTextOptions, PdfTextRun } from "../core/pdfwrite/page"
import { PdfWriter } from "../core/pdfwrite/writer"
import { PdfCanvas, PdfShapeCache } from "../react/sheet/print/pdfCanvas"
import { nodeFontAssets } from "./sheetPdfFixtures"

// A text whose parts need different faces: only the runs whose face lacks the style asked for are slanted and thickened,
// each where the runs before it end.

const BOLD_ITALIC: PdfFontFaceRequest = { family: "Calibri", bold: true, italic: true, slot: "hAnsi" }

interface Call {
	readonly runs: readonly PdfTextRun[]
	readonly options: PdfTextOptions
}

async function calls(text: string, draw: (page: PdfPage, fonts: PdfFontSet) => void): Promise<Call[]> {
	const writer = await PdfWriter.create({ deterministic: true, deflate: null })
	const fonts = new PdfFontSet({ assets: nodeFontAssets })

	await fonts.prepare(text, 0, text.length, BOLD_ITALIC)

	const page = writer.beginPage(400, 300)
	const spy = vi.spyOn(page, "text")

	draw(page, fonts)
	fonts.close()

	return spy.mock.calls.map(([runs, options]) => ({ runs, options }))
}

function advance(runs: readonly PdfTextRun[], size: number): number {
	return (runs.reduce((sum, run) => sum + run.advances.reduce((total, one) => total + one, 0), 0) * size) / 1000
}

function canvas(text: string, angle: number, align: "left" | "center"): (page: PdfPage, fonts: PdfFontSet) => void {
	return (page, fonts) => {
		const target = new PdfCanvas({ page, shapes: new PdfShapeCache(fonts), base: [2, 0, 0, 2, 0, 0], gray: false, tagged: false })

		target.font = "italic bold 20px Calibri"
		target.textAlign = align
		target.translate(50, 60)
		target.rotate(angle)
		target.fillText(text, 0, 0)
		target.flush()
	}
}

function faux({ options }: Call): [boolean, boolean] {
	const [a, b, c, d] = options.transform ?? [1, 0, 0, 1]

	// A slanted text's axes are no longer square to each other.
	return [options.render === "fillStroke", Math.abs(a * c + b * d) > 1e-6]
}

describe("groups of runs with the same synthetic styles", () => {
	const run = (fauxBold: boolean, fauxItalic: boolean, advances: number[]): PdfGlyphRun =>
		({
			fauxBold,
			fauxItalic,
			advances: Float32Array.from(advances),
			glyphs: new Uint16Array(advances.length)
		}) as unknown as PdfGlyphRun

	it("are the runs as they are when all agree", () => {
		const runs = [run(true, false, [500]), run(true, false, [250, 250])]

		expect(runGroups([])).toEqual([])
		expect(runGroups(runs)).toHaveLength(1)
		expect(runGroups(runs)[0]?.runs).toBe(runs)
	})

	it("start where the runs before them end", () => {
		const runs = [run(true, true, [500]), run(true, false, [100, 200]), run(true, false, [300]), run(false, false, [1])]

		expect(runGroups(runs).map(group => [group.runs.length, group.fauxBold, group.fauxItalic, group.offset, group.glyphs])).toEqual([
			[1, true, true, 0, 0],
			[2, true, false, 500, 1],
			[1, false, false, 1100, 4]
		])
	})
})

describe("a text with parts in a fallback face", () => {
	it("slants and thickens only those parts, whichever comes first", async () => {
		const [mark, word] = await calls("✓ Done", canvas("✓ Done", 0, "left"))
		const [first, last] = await calls("Done ✓", canvas("Done ✓", 0, "left"))

		if (mark === undefined || word === undefined || first === undefined || last === undefined) throw new Error("not in two parts")

		expect(faux(mark)).toEqual([true, true])
		expect(faux(word)).toEqual([false, false])
		expect(faux(first)).toEqual([false, false])
		expect(faux(last)).toEqual([true, true])
		// Page px: the canvas is placed at twice its size.
		expect(word.options.x).toBeCloseTo(100 + 2 * advance(mark.runs, 20), 3)
		expect(word.options.text).toBe("✓ Done")
	})

	it("goes on along a turned baseline, aligned by its whole width", async () => {
		const text = "Q4 売上"
		const [first, last] = await calls(text, canvas(text, -Math.PI / 2, "center"))

		if (first === undefined || last === undefined) throw new Error("not in two parts")

		const width = advance(first.runs, 20) + advance(last.runs, 20)

		expect(first.options.x).toBeCloseTo(100, 3)
		expect(first.options.y).toBeCloseTo(120 + width, 3)
		expect(last.options.x).toBeCloseTo(100, 3)
		expect(last.options.y).toBeCloseTo(120 + width - 2 * advance(first.runs, 20), 3)
	})

	it("is one call when its parts agree", async () => {
		expect(await calls("Done", canvas("Done", 0, "left"))).toHaveLength(1)
	})

	it("does the same on a line of an overlay, along its direction", async () => {
		const text = "✓ Done"
		const [mark, word] = await calls(text, (page, fonts) => {
			drawShapedLine(page, fonts.shape(text, 0, text.length, BOLD_ITALIC, { level: 0, flags: 0, bidi: true }), text, {
				origin: [30, 90],
				direction: [0, 1],
				size: 12,
				color: 0xff
			})
		})

		if (mark === undefined || word === undefined) throw new Error("not in two parts")

		expect(faux(mark)).toEqual([true, true])
		expect(faux(word)).toEqual([false, false])
		expect(word.options.x).toBeCloseTo(30 * PX_PER_PT, 3)
		expect(word.options.y).toBeCloseTo(90 * PX_PER_PT + advance(mark.runs, 12 * PX_PER_PT), 3)
	})
})
