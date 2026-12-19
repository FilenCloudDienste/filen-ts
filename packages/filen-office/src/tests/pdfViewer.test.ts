import { describe, expect, it } from "vitest"
import {
	clampPdfScale,
	isPdfCommandEnabled,
	asOptionalContentConfig,
	pdfBox,
	pdfBoxCovers,
	pdfCanvasDims,
	pdfDetailRegion,
	pdfFitScale,
	pdfLayers,
	pdfPageInView,
	pdfPageRotation,
	pdfPercentScale,
	pdfRenderRatio,
	pdfRenderTransform,
	pdfRotate,
	pdfSpreadStart,
	pdfStepPage,
	pdfStepZoomScale,
	pdfWheelZoomScale,
	pdfZoomPercent,
	PDF_BASE_SCALE,
	PDF_MAX_SCALE,
	PDF_MIN_SCALE,
	PDF_PAGE_EVICT_MARGIN_PX,
	PDF_PAGE_RENDER_MARGIN_PX,
	PDF_SPREAD_GAP_PX,
	PDF_LAYERS_LIMIT,
	type PdfOptionalContentConfig,
	type PdfViewerState
} from "../dom/pdf/index"

describe("pdfPageInView", () => {
	// `count` pages `height` tall with `gap` between them, the first starting at 0.
	const stack =
		(height: number, gap: number, reads: number[] = []) =>
		(page: number): readonly [number, number] => {
			reads.push(page)

			const top = (page - 1) * (height + gap)

			return [top, top + height]
		}

	it("picks the page taking the most of the view", () => {
		// View 450..1250 over 1000-tall pages: page 1 shows 550, page 2 shows 234.
		expect(pdfPageInView(3, stack(1000, 16), 450, 1250)).toBe(1)
		// View 700..1500: page 1 shows 300, page 2 shows 484.
		expect(pdfPageInView(3, stack(1000, 16), 700, 1500)).toBe(2)
	})

	it("keeps the topmost of several whole pages at a low zoom, not a page above the view", () => {
		// 100-tall pages 110 apart, view 990..1790: pages 10-16 show whole, pages 1-9 are above it (inside what an
		// observer's margin would count).
		expect(pdfPageInView(40, stack(100, 10), 990, 1790)).toBe(10)
	})

	it("reads O(log n) page boxes, not every page", () => {
		const reads: number[] = []

		expect(pdfPageInView(10_000, stack(100, 10, reads), 550_000, 550_800)).toBe(5001)
		expect(reads.length).toBeLessThan(30)
	})

	it("gives null when no page is in view or a page is not laid out, so the current page stays", () => {
		expect(pdfPageInView(0, stack(100, 0), 0, 100)).toBeNull()
		expect(pdfPageInView(2, stack(100, 0), 500, 600)).toBeNull()
		expect(pdfPageInView(4, () => null, 0, 100)).toBeNull()
	})
})

describe("page canvas geometry", () => {
	it("scales the buffer by the pixel ratio and keeps the CSS box, in whole pixels", () => {
		expect(pdfCanvasDims(200, 300, 1)).toEqual({ bufferWidth: 200, bufferHeight: 300, cssWidth: 200, cssHeight: 300 })
		expect(pdfCanvasDims(200, 300, 2)).toEqual({ bufferWidth: 400, bufferHeight: 600, cssWidth: 200, cssHeight: 300 })
		expect(pdfCanvasDims(200.7, 300.4, 1.5)).toEqual({ bufferWidth: 301, bufferHeight: 450, cssWidth: 200, cssHeight: 300 })
		expect(pdfCanvasDims(100, 100, 0)).toEqual({ bufferWidth: 100, bufferHeight: 100, cssWidth: 100, cssHeight: 100 })
	})

	it("renders with the matching transform", () => {
		expect(pdfRenderTransform(1)).toEqual([1, 0, 0, 1, 0, 0])
		expect(pdfRenderTransform(2)).toEqual([2, 0, 0, 2, 0, 0])
		expect(pdfRenderTransform(-1)).toEqual([1, 0, 0, 1, 0, 0])
	})

	it("lowers the pixel ratio so a page's canvas stays within its byte budget", () => {
		expect(pdfRenderRatio(600, 800, 2, 64 * 1024 * 1024)).toBe(2)

		// A4 at 400 % on a 2x screen: 4762 x 6736 pixels, 128 MB.
		const ratio = pdfRenderRatio(2381, 3368, 2, 64 * 1024 * 1024)
		const dims = pdfCanvasDims(2381, 3368, ratio)

		expect(ratio).toBeLessThan(2)
		expect(dims.bufferWidth * dims.bufferHeight * 4).toBeLessThanOrEqual(64 * 1024 * 1024)
		expect(dims.cssWidth).toBe(2381)
	})

	it("normalizes an annotation's flipped corners into a box", () => {
		expect(pdfBox(110, 40, 10, 20)).toEqual({ left: 10, top: 20, width: 100, height: 20 })
		expect(pdfBox(5, 5, 5, 5)).toEqual({ left: 5, top: 5, width: 0, height: 0 })
	})
})

