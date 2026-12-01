import { describe, expect, it } from "vitest"
import { type } from "arktype"
import {
	drawsOwnBorder,
	initialColors,
	TITLE_BAR_OVERLAY_HEIGHT,
	LAYER_HEADER_HEIGHT,
	layerRowHeight,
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
		expect(trafficLightPosition(true, 1)).toEqual({ x: 10, y: 21 })
		expect(trafficLightPosition(false, 1)).toEqual({ x: 10, y: 8 })
		expect(windowOptions("darwin", colors, "/p.cjs", false, "4.0.0", false, placement).trafficLightPosition).toEqual(
			trafficLightPosition(false, 1)
		)
	})

	it.each([
		[0.8, 15],
		[1.1, 24],
		[1.25, 28],
		[2, 49],
		[3, 77]
	])("centres the lights on the layer's header at %f zoom (y %i)", (zoom, y) => {
		expect(trafficLightPosition(true, zoom)).toEqual({ x: 10, y })
	})

	it("keeps the rail position at any zoom, never goes above the window and survives a broken zoom factor", () => {
		expect(trafficLightPosition(false, 2)).toEqual({ x: 10, y: 8 })
		expect(trafficLightPosition(true, 0.25)).toEqual({ x: 10, y: 0 })
		expect(trafficLightPosition(true, Number.NaN)).toEqual({ x: 10, y: 21 })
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
	const shell = (dark: boolean) => ({ ...initialColors(dark), layerOpen: false })

	it("takes the colours the window and the page use", () => {
		for (const dark of [true, false]) {
			expect(titleBarStyleSchema(shell(dark))).toEqual(shell(dark))
		}

		expect(
			titleBarStyleSchema({ color: "rgb(0, 0, 0)", symbolColor: "rgb(255, 255, 255)", border: "rgb(9, 99, 199)", layerOpen: true })
		).not.toBeInstanceOf(type.errors)
	})

	it.each(["rgb(256, 0, 0)", "rgb(0,0,0)", "rgb(01, 0, 0)", "rgba(0, 0, 0, 0.5)", "#000000", "red", "rgb(0, 0, 0) ", ""])(
		"refuses %j",
		color => {
			expect(titleBarStyleSchema({ ...shell(true), border: color })).toBeInstanceOf(type.errors)
		}
	)

	it.each([56, "true", null, undefined])("refuses the layer flag %j", layerOpen => {
		expect(titleBarStyleSchema({ ...initialColors(true), layerOpen })).toBeInstanceOf(type.errors)
	})
})

describe("layerRowHeight", () => {
	it("matches the 56 px header at 100% zoom", () => {
		expect(LAYER_HEADER_HEIGHT).toBe(56)
		expect(layerRowHeight(1)).toBe(56)
	})

	it.each([
		[1.1, 62],
		[1.25, 70],
		[0.8, 45],
		[0.67, 38],
		[2, 112]
	])("scales with the page zoom (%f -> %i DIP)", (zoom, height) => {
		expect(layerRowHeight(zoom)).toBe(height)
	})

	it("stays within the strip height and Chromium's 500% zoom", () => {
		expect(layerRowHeight(0.25)).toBe(TITLE_BAR_OVERLAY_HEIGHT)
		expect(layerRowHeight(5)).toBe(280)
		expect(layerRowHeight(9)).toBe(280)
	})

	it("falls back to the header height on a broken zoom factor", () => {
		expect(layerRowHeight(Number.NaN)).toBe(56)
	})
})

describe("titleBarOverlayOf", () => {
	it("grows the overlay to an open layer's header at the page zoom and keeps its colours", () => {
		expect(titleBarOverlayOf({ ...colors, layerOpen: true }, 1)).toEqual({
			color: colors.color,
			symbolColor: colors.symbolColor,
			height: 56
		})
		expect(titleBarOverlayOf({ ...colors, layerOpen: true }, 1.5).height).toBe(84)
	})

	it("returns to the strip height once no layer is open, whatever the zoom", () => {
		expect(titleBarOverlayOf({ ...colors, layerOpen: false }, 1).height).toBe(TITLE_BAR_OVERLAY_HEIGHT)
		expect(titleBarOverlayOf({ ...colors, layerOpen: false }, 2).height).toBe(TITLE_BAR_OVERLAY_HEIGHT)
	})
})
