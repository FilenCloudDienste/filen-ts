// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { AxisView, GridView } from "../react/sheet/view"
import { mountGrid, registerSheetGridDom, settleGrid, type MountedGrid } from "./sheetGridDomFixtures.dom"
import { buildFixture } from "./sheetSessionFixtures"

// A zoom set on the model (the app's buttons and shortcuts) keeps the scrolled part's first row and column, at row
// sizes that do and do not scale to whole pixels, in every kind of pane, and across a sheet left and come back to.

registerSheetGridDom()

// 12.75 pt rows are 17 px (9 px at 50 %, not 8.5), 15 pt ones 20 px.
function sheet(points: number, views: string): { name: string; body: string } {
	return {
		name: `S${String(points)}`,
		body: `${views}<sheetFormatPr defaultRowHeight="${String(points)}" customHeight="1"/><sheetData/>`
	}
}

const PLAIN = '<sheetViews><sheetView workbookViewId="0"/></sheetViews>'
const FROZEN =
	'<sheetViews><sheetView workbookViewId="0"><pane xSplit="2" ySplit="3" topLeftCell="C4" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>'
const SPLIT =
	'<sheetViews><sheetView workbookViewId="0"><pane ySplit="1500" topLeftCell="A31" activePane="bottomLeft"/></sheetView></sheetViews>'
const MIRRORED = '<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>'

function view(grid: MountedGrid): GridView {
	const current = grid.handle.renderer.currentView()

	if (current === null) throw new Error("no view")

	return current
}

// The scrolled part's first index and how far into it the part starts, as a share of its size.
function start(axis: AxisView): { index: number; share: number } {
	return { index: axis.first, share: (axis.bodyStart + axis.scroll - axis.axis.offset(axis.first)) / axis.axis.size(axis.first) }
}

function expectStart(axis: AxisView, before: { index: number; share: number }): void {
	const now = axis.axis.offset(before.index) + before.share * axis.axis.size(before.index)

	// The same point at the start, to the device pixel.
	expect(Math.abs(axis.bodyStart + axis.scroll - now)).toBeLessThanOrEqual(0.5)
}

function goTo(grid: MountedGrid, row: number, col: number): void {
	act(() => grid.handle.goTo({ row, col }))
	grid.paint()
}

function zoom(grid: MountedGrid, percent: number): void {
	act(() => grid.model.setZoom(percent))
	grid.paint()
}

// A grid as large as a desktop window's, before it is mounted.
function largeWindow(): void {
	for (const [side, size] of [
		["clientWidth", 1800],
		["clientHeight", 900]
	] as const)
		vi.spyOn(HTMLElement.prototype, side, "get").mockImplementation(function (this: HTMLElement) {
			return this.classList.contains("fo-sheet-scroller") ? size : 0
		})
}

// The user's scroll has come to rest: the extent gave back what the view does not need.
async function rest(grid: MountedGrid): Promise<void> {
	await act(async () => {
		grid.scroller.dispatchEvent(new Event("scroll"))
		await new Promise(resolve => setTimeout(resolve, 200))
	})
	grid.paint()
}

function firsts(grid: MountedGrid): { row: number; col: number } {
	return { row: view(grid).rows.first, col: view(grid).cols.first }
}