describe("page render and eviction", () => {
	it("evicts further out than it renders, so a page at the edge does not thrash", () => {
		expect(PDF_PAGE_EVICT_MARGIN_PX).toBeGreaterThan(PDF_PAGE_RENDER_MARGIN_PX)
	})
})

describe("zoom", () => {
	it("clamps to the supported range", () => {
		expect(clampPdfScale(0)).toBe(PDF_MIN_SCALE)
		expect(clampPdfScale(100)).toBe(PDF_MAX_SCALE)
		expect(clampPdfScale(2)).toBe(2)
	})

	const walk = (direction: 1 | -1): number[] => {
		const shown: number[] = []
		let scale = PDF_BASE_SCALE

		for (;;) {
			const next = pdfStepZoomScale(scale, direction)

			if (next === scale) return shown

			scale = next
			shown.push(pdfZoomPercent(scale))
		}
	}

	it("steps along the zoom menu's percentages, then to the ends of the range", () => {
		expect(walk(1)).toEqual([125, 150, 200, 250, 400, 800, 1600])
		expect(walk(-1)).toEqual([75, 50, 33])
		expect(pdfStepZoomScale(PDF_MAX_SCALE, 1)).toBe(PDF_MAX_SCALE)
		expect(pdfStepZoomScale(PDF_MIN_SCALE, -1)).toBe(PDF_MIN_SCALE)
		expect(pdfStepZoomScale(PDF_MAX_SCALE, -1)).toBe(pdfPercentScale(800))
		expect(pdfStepZoomScale(PDF_MIN_SCALE, 1)).toBe(pdfPercentScale(50))
	})

	it("steps from a wheel zoom to the nearest menu percentage that way", () => {
		expect(pdfZoomPercent(pdfStepZoomScale(pdfPercentScale(110), 1))).toBe(125)
		expect(pdfZoomPercent(pdfStepZoomScale(pdfPercentScale(110), -1))).toBe(100)
		// A scale a rounding error off a preset counts as on it.
		expect(pdfZoomPercent(pdfStepZoomScale(PDF_BASE_SCALE + 1e-12, 1))).toBe(125)
		expect(pdfZoomPercent(pdfStepZoomScale(PDF_BASE_SCALE - 1e-12, -1))).toBe(75)
	})

	it("zooms in on a wheel up and out on a wheel down, within the range", () => {
		expect(pdfWheelZoomScale(1.5, -100)).toBeGreaterThan(1.5)
		expect(pdfWheelZoomScale(1.5, 100)).toBeLessThan(1.5)
		expect(pdfWheelZoomScale(1.5, -1_000_000)).toBe(PDF_MAX_SCALE)
		expect(pdfWheelZoomScale(1.5, 1_000_000)).toBe(PDF_MIN_SCALE)
	})

	it("zooms a wheel notch by the same ratio at every scale", () => {
		expect(pdfWheelZoomScale(1.5, -100) / 1.5).toBeCloseTo(pdfWheelZoomScale(12, -100) / 12)
	})

	it("shows the base scale as 100 %", () => {
		expect(pdfZoomPercent(PDF_BASE_SCALE)).toBe(100)
		expect(pdfZoomPercent(PDF_MAX_SCALE)).toBe(1600)
	})
})

