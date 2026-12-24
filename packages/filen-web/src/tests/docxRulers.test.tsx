// @vitest-environment happy-dom
import "@/lib/i18n"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect, useState } from "react"
import { NO_VALUES, type DocxEditorCommand, type DocxIndentValue, type DocxTabStop } from "@filen/office/core/docx/edit"
import type { DocxRulerGeometry, PagedEditor } from "@filen/office/core/docx/paged"
import type { DocxEditorHandle } from "@filen/office/react/docx/editor"
import { DocxRulers } from "@/features/preview/components/docxRuler"

// The rulers as a user drives them: markers dragged with the pointer (Escape cancels, off the ruler clears a stop),
// markers stepped with the arrow keys again and again (the focus stays on the marker), stops kept within the
// paragraph's area, and nothing moved while editing is off.

// Letter, 1" left and 1.25" right margins: the text from 96 to 696 px (a twip is 1/15 px).
const AREA = { left: 96, right: 696 }
const RULER: DocxRulerGeometry = {
	page: 0,
	width: 816,
	height: 1056,
	left: { at: 96, margin: "left", extra: 0, negative: false },
	right: { at: 696, margin: "right", extra: 0, negative: false },
	top: { at: 96, margin: "top", extra: 0, negative: false },
	bottom: { at: 960, margin: "bottom", extra: 0, negative: false },
	columns: [AREA],
	area: AREA
}
const NONE: DocxIndentValue = { start: 0, end: 0, firstLine: 0, hanging: 0 }
// Where the page is on screen (client px): the scale is placed there.
const PAGE_LEFT = 40

vi.mock("@filen/office/core/docx/paged", async () => ({
	...(await vi.importActual<typeof import("@filen/office/core/docx/paged")>("@filen/office/core/docx/paged")),
	docxRulerOf: () => RULER
}))

type Execute = (command: DocxEditorCommand, options?: { readonly keepFocus?: boolean }) => void

const EDITOR = { subscribe: () => () => undefined } as unknown as PagedEditor

function handle(): DocxEditorHandle {
	return {
		pageClientRect: () => ({ left: PAGE_LEFT, top: 0, width: 816, height: 1056, right: PAGE_LEFT + 816, bottom: 1056 }),
		scrollElement: () => null
	} as unknown as DocxEditorHandle
}

// The editor's part: applies paragraph.tabs and paragraph.indent to the values shown (as the snapshot would), and
// focuses the document unless the command keeps the focus.
// `refuse`: how many commands the session refuses first (a stale snapshot): nothing changes for them. `setTabs`
// changes the stops as the document would by itself (an undo), the focus left where it is.
const control: { refuse: number; setTabs: ((tabs: readonly DocxTabStop[]) => void) | undefined } = { refuse: 0, setTabs: undefined }

function Harness({ initialTabs, enabled, spy }: { initialTabs: readonly DocxTabStop[]; enabled: boolean; spy: Execute }) {
	const [tabs, setTabs] = useState<readonly DocxTabStop[]>(initialTabs)

	useEffect(() => {
		control.setTabs = setTabs
	}, [])
	const [indent, setIndent] = useState<DocxIndentValue>(NONE)
	const execute: Execute = (command, options) => {
		spy(command, options)

		if (control.refuse > 0) {
			control.refuse--

			return
		}

		if (command.type === "paragraph.tabs") {
			const cleared = tabs.filter(stop => !(command.clear ?? []).includes(stop.position))

			setTabs([...cleared, ...(command.set ?? [])].sort((a, b) => a.position - b.position))
		} else if (command.type === "paragraph.indent") {
			setIndent(previous => ({ ...previous, ...command }))
		}

		if (options?.keepFocus !== true) {
			document.getElementById("document")?.focus()
		}
	}

	return (
		<DocxRulers
			editor={EDITOR}
			handleRef={{ current: handle() }}
			shown
			values={{ ...NO_VALUES, tabs, indent, direction: "ltr" }}
			enabled={{ indent: enabled, tabs: enabled, margins: enabled }}
			zoom={1}
			execute={execute}
		>
			<div
				id="document"
				tabIndex={0}
			/>
		</DocxRulers>
	)
}

function renderRulers(tabs: readonly DocxTabStop[], enabled = true): ReturnType<typeof vi.fn<Execute>> {
	const spy = vi.fn<Execute>()

	render(
		<Harness
			initialTabs={tabs}
			enabled={enabled}
			spy={spy}
		/>
	)

	return spy
}

