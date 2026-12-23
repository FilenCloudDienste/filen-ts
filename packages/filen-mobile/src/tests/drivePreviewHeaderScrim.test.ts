import { describe, it, expect, vi } from "vitest"

// The module imports react-native-svg for the gradient itself; only the pure rule is under test.
vi.mock("react-native-svg", () => ({
	default: () => null,
	Defs: () => null,
	LinearGradient: () => null,
	Rect: () => null,
	Stop: () => null
}))

vi.mock("react-native", () => ({
	StyleSheet: { absoluteFill: {} }
}))

import {
	drivePreviewHeaderAppearance,
	drivePreviewHeaderNeedsScrim,
	drivePreviewSystemBarStyle
} from "@/components/drivePreview/headerScrim"
import type { PreviewType } from "@/lib/previewType"

describe("drivePreviewHeaderNeedsScrim", () => {
	it("backs the header on the previews that scroll text under it", () => {
		// These extend edge to edge, so their content passes beneath the overlaid header rather than
		// stopping below it — leaving the title to compete with whatever line is behind it.
		expect(drivePreviewHeaderNeedsScrim({ previewType: "text", solidHeader: false })).toBe(true)
		expect(drivePreviewHeaderNeedsScrim({ previewType: "code", solidHeader: false })).toBe(true)
	})

	it("adds nothing where the header is already opaque", () => {
		// pdf/docx/video hide the content outright, so a fade on top would only mute their own header.
		for (const previewType of ["pdf", "docx", "video", "text", "code"]) {
			expect(drivePreviewHeaderNeedsScrim({ previewType, solidHeader: true })).toBe(false)
		}
	})

	it("leaves the media previews alone", () => {
		// An image or an audio player centres one piece of content; nothing runs under the title that a
		// fade would disambiguate, and dimming the top of a photo is a change nobody asked for.
		for (const previewType of ["image", "audio", "svg", "unknown"]) {
			expect(drivePreviewHeaderNeedsScrim({ previewType, solidHeader: false })).toBe(false)
		}
	})

	it("keys off the header being transparent, not off the platform", () => {
		// Android makes text/code solid and iOS does not; the rule reads that decision rather than
		// re-deriving it, so the two cannot drift apart.
		expect(drivePreviewHeaderNeedsScrim({ previewType: "text", solidHeader: true })).toBe(false)
		expect(drivePreviewHeaderNeedsScrim({ previewType: "text", solidHeader: false })).toBe(true)
	})
})

describe("drivePreviewHeaderAppearance", () => {
	const appearance = (platform: "ios" | "android", previewType: PreviewType, needsSniff = false) =>
		drivePreviewHeaderAppearance({ previewType, needsSniff, platform })

	it("draws the title and icons in the foreground color over an iOS text or code page, header still transparent", () => {
		for (const previewType of ["text", "code"] as const) {
			expect(appearance("ios", previewType)).toEqual({
				solidHeader: false,
				needsScrim: true,
				themedTitle: true,
				themedIcons: true
			})
		}
	})

	it("stays white over the black backdrop", () => {
		for (const previewType of ["image", "svg", "rawImage", "audio"] as const) {
			for (const platform of ["ios", "android"] as const) {
				expect(appearance(platform, previewType)).toEqual({
					solidHeader: false,
					needsScrim: false,
					themedTitle: false,
					themedIcons: false
				})
			}
		}

		expect(appearance("ios", "unknown").themedTitle).toBe(false)
	})

	it("stays white on a code page still waiting for its content read, which shows the backdrop", () => {
		expect(appearance("ios", "code", true)).toMatchObject({ themedTitle: false, themedIcons: false })
		// Android's header is opaque meanwhile.
		expect(appearance("android", "code", true)).toMatchObject({ solidHeader: true, themedTitle: true })
	})

	it("keeps Android's icons white on their dark circle under a themed title", () => {
		for (const previewType of ["text", "code", "unknown", "pdf", "docx", "video"] as const) {
			expect(appearance("android", previewType)).toEqual({
				solidHeader: true,
				needsScrim: false,
				themedTitle: true,
				themedIcons: false
			})
		}
	})

	it("themes the icons of iOS's opaque headers", () => {
		for (const previewType of ["pdf", "docx", "video"] as const) {
			expect(appearance("ios", previewType)).toMatchObject({ solidHeader: true, themedTitle: true, themedIcons: true })
		}
	})
})

describe("drivePreviewSystemBarStyle", () => {
	const barStyle = (platform: "ios" | "android", previewType: PreviewType, { needsSniff = false, focused = true, locked = false } = {}) =>
		drivePreviewSystemBarStyle({ previewType, needsSniff, platform, focused, locked })

	it("lights both bars where the black backdrop is behind them", () => {
		for (const previewType of ["image", "svg", "rawImage", "audio"] as const) {
			expect(barStyle("ios", previewType)).toEqual({ statusBar: "light", navigationBar: "light" })
			expect(barStyle("android", previewType)).toEqual({ statusBar: "light", navigationBar: "light" })
		}

		expect(barStyle("ios", "unknown").statusBar).toBe("light")
		expect(barStyle("ios", "code", { needsSniff: true }).statusBar).toBe("light")
	})

	it("lights only the navigation bar under an opaque header over the backdrop", () => {
		expect(barStyle("android", "video")).toEqual({ statusBar: undefined, navigationBar: "light" })
		expect(barStyle("android", "unknown")).toEqual({ statusBar: undefined, navigationBar: "light" })
		expect(barStyle("android", "code", { needsSniff: true })).toEqual({ statusBar: undefined, navigationBar: "light" })
		expect(barStyle("ios", "video").statusBar).toBeUndefined()
	})

	it("leaves the theme's style to the pages that paint the theme's background", () => {
		for (const previewType of ["pdf", "docx", "text", "code"] as const) {
			expect(barStyle("ios", previewType)).toEqual({ statusBar: undefined, navigationBar: undefined })
			expect(barStyle("android", previewType)).toEqual({ statusBar: undefined, navigationBar: undefined })
		}
	})

	it("hands Android's bars back while an opaque screen covers the preview; iOS sheets leave it visible", () => {
		expect(barStyle("android", "image", { focused: false })).toEqual({ statusBar: undefined, navigationBar: undefined })
		expect(barStyle("ios", "image", { focused: false }).statusBar).toBe("light")
	})
	it("hands both platforms' bars back while the app lock covers the preview in the theme's background", () => {
		for (const previewType of ["image", "audio", "video"] as const) {
			for (const platform of ["ios", "android"] as const) {
				expect(barStyle(platform, previewType, { locked: true })).toEqual({ statusBar: undefined, navigationBar: undefined })
			}
		}
	})
})
