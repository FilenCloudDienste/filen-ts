import { describe, expect, it } from "vitest"
import {
	FORMULA_FORMATS,
	TABLE_CONVERT_FORM,
	formulaFormats,
	formulaInstruction,
	suggestedFormula,
	tableConvertCommand,
	tableSortCommand,
	tableSortForm
} from "@/features/preview/components/docxTableDialogs.logic"
import { TABLE } from "@/tests/docxRibbonHarness"

// The Sort, Convert and Formula dialogs' forms and the commands they send.

describe("table dialogs", () => {
	it("sorts by the selection's column, the header row kept while it repeats", () => {
		const form = tableSortForm({ ...TABLE, fromColumn: 1, headerRow: true })

		expect(form).toEqual({ column: 1, kind: "text", descending: false, header: true })
		expect(tableSortCommand({ ...form, kind: "number", descending: true })).toEqual({
			type: "table.sort",
			column: 1,
			kind: "number",
			descending: true,
			header: true
		})
	})

	it("converts with a named separator, one other character, or paragraphs a number a row", () => {
		expect(tableConvertCommand(false, TABLE_CONVERT_FORM)).toEqual({ type: "table.fromText", separator: "tab" })
		expect(tableConvertCommand(true, { ...TABLE_CONVERT_FORM, separator: "other", char: "|" })).toEqual({
			type: "table.toText",
			separator: { char: "|" }
		})
		expect(tableConvertCommand(true, { ...TABLE_CONVERT_FORM, separator: "other", char: "ab" })).toBeNull()
		expect(tableConvertCommand(false, { ...TABLE_CONVERT_FORM, separator: "paragraph", columns: "3" })).toEqual({
			type: "table.fromText",
			separator: "paragraph",
			columns: 3
		})
		expect(tableConvertCommand(false, { ...TABLE_CONVERT_FORM, separator: "paragraph", columns: "0" })).toBeNull()
	})

	it("suggests summing above or to the left and writes the number format as a picture switch", () => {
		expect(suggestedFormula({ ...TABLE, fromRow: 2 })).toBe("=SUM(ABOVE)")
		expect(suggestedFormula({ ...TABLE, fromRow: 0 })).toBe("=SUM(LEFT)")
		expect(formulaInstruction("=SUM(ABOVE)", "#,##0.00")).toBe(' =SUM(ABOVE) \\# "#,##0.00" ')
		expect(formulaInstruction(" =A1*2 ", "")).toBe(" =A1*2 ")
		expect(formulaInstruction("SUM(ABOVE)", "")).toBeNull()
	})

	it("offers number formats with the document's separators", () => {
		expect(formulaFormats(undefined)).toEqual(FORMULA_FORMATS)
		expect(formulaFormats(".")).toEqual(FORMULA_FORMATS)
		expect(formulaFormats(",")).toEqual(["", "0", "0,00", "#.##0", "#.##0,00", "0%", "0,00%", "$#.##0,00;($#.##0,00)"])
	})
})
