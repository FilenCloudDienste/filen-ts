import { describe, expect, it } from "vitest"
import { sheetFunction, sheetFunctions } from "@filen/office/core/sheet"
import {
	FUNCTION_CATEGORIES,
	argumentFields,
	entryWithCall,
	functionCall,
	listedFunctions
} from "@/features/spreadsheet/formulas/insertFunction.logic"
import { previewSheetFormula } from "@/locales/en/previewSheet/formula"

// The Insert Function dialog's data: every catalogue category offered and named, the list searched, the argument fields
// a function asks for, and the call the dialog writes.

function entry(name: string) {
	const found = sheetFunction(name)

	if (found === undefined) {
		throw new Error(`no ${name}`)
	}

	return found
}

describe("the Insert Function dialog's data", () => {
	it("offers every category the catalogue has, each with an English name", () => {
		const offered = new Set(FUNCTION_CATEGORIES.map(item => item.category))
		const catalog: Record<string, string> = previewSheetFormula

		for (const fn of sheetFunctions()) {
			expect(offered.has(fn.category), fn.name).toBe(true)
		}

		for (const item of FUNCTION_CATEGORIES) {
			expect(catalog[item.key], item.key).toBeTypeOf("string")
		}
	})

	it("lists a category's functions by name, and a search's matches starting with it first", () => {
		const logical = listedFunctions("logical", "")

		expect(logical.every(fn => fn.category === logical[0]?.category)).toBe(true)
		expect(logical.map(fn => fn.name)).toContain("IF")
		expect(logical.map(fn => fn.name)).toEqual(logical.map(fn => fn.name).toSorted((a, b) => a.localeCompare(b)))

		const found = listedFunctions("all", "sum").map(fn => fn.name)

		expect(found[0]).toBe("SUM")
		expect(found).toContain("DSUM")
		expect(found.indexOf("DSUM")).toBeGreaterThan(found.indexOf("SUMPRODUCT"))
		expect(listedFunctions("all", "no such function")).toEqual([])
	})

	it("asks for each fixed argument, and for a repeating one once more than it was given", () => {
		expect(argumentFields(entry("IF"), []).map(field => [field.id, field.optional])).toEqual([
			["logical_test", false],
			["value_if_true", false],
			["value_if_false", true]
		])

		const sum = entry("SUM")

		expect(argumentFields(sum, []).length).toBe(2)
		expect(argumentFields(sum, ["A1"]).length).toBe(2)
		expect(argumentFields(sum, ["A1", "B1"]).length).toBe(3)
		// A field emptied again takes the extra one back.
		expect(argumentFields(sum, ["A1", "B1", ""]).length).toBe(3)
		expect(argumentFields(sum, ["A1", ""]).length).toBe(2)
		expect(
			argumentFields(
				sum,
				Array.from({ length: 300 }, () => "1")
			).length
		).toBe(sum.maxArgs)
	})

	it("writes the call without trailing empty arguments, keeping omitted ones between", () => {
		expect(functionCall("IF", ["A1>1", "", "0"], ",")).toBe("IF(A1>1,,0)")
		expect(functionCall("SUM", ["A1", " B1 ", "", ""], ";")).toBe("SUM(A1;B1)")
		expect(functionCall("NOW", [], ",")).toBe("NOW()")
	})

	it("puts the call in a new formula, or adds it to the one being typed", () => {
		expect(entryWithCall(null, "SUM(A1)")).toBe("=SUM(A1)")
		expect(entryWithCall("12", "SUM(A1)")).toBe("=SUM(A1)")
		expect(entryWithCall("=", "SUM(A1)")).toBe("=SUM(A1)")
		expect(entryWithCall("=A1*", "SUM(A1)")).toBe("=A1*SUM(A1)")
		expect(entryWithCall("=IF(", "SUM(A1)")).toBe("=IF(SUM(A1)")
		expect(entryWithCall("=A1", "SUM(A1)")).toBe("=A1+SUM(A1)")
	})
})
