import { describe, expect, it } from "vitest"
import { glyphForShortcode, parseShortcodeToken } from "@filen/shared/emojis/standard"

describe("parseShortcodeToken", () => {
	it("splits the skin tone off a toned token", () => {
		expect(parseShortcodeToken(":joy:")).toEqual({ shortcode: "joy", tone: 0 })
		expect(parseShortcodeToken(":thumbsup::skin-tone-2:")).toEqual({ shortcode: "thumbsup", tone: 1 })
		expect(parseShortcodeToken(":+1::skin-tone-6:")).toEqual({ shortcode: "+1", tone: 5 })
	})

	it("reads the default and an unknown skin tone as none", () => {
		expect(parseShortcodeToken(":wave::skin-tone-1:")).toEqual({ shortcode: "wave", tone: 0 })
		expect(parseShortcodeToken(":wave::skin-tone-9:")).toEqual({ shortcode: "wave", tone: 0 })
	})
})

describe("glyphForShortcode", () => {
	it("resolves shortcodes of every group, the last one and aliases included", () => {
		expect(glyphForShortcode("joy", 0)).toBe("\u{1f602}")
		expect(glyphForShortcode("heart", 0)).toBe("\u2764\ufe0f")
		expect(glyphForShortcode("flag-de", 0)).toBe("\u{1f1e9}\u{1f1ea}")
		expect(glyphForShortcode("+1", 0)).toBe(glyphForShortcode("thumbsup", 0))
	})

	it("applies a skin tone only to an emoji that takes one", () => {
		expect(glyphForShortcode("thumbsup", 1)).toBe("\u{1f44d}\u{1f3fb}")
		expect(glyphForShortcode("joy", 5)).toBe("\u{1f602}")
	})

	it("knows no other id", () => {
		expect(glyphForShortcode("definitely_not_a_real_emoji", 0)).toBeUndefined()
		expect(glyphForShortcode("constructor", 0)).toBeUndefined()
		expect(glyphForShortcode("", 0)).toBeUndefined()
	})
})
