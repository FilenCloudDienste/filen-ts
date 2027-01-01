// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { SidebarDrawer, SidebarDrawerTrigger } from "@/features/shell/components/sidebarDrawer"
import { SidePanelDrawer } from "@/components/sidePanel"

afterEach(() => {
	cleanup()
})

function shell(open: boolean, narrow: boolean, onOpenChange: (open: boolean) => void = () => undefined) {
	return (
		<>
			<SidebarDrawerTrigger />
			<SidebarDrawer
				open={open}
				narrow={narrow}
				label="Drive"
				panel={<p>Drive panel</p>}
				onOpenChange={onOpenChange}
			/>
		</>
	)
}

function settle(): Promise<void> {
	return act(() => new Promise<void>(resolve => setTimeout(resolve, 50)))
}

describe("SidebarDrawer", () => {
	it("leaves nothing behind when the window widens with the drawer open and narrows again", async () => {
		const { rerender } = render(shell(true, true))

		expect(await screen.findByRole("dialog", { name: "Drive" })).toBeTruthy()

		// The shell closes the drawer on the crossing, in the same render that drops its narrow layout.
		rerender(shell(false, false))
		rerender(shell(false, true))
		await settle()

		expect(screen.queryByRole("dialog", { name: "Drive" })).toBeNull()
		expect(document.querySelector("[data-ending-style]")).toBeNull()
		// Still mounted behind the closed drawer, so the panel keeps its state.
		expect(screen.getByText("Drive panel", { selector: "p" })).toBeTruthy()
	})

	it("opens from the rail's trigger again after a trip across the breakpoint", async () => {
		const onOpenChange = vi.fn()
		const { rerender } = render(shell(false, true, onOpenChange))

		rerender(shell(false, false, onOpenChange))
		rerender(shell(false, true, onOpenChange))
		await settle()
		fireEvent.click(screen.getByRole("button", { name: "Open navigation" }))

		expect(onOpenChange).toHaveBeenLastCalledWith(true, expect.anything())
	})

	it("starts flush under the desktop strip, like the shell's panels", async () => {
		render(shell(true, true))

		const popup = await screen.findByRole("dialog", { name: "Drive" })

		expect(popup.className.split(" ")).toEqual(expect.arrayContaining(["m-2", "mt-(--shell-row-pad-top)"]))
		expect(popup.parentElement?.className).toContain("pt-(--window-inset-corner)")
	})
})

// A mouse swipe captures the pointer as it starts, so the click that follows lands on the drawer: a row that is no
// button or link could not be picked, and no text selected.
describe("a mouse press on a drawer's content", () => {
	afterEach(() => {
		vi.restoreAllMocks()
		Reflect.deleteProperty(document, "elementFromPoint")
		Reflect.deleteProperty(Element.prototype, "setPointerCapture")
	})

	function pressOn(target: Element): { captured: () => boolean } {
		const capture = vi.fn()

		// Neither exists in jsdom.
		document.elementFromPoint = () => target
		Element.prototype.setPointerCapture = capture
		fireEvent.pointerDown(target, { button: 0, buttons: 1, pointerId: 1, pointerType: "mouse", clientX: 20, clientY: 20 })

		return { captured: () => capture.mock.calls.length > 0 }
	}

	it("is the content's own in the sidebar's drawer, and starts a swipe beside it", async () => {
		render(shell(true, true))

		const popup = await screen.findByRole("dialog", { name: "Drive" })

		expect(pressOn(popup).captured()).toBe(true)
		fireEvent.pointerUp(popup, { button: 0, pointerId: 1, pointerType: "mouse" })
		expect(pressOn(screen.getByText("Drive panel", { selector: "p" })).captured()).toBe(false)
	})

	it("is the content's own in a side panel's drawer", async () => {
		render(
			<SidePanelDrawer
				open={true}
				onOpenChange={() => undefined}
				label="Assistant"
				initialFocus={() => true}
				className="w-80"
			>
				<p>An answer</p>
			</SidePanelDrawer>
		)

		expect(pressOn(await screen.findByText("An answer")).captured()).toBe(false)
	})
})
