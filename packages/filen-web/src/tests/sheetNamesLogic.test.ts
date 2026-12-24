import { describe, expect, it } from "vitest"
import { EN_US_LOCALE, type SheetDefinedName, type SheetLocale, type SheetSummary } from "@filen/office/core/sheet"
import { refusalKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import {
	definesName,
	nameRows,
	selectionReference,
	shownRefersTo,
	submittedFormula,
	submittedName,
	typedRefersTo,
	type NameBase
} from "@/features/spreadsheet/names/names.logic"
import { preview } from "@/locales/en/preview"

// The Name Manager's and the name box's reading of defined names.

const COMMA_DECIMAL: SheetLocale = { ...EN_US_LOCALE, decimal: ",", group: ".", argument: ";" }
const A1: NameBase = { sheet: "Data", row: 0, col: 0 }
const D1: NameBase = { sheet: "Data", row: 0, col: 3 }
const E1: NameBase = { sheet: "Data", row: 0, col: 4 }

const loose = (formula: string): SheetDefinedName => ({ name: "Loose", sheet: null, formula })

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
		expect(shownRefersTo(loose("ROUND(S!$A$1,2)"), COMMA_DECIMAL, A1)).toBe("=ROUND(S!$A$1;2)")
		expect(typedRefersTo(" =ROUND(S!$A$1;2) ", COMMA_DECIMAL, A1)).toBe("ROUND(S!$A$1,2)")
	})

	it("gives a reference typed without a sheet the sheet shown", () => {
		const base: NameBase = { ...A1, sheet: "My data" }

		expect(typedRefersTo("=$A$1:$A$2", EN_US_LOCALE, base)).toBe("'My data'!$A$1:$A$2")
		expect(typedRefersTo("=OFFSET($A$1;0;0;COUNTA(Two!$A:$A);1)", COMMA_DECIMAL, base)).toBe(
			"OFFSET('My data'!$A$1,0,0,COUNTA(Two!$A:$A),1)"
		)

		for (const text of ["Two!$A$1", "[1]Two!$A$1", '"$A$1"', "!$A$1", "LOG10(5)*Rates", "0.2"]) {
			expect(typedRefersTo(`=${text}`, EN_US_LOCALE, base)).toBe(text)
		}
	})

	it("reads and shows relative references from the active cell", () => {
		// The file's text is as read from A1, wrapped past the grid's edge.
		expect(typedRefersTo("=S!A1", EN_US_LOCALE, D1)).toBe("S!XFB1")
		expect(typedRefersTo("=A1", EN_US_LOCALE, D1)).toBe("Data!XFB1")
		expect(shownRefersTo(loose("S!XFB1"), EN_US_LOCALE, D1)).toBe("=S!A1")
		expect(shownRefersTo(loose("S!XFB1"), EN_US_LOCALE, E1)).toBe("=S!B1")
		expect(shownRefersTo(loose("SUM(S!XFB1:XFD1,2)"), COMMA_DECIMAL, D1)).toBe("=SUM(S!A1:C1;2)")

		for (const base of [D1, E1]) {
			expect(typedRefersTo("=S!$A$1", EN_US_LOCALE, base)).toBe("S!$A$1")
			expect(shownRefersTo(loose("S!$A$1"), EN_US_LOCALE, base)).toBe("=S!$A$1")
			expect(typedRefersTo(shownRefersTo(loose("!A1"), EN_US_LOCALE, base), EN_US_LOCALE, base)).toBe("!A1")
		}
	})

	it("sends an edited name's own formula while what it refers to was left as shown", () => {
		const entry = { name: "Loose", sheet: null, formula: "s!a1+$B$2" }
		const shown = shownRefersTo(entry, EN_US_LOCALE, D1)

		expect(submittedFormula("Loose", shown, entry, EN_US_LOCALE, D1)).toBe("s!a1+$B$2")
		expect(submittedFormula("Loose", `${shown}+1`, entry, EN_US_LOCALE, D1)).toBe("s!A1+Data!$B$2+1")
		expect(submittedFormula("New", "=$B$2", null, EN_US_LOCALE, D1)).toBe("Data!$B$2")
	})

	it("shows a built-in name's references as written and keeps typed ones absolute: no cell reads them", () => {
		const area = { name: "_xlnm.Print_Area", sheet: 1, formula: "Data!A1:B2" }
		const shown = shownRefersTo(area, EN_US_LOCALE, D1)

		expect(shown).toBe("=Data!A1:B2")
		expect(submittedFormula(area.name, shown, area, EN_US_LOCALE, D1)).toBe("Data!A1:B2")
		expect(submittedFormula(area.name, "=A1:C10", area, EN_US_LOCALE, D1)).toBe("Data!$A$1:$C$10")
		expect(submittedFormula("_xlnm.Print_Titles", "=Data!1:2;A:A", null, COMMA_DECIMAL, D1)).toBe("Data!$1:$2,Data!$A:$A")
		// On the sheet the name belongs to, whichever is shown.
		expect(submittedFormula(area.name, "=A1:C10,Data!E1", area, EN_US_LOCALE, D1, "My sheet")).toBe("'My sheet'!$A$1:$C$10,Data!$E$1")
		expect(submittedFormula("Loose", "=$B$2", null, EN_US_LOCALE, D1, "My sheet")).toBe("Data!$B$2")
		// Renamed to an ordinary name, it is read from the active cell as one.
		expect(submittedFormula("Area", shown, area, EN_US_LOCALE, D1)).toBe("Data!XFB1:XFC2")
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
