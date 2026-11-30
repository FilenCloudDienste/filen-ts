// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import type { PopupPadding } from "@/lib/popupCollisionPadding"

const STRIP: PopupPadding = { top: 35, right: 5, bottom: 5, left: 5 }
const NO_STRIP: PopupPadding = { top: 5, right: 5, bottom: 5, left: 5 }

const current = vi.hoisted(() => ({ padding: { top: 5, right: 5, bottom: 5, left: 5 } }))

vi.mock("@/lib/popupCollisionPadding", async importOriginal => {
	const actual = await importOriginal<typeof import("@/lib/popupCollisionPadding")>()

	return { ...actual, popupCollisionPadding: () => current.padding, usePopupCollisionPadding: () => current.padding }
})

const MARGIN_CLASS = "data-[side=none]:my-(--popup-collision-top)"
const VIEWPORT_HEIGHT = 800
const TRIGGER_HEIGHT = 32
const ITEM_HEIGHT = 20
const ITEMS = Array.from({ length: 40 }, (_, index) => `item-${String(index)}`)

// jsdom has no layout. These stand in for what the browser measures and what the compiled Tailwind rule (with the
// custom property resolved) gives the positioner, so Base UI's own item-aligned layout runs on them.
interface Layout {
	triggerTop: number
	// The selected item's top within the list.
	selectedOffset: number
}

let layout: Layout = { triggerTop: 0, selectedOffset: 0 }
const sheet = document.createElement("style")

function rectOf(element: Element): DOMRect {
	if (element.getAttribute("role") === "combobox") {
		return new DOMRect(0, layout.triggerTop, 160, TRIGGER_HEIGHT)
	}

	if (element.getAttribute("data-slot") === "select-value") {
		return new DOMRect(12, layout.triggerTop + (TRIGGER_HEIGHT - ITEM_HEIGHT) / 2, 100, ITEM_HEIGHT)
	}

	if (element.parentElement?.getAttribute("data-slot") === "select-item") {
		return new DOMRect(12, layout.selectedOffset, 100, ITEM_HEIGHT)
	}

	if (element.firstElementChild?.getAttribute("data-slot") === "select-content") {
		return new DOMRect(0, 0, 160, ITEMS.length * ITEM_HEIGHT)
	}

	return new DOMRect(0, 0, 0, 0)
}

beforeEach(() => {
	sheet.textContent = `[data-side="none"][class*="${MARGIN_CLASS}"] { margin-top: ${String(STRIP.top)}px; margin-bottom: ${String(STRIP.top)}px; }`
	document.head.append(sheet)
	vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
		return rectOf(this)
	})
	vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(VIEWPORT_HEIGHT)
	vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(1200)
	vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (this: HTMLElement) {
		return this.getAttribute("role") === "listbox" ? ITEMS.length * ITEM_HEIGHT : 0
	})
})

afterEach(() => {
	cleanup()
	sheet.remove()
	vi.restoreAllMocks()
})

async function openSelect(selected: string): Promise<HTMLElement> {
	render(
		<Select defaultValue={selected}>
			<SelectTrigger aria-label="Pick">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				{ITEMS.map(item => (
					<SelectItem
						key={item}
						value={item}
					>
						{item}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	)

	const trigger = screen.getByRole("combobox", { name: "Pick" })

	fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(trigger, { button: 0 })

	const popup = (await screen.findByRole("option", { name: selected })).closest("[data-slot=select-content]")
	const positioner = popup?.parentElement

	if (!(positioner instanceof HTMLElement)) {
		throw new Error("no positioner")
	}

	return positioner
}

// Where the list's top lands: Base UI pins the item-aligned positioner (position: fixed) to the top or the bottom.
function listTop(positioner: HTMLElement): number {
	const marginTop = parseFloat(positioner.style.marginTop)

	if (positioner.style.top !== "") {
		return marginTop + parseFloat(positioner.style.top)
	}

	return VIEWPORT_HEIGHT - parseFloat(positioner.style.marginBottom) - parseFloat(positioner.style.height)
}

describe("select collision", () => {
	it("a long list opened mid-screen clamps below the strip", async () => {
		current.padding = STRIP
		layout = { triggerTop: 300, selectedOffset: 600 }

		const positioner = await openSelect("item-30")

		expect(positioner.getAttribute("data-side")).toBe("none")
		expect(positioner.className).toContain(MARGIN_CLASS)
		expect(positioner.style.getPropertyValue("--popup-collision-top")).toBe("35px")
		expect(listTop(positioner)).toBe(STRIP.top)
	})

	it("a select near the top keeps its selected item aligned with the trigger", async () => {
		current.padding = STRIP
		layout = { triggerTop: 40, selectedOffset: 0 }

		const positioner = await openSelect("item-0")

		expect(positioner.getAttribute("data-side")).toBe("none")
		// The list's selected item sits where the trigger's value is: the trigger top less the item's offset.
		expect(listTop(positioner)).toBe(layout.triggerTop + (TRIGGER_HEIGHT - ITEM_HEIGHT) / 2 - layout.selectedOffset)
	})

	it("adds no margins without a strip (macOS, browser, fullscreen)", async () => {
		current.padding = NO_STRIP
		layout = { triggerTop: 300, selectedOffset: 600 }

		const positioner = await openSelect("item-30")

		expect(positioner.className).not.toContain(MARGIN_CLASS)
		expect(positioner.style.getPropertyValue("--popup-collision-top")).toBe("")
		// Base UI's own default margin.
		expect(listTop(positioner)).toBe(10)
	})
})
