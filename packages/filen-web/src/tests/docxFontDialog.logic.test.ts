import { describe, expect, it } from "vitest"
import { NO_VALUES, type DocxValuesSnapshot } from "@filen/office/core/docx/edit"
import { fontCommand, fontForm, withFlag } from "@/features/preview/components/docxFontDialog.logic"

const VALUES: DocxValuesSnapshot = {
	...NO_VALUES,
	size: 22,
	vertAlign: "baseline",
	doubleStrike: "off",
	smallCaps: "off",
	allCaps: "off",
	hidden: "off",
	outline: "on",
	shadow: "off",
	emboss: "off",
	imprint: "off",
	underline: "none",
	underlineColor: "auto",
	underlineColorRgb: "auto",
	charSpacing: 0,
	scale: 100,
	kerning: 0,
	position: 0
}

describe("Font dialog", () => {
	it("prefills from the selection and applies nothing unchanged", () => {
		const form = fontForm(VALUES, "off")

		expect(form.flags.outline).toBe(true)
		expect(form.spacing).toBe("normal")
		expect(form.position).toBe("normal")
		expect(form.kerning).toBe(false)
		expect(form.kernFrom).toBe("11")
		expect(fontCommand(form, form)).toBeNull()
	})

	it("applies only what changed, in the editor's units", () => {
		const initial = fontForm(VALUES, "off")
		const form = {
			...withFlag(initial, "hidden", true),
			underline: "wave" as const,
			underlineColor: "FF0000",
			scale: "150",
			spacing: "condensed" as const,
			spacingBy: "1,5",
			position: "raised" as const,
			positionBy: "3",
			kerning: true,
			kernFrom: "12"
		}

		expect(fontCommand(initial, form)).toEqual({
			type: "font.set",
			underline: "wave",
			underlineColor: { kind: "rgb", value: "FF0000" },
			hidden: true,
			scale: 150,
			spacing: -30,
			position: 6,
			kern: 24
		})
	})

	it("applies a theme colour picked for the underline", () => {
		const initial = fontForm({ ...VALUES, underline: "single" }, "off")
		const form = {
			...initial,
			underlineColor: "theme:accent1/tint:153",
			underlineColorPick: { kind: "theme", theme: "accent1", tint: 153 } as const
		}

		expect(fontCommand(initial, form)).toEqual({
			type: "font.set",
			underline: "single",
			underlineColor: { kind: "theme", theme: "accent1", tint: 153 }
		})
	})

	it("prefills a theme underline colour by its swatch key, with the colour it shows, and applies nothing unchanged", () => {
		const initial = fontForm(
			{ ...VALUES, underline: "single", underlineColor: "theme:accent1/shade:128", underlineColorRgb: "1F3864" },
			"off"
		)

		expect(initial.underlineColor).toBe("theme:accent1/shade:128")
		expect(initial.underlineColorRgb).toBe("1F3864")
		expect(fontCommand(initial, initial)).toBeNull()
	})

	it("turns off what an effect excludes, and superscript off with subscript", () => {
		const initial = fontForm(VALUES, "on")
		const embossed = withFlag(initial, "emboss", true)

		expect(embossed.flags.outline).toBe(false)
		expect(fontCommand(initial, embossed)).toEqual({ type: "font.set", emboss: true, outline: false })

		const lowered = withFlag(withFlag(initial, "superscript", true), "subscript", true)

		expect(lowered.flags.superscript).toBe(false)
		expect(fontCommand(initial, lowered)).toEqual({ type: "font.set", vertAlign: "subscript" })
		expect(fontCommand(initial, withFlag(initial, "doubleStrike", true))).toEqual({
			type: "font.set",
			doubleStrike: true,
			strike: false
		})
	})

	it("refuses values out of range and leaves mixed values alone", () => {
		const initial = fontForm({ ...VALUES, scale: "mixed", position: "mixed", underline: "mixed" }, "mixed")

		expect(initial.scale).toBe("")
		expect(initial.position).toBe("")
		expect(initial.underline).toBe("")
		expect(fontCommand(initial, { ...initial, scale: "700" })).toBeNull()
		expect(fontCommand(initial, { ...initial, scale: "abc" })).toBeNull()
		expect(fontCommand(initial, { ...initial, position: "raised", positionBy: "-2" })).toBeNull()
		expect(fontCommand(initial, { ...initial, position: "lowered", positionBy: "2" })).toEqual({ type: "font.set", position: -4 })
	})
})
