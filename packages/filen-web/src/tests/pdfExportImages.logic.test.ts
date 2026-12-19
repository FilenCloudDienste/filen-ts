import { describe, expect, it } from "vitest"
import { defaultExportImagesForm, exportImagesPages } from "@/features/pdf/pages/exportImages.logic"

// The Export as images dialog's choice of pages.

describe("exportImagesPages", () => {
	it("reads every page, the selection or typed ranges, in page order", () => {
		expect(defaultExportImagesForm(true)).toMatchObject({ source: "selected", format: "png", dpi: 150 })
		expect(defaultExportImagesForm(false).source).toBe("all")
		expect(exportImagesPages(defaultExportImagesForm(false), 3, [])).toEqual([0, 1, 2])
		expect(exportImagesPages(defaultExportImagesForm(true), 5, [3, 1, 3])).toEqual([1, 3])
		expect(exportImagesPages({ ...defaultExportImagesForm(false), source: "range", range: "4-, 1" }, 5, [])).toEqual([0, 3, 4])
		expect(exportImagesPages({ ...defaultExportImagesForm(false), source: "range", range: "9" }, 5, [])).toBeNull()
		expect(exportImagesPages({ ...defaultExportImagesForm(false), source: "selected" }, 5, [])).toBeNull()
	})
})
