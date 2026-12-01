// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"

// The module reads the overlay once on load, so each case installs its fake first, then imports a fresh copy.

// jsdom's window is 1024 wide; the default titlebar area leaves the buttons 1024 - 800 = 224 px at the right.
class FakeOverlay extends EventTarget {
	visible: boolean
	height: number
	x: number
	width: number

	constructor(visible: boolean, height: number, x = 0, width = 800) {
		super()
		this.visible = visible
		this.height = height
		this.x = x
		this.width = width
	}

	getTitlebarAreaRect(): DOMRect {
		return new DOMRect(this.x, 0, this.width, this.height)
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

	const root = document.documentElement

	delete root.dataset["desktop"]
	root.removeAttribute("data-window-fullscreen")
	root.style.removeProperty("--window-zoom")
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

	it("keeps the window buttons' width clear for a popup anchored in the band, at either side", async () => {
		installOverlay(new FakeOverlay(true, 56))

		const { popupCollisionPadding, popupBandCollisionPadding } = await load()

		expect(popupCollisionPadding()).toEqual({ top: 61, right: 5, bottom: 5, left: 5 })
		expect(popupBandCollisionPadding()).toEqual({ top: 61, right: 229, bottom: 5, left: 5 })

		installOverlay(new FakeOverlay(true, 30, 120, 904))

		const left = await load()

		expect(left.popupBandCollisionPadding()).toEqual({ top: 35, right: 5, bottom: 5, left: 125 })
	})

	it("pads only the edges when there is no band, whatever the anchor", async () => {
		installOverlay(undefined)

		const { popupBandCollisionPadding, anchorInWindowBand } = await load()

		expect(popupBandCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 5 })
		expect(anchorInWindowBand({ event: new MouseEvent("pointerdown", { clientY: 2 }) })).toBe(false)
	})

	it("places an anchor in the band by the pointer that opened it, else by its trigger's top edge", async () => {
		installOverlay(new FakeOverlay(true, 56))

		const { anchorInWindowBand, positionerAnchorInBand } = await load()
		const trigger = (top: number) => ({ getBoundingClientRect: () => new DOMRect(0, top, 32, 32) })

		expect(anchorInWindowBand({ event: new MouseEvent("mousemove", { clientY: 40 }), trigger: trigger(400) })).toBe(true)
		expect(anchorInWindowBand({ event: new MouseEvent("contextmenu", { clientY: 56 }), trigger: trigger(0) })).toBe(false)
		expect(anchorInWindowBand({ event: new FocusEvent("focus"), trigger: trigger(12) })).toBe(true)
		expect(anchorInWindowBand({ trigger: trigger(56) })).toBe(false)
		expect(anchorInWindowBand({})).toBe(false)

		expect(positionerAnchorInBand(trigger(12), false)).toBe(true)
		expect(positionerAnchorInBand(trigger(300), true)).toBe(false)
		expect(positionerAnchorInBand(undefined, true)).toBe(true)
		expect(positionerAnchorInBand({ current: null }, false)).toBe(false)
	})

	it("follows a zoom change, which resizes the page without a geometry change", async () => {
		const overlay = new FakeOverlay(true, 30)

		installOverlay(overlay)

		const { popupBandCollisionPadding, subscribePopupCollisionPadding } = await load()
		const callback = vi.fn()

		subscribePopupCollisionPadding(callback)

		overlay.height = 25
		overlay.width = 840
		window.dispatchEvent(new Event("resize"))

		expect(callback).toHaveBeenCalledTimes(1)
		expect(popupBandCollisionPadding()).toEqual({ top: 30, right: 189, bottom: 5, left: 5 })
	})

	it("keeps the macOS traffic lights' inset clear at the left for a popup anchored in the header row", async () => {
		installOverlay(undefined)
		document.documentElement.dataset["desktop"] = "darwin"

		const { anchorInWindowBand, popupCollisionPadding, popupBandCollisionPadding, positionerAnchorInBand } = await load()
		const trigger = (top: number) => ({ getBoundingClientRect: () => new DOMRect(80, top, 32, 32) })

		expect(anchorInWindowBand({ trigger: trigger(12) })).toBe(true)
		expect(anchorInWindowBand({ event: new MouseEvent("mousemove", { clientY: 56 }) })).toBe(false)
		expect(positionerAnchorInBand(trigger(40), false)).toBe(true)
		expect(popupCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 5 })
		expect(popupBandCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 85 })

		// Zoomed out the lights keep their DIP size, so the inset grows in CSS px; zoomed in it stays at 5rem.
		document.documentElement.style.setProperty("--window-zoom", "0.8")
		anchorInWindowBand({ trigger: trigger(12) })

		expect(popupBandCollisionPadding().left).toBe(105)

		document.documentElement.style.setProperty("--window-zoom", "1.5")
		anchorInWindowBand({ trigger: trigger(12) })

		expect(popupBandCollisionPadding().left).toBe(85)

		// Native fullscreen hides the lights.
		document.documentElement.toggleAttribute("data-window-fullscreen", true)

		expect(anchorInWindowBand({ trigger: trigger(12) })).toBe(false)
		expect(popupBandCollisionPadding()).toEqual({ top: 5, right: 5, bottom: 5, left: 5 })
	})

	it("sizes the traffic lights' band from the root font size and zoom", async () => {
		const { trafficLightsBand } = await load()

		expect(trafficLightsBand(16, 1)).toEqual({ height: 0, anchorHeight: 56, left: 80, right: 0 })
		expect(trafficLightsBand(16, 0.5)).toEqual({ height: 0, anchorHeight: 56, left: 160, right: 0 })
		expect(trafficLightsBand(20, 2)).toEqual({ height: 0, anchorHeight: 70, left: 100, right: 0 })
	})
})
