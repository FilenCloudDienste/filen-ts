// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { render } from "@testing-library/react"
import { language } from "@codemirror/language"
import { editorView } from "@/tests/support/codeMirror"

vi.mock("@/features/preview/lib/codeMirrorShared", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/preview/lib/codeMirrorShared")>()),
	useEditorKeymap: () => []
}))

const { CodeMirrorSource } = await import("@/features/preview/components/codeMirrorSource")

// One uninterruptible step of the markdown parser takes seconds on a line of thousands of list markers.
describe("CodeMirrorSource with markdown its parser would freeze on", () => {
	it.each([
		["parses ordinary markdown", "- a\n  - b", true],
		["leaves deeply nested lists unparsed", `${"- ".repeat(5000)}x`, false]
	])("%s", (_, text, parsed) => {
		const { container } = render(
			<CodeMirrorSource
				text={text}
				tag="markdown"
				alt="note"
			/>
		)
		const view = editorView(container)

		expect(view.state.doc.toString()).toBe(text)
		expect(view.state.facet(language) !== null).toBe(parsed)
	})
})
