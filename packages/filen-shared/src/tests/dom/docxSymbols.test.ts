// @vitest-environment happy-dom

import { afterEach, describe, expect, it } from "vitest"
import { showDocxSymbols } from "@filen/shared/dom/docxSymbols"

// The markup docx-preview writes (styleToString for a list level's marker, renderRun and renderSymbol for text).
function marker(content: string, declarations: string): string {
	return `p.docx-num-1-0:before {\r\n  content: ${content};\r\n  counter-increment: docx-num-1-0;\r\n${declarations}}\r\n`
}

function show(css: string, html = ""): HTMLElement {
	const root = document.createElement("div")

	root.innerHTML = `<style></style>${html}`
	document.body.replaceChildren(root)

	const style = root.querySelector("style")

	if (style !== null) style.textContent = css

	showDocxSymbols(root)

	return root
}

function shownMarker(css: string): { content: string | undefined; family: string | undefined; color: string | undefined } {
	const rules = Array.from(show(css).querySelector("style")?.sheet?.cssRules ?? [])
	const rule = rules.find((candidate): candidate is CSSStyleRule => "selectorText" in candidate)

	return {
		content: rule?.style.getPropertyValue("content"),
		family: rule?.style.getPropertyValue("font-family"),
		color: rule?.style.getPropertyValue("color")
	}
}

function shownSpan(html: string): { text: string | undefined; family: string | undefined } {
	const span = show("", html).querySelector("span")

	return { text: span?.textContent, family: span?.style.fontFamily }
}

afterEach(() => {
	document.body.replaceChildren()
})

describe("showDocxSymbols, list markers", () => {
	it("shows a symbol font's bullet as the character it draws, in the text's font", () => {
		expect(shownMarker(marker('"\uf0b7\\9"', "  font-family: Symbol;\r\n  color: red;\r\n"))).toEqual({
			content: '"\u2022\\9"',
			family: "",
			color: "red"
		})
	})

	it.each([
		["'Wingdings'", "\uf0d8", "\u27a2"],
		["'Wingdings 2'", "\uf050", "\u2713"],
		["'Wingdings 3'", "\uf07d", "\u25b8"],
		["Webdings", "\uf061", "\u2714\ufe0e"],
		// Some writers store the font's own codes instead.
		["Symbol", "\u00b7", "\u2022"],
		["Wingdings", "\u00a7", "\u25aa\ufe0e"]
	])("maps by the font of the rule: %s", (family, code, shown) => {
		expect(shownMarker(marker(`"${code}\\9"`, `  font-family: ${family};\r\n`)).content).toBe(`"${shown}\\9"`)
	})

	it("keeps the other families the rule names", () => {
		expect(shownMarker(marker('"\uf0b7"', "  font-family: Symbol, 'MS Gothic';\r\n")).family).toContain("MS Gothic")
		expect(shownMarker(marker('"\uf0b7"', "  font-family: Symbol, 'MS Gothic';\r\n")).family).not.toContain("Symbol")
	})

	it("changes nothing in another font, or without one", () => {
		expect(shownMarker(marker('"\uf0b7\\9"', "  font-family: 'My Icons';\r\n")).content).toBe('"\uf0b7\\9"')
		expect(shownMarker(marker('"\uf0b7\\9"', "")).content).toBe('"\uf0b7\\9"')
		expect(shownMarker(marker('"o\\9"', "  font-family: 'Courier New';\r\n"))).toMatchObject({ content: '"o\\9"' })
	})

	it("rewrites only inside the strings, and no escape, space or quote of them", () => {
		const content = '"\\"\\41 \\a0 \u00a0\uf0b7\\\\" counter(docx-num-\uf0b7-0, decimal) "\uf0b7"'

		expect(shownMarker(marker(content, "  font-family: Symbol;\r\n")).content).toBe(
			'"\\"\\41 \\a0 \u00a0\u2022\\\\" counter(docx-num-\uf0b7-0, decimal) "\u2022"'
		)
	})

	it("leaves a font the document embeds to draw its own characters", () => {
		const face = "@font-face {\r\n  font-family: Wingdings;\r\n  src: url(data:font/ttf;base64,AAAA);\r\n}\r\n"

		expect(shownMarker(face + marker('"\uf0d8"', "  font-family: Wingdings;\r\n"))).toMatchObject({
			content: '"\uf0d8"',
			family: "Wingdings"
		})
	})
})

describe("showDocxSymbols, text", () => {
	it("shows a symbol character and the text of a symbol-font run", () => {
		expect(shownSpan('<span style="font-family: Wingdings">\uf0fc</span>')).toEqual({ text: "\u2713", family: "" })
		expect(shownSpan("<span style=\"font-family: 'Wingdings 2'\"><sup>\uf052</sup></span>")).toEqual({
			text: "\u2611\ufe0e",
			family: ""
		})
		expect(shownSpan('<span style="font-family: Symbol">a\u00a0\uf0b3 5</span>')).toEqual({ text: "\u03b1\u00a0\u2265 5", family: "" })
	})

	it("leaves text of other fonts, and a run's other children, alone", () => {
		expect(shownSpan("<span style=\"font-family: 'Segoe UI Symbol'\">\uf0fc</span>").text).toBe("\uf0fc")
		expect(shownSpan('<span style="color: red">\uf0fc</span>').text).toBe("\uf0fc")
		expect(shownSpan('<span style="font-family: Symbol"><svg><p>text box</p></svg></span>').text).toBe("text box")
	})
})
