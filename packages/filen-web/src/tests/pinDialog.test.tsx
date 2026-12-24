// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { DesktopLockAttempt } from "@filen/shared/desktop"
import "@/lib/i18n"

const lock = vi.hoisted(() => ({
	set: vi.fn<(pin: string, currentPin: string | null) => Promise<DesktopLockAttempt>>(),
	clear: vi.fn<(pin: string) => Promise<DesktopLockAttempt>>()
}))

vi.mock("@/lib/desktop", () => ({ desktopBridge: () => ({ platform: "darwin", lock }) }))

const { PinDialog } = await import("@/features/desktop/components/pinDialog")

type Mode = "set" | "change" | "remove"

const onClose = vi.fn()

function dialog(mode: Mode | null) {
	return (
		<PinDialog
			mode={mode}
			onClose={onClose}
		/>
	)
}

// jsdom runs no animations, so a closing popup unmounts at once; one that never finishes keeps it up.
function holdExitAnimation(): void {
	const never = new Promise<never>(() => undefined)

	Object.defineProperty(Element.prototype, "getAnimations", {
		configurable: true,
		value: () => [{ finished: never, pending: false, playState: "running" }]
	})
}

beforeEach(() => {
	lock.set.mockReset()
	lock.clear.mockReset()
	onClose.mockReset()
})

afterEach(() => {
	Reflect.deleteProperty(Element.prototype, "getAnimations")
	cleanup()
})

describe("PinDialog", () => {
	it.each([
		{ mode: "set", title: "Set a PIN", submit: "Save PIN", fields: ["New PIN", "Confirm PIN"] },
		{ mode: "change", title: "Change PIN", submit: "Save PIN", fields: ["Current PIN", "New PIN", "Confirm PIN"] },
		{ mode: "remove", title: "Remove PIN", submit: "Remove PIN", fields: ["Current PIN"] }
	] as const)("keeps the $mode dialog's words and fields through the exit animation", async ({ mode, title, submit, fields }) => {
		holdExitAnimation()

		const { rerender } = render(dialog(mode))
		const popup = await screen.findByRole("dialog")
		const open = popup.textContent

		rerender(dialog(null))

		expect(popup.isConnected).toBe(true)
		expect(popup.hasAttribute("data-closed")).toBe(true)
		expect(popup.querySelector("h2")?.textContent).toBe(title)
		expect(popup.textContent).toBe(open)
		expect([...popup.querySelectorAll("label")].map(label => label.textContent)).toEqual(fields)
		expect(popup.querySelectorAll("input")).toHaveLength(fields.length)

		const button = popup.querySelector<HTMLButtonElement>("button[type='submit']")

		expect(button?.textContent).toBe(submit)
		expect(button?.disabled).toBe(true)
	})

	it("shows the mode it is opened with after another one", async () => {
		const { rerender } = render(dialog("remove"))

		rerender(dialog(null))
		rerender(dialog("set"))

		expect((await screen.findByRole("dialog")).querySelector("h2")?.textContent).toBe("Set a PIN")
	})

	it("keeps the current PIN's field usable for another try after a wrong one", async () => {
		const answer = Promise.withResolvers<DesktopLockAttempt>()

		lock.clear.mockReturnValue(answer.promise)
		render(dialog("remove"))

		const input = await screen.findByLabelText<HTMLInputElement>("Current PIN")
		const submit = screen.getByRole("button", { name: "Remove PIN" })

		fireEvent.change(input, { target: { value: "1234" } })
		submit.focus()
		fireEvent.click(submit)

		// A disabled field cannot be focused, and drops the focus it has.
		expect(input.disabled).toBe(false)
		expect(input.readOnly).toBe(true)

		await act(async () => {
			answer.resolve({ ok: false, retryAt: null })
			await answer.promise
		})

		expect(screen.getByText("Wrong PIN")).toBeTruthy()
		expect(input.readOnly).toBe(false)
		expect(input.value).toBe("")
		expect(document.activeElement).toBe(input)
		expect(onClose).not.toHaveBeenCalled()
	})
})