const tabSliders = (): HTMLElement[] => screen.queryAllByRole("slider", { name: /tab stop$/ })

async function shown(): Promise<void> {
	await waitFor(() => {
		expect(screen.getByRole("slider", { name: "Left margin" })).toBeTruthy()
	})
}

const capture = vi.fn()

beforeEach(() => {
	Object.defineProperty(navigator, "language", { value: "en-US", configurable: true })
	capture.mockClear()
	control.refuse = 0
	control.setTabs = undefined
	HTMLElement.prototype.setPointerCapture = capture
	HTMLElement.prototype.releasePointerCapture = vi.fn()
})

afterEach(() => {
	cleanup()
})

describe("the ruler's sliders", () => {
	it("step a tab stop again and again with the arrow keys, the focus staying on it", async () => {
		const execute = renderRulers([{ position: 1440, alignment: "left", leader: "none" }])

		await shown()

		const [first] = tabSliders()

		first?.focus()

		for (let k = 0; k < 3; k++) {
			const focused = document.activeElement

			if (!(focused instanceof HTMLElement)) throw new Error("nothing focused")

			fireEvent.keyDown(focused, { key: "ArrowRight" })
		}

		expect(execute.mock.calls.map(([command, options]) => [command, options])).toEqual([
			[{ type: "paragraph.tabs", clear: [1440], set: [{ position: 1530, alignment: "left", leader: "none" }] }, { keepFocus: true }],
			[{ type: "paragraph.tabs", clear: [1530], set: [{ position: 1620, alignment: "left", leader: "none" }] }, { keepFocus: true }],
			[{ type: "paragraph.tabs", clear: [1620], set: [{ position: 1710, alignment: "left", leader: "none" }] }, { keepFocus: true }]
		])
		expect(document.activeElement?.getAttribute("data-tab-position")).toBe("1710")
	})

	it("step an indent marker repeatedly without the document taking the focus", async () => {
		const execute = renderRulers([])

		await shown()

		const marker = screen.getByRole("slider", { name: "Left indent" })

		marker.focus()
		fireEvent.keyDown(marker, { key: "ArrowRight" })
		fireEvent.keyDown(marker, { key: "ArrowRight" })

		expect(execute).toHaveBeenCalledTimes(2)
		expect(execute.mock.calls[1]?.[0]).toEqual({ type: "paragraph.indent", start: 180 })
		expect(document.activeElement).toBe(screen.getByRole("slider", { name: "Left indent" }))
	})

	it("leave the focus alone when a refused step's position later gets a stop", async () => {
		control.refuse = 1

		const execute = renderRulers([{ position: 1440, alignment: "left", leader: "none" }])

		await shown()

		const [first] = tabSliders()

		first?.focus()

		if (first !== undefined) fireEvent.keyDown(first, { key: "ArrowRight" })

		expect(execute).toHaveBeenCalledTimes(1)
		expect(document.activeElement).toBe(first)

		first?.blur()

		// The stops change by themselves to one where the refused step would have put the stop.
		act(() => {
			control.setTabs?.([{ position: 1530, alignment: "left", leader: "none" }])
		})

		expect(document.activeElement).toBe(document.body)
		expect(tabSliders().map(stop => stop.getAttribute("data-tab-position"))).toContain("1530")
		expect(document.activeElement?.getAttribute("data-tab-position")).not.toBe("1530")
	})

	it("keep a right stop at the right margin when stepped past it", async () => {
		const execute = renderRulers([{ position: 9000, alignment: "right", leader: "none" }])

		await shown()

		const [right] = tabSliders()

		right?.focus()

		if (right !== undefined) fireEvent.keyDown(right, { key: "ArrowRight" })

		expect(execute).not.toHaveBeenCalled()
		expect(tabSliders()).toHaveLength(1)
	})

	it("clear a stop on Delete, the document taking the focus back", async () => {
		const execute = renderRulers([{ position: 1440, alignment: "left", leader: "none" }])

		await shown()

		const [first] = tabSliders()

		first?.focus()

		if (first !== undefined) fireEvent.keyDown(first, { key: "Delete" })

		expect(execute).toHaveBeenCalledWith({ type: "paragraph.tabs", clear: [1440] }, undefined)
		expect(tabSliders()).toHaveLength(0)
		expect(document.activeElement?.id).toBe("document")
	})

	it("clear a stop on Backspace, the document taking the focus back", async () => {
		renderRulers([
			{ position: 1440, alignment: "left", leader: "none" },
			{ position: 2880, alignment: "left", leader: "none" }
		])

		await shown()

		const [first] = tabSliders()

		first?.focus()

		if (first !== undefined) fireEvent.keyDown(first, { key: "Backspace" })

		expect(tabSliders()).toHaveLength(1)
		expect(document.activeElement?.id).toBe("document")
	})

	it("move nothing while editing is off", async () => {
		const execute = renderRulers([{ position: 1440, alignment: "left", leader: "none" }], false)

		await shown()

		const [first] = tabSliders()

		expect(first?.getAttribute("aria-disabled")).toBe("true")
		expect(first?.tabIndex).toBe(-1)

		if (first !== undefined) {
			fireEvent.keyDown(first, { key: "ArrowRight" })
			fireEvent.pointerDown(first, { button: 0, pointerId: 1, clientX: PAGE_LEFT + 192, clientY: 12 })
			fireEvent.pointerUp(first, { button: 0, pointerId: 1, clientX: PAGE_LEFT + 300, clientY: 12 })
		}

		expect(execute).not.toHaveBeenCalled()
	})
})

