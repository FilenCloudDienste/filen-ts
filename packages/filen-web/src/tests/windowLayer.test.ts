// @vitest-environment jsdom

import type { DesktopBridge, DesktopPlatform } from "@filen/shared/desktop"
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
	const setTitleBarColors = vi.fn<DesktopBridge["setTitleBarColors"]>()
	const setWindowLayerOpen = vi.fn<DesktopBridge["setWindowLayerOpen"]>()

	Object.defineProperty(window, "desktop", {
		configurable: true,
		value: { platform, setTitleBarColors, setWindowLayerOpen, onWindowState: () => () => undefined }
	})

	return { setTitleBarColors, setWindowLayerOpen }
}

function lastColors(setTitleBarColors: ReturnType<typeof fakeBridge>["setTitleBarColors"]) {
	return setTitleBarColors.mock.calls.at(-1)?.[0]
}

beforeEach(() => {
	const style = document.createElement("style")

	style.id = "tokens"
	style.textContent = TOKENS
	document.head.append(style)
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation((() => fakeContext()) as never)
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.resetModules()
	Reflect.deleteProperty(window, "desktop")
	document.getElementById("tokens")?.remove()
	document.documentElement.classList.remove("dark")
})

describe("window layers", () => {
	it("sends the layer's colours on Windows and the shell's again when it closes", async () => {
		const { setTitleBarColors } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })

		expect(lastColors(setTitleBarColors)).toEqual({
			color: rgb("light-background"),
			symbolColor: rgb("light-muted"),
			border: rgb("light-border"),
			layerHeight: 56
		})

		layer.remove()

		expect(lastColors(setTitleBarColors)).toMatchObject({ color: rgb("light-canvas"), layerHeight: null })
	})

	it("resolves a dark surface in dark tokens under a light theme", async () => {
		const { setTitleBarColors } = fakeBridge("linux")
		const { pushWindowLayer } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--canvas", dark: true })

		expect(lastColors(setTitleBarColors)).toEqual({
			color: rgb("dark-canvas"),
			symbolColor: rgb("dark-muted"),
			border: rgb("dark-border"),
			layerHeight: 56
		})
		expect(document.body.querySelector(".dark")).toBeNull()
	})

	it("re-sends only when the resolved colours change", async () => {
		const { setTitleBarColors } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const layer = pushWindowLayer({ background: "--background", dark: false })
		const calls = setTitleBarColors.mock.calls.length

		layer.update({ background: "--background", dark: false })

		expect(setTitleBarColors).toHaveBeenCalledTimes(calls)
	})

	it("grows the controls overlay to the layer's header on open and update, and back to the strip on close", async () => {
		const { setTitleBarColors } = fakeBridge("linux")
		const { pushWindowLayer, syncTitleBarColors } = await import("@/lib/desktop")

		syncTitleBarColors()

		expect(lastColors(setTitleBarColors)?.layerHeight).toBeNull()

		const layer = pushWindowLayer({ background: "--background", dark: false })

		expect(lastColors(setTitleBarColors)?.layerHeight).toBe(56)

		layer.update({ background: "--background", dark: false, headerHeight: 64 })

		expect(lastColors(setTitleBarColors)).toMatchObject({ color: rgb("light-background"), layerHeight: 64 })

		const lower = pushWindowLayer({ background: "black", dark: true, headerHeight: 40 })

		expect(lastColors(setTitleBarColors)?.layerHeight).toBe(40)

		lower.remove()

		expect(lastColors(setTitleBarColors)?.layerHeight).toBe(64)

		layer.remove()

		expect(lastColors(setTitleBarColors)?.layerHeight).toBeNull()
	})

	it("a theme sync while a layer is open resolves the top layer", async () => {
		const { setTitleBarColors } = fakeBridge("win32")
		const { pushWindowLayer, syncTitleBarColors } = await import("@/lib/desktop")

		pushWindowLayer({ background: "--background", dark: false })
		document.documentElement.classList.add("dark")
		syncTitleBarColors()

		expect(lastColors(setTitleBarColors)?.color).toBe(rgb("dark-background"))
	})

	it("removing a lower layer keeps the top layer's chrome", async () => {
		const { setTitleBarColors } = fakeBridge("win32")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const a = pushWindowLayer({ background: "--background", dark: false })
		const b = pushWindowLayer({ background: "black", dark: true })

		a.remove()

		expect(lastColors(setTitleBarColors)?.color).toBe("rgb(0, 0, 0)")

		b.remove()

		expect(lastColors(setTitleBarColors)?.color).toBe(rgb("light-canvas"))

		const calls = setTitleBarColors.mock.calls.length

		b.remove()

		expect(setTitleBarColors).toHaveBeenCalledTimes(calls)
	})

	it("on macOS sends open on the first layer and closed after the last, never colours", async () => {
		const { setTitleBarColors, setWindowLayerOpen } = fakeBridge("darwin")
		const { pushWindowLayer } = await import("@/lib/desktop")
		const a = pushWindowLayer({ background: "--background", dark: false })
		const b = pushWindowLayer({ background: "black", dark: true })

		a.remove()
		b.remove()

		expect(setWindowLayerOpen.mock.calls).toEqual([[false], [true], [false]])
		expect(setTitleBarColors).not.toHaveBeenCalled()
	})

	it("tells main no layer is open when the module loads on macOS", async () => {
		const { setWindowLayerOpen } = fakeBridge("darwin")

		await import("@/lib/desktop")

		expect(setWindowLayerOpen.mock.calls).toEqual([[false]])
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
