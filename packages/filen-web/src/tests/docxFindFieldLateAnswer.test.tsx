// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import type { DocxFindControls } from "@/features/preview/components/docxViewer.logic"
import { registerAllActions } from "@/lib/keymap/actions"
import "@/lib/i18n"

// The find field over a find that publishes a query only with its matches (the spreadsheet's and the presentation's):
// an answer to an older query leaves what was typed since, a query set from outside replaces it.

registerAllActions()

// What the field asked for.
const asked: string[] = []

beforeEach(() => {
	vi.useFakeTimers()
	asked.length = 0
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

// The field over a find that has published `query`.
function published(query: string) {
	const find: DocxFindControls = {
		query,
		caseSensitive: false,
		count: query === "" ? 0 : 1,
		capped: false,
		active: query === "" ? -1 : 0,
		search: next => {
			asked.push(next)
		},
		step: () => undefined,
		close: () => undefined
	}

	return (
		<DocxFindField
			find={find}
			focus={0}
			onClosed={() => undefined}
		/>
	)
}

// The field before any search, and how the find publishes a query.
function open(): (query: string) => void {
	const view = render(published(""))

	return query => {
		view.rerender(published(query))
	}
}

function field(): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("searchbox", { name: "Find" })
}

// A key pressed after the last one in the field.
function key(char: string): void {
	fireEvent.change(field(), { target: { value: field().value + char } })
}

function wait(ms: number): void {
	act(() => {
		vi.advanceTimersByTime(ms)
	})
}

describe("the find field when an answer comes late", () => {
	it("keeps what was typed since the query answered", () => {
		const publish = open()

		key("a")
		key("b")
		wait(200)
		key("c")
		publish("ab")
		expect(field().value).toBe("abc")
		// The count is of another query.
		expect(screen.getByRole("status").textContent).toBe("")

		key("d")
		wait(200)
		expect(asked).toEqual(["ab", "abcd"])
		publish("abcd")
		expect(field().value).toBe("abcd")
		expect(screen.getByRole("status").textContent).not.toBe("")
	})

	it("keeps it when the answer is to a search a match toggle started", () => {
		const publish = open()

		key("a")
		fireEvent.click(screen.getByRole("button", { name: "Match case" }))
		expect(asked).toEqual(["a"])
		key("b")
		publish("a")
		expect(field().value).toBe("ab")
	})

	it("takes each query set from outside, also one the field asked for before", () => {
		const publish = open()

		key("a")
		wait(200)
		publish("a")

		for (const query of ["b", "a", "b"]) {
			publish(query)
			expect(field().value).toBe(query)
		}
	})

	it("takes a query set from outside over one still to be answered or searched", () => {
		const publish = open()

		key("a")
		wait(200)
		publish("seed")
		expect(field().value).toBe("seed")

		key("s")
		publish("other")
		expect(field().value).toBe("other")
		// The pause ends: what the field holds is searched, not what it held.
		wait(200)
		expect(asked.at(-1)).toBe("other")
	})
})