describe("SheetGrid zoomed by the app", () => {
	it.each([
		["17 px rows", 12.75, PLAIN],
		["20 px rows", 15, PLAIN],
		["frozen panes", 12.75, FROZEN],
		["a split window", 12.75, SPLIT],
		["a right-to-left sheet", 12.75, MIRRORED]
	])("keeps the first row and column on screen: %s", async (_name, points, views) => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(points, views)] }) })

		goTo(grid, 1000, 40)

		const lead = view(grid).rows.frozenFirst
		const first = { row: view(grid).rows.first, col: view(grid).cols.first }

		expect(first.row).toBeGreaterThan(900)
		expect(first.col).toBeGreaterThan(10)

		for (const percent of [50, 75, 125, 200]) {
			const before = { rows: start(view(grid).rows), cols: start(view(grid).cols) }

			zoom(grid, percent)
			expect(view(grid).rows.axis.size(500)).toBe(Math.round((points * 4 * percent) / 300))
			expectStart(view(grid).rows, before.rows)
			expectStart(view(grid).cols, before.cols)
			expect(view(grid).rows.frozenFirst).toBe(lead)
			// The browser's offset went along: its next event is no scroll of the user's.
			expect(grid.scroller.scrollTop).toBe(view(grid).rows.scroll)

			const at = view(grid).rows.scroll

			act(() => {
				grid.scroller.dispatchEvent(new Event("scroll"))
			})
			grid.paint()
			expect(view(grid).rows.scroll).toBe(at)
			zoom(grid, 100)
			expect({ row: view(grid).rows.first, col: view(grid).cols.first }).toEqual(first)
		}
	})

	it("reveals a cell in the frame a zoom was set in, and scrolls by a step taken before it", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN)] }) })

		goTo(grid, 1000, 0)
		act(() => {
			grid.model.setZoom(50)
			grid.handle.renderer.reveal({ row: 400, col: 0 })
		})
		grid.paint()
		expect(view(grid).rows.first).toBe(400)

		zoom(grid, 100)
		expect(view(grid).rows.first).toBe(400)
		act(() => {
			grid.model.setZoom(200)
			grid.handle.renderer.scrollBy(0, 17 * 5)
		})
		grid.paint()
		expect(view(grid).rows.first).toBe(405)
	})

	it("starts a split made in the frame a zoom was set in at the split's own rows", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN)] }), forwardEvents: true })
		const shown = grid.model.getSnapshot().sheet

		goTo(grid, 1000, 0)

		const before = start(view(grid).rows)

		await act(async () => {
			await grid.model.intent()
			await grid.model.command({ type: "view.split", sheet: shown, x: 0, y: 100, firstRow: 0, firstCol: 0, topRow: 60, leftCol: 0 })
			grid.model.setZoom(50)
		})
		await settleGrid()
		grid.paint()
		expect(view(grid).rows).toMatchObject({ split: true, first: 60 })
		expect(before.index).toBeGreaterThan(900)

		// The split goes in the frame the zoom is set back in: the sheet goes on from the trailing pane.
		await act(async () => {
			await grid.model.command({ type: "view.split", sheet: shown, x: 0, y: 0 })
			grid.model.setZoom(100)
		})
		await settleGrid()
		grid.paint()
		expect(view(grid).rows).toMatchObject({ split: false, first: 60 })
	})

	it("opens a sheet where it was left after a zoom on another one", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN), sheet(15, PLAIN)] }) })
		const [first = 0, second = 0] = grid.model.getSnapshot().sheets.map(entry => entry.id)
		const show = async (id: number): Promise<void> => {
			act(() => grid.model.setSheet(id))
			await settleGrid()
			grid.paint()
		}

		goTo(grid, 1000, 40)

		const before = { rows: start(view(grid).rows), cols: start(view(grid).cols), scroll: view(grid).rows.scroll }

		await show(second)
		zoom(grid, 50)
		await show(first)
		expectStart(view(grid).rows, before.rows)
		expectStart(view(grid).cols, before.cols)

		// Zoomed and left in one frame.
		await act(async () => {
			grid.model.setZoom(100)
			grid.model.setSheet(second)
		})
		await settleGrid()
		grid.paint()
		await show(first)
		// Within the pixels one of the zooms rounded away.
		expect(Math.abs(view(grid).rows.scroll - before.scroll)).toBeLessThanOrEqual(1.5)
	})

	it.each([
		["the app", (grid: MountedGrid, percent: number) => zoom(grid, percent)],
		[
			"a gesture at the view's start",
			(grid: MountedGrid, percent: number) => {
				act(() => {
					grid.handle.renderer.zoomAt(percent, 0, 0)
				})
				grid.paint()
			}
		]
	])("keeps its place near the extent's end, where a smaller zoom shows more than there is: %s", async (_name, zoomTo) => {
		largeWindow()

		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(15, PLAIN)] }) })

		// A far column, then blank rows and columns past the active cell, each at rest or not.
		for (const place of [
			() => goTo(grid, 0, 40),
			() => {
				act(() => grid.handle.renderer.scrollBy(3000, 9000))
				grid.paint()
			}
		])
			for (const resting of [false, true]) {
				place()

				if (resting) await rest(grid)

				const first = firsts(grid)

				expect(first.col).toBeGreaterThan(10)

				for (const percent of [75, 50, 25, 10]) {
					zoomTo(grid, percent)
					expect(firsts(grid)).toEqual(first)

					if (resting) await rest(grid)
				}

				zoomTo(grid, 100)
				expect(firsts(grid)).toEqual(first)
			}
	})

	it("keeps its place at the end of columns narrower than the default, and at the sheet's last ones", async () => {
		largeWindow()

		const grid = await mountGrid({
			bytes: buildFixture({
				sheets: [
					{
						name: "Narrow",
						body: `${PLAIN}<cols><col min="1" max="16384" width="1" customWidth="1"/></cols><sheetData/>`
					},
					// Every column past the tenth hidden: nothing more to show.
					{
						name: "Hidden",
						body: `${PLAIN}<cols><col min="11" max="16384" width="0" hidden="1" customWidth="1"/></cols><sheetData/>`
					}
				]
			})
		})

		// A column whole at the start: a part of one so narrow is no whole pixel at 25 %.
		goTo(grid, 0, 600)
		goTo(grid, 0, view(grid).cols.first)
		await rest(grid)

		const first = firsts(grid)

		expect(first.col).toBeGreaterThan(300)
		expect(view(grid).cols.axis.count - view(grid).cols.last).toBeLessThan(30)
		zoom(grid, 25)
		expect(firsts(grid)).toEqual(first)
		zoom(grid, 100)
		expect(firsts(grid)).toEqual(first)

		goTo(grid, 0, 16383)
		zoom(grid, 25)
		expect(view(grid).cols.last).toBe(16383)

		act(() => grid.model.setSheet(grid.model.getSnapshot().sheets[1]?.id ?? 0))
		await settleGrid()
		grid.paint()
		zoom(grid, 10)
		expect(view(grid).cols).toMatchObject({ first: 0, last: 9 })
	})

	it("opens a sheet where it was left near the extent's end after zooming out on another one", async () => {
		largeWindow()

		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(15, PLAIN), sheet(12.75, PLAIN)] }) })
		const [first = 0, second = 0] = grid.model.getSnapshot().sheets.map(entry => entry.id)
		const show = async (id: number): Promise<void> => {
			act(() => grid.model.setSheet(id))
			await settleGrid()
			grid.paint()
		}

		act(() => grid.handle.renderer.scrollBy(2000, 6000))
		grid.paint()
		await rest(grid)

		const left = firsts(grid)

		expect(left.row).toBeGreaterThan(50)
		await show(second)
		zoom(grid, 25)
		await show(first)
		expect(firsts(grid)).toEqual(left)
		zoom(grid, 100)
		expect(firsts(grid)).toEqual(left)
	})

	it("opens a split and frozen panes scrolled past the used cells where the file has them", async () => {
		largeWindow()

		const far = (body: string): string => `<sheetViews><sheetView zoomScale="25" workbookViewId="0">${body}</sheetView></sheetViews>`
		const grid = await mountGrid({
			bytes: buildFixture({
				sheets: [
					sheet(15, far('<pane ySplit="3000" topLeftCell="A91" activePane="bottomLeft"/>')),
					sheet(12.75, far('<pane ySplit="1" topLeftCell="A365" activePane="bottomLeft" state="frozen"/>'))
				]
			})
		})

		expect(view(grid).rows).toMatchObject({ split: true, first: 90 })
		act(() => grid.model.setSheet(grid.model.getSnapshot().sheets[1]?.id ?? 0))
		await settleGrid()
		grid.paint()
		expect(view(grid).rows).toMatchObject({ frozen: 1, first: 364 })
	})

	it("keeps its place when the extent a zoom shrinks cuts the browser's offset during a finger's pan", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(15, PLAIN)] }) })
		const { scroller } = grid
		const extent = scroller.querySelector<HTMLElement>(".fo-sheet-extent")

		if (extent === null) throw new Error("no extent")

		// The browser keeps its offset within the extent, however far that shrinks.
		let at = 0

		Object.defineProperty(scroller, "scrollTop", {
			configurable: true,
			get: () => (at = Math.max(0, Math.min(at, parseFloat(extent.style.height) - scroller.clientHeight))),
			set: (value: number) => {
				at = value
			}
		})
		goTo(grid, 1000, 0)

		const scrolled = (delta: number): void => {
			act(() => {
				scroller.scrollTop += delta
				scroller.dispatchEvent(new Event("scroll"))
			})
			grid.paint()
		}

		act(() => {
			scroller.dispatchEvent(Object.assign(new Event("touchstart"), { touches: [{}] }))
		})
		scrolled(-40)

		const first = view(grid).rows.first
		const before = scroller.scrollTop

		zoom(grid, 50)
		expect(scroller.scrollTop).toBeLessThan(before)
		expect(view(grid).rows.first).toBe(first)
		// The event the browser sends for the cut, then the pan going on.
		scrolled(0)
		expect(view(grid).rows.first).toBe(first)
		scrolled(-20)
		expect(view(grid).rows.first).toBe(first - 2)
	})

	it("keeps its place when the scrolling settles before the zoom is drawn", async () => {
		largeWindow()

		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(15, PLAIN)] }) })

		// Blank rows and columns past the active cell, ending on part of a pixel as a drag past the edge does.
		for (let k = 0; k < 10; k++) {
			act(() => grid.handle.renderer.scrollBy(400, 900))
			grid.paint()
		}

		const { rows, cols } = view(grid)

		act(() =>
			grid.handle.renderer.scrollBy(
				cols.axis.offset(cols.first) - cols.scroll + 0.4,
				rows.axis.offset(rows.first) - rows.scroll + 0.4
			)
		)
		grid.paint()

		const first = firsts(grid)

		expect(Number.isInteger(view(grid).rows.scroll)).toBe(false)
		expect(first.row).toBeGreaterThan(200)

		// The frames asked for so far, then none before the timer.
		await act(() => new Promise<void>(resolve => requestAnimationFrame(() => setTimeout(resolve, 0))))

		const frames = vi.spyOn(globalThis, "requestAnimationFrame").mockReturnValue(1)

		await act(async () => {
			grid.scroller.dispatchEvent(new Event("scroll"))
			grid.model.setZoom(25)
			await new Promise(resolve => setTimeout(resolve, 200))
		})
		frames.mockRestore()
		grid.paint()
		expect(firsts(grid)).toEqual(first)
	})
})

