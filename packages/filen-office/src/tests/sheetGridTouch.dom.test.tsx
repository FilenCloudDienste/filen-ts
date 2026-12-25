// @vitest-environment happy-dom
import { act } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { SHEET_MAX_ROWS } from "../core/sheet/protocol"
import { DEFAULT_THEME, type SheetGridHandle, type SheetGridProps } from "../react/sheet/index"
import { DOUBLE_TAP_MS, LONG_PRESS_MS, dragStartHandle, isDoubleTap, isSoleCell, isTap } from "../react/sheet/touch/gestures"
import { cellSelection } from "../react/sheet/selection"
import { toDom } from "../react/sheet/scroll"
import { bodyTotal } from "../react/sheet/view"
import { type MountedGrid, mountGrid, pointer as dispatchPointer, registerSheetGridDom, settleGrid } from "./sheetGridDomFixtures.dom"
import { BASIC, buildFixture } from "./sheetSessionFixtures"
import { KEPT, barChart, withChartsheet } from "./sheetChartFixtures"

// The grid under a finger and a screen reader: a tap selects, a double tap opens the entry with the soft keyboard
// (the hidden input focused first), a long press or a tap on the cell that is the selection asks for the touch menu,
// the start handle drags a touch selection wider, keys and the mouse leave touch; a wheel on a sheet past the
// browsers' scroll range moves the sheet by its own pixels; the live region says the selection.

afterEach(() => {
	vi.useRealTimers()
})
// Registered after the timers' hook, so the grids unmount before real timers come back.
registerSheetGridDom()

async function wait(ms: number): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, ms)))
}

// The grid's own element as the root.
type Mounted = Omit<MountedGrid, "root"> & { readonly root: HTMLElement; readonly menu: boolean[] }

async function mount(props: Partial<SheetGridProps> = {}, bytes = buildFixture(BASIC)): Promise<Mounted> {
	const menu: boolean[] = []
	const mounted = await mountGrid({
		bytes,
		props: {
			describeSelection: range => `${range} selected`,
			onTouchMenu: shown => menu.push(shown),
			...props
		}
	})

	return { ...mounted, root: mounted.sheet, menu }
}

// A finger unless init says otherwise.
function pointer(target: Element, type: string, init: PointerEventInit): void {
	dispatchPointer(target, type, { pointerType: "touch", ...init })
}

function cellCenter(handle: SheetGridHandle, row: number, col: number): { clientX: number; clientY: number } {
	const view = handle.renderer.currentView()

	if (view === null) throw new Error("no view")

	const box = handle.renderer.cellBox(view, { row, col })

	if (box === null) throw new Error("off screen")

	return { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2 }
}

function tap(scroller: Element, at: { clientX: number; clientY: number }, pointerId = 1): void {
	pointer(scroller, "pointerdown", { ...at, pointerId })
	pointer(scroller, "pointerup", { ...at, pointerId })
}

function live(root: HTMLElement): string {
	return root.querySelector(".fo-sheet-live")?.textContent ?? ""
}

function startHandle(root: HTMLElement): HTMLElement {
	return root.querySelector<HTMLElement>(".fo-sheet-touch-handle") as HTMLElement
}

describe("touch gestures", () => {
	it("tells a tap from a pan and a slow press, and a double tap from two taps apart or on two cells", () => {
		const press = { pointerId: 1, x: 100, y: 100, time: 0 }

		expect(isTap(press, 104, 103, 120)).toBe(true)
		expect(isTap(press, 100, 140, 120)).toBe(false)
		expect(isTap(press, 100, 100, 900)).toBe(false)

		const first = { x: 100, y: 100, time: 0, cell: { row: 2, col: 1 } }

		expect(isDoubleTap(first, { x: 108, y: 96, time: DOUBLE_TAP_MS - 10, cell: { row: 2, col: 1 } })).toBe(true)
		expect(isDoubleTap(first, { x: 100, y: 100, time: DOUBLE_TAP_MS + 50, cell: { row: 2, col: 1 } })).toBe(false)
		expect(isDoubleTap(first, { x: 104, y: 100, time: 100, cell: { row: 2, col: 2 } })).toBe(false)
		expect(isDoubleTap(null, first)).toBe(false)
	})

	it("counts a merge as one cell, and drags a start handle from the range's end corner", () => {
		const merges = [{ startRow: 1, startCol: 1, endRow: 2, endCol: 2 }]

		expect(isSoleCell(cellSelection({ row: 1, col: 1 }, merges), { row: 1, col: 1 }, merges)).toBe(true)
		expect(isSoleCell(cellSelection({ row: 4, col: 4 }, []), { row: 4, col: 5 }, [])).toBe(false)

		const selection = cellSelection({ row: 3, col: 3 }, [])
		const range = { startRow: 3, startCol: 3, endRow: 3, endCol: 3 }
		const up = dragStartHandle(selection, range, { row: 1, col: 1 }, [])

		expect(up.ranges).toEqual([{ startRow: 1, startCol: 1, endRow: 3, endCol: 3 }])
		expect(up.active).toEqual({ row: 3, col: 3 })

		// Dragged past the end corner the range flips; the active cell stays inside it.
		const wide = { startRow: 1, startCol: 1, endRow: 3, endCol: 3 }
		const past = dragStartHandle({ ...up, active: { row: 1, col: 1 } }, wide, { row: 5, col: 5 }, [])

		expect(past.ranges).toEqual([{ startRow: 3, startCol: 3, endRow: 5, endCol: 5 }])
		expect(past.active).toEqual({ row: 5, col: 5 })
	})
})

