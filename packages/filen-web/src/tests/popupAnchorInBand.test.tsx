// @vitest-environment jsdom

import { use } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, renderHook, screen } from "@testing-library/react"
import { DropdownMenu, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { PopupAnchorInBand, usePositionerAnchorInBand } from "@/lib/popupCollisionPadding"

// The desktop app on Windows: the window buttons take the right 224 px of a 56 px band (jsdom's window is 1024 wide).
// Installed before the module under test loads, which reads them once.
vi.hoisted(() => {
	const overlay = Object.assign(new EventTarget(), {
		visible: true,
		getTitlebarAreaRect: () => new DOMRect(0, 0, 800, 56)
	})

	Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay })
	document.documentElement.dataset["desktop"] = "win32"
})

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ platform: "win32", onWindowState: () => undefined }) }))

const trigger = vi.hoisted(() => ({ top: 400 }))

function rectOf(element: Element): DOMRect {
	return element.getAttribute("data-slot") === "dropdown-menu-trigger" ? new DOMRect(980, trigger.top, 32, 32) : new DOMRect(0, 0, 0, 0)
}

function Probe() {
	return <span data-testid="in-band">{String(use(PopupAnchorInBand).inBand)}</span>
}

function inBand(): string | null {
	return screen.getByTestId("in-band").textContent
}

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("popup anchor in the window buttons' band", () => {
	it("a row's menu near the right edge opened with Enter or Space measures its trigger, not the click at 0,0", () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			return rectOf(this)
		})
		trigger.top = 400

		const clicks: Event[] = [
			// Enter or Space on the button fires its click with no click count, at 0,0.
			new MouseEvent("click", { bubbles: true, cancelable: true, detail: 0, clientX: 0, clientY: 0 }),
			// Where clicks are pointer events (Chromium, Firefox), with no pointer type.
			new PointerEvent("click", { bubbles: true, cancelable: true, detail: 0, pointerType: "" })
		]

		for (const click of clicks) {
			render(
				<DropdownMenu>
					<DropdownMenuTrigger aria-label="More" />
					<Probe />
				</DropdownMenu>
			)

			const button = screen.getByRole("button", { name: "More" })

			act(() => {
				button.dispatchEvent(click)
			})

			expect(button.getAttribute("aria-expanded")).toBe("true")
			expect(inBand()).toBe("false")

			cleanup()
		}
	})

	it("a controlled menu opened through `open` alone measures its registered trigger as it opens", () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
			return rectOf(this)
		})
		trigger.top = 12

		const menu = (open: boolean) => (
			<DropdownMenu open={open}>
				<DropdownMenuTrigger aria-label="More" />
				<Probe />
			</DropdownMenu>
		)
		const { rerender } = render(menu(false))

		expect(inBand()).toBe("false")

		rerender(menu(true))

		expect(inBand()).toBe("true")

		trigger.top = 400
		rerender(menu(false))
		rerender(menu(true))

		expect(inBand()).toBe("false")
	})

	it("a positioner measures its own anchor once per open, not on each render", () => {
		const getBoundingClientRect = vi.fn(() => new DOMRect(980, 12, 32, 32))
		const anchor = { getBoundingClientRect }
		let opened = 1
		const { result, rerender } = renderHook(() => usePositionerAnchorInBand(anchor), {
			wrapper: ({ children }) => (
				<PopupAnchorInBand value={{ inBand: false, opened, trigger: { current: null } }}>{children}</PopupAnchorInBand>
			)
		})

		expect(result.current).toBe(true)

		rerender()
		rerender()

		expect(getBoundingClientRect).toHaveBeenCalledTimes(1)

		opened = 2
		rerender()

		expect(getBoundingClientRect).toHaveBeenCalledTimes(2)
	})
})
