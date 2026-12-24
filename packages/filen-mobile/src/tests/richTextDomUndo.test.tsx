// @vitest-environment happy-dom

// The rich text editor page with the real Quill: what undo does to a note that was just opened.

import { vi, describe, it, expect, beforeAll, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

vi.mock("quill/dist/quill.snow.css", () => ({}))

vi.mock("expo/dom", () => ({
	useDOMImperativeHandle: () => {}
}))

vi.mock("@/hooks/useDomEvents/useDomDomEvents", () => {
	const postMessage = () => {}

	return {
		default: () => ({ onNativeMessage: () => {}, postMessage })
	}
})

vi.mock("@/hooks/useDomEvents/domConsoleProxy", () => ({
	installDomConsoleProxy: () => {}
}))

import Quill from "quill"
import RichTextEditorDom from "@/components/textEditor/richText/dom"
import { encodeEditorInitialValue } from "@/components/textEditor/initialValueCodec"

const colors = {
	text: { foreground: "#000000", muted: "#888888", primary: "#0000ff" },
	background: { primary: "#ffffff", secondary: "#eeeeee", accent: "#0000ff" }
}

function open(html: string, onValueChange: (value: string) => void): Quill {
	const { container } = render(
		<RichTextEditorDom
			ref={null}
			initialValue={encodeEditorInitialValue(html)}
			onValueChange={onValueChange}
			colors={colors}
		/>
	)
	const node = container.querySelector(".ql-container")
	const quill = node === null ? null : Quill.find(node)

	if (!(quill instanceof Quill)) {
		throw new Error("no editor is mounted")
	}

	return quill
}

describe("rich text editor undo", () => {
	// No layout here: Quill measures the selection it restores after an undo.
	beforeAll(() => {
		Range.prototype.getBoundingClientRect = () => new DOMRect()
	})

	afterEach(() => {
		cleanup()
	})

	it("keeps the loaded note when nothing was edited", () => {
		const onValueChange = vi.fn<(value: string) => void>()
		const quill = open("<p>hello</p>", onValueChange)

		act(() => {
			quill.history.undo()
		})

		expect(quill.getText()).toBe("hello\n")
		expect(onValueChange).not.toHaveBeenCalled()
	})

	it("takes back only an edit made right after opening", () => {
		const onValueChange = vi.fn<(value: string) => void>()
		const quill = open("<p>hello</p>", onValueChange)

		act(() => {
			quill.insertText(5, " world", "user")
		})
		expect(quill.getText()).toBe("hello world\n")

		act(() => {
			quill.history.undo()
		})

		expect(quill.getText()).toBe("hello\n")
		expect(onValueChange.mock.lastCall?.[0]).toBe("<p>hello</p>")
	})
})
