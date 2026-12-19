// @vitest-environment happy-dom
import { describe, expect, it } from "vitest"
import { kashidaAux } from "../core/text/kashida"
import { paintPage } from "../react/docx/paint/page"
import { FIXTURE_TABLES, fixturePage, paragraph } from "./docxPageFixture"

// كتب كتب كتب: one kashida position a word, before its beh (2, 6, 10).
const KTB = "كتب"
const SOURCE = `${KTB} ${KTB} ${KTB}`
const TATWEEL = "ـ"

describe("docx kashida painting", () => {
	it("draws a fragment's tatweels in spans of their own, the text nodes keeping the source's text", () => {
		// Two tatweels at every position, one more at the first.
		const page = fixturePage({
			sources: [SOURCE],
			lines: [paragraph(96, 0, SOURCE.length, [{ start: 0, end: SOURCE.length, x: 96, width: 200, aux: kashidaAux(2, 1) }])]
		})
		const painted = paintPage(page, { document, tables: FIXTURE_TABLES })
		const span = painted.root.querySelector<HTMLElement>(".fo-docx-run")
		const kashidas = [...(span?.querySelectorAll<HTMLElement>(".fo-docx-kashida") ?? [])]

		expect(kashidas.map(kashida => kashida.textContent)).toEqual([TATWEEL.repeat(3), TATWEEL.repeat(2), TATWEEL.repeat(2)])
		expect(kashidas.every(kashida => kashida.getAttribute("aria-hidden") === "true" && kashida.style.userSelect === "none")).toBe(true)

		// In text order: each word's tatweels before its last letter.
		expect(span?.textContent).toBe(`كت${TATWEEL.repeat(3)}ب كت${TATWEEL.repeat(2)}ب كت${TATWEEL.repeat(2)}ب`)

		const own = [...(span?.childNodes ?? [])]
			.filter(node => node.nodeType === 3)
			.map(node => node.textContent)
			.join("")

		expect(own).toBe(SOURCE)
		expect(painted.texts.map(text => [text.start, text.end])).toEqual([[0, SOURCE.length]])
	})

	it("draws a fragment without tatweels as plain text", () => {
		const page = fixturePage({ sources: [SOURCE], lines: [paragraph(96, 0, SOURCE.length)] })
		const span = paintPage(page, { document, tables: FIXTURE_TABLES }).root.querySelector<HTMLElement>(".fo-docx-run")

		expect(span?.querySelector(".fo-docx-kashida")).toBeNull()
		expect(span?.textContent).toBe(SOURCE)
	})
})
