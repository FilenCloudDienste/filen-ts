// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfViewerState } from "@filen/office/dom/pdf"
import { DocxFindField } from "@/features/preview/components/docxToolbar"
import { pdfFindControls } from "@/features/preview/components/pdfCommandParts"
import { registerAllActions } from "@/lib/keymap/actions"
import "@/lib/i18n"

// The PDF viewer's find field while a search runs: the field keeps what is typed, and shows a count only once there
// is one.

registerAllActions()

afterEach(() => {
	cleanup()
})

function find(query: string, done: boolean, count: number): PdfViewerState["find"] {
	return { open: true, query, caseSensitive: false, done, count, capped: false, active: count > 0 ? 0 : -1 }
}

function field(state: PdfViewerState["find"]) {
	const controls = pdfFindControls({ find: state } as PdfViewerState, vi.fn())

	return (
		<DocxFindField
			find={controls}
			focus={0}
			onClosed={() => undefined}
		/>
	)
}

describe("the PDF find field", () => {
	it("reports the query searched while its search runs", () => {
		const controls = pdfFindControls({ find: find("zzzz", false, 0) } as PdfViewerState, vi.fn())

		expect([controls.query, controls.pending]).toEqual(["zzzz", true])
	})

	it("keeps the text while a search with no match yet runs, and counts once it finishes", () => {
		const view = render(field(find("foo", true, 3)))
		const input = screen.getByRole<HTMLInputElement>("searchbox", { name: "Find" })

		expect(input.value).toBe("foo")
		expect(screen.getByRole("status").textContent).not.toBe("")

		fireEvent.change(input, { target: { value: "zzzz" } })
		// The search for it starts: no count yet, nothing matched so far.
		view.rerender(field(find("zzzz", false, 0)))
		expect(input.value).toBe("zzzz")
		expect(screen.getByRole("status").textContent).toBe("")

		// Typed on while it runs, then it finishes: what is typed stays.
		fireEvent.change(input, { target: { value: "zzzzy" } })
		view.rerender(field(find("zzzz", true, 0)))
		expect(input.value).toBe("zzzzy")

		view.rerender(field(find("zzzzy", true, 0)))
		expect(input.value).toBe("zzzzy")
		expect(screen.getByRole("status").textContent).toBe("No matches")
	})

	it("counts a search under way once it found its first matches", () => {
		render(field(find("foo", false, 2)))

		expect(screen.getByRole("status").textContent).not.toBe("")
	})
})
