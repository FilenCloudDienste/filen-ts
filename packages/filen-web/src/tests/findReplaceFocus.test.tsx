// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { registerAllActions } from "@/lib/keymap/actions"
import "@/lib/i18n"

// The find bar's buttons have nothing to do once no match is left. Focus never goes to the overlay then (where the next
// Escape would close the editor): after a replace it goes back to the find field.

registerAllActions()

afterEach(() => {
	cleanup()
})

function Bar({ matches, replaceOpen }: { matches: number; replaceOpen?: boolean }) {
	const [count, setCount] = useState(matches)
	const find: DocxFindControls = {
		query: "old",
		caseSensitive: false,
		count,
		capped: false,
		active: count === 0 ? -1 : 0,
		search: () => undefined,
		step: () => undefined,
		close: () => undefined,
		replace: {
			disabled: false,
			one: () => {
				setCount(left => left - 1)
			},
			all: () => {
				setCount(0)
			}
		}
	}

	return (
		<DocxFindField
			find={find}
			focus={0}
			onClosed={() => undefined}
			replaceOpen={replaceOpen ?? true}
		/>
	)
}

describe("the find bar after a replace", () => {
	it("Replace all leaves the find field focused", () => {
		render(<Bar matches={3} />)

		const replaceAll = screen.getByRole("button", { name: "Replace all" })

		replaceAll.focus()
		fireEvent.click(replaceAll)

		expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find" }))
	})

	it("replacing the last match leaves the find field focused", () => {
		render(<Bar matches={1} />)

		const replace = screen.getByRole("button", { name: "Replace" })

		replace.focus()
		fireEvent.click(replace)

		expect(document.activeElement).toBe(screen.getByRole("searchbox", { name: "Find" }))
	})
})

// Another query's search leaves no match until it is answered, and none after when nothing matches: the buttons are
// blocked meanwhile, not taken out from under the focus.
describe("the find bar while a search runs", () => {
	const step = vi.fn()
	const replace = vi.fn()

	function bar(count: number, pending: boolean, query = "old") {
		const find: DocxFindControls = {
			query,
			caseSensitive: false,
			count,
			capped: false,
			pending,
			active: count === 0 ? -1 : 0,
			search: () => undefined,
			step,
			close: () => undefined,
			replace: { disabled: false, one: replace, all: replace }
		}

		return (
			<DocxFindField
				find={find}
				focus={0}
				onClosed={() => undefined}
				replaceOpen
			/>
		)
	}

	it.each([
		["Previous match", step],
		["Next match", step],
		["Replace", replace],
		["Replace all", replace]
	])("keeps the focus on %s", (name, action) => {
		step.mockClear()
		replace.mockClear()

		const view = render(bar(3, false))
		const button = screen.getByRole<HTMLButtonElement>("button", { name })

		button.focus()
		view.rerender(bar(0, true))

		expect(button.disabled).toBe(false)
		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(document.activeElement).toBe(button)

		fireEvent.click(button)

		expect(step).not.toHaveBeenCalled()
		expect(replace).not.toHaveBeenCalled()

		view.rerender(bar(2, false))

		expect(document.activeElement).toBe(button)

		fireEvent.click(button)

		expect(action).toHaveBeenCalledTimes(1)
	})

	it.each(["Previous match", "Next match", "Replace", "Replace all"])("keeps the focus on %s when nothing matches", name => {
		step.mockClear()
		replace.mockClear()

		const view = render(bar(3, false))
		const button = screen.getByRole<HTMLButtonElement>("button", { name })

		button.focus()

		// Answered with no match, then the find text cleared.
		for (const next of [bar(0, true), bar(0, false), bar(0, false, "")]) {
			view.rerender(next)

			expect(button.disabled).toBe(false)
			expect(button.getAttribute("aria-disabled")).toBe("true")
			expect(document.activeElement).toBe(button)
		}

		fireEvent.click(button)

		expect(step).not.toHaveBeenCalled()
		expect(replace).not.toHaveBeenCalled()
	})
})

// editor.replace (Mod+Alt+F) in the find field shows the replace field and moves there, as the ribbon's Replace does.
describe("the replace key in the find field", () => {
	it("opens the replace field and focuses it", () => {
		render(
			<Bar
				matches={2}
				replaceOpen={false}
			/>
		)

		const field = screen.getByRole("searchbox", { name: "Find" })

		field.focus()
		expect(screen.queryByRole("textbox", { name: "Replace with" })).toBeNull()

		const accepted = fireEvent.keyDown(field, { key: "f", code: "KeyF", ctrlKey: true, altKey: true })

		expect(accepted).toBe(false)
		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Replace with" }))
	})
})
