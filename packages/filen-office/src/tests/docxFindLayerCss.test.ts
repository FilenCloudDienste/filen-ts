import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, expect, it } from "vitest"

const css = readFileSync(join(import.meta.dirname, "..", "css", "docx.css"), "utf8").replace(/\/\*[\s\S]*?\*\//gu, "")

function rule(selector: string): string {
	return new RegExp(`(?:^|\\n)${selector.replace(/[.]/gu, "\\.")} \\{([^}]*)\\}`, "u").exec(css)?.[1] ?? ""
}

describe("DOCX find boxes (no CSS Custom Highlight API)", () => {
	// The layer's z-index makes it a stacking context: a blend on the boxes inside never reaches the text.
	it("blends the layer with the text under it, not the boxes inside it", () => {
		expect(rule(".fo-docx-find-layer")).toContain("z-index: 2147483647")
		expect(rule(".fo-docx-find-layer")).toContain("mix-blend-mode: multiply")
		expect(rule(".fo-docx-find")).toContain("background:")
		expect(rule(".fo-docx-find")).not.toContain("mix-blend-mode")
	})
})