describe("SheetGrid under a finger", () => {
	it("selects on a tap, opens the entry on a double tap with the hidden input focused first, and ignores the browser's dblclick", async () => {
		const { scroller, model, handle, root } = await mount()
		const sink = root.querySelector<HTMLInputElement>(".fo-sheet-touch-sink") as HTMLInputElement
		const sinkFocus = vi.spyOn(sink, "focus")

		tap(scroller, cellCenter(handle, 2, 1))

		expect(model.getSnapshot().selection.active).toEqual({ row: 2, col: 1 })
		expect(model.getSnapshot().editing).toBeNull()

		tap(scroller, cellCenter(handle, 2, 1), 2)

		const editor = document.querySelector<HTMLTextAreaElement>("textarea.fo-sheet-editor")

		expect(sinkFocus).toHaveBeenCalledOnce()
		expect(model.getSnapshot().editing).toMatchObject({ row: 2, col: 1, mode: "edit" })
		// Synchronously, within the tap: the keyboard stays up as focus moves to the entry's field.
		expect(document.activeElement).toBe(editor)

		act(() => model.cancelEditing())
		act(() => {
			scroller.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, ...cellCenter(handle, 2, 1) }))
		})

		expect(model.getSnapshot().editing).toBeNull()
	})

	it("lays the entry out at 16 px or more where a finger may edit, drawn scaled back to the cell's size", async () => {
		const media = vi.spyOn(globalThis, "matchMedia").mockImplementation(
			query =>
				({
					matches: query === "(any-pointer: coarse)",
					media: query,
					addEventListener: () => undefined,
					removeEventListener: () => undefined
				}) as unknown as MediaQueryList
		)

		const { scroller, model, handle, root } = await mount()

		tap(scroller, cellCenter(handle, 2, 1))
		tap(scroller, cellCenter(handle, 2, 1), 2)
		act(() => handle.renderer.paint())

		const box = root.querySelector<HTMLElement>(".fo-sheet-editor-box") as HTMLElement
		const px = Number(/([\d.]+)px/u.exec(box.style.font)?.[1])
		const scale = Number(/scale\(([\d.]+)\)/u.exec(box.style.transform)?.[1])
		const cell = handle.renderer.cellBox(handle.renderer.currentView() as NonNullable<ReturnType<typeof handle.renderer.currentView>>, {
			row: 2,
			col: 1
		})

		expect(model.getSnapshot().editing).not.toBeNull()
		// Calibri 11 at 100% is 14.67 px: laid out at 16, shown at 16 x scale.
		expect(px).toBeGreaterThanOrEqual(16)
		expect(px * scale).toBeCloseTo(14.67, 1)
		expect(Number.parseFloat(box.style.getPropertyValue("--fo-sheet-editor-min-width")) * scale).toBeCloseTo(cell?.width ?? 0, 3)
		expect(box.style.transformOrigin).toBe("top left")
		media.mockRestore()
	})

	it("asks for the menu after a long press, selecting the cell unless the selection holds it, and the release is no tap", async () => {
		const { scroller, model, handle, menu } = await mount()

		act(() =>
			model.select({
				...cellSelection({ row: 0, col: 0 }, []),
				focus: { row: 2, col: 2 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }]
			})
		)

		const inside = cellCenter(handle, 1, 1)

		pointer(scroller, "pointerdown", inside)
		await wait(LONG_PRESS_MS + 50)
		pointer(scroller, "pointerup", inside)

		expect(menu.at(-1)).toBe(true)
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }])

		const outside = cellCenter(handle, 4, 3)

		pointer(scroller, "pointerdown", { ...outside, pointerId: 2 })
		await wait(LONG_PRESS_MS + 50)
		pointer(scroller, "pointerup", { ...outside, pointerId: 2 })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 4, startCol: 3, endRow: 4, endCol: 3 }])
		expect(model.getSnapshot().editing).toBeNull()

		// A finger that moves pans: no long press.
		const count = menu.length

		pointer(scroller, "pointerdown", { ...cellCenter(handle, 6, 1), pointerId: 3 })
		pointer(scroller, "pointermove", { ...cellCenter(handle, 6, 1), clientY: cellCenter(handle, 6, 1).clientY + 30, pointerId: 3 })
		await wait(LONG_PRESS_MS + 50)
		pointer(scroller, "pointercancel", { pointerId: 3 })

		expect(menu.slice(count)).not.toContain(true)
		expect(model.getSnapshot().selection.active).toEqual({ row: 4, col: 3 })
	})

	it("asks for the menu on a tap on the cell that is the selection once no second tap came, and a mouse press puts it away", async () => {
		const { scroller, handle, menu } = await mount()

		tap(scroller, cellCenter(handle, 1, 1))
		await wait(DOUBLE_TAP_MS + 50)

		expect(menu.at(-1)).toBe(false)

		tap(scroller, cellCenter(handle, 1, 1), 2)

		expect(menu.at(-1)).toBe(false)

		await wait(DOUBLE_TAP_MS + 50)

		expect(menu.at(-1)).toBe(true)

		pointer(scroller, "pointerdown", { ...cellCenter(handle, 3, 3), pointerType: "mouse", pointerId: 9 })
		pointer(scroller, "pointerup", { ...cellCenter(handle, 3, 3), pointerType: "mouse", pointerId: 9 })

		expect(menu.at(-1)).toBe(false)
	})

	it("shows the start handle for a touch selection only, and dragging it widens the selection from its end corner", async () => {
		const { scroller, model, handle, root, menu, paint } = await mount()

		tap(scroller, cellCenter(handle, 3, 3))
		paint()

		const element = startHandle(root)

		expect(element.hidden).toBe(false)

		const target = cellCenter(handle, 1, 1)

		pointer(element, "pointerdown", { ...target, pointerId: 4 })
		pointer(element, "pointermove", { ...target, pointerId: 4 })
		pointer(element, "pointerup", { ...target, pointerId: 4 })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 1, startCol: 1, endRow: 3, endCol: 3 }])
		expect(model.getSnapshot().selection.active).toEqual({ row: 3, col: 3 })
		expect(menu.at(-1)).toBe(true)
		expect(live(root)).toBe("D4, B2:D4 selected")

		// A key is no finger's.
		act(() => {
			scroller.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))
		})
		paint()

		expect(startHandle(root).hidden).toBe(true)
		expect(menu.at(-1)).toBe(false)
	})

	it("asks for no menu when the app takes the selection let go: a tap on the sole cell or the start handle's drag", async () => {
		let ends = 0
		const { scroller, model, handle, root, menu, paint } = await mount({
			onSelectEnd: () => {
				ends++

				return true
			}
		})

		tap(scroller, cellCenter(handle, 3, 3))
		await wait(DOUBLE_TAP_MS + 50)
		// The cell that is the selection, tapped again once no double tap is coming.
		tap(scroller, cellCenter(handle, 3, 3), 2)
		await wait(DOUBLE_TAP_MS + 50)

		expect(ends).toBe(2)
		expect(menu.includes(true)).toBe(false)

		paint()

		const element = startHandle(root)
		const target = cellCenter(handle, 1, 1)

		pointer(element, "pointerdown", { ...target, pointerId: 4 })
		pointer(element, "pointermove", { ...target, pointerId: 4 })
		pointer(element, "pointerup", { ...target, pointerId: 4 })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 1, startCol: 1, endRow: 3, endCol: 3 }])
		expect(ends).toBe(3)
		expect(menu.includes(true)).toBe(false)

		// A drag the handle lets go of with a cancel is no selection let go.
		pointer(element, "pointerdown", { ...target, pointerId: 5 })
		pointer(element, "pointercancel", { ...target, pointerId: 5 })

		expect(ends).toBe(3)
	})

	it("takes a merge as its first cell wherever it is tapped: a tap selects, one more asks for the menu, two edit", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>title</t></is></c></row></sheetData><mergeCells count="1"><mergeCell ref="A1:C1"/></mergeCells>'
		const { scroller, model, handle, menu } = await mount({}, buildFixture({ sheets: [{ name: "One", body }] }))
		const box = handle.cellRect({ row: 0, col: 0 }) as { x: number; y: number; width: number; height: number }
		const at = (share: number) => ({ clientX: box.x + box.width * share, clientY: box.y + box.height / 2 })

		tap(scroller, at(0.5))
		expect(model.getSnapshot().selection.active).toEqual({ row: 0, col: 0 })
		await wait(DOUBLE_TAP_MS + 50)

		tap(scroller, at(0.9), 2)
		await wait(DOUBLE_TAP_MS + 50)
		expect(menu.at(-1)).toBe(true)

		tap(scroller, at(0.5), 3)
		tap(scroller, at(0.5), 4)
		expect(model.getSnapshot().editing).toMatchObject({ row: 0, col: 0, text: "title" })
	})

	it("ends an entry pointing at another sheet on a tap there, its own cell staying active", async () => {
		const { scroller, model, handle, menu } = await mount()
		const { sheet, sheets } = model.getSnapshot()
		const view = handle.renderer.currentView()
		const at = cellCenter(handle, 5, 2)

		if (view === null) throw new Error("no view")

		for (const [where, id] of [
			[at, 1],
			[{ clientX: at.clientX, clientY: view.rows.header / 2 }, 3]
		] as const) {
			act(() => handle.goTo({ row: 0, col: 4 }))
			act(() => {
				model.startEditing("=1+2", "enter")
			})
			act(() => model.setSheet(sheets[1]?.id ?? sheet, true))
			await settleGrid()

			tap(scroller, where, id)
			await settleGrid()

			expect(model.getSnapshot().sheet).toBe(sheet)
			expect(model.getSnapshot().editing).toBeNull()
			expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 4, endRow: 0, endCol: 4 }])
			expect(menu.at(-1)).toBe(false)
		}
	})

	it("drags the start handle over frozen rows it began in without scrolling the sheet", async () => {
		const body =
			'<sheetViews><sheetView workbookViewId="0"><pane ySplit="2" topLeftCell="A3" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><sheetData/>'
		const { scroller, model, handle, root, paint } = await mount({}, buildFixture({ sheets: [{ name: "One", body }] }))

		act(() => handle.renderer.scrollBy(0, 300))
		paint()
		tap(scroller, cellCenter(handle, 0, 3))
		paint()

		const element = startHandle(root)
		const target = cellCenter(handle, 0, 1)

		pointer(element, "pointerdown", { ...cellCenter(handle, 0, 3), pointerId: 4 })
		pointer(element, "pointermove", { ...target, pointerId: 4 })
		await wait(100)
		pointer(element, "pointerup", { ...target, pointerId: 4 })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: 0, endCol: 3 }])
		expect(handle.renderer.currentView()?.rows.scroll).toBe(300)
	})

	it("opens the entry from the handle's editActive, and refuses it read-only", async () => {
		const { model, handle } = await mount()

		let opened = false

		act(() => {
			opened = handle.editActive()
		})

		expect(opened).toBe(true)
		expect(document.activeElement).toBe(document.querySelector("textarea.fo-sheet-editor"))

		act(() => model.cancelEditing())
		act(() => model.setReadOnly(true))
		act(() => {
			opened = handle.editActive()
		})

		expect(opened).toBe(false)
		expect(document.querySelector("textarea.fo-sheet-editor")).toBeNull()
	})
})

