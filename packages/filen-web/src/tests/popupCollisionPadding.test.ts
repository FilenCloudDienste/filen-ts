// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"

// The module reads the overlay once on load, so each case installs its fake first, then imports a fresh copy.

class FakeOverlay extends EventTarget {
	visible: boolean
	height: number

	constructor(visible: boolean, height: number) {
		super()
		this.visible = visible
		this.height = height
	}

	getTitlebarAreaRect(): DOMRect {
		return new DOMRect(0, 0, 800, this.height)
	}
}

function installOverlay(overlay: FakeOverlay | undefined) {
	Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay })
}

async function load() {
	vi.resetModules()

	return await import("@/lib/popupCollisionPadding")
}

afterEach(() => {
	Reflect.deleteProperty(navigator, "windowControlsOverlay")
})

describe("popupCollisionPadding", () => {
	it("pads the top by the strip height + 5 while the overlay is visible", async () => {
		installOverlay(new FakeOverlay(true, 30))

		const { popupCollisionPadding } = await load()

		expect(popupCollisionPadding()).toEqual({ top: 35, right: 5, bottom: 5, left: 5 })
	})

	it("pads 5 on every side without an overlay (macOS, browser) or while it is hidden (fullscreen)", async () => {
		installOverlay(undefined)

		const without = await load()

		expect(without.popupCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 5 })

		installOverlay(new FakeOverlay(false, 30))

		const hidden = await load()

		expect(hidden.popupCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 5 })
	})

	it("follows geometrychange and notifies subscribers once per change", async () => {
		const overlay = new FakeOverlay(true, 30)

		installOverlay(overlay)

		const { popupCollisionPadding, subscribePopupCollisionPadding } = await load()
		const callback = vi.fn()
		const unsubscribe = subscribePopupCollisionPadding(callback)

		expect(popupCollisionPadding().top).toBe(35)

		overlay.visible = false
		overlay.dispatchEvent(new Event("geometrychange"))

		expect(callback).toHaveBeenCalledTimes(1)
		expect(popupCollisionPadding().top).toBe(5)

		const before = popupCollisionPadding()

		overlay.dispatchEvent(new Event("geometrychange"))

		expect(callback).toHaveBeenCalledTimes(1)
		expect(popupCollisionPadding()).toBe(before)

		unsubscribe()
		overlay.visible = true
		overlay.dispatchEvent(new Event("geometrychange"))

		expect(callback).toHaveBeenCalledTimes(1)
		expect(popupCollisionPadding().top).toBe(35)
	})
})
