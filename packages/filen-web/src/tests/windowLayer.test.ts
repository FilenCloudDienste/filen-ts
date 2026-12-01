// @vitest-environment jsdom

import type { DesktopBridge, DesktopPlatform, WindowState } from "@filen/shared/desktop"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Every token value maps to the pixel the canvas paints for it; the light tokens sit on :root, the dark ones on .dark.
const PIXELS: Record<string, readonly [number, number, number]> = {
	"light-canvas": [1, 1, 1],
	"light-background": [2, 2, 2],
	"light-muted": [3, 3, 3],
	"light-border": [4, 4, 4],
	"dark-canvas": [11, 11, 11],
	"dark-background": [12, 12, 12],
	"dark-muted": [13, 13, 13],
	"dark-border": [14, 14, 14],
	black: [0, 0, 0]
}

const TOKENS =
	":root { --canvas: light-canvas; --background: light-background; --muted-foreground: light-muted; --shell-border: light-border; }" +
	" .dark { --canvas: dark-canvas; --background: dark-background; --muted-foreground: dark-muted; --shell-border: dark-border; }"

function rgb(value: string): string {
	return `rgb(${(PIXELS[value] ?? [255, 0, 255]).join(", ")})`
}

function fakeContext(): CanvasRenderingContext2D {
	let fill = ""
	const context = {
		get fillStyle() {
			return fill
		},
		set fillStyle(value: string) {
			fill = value
		},
		fillRect: () => undefined,
		getImageData: () => ({ data: Uint8ClampedArray.from([...(PIXELS[fill] ?? [255, 0, 255]), 255]) })
	}

	return context as unknown as CanvasRenderingContext2D
}

function fakeBridge(platform: DesktopPlatform) {
	const setTitleBarStyle = vi.fn<DesktopBridge["setTitleBarStyle"]>()
	const setWindowLayerOpen = vi.fn<DesktopBridge["setWindowLayerOpen"]>()

	Object.defineProperty(window, "desktop", {
		configurable: true,
		value: { platform, setTitleBarStyle, setWindowLayerOpen, onWindowState: () => () => undefined }
	})

	return { setTitleBarStyle, setWindowLayerOpen }
}

function lastColors(setTitleBarStyle: ReturnType<typeof fakeBridge>["setTitleBarStyle"]) {
	return setTitleBarStyle.mock.calls.at(-1)?.[0]
}

beforeEach(() => {
	const style = document.createElement("style")

	style.id = "tokens"
	style.textContent = TOKENS
	document.head.append(style)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => fakeContext()) as never)
})

class FakeOverlay extends EventTarget {
	visible = true
	height = 30

	getTitlebarAreaRect(): DOMRect {
		return new DOMRect(0, 0, 800, this.height)
	}

	change(visible: boolean, height: number): void {
		this.visible = visible
		this.height = height
		this.dispatchEvent(new Event("geometrychange"))
	}
}

function installOverlay(): FakeOverlay {
	const overlay = new FakeOverlay()

	Object.defineProperty(navigator, "windowControlsOverlay", { configurable: true, value: overlay })

	return overlay
}

function shellStripHeight(): string {
	return document.documentElement.style.getPropertyValue("--shell-strip-height")
}

afterEach(() => {
	vi.restoreAllMocks()
	vi.resetModules()
	Reflect.deleteProperty(window, "desktop")
	Reflect.deleteProperty(navigator, "windowControlsOverlay")
	document.documentElement.style.removeProperty("--shell-strip-height")
	document.documentElement.style.removeProperty("--window-zoom")
	document.getElementById("tokens")?.remove()
	document.documentElement.classList.remove("dark")
})