describe("SheetGrid scrolling past the browsers' range", () => {
	function wheel(scroller: HTMLElement, init: WheelEventInit): boolean {
		let taken = false

		act(() => {
			const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })

			// The DOM in the tests drops a wheel's modifier keys from its init.
			if (init.ctrlKey === true) Object.defineProperty(event, "ctrlKey", { value: true })

			scroller.dispatchEvent(event)
			taken = event.defaultPrevented
		})

		return taken
	}

	it("leaves a wheel to the browser on a sheet it can scroll itself, and takes it in the sheet's own pixels past that", async () => {
		const { scroller, handle, paint } = await mount()

		expect(wheel(scroller, { deltaY: 100 })).toBe(false)

		act(() => handle.goTo({ row: SHEET_MAX_ROWS - 1, col: 0 }))
		paint()

		const before = handle.renderer.currentView()?.rows.scroll ?? 0

		expect(wheel(scroller, { deltaY: -100 })).toBe(true)
		expect((handle.renderer.currentView()?.rows.scroll ?? 0) - before).toBe(-100)

		// Lines, as Firefox sends a mouse wheel's steps: a row at the default height each.
		const rowHeight = handle.renderer.currentView()?.rows.axis.defaultSize ?? 0
		const lines = handle.renderer.currentView()?.rows.scroll ?? 0

		expect(wheel(scroller, { deltaY: -3, deltaMode: 1 })).toBe(true)
		expect(lines - (handle.renderer.currentView()?.rows.scroll ?? 0)).toBe(3 * rowHeight)
	})
})

