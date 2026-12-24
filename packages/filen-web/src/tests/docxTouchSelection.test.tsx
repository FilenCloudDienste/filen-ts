// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen } from "@testing-library/react"
import type { ClientPoint, DocxEditorHandle } from "@filen/office/react/docx/editor"
import "@/lib/i18n"
import { DocxTouchSelection } from "@/features/preview/components/docxTouchSelection"

// The touch menu over a touch selection: a named menu (screen readers announce what it is for).

// Frames run on a timer, and nothing is resized.
beforeEach(() => {
	vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) =>
		setTimeout(() => {
			run(0)
		}, 0)
	)
	vi.stubGlobal("cancelAnimationFrame", (id: number) => {
		clearTimeout(id)
	})
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe = vi.fn()
			disconnect = vi.fn()
		}
	)
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

describe("DocxTouchSelection", () => {
	it("names its menu", async () => {
		const container = document.createElement("div")

		container.getBoundingClientRect = () =>
			({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0 }) as DOMRect
		document.body.appendChild(container)

		const handle = {
			selectionPoints: () => ({ start: { x: 100, y: 120, height: 16 }, end: { x: 160, y: 120, height: 16 } }),
			scrollElement: () => null
		} as unknown as DocxEditorHandle

		render(
			<DocxTouchSelection
				handleRef={{ current: handle }}
				container={container}
				shown
				inBody
				selectionKey="1"
				actions={{ cut: () => undefined, copy: () => undefined, paste: null, selectAll: () => undefined }}
			/>
		)

		const menu = await screen.findByRole("menu", { name: "Selection actions" })

		expect(menu.querySelectorAll("[role='menuitem']")).toHaveLength(3)
		container.remove()
	})
})

interface Shown {
	key?: string
	shown?: boolean
	inBody?: boolean
	start?: ClientPoint | undefined
	end?: ClientPoint | undefined
}

const START: ClientPoint = { x: 100, y: 120, height: 16 }
const END: ClientPoint = { x: 160, y: 120, height: 16 }

// The overlay over a 400 px box, its ends given by each `show`, with the pending frame run.
async function mounted(first: Shown = {}, width = 400) {
	const container = document.createElement("div")

	container.getBoundingClientRect = () => ({ left: 0, top: 0, width, height: 400, right: width, bottom: 400, x: 0, y: 0 }) as DOMRect

	let points: Pick<Shown, "start" | "end"> = {}
	const drag = vi.fn()
	const endDrag = vi.fn()
	const handle = {
		selectionPoints: () => points,
		scrollElement: () => null,
		dragSelectionEnd: drag,
		endSelectionDrag: endDrag
	} as unknown as DocxEditorHandle
	const handleRef = { current: handle }
	const element = ({ key = "5:9:1", shown = true, inBody = true, start, end }: Shown) => {
		points = { start, end }

		return (
			<DocxTouchSelection
				handleRef={handleRef}
				container={container}
				shown={shown}
				inBody={inBody}
				selectionKey={key}
				actions={{ cut: () => undefined, copy: () => undefined, paste: null, selectAll: () => undefined }}
			/>
		)
	}
	const frame = () =>
		act(async () => {
			await new Promise(resolve => setTimeout(resolve, 5))
		})
	const view = render(element({ start: START, end: END, ...first }))

	await frame()

	return {
		drag,
		endDrag,
		show: async (next: Shown) => {
			view.rerender(element({ start: START, end: END, ...next }))
			await frame()
		},
		handles: () => [...view.container.querySelectorAll<HTMLElement>("div.touch-none")]
	}
}

function pixels(style: string): number {
	expect(style).toMatch(/^-?[\d.]+px$/)

	return Number.parseFloat(style)
}

