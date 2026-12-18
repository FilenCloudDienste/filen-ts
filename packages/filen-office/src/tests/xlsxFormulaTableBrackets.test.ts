import { describe, expect, it } from "vitest"
import { FormulaTable } from "../core/xlsx/model/formulas"
import { FormulaKind } from "../core/xlsx/model/types"

const formula = (text: string) => ({ kind: FormulaKind.NORMAL, text, sharedIndex: -1, ref: null, flags: 0, cellMetadata: -1 })

describe("FormulaTable.holdsBracket", () => {
	it("judges each text and follows text changes", () => {
		const table = new FormulaTable()
		const plain = table.add(formula("SUM(A1:A3)"))
		const structured = table.add(formula("SUM(Rates[Amount])"))
		const quoted = table.addRead(FormulaKind.NORMAL, '"[x]"&A1', -1, null, 0, -1)

		expect(table.holdsBracket(plain)).toBe(false)
		expect(table.holdsBracket(structured)).toBe(true)
		expect(table.holdsBracket(quoted)).toBe(false)

		table.setText(plain, "[@Amount]*2")
		table.set(structured, formula("A1+1"))

		expect(table.holdsBracket(plain)).toBe(true)
		expect(table.holdsBracket(structured)).toBe(false)
		expect(table.holdsBracket(99)).toBe(false)
	})

	it("keeps judgements across growth and judges new formulas", () => {
		const table = new FormulaTable()

		expect(table.holdsBracket(table.add(formula("[@A]")))).toBe(true)

		for (let i = 0; i < 200; i++) table.add(formula(i % 2 === 0 ? "A1" : "T[B]"))

		expect(table.holdsBracket(0)).toBe(true)
		expect(table.holdsBracket(1)).toBe(false)
		expect(table.holdsBracket(2)).toBe(true)

		table.compact()

		expect(table.holdsBracket(200)).toBe(true)
	})
})
