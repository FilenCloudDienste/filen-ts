// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { selectTopMargin } from "@/lib/popupCollisionPadding"

const STRIP = { top: 35, right: 5, bottom: 5, left: 5 }

vi.mock("@/lib/popupCollisionPadding", async importOriginal => {
	const actual = await importOriginal<typeof import("@/lib/popupCollisionPadding")>()

	return { ...actual, popupCollisionPadding: () => STRIP, usePopupCollisionPadding: () => STRIP }
})

const MARGIN_CLASS = "data-[side=none]:mt-(--popup-collision-top)"

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

async function openAt(top: number): Promise<HTMLElement> {
	render(
		<Select defaultValue="a">
			<SelectTrigger aria-label="Pick">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value="a">A</SelectItem>
				<SelectItem value="b">B</SelectItem>
			</SelectContent>
		</Select>
	)

	const trigger = screen.getByRole("combobox", { name: "Pick" })

	vi.spyOn(trigger, "getBoundingClientRect").mockReturnValue(new DOMRect(0, top, 120, 32))
	fireEvent.pointerDown(trigger, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(trigger, { button: 0 })

	const popup = (await screen.findByRole("option", { name: "A" })).closest("[data-slot=select-content]")
	const positioner = popup?.parentElement

	if (!(positioner instanceof HTMLElement)) {
		throw new Error("no positioner")
	}

	return positioner
}

describe("select collision", () => {
	it("an item-aligned select keeps the strip clear only when its trigger is near the top", () => {
		expect(selectTopMargin(40, STRIP)).toBe(35)
		expect(selectTopMargin(64, STRIP)).toBe(35)
		expect(selectTopMargin(65, STRIP)).toBe(0)
		// Mid-screen selects never shift.
		expect(selectTopMargin(400, STRIP)).toBe(0)
		// macOS, browser, fullscreen.
		expect(selectTopMargin(10, { top: 5, right: 5, bottom: 5, left: 5 })).toBe(0)
	})

	it("a Select opened near the top gets the margin, one mid-screen does not", async () => {
		const near = await openAt(40)

		expect(near.className).toContain(MARGIN_CLASS)
		expect(near.style.getPropertyValue("--popup-collision-top")).toBe("35px")

		cleanup()

		const mid = await openAt(400)

		expect(mid.className).not.toContain(MARGIN_CLASS)
		expect(mid.style.getPropertyValue("--popup-collision-top")).toBe("")
	})
})
