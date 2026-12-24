// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetPivotLayout } from "@filen/office/core/sheet"
import "@/lib/i18n"
import { PivotPanel, type PivotPanelState } from "@/features/spreadsheet/pivot/pivotPanel"
import { preview } from "@/locales/en/preview"

// The PivotTable Fields pane takes focus only when it was opened on purpose: arriving in a table with the active
// cell leaves the keyboard in the grid. The report layout shows by its name.

afterEach(() => {
	cleanup()
})

function pane(focus: boolean, onFocused: () => void, state: PivotPanelState = { status: "loading" }) {
	return (
		<PivotPanel
			state={state}
			canEdit
			sourceChanging={false}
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

describe("pivot report layout", () => {
	it.each([
		[true, preview.previewSheetPivotLayoutCompact],
		[false, preview.previewSheetPivotLayoutTabular]
	])("shows the chosen form's name (compact: %s)", (compact, name) => {
		render(
			pane(false, () => undefined, {
				status: "ready",
				info: {
					name: "PivotTable1",
					source: "Data!$A$1:$B$3",
					fields: [],
					layout: { rows: [], cols: [], filters: [], values: [], hidden: [], compact },
					rewriteRefusal: null,
					refreshRefusal: null
				}
			})
		)

		expect(screen.getByRole("combobox", { name: preview.previewSheetPivotLayout }).textContent).toContain(name)
	})
})

describe("pivot item filter", () => {
	it("applies while an item is ticked, whatever items the source lost stay hidden", () => {
		const onLayout = vi.fn<(change: (before: SheetPivotLayout) => SheetPivotLayout) => void>()
		const layout: Required<SheetPivotLayout> = {
			rows: [0],
			cols: [],
			filters: [],
			values: [],
			hidden: [{ field: 0, keys: ["swest", "snorth"] }],
			compact: true
		}
		const { getByRole, getByLabelText } = render(
			<PivotPanel
				state={{
					status: "ready",
					info: {
						name: "P",
						source: "Data!$A$1:$B$4",
						fields: [
							{
								name: "Region",
								items: ["East", "North", "South"].map(label => ({ key: `s${label.toLowerCase()}`, label })),
								more: false,
								numeric: false
							}
						],
						layout,
						rewriteRefusal: null,
						refreshRefusal: null
					}
				}}
				canEdit
				sourceChanging={false}
				onLayout={onLayout}
				onSource={() => undefined}
				onRefresh={() => undefined}
				onClose={() => undefined}
				focus={false}
				onFocused={() => undefined}
			/>
		)

		fireEvent.click(getByRole("button", { name: preview.previewSheetPivotFilterItems.replace("{{name}}", "Region") }))
		fireEvent.click(getByLabelText("South"))

		const apply = screen.getByRole("button", { name: preview.previewSheetPivotFilterApply })

		expect(apply).toHaveProperty("disabled", false)
		fireEvent.click(getByLabelText("East"))
		expect(apply).toHaveProperty("disabled", true)
		fireEvent.click(getByLabelText("East"))
		fireEvent.click(apply)
		expect(onLayout.mock.calls[0]?.[0](layout).hidden).toEqual([{ field: 0, keys: ["swest", "snorth", "ssouth"] }])
	})
})
