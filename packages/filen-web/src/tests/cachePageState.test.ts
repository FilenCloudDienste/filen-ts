// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { installCachePageState } from "@/lib/sdk/cachePageState"

function setVisibility(state: DocumentVisibilityState): void {
	Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state })
}

afterEach(() => {
	setVisibility("visible")
})

describe("installCachePageState", () => {
	it("reports the visibility at install, then each lifecycle event as the state it leads to", () => {
		const send = vi.fn()

		installCachePageState(send)
		expect(send.mock.calls).toEqual([["visible"]])
		send.mockClear()

		setVisibility("hidden")
		document.dispatchEvent(new Event("visibilitychange"))
		setVisibility("visible")
		document.dispatchEvent(new Event("visibilitychange"))
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }))
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }))
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }))

		expect(send.mock.calls.map(call => call[0] as unknown)).toEqual(["hidden", "visible", "pagehidePersisted", "pageshow", "pagehide"])
	})

	it("reports a page that starts hidden at once, and a pageshow while hidden (a load in a background tab) as hidden", () => {
		const send = vi.fn()

		setVisibility("hidden")
		installCachePageState(send)

		expect(send.mock.calls).toEqual([["hidden"]])

		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: false }))

		expect(send.mock.lastCall).toEqual(["hidden"])
	})
})
