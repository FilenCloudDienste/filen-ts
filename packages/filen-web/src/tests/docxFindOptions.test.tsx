// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { insertedCode } from "@/features/preview/components/docxEditorFind.logic"
import { registerAllActions } from "@/lib/keymap/actions"
import "@/lib/i18n"

// The find bar's search options: how the query reads, and Word's special characters put in a field.

registerAllActions()

afterEach(() => {
	cleanup()
})

function controls(overrides: Partial<DocxFindControls>): DocxFindControls {
	return {
		query: "the",
		caseSensitive: false,
		wholeWord: false,
		count: 2,
		capped: false,
		active: 0,
		search: () => undefined,
		step: () => undefined,
		close: () => undefined,
		...overrides
	}
}

function field(find: DocxFindControls): void {
	render(
		<DocxFindField
			find={find}
			focus={0}
			onClosed={() => undefined}
		/>
	)
}

async function openOptions(): Promise<void> {
	await act(async () => {
		fireEvent.click(screen.getByRole("button", { name: "Search options" }))
		await Promise.resolve()
	})
}

describe("insertedCode", () => {
	it("puts a code in place of the selection with the caret after it", () => {
		expect(insertedCode("ab", 1, 1, "^p")).toEqual({ value: "a^pb", caret: 3 })
		expect(insertedCode("abcd", 1, 3, "^t")).toEqual({ value: "a^td", caret: 3 })
		expect(insertedCode("ab", 9, 9, "^l")).toEqual({ value: "ab^l", caret: 4 })
	})
})

describe("the find bar's search options", () => {
	it("is not offered where the find has no syntax option", () => {
		field(controls({}))

		expect(screen.queryByRole("button", { name: "Search options" })).toBeNull()
	})

	it("switches the syntax, keeping the query and the other options", async () => {
		const search = vi.fn()

		field(controls({ syntax: "literal", caseSensitive: true, search }))
		await openOptions()

		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitemradio", { name: "Use wildcards" }))
		})

		expect(search).toHaveBeenLastCalledWith("the", true, false, "wildcards")
	})

	it("fixes Match case with wildcards and turns whole words off outside plain text", () => {
		field(controls({ syntax: "wildcards" }))

		const matchCase = screen.getByRole("button", { name: "Match case" })
		const wholeWords = screen.getByRole("button", { name: "Find whole words only" })

		expect(matchCase.getAttribute("aria-pressed")).toBe("true")
		expect(matchCase.hasAttribute("disabled") || matchCase.getAttribute("aria-disabled") === "true").toBe(true)
		expect(wholeWords.hasAttribute("disabled") || wholeWords.getAttribute("aria-disabled") === "true").toBe(true)
	})

	it("inserts a special character into the find field and searches it", async () => {
		const search = vi.fn()

		field(controls({ syntax: "literal", search }))

		const input = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find" })

		input.setSelectionRange(3, 3)
		await openOptions()

		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitem", { name: "Special character in Find" }))
		})
		await act(async () => {
			fireEvent.click(await screen.findByRole("menuitem", { name: /Paragraph mark/ }))
		})

		expect(input.value).toBe("the^p")
		expect(search).toHaveBeenLastCalledWith("the^p", false, false)
	})

	it("says when the query is not valid in its syntax", () => {
		field(controls({ syntax: "regex", query: "(", invalid: true, count: 0 }))

		expect(screen.getAllByText("Invalid search").length).toBeGreaterThan(0)
	})
})
