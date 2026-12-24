// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, render, screen } from "@testing-library/react"
import type { SheetFileKind } from "@filen/office/core/sheet"
import type { SheetGridModel, SheetGridState } from "@filen/office/react/sheet"
import { ContextMenu, ContextMenuContent } from "@/components/ui/context-menu"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { requestPivot } from "@/features/spreadsheet/pivot/pivotRequests"
import { useSheetPivots } from "@/features/spreadsheet/pivot/useSheetPivots"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// Insert ▸ PivotTable: the dialog in a workbook that holds pivot tables; in an OpenDocument file no menu item, and the
// ribbon's button says why.

afterEach(cleanup)

function Pivots({ grid, ods }: { grid: SheetGridState; ods: boolean }) {
	const { extension } = useSheetPivots({
		grid,
		handle: { session: sessionOf(grid.model) } as unknown as SheetHandle,
		canEdit: true,
		text: false,
		ods
	})

	return (
		<>
			<ContextMenu open>
				<ContextMenuContent>{extension.menuItems}</ContextMenuContent>
			</ContextMenu>
			{extension.dialogs}
		</>
	)
}

async function mount(kind: SheetFileKind): Promise<{ model: SheetGridModel; refusals: ReturnType<typeof vi.fn> }> {
	const model = await openGrid(
		await workbook([
			{
				name: "One",
				rows: [
					["Region", "Sales"],
					["East", 1]
				]
			}
		]),
		"xlsx"
	)
	const refusals = vi.fn()

	model.setRefusalHandler(refusals)
	render(
		<GridHarness model={model}>
			{grid => (
				<Pivots
					grid={grid}
					ods={kind === "ods"}
				/>
			)}
		</GridHarness>
	)

	return { model, refusals }
}

const request = async (model: SheetGridModel): Promise<void> => {
	await act(async () => {
		requestPivot(model)
		await new Promise(resolve => setTimeout(resolve, 50))
	})
}

describe("inserting a pivot table", () => {
	it("asks where in a workbook that holds them", async () => {
		const { model, refusals } = await mount("xlsx")

		expect(screen.queryByText("previewSheetPivotInsertMenu")).not.toBeNull()
		await request(model)
		expect(screen.queryByText("previewSheetPivotDialogTitle")).not.toBeNull()
		expect(refusals).not.toHaveBeenCalled()
	})

	it("is refused in an OpenDocument file, before any dialog", async () => {
		const { model, refusals } = await mount("ods")

		expect(screen.queryByText("previewSheetPivotInsertMenu")).toBeNull()
		await request(model)
		expect(screen.queryByText("previewSheetPivotDialogTitle")).toBeNull()
		expect(refusals).toHaveBeenCalledExactlyOnceWith(
			{ reason: "unsupported", detail: "pivotTables" },
			expect.objectContaining({ type: "pivot.create" })
		)
	})
})
