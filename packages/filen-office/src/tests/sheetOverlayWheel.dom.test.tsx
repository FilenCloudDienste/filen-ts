// @vitest-environment happy-dom
import { act, createElement, createRef } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SheetGrid, type SheetGridHandle, type SheetGridModel } from "../react/sheet/index"
import { SheetObjects } from "../react/sheet/drawings/SheetObjects"
import type { GridView } from "../react/sheet/view"
import { DRAWINGS, PNG, withMedia } from "./sheetDrawingsFixtures"
import { openGrid, registerSheetGridDom, settleGrid, trackRoot } from "./sheetGridDomFixtures.dom"
import { buildFixture } from "./sheetSessionFixtures"

// The wheel and a trackpad's pinch over a drawing object, which lies beside the grid's scroller: the sheet zooms and
// scrolls as it does under the pointer over cells.

registerSheetGridDom()
afterEach(() => {
	vi.unstubAllGlobals()
})

interface Mounted {
	readonly model: SheetGridModel
	readonly handle: SheetGridHandle
	readonly scroller: HTMLElement
	readonly picture: HTMLElement
}

async function mount(sheetViews: string): Promise<Mounted> {
	const [first, ...rest] = DRAWINGS.sheets

	if (first === undefined) throw new Error("no sheet")

	const bytes = withMedia(buildFixture({ ...DRAWINGS, sheets: [{ ...first, body: sheetViews + (first.body ?? "") }, ...rest] }), {
		"xl/media/image1.png": PNG
	})
	const { model } = await openGrid({ bytes, forwardEvents: true })
	const ref = createRef<SheetGridHandle>()
	const container = document.createElement("div")
	const root = trackRoot(createRoot(container))
	const render = (objects: boolean): void => {
		const sheet = model.getSnapshot().sheet
		const children = objects
			? createElement(SheetObjects, {
					grid: model,
					handle: ref,
					sheet,
					drawings: model.layout(sheet)?.extensions?.drawings,
					source: { render: () => Promise.resolve(null), media: () => Promise.resolve(null) },
					selected: null,
					canEdit: true,
					onSelect: () => undefined,
					onMove: () => Promise.resolve(true),
					onDelete: () => undefined,
					label: object => object.name
				})
			: null

		root.render(createElement(SheetGrid, { ref, grid: model, label: "Sheet", editorLabel: "Cell entry" }, children))
	}

	document.body.append(container)
	act(() => {
		render(false)
	})
	await settleGrid()
	// The drawing is read beside the sheet; the grid's handle is there by now.
	act(() => {
		render(true)
	})
	await settleGrid()

	const handle = ref.current
	const picture = container.querySelector<HTMLElement>('[aria-label="Picture 1"]')
	const scroller = container.querySelector<HTMLElement>(".fo-sheet-scroller")

	if (handle === null || picture === null || scroller === null) throw new Error("not mounted")

	act(() => {
		handle.renderer.paint()
	})

	return { model, handle, scroller, picture }
}

function view(handle: SheetGridHandle): GridView {
	const current = handle.renderer.currentView()

	if (current === null) throw new Error("no view")

	return current
}

// Dispatched with the fields the DOM in the tests drops from its init; whether the page's own default was prevented.
function send(target: Element, type: string, fields: Readonly<Record<string, unknown>>): boolean {
	const event =
		type === "wheel"
			? new WheelEvent(type, { bubbles: true, cancelable: true, ...fields })
			: new Event(type, { bubbles: true, cancelable: true })

	for (const [name, value] of Object.entries({ clientX: 200, clientY: 60, ...fields })) Object.defineProperty(event, name, { value })

	act(() => {
		target.dispatchEvent(event)
	})

	return event.defaultPrevented
}

describe("the wheel over a drawing object", () => {
	it("zooms the sheet, never the page, with Ctrl and by a trackpad's pinch in Safari, once each", async () => {
		const { model, picture, scroller } = await mount("")

		expect(send(picture, "wheel", { deltaY: -100, ctrlKey: true })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(115)
		expect(send(scroller, "wheel", { deltaY: 100, ctrlKey: true })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(100)

		expect(send(picture, "gesturestart", { scale: 1 })).toBe(true)
		expect(send(picture, "gesturechange", { scale: 1.5 })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(150)
		// The pinch's own Ctrl+wheel events add nothing.
		expect(send(picture, "wheel", { deltaY: -100, ctrlKey: true })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(150)
		expect(send(picture, "gestureend", { scale: 1.5 })).toBe(true)
	})

	it("holds the zoom while the object is pressed, or under fingers, whose drag measures at it", async () => {
		const { model, picture } = await mount("")

		expect(send(picture, "wheel", { deltaY: -100, ctrlKey: true, buttons: 1 })).toBe(true)
		send(picture, "touchstart", { touches: [{}, {}] })
		expect(send(picture, "gesturestart", { scale: 1 })).toBe(true)
		send(picture, "gesturechange", { scale: 2 })
		send(picture, "gestureend", { scale: 2 })
		expect(model.getSnapshot().zoom).toBeNull()
	})

	it("scrolls the sheet by the step, in lines and sideways with Shift", async () => {
		const { handle, picture } = await mount("")
		const rowHeight = view(handle).rows.axis.size(0)

		// Not prevented: the scrolling is the grid's own.
		expect(send(picture, "wheel", { deltaY: 100 })).toBe(false)
		expect(view(handle).rows.scroll).toBe(100)
		send(picture, "wheel", { deltaY: 3, deltaMode: 1 })
		expect(view(handle).rows.scroll).toBe(100 + 3 * rowHeight)
		send(picture, "wheel", { deltaY: 40, shiftKey: true })
		expect(view(handle).rows.scroll).toBe(100 + 3 * rowHeight)
		expect(view(handle).cols.scroll).toBe(40)
	})

	it("goes the way the page scrolls on a right-to-left sheet", async () => {
		const { handle, picture } = await mount('<sheetViews><sheetView rightToLeft="1" workbookViewId="0"/></sheetViews>')

		act(() => {
			handle.renderer.scrollBy(300, 0)
		})
		send(picture, "wheel", { deltaX: 100 })
		expect(view(handle).cols.scroll).toBe(200)
	})

	it("scrolls the leading pane of a split window it is over, alone", async () => {
		const { handle, picture } = await mount(
			'<sheetViews><sheetView workbookViewId="0"><pane ySplit="1500" topLeftCell="A31" activePane="bottomLeft"/><selection pane="bottomLeft" activeCell="A31" sqref="A31"/></sheetView></sheetViews>'
		)
		const { rows } = view(handle)

		send(picture, "wheel", { deltaY: rows.axis.size(0) * 3 })
		expect(view(handle).rows.frozenFirst).toBe(3)
		expect(view(handle).rows.first).toBe(rows.first)
	})
})
