// @vitest-environment happy-dom
import { beforeEach, describe, expect, test, vi } from "vitest"
import { PDF_MAX_PAGE_CANVAS_BYTES } from "@/components/pdfPreview/constants"
import {
	cancelPendingRaster,
	createPageCanvas,
	createZoomRasteriser,
	pageScale,
	rasterRatio,
	type RasterEntry
} from "@/components/pdfPreview/pageRaster"

type Drawing = {
	entry: RasterEntry
	canvas: HTMLCanvasElement
	scale: number
	cancel: ReturnType<typeof vi.fn>
	finish: () => Promise<void>
	fail: () => Promise<void>
}

const VIEWPORT = { width: 390, height: 551, scale: 0.655 }

function createEntry(top = 0, viewport = VIEWPORT): RasterEntry & { input: HTMLInputElement } {
	const container = document.createElement("div")
	const input = document.createElement("input")
	const ratio = rasterRatio(viewport, 1)
	const canvas = createPageCanvas(viewport, ratio)

	container.append(canvas, input)
	document.body.append(container)

	container.getBoundingClientRect = () => new DOMRect(0, top, viewport.width, viewport.height)

	return {
		container,
		input,
		canvas,
		viewport,
		settled: true,
		ratio,
		pendingRaster: null
	}
}

function setup(entries: RasterEntry[]) {
	const drawings: Drawing[] = []
	const onError = vi.fn()
	let zoom = 1

	const rasterise = createZoomRasteriser({
		entries: () => entries,
		zoom: () => zoom,
		draw: (entry, canvas, scale) => {
			const { promise, resolve, reject } = Promise.withResolvers<void>()
			const flush = () => new Promise<void>(done => setTimeout(done, 0))
			const cancel = vi.fn(() => reject(new Error("cancelled")))

			drawings.push({
				entry,
				canvas,
				scale,
				cancel,
				finish: async () => {
					resolve()
					await flush()
				},
				fail: async () => {
					reject(new Error("broken"))
					await flush()
				}
			})

			return { promise, cancel }
		},
		onError
	})

	return {
		drawings,
		onError,
		zoomTo: (next: number) => {
			zoom = next

			return rasterise()
		},
		rasterise,
		drawing: (index: number) => {
			const drawing = drawings[index]

			if (!drawing) {
				throw new Error(`no drawing ${index}`)
			}

			return drawing
		}
	}
}

beforeEach(() => {
	document.body.replaceChildren()
})

describe("page scale", () => {
	test("fits every page to the container, whatever its size", () => {
		for (const pageWidth of [595, 842]) {
			expect(pageScale(390, pageWidth, 1) * pageWidth).toBeCloseTo(390)
		}
	})

	test("falls back while there is no layout", () => {
		expect(pageScale(0, 595, 0.5)).toBe(0.5)
	})
})

describe("a settled zoom", () => {
	test("replaces only the canvas, and only once the new one is drawn", async () => {
		const entry = createEntry()
		const before = entry.canvas
		const { zoomTo, drawing } = setup([entry])

		entry.input.focus()
		zoomTo(2)

		expect(entry.container.firstChild).toBe(before)
		expect(before?.width).toBe(390)
		expect(drawing(0).canvas.width).toBe(780)
		expect(drawing(0).scale).toBeCloseTo(0.655 * 2)

		await drawing(0).finish()

		expect(entry.container.firstChild).toBe(drawing(0).canvas)
		expect(entry.canvas).toBe(drawing(0).canvas)
		expect(entry.container.lastChild).toBe(entry.input)
		expect(document.activeElement).toBe(entry.input)
		// The old bitmap is freed rather than left to the collector.
		expect(before?.width).toBe(0)
	})

	test("draws one page at a time, the one on screen first", async () => {
		const above = createEntry(-2000)
		const onScreen = createEntry(0)
		const below = createEntry(1000)
		const { zoomTo, drawings, drawing } = setup([above, onScreen, below])

		zoomTo(2)

		expect(drawings).toHaveLength(1)

		await drawing(0).finish()
		await drawing(1).finish()
		await drawing(2).finish()

		expect(drawings.map(({ entry }) => entry)).toEqual([onScreen, below, above])
	})

	test("drops a drawing that a later zoom made useless", async () => {
		const entry = createEntry()
		const before = entry.canvas
		const { zoomTo, drawings, drawing, onError } = setup([entry])

		zoomTo(2)

		const cancelled = drawing(0).canvas

		zoomTo(3)

		expect(drawing(0).cancel).toHaveBeenCalledOnce()
		expect(cancelled.width).toBe(0)

		await vi.waitFor(() => expect(drawings).toHaveLength(2))

		expect(entry.container.firstChild).toBe(before)

		await drawing(1).finish()

		expect(entry.canvas?.width).toBe(390 * 3)
		expect(onError).not.toHaveBeenCalled()
	})

	test("goes on with a drawing when another page asks for its own", () => {
		const entry = createEntry()
		const { zoomTo, rasterise, drawings, drawing } = setup([entry])

		zoomTo(2)
		rasterise()

		expect(drawing(0).cancel).not.toHaveBeenCalled()
		expect(drawings).toHaveLength(1)
	})

	test("waits for a page that is still being drawn, and catches up afterwards", async () => {
		const entry = createEntry()
		const { zoomTo, rasterise, drawings, drawing } = setup([entry])

		entry.settled = false

		await zoomTo(2)

		expect(drawings).toHaveLength(0)

		entry.settled = true
		rasterise()

		await drawing(0).finish()

		expect(entry.canvas?.width).toBe(780)
	})

	test("frees the drawing of a page that is released", async () => {
		const entry = createEntry()
		const before = entry.canvas
		const { zoomTo, drawings, drawing, onError } = setup([entry])

		zoomTo(2)

		entry.settled = false
		cancelPendingRaster(entry)

		await new Promise<void>(done => setTimeout(done, 0))

		expect(drawing(0).cancel).toHaveBeenCalledOnce()
		expect(drawing(0).canvas.width).toBe(0)
		expect(entry.container.firstChild).toBe(before)
		expect(drawings).toHaveLength(1)
		expect(onError).not.toHaveBeenCalled()
	})

	test("keeps the old canvas when the new one cannot be drawn, and does not retry until the next zoom", async () => {
		const entry = createEntry()
		const before = entry.canvas
		const { zoomTo, rasterise, drawings, drawing, onError } = setup([entry])

		zoomTo(2)

		await drawing(0).fail()

		expect(onError).toHaveBeenCalledOnce()
		expect(entry.canvas).toBe(before)
		expect(before?.width).toBe(390)
		expect(drawing(0).canvas.width).toBe(0)

		await rasterise()

		expect(drawings).toHaveLength(1)

		zoomTo(3)

		expect(drawings).toHaveLength(2)
	})

	test("does nothing when the byte cap leaves the resolution as it is", async () => {
		const side = Math.sqrt(PDF_MAX_PAGE_CANVAS_BYTES)
		const { zoomTo, drawings } = setup([createEntry(0, { width: side, height: side, scale: 1 })])

		await zoomTo(4)

		expect(drawings).toHaveLength(0)
	})
})
