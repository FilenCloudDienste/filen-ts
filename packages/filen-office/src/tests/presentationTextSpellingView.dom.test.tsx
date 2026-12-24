// @vitest-environment happy-dom
import { act } from "react"
import { TextSelection } from "prosemirror-state"
import { afterEach, describe, expect, it } from "vitest"
import type { SpellingChecker } from "../core/spelling/checker"
import { textSpellingMenu } from "../react/presentation/edit/text/spelling"
import { fakeSession, flushAll, mountEditor, seedOf } from "./presentationTextEditorFixtures.dom"

// The slide and notes text editor checks spelling with the app's checker: misspelt words are drawn with a wave over
// the painted text, and a context menu opened on one finds it with its actions.

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

const WORDS = new Set(["hello", "world"])

function checker(): SpellingChecker & { opened: number } {
	const verdicts = new Map<string, boolean>()

	return {
		opened: 0,
		open() {
			this.opened++

			return () => {
				this.opened--
			}
		},
		dictionaryFor: language => (language.startsWith("en") ? "en" : undefined),
		known: (_dictionary, word) => verdicts.get(word),
		check: (_dictionary, words) => {
			for (const word of words) verdicts.set(word, WORDS.has(word.toLowerCase()))

			return Promise.resolve()
		},
		suggest: () => Promise.resolve(["world"]),
		addToDictionary: () => Promise.resolve(),
		subscribe: () => () => undefined
	}
}

async function settle(): Promise<void> {
	for (let i = 0; i < 4; i++) await flushAll()
}

describe("PresentationTextEditor spelling", () => {
	afterEach(() => {
		document.body.replaceChildren()
	})

	it("marks misspelt words and offers their corrections in a context menu", async () => {
		const host = document.createElement("div")

		document.body.append(host)

		const spelling = checker()
		const session = { ...fakeSession([], []), textSeed: () => Promise.resolve(seedOf("Hello wrold")) }
		const { root, editing } = await mountEditor(host, {
			session,
			spelling: { checker: spelling, options: { defaultLanguage: "en-US" } }
		})

		await settle()

		const controller = editing.active

		expect(controller?.spelling?.marks().map(mark => mark.from)).toEqual([7])
		expect(spelling.opened).toBe(1)

		const wave = host.querySelector("svg path")

		expect(wave?.getAttribute("d")).toMatch(/^M[\d.]+ [\d.]+q/)

		const box = host.querySelector<HTMLElement>(".fo-text-edit-box")
		// Past the line's end: the caret lands at the end of the misspelt word.
		const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 2000, clientY: 55 })

		act(() => {
			box?.dispatchEvent(event)
		})

		const menu = textSpellingMenu(controller, event)

		expect(menu?.issue.word).toBe("wrold")
		expect(textSpellingMenu(controller, new MouseEvent("contextmenu"))).toBeUndefined()
		expect(await menu?.suggestions()).toEqual(["world"])

		act(() => {
			menu?.replace("world")
		})

		expect(controller?.state.doc.textContent).toBe("Hello world")

		act(() => {
			root.unmount()
		})

		expect(spelling.opened).toBe(0)
		expect(controller?.spelling).toBeUndefined()
	})

	it("draws the selection's highlight in the marks layer, apart from the spelling's", async () => {
		const host = document.createElement("div")

		document.body.append(host)

		const session = { ...fakeSession([], []), textSeed: () => Promise.resolve(seedOf("Hello wrold")) }
		const { root, editing } = await mountEditor(host, {
			session,
			spelling: { checker: checker(), options: { defaultLanguage: "en-US" } }
		})

		await settle()

		const controller = editing.active

		if (controller === undefined) throw new Error("no open body")

		act(() => {
			controller.dispatch(controller.state.tr.setSelection(TextSelection.create(controller.state.doc, 1, 6)))
		})
		await settle()

		const layer = host.querySelector(".fo-text-edit-box > .fo-text-marks")
		const marks = [...(layer?.children ?? [])]

		expect(marks.length).toBeGreaterThan(0)
		expect(marks.every(mark => mark instanceof HTMLElement && mark.style.background !== "")).toBe(true)
		expect(layer?.querySelector("svg")).toBeNull()

		act(() => {
			root.unmount()
		})
	})

	it("checks nothing without a checker", async () => {
		const host = document.createElement("div")

		document.body.append(host)

		const session = { ...fakeSession([], []), textSeed: () => Promise.resolve(seedOf("Hello wrold")) }
		const { root, editing } = await mountEditor(host, { session })

		await settle()

		expect(editing.active?.spelling).toBeUndefined()
		expect(host.querySelector("svg path")).toBeNull()

		act(() => {
			root.unmount()
		})
	})
})