describe("DocxTouchSelection's handles", () => {
	beforeEach(() => {
		Element.prototype.setPointerCapture = () => undefined
		Element.prototype.releasePointerCapture = () => undefined
		Element.prototype.hasPointerCapture = () => true
	})

	afterEach(() => {
		Reflect.deleteProperty(Element.prototype, "setPointerCapture")
		Reflect.deleteProperty(Element.prototype, "releasePointerCapture")
		Reflect.deleteProperty(Element.prototype, "hasPointerCapture")
	})

	it("stay, with the menu, for a reversed selection whose ends are where they were", async () => {
		const { show, handles } = await mounted()

		await show({ key: "9:5:1" })

		expect(handles()).toHaveLength(2)
		expect(screen.queryByRole("menu")).not.toBeNull()
	})

	it("keep the dragged one while it crosses the other end, alone while the selection is empty", async () => {
		const { show, handles, drag, endDrag } = await mounted()
		const [start] = handles()

		if (start === undefined) {
			throw new Error("no start handle")
		}

		fireEvent.pointerDown(start, { pointerId: 1, clientX: 100, clientY: 130 })
		endDrag.mockClear()
		await show({ key: "9:9:1", shown: false, start: END, end: END })

		expect(handles()).toEqual([start])
		expect(screen.queryByRole("menu")).toBeNull()

		fireEvent.pointerMove(start, { pointerId: 1, clientX: 200, clientY: 130 })
		expect(drag).toHaveBeenCalledTimes(1)

		await show({ key: "9:14:1", start: END, end: { x: 200, y: 120, height: 16 } })
		expect(handles()).toHaveLength(2)
		expect(handles()[0]).toBe(start)

		fireEvent.pointerUp(start, { pointerId: 1 })
		fireEvent.lostPointerCapture(start, { pointerId: 1 })

		expect(endDrag).toHaveBeenCalled()
		expect(handles()).toHaveLength(2)
		expect(screen.queryByRole("menu")).not.toBeNull()
	})

	it("go once a drag ends on an empty selection, and the next selection has its menu", async () => {
		const { show, handles, endDrag } = await mounted()
		const [start] = handles()

		if (start === undefined) {
			throw new Error("no start handle")
		}

		fireEvent.pointerDown(start, { pointerId: 1, clientX: 100, clientY: 130 })
		endDrag.mockClear()
		await show({ key: "9:9:1", shown: false, start: END, end: END })
		fireEvent.pointerUp(start, { pointerId: 1 })

		expect(endDrag).toHaveBeenCalled()
		expect(handles()).toHaveLength(0)

		await show({ key: "20:25:1" })
		expect(handles()).toHaveLength(2)
		expect(screen.queryByRole("menu")).not.toBeNull()
	})

	it("keep the dragged one while its end is out of the box or not drawn", async () => {
		const { show, handles } = await mounted()
		const end = handles()[1]

		if (end === undefined) {
			throw new Error("no end handle")
		}

		fireEvent.pointerDown(end, { pointerId: 1, clientX: 160, clientY: 130 })
		await show({ key: "5:90:1", end: { x: 160, y: 900, height: 16 } })
		expect(handles()).toContain(end)

		await show({ key: "5:95:1", end: undefined })
		expect(handles()).toContain(end)

		fireEvent.pointerUp(end, { pointerId: 1 })
		await show({ key: "5:95:1", end: undefined })
		expect(handles()).not.toContain(end)
	})

	it("forget an unfinished drag as the next one starts", async () => {
		const { handles, endDrag } = await mounted()
		const [start] = handles()

		if (start === undefined) {
			throw new Error("no start handle")
		}

		fireEvent.pointerDown(start, { pointerId: 1, clientX: 100, clientY: 130 })

		expect(endDrag).toHaveBeenCalledTimes(1)
	})
})