describe("SheetGrid zoomed by gesture", () => {
	function wheel(scroller: HTMLElement, init: WheelEventInit): boolean {
		let taken = false

		act(() => {
			const event = new WheelEvent("wheel", { bubbles: true, cancelable: true, ...init })

			// The DOM in the tests drops a wheel's modifier keys and position from its init.
			if (init.ctrlKey === true) Object.defineProperty(event, "ctrlKey", { value: true })

			Object.defineProperty(event, "clientX", { value: init.clientX ?? 0 })
			Object.defineProperty(event, "clientY", { value: init.clientY ?? 0 })
			scroller.dispatchEvent(event)
			taken = event.defaultPrevented
		})

		return taken
	}

	type Point = { readonly clientX: number; readonly clientY: number }

	function touch(scroller: HTMLElement, type: "touchstart" | "touchmove" | "touchend", points: readonly Point[]): boolean {
		let taken = false

		act(() => {
			const event = new Event(type, { bubbles: true, cancelable: true })

			Object.defineProperty(event, "touches", { value: points })
			scroller.dispatchEvent(event)
			taken = event.defaultPrevented
		})

		return taken
	}

	function gesture(scroller: HTMLElement, type: string, scale: number, at: Point): boolean {
		let taken = false

		act(() => {
			const event = new Event(type, { bubbles: true, cancelable: true })

			Object.assign(event, { scale, ...at })
			scroller.dispatchEvent(event)
			taken = event.defaultPrevented
		})

		return taken
	}

	it("zooms the sheet, never the page, by a mouse wheel's steps with Ctrl and a trackpad pinch's small increments", async () => {
		const { scroller, model } = await mount()

		expect(wheel(scroller, { deltaY: -100, ctrlKey: true, clientX: 300, clientY: 200 })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(115)
		// Lines, as Firefox sends a mouse wheel's steps.
		expect(wheel(scroller, { deltaY: 3, deltaMode: 1, ctrlKey: true, clientX: 300, clientY: 200 })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(100)

		// A pinch's increments below a whole percent add up.
		for (let step = 0; step < 10; step++) wheel(scroller, { deltaY: -0.4, ctrlKey: true, clientX: 300, clientY: 200 })

		expect(model.getSnapshot().zoom).toBe(104)

		for (let step = 0; step < 40; step++) wheel(scroller, { deltaY: -100, ctrlKey: true })

		expect(model.getSnapshot().zoom).toBe(400)

		for (let step = 0; step < 40; step++) wheel(scroller, { deltaY: 100, ctrlKey: true })

		expect(model.getSnapshot().zoom).toBe(10)
	})

	it("keeps the cell under the pointer where it is", async () => {
		const { scroller, handle, model, paint } = await mount()

		act(() => handle.goTo({ row: 300, col: 30 }))
		paint()

		const view = handle.renderer.currentView()

		if (view === null) throw new Error("no view")

		const row = view.rows.first + 4
		const col = view.cols.first + 2
		const at = cellCenter(handle, row, col)

		wheel(scroller, { deltaY: -100, ctrlKey: true, ...at })
		paint()
		expect(model.getSnapshot().zoom).toBe(115)
		expect(handle.renderer.hit(at.clientX, at.clientY, 0)).toMatchObject({ kind: "cell", row, col })

		wheel(scroller, { deltaY: 100, ctrlKey: true, ...at })
		wheel(scroller, { deltaY: 100, ctrlKey: true, ...at })
		paint()
		expect(model.getSnapshot().zoom).toBe(85)
		expect(handle.renderer.hit(at.clientX, at.clientY, 0)).toMatchObject({ kind: "cell", row, col })
	})

	it("lands on whole device pixels, and keeps the row far down whose size scales to no whole pixel", async () => {
		const { scroller, handle, model, paint } = await mount(
			{},
			buildFixture({ sheets: [{ name: "One", body: '<sheetFormatPr defaultRowHeight="12.75" customHeight="1"/><sheetData/>' }] })
		)

		act(() => handle.goTo({ row: 1000, col: 30 }))
		paint()

		const view = handle.renderer.currentView()

		if (view === null) throw new Error("no view")

		const row = view.rows.first + 6
		const box = cellCenter(handle, row, view.cols.first + 2)
		const at = { clientX: box.clientX + 3, clientY: box.clientY + 2 }

		for (const [deltaY, zoom] of [
			[-100, 115],
			[100, 100],
			[100, 85],
			[100, 70],
			[-2, 71]
		] as const) {
			wheel(scroller, { deltaY, ctrlKey: true, ...at })
			paint()

			const now = handle.renderer.currentView()

			expect(model.getSnapshot().zoom).toBe(zoom)
			expect(Number.isInteger(now?.rows.scroll)).toBe(true)
			expect(Number.isInteger(now?.cols.scroll)).toBe(true)
			expect(handle.renderer.hit(at.clientX, at.clientY, 0)).toMatchObject({ kind: "cell", row })
		}
	})

	it("puts a sheet dragged by parts of a pixel back on whole ones once the scrolling settles", async () => {
		const { handle, scroller, paint } = await mount()

		act(() => handle.renderer.scrollBy(10.4, 60.4))
		act(() => {
			scroller.dispatchEvent(new Event("scroll"))
		})
		paint()
		expect(handle.renderer.currentView()?.rows.scroll).toBeCloseTo(60.4)
		await wait(250)
		paint()
		expect(handle.renderer.currentView()?.rows.scroll).toBe(60)
		expect(handle.renderer.currentView()?.cols.scroll).toBe(10)
	})

	it("zooms by two fingers spreading, keeping the browser from panning only during the pinch, and neither finger taps", async () => {
		const { scroller, model, handle } = await mount()
		const first = cellCenter(handle, 3, 1)
		const second = cellCenter(handle, 6, 4)
		const before = model.getSnapshot().selection.active
		const a = { clientX: 200, clientY: 150 }
		const b = { clientX: 300, clientY: 150 }

		touch(scroller, "touchstart", [first])
		pointer(scroller, "pointerdown", { ...first, pointerId: 1, isPrimary: true })
		touch(scroller, "touchstart", [a, b])
		pointer(scroller, "pointerdown", { ...second, pointerId: 2, isPrimary: false })

		expect(touch(scroller, "touchmove", [a, { clientX: 400, clientY: 150 }])).toBe(true)
		expect(model.getSnapshot().zoom).toBe(200)
		expect(
			touch(scroller, "touchmove", [
				{ clientX: 225, clientY: 150 },
				{ clientX: 275, clientY: 150 }
			])
		).toBe(true)
		expect(model.getSnapshot().zoom).toBe(50)

		pointer(scroller, "pointerup", { ...second, pointerId: 2, isPrimary: false })
		touch(scroller, "touchend", [a])
		pointer(scroller, "pointerup", { ...first, pointerId: 1, isPrimary: true })
		touch(scroller, "touchend", [])

		expect(model.getSnapshot().selection.active).toEqual(before)
		// One finger pans: its moves are the browser's again.
		touch(scroller, "touchstart", [a])
		expect(touch(scroller, "touchmove", [b])).toBe(false)
		expect(model.getSnapshot().zoom).toBe(50)
	})

	it("zooms by Safari's gesture events, the page's zoom taken, and a Ctrl+wheel during one is that pinch's", async () => {
		const { scroller, model } = await mount()
		const at = { clientX: 300, clientY: 200 }

		expect(gesture(scroller, "gesturestart", 1, at)).toBe(true)
		expect(gesture(scroller, "gesturechange", 1.5, at)).toBe(true)
		expect(model.getSnapshot().zoom).toBe(150)
		expect(wheel(scroller, { deltaY: -5, ctrlKey: true, ...at })).toBe(true)
		expect(model.getSnapshot().zoom).toBe(150)
		expect(gesture(scroller, "gesturechange", 0.5, at)).toBe(true)
		expect(model.getSnapshot().zoom).toBe(50)
		expect(gesture(scroller, "gestureend", 0.5, at)).toBe(true)

		// Two fingers on a touch screen send them too: the touch events zoom.
		touch(scroller, "touchstart", [at, { clientX: 400, clientY: 200 }])
		gesture(scroller, "gesturestart", 1, at)
		gesture(scroller, "gesturechange", 3, at)
		expect(model.getSnapshot().zoom).toBe(50)
	})
})

describe("SheetGrid panned by a finger on a sheet past the browsers' range", () => {
	function touch(scroller: HTMLElement, type: "touchstart" | "touchend", fingers: number): void {
		act(() => {
			const event = new Event(type, { bubbles: true })

			Object.defineProperty(event, "touches", { value: { length: fingers } })
			scroller.dispatchEvent(event)
		})
	}

	function scrollTo(scroller: HTMLElement, top: number): void {
		act(() => {
			scroller.scrollTop = top
			scroller.dispatchEvent(new Event("scroll"))
		})
	}

	it("moves the sheet by the pixels the finger moves, and maps the scrollbar again once the pan has settled", async () => {
		const { scroller, handle, paint } = await mount()

		act(() => handle.goTo({ row: 500_000, col: 0 }))
		paint()

		const scrolled = (): number => handle.renderer.currentView()?.rows.scroll ?? 0
		const start = scrolled()
		const domStart = scroller.scrollTop

		touch(scroller, "touchstart", 1)
		scrollTo(scroller, domStart + 100)
		paint()
		scrollTo(scroller, domStart + 400)
		paint()

		expect(scrolled() - start).toBe(400)

		touch(scroller, "touchend", 0)
		scrollTo(scroller, domStart + 420)
		paint()
		// The momentum after the finger lifts is the pan's too.
		expect(scrolled() - start).toBe(420)

		await wait(250)
		paint()

		// Settled: the browser's offset is the scaled one of where the sheet is, and the scrollbar maps by position.
		const view = handle.renderer.currentView()

		if (view === null) throw new Error("no view")

		expect(scrolled() - start).toBe(420)
		expect(Math.abs(scroller.scrollTop - toDom(view.rows.scroll, bodyTotal(view.rows), view.rows.bodyView))).toBeLessThan(1)
	})

	// A sheet used to its last rows: its whole height is scaled into the browser's range, and stays so.
	const TALL = buildFixture({
		sheets: [
			{
				name: "Tall",
				body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="1048000"><c r="A1048000"><v>2</v></c></row></sheetData>'
			}
		]
	})

	it("reaches the first and the last row by pans alone on a sheet used to its end", async () => {
		const { scroller, handle, paint } = await mount({}, TALL)
		const scrolled = (): number => handle.renderer.currentView()?.rows.scroll ?? -1
		const range = (): number => {
			const view = handle.renderer.currentView()

			return view === null ? 0 : bodyTotal(view.rows) - view.rows.bodyView
		}

		act(() => handle.goTo({ row: 120, col: 0 }))
		paint()
		await wait(250)
		paint()
		expect(scrolled()).toBeGreaterThan(0)

		// Panned up past the start: the browser stops at 0, which is the first row.
		touch(scroller, "touchstart", 1)
		scrollTo(scroller, Math.max(0, scroller.scrollTop - 5000))
		paint()
		touch(scroller, "touchend", 0)
		expect(scrolled()).toBe(0)

		// Near the end, once the extent holds every row: the browser's end is the last row.
		act(() => handle.goTo({ row: SHEET_MAX_ROWS - 1, col: 0 }))
		paint()
		act(() => handle.goTo({ row: 1_048_200, col: 0 }))
		paint()
		expect(scrolled()).toBeLessThan(range())

		const end = scroller.scrollTop + 50_000

		touch(scroller, "touchstart", 1)
		scrollTo(scroller, end)
		paint()
		expect(scrolled()).toBe(range())
	})

	it("leaves the sheet where it was after an iOS bounce past the start", async () => {
		const { scroller, handle, paint } = await mount()
		let reported: number | null = null
		const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")

		Object.defineProperty(scroller, "scrollTop", {
			configurable: true,
			get(this: Element) {
				return reported ?? (native?.get?.call(this) as number)
			},
			set(this: Element, value: number) {
				native?.set?.call(this, value)
			}
		})

		touch(scroller, "touchstart", 1)

		for (const offset of [-10, -40, -80]) {
			reported = offset
			act(() => scroller.dispatchEvent(new Event("scroll")))
		}

		touch(scroller, "touchend", 0)

		for (const offset of [-40, -8, 0]) {
			reported = offset
			act(() => scroller.dispatchEvent(new Event("scroll")))
		}

		reported = null
		await wait(250)
		paint()

		expect(handle.renderer.currentView()?.rows.scroll).toBe(0)
		expect(scroller.scrollTop).toBe(0)
	})

	it("gives the extent back once the view returns near the used rows", async () => {
		const { scroller, handle, paint } = await mount()
		const rows = (): number => handle.renderer.currentView()?.rows.axis.count ?? 0
		const used = rows()

		act(() => handle.goTo({ row: SHEET_MAX_ROWS - 1, col: 0 }))
		paint()
		expect(rows()).toBe(SHEET_MAX_ROWS)

		act(() => handle.goTo({ row: 0, col: 0 }))
		paint()
		scrollTo(scroller, 0)
		await wait(250)
		paint()

		expect(rows()).toBe(used)

		// A finger's pan from the top now moves the sheet by its own pixels, with no scaling left.
		touch(scroller, "touchstart", 1)
		scrollTo(scroller, 200)
		paint()
		expect(handle.renderer.currentView()?.rows.scroll).toBe(200)
	})
})

describe("SheetGrid for a screen reader", () => {
	it("says the active cell alone, and the selection's range once it holds more than one cell and a drag has let go", async () => {
		const { scroller, handle, root, model } = await mount()

		expect(live(root)).toBe("A1 2")

		pointer(scroller, "pointerdown", { ...cellCenter(handle, 0, 1), pointerType: "mouse" })
		pointer(scroller, "pointermove", { ...cellCenter(handle, 1, 1), pointerType: "mouse" })
		pointer(scroller, "pointermove", { ...cellCenter(handle, 1, 2), pointerType: "mouse" })
		// The ranges a drag passes through are not said: only where it settles.
		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: 1, endCol: 2 }])
		expect(live(root)).toBe("B1 hello")
		pointer(scroller, "pointerup", { ...cellCenter(handle, 1, 2), pointerType: "mouse" })

		expect(model.getSnapshot().selection.ranges).toEqual([{ startRow: 0, startCol: 1, endRow: 1, endCol: 2 }])
		expect(live(root)).toBe("B1 hello, B1:C2 selected")

		const active = document.getElementById(scroller.getAttribute("aria-activedescendant") ?? "")

		expect(active?.getAttribute("aria-colindex")).toBe("2")
		expect(active?.parentElement?.getAttribute("aria-rowindex")).toBe("1")
		// The hidden input is no cell of the row.
		expect(root.querySelector(".fo-sheet-touch-sink")?.getAttribute("aria-hidden")).toBe("true")
	})
})

