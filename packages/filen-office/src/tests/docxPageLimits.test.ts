import { describe, expect, it } from "vitest"
import { layoutCompat, pageGeometry } from "../core/docx/layout/geometry"
import { NO_SETTINGS } from "../core/docx/model/settings"
import { PAGE_MAX_TWIPS, PAGE_MIN_TWIPS, resolveSection } from "../core/docx/styles/resolve"
import { paintThumbnail, thumbnailHeight, type ThumbnailCanvas } from "../react/docx/paint/thumbnail"
import { buildDocx, p } from "./docxSynthetic"
import { pagedEditor, settleAll } from "./pagedFixtures"

// A file's page size and margins are held to Word's limits (0.1 to 22 inches) and leave room for text, so an
// untrusted file can neither lay out one glyph per line on 100,000 pages nor make pages 10^8 px across.

const TWIPS_PER_PX = 15

describe("page limits", () => {
	it("holds the page size to Word's 0.1 to 22 inches", () => {
		expect(resolveSection({ pageSize: { width: 1, height: 2 ** 31 - 1 } })).toMatchObject({
			pageWidth: PAGE_MIN_TWIPS,
			pageHeight: PAGE_MAX_TWIPS
		})
		expect(resolveSection({ pageSize: { width: -5000, height: 0 } })).toMatchObject({
			pageWidth: PAGE_MIN_TWIPS,
			pageHeight: PAGE_MIN_TWIPS
		})
	})

	it("leaves a file's page within the limits as it is", () => {
		const section = resolveSection({
			pageSize: { width: 11906, height: 16838 },
			pageMargins: { top: -1000, right: 1800, bottom: 1440, left: 1800, header: 708, footer: 708, gutter: 360 },
			columns: { count: 2, space: 425 }
		})

		expect(section).toMatchObject({
			pageWidth: 11906,
			pageHeight: 16838,
			margins: { top: -1000, right: 1800, bottom: 1440, left: 1800, header: 708, footer: 708, gutter: 360 },
			columns: { count: 2, space: 425 }
		})
	})

	it("shrinks margins wider or taller than the page to leave room for text", () => {
		const section = resolveSection({
			pageSize: { width: 12240, height: 15840 },
			pageMargins: { top: -20000, right: 2 ** 31 - 1, bottom: 20000, left: 20000, gutter: 20000 }
		})
		const margins = section.margins

		expect(section.pageWidth - margins.left - margins.right - margins.gutter).toBeGreaterThanOrEqual(PAGE_MIN_TWIPS)
		expect(section.pageHeight - Math.abs(margins.top) - Math.abs(margins.bottom)).toBeGreaterThanOrEqual(PAGE_MIN_TWIPS)
		// A negative (fixed) top margin keeps its sign.
		expect(margins.top).toBeLessThan(0)
		expect(margins.left).toBeGreaterThan(0)
		// Half the page is left for text.
		expect(section.pageWidth - margins.left - margins.right - margins.gutter).toBeGreaterThanOrEqual(section.pageWidth / 2)
	})

	it("fits a file's unequal columns into the text width without overlap", () => {
		const compat = layoutCompat(NO_SETTINGS)
		const many = resolveSection({
			columns: { count: 2, equalWidth: false, columns: Array.from({ length: 500 }, () => ({ width: 1 })) }
		})
		const huge = resolveSection({
			columns: {
				count: 3,
				equalWidth: false,
				columns: [{ width: 2 ** 31 - 1, space: 2 ** 31 - 1 }, { width: 2000, space: 2 ** 31 - 1 }, { width: 2000 }]
			}
		})

		for (const section of [many, huge]) {
			const geometry = pageGeometry(section, compat, true)
			const textWidth = geometry.width - geometry.left - geometry.right
			const count = geometry.columnX.length

			expect(count).toBeLessThanOrEqual(Math.max(section.columns.count, 2))
			expect(geometry.columnWidths).toHaveLength(count)

			for (let c = 0; c < count; c++) {
				const x = geometry.columnX[c] ?? 0
				const w = geometry.columnWidths[c] ?? 0

				expect(w).toBeGreaterThanOrEqual(PAGE_MIN_TWIPS / TWIPS_PER_PX - 1e-9)
				expect(x + w).toBeLessThanOrEqual(textWidth + 1e-6)

				if (c > 0) expect(x).toBeGreaterThanOrEqual((geometry.columnX[c - 1] ?? 0) + (geometry.columnWidths[c - 1] ?? 0) - 1e-6)
			}
		}

		// The 500 columns of `many` are capped at its w:num of 2, never collapsed to one.
		expect(pageGeometry(many, compat, true).columnX).toHaveLength(2)
		expect(pageGeometry(huge, compat, true).columnX).toHaveLength(3)
	})

	it("keeps a file's unequal columns that fit as they are", () => {
		const geometry = pageGeometry(
			resolveSection({ columns: { count: 2, equalWidth: false, columns: [{ width: 3000, space: 720 }, { width: 5640 }] } }),
			layoutCompat(NO_SETTINGS),
			true
		)

		expect(geometry.columnX).toEqual([0, 3720 / TWIPS_PER_PX])
		expect(geometry.columnWidths).toEqual([3000 / TWIPS_PER_PX, 5640 / TWIPS_PER_PX])
	})

	it("lays a hostile page out within the limits", async () => {
		const text = Array.from({ length: 40 }, (_value, k) => p(`Paragraph ${String(k)} of a hostile document`)).join("")
		const sectPr =
			'<w:sectPr><w:pgSz w:w="2147483647" w:h="15840"/><w:pgMar w:top="0" w:right="2147483647" w:bottom="0" w:left="0" w:header="0" w:footer="0" w:gutter="0"/><w:cols w:num="45" w:space="31680"/></w:sectPr>'
		const { editor } = await pagedEditor(buildDocx({ body: text + sectPr }))

		await settleAll(editor)

		const page = editor.page(0)

		if (page === undefined) throw new Error("no page")

		expect(page.width).toBe(PAGE_MAX_TWIPS / TWIPS_PER_PX)
		// Text gets room for words, not one glyph per line on a page per line.
		expect(editor.layout.pageCount().count).toBe(1)
		editor.dispose()
	})

	it("gives a page with no height Word's least", async () => {
		const sectPr = '<w:sectPr><w:pgSz w:w="12240" w:h="1"/><w:pgMar w:top="0" w:right="0" w:bottom="0" w:left="0"/></w:sectPr>'
		const { editor } = await pagedEditor(buildDocx({ body: p("One") + sectPr }))

		await settleAll(editor)
		expect(editor.page(0)?.height).toBe(PAGE_MIN_TWIPS / TWIPS_PER_PX)
		editor.dispose()
	})

	it("keeps a thumbnail of a very tall page to a bounded canvas", () => {
		const canvas: ThumbnailCanvas = { width: 0, height: 0, getContext: () => null }
		const page = { width: 10, height: 2112, graphicCount: 0 } as unknown as Parameters<typeof paintThumbnail>[1]

		paintThumbnail(canvas, page, 120, 2, "#000")
		expect(thumbnailHeight(10, 2112, 120)).toBe(960)
		expect(canvas.height).toBe(1920)
		expect(thumbnailHeight(816, 1056, 120)).toBe(155)
	})
})
