// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetRange } from "@filen/office/core/sheet"
import { cellSelection, type SheetGridModel, type SheetGridState } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { useSheetDataTools } from "@/features/spreadsheet/data/dataToolsExtension"
import { GridHarness } from "@/tests/sheetMenusHarness"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"

// The data tools' dialogs over a real workbook: their names, samples and header read wherever the grid is scrolled to,
// the references they open with, their errors and the labels Subtotal writes.

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

// The ribbon's data tools as the sheet view offers them, a button each.
const PRESSED = ["removeDuplicates", "textToColumns", "subtotal", "consolidate", "advancedFilter"] as const

function Tools({ grid }: { grid: SheetGridState }) {
	const { ribbon, dialogs } = useSheetDataTools({ grid, kind: "xlsx", canEdit: true, text: false })

	return (
		<>
			{PRESSED.map(tool => (
				<button
					key={tool}
					type="button"
					data-testid={tool}
					onClick={ribbon?.[tool]}
				/>
			))}
			{dialogs}
		</>
	)
}

async function settle(): Promise<void> {
	for (let k = 0; k < 4; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

async function press(tool: (typeof PRESSED)[number]): Promise<void> {
	fireEvent.click(screen.getByTestId(tool))
	await act(settle)
}

async function openTools(rows: (string | number | null)[][], sheets: string[] = []): Promise<SheetGridModel> {
	const model = await openGrid(await workbook([{ name: "Data", rows }, ...sheets.map(name => ({ name, rows: [["x"]] }))]), "xlsx")

	model.need(model.getSnapshot().sheet, [0, 0])
	await settle()
	render(<GridHarness model={model}>{grid => <Tools grid={grid} />}</GridHarness>)

	return model
}

function select(model: SheetGridModel, row: number, col: number, range?: SheetRange): void {
	act(() => {
		model.select({ ...cellSelection({ row, col }, []), ...(range !== undefined && { ranges: [range] }) })
	})
}

function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

describe("the data tools far down a list", () => {
	const ROWS = 3000

	async function far(): Promise<SheetGridModel> {
		const rows: (string | number)[][] = [["Name", "City,Zip", "Amount"]]

		for (let row = 1; row < ROWS; row++) rows.push([`n${String(row)}`, `c${String(row)},${String(row)}`, row])

		const model = await openTools(rows)
		const { sheet } = model.getSnapshot()

		for (let tileRow = 1; tileRow < 46; tileRow++) {
			select(model, tileRow * 64, 1)
			model.need(sheet, [tileRow, 0])
			await act(settle)
		}

		expect(model.tileHeld(sheet, 0, 0)).toBe(false)

		return model
	}

	it("Remove duplicates names the columns by the header row", async () => {
		await far()
		await press("removeDuplicates")

		expect(screen.getByRole("checkbox", { name: "Name" })).toBeTruthy()
		expect(screen.getByRole("checkbox", { name: "Amount" })).toBeTruthy()
	})

	it("Subtotal names the columns by the header row", async () => {
		await far()
		await press("subtotal")

		expect(screen.getByRole("checkbox", { name: "Amount" })).toBeTruthy()
	})

	it("Text to columns previews the column's first rows", async () => {
		await far()
		await press("textToColumns")

		expect(screen.getByText("c1")).toBeTruthy()
	})

	it("opens nothing when the first rows cannot be read", async () => {
		const model = await far()

		vi.spyOn(model.session, "tiles").mockRejectedValue(new Error("worker gone"))
		await press("removeDuplicates")
		await press("textToColumns")
		expect(screen.queryByRole("dialog")).toBeNull()
	})
})

describe("Consolidate", () => {
	it("opens without a reference: one over the selection would cover the result's place", async () => {
		const model = await openTools([
			["a", 1],
			["b", 2]
		])

		select(model, 0, 1, { startRow: 0, startCol: 1, endRow: 1, endCol: 1 })
		await press("consolidate")

		const field = screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetConsolidateReference })
		const apply = screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetConsolidateApply })

		expect(field.value).toBe("")
		expect(apply.disabled).toBe(true)

		const command = vi.spyOn(model, "command")
		const { sheet } = model.getSnapshot()

		fireEvent.change(field, { target: { value: "D1:D5" } })
		fireEvent.click(apply)
		await act(settle)
		expect(command).toHaveBeenCalledWith(
			expect.objectContaining({
				type: "data.consolidate",
				to: { row: 0, col: 1 },
				sources: [{ sheet, range: { startRow: 0, startCol: 3, endRow: 4, endCol: 3 } }]
			}),
			false
		)
	})
})

describe("Advanced filter", () => {
	it("asks for a list on this sheet, and for a criteria range on any of the workbook's", async () => {
		await openTools([["Name"], ["a"]], ["Other"])
		await press("advancedFilter")

		const list = screen.getByRole("textbox", { name: preview.previewSheetAdvancedFilterList })
		const criteria = screen.getByRole("textbox", { name: preview.previewSheetAdvancedFilterCriteria })

		fireEvent.change(criteria, { target: { value: "Other!A1:B2" } })
		fireEvent.change(list, { target: { value: "Other!A1:B2" } })
		expect(screen.getByText(preview.previewSheetCreateTableRangeInvalid)).toBeTruthy()
		expect(screen.queryByText(preview.previewSheetAdvancedFilterRangeInvalid)).toBeNull()

		fireEvent.change(criteria, { target: { value: "Gone!A1:B2" } })
		expect(screen.getByText(preview.previewSheetAdvancedFilterRangeInvalid)).toBeTruthy()
	})
})

describe("Subtotal", () => {
	it.each([
		[preview.previewSheetSummarySum, 9, ["North Total", "South Total", "Grand Total"]],
		[preview.previewSheetSummaryAverage, 1, ["North Average", "South Average", "Grand Average"]],
		[preview.previewSheetSummaryCountNumbers, 2, ["North Count", "South Count", "Grand Count"]]
	] as const)("labels the rows it inserts by the function: %s", async (summary, fn, labels) => {
		const model = await openTools([
			["Region", "Sales"],
			["North", 10],
			["North", 20],
			["South", 5]
		])
		const command = vi.spyOn(model, "command")

		await press("subtotal")
		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSubtotalFunction }))
		choose(await screen.findByRole("option", { name: summary }))
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetSubtotalApply }))
		await act(settle)

		expect(Object.keys(command.mock.calls[0]?.[0] ?? {}).sort()).toEqual(
			["columns", "fn", "groupBy", "labels", "range", "replace", "sheet", "type"].sort()
		)
		expect(command.mock.calls[0]?.[0]).toMatchObject({ type: "data.subtotal", fn })

		const { text } = await model.session.query("text", {
			sheet: model.getSnapshot().sheet,
			range: { startRow: 0, startCol: 0, endRow: 6, endCol: 0 },
			maxChars: 1000
		})

		expect(text.trim().split("\n")).toEqual(["Region", "North", "North", labels[0], "South", labels[1], labels[2]])
	})
})