describe("SheetGrid on a chartsheet", () => {
	function key(target: Element, init: KeyboardEventInit): void {
		act(() => {
			target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }))
		})
	}

	it("draws no selection or fill handle, opens no entry, and moves to no cell by key, pointer or finger", async () => {
		const { model, handle, scroller, root, chrome, paint, menu } = await mount(
			{},
			withChartsheet(buildFixture(BASIC), barChart([KEPT]))
		)
		const selectionDrawn = (): boolean => chrome.calls.some(call => call.fill === DEFAULT_THEME.selectionLine)
		const fillHandle = root.querySelector<HTMLElement>(".fo-sheet-fill-handle") as HTMLElement

		chrome.reset()
		paint()

		// A worksheet first: its selection and fill handle show.
		expect(selectionDrawn()).toBe(true)
		expect(fillHandle.hidden).toBe(false)

		const graph = model.getSnapshot().sheets.find(sheet => sheet.kind === "chartsheet")

		if (graph === undefined) throw new Error("no chartsheet")

		act(() => model.setSheet(graph.id))
		await settleGrid()
		chrome.reset()
		paint()

		expect(model.cellless()).toBe(true)
		expect(selectionDrawn()).toBe(false)
		expect(fillHandle.hidden).toBe(true)
		expect(scroller.getAttribute("aria-activedescendant")).toBeNull()
		expect(live(root)).toBe("")

		const before = model.getSnapshot().selection

		key(scroller, { key: "ArrowDown" })
		key(scroller, { key: "x" })
		key(scroller, { key: "F2" })

		expect(model.getSnapshot().selection).toBe(before)
		expect(document.querySelector("textarea.fo-sheet-editor")).toBeNull()

		pointer(scroller, "pointerdown", { clientX: 200, clientY: 100, pointerType: "mouse" })
		pointer(scroller, "pointerup", { clientX: 200, clientY: 100, pointerType: "mouse" })
		tap(scroller, { clientX: 260, clientY: 140 }, 5)
		tap(scroller, { clientX: 260, clientY: 140 }, 6)

		let opened = true

		act(() => {
			opened = handle.editActive()
		})

		expect(model.getSnapshot().selection).toBe(before)
		expect(opened).toBe(false)
		expect(document.querySelector("textarea.fo-sheet-editor")).toBeNull()
		expect(startHandle(root).hidden).toBe(true)

		// A finger's long press and a tap on the active cell ask for no cell menu.
		const asked = menu.length

		pointer(scroller, "pointerdown", { clientX: 220, clientY: 120, pointerId: 8 })
		await wait(LONG_PRESS_MS + 50)
		pointer(scroller, "pointerup", { clientX: 220, clientY: 120, pointerId: 8 })
		tap(scroller, { clientX: 220, clientY: 120 }, 9)
		await wait(DOUBLE_TAP_MS + 50)

		expect(menu.slice(asked)).not.toContain(true)
		expect(fillHandle.hidden).toBe(true)

		// The workbook's keys still work: Ctrl+Page Up goes back to the worksheet.
		key(scroller, { key: "PageUp", code: "PageUp", ctrlKey: true })
		await settleGrid()

		expect(model.cellless()).toBe(false)
	})
})
