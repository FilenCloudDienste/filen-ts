import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

// The ink over the show's slide on its black, white and end screens, on the stage and in the presenter's copy of it.
const css = readFileSync(join(import.meta.dirname, "..", "css", "presentation.css"), "utf8")

describe("show ink on a blank screen", () => {
	it.each([".fo-show-stage", "[data-fo-show-mirror]"])("hides the ink, the laser dot's own visibility too, under %s", root => {
		const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].find(([, selector]) => selector?.includes(".fo-ink-layer"))
		const selectors = rule?.[1]?.replaceAll(/\s+/gu, " ") ?? ""

		expect(selectors).toContain(`${root}:not([data-fo-screen="slide"])`)
		expect(selectors).toContain(".fo-ink-layer *")
		expect(rule?.[2]).toMatch(/visibility: hidden !important;/u)
		// The tools and the start button beside it stay.
		expect(css).not.toMatch(/:not\(\[data-fo-screen="slide"\]\) \.fo-show-overlay/u)
	})
})
