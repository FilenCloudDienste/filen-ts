// @vitest-environment happy-dom

import "@/tests/support/officeKeys"
import { webcrypto } from "node:crypto"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRef } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { SheetGridHandle, SheetGridModel } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// Insert Function opened while a formula is typed: the entry stays open behind the dialog, so Cancel leaves it as it
// was (nothing committed) and Insert adds the call to it as one edit.

vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 2000, height: 40 }) }))

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const { SheetFormulaBar } = await import("@/features/spreadsheet/components/sheetFormulaBar")
const { useSheetFormulaTools } = await import("@/features/spreadsheet/formulas/useSheetFormulaTools")
const { requestInsertFunction } = await import("@/features/spreadsheet/formulas/insertFunction.logic")

afterEach(() => {
	cleanup()
})

function show(model: SheetGridModel): HTMLTextAreaElement {
	const gridRef = createRef<SheetGridHandle>()

	function Tools({ grid }: { grid: Parameters<typeof useSheetFormulaTools>[0]["grid"] }) {
		const extension = useSheetFormulaTools({ grid, gridRef, canEdit: true, text: false })

		return <>{extension.dialogs}</>
	}

	render(
		<GridHarness model={model}>
			{grid => (
				<>
					<SheetFormulaBar
						grid={grid}
						gridRef={gridRef}
						canEdit
						text={false}
					>
						{null}
					</SheetFormulaBar>
					<Tools grid={grid} />
				</>
			)}
		</GridHarness>
	)

	return screen.getByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSpreadsheetCellContents })
}

async function typeEntry(model: SheetGridModel, bar: HTMLTextAreaElement, text: string): Promise<void> {
	await model.intent()
	act(() => {
		bar.focus()
	})
	fireEvent.change(bar, { target: { value: text } })
	expect(model.getSnapshot().editing?.text).toBe(text)
}

describe("Insert Function during an entry", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	it("leaves the entry open and uncommitted when cancelled", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")
		const bar = show(model)

		await typeEntry(model, bar, "=A1*2")
		act(() => {
			requestInsertFunction(model)
		})

		const search = await screen.findByRole("textbox", { name: preview.previewSheetFunctionSearch })

		await waitFor(() => {
			expect(document.activeElement).toBe(search)
		})
		expect(model.getSnapshot().editing?.text).toBe("=A1*2")
		fireEvent.click(screen.getByRole("button", { name: /^Cancel$/ }))
		await waitFor(() => {
			expect(screen.queryByRole("textbox", { name: preview.previewSheetFunctionSearch })).toBeNull()
		})
		expect(model.getSnapshot().editing?.text).toBe("=A1*2")
		expect(model.getSnapshot().state.canUndo).toBe(false)
		expect(model.holdsEntry()).toBe(false)
	})

	it("adds the call to the open entry without committing it first", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")
		const bar = show(model)

		await typeEntry(model, bar, "=SUM(")
		act(() => {
			requestInsertFunction(model, "ABS")
		})
		fireEvent.change(await screen.findByLabelText(/^(number|previewSheetArg_number)$/), { target: { value: "A1" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetInsertFunctionAction }))
		expect(model.getSnapshot().editing?.text).toBe("=SUM(ABS(A1)")
		expect(model.getSnapshot().editing?.invalid).not.toBe(true)
		expect(model.getSnapshot().state.canUndo).toBe(false)
		expect(model.holdsEntry()).toBe(false)
	})

	it("keeps the entry for the call when the function is chosen with the arrow keys", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")
		const bar = show(model)

		await typeEntry(model, bar, "=1+")
		act(() => {
			requestInsertFunction(model)
		})

		const search = await screen.findByRole("textbox", { name: preview.previewSheetFunctionSearch })

		// The entry goes while the dialog is open: the call is added to what it held.
		act(() => {
			model.cancelEditing()
		})
		fireEvent.change(search, { target: { value: "sum" } })
		fireEvent.keyDown(search, { key: "ArrowDown" })
		fireEvent.keyDown(screen.getByRole("option", { name: "SUM" }), { key: "ArrowDown" })
		fireEvent.keyDown(screen.getByRole("option", { name: "SUMIF" }), { key: "Enter" })
		fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetInsertFunctionAction }))
		expect(model.getSnapshot().editing?.text).toBe("=1+SUMIF()")
	})
})