describe("dragging on the ruler", () => {
	it("places the scale over the page as it is on screen", async () => {
		renderRulers([])

		await shown()

		const scale = screen.getByRole("slider", { name: "Left margin" }).parentElement

		await waitFor(() => {
			expect(scale?.style.transform).toBe(`translateX(${String(PAGE_LEFT)}px)`)
		})
	})

	it("moves a stop along the ruler, kept within the area past its edge", async () => {
		const execute = renderRulers([{ position: 1440, alignment: "center", leader: "none" }])

		await shown()

		const [stop] = tabSliders()

		if (stop === undefined) throw new Error("no stop")

		fireEvent.pointerDown(stop, { button: 0, pointerId: 1, clientX: PAGE_LEFT + 192, clientY: 12 })
		fireEvent.pointerMove(stop, { pointerId: 1, clientX: PAGE_LEFT + 780, clientY: 12 })

		// Shown at the area's edge, not where the pointer is past it, and not as going.
		expect(tabSliders()[0]?.style.left).toBe("696px")
		expect(tabSliders()[0]?.className).not.toContain("opacity-30")

		fireEvent.pointerUp(stop, { pointerId: 1, clientX: PAGE_LEFT + 780, clientY: 12 })

		expect(execute).toHaveBeenCalledWith(
			{ type: "paragraph.tabs", clear: [1440], set: [{ position: 9000, alignment: "center", leader: "none" }] },
			undefined
		)
		expect(document.activeElement?.id).toBe("document")
	})

	it("clears a stop dragged off the ruler", async () => {
		const execute = renderRulers([{ position: 1440, alignment: "left", leader: "none" }])

		await shown()

		const [stop] = tabSliders()

		if (stop === undefined) throw new Error("no stop")

		fireEvent.pointerDown(stop, { button: 0, pointerId: 1, clientX: PAGE_LEFT + 192, clientY: 12 })
		fireEvent.pointerMove(stop, { pointerId: 1, clientX: PAGE_LEFT + 192, clientY: 120 })

		expect(tabSliders()[0]?.className).toContain("opacity-30")

		fireEvent.pointerUp(stop, { pointerId: 1, clientX: PAGE_LEFT + 192, clientY: 120 })

		expect(execute).toHaveBeenCalledWith({ type: "paragraph.tabs", clear: [1440] }, undefined)
	})

	it("sets a stop where the ruler is pressed", async () => {
		const execute = renderRulers([])

		await shown()

		const scale = screen.getByRole("slider", { name: "Left margin" }).parentElement

		if (scale === null) throw new Error("no scale")

		fireEvent.pointerDown(scale, { button: 0, pointerId: 2, clientX: PAGE_LEFT + 192, clientY: 12 })
		fireEvent.pointerUp(scale, { pointerId: 2, clientX: PAGE_LEFT + 192, clientY: 12 })

		expect(execute).toHaveBeenCalledWith(
			{ type: "paragraph.tabs", set: [{ position: 1440, alignment: "left", leader: "none" }] },
			undefined
		)
		expect(capture).toHaveBeenCalledWith(2)
	})

	it("drops a drag on Escape", async () => {
		const execute = renderRulers([])

		await shown()

		const margin = screen.getByRole("slider", { name: "Left margin" })

		fireEvent.pointerDown(margin, { button: 0, pointerId: 3, clientX: PAGE_LEFT + 96, clientY: 12 })
		fireEvent.pointerMove(margin, { pointerId: 3, clientX: PAGE_LEFT + 192, clientY: 12 })
		act(() => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
		})
		fireEvent.pointerUp(margin, { pointerId: 3, clientX: PAGE_LEFT + 192, clientY: 12 })

		expect(execute).not.toHaveBeenCalled()
		expect(screen.getByRole("slider", { name: "Left margin" }).style.left).toBe("96px")
	})

	it("sets a margin dragged along the ruler", async () => {
		const execute = renderRulers([])

		await shown()

		const margin = screen.getByRole("slider", { name: "Left margin" })

		fireEvent.pointerDown(margin, { button: 0, pointerId: 4, clientX: PAGE_LEFT + 96, clientY: 12 })
		fireEvent.pointerMove(margin, { pointerId: 4, clientX: PAGE_LEFT + 144, clientY: 12 })
		fireEvent.pointerUp(margin, { pointerId: 4, clientX: PAGE_LEFT + 144, clientY: 12 })

		expect(execute).toHaveBeenCalledWith({ type: "page.setup", margins: { left: 2160 } }, undefined)
	})

	// Between the grid's steps: Word's centred header stop, and a margin of 1" on a grid of centimetres.
	it.each([
		["a margin", "de-DE", "Left margin", 96, 0],
		["a stop", "en-US", /tab stop$/, 96 + 4513 / 15, 0],
		["a marker beside its centre", "en-US", "Left indent", 96, 4],
		["a marker with a slight movement", "en-US", "Left indent", 96, -4]
	] as const)("changes nothing for %s pressed and not dragged", async (_, language, name, at, beside) => {
		Object.defineProperty(navigator, "language", { value: language, configurable: true })

		const execute = renderRulers([{ position: 4513, alignment: "center", leader: "none" }])

		await shown()

		const marker = screen.getByRole("slider", { name })
		const left = marker.style.left
		const clientX = PAGE_LEFT + at + beside

		fireEvent.pointerDown(marker, { button: 0, pointerId: 5, clientX, clientY: 12 })
		fireEvent.pointerMove(marker, { pointerId: 5, clientX: clientX + 1, clientY: 13 })

		expect(screen.getByRole("slider", { name }).style.left).toBe(left)

		fireEvent.pointerUp(marker, { pointerId: 5, clientX: clientX + 1, clientY: 13, altKey: beside < 0 })

		expect(execute).not.toHaveBeenCalled()
	})

	it("moves a marker by the drag, wherever on it the press was", async () => {
		const execute = renderRulers([])

		await shown()

		const marker = screen.getByRole("slider", { name: "Left indent" })

		fireEvent.pointerDown(marker, { button: 0, pointerId: 6, clientX: PAGE_LEFT + 100, clientY: 12 })
		fireEvent.pointerMove(marker, { pointerId: 6, clientX: PAGE_LEFT + 124, clientY: 12 })

		expect(screen.getByRole("slider", { name: "Left indent" }).style.left).toBe("120px")
		expect(document.querySelector<HTMLElement>(".border-dashed")?.style.left).toBe(`${String(PAGE_LEFT + 120)}px`)

		fireEvent.pointerUp(marker, { pointerId: 6, clientX: PAGE_LEFT + 124, clientY: 12 })

		expect(execute).toHaveBeenCalledWith({ type: "paragraph.indent", start: 360 }, undefined)
	})

	it("keeps a drag back to where it began a drag", async () => {
		const execute = renderRulers([{ position: 4513, alignment: "center", leader: "none" }])

		await shown()

		const [stop] = tabSliders()

		if (stop === undefined) throw new Error("no stop")

		const clientX = PAGE_LEFT + 96 + 4513 / 15

		fireEvent.pointerDown(stop, { button: 0, pointerId: 7, clientX, clientY: 12 })
		fireEvent.pointerMove(stop, { pointerId: 7, clientX: clientX + 40, clientY: 12 })
		fireEvent.pointerMove(stop, { pointerId: 7, clientX, clientY: 12 })
		fireEvent.pointerUp(stop, { pointerId: 7, clientX, clientY: 12 })

		expect(execute).toHaveBeenCalledWith(
			{ type: "paragraph.tabs", clear: [4513], set: [{ position: 4500, alignment: "center", leader: "none" }] },
			undefined
		)
	})
})
