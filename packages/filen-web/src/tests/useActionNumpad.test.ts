// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { renderHook } from "@testing-library/react"

const combos: Record<string, string> = { "test.digit": "mod+0", "test.trash": "delete", "test.both": "mod+pagedown,mod+3" }

vi.mock("@/lib/keymap/registry", () => ({
	isRecordingCombo: () => false,
	useComboFor: (id: string) => combos[id] ?? ""
}))

const { useAction } = await import("@/lib/keymap/useAction")

function press(code: string, key: string, init: KeyboardEventInit = {}): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, code, key, ...init })

	document.body.dispatchEvent(event)

	return event
}

// react-hotkeys-hook reads Numpad0 as "0" whatever the key does.
describe("useAction on the numpad", () => {
	it("runs a digit's action on the digit only, not on the key it is while Num Lock is off", () => {
		const handler = vi.fn()

		renderHook(() => useAction("test.digit", handler, { preventDefault: true }))

		expect(press("Numpad0", "Insert", { ctrlKey: true }).defaultPrevented).toBe(false)
		expect(handler).not.toHaveBeenCalled()

		expect(press("Numpad0", "0", { ctrlKey: true }).defaultPrevented).toBe(true)
		press("Digit0", "0", { ctrlKey: true })
		expect(handler).toHaveBeenCalledTimes(2)
	})

	it("runs a navigation key's action on the numpad's, behind the caller's own guard", () => {
		const handler = vi.fn()
		let ignored = false

		renderHook(() => useAction("test.trash", handler, { ignoreEventWhen: () => ignored }))

		press("NumpadDecimal", "Delete")
		press("Delete", "Delete")
		expect(handler).toHaveBeenCalledTimes(2)

		expect(press("NumpadDecimal", ".").defaultPrevented).toBe(false)
		ignored = true
		press("NumpadDecimal", "Delete")
		expect(handler).toHaveBeenCalledTimes(2)
	})

	it("runs an action bound to both keys once per press", () => {
		const handler = vi.fn()

		renderHook(() => useAction("test.both", handler))

		press("Numpad3", "PageDown", { ctrlKey: true })
		expect(handler).toHaveBeenCalledTimes(1)
		press("Numpad3", "3", { ctrlKey: true })
		expect(handler).toHaveBeenCalledTimes(2)
	})
})
