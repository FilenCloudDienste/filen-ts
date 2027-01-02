// @vitest-environment happy-dom
import { act } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PageRail, type PageRailProps } from "../react/shared/pageRail"
import { dropBefore, dropCell, itemRows, railKeyTarget, railRows } from "../react/shared/railWindow"

// The shared page rail as a PDF's pages rail and Organise grid: roving focus, selection keys, moving by keys and by
// dragging, the marquee, the live region and the thumbnail window.

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true)

describe("grid rows", () => {
	it("packs items into rows of `columns` and drops between cells", () => {
		const rows = itemRows(7, 100, 3)

		expect([...rows.items]).toEqual([0, 3, 6])
		expect([...rows.counts]).toEqual([3, 3, 1])
		expect([...rows.rowOf]).toEqual([0, 0, 0, 1, 1, 1, 2])
		// Row 1, nearest the boundary after its second cell (cells 120 wide).
		expect(dropBefore(rows, 7, 150, { position: 230, cell: 120 })).toBe(5)
		expect(dropBefore(rows, 7, 250, { position: 900, cell: 120 })).toBe(7)
		expect(dropCell(rows, 5, 120)).toEqual({ along: 100, across: 240 })
		expect(dropCell(rows, 7, 120)).toEqual({ along: 200, across: 120 })
		expect(
			railRows(
				[
					{ kind: "slide", index: 0 },
					{ kind: "section", section: 0 },
					{ kind: "slide", index: 1 }
				],
				2,
				10,
				5,
				3
			).items
		).toEqual(Int32Array.from([0, -1, 1]))
	})

	it("moves by rows with up and down in a grid", () => {
		expect(railKeyTarget("ArrowDown", 1, 10, 2, true, 4)).toBe(5)
		expect(railKeyTarget("ArrowRight", 1, 10, 2, true, 4)).toBe(2)
		expect(railKeyTarget("PageDown", 1, 10, 2, true, 4)).toBe(9)
	})
})

