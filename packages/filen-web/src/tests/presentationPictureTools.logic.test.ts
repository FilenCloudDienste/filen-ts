import { describe, expect, it } from "vitest"
import type { PresentationSwatch } from "@/features/presentation/components/design/design.logic"
import {
	PICTURE_STYLES,
	RECOLOR_MODES,
	accentRecolors,
	pictureStyleProps,
	recolored,
	recolorOf
} from "@/features/presentation/components/ribbon/picture.logic"

// The Picture tab's Color, Picture Styles and their limits in an ODP deck.

const mode = (id: string) => {
	const found = RECOLOR_MODES.find(recolor => recolor.id === id)

	if (found === undefined) throw new Error(id)

	return found
}

describe("picture Color", () => {
	it("replaces the colour mode and keeps brightness, contrast and transparency", () => {
		const current = { brightness: 10_000, contrast: -5_000, alpha: 20_000, grayscale: true }

		expect(recolored(current, mode("bw50"))).toEqual({ brightness: 10_000, contrast: -5_000, alpha: 20_000, biLevel: 50_000 })
		expect(recolored(current, mode("none"))).toEqual({ brightness: 10_000, contrast: -5_000, alpha: 20_000 })
		expect(recolored(undefined, mode("none"))).toBeUndefined()
	})

	it("sets Washout's brightness and contrast, and takes them off with the next pick", () => {
		const washed = recolored({ alpha: 5_000 }, mode("washout"))

		expect(washed).toEqual({ alpha: 5_000, brightness: 70_000, contrast: -70_000 })
		expect(recolored(washed, mode("grayscale"))).toEqual({ alpha: 5_000, grayscale: true })
		expect(recolorOf(washed, RECOLOR_MODES)).toBe("washout")
	})

	it("offers an ODP deck only the modes ODF holds", () => {
		expect(RECOLOR_MODES.filter(recolor => recolor.odp).map(recolor => recolor.id)).toEqual(["none", "grayscale", "washout", "bw50"])
	})

	it("makes a dark and a light duotone of each accent, as theme colours", () => {
		const accent: PresentationSwatch = {
			key: "theme:accent1",
			rgb: "4472C4",
			label: { name: "previewOfficeColorAccent1" },
			model: { kind: "scheme", slot: "accent1" }
		} as PresentationSwatch
		const [dark, light] = accentRecolors([accent])

		expect(dark?.adjust.duotone?.[0]).toMatchObject({
			kind: "scheme",
			slot: "accent1",
			mods: [{ name: "shade", value: 45_000 }, { name: "satMod" }]
		})
		expect(light?.adjust.duotone?.[0]).toEqual({ kind: "preset", name: "black" })
		expect(recolorOf(recolored(undefined, light ?? mode("none")), [dark ?? mode("none"), light ?? mode("none")])).toBe(light?.id)
	})
})

describe("picture styles", () => {
	it("puts a pptx picture back in its box with a box-shaped style, and gives an ODP frame no outline", () => {
		const simple = PICTURE_STYLES.find(style => style.id === "simpleWhite")

		if (simple === undefined) throw new Error("no style")

		expect(pictureStyleProps(simple, false).geometry).toEqual({ kind: "preset", preset: "rect", guides: [] })
		expect(pictureStyleProps(simple, true).geometry).toBeUndefined()
		expect(PICTURE_STYLES.filter(style => style.odp).every(style => style.props.geometry === undefined)).toBe(true)
	})
})