// Display scaling or the browser's zoom: a row's start is not always a whole device pixel.
describe.each([1.25, 1.5])("SheetGrid at a device pixel ratio of %d", ratio => {
	beforeEach(() => {
		vi.stubGlobal("devicePixelRatio", ratio)
	})
	afterEach(() => {
		vi.unstubAllGlobals()
	})

	// The browser keeps its own offsets on device pixels.
	function snapScroller(scroller: HTMLElement): void {
		for (const side of ["scrollTop", "scrollLeft"] as const) {
			let at = scroller[side]

			Object.defineProperty(scroller, side, {
				configurable: true,
				get: () => at,
				set: (value: number) => {
					at = Math.round(value * ratio) / ratio
				}
			})
		}
	}

	it("leaves a row revealed at the top there once the scrolling settles", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN)] }) })

		snapScroller(grid.scroller)

		for (const row of [61, 62, 63]) {
			goTo(grid, 200, 0)
			goTo(grid, row, 0)
			expect(view(grid).rows).toMatchObject({ first: row, scroll: row * 17 })
			await rest(grid)
			expect(view(grid).rows).toMatchObject({ first: row, scroll: row * 17 })
		}
	})

	it("settles part of a pixel on the nearest whole one, never before the row it is just into", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN)] }) })

		snapScroller(grid.scroller)
		act(() => grid.handle.renderer.scrollBy(0, 1037.35))
		grid.paint()
		await rest(grid)
		expect(view(grid).rows.scroll).toBeCloseTo(Math.round(1037.35 * ratio) / ratio, 1)

		act(() => grid.handle.renderer.scrollBy(0, 1037.1 - view(grid).rows.scroll))
		grid.paint()
		await rest(grid)
		expect(view(grid).rows).toMatchObject({ first: 61, scroll: 1037 })
	})

	it("keeps a row and a column whole at the start by a zoom and a return to the sheet", async () => {
		const grid = await mountGrid({ bytes: buildFixture({ sheets: [sheet(12.75, PLAIN), sheet(15, PLAIN)] }) })
		const [one = 0, two = 0] = grid.model.getSnapshot().sheets.map(entry => entry.id)
		const show = async (id: number): Promise<void> => {
			act(() => grid.model.setSheet(id))
			await settleGrid()
			grid.paint()
		}

		snapScroller(grid.scroller)

		for (const place of [61, 62, 63]) {
			goTo(grid, 200, 100)
			goTo(grid, place, place)

			const whole = { row: place, col: place }

			for (const percent of [75, 110, 125, 200, 100]) {
				zoom(grid, percent)
				expect(firsts(grid)).toEqual(whole)
				await show(two)
				await show(one)
				expect(firsts(grid)).toEqual(whole)
			}

			for (const percent of [85, 115, 100]) {
				act(() => {
					grid.handle.renderer.zoomAt(percent, 0, 0)
				})
				grid.paint()
				expect(firsts(grid)).toEqual(whole)
			}
		}
	})
})
