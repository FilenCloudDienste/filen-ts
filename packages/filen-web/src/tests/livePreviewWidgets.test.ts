// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { fireEvent } from "@testing-library/react"
import { EditorState } from "@codemirror/state"
import { EditorView } from "@codemirror/view"
import { ensureSyntaxTree } from "@codemirror/language"
import { codeLanguageSupport } from "@filen/office/dom/code"
import { livePreview } from "@/features/preview/lib/livePreview/livePreview"
import type { LivePreviewConfig } from "@/features/preview/lib/livePreview/decorations"

// The live preview's widgets in a mounted editor, on macOS (Mod is ⌘, and ctrl+click opens the context menu).

vi.mock("@/lib/keymap/kbd.logic", async original => ({
	...(await original<typeof import("@/lib/keymap/kbd.logic")>()),
	isMacPlatform: () => true
}))

const views: EditorView[] = []

afterEach(() => {
	for (const view of views.splice(0)) {
		view.destroy()
		view.dom.remove()
	}
})

function mount(doc: string, change: Partial<LivePreviewConfig> = {}) {
	const openLink = vi.fn()
	const config: LivePreviewConfig = {
		image: url => url,
		openLink,
		labels: { imageNotLoaded: alt => alt, task: "Toggle task", openLink: "Open it" },
		math: null,
		mermaid: null,
		...change
	}
	const state = EditorState.create({ doc, extensions: [codeLanguageSupport("markdown"), livePreview(config)] })

	ensureSyntaxTree(state, doc.length, 5000)

	const view = new EditorView({ state: state.update({}).state, parent: document.body })

	views.push(view)

	return { view, openLink }
}

function find(view: EditorView, selector: string, index = 0): Element {
	const element = view.dom.querySelectorAll(selector)[index]

	if (element === undefined) {
		throw new Error(`no ${selector}`)
	}

	return element
}

describe("a table's links", () => {
	const DOC =
		"x\n\na | b\n--- | ---\n[one](https://one.example) | plain\n[**two**][ref] | https://three.example\n\n[ref]: https://two.example"

	it("open on Mod+click, by the definition of that moment", () => {
		const { view, openLink } = mount(DOC)

		expect(find(view, ".cm-lp-table .cm-lp-link").getAttribute("title")).toBe("Open it")

		for (const index of [0, 1, 2]) {
			expect(fireEvent.mouseDown(find(view, ".cm-lp-table .cm-lp-link", index), { metaKey: true })).toBe(false)
		}

		expect(openLink.mock.calls).toEqual([["https://one.example"], ["https://two.example"], ["https://three.example"]])
		expect(view.state.selection.main.head).toBe(0)

		const table = find(view, ".cm-lp-table")

		// Text before the table moves it; the definition is not part of it. Its drawing stays.
		view.dispatch({
			changes: [
				{ from: 0, insert: "more " },
				{ from: DOC.length - "two.example".length, to: DOC.length, insert: "new.example" }
			]
		})

		expect(find(view, ".cm-lp-table")).toBe(table)

		fireEvent.mouseDown(find(view, ".cm-lp-table strong"), { metaKey: true })

		expect(openLink).toHaveBeenLastCalledWith("https://new.example")
	})

	it("stay shut for a plain click, and for a Mod+click on another cell", () => {
		const { view, openLink } = mount(DOC)

		fireEvent.mouseDown(find(view, ".cm-lp-table .cm-lp-link"))
		view.dispatch({ selection: { anchor: 0 } })
		fireEvent.mouseDown(find(view, ".cm-lp-table td", 1), { metaKey: true })

		expect(openLink).not.toHaveBeenCalled()
		// The cursor goes into the table, as with a plain click.
		expect(view.state.selection.main.head).toBe(DOC.indexOf("a | b"))
	})
})

it("draws a table's formulas through the host and releases them with the table", () => {
	const released = vi.fn()
	const math = vi.fn((dom: HTMLElement, source: string) => {
		dom.textContent = `<${source}>`

		return () => {
			released(source)
		}
	})
	const { view } = mount("x\n\n| a | $h$ |\n| --- | --- |\n| $x^2$ | 1 |", { math })

	expect(find(view, ".cm-lp-table").textContent).toBe("a<h><x^2>1")
	expect(math.mock.calls.map(([, source]) => source)).toEqual(["h", "x^2"])

	view.dispatch({ changes: { from: view.state.doc.length - 3, to: view.state.doc.length - 2, insert: "2" } })

	expect(released.mock.calls).toEqual([["h"], ["x^2"]])
	expect(find(view, ".cm-lp-table").textContent).toBe("a<h><x^2>2")
})

it("toggles a task on a primary click only", () => {
	const doc = "- [ ] task"
	const { view } = mount(doc)

	for (const press of [{ button: 1 }, { button: 2 }, { button: 0, ctrlKey: true }]) {
		// Still prevented: the box never takes the focus.
		expect(fireEvent.mouseDown(find(view, "input.cm-lp-task"), press)).toBe(false)
	}

	expect(view.state.doc.toString()).toBe(doc)

	fireEvent.mouseDown(find(view, "input.cm-lp-task"))

	expect(view.state.doc.toString()).toBe("- [x] task")
})

it("changes an image once it loads or fails, for the editor to measure its line again", () => {
	const { view } = mount("![dot](data:image/png;base64,AA)\n\n![bad](data:image/png;base64,BB)")

	for (const [index, event] of (["load", "error"] as const).entries()) {
		const image = find(view, "img.cm-lp-image", index)
		const before = image.outerHTML

		fireEvent(image, new Event(event))

		expect(image.outerHTML).not.toBe(before)
	}
})