describe("page rail", () => {
	let host: HTMLDivElement
	let root: Root

	beforeEach(() => {
		host = document.createElement("div")
		document.body.appendChild(host)
		root = createRoot(host)
		vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600)
		vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(400)
	})

	afterEach(() => {
		act(() => root.unmount())
		host.remove()
		vi.restoreAllMocks()
	})

	function renderRail(props: Partial<PageRailProps> = {}) {
		const handlers = {
			onSelect: vi.fn(),
			onExtend: vi.fn(),
			onMove: vi.fn(),
			onToggle: vi.fn(),
			onSelectAll: vi.fn(),
			onShift: vi.fn(),
			onDelete: vi.fn(),
			onMarquee: vi.fn(),
			onWindow: vi.fn()
		}

		act(() =>
			root.render(
				<PageRail
					count={40}
					itemKey={index => `p${String(index)}`}
					aspect={1.25}
					current={0}
					label="Pages"
					itemLabel={(index, count) => `Page ${String(index + 1)} of ${String(count)}`}
					renderItem={index => <span className="number">{index + 1}</span>}
					thumbWidth={96}
					overscan={4}
					focusMode="roving"
					selected={new Set<number>()}
					{...handlers}
					{...props}
				/>
			)
		)

		return handlers
	}

	const listbox = (): HTMLElement => {
		const found = host.querySelector<HTMLElement>("[role=listbox]")

		if (found === null) throw new Error("no rail")

		return found
	}

	const key = (init: KeyboardEventInit): void => {
		act(() => listbox().dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, ...init })))
	}

	it("roves the tab stop onto the current page and follows it with the focus", () => {
		renderRail({ current: 2 })

		expect(listbox().getAttribute("aria-activedescendant")).toBeNull()
		expect(host.querySelector("[data-fo-index='2']")?.getAttribute("tabindex")).toBe("0")
		expect(host.querySelector("[data-fo-index='1']")?.getAttribute("tabindex")).toBe("-1")

		act(() => host.querySelector<HTMLElement>("[data-fo-index='2']")?.focus())
		renderRail({ current: 3 })
		expect(document.activeElement?.getAttribute("data-fo-index")).toBe("3")
	})

	it("keeps the focus in the rail when the focused page is deleted", () => {
		renderRail({ count: 3, current: 1 })
		act(() => host.querySelector<HTMLElement>("[data-fo-index='1']")?.focus())
		renderRail({ count: 1, current: 0 })
		expect(document.activeElement?.getAttribute("data-fo-index")).toBe("0")
	})

	// An undo brings pages back under new keys: the focused page's option goes, though there are more pages than before.
	it("keeps the focus in the rail when an undo numbers the pages anew", () => {
		renderRail({ count: 1, itemKey: () => "left" })
		act(() => host.querySelector<HTMLElement>("[data-fo-index='0']")?.focus())

		const before = document.activeElement

		renderRail({ count: 3, itemKey: index => `back${String(index)}` })
		expect(before?.isConnected).toBe(false)
		expect(document.activeElement?.getAttribute("data-fo-index")).toBe("0")
	})

	it("leaves the focus alone when pages go while it is elsewhere", () => {
		const outside = document.createElement("button")

		document.body.appendChild(outside)
		renderRail({ count: 3, current: 1 })
		act(() => host.querySelector<HTMLElement>("[data-fo-index='1']")?.focus())
		act(() => outside.focus())
		renderRail({ count: 1, current: 0 })
		expect(document.activeElement).toBe(outside)
		outside.remove()
	})

	it("toggles with Space, extends with Shift and the arrows, selects all, deletes", () => {
		const handlers = renderRail({ current: 4 })

		key({ key: " " })
		expect(handlers.onToggle).toHaveBeenLastCalledWith(4)
		key({ key: "ArrowDown", shiftKey: true })
		expect(handlers.onExtend).toHaveBeenLastCalledWith(5, "range")
		key({ key: "a", ctrlKey: true })
		expect(handlers.onSelectAll).toHaveBeenCalledTimes(1)
		key({ key: "Delete" })
		expect(handlers.onDelete).toHaveBeenCalledTimes(1)
		key({ key: "ArrowDown" })
		expect(handlers.onSelect).toHaveBeenLastCalledWith(5)
	})

	it("selects all with the A key on layouts without Latin letters, not with an A key that types q", () => {
		const handlers = renderRail()

		key({ key: "ф", code: "KeyA", ctrlKey: true })
		expect(handlers.onSelectAll).toHaveBeenCalledTimes(1)
		key({ key: "q", code: "KeyA", ctrlKey: true })
		key({ key: "ф", code: "KeyA", ctrlKey: true, shiftKey: true })
		expect(handlers.onSelectAll).toHaveBeenCalledTimes(1)
	})

	it("moves the selection with Alt and the arrows: along a rail, and by rows in a grid", () => {
		const handlers = renderRail()

		key({ key: "ArrowDown", altKey: true })
		expect(handlers.onShift).toHaveBeenLastCalledWith(1)
		key({ key: "ArrowLeft", altKey: true })
		expect(handlers.onShift).toHaveBeenCalledTimes(1)

		// 400 px over cells of 96 + 12 + 12: 3 columns.
		const grid = renderRail({ layout: "grid", cellChrome: 12 })

		key({ key: "ArrowUp", altKey: true })
		expect(grid.onShift).toHaveBeenLastCalledWith(-3)
		key({ key: "ArrowRight", altKey: true })
		expect(grid.onShift).toHaveBeenLastCalledWith(1)
	})

	it("makes room under each thumbnail for what the host draws there, along the rail only", () => {
		renderRail({ rowChrome: 20 })

		// 120 px of thumbnail, 20 of the host's and the 12 px gap.
		expect(host.querySelector<HTMLElement>("[data-fo-index='1']")?.style).toMatchObject({ top: "152px", height: "152px" })

		renderRail({ layout: "grid", cellChrome: 12, rowChrome: 20 })
		expect(host.querySelector<HTMLElement>("[data-fo-index='4']")?.style).toMatchObject({
			top: "152px",
			height: "152px",
			left: "120px",
			width: "120px"
		})

		renderRail({ orientation: "horizontal", rowChrome: 20 })
		expect(host.querySelector<HTMLElement>("[data-fo-index='1']")?.style.left).toBe("108px")
	})

	it("lays a grid out in columns and drags across it", () => {
		const handlers = renderRail({ layout: "grid", cellChrome: 12 })
		const first = host.querySelector<HTMLElement>("[data-fo-index='0']")

		if (first === null) throw new Error("no page")

		expect(host.querySelector<HTMLElement>("[data-fo-index='4']")?.style.left).toBe("120px")
		listbox().setPointerCapture = () => undefined
		vi.spyOn(listbox(), "getBoundingClientRect").mockReturnValue({ top: 0, left: 0, width: 400, height: 600 } as DOMRect)

		const pointer = (type: string, target: HTMLElement, x: number, y: number): void => {
			act(() =>
				target.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						button: 0,
						buttons: 1,
						pointerId: 1,
						pointerType: "mouse",
						clientX: x,
						clientY: y
					})
				)
			)
		}

		// Rows of 120 + 12 = 132 px; (250, 140) is row 1, nearest the boundary after its second cell.
		pointer("pointerdown", first, 20, 20)
		pointer("pointermove", listbox(), 60, 60)
		pointer("pointermove", listbox(), 250, 140)
		expect(host.querySelector(".fo-page-rail-drop")?.getAttribute("data-fo-axis")).toBe("across")
		pointer("pointerup", listbox(), 250, 140)
		expect(handlers.onMove).toHaveBeenCalledWith(5)
	})

	it("drops a press whose release never reached the rail, so a later hover is not a drag", () => {
		const handlers = renderRail({ layout: "grid", cellChrome: 12 })
		const first = host.querySelector<HTMLElement>("[data-fo-index='0']")

		if (first === null) throw new Error("no page")

		listbox().setPointerCapture = () => undefined
		vi.spyOn(listbox(), "getBoundingClientRect").mockReturnValue({ top: 0, left: 0, width: 400, height: 600 } as DOMRect)

		const pointer = (type: string, target: HTMLElement, x: number, y: number, init: PointerEventInit = {}): void => {
			act(() =>
				target.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						button: 0,
						pointerId: 1,
						pointerType: "mouse",
						clientX: x,
						clientY: y,
						...init
					})
				)
			)
		}

		// Released outside the rail: the next hover has no button down.
		pointer("pointerdown", first, 20, 20, { buttons: 1 })
		pointer("pointermove", listbox(), 250, 140, { buttons: 0 })
		expect(host.querySelector(".fo-page-rail-drop")).toBeNull()
		pointer("pointerup", listbox(), 250, 140, { buttons: 0 })
		expect(handlers.onMove).not.toHaveBeenCalled()
		expect(handlers.onSelect).not.toHaveBeenCalled()

		// A Ctrl+click that opens the context menu: moving with the button still held is not a drag.
		pointer("pointerdown", first, 20, 20, { buttons: 1, ctrlKey: true })
		act(() => first.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 0, ctrlKey: true })))
		pointer("pointermove", listbox(), 250, 140, { buttons: 1 })
		expect(host.querySelector(".fo-page-rail-drop")).toBeNull()
		pointer("pointerup", listbox(), 250, 140, { buttons: 0 })
		expect(handlers.onMove).not.toHaveBeenCalled()
		expect(handlers.onSelect).not.toHaveBeenCalled()
	})

	it("selects with a marquee from the background", () => {
		const handlers = renderRail({ layout: "grid", cellChrome: 12 })
		const content = host.querySelector<HTMLElement>(".fo-page-rail-content")

		if (content === null) throw new Error("no content")

		listbox().setPointerCapture = () => undefined
		vi.spyOn(listbox(), "getBoundingClientRect").mockReturnValue({ top: 0, left: 0, width: 400, height: 600 } as DOMRect)

		const pointer = (type: string, target: HTMLElement, x: number, y: number): void => {
			act(() =>
				target.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						button: 0,
						pointerId: 2,
						pointerType: "mouse",
						clientX: x,
						clientY: y,
						ctrlKey: true
					})
				)
			)
		}

		pointer("pointerdown", content, 390, 5)
		pointer("pointermove", listbox(), 130, 140)
		expect(host.querySelector(".fo-page-rail-marquee")).not.toBeNull()
		pointer("pointerup", listbox(), 130, 140)
		// Columns 1 and 2 of rows 0 and 1.
		expect(handlers.onMarquee).toHaveBeenCalledWith([1, 2, 4, 5], true)
	})

	it("keeps the selection when its scrollbar is pressed", () => {
		const handlers = renderRail({ layout: "grid", cellChrome: 12 })
		const list = listbox()

		list.setPointerCapture = () => undefined
		// A 16 px scrollbar beside the 400 px of content.
		vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 0, left: 0, width: 416, height: 600 } as DOMRect)

		const pointer = (type: string): void => {
			act(() =>
				list.dispatchEvent(
					new PointerEvent(type, { bubbles: true, button: 0, pointerId: 2, pointerType: "mouse", clientX: 408, clientY: 100 })
				)
			)
		}

		pointer("pointerdown")
		list.scrollTop = 340
		pointer("pointerup")
		expect(handlers.onMarquee).not.toHaveBeenCalled()
	})

	describe("scrolled under a pointer held still", () => {
		let frames: Map<number, FrameRequestCallback>
		let scrolledTo: number

		beforeEach(() => {
			let nextFrame = 0

			frames = new Map()
			scrolledTo = 0
			vi.spyOn(globalThis, "requestAnimationFrame").mockImplementation(callback => {
				frames.set(++nextFrame, callback)

				return nextFrame
			})
			vi.spyOn(globalThis, "cancelAnimationFrame").mockImplementation(id => {
				frames.delete(id)
			})
		})

		// One rendering update: the scroll event of a moved list, then the frame callbacks.
		const frame = (): void => {
			act(() => {
				const list = listbox()

				if (list.scrollTop !== scrolledTo) {
					scrolledTo = list.scrollTop
					list.dispatchEvent(new Event("scroll"))
				}

				const due = [...frames.values()]

				frames.clear()

				for (const callback of due) callback(0)
			})
		}

		const pointer = (type: string, target: HTMLElement, x: number, y: number): void => {
			act(() =>
				target.dispatchEvent(
					new PointerEvent(type, {
						bubbles: true,
						button: 0,
						buttons: 1,
						pointerId: 3,
						pointerType: "mouse",
						clientX: x,
						clientY: y
					})
				)
			)
		}

		const setup = (props: Partial<PageRailProps> = {}) => {
			const handlers = renderRail(props)
			const list = listbox()

			list.setPointerCapture = () => undefined
			vi.spyOn(list, "getBoundingClientRect").mockReturnValue({ top: 0, left: 0, width: 400, height: 600 } as DOMRect)

			return { handlers, list }
		}

		const markerTop = (): number => parseFloat(host.querySelector<HTMLElement>(".fo-page-rail-drop")?.style.top ?? "NaN")
		const marqueeBottom = (): number => {
			const style = host.querySelector<HTMLElement>(".fo-page-rail-marquee")?.style

			return parseFloat(style?.top ?? "NaN") + parseFloat(style?.height ?? "NaN")
		}

		it("moves the drop marker with the edge scroll and drops where it stands", () => {
			const { handlers, list } = setup()
			const first = host.querySelector<HTMLElement>("[data-fo-index='0']")

			if (first === null) throw new Error("no page")

			pointer("pointerdown", first, 20, 20)
			pointer("pointermove", list, 60, 580)
			// The loop runs already: its later frames follow this position, not the first.
			pointer("pointermove", list, 60, 590)
			expect(markerTop()).toBe(527)

			for (let step = 0; step < 40; step++) frame()

			expect(list.scrollTop).toBe(640)
			// 640 + 590 is in the first half of the tenth of the 132 px rows.
			expect(markerTop()).toBe(9 * 132 - 1)
			pointer("pointerup", list, 60, 590)
			expect(handlers.onMove).toHaveBeenCalledWith(9)

			// Released: a scroll brings no marker back.
			list.scrollTop = 0
			frame()
			frame()
			expect(host.querySelector(".fo-page-rail-drop")).toBeNull()
		})

		it("grows the marquee with the edge scroll", () => {
			const { handlers, list } = setup({ layout: "grid", cellChrome: 12 })

			pointer("pointerdown", list, 390, 5)
			pointer("pointermove", list, 250, 590)
			expect(marqueeBottom()).toBe(590)

			for (let step = 0; step < 20; step++) frame()

			expect(list.scrollTop).toBe(320)
			expect(marqueeBottom()).toBe(910)
			pointer("pointerup", list, 250, 590)
			// The last column of rows 0 to 6.
			expect(handlers.onMarquee).toHaveBeenCalledWith([2, 5, 8, 11, 14, 17, 20], false)
		})

		it("follows a wheel scroll away from the edges", () => {
			const { list } = setup({ layout: "grid", cellChrome: 12 })

			pointer("pointerdown", list, 390, 5)
			pointer("pointermove", list, 250, 300)
			list.scrollTop = 200
			frame()
			expect(marqueeBottom()).toBe(500)
		})

		it("ends the marquee at the content's end, so the box never makes the list longer", () => {
			// Five rows of 132 px in the 600 px view.
			const { list } = setup({ count: 5 })

			pointer("pointerdown", list, 390, 5)
			pointer("pointermove", list, 250, 700)
			list.scrollTop = 60
			frame()
			expect(marqueeBottom()).toBe(660)
		})
	})

	it("reads the host's announcement in a polite live region", () => {
		renderRail({ announcement: "Page 3 moved to position 2" })

		const live = host.querySelector("[aria-live=polite]")

		expect(live?.textContent).toBe("Page 3 moved to position 2")
		expect(live?.getAttribute("role")).toBe("status")
		// Beside the listbox, never one of its children.
		expect(listbox().contains(live ?? null)).toBe(false)
	})

	it("keeps its live region mounted, empty, before anything is announced", () => {
		renderRail({})

		const live = host.querySelector("[aria-live=polite]")

		expect(live?.textContent).toBe("")
		expect(listbox().contains(live)).toBe(false)
	})

	it("asks thumbnails for the mounted pages only, those in view first", async () => {
		const handlers = renderRail({ current: 20 })

		await act(async () => {
			await new Promise(resolve => requestAnimationFrame(resolve))
		})

		const asked = handlers.onWindow.mock.calls.at(-1)?.[0] as number[]
		const mounted = host.querySelectorAll("[role=option]").length

		// 600 px over rows of 120 + 12: 5 in view, 4 overscan each side at most.
		expect(asked.length).toBeLessThanOrEqual(5 + 8)
		expect(asked.length).toBeGreaterThan(0)
		// Scrolled to page 21, which is asked for with the pages around it.
		expect(asked).toContain(20)
		expect(mounted).toBeLessThanOrEqual(asked.length + 1)

		// The leading items in view are counted apart from the overscan after them.
		const inView = handlers.onWindow.mock.calls.at(-1)?.[2] as number

		expect(inView).toBeGreaterThan(0)
		expect(inView).toBeLessThanOrEqual(6)
		expect(inView).toBeLessThan(asked.length)
		expect(asked.slice(0, inView)).toContain(20)
	})
})
