import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"

const CSS = readFileSync("src/index.css", "utf8")
const QUILL = readFileSync("node_modules/quill/dist/quill.snow.css", "utf8")

// The rules (selectors, declarations) of a sheet whose selectors end in `target`.
function rulesFor(css: string, target: string): { selector: string; body: string }[] {
	return [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].flatMap(([, selectors = "", body = ""]) =>
		selectors
			.replace(/\/\*[\s\S]*?\*\//gu, "")
			.split(",")
			.map(selector => selector.trim())
			.filter(selector => selector.endsWith(` ${target}`) && selector.includes(".ql-editor"))
			.map(selector => ({ selector, body }))
	)
}

function classes(selector: string): number {
	return selector.match(/\.[\w-]+/gu)?.length ?? 0
}

// Quill's sheet loads after the app's, so an override of equal specificity loses to it.
describe("the rich note editor's theme", () => {
	it.each([
		["code", "background-color: var(--muted)", "background-color"],
		["blockquote", "border-left: 2px solid var(--border)", "border-left"]
	])("outranks Quill's own %s rule", (target, declaration, property) => {
		const app = rulesFor(CSS, target).filter(rule => rule.selector.startsWith(".notes-rich-editor") && rule.body.includes(declaration))
		const quill = rulesFor(QUILL, target).filter(rule => rule.body.includes(property))

		expect(app).toHaveLength(1)
		expect(quill.length).toBeGreaterThan(0)

		for (const rule of quill) {
			expect(classes(app[0]?.selector ?? "")).toBeGreaterThan(classes(rule.selector))
		}
	})
})