describe("DocxTouchSelection's menu", () => {
	const HEIGHT = 36
	const top = (): number => pixels(screen.getByRole("menu").style.top)

	it("stays in the box with no room above the selection and its end below the view", async () => {
		await mounted({ start: { x: 100, y: 50, height: 16 }, end: { x: 160, y: 900, height: 16 } })

		expect(top()).toBeGreaterThanOrEqual(8)
		expect(top()).toBeLessThanOrEqual(400 - HEIGHT - 8)
	})

	it("leaves the end's handle free with no room above the selection nor below its end", async () => {
		const { show } = await mounted({ start: { x: 100, y: 50, height: 16 }, end: { x: 160, y: 350, height: 16 } })

		expect(top()).toBeGreaterThanOrEqual(8)
		expect(top() + HEIGHT).toBeLessThanOrEqual(350 - 16)

		// Under the end's handle while that fits.
		await show({ key: "5:60:1", start: { x: 100, y: 50, height: 16 }, end: { x: 160, y: 320, height: 16 } })
		expect(top()).toBeGreaterThanOrEqual(320 + 28)
		expect(top()).toBeLessThanOrEqual(400 - HEIGHT - 8)
	})

	it("shows for a selection covering the view, its end below it or not drawn", async () => {
		const { show } = await mounted({ start: { x: 100, y: -500, height: 16 }, end: { x: 160, y: 900, height: 16 } })

		expect(top()).toBeGreaterThanOrEqual(8)
		expect(top()).toBeLessThanOrEqual(400 - HEIGHT - 8)

		await show({ key: "0:99:1", start: { x: 100, y: -500, height: 16 }, end: undefined })

		expect(top()).toBeGreaterThanOrEqual(8)
		expect(top()).toBeLessThanOrEqual(400 - HEIGHT - 8)
	})

	it("is not shown for a selection scrolled away on one side", async () => {
		const { show } = await mounted({ start: { x: 100, y: -500, height: 16 }, end: { x: 160, y: -100, height: 16 } })

		expect(screen.queryByRole("menu")).toBeNull()

		await show({ key: "5:10:1", start: { x: 100, y: 800, height: 16 }, end: { x: 160, y: 900, height: 16 } })
		expect(screen.queryByRole("menu")).toBeNull()
	})

	it("is not shown for all of a note or header scrolled away above", async () => {
		const start = { x: 100, y: -500, height: 16 }
		const { show } = await mounted({ inBody: false, start, end: undefined })

		expect(screen.queryByRole("menu")).toBeNull()

		await show({ key: "0:9:1", inBody: false, start: START, end: undefined })
		expect(screen.queryByRole("menu")).not.toBeNull()
	})

	it("shows for a selection in view whose ends are off the sides", async () => {
		const start = { x: -50, y: 120, height: 16 }
		const { show } = await mounted({ start, end: { x: 500, y: 120, height: 16 } })

		expect(top()).toBe(120 - 16 - 10 - HEIGHT)
		expect(pixels(screen.getByRole("menu").style.left)).toBe(8)

		await show({ key: "0:99:1", start, end: undefined })
		expect(screen.queryByRole("menu")).not.toBeNull()

		await show({ key: "5:60:1", start, end: { x: -20, y: 200, height: 16 } })
		expect(screen.queryByRole("menu")).not.toBeNull()
	})

	it("is not shown for a selection in one line off one side", async () => {
		const { show } = await mounted({ start: { x: -90, y: 120, height: 16 }, end: { x: -20, y: 120, height: 16 } })

		expect(screen.queryByRole("menu")).toBeNull()

		await show({ key: "20:25:1", start: { x: 450, y: 120, height: 16 }, end: { x: 500, y: 120, height: 16 } })
		expect(screen.queryByRole("menu")).toBeNull()
	})

	it("ends inside the box at its own width, and scrolls where it is wider than that", async () => {
		vi.spyOn(Element.prototype, "scrollWidth", "get").mockReturnValue(372)

		const start = { x: 300, y: 120, height: 16 }
		const end = { x: 340, y: 120, height: 16 }
		const wide = await mounted({ start, end })

		expect(pixels(screen.getByRole("menu").style.left)).toBe(400 - 372 - 8)
		await wide.show({ shown: false })

		await mounted({ start, end }, 360)

		const menu = screen.getByRole("menu")

		expect(pixels(menu.style.left)).toBe(8)
		expect(pixels(menu.style.maxWidth)).toBe(360 - 16)
		expect(menu.className).toContain("overflow-x-auto")
	})
})
