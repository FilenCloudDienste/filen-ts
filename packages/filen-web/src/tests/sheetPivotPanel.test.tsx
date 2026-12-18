// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { PivotPanel } from "@/features/spreadsheet/pivot/pivotPanel"
import { preview } from "@/locales/en/preview"

// The PivotTable Fields pane takes focus only when it was opened on purpose: arriving in a table with the active
// cell leaves the keyboard in the grid.

afterEach(() => {
	cleanup()
})

function pane(focus: boolean, onFocused: () => void) {
	return (
		<PivotPanel
			state={{ status: "loading" }}
			canEdit
			onLayout={() => undefined}
			onSource={() => undefined}
			onRefresh={() => undefined}
			onClose={() => undefined}
			focus={focus}
			onFocused={onFocused}
		/>
	)
}

describe("pivot field list pane focus", () => {
	it("leaves focus where it is when shown for the active cell, takes it when asked", () => {
		const grid = document.createElement("button")

		document.body.append(grid)
		grid.focus()

		const onFocused = vi.fn()
		const { rerender } = render(pane(false, onFocused))

		expect(document.activeElement).toBe(grid)
		expect(onFocused).not.toHaveBeenCalled()

		rerender(pane(true, onFocused))

		expect(document.activeElement).toBe(screen.getByRole("heading", { name: preview.previewSheetPivotPanel }))
		expect(onFocused).toHaveBeenCalledTimes(1)
		grid.remove()
	})
})
