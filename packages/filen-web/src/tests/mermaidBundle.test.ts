import { readdirSync, readFileSync } from "node:fs"
import { join, relative } from "node:path"
import { describe, expect, it } from "vitest"

// Mermaid runs only in the diagram frame: the frame's script is the one module that imports it by value (it is built on
// its own, vite/mermaid-frame-plugin.ts), so the page's bundle never holds it. Everything else takes its types only.

const WEB_SRC = join(import.meta.dirname, "..")
const FRAME_ENTRY = "mermaidFrame/entry.ts"
const VALUE_IMPORT =
	/^\s*(?:import|export)\s+(?!type\b)(?:(?!\bfrom\s+["'])[\s\S])*?\bfrom\s+["']mermaid(?:\/[^"']*)?["']|import\(\s*["']mermaid(?:\/[^"']*)?["']/m

describe("mermaid stays out of the page bundle", { timeout: 60_000 }, () => {
	it("is imported by value from the frame's script alone", () => {
		const importers = readdirSync(WEB_SRC, { recursive: true, encoding: "utf8" })
			.filter(path => /\.tsx?$/.test(path) && !/(^|\/)tests\//.test(path))
			.filter(path => VALUE_IMPORT.test(readFileSync(join(WEB_SRC, path), "utf8")))
			.map(path => relative(WEB_SRC, join(WEB_SRC, path)))

		expect(importers).toEqual([FRAME_ENTRY])
	})
})

describe("the diagram frame's script", { timeout: 60_000 }, () => {
	// One character above U+00FF makes the engine keep the whole script's source at two bytes a character.
	it("is built with no character above U+00FF", async () => {
		const { buildMermaidFrameScript } = await import("../../vite/mermaid-frame-plugin")

		expect((await buildMermaidFrameScript()).match(/[\u0100-\uffff]/g)?.length ?? 0).toBe(0)
	})
})

describe("latin1Problem", () => {
	it("names the script and the text around the first character above U+00FF", async () => {
		const { latin1Problem } = await import("../../vite/shared")

		expect(latin1Problem("a.js", "const a = '\u00e9\u00ff'")).toBeNull()
		expect(latin1Problem("a.js", "const a = String.raw`\u2713`")).toBe(
			'a.js holds a character above U+00FF near "const a = String.raw`\u2713`"; write it as a \\u escape'
		)
	})
})
