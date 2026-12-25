import { describe, expect, it, vi } from "vitest"
import { paintThumbnail, thumbnailHeight, type ThumbnailCanvas } from "../react/docx/paint/thumbnail"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A page's thumbnail (the navigation pane's Pages): one bar per run of text on its lines, sized to the canvas.

function recordingCanvas(): { canvas: ThumbnailCanvas; rects: [number, number, number, number][] } {
	const rects: [number, number, number, number][] = []
	const context = {
		setTransform: vi.fn(),
		clearRect: vi.fn(),
		fillRect: (x: number, y: number, width: number, height: number) => {
			rects.push([x, y, width, height])
		},
		fillStyle: "",
		globalAlpha: 1
	}
	const canvas: ThumbnailCanvas = { width: 0, height: 0, getContext: () => context }

	return { canvas, rects }
}

describe("page thumbnails", () => {
	it("draws a bar for each run of text, on its line, at the thumbnail's size", async () => {
		const { editor } = await pagedEditor(buildDocx({ body: p("First line") + p("Second") }))

		await settleAll(editor)

		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const { canvas, rects } = recordingCanvas()

		paintThumbnail(canvas, page, 120, 2, "rgb(0, 0, 0)")
		expect(canvas.width).toBe(240)
		expect(canvas.height).toBe(Math.round(thumbnailHeight(page.width, page.height, 120) * 2))
		expect(rects.length).toBeGreaterThanOrEqual(2)

		// Bars lie within the page, the second paragraph's below the first's.
		for (const [x, y, width, height] of rects) {
			expect(x).toBeGreaterThanOrEqual(0)
			expect(x + width).toBeLessThanOrEqual(page.width)
			expect(y + height).toBeLessThanOrEqual(page.height)
		}

		expect(rects[rects.length - 1]?.[1]).toBeGreaterThan(rects[0]?.[1] ?? 0)
		editor.dispose()
	})
	it("draws the text of a sideways cell inside its cell, along it", async () => {
		const cell = (text: string, direction: string): string =>
			`<w:tc><w:tcPr><w:tcW w:w="800" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/>${direction}</w:tcPr>${p(text)}</w:tc>`
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					'<w:tbl><w:tblPr><w:tblW w:w="1600" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr>' +
					'<w:tblGrid><w:gridCol w:w="800"/><w:gridCol w:w="800"/></w:tblGrid>' +
					'<w:tr><w:trPr><w:trHeight w:val="6000" w:hRule="exact"/></w:trPr>' +
					`${cell("A label longer than its column is wide", '<w:textDirection w:val="btLr"/>')}${cell("b", "")}</w:tr></w:tbl>${p("")}`
			})
		)

		await settleAll(editor)

		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const { canvas, rects } = recordingCanvas()

		paintThumbnail(canvas, page, 120, 2, "rgb(0, 0, 0)")

		// The two cells' fills, then "b" and the label.
		const [box = [0, 0, 0, 0], , , label = [0, 0, 0, 0]] = rects

		expect(rects).toHaveLength(4)
		expect(label[3]).toBeGreaterThan(label[2])
		expect(label[0]).toBeGreaterThanOrEqual(box[0])
		expect(label[0] + label[2]).toBeLessThanOrEqual(box[0] + box[2])
		expect(label[1]).toBeGreaterThanOrEqual(box[1])
		expect(label[1] + label[3]).toBeLessThanOrEqual(box[1] + box[3])
		editor.dispose()
	})

	it("draws a vertical page's lines and fills as columns from its right edge", async () => {
		const { editor } = await pagedEditor(
			buildDocx({
				body:
					p("lorem ipsum dolor sit amet ".repeat(12), '<w:shd w:val="clear" w:color="auto" w:fill="EEEEEE"/>') +
					'<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/><w:textDirection w:val="tbRl"/></w:sectPr>'
			})
		)

		await settleAll(editor)

		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		const { canvas, rects } = recordingCanvas()

		paintThumbnail(canvas, page, 120, 2, "rgb(0, 0, 0)")

		const lines = page.text.lineCount
		const columns = rects.slice(-lines)

		expect(lines).toBeGreaterThan(1)
		expect(rects.length).toBeGreaterThan(lines)

		for (const [x, y, width, height] of rects) {
			expect(x).toBeGreaterThanOrEqual(0)
			expect(x + width).toBeLessThanOrEqual(page.width)
			expect(y).toBeGreaterThanOrEqual(0)
			expect(y + height).toBeLessThanOrEqual(page.height)
		}

		for (const [, , width, height] of columns) expect(height).toBeGreaterThan(width)

		expect(columns[0]?.[0]).toBeGreaterThan(columns[lines - 1]?.[0] ?? Infinity)
		editor.dispose()
	})
})
