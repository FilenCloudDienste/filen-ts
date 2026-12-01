import { describe, expect, it, vi } from "vitest"
import type { DesktopUpdateState } from "@filen/shared/desktop"
import { createReminderListeners, createUpdateStateListeners } from "../preload/updateState.ts"

const idle: DesktopUpdateState = {
	available: true,
	ready: null,
	checking: false,
	downloading: null,
	lastCheck: null,
	downloadFailed: false
}

describe("update state in the preload", () => {
	it("replays the last update state to a late subscriber and stops after unsubscribe", () => {
		const listeners = createUpdateStateListeners()
		const ready = { ...idle, ready: "4.0.1" }

		listeners.receive(idle)
		listeners.receive(ready)

		const callback = vi.fn()
		const unsubscribe = listeners.subscribe(callback)

		expect(callback).toHaveBeenCalledTimes(1)
		expect(callback).toHaveBeenLastCalledWith(ready)

		listeners.receive(idle)
		expect(callback).toHaveBeenCalledTimes(2)
		expect(callback).toHaveBeenLastCalledWith(idle)

		unsubscribe()
		listeners.receive(ready)
		expect(callback).toHaveBeenCalledTimes(2)
	})

	it("replays nothing before main sent a state", () => {
		const callback = vi.fn()

		createUpdateStateListeners().subscribe(callback)
		expect(callback).not.toHaveBeenCalled()
	})

	it("keeps one unsent reminder for the first subscriber and delivers later ones live", () => {
		const reminders = createReminderListeners()

		reminders.receive("4.0.1")

		const first = vi.fn()
		const second = vi.fn()

		reminders.subscribe(first)
		expect(first).toHaveBeenCalledTimes(1)
		expect(first).toHaveBeenCalledWith("4.0.1")

		reminders.subscribe(second)
		expect(second).not.toHaveBeenCalled()

		reminders.receive("4.0.2")
		expect(first).toHaveBeenCalledTimes(2)
		expect(first).toHaveBeenLastCalledWith("4.0.2")
		expect(second).toHaveBeenCalledTimes(1)
		expect(second).toHaveBeenCalledWith("4.0.2")
	})
})
