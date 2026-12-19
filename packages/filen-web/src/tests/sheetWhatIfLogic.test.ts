import { describe, expect, it } from "vitest"
import { EN_US_LOCALE, type SheetSummary } from "@filen/office/core/sheet"
import { cellsText, shownNumber, typedCell, typedCells, typedNumber } from "@/features/spreadsheet/data/whatIf.logic"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"

const SHEETS = [
	{ id: 1, name: "Sheet1" },
	{ id: 2, name: "Other" }
] as unknown as readonly SheetSummary[]

describe("what-if dialogs' input", () => {
	it("reads one cell of the sheet shown, and nothing else", () => {
		expect(typedCell("$B$5", SHEETS, 1)).toEqual({ row: 4, col: 1 })
		expect(typedCell("Sheet1!C2", SHEETS, 1)).toEqual({ row: 1, col: 2 })
		expect(typedCell("Other!C2", SHEETS, 1)).toBeNull()
		expect(typedCell("A1:B2", SHEETS, 1)).toBeNull()
		expect(typedCell("", SHEETS, 1)).toBeNull()
	})

	it("reads changing cells as a list of references, each cell once, at most 32", () => {
		expect(typedCells("A1, B2:B3;A1", SHEETS, 1)).toEqual([
			{ row: 0, col: 0 },
			{ row: 1, col: 1 },
			{ row: 2, col: 1 }
		])
		expect(typedCells("A1:A33", SHEETS, 1)).toBeNull()
		expect(typedCells("A1,nonsense!", SHEETS, 1)).toBeNull()
		expect(
			cellsText([
				{ row: 0, col: 0 },
				{ row: 2, col: 1 }
			])
		).toBe("A1,B3")
	})

	it("reads and shows numbers in the locale", () => {
		const german = { ...EN_US_LOCALE, decimal: ",", group: "." }

		expect(typedNumber("1,5", german)).toBe(1.5)
		expect(typedNumber("2.5", EN_US_LOCALE)).toBe(2.5)
		expect(typedNumber("abc", EN_US_LOCALE)).toBeNull()
		expect(shownNumber(94_281.350_000_000_01, german)).toBe("94281,35")
	})

	it("names each what-if refusal", () => {
		expect(refusalKey({ reason: "whatIf", detail: "goalSeekFormula" }, "xlsx")).toBe("previewSheetGoalSeekNeedsFormula")
		expect(refusalKey({ reason: "whatIf", detail: "scenarioLocked" }, "xlsx")).toBe("previewSheetScenarioLocked")
		expect(refusalKey({ reason: "whatIf", detail: "dataTableRange" }, "xlsx")).toBe("previewSheetDataTableSelect")
	})
})
