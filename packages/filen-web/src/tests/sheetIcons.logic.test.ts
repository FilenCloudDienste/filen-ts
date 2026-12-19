// @vitest-environment jsdom
import { describe, expect, it } from "vitest"
import { iconLabel, iconSvg, matchingIcons } from "@/features/spreadsheet/objects/icons.logic"

describe("insert icons", () => {
	it("names icons in words and finds them by every word of a search", () => {
		expect(iconLabel("ArrowBigDown")).toBe("Arrow big down")
		expect(iconLabel("Clock3")).toBe("Clock 3")
		expect(matchingIcons(["ArrowBigDown", "ArrowUp", "House"], "arrow down")).toEqual(["ArrowBigDown"])
		expect(matchingIcons(["ArrowUp", "House"], "  ")).toEqual(["ArrowUp", "House"])
	})

	it("writes a drawn icon as a standalone black SVG", () => {
		const host = document.createElement("div")

		host.innerHTML =
			'<svg class="size-6" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14"/></svg>'

		const drawn = host.querySelector("svg")

		if (drawn === null) throw new Error("no svg")

		const svg = iconSvg(drawn)

		expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"')
		expect(svg).toContain('stroke="#000000"')
		expect(svg).toContain('width="96"')
		expect(svg).not.toContain("class=")
		expect(svg).not.toContain("currentColor")
	})
})
