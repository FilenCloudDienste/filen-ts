import { describe, expect, it } from "vitest"
import { type } from "arktype"
import {
	drawsOwnBorder,
	initialColors,
	TITLE_BAR_OVERLAY_HEIGHT,
	titleBarOverlayOf,
	titleBarStyleSchema,
	trafficLightPosition,
	windowOptions
} from "../main/window.ts"

const colors = initialColors(true)
const placement = { width: 1280, height: 800, maximized: false }

describe("windowOptions", () => {
	it("keeps native traffic lights on macOS and draws no overlay", () => {
		const options = windowOptions("darwin", colors, "/p.cjs", false, "4.0.0", false, placement)

		expect(options.titleBarStyle).toBe("hidden")
		expect(options.trafficLightPosition).toEqual({ x: 10, y: 8 })
		expect(options.titleBarOverlay).toBeUndefined()
	})

	it.each(["win32", "linux"] as const)("uses the themed controls overlay on %s", platform => {
		const options = windowOptions(platform, colors, "/p.cjs", false, "4.0.0", false, placement)

		expect(options.titleBarOverlay).toEqual({ color: colors.color, symbolColor: colors.symbolColor, height: TITLE_BAR_OVERLAY_HEIGHT })
		expect(options.trafficLightPosition).toBeUndefined()
	})

	it("draws a 30 px controls strip on Windows and Linux", () => {
		expect(TITLE_BAR_OVERLAY_HEIGHT).toBe(30)
	})

	it("opens at the saved bounds", () => {
		expect(
			windowOptions("win32", colors, "/p.cjs", false, "4.0.0", false, { x: 50, y: 60, width: 1000, height: 700, maximized: true })
		).toMatchObject({ x: 50, y: 60, width: 1000, height: 700, minWidth: 800, minHeight: 560 })
	})

	it("leaves the position to the OS when the placement has none (centred)", () => {
		const options = windowOptions("linux", colors, "/p.cjs", false, "4.0.0", false, placement)

		expect("x" in options).toBe(false)
		expect("y" in options).toBe(false)
	})

	it("always sandboxes the renderer", () => {
		expect(windowOptions("linux", colors, "/p.cjs", true, "4.0.0", false, placement).webPreferences).toMatchObject({
			sandbox: true,
			contextIsolation: true,
			nodeIntegration: false
		})
	})
})

describe("trafficLightPosition", () => {
	it("centres the lights on a layer's 56 px header and restores them", () => {
		expect(trafficLightPosition(true)).toEqual({ x: 10, y: 21 })
		expect(trafficLightPosition(false)).toEqual({ x: 10, y: 8 })
		expect(windowOptions("darwin", colors, "/p.cjs", false, "4.0.0", false, placement).trafficLightPosition).toEqual(
			trafficLightPosition(false)
		)
	})
})

describe("windowOptions version", () => {
	it("hands the app version to the preload", () => {
		expect(windowOptions("darwin", colors, "/p.cjs", false, "4.0.0", false, placement).webPreferences?.additionalArguments).toEqual([
			"--filen-app-version=4.0.0"
		])
	})

	it("tells the preload when Filen in Finder is supported", () => {
		expect(windowOptions("darwin", colors, "/p.cjs", false, "4.0.0", true, placement).webPreferences?.additionalArguments).toEqual([
			"--filen-app-version=4.0.0",
			"--filen-file-provider"
		])
	})
})

describe("drawsOwnBorder", () => {
	it.each([
		["win32", "10.0.19045", true],
		["win32", "10.0.22000", false],
		["win32", "10.0.26100", false],
		["darwin", "15.0.0", false],
		["linux", "6.8.0", false]
	] as const)("%s %s → %s", (platform, version, expected) => {
		expect(drawsOwnBorder(platform, version)).toBe(expected)
	})
})

describe("windowOptions accent colour", () => {
	it("tints the Windows 11 border only on Windows", () => {
		expect(windowOptions("win32", colors, "/p.cjs", false, "4.0.0", false, placement).accentColor).toBe(colors.border)
		expect(windowOptions("linux", colors, "/p.cjs", false, "4.0.0", false, placement).accentColor).toBeUndefined()
	})
})

describe("titleBarStyleSchema", () => {
	const shell = (dark: boolean) => ({ ...initialColors(dark), layerHeight: null })

	it("takes the colours the window and the page use", () => {
		for (const dark of [true, false]) {
			expect(titleBarStyleSchema(shell(dark))).toEqual(shell(dark))
		}

		expect(
			titleBarStyleSchema({ color: "rgb(0, 0, 0)", symbolColor: "rgb(255, 255, 255)", border: "rgb(9, 99, 199)", layerHeight: 56 })
		).not.toBeInstanceOf(type.errors)
	})

	it.each(["rgb(256, 0, 0)", "rgb(0,0,0)", "rgb(01, 0, 0)", "rgba(0, 0, 0, 0.5)", "#000000", "red", "rgb(0, 0, 0) ", ""])(
		"refuses %j",
		color => {
			expect(titleBarStyleSchema({ ...shell(true), border: color })).toBeInstanceOf(type.errors)
		}
	)

	it.each([29, 121, 56.5, -1, "56", undefined])("refuses the layer height %j", layerHeight => {
		expect(titleBarStyleSchema({ ...initialColors(true), layerHeight })).toBeInstanceOf(type.errors)
	})
})

describe("titleBarOverlayOf", () => {
	it("grows the overlay to an open layer's header and keeps its colours", () => {
		expect(titleBarOverlayOf({ ...colors, layerHeight: 56 })).toEqual({
			color: colors.color,
			symbolColor: colors.symbolColor,
			height: 56
		})
	})

	it("returns to the strip height once no layer is open", () => {
		expect(titleBarOverlayOf({ ...colors, layerHeight: null }).height).toBe(TITLE_BAR_OVERLAY_HEIGHT)
	})
})
