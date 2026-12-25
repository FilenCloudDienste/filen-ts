// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { paintPage } from "../react/docx/paint/page"
import { uprightPage } from "./fixtures/presentation/uprightPage"

describe("page painter: upright clusters of sideways text", () => {
	it("turns an upright span back about its cell's centre, and leaves a plain span unturned", () => {
		const text = uprightPage()
		const painted = paintPage(text.page, {
			document,
			tables: {
				styles: text.styles,
				decorations: text.decorations,
				links: text.links
			}
		})
		const [upright, plain] = painted.texts.map(item => item.element.getAttribute("style") ?? "")

		// Half the 9 px advance across, half the 24 px line box (ascent 18 + descent 6) down.
		expect(upright).toContain("transform: rotate(-90deg)")
		expect(upright).toContain("transform-origin: 4.5px 12px")
		expect(plain).not.toContain("rotate")
	})
	it("scales an upright cluster from its cell's left edge, so it stays centred on the line", () => {
		const text = uprightPage()
		const scaleX = 2
		const width = text.page.fragmentFloats[1] ?? 0
		const painted = paintPage(text.page, {
			document,
			tables: { styles: text.styles.map(style => ({ ...style, scaleX })), decorations: text.decorations, links: text.links }
		})
		const style = painted.texts[0]?.element.getAttribute("style") ?? ""
		const [, before, scale, after] =
			/rotate\(-90deg\) translateX\((-?[\d.]+)px\) scaleX\(([\d.]+)\) translateX\((-?[\d.]+)px\)/.exec(style) ?? []
		const origin = Number(/transform-origin: ([\d.]+)px/.exec(style)?.[1])
		// How far from the origin (the cell's centre) the turn finds the centre of the glyph, whose box is unscaled.
		const centre = (Number(after) + width / scaleX / 2 - origin) * Number(scale) + Number(before)

		expect(origin).toBe(width / 2)
		expect(centre).toBeCloseTo(0)
	})
})