describe("window layers", () => {
	it("sends the layer's colours on Windows and the shell's again when it closes", async () => {
		const { setTitleBarStyle } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })

		expect(lastColors(setTitleBarStyle)).toEqual({
			color: rgb("light-background"),
			symbolColor: rgb("light-muted"),
			border: rgb("light-border"),
			layerOpen: true
		})

		layer.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-canvas"), layerOpen: false })
	})

	it("resolves a dark surface in dark tokens under a light theme", async () => {
		const { setTitleBarStyle } = fakeBridge("linux")
		const { pushWindowLayer } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--canvas", dark: true })

		expect(lastColors(setTitleBarStyle)).toEqual({
			color: rgb("dark-canvas"),
			symbolColor: rgb("dark-muted"),
			border: rgb("dark-border"),
			layerOpen: true
		})
		expect(document.body.querySelector(".dark")).toBeNull()
	})

	it("re-sends only when the resolved colours change", async () => {
		const { setTitleBarStyle } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })
		const calls = setTitleBarStyle.mock.calls.length

		layer.update({ background: "--background", dark: false })

		expect(setTitleBarStyle).toHaveBeenCalledTimes(calls)
	})

	it("tells main a layer is open until the last one closes", async () => {
		const { setTitleBarStyle } = fakeBridge("linux")
		const { pushWindowLayer, syncTitleBarStyle } = await import("@/lib/desktop")

		syncTitleBarStyle()

		expect(lastColors(setTitleBarStyle)?.layerOpen).toBe(false)

		const layer = pushWindowLayer({ background: "--background", dark: false })

		expect(lastColors(setTitleBarStyle)?.layerOpen).toBe(true)

		const upper = pushWindowLayer({ background: "black", dark: true })

		layer.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: "rgb(0, 0, 0)", layerOpen: true })

		upper.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-canvas"), layerOpen: false })
	})

	it("a theme sync while a layer is open resolves the top layer", async () => {
		const { setTitleBarStyle } = fakeBridge("win32")
		const { pushWindowLayer, syncTitleBarStyle } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--background", dark: false })
		document.documentElement.classList.add("dark")
		syncTitleBarStyle()

		expect(lastColors(setTitleBarStyle)?.color).toBe(rgb("dark-background"))
	})

	it("removing a lower layer keeps the top layer's chrome", async () => {
		const { setTitleBarStyle } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const a = pushWindowLayer({ background: "--background", dark: false })
		const b = pushWindowLayer({ background: "black", dark: true })

		a.remove()

		expect(lastColors(setTitleBarStyle)?.color).toBe("rgb(0, 0, 0)")

		b.remove()

		expect(lastColors(setTitleBarStyle)?.color).toBe(rgb("light-canvas"))

		const calls = setTitleBarStyle.mock.calls.length

		b.remove()

		expect(setTitleBarStyle).toHaveBeenCalledTimes(calls)
	})

	it("on macOS sends open on the first layer and closed after the last, never colours", async () => {
		const { setTitleBarStyle, setWindowLayerOpen } = fakeBridge("darwin")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const a = pushWindowLayer({ background: "--background", dark: false })
		const b = pushWindowLayer({ background: "black", dark: true })

		a.remove()
		b.remove()

		expect(setWindowLayerOpen.mock.calls).toEqual([[false], [true], [false]])
		expect(setTitleBarStyle).not.toHaveBeenCalled()
	})

	it("tells main no layer is open when the module loads on macOS", async () => {
		const { setWindowLayerOpen } = fakeBridge("darwin")

		await import("@/lib/desktop")

		expect(setWindowLayerOpen.mock.calls).toEqual([[false]])
	})

	it("gives a shell-chrome screen the shell's chrome and the layer under it its own back on close", async () => {
		const { setTitleBarStyle } = fakeBridge("win32")
		const { pushWindowLayer, SHELL_CHROME } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--canvas", dark: true })

		const lock = pushWindowLayer(SHELL_CHROME)

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-canvas"), layerOpen: false })

		lock.update({ background: "black", dark: true })

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-canvas"), layerOpen: false })

		lock.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("dark-canvas"), layerOpen: true })
	})

	it("keeps a layer that opens under a shell-chrome screen below it", async () => {
		const { setTitleBarStyle } = fakeBridge("linux")
		const { pushWindowLayer, SHELL_CHROME } = await import("@/lib/desktop")
		const lock = pushWindowLayer(SHELL_CHROME)
		const calls = setTitleBarStyle.mock.calls.length
		const preview = pushWindowLayer({ background: "--background", dark: false })

		expect(setTitleBarStyle).toHaveBeenCalledTimes(calls)

		lock.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-background"), layerOpen: true })

		preview.remove()

		expect(lastColors(setTitleBarStyle)).toMatchObject({ color: rgb("light-canvas"), layerOpen: false })
	})

	it("on macOS puts the lights back at the rail under a shell-chrome screen and on the layer's header after it", async () => {
		const { setWindowLayerOpen } = fakeBridge("darwin")
		const { pushWindowLayer, SHELL_CHROME } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--background", dark: false })

		const signOut = pushWindowLayer(SHELL_CHROME)

		signOut.remove()

		expect(setWindowLayerOpen.mock.calls).toEqual([[false], [true], [false], [true]])
	})

	it("does nothing in a browser", async () => {
		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })

		expect(() => {
			layer.update({ background: "black", dark: true })
			layer.remove()
			layer.remove()
		}).not.toThrow()
	})
})