describe("isPdfCommandEnabled", () => {
	const state: PdfViewerState = {
		page: 1,
		pageCount: 3,
		scale: PDF_MIN_SCALE,
		zoom: 33,
		zoomMode: "custom",
		rotation: 0,
		spread: "none",
		presenting: false,
		layers: [],
		find: { open: true, query: "a", caseSensitive: false, done: true, count: 0, capped: false, active: -1 }
	}

	it("disables what cannot move from where the viewer is", () => {
		expect(isPdfCommandEnabled(state, "page.previous")).toBe(false)
		expect(isPdfCommandEnabled(state, "page.next")).toBe(true)
		expect(isPdfCommandEnabled({ ...state, page: 3 }, "page.next")).toBe(false)
		expect(isPdfCommandEnabled(state, "zoom.out")).toBe(false)
		expect(isPdfCommandEnabled({ ...state, scale: PDF_MAX_SCALE }, "zoom.in")).toBe(false)
		expect(isPdfCommandEnabled(state, "find.next")).toBe(false)
		expect(isPdfCommandEnabled({ ...state, find: { ...state.find, count: 2 } }, "find.previous")).toBe(true)
		expect(isPdfCommandEnabled(state, "find.open")).toBe(true)
		expect(isPdfCommandEnabled(state, "page.first")).toBe(false)
		expect(isPdfCommandEnabled(state, "page.last")).toBe(true)
		expect(isPdfCommandEnabled({ ...state, page: 3 }, "page.last")).toBe(false)
		expect(isPdfCommandEnabled({ ...state, page: 3 }, "page.first")).toBe(true)
		expect(isPdfCommandEnabled(state, "layer.toggle")).toBe(false)
		expect(isPdfCommandEnabled({ ...state, layers: [{ id: "1R", name: "A", depth: 0, visible: true }] }, "layer.toggle")).toBe(true)
	})
})

describe("fit, presets and rotation", () => {
	it("fits a page to the view's width, or whole, within the scale bounds", () => {
		// (432 - 2 × 16) / 200
		expect(pdfFitScale("fitWidth", 200, 400, 432, 300, 1.5)).toBe(2)
		// min(2, (332 - 32) / 400)
		expect(pdfFitScale("fitPage", 200, 400, 432, 332, 1.5)).toBe(0.75)
		expect(pdfFitScale("fitWidth", 10, 10, 2000, 2000, 1.5)).toBe(PDF_MAX_SCALE)
		expect(pdfFitScale("fitPage", 1000, 1000, 200, 200, 1.5)).toBe(PDF_MIN_SCALE)
	})

	it("opens fitted: a portrait page's width or all of a landscape page, never past 100 %", () => {
		// A 612 pt Letter page on a 390 px phone: (390 - 32) / 612.
		expect(pdfFitScale("auto", 612, 792, 390, 700, 1.5)).toBeCloseTo(358 / 612)
		// A wide view leaves it at 100 %.
		expect(pdfFitScale("auto", 612, 792, 2000, 700, 1.5)).toBe(PDF_BASE_SCALE)
		// A landscape page fits whole: min((1032 - 32) / 400, (332 - 32) / 300).
		expect(pdfFitScale("auto", 400, 300, 1032, 332, 1.5)).toBe(1)
		expect(pdfFitScale("auto", 612, 792, 0, 0, 1.25)).toBe(1.25)
	})

	it("keeps the scale while the view or the page has no size", () => {
		expect(pdfFitScale("fitWidth", 200, 400, 0, 0, 1.25)).toBe(1.25)
		expect(pdfFitScale("fitPage", 0, 400, 800, 600, 1.25)).toBe(1.25)
		// A view laid out with no height yet fits the width.
		expect(pdfFitScale("fitPage", 200, 400, 432, 0, 1.25)).toBe(2)
	})

	it("turns in 90° steps both ways and adds the page's own rotation", () => {
		expect(pdfRotate(0, 1)).toBe(90)
		expect(pdfRotate(270, 1)).toBe(0)
		expect(pdfRotate(0, -1)).toBe(270)
		expect(pdfPageRotation(90, 270)).toBe(0)
		expect(pdfPageRotation(180, 90)).toBe(270)
	})

	it("reads a menu percent as a scale", () => {
		expect(pdfPercentScale(100)).toBe(PDF_BASE_SCALE)
		expect(pdfPercentScale(50)).toBe(0.75)
		expect(pdfPercentScale(5000)).toBe(PDF_MAX_SCALE)
	})

	it("fits a spread's two pages side by side, the gap between them", () => {
		// (432 - 2 × 16 - gap) / (2 × 100)
		expect(pdfFitScale("fitWidth", 100, 400, 432, 300, 1.5, 2)).toBe((400 - PDF_SPREAD_GAP_PX) / 200)
		// Two portrait pages make a landscape spread: opened whole.
		expect(pdfFitScale("auto", 300, 400, 2000, 432, 1.5, 2)).toBe(1)
	})
})

