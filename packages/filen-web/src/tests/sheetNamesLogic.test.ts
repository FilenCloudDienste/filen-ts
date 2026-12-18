import { describe, expect, it } from "vitest"
import { EN_US_LOCALE, type SheetLocale, type SheetSummary } from "@filen/office/core/sheet"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import {
	definesName,
	nameRows,
	selectionReference,
	shownRefersTo,
	submittedName,
	typedRefersTo
} from "@/features/spreadsheet/names/names.logic"
import { preview } from "@/locales/en/preview"

// The Name Manager's and the name box's reading of defined names.

const COMMA_DECIMAL: SheetLocale = { ...EN_US_LOCALE, decimal: ",", group: ".", argument: ";" }

describe("defined names in the sheet view", () => {
	it("refers to a selection with absolute references on its sheet, several joined", () => {
		expect(
			selectionReference("My data", [
				{ startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				{ startRow: 4, startCol: 3, endRow: 4, endCol: 3 }
			])
		).toBe("'My data'!$A$1:$B$3,'My data'!$D$5")
	})

	it("shows and reads a formula in the regional format", () => {
		expect(shownRefersTo("ROUND(S!$A$1,2)", COMMA_DECIMAL)).toBe("=ROUND(S!$A$1;2)")
		expect(typedRefersTo(" =ROUND(S!$A$1;2) ", COMMA_DECIMAL)).toBe("ROUND(S!$A$1,2)")
	})

	it("lists names by name, the workbook's before a sheet's, built-in ones without their prefix", () => {
		const sheets = [{ id: 1, name: "One" } as SheetSummary, { id: 2, name: "Two" } as SheetSummary]
		const rows = nameRows(
			[
				{ name: "zeta", sheet: null, formula: "One!$A$1" },
				{ name: "Alpha", sheet: 2, formula: "Two!$A$1" },
				{ name: "alpha", sheet: null, formula: "One!$B$1" },
				{ name: "_xlnm.Print_Area", sheet: 1, formula: "One!$A$1:$C$9" }
			],
			sheets
		)

		expect(rows.map(row => [row.name, row.scope])).toEqual([
			["alpha", null],
			["Alpha", "Two"],
			["Print_Area", "One"],
			["zeta", null]
		])
	})

	it("keeps names equal but for case or accents in the order given when their scopes match", () => {
		const sheets = [{ id: 1, name: "One" } as SheetSummary]
		const accented = { name: "Résumé", sheet: null, formula: "One!$A$1" }
		const plain = { name: "resume", sheet: null, formula: "One!$B$1" }
		const localUpper = { name: "TOTAL", sheet: 1, formula: "One!$C$1" }
		const localLower = { name: "total", sheet: 1, formula: "One!$D$1" }

		expect(nameRows([accented, plain, localUpper, localLower], sheets).map(row => row.name)).toEqual([
			"Résumé",
			"resume",
			"TOTAL",
			"total"
		])
		expect(nameRows([plain, accented, localLower, localUpper], sheets).map(row => row.name)).toEqual([
			"resume",
			"Résumé",
			"total",
			"TOTAL"
		])
	})

	it("keeps an edited built-in name's prefix while its shown name is left as it was", () => {
		const builtIn = { name: "_xlnm.Print_Area", sheet: 1, formula: "One!$A$1" }

		expect(submittedName(" Print_Area ", builtIn)).toBe("_xlnm.Print_Area")
		expect(submittedName("Area", builtIn)).toBe("Area")
		expect(submittedName("New", null)).toBe("New")
	})

	it("defines from the name box only a valid name neither this sheet nor the workbook has", () => {
		const names = [
			{ name: "Wide", sheet: null, formula: "One!$A$1" },
			{ name: "Local", sheet: 2, formula: "Two!$A$1" }
		]

		expect(definesName("Fresh", 1, names)).toBe(true)
		expect(definesName("wide", 1, names)).toBe(false)
		expect(definesName("Local", 2, names)).toBe(false)
		expect(definesName("Local", 1, names)).toBe(true)
		expect(definesName("A1", 1, names)).toBe(false)
	})

	it("says why a name was refused", () => {
		expect(refusalKey({ reason: "definedName", detail: "taken" }, "xlsx")).toBe("previewSheetNameTaken")
		expect(refusalKey({ reason: "definedName", detail: "reference" }, "xlsx")).toBe("previewSheetNameReference")
		expect(refusalKey({ reason: "definedName", detail: "missing" }, "xlsx")).toBe("previewSheetNameMissing")
		expect(refusalKey({ reason: "definedName", detail: "labels" }, "xlsx")).toBe("previewSheetNameNoLabels")
		expect(refusalKey({ reason: "definedName", detail: "invalid" }, "xlsx")).toBe("previewSheetNameInvalid")
		expect(refusalKey({ reason: "definedName", detail: "empty" }, "xlsx")).toBe("previewSheetNameEmpty")
		expect(refusalKey({ reason: "definedName", detail: "tooLong" }, "xlsx")).toBe("previewSheetNameTooLong")
		expect(refusalKey({ reason: "definedName", detail: "reserved" }, "xlsx")).toBe("previewSheetNameReserved")
		expect(refusalKey({ reason: "definedName", detail: "scope" }, "xlsx")).toBe("previewSheetNameScope")

		for (const key of [
			"previewSheetNameInvalid",
			"previewSheetNameEmpty",
			"previewSheetNameTooLong",
			"previewSheetNameReserved",
			"previewSheetNameScope"
		]) {
			expect(preview).toHaveProperty(key)
		}
	})
})