describe("shell strip height", () => {
	it("follows the overlay while no layer is open", async () => {
		const overlay = installOverlay()

		fakeBridge("win32")
		await import("@/lib/desktop")

		expect(shellStripHeight()).toBe("30px")

		overlay.change(true, 25)

		expect(shellStripHeight()).toBe("25px")
	})

	it("holds still while a layer is open and follows the overlay again after the last one closed", async () => {
		const overlay = installOverlay()

		fakeBridge("linux")

		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })

		overlay.change(true, 56)

		expect(shellStripHeight()).toBe("30px")

		layer.remove()

		// Main has not put the row back yet: the overlay still reads the layer's height.
		expect(shellStripHeight()).toBe("30px")

		overlay.change(true, 30)

		expect(shellStripHeight()).toBe("30px")

		overlay.change(true, 25)

		expect(shellStripHeight()).toBe("25px")
	})

	it("is 0 while the overlay is hidden, a layer open or not, and the held strip once it shows again", async () => {
		const overlay = installOverlay()

		fakeBridge("win32")

		const { pushWindowLayer } = await import("@/lib/desktop")

		pushWindowLayer({ background: "black", dark: true })
		overlay.change(false, 0)

		expect(shellStripHeight()).toBe("0px")

		overlay.change(true, 56)

		expect(shellStripHeight()).toBe("30px")
	})

	it("follows the overlay while a shell-chrome screen covers a layer", async () => {
		const overlay = installOverlay()

		fakeBridge("win32")

		const { pushWindowLayer, SHELL_CHROME } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--background", dark: false })
		overlay.change(true, 56)
		pushWindowLayer(SHELL_CHROME)
		overlay.change(true, 25)

		expect(shellStripHeight()).toBe("25px")
	})

	it("re-reads the strip on a zoom change, which moves no geometry", async () => {
		const overlay = installOverlay()
		let listener: ((state: WindowState) => void) | undefined

		Object.defineProperty(window, "desktop", {
			configurable: true,
			value: {
				platform: "win32",
				setTitleBarStyle: vi.fn(),
				setWindowLayerOpen: vi.fn(),
				onWindowState: (callback: (state: WindowState) => void) => {
					listener = callback

					return () => undefined
				}
			}
		})
		await import("@/lib/desktop")

		overlay.height = 15
		listener?.({ maximized: false, fullScreen: false, snapped: false, drawsBorder: false, zoomFactor: 2 })

		expect(shellStripHeight()).toBe("15px")
	})

	it("is left to the stylesheet on macOS and in a browser", async () => {
		installOverlay()
		fakeBridge("darwin")
		await import("@/lib/desktop")

		expect(shellStripHeight()).toBe("")

		vi.resetModules()
		Reflect.deleteProperty(window, "desktop")
		await import("@/lib/desktop")

		expect(shellStripHeight()).toBe("")
	})
})

describe("window zoom", () => {
	function zoomBridge(platform: DesktopPlatform) {
		let listener: ((state: WindowState) => void) | undefined

		Object.defineProperty(window, "desktop", {
			configurable: true,
			value: {
				platform,
				setTitleBarStyle: vi.fn(),
				setWindowLayerOpen: vi.fn(),
				onWindowState: (callback: (state: WindowState) => void) => {
					listener = callback

					return () => undefined
				}
			}
		})

		return (zoomFactor: number) => {
			listener?.({ maximized: false, fullScreen: false, snapped: false, drawsBorder: false, zoomFactor })
		}
	}

	it("hands macOS's insets around the traffic lights the page zoom", async () => {
		const send = zoomBridge("darwin")

		await import("@/lib/desktop")
		send(1.25)

		expect(document.documentElement.style.getPropertyValue("--window-zoom")).toBe("1.25")

		send(Number.NaN)

		expect(document.documentElement.style.getPropertyValue("--window-zoom")).toBe("1.25")
	})

	it("leaves it unset off macOS", async () => {
		const send = zoomBridge("win32")

		await import("@/lib/desktop")
		send(1.25)

		expect(document.documentElement.style.getPropertyValue("--window-zoom")).toBe("")
	})
})