describe("spreads", () => {
	it("finds the first page of a page's spread", () => {
		expect([1, 2, 3, 4, 5].map(page => pdfSpreadStart(page, "none"))).toEqual([1, 2, 3, 4, 5])
		expect([1, 2, 3, 4, 5].map(page => pdfSpreadStart(page, "odd"))).toEqual([1, 1, 3, 3, 5])
		// A cover page alone, then 2-3, 4-5.
		expect([1, 2, 3, 4, 5].map(page => pdfSpreadStart(page, "even"))).toEqual([1, 2, 2, 4, 4])
	})

	it("steps a whole spread at a time, within the document", () => {
		expect(pdfStepPage(2, 1, "none", 5)).toBe(3)
		expect(pdfStepPage(1, -1, "none", 5)).toBe(1)
		expect(pdfStepPage(2, 1, "odd", 5)).toBe(3)
		expect(pdfStepPage(4, -1, "odd", 5)).toBe(1)
		expect(pdfStepPage(5, 1, "odd", 5)).toBe(5)
		expect(pdfStepPage(1, 1, "even", 5)).toBe(2)
		expect(pdfStepPage(3, 1, "even", 5)).toBe(4)
		expect(pdfStepPage(3, -1, "even", 5)).toBe(1)
		expect(pdfStepPage(5, -1, "even", 5)).toBe(2)
	})
})

describe("detail region", () => {
	it("covers the part of the page in view and half of it more each way, within the page", () => {
		expect(pdfDetailRegion(4000, 6000, { left: 1000, top: 2000, width: 800, height: 600 }, 2, 1e9)).toEqual({
			left: 600,
			top: 1700,
			width: 1600,
			height: 1200
		})
		expect(pdfDetailRegion(4000, 6000, { left: -100, top: -50, width: 800, height: 600 }, 2, 1e9)).toEqual({
			left: 0,
			top: 0,
			width: 1050,
			height: 825
		})
	})

	it("drops the margin past the byte cap, and is null with the page out of view", () => {
		// 1600 × 1200 at ratio 2 is 30.7 MB; 800 × 600 is 7.7 MB.
		expect(pdfDetailRegion(4000, 6000, { left: 1000, top: 2000, width: 800, height: 600 }, 2, 16 * 1024 * 1024)).toEqual({
			left: 1000,
			top: 2000,
			width: 800,
			height: 600
		})
		expect(pdfDetailRegion(4000, 6000, { left: 4100, top: 0, width: 800, height: 600 }, 2, 1e9)).toBeNull()
	})

	it("tells whether a drawn region still covers the view", () => {
		const region = { left: 600, top: 1700, width: 1600, height: 1200 }

		expect(pdfBoxCovers(region, { left: 1000, top: 2000, width: 800, height: 600 })).toBe(true)
		expect(pdfBoxCovers(region, { left: 1500, top: 2000, width: 800, height: 600 })).toBe(false)
	})
})

// A stand-in for pdf.js's OptionalContentConfig.
function layerConfig(order: unknown, groups: Record<string, { name: string; visible: boolean }>): PdfOptionalContentConfig {
	return {
		getOrder: () => order,
		getGroup: id => groups[id] ?? null,
		setVisibility: (id, visible = true) => {
			const group = groups[id]

			if (group !== undefined) group.visible = visible
		}
	}
}

describe("layers", () => {
	it("lists the groups in /Order, a nested array one level deeper under its label", () => {
		const config = layerConfig(["1R", { name: "Floors", order: ["2R", "3R"] }, { name: null, order: ["4R"] }, "missing"], {
			"1R": { name: "Walls", visible: true },
			"2R": { name: "Ground", visible: false },
			"3R": { name: "First", visible: true },
			"4R": { name: "Notes", visible: true }
		})

		expect(pdfLayers(config)).toEqual([
			{ id: "1R", name: "Walls", depth: 0, visible: true },
			{ id: null, name: "Floors", depth: 0, visible: true },
			{ id: "2R", name: "Ground", depth: 1, visible: false },
			{ id: "3R", name: "First", depth: 1, visible: true },
			{ id: "4R", name: "Notes", depth: 1, visible: true }
		])
	})

	it("lists nothing without groups and stops at the row limit", () => {
		expect(pdfLayers(layerConfig(null, {}))).toEqual([])

		const groups: Record<string, { name: string; visible: boolean }> = {}
		const order: string[] = []

		for (let index = 0; index < PDF_LAYERS_LIMIT + 10; index++) {
			groups[`${String(index)}R`] = { name: String(index), visible: true }
			order.push(`${String(index)}R`)
		}

		expect(pdfLayers(layerConfig(order, groups))).toHaveLength(PDF_LAYERS_LIMIT)
	})

	it("takes only a config with pdf.js's methods", () => {
		expect(asOptionalContentConfig(null)).toBeNull()
		expect(asOptionalContentConfig({ getOrder: () => null })).toBeNull()
		expect(asOptionalContentConfig(layerConfig(null, {}))).not.toBeNull()
	})
})
