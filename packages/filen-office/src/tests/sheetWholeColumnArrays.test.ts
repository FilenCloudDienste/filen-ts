import { HyperFormula } from "hyperformula"
import { describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { engineArrayFormula, engineCellFormula, engineSpillFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { cells, firstTile, openFixture, tileEntry } from "./sheetSessionFixtures"
import { budget } from "./timing"

// Dynamic-array functions over whole columns (UNIQUE(A:A), FILTER(A:C,…), TRIMRANGE(A:A)) read them to the end of the
// sheet's cells, as other functions do. Where Excel's reading of the empty rows below gives the same result, they
// calculate; where it does not (SORT(A:A), TAKE(A:A,-2)), the formula keeps the file's result.

function engine(rows: EngineSheet["rows"]): FormulaEngine {
	return new FormulaEngine([{ name: "S", rows, formulas: [] }], [], false)
}

function cell(text: string): string {
	return engineCellFormula(storedFormula(text)) ?? ""
}

// A1:A4 1, 2, 1, 3 and B1:B4 5, 1, 3, 0.
const DATA: EngineSheet["rows"] = [
	[1, 5],
	[2, 1],
	[1, 3],
	[3, 0]
]

function results(rows: EngineSheet["rows"], formulas: readonly string[]): unknown[] {
	const built = engine(rows)

	try {
		built.set(
			0,
			formulas.map((text, index) => ({ row: 20 + index, col: 12, content: cell(text) }))
		)

		return formulas.map((_, index) => built.result(0, 20 + index, 12).value)
	} finally {
		built.destroy()
	}
}

describe("dynamic-array functions over whole columns", () => {
	it("are given to the engine, as a cell, an array and a spilling formula", () => {
		for (const text of [
			"UNIQUE(A:A)",
			"COUNTA(UNIQUE(A:A))",
			"TRIMRANGE(A:A)",
			"FILTER(A:C,B:B>1)",
			"SORT(A:A)",
			"TAKE(A:A,5)",
			"UNIQUE(1:1)"
		]) {
			const stored = storedFormula(text)

			expect(engineCellFormula(stored)).not.toBeNull()
			expect(engineArrayFormula(stored)).not.toBeNull()
			expect(engineSpillFormula(stored)).not.toBeNull()
		}

		// Literal sizes and blocks past what an array may hold still are not.
		expect(engineSpillFormula(storedFormula("SEQUENCE(1000,1000)"))).toBeNull()
		expect(engineSpillFormula(storedFormula("SORT(A2:B200000)"))).toBeNull()
	})

	it("calculate where the empty rows past the cells add nothing Excel would show", () => {
		expect(
			results(DATA, [
				"ROWS(UNIQUE(A:A))",
				"INDEX(UNIQUE(A:A),3,1)",
				"COUNTA(UNIQUE(A:A))",
				"ROWS(UNIQUE(A:B))",
				"ROWS(TAKE(A:A,3))",
				"ROWS(TRIMRANGE(A:A))",
				"ROWS(FILTER(A:A,B:B>1))",
				"SUM(FILTER(A:A,B:B>1))",
				'SUM(SORT(FILTER(A:A,A:A<>"")))',
				"ROWS(SORT(UNIQUE(A:A)))",
				"COLUMNS(UNIQUE(1:1,TRUE))"
			])
		).toEqual([4, 3, 3, 5, 3, 4, 2, 2, 7, 4, 3])
	})

	it("are not calculated where Excel's empty rows would change the result", () => {
		expect(
			results(DATA, [
				"ROWS(SORT(A:A))",
				"ROWS(TAKE(A:A,-3))",
				"ROWS(TAKE(A:A,50))",
				"ROWS(UNIQUE(A:A,,TRUE))",
				"ROWS(UNIQUE(A:A,TRUE))",
				"ROWS(FILTER(A:A,B:B=0))",
				"ROWS(DROP(A:A,1))"
			])
		).toEqual(Array.from({ length: 7 }, () => "#ERROR!"))
	})

	it("are not calculated through a function that reads errors as values", () => {
		expect(
			results(DATA, [
				'IFERROR(SORT(A:A),"x")',
				"ISERROR(SORT(A:A))",
				'IFERROR(ROWS(TAKE(A:A,-3)),"x")',
				"IFNA(SORT(A:A),0)",
				"ISERR(DROP(A:A,1))",
				"COUNT(SORT(A:A))",
				"ISNUMBER(SORT(A:A))",
				"ERROR.TYPE(SORT(A:A))"
			])
		).toEqual(Array.from({ length: 8 }, () => "#ERROR!"))

		// What reads no empty rest still calculates inside them.
		expect(results(DATA, ['IFERROR(ROWS(UNIQUE(A:A)),"x")', "ISERROR(UNIQUE(A:A))", 'IFERROR(1/0,"x")'])).toEqual([4, false, "x"])
	})

	it("do not reach a result from a branch or fallback it does not take", () => {
		expect(
			results(DATA, [
				"IF(TRUE,1,SORT(A:A))",
				"CHOOSE(1,1,SORT(A:A))",
				"IFERROR(1,SORT(A:A))",
				"IFNA(1,SORT(A:A))",
				"IF(FALSE,SORT(A:A),2)",
				'IF(B1>100,ROWS(SORT(A:A)),"small")',
				"IFS(TRUE,1,FALSE,SORT(A:A))",
				'SWITCH(B1,1,SORT(A:A),5,"five",TAKE(A:A,-1))',
				'SWITCH(B1,1,SORT(A:A),"other")',
				"ISERROR(IF(TRUE,1,SORT(A:A)))",
				"CHOOSE(2.5,SORT(A:A),7)"
			])
		).toEqual([1, 1, 1, 1, 2, "small", 1, "five", "other", false, 7])

		// The branch taken, the fallback needed or a case compared still give the unmodeled error.
		expect(
			results(DATA, [
				"IF(TRUE,SORT(A:A),1)",
				"IFERROR(SORT(A:A),1)",
				"IFERROR(1/0,SORT(A:A))",
				"CHOOSE(2,1,SORT(A:A))",
				'ISERROR(IF(B1>1,SORT(A:A),"x"))',
				'SWITCH(1,ROWS(SORT(A:A)),"a","b")'
			])
		).toEqual(Array.from({ length: 6 }, () => "#ERROR!"))
	})

	it.each([
		{
			text: "SUM(TAKE(TAKE(SORT(FILTER(UNIQUE(B1:B4),ISNUMBER(B1:B4))),3),2))",
			names: ["SORT", "FILTER", "UNIQUE", "ISNUMBER"],
			value: 1
		},
		{
			text: "SUMPRODUCT((Bounded=3)*(INDEX(Bounded,MATCH(1,ISNUMBER(Bounded)*(Bounded=3),0))=3))",
			names: ["INDEX", "MATCH", "ISNUMBER"],
			value: 1
		}
	])("calculate their arrays once over ranges that end with the cells: $text", ({ text, names, value }) => {
		const built = new FormulaEngine([{ name: "S", rows: DATA, formulas: [] }], [{ name: "Bounded", expression: "S!$B$1:$B$4" }], false)
		const spies = names.map(name => {
			const plugin = HyperFormula.getFunctionPlugin(name)
			const method = plugin?.implementedFunctions[name]?.method ?? ""

			return vi.spyOn(plugin?.prototype as unknown as Record<string, () => unknown>, method)
		})

		try {
			built.set(0, [{ row: 20, col: 12, content: cell(text) }])

			expect(built.result(0, 20, 12).value).toBe(value)
			expect(spies.map(spy => spy.mock.calls.length)).toEqual(names.map(() => 1))
		} finally {
			for (const spy of spies) spy.mockRestore()

			built.destroy()
		}
	})

	it("spill a typed formula over its values, and follow the column as it grows", { timeout: 60_000 }, async () => {
		let rows = ""

		for (let r = 1; r <= 6; r++) rows += `<row r="${String(r)}"><c r="A${String(r)}"><v>${String((r % 3) + 1)}</v></c></row>`

		const opened = await openFixture({ sheets: [{ name: "S", body: `<sheetData>${rows}</sheetData>` }] })
		const sheet = opened.info.sheets[0]?.id ?? 0
		const { session } = opened
		const texts = async (col: number, count: number): Promise<(string | undefined)[]> => {
			const tile = await firstTile(session, sheet)

			return Array.from({ length: count }, (_, row) => tileEntry(tile, row, col)?.text)
		}

		expect(
			(
				await session.command({
					type: "cells.set",
					sheet,
					cells: cells([
						[0, 2, "=UNIQUE(A:A)"],
						[0, 3, "=COUNTA(UNIQUE(A:A))"],
						[0, 4, "=TRIMRANGE(A:A)"]
					])
				})
			).ok
		).toBe(true)

		expect(await texts(2, 4)).toEqual(["2", "3", "1", "0"])
		expect(await texts(3, 1)).toEqual(["3"])
		expect(await texts(4, 6)).toEqual(["2", "3", "1", "2", "3", "1"])

		expect((await session.command({ type: "cells.set", sheet, cells: cells([[6, 0, "7"]]) })).ok).toBe(true)
		expect(await texts(2, 5)).toEqual(["2", "3", "1", "7", "0"])
		expect(await texts(3, 1)).toEqual(["4"])
		session.close()
	})

	it("stay fast after a cell lands in the grid's last row", { timeout: 60_000 }, () => {
		const rows: EngineSheet["rows"] = []

		for (let r = 0; r < 2_000; r++) rows.push([r % 50, r % 7])

		const built = engine(rows)

		try {
			const start = performance.now()

			built.set(0, [
				{ row: 0, col: 4, content: cell("COUNTA(UNIQUE(A:A))") },
				{ row: 0, col: 5, content: cell("SUM(FILTER(A:A,B:B=3))") }
			])
			built.set(0, [{ row: 1_048_575, col: 9, content: 1 }])
			built.set(0, [{ row: 3, col: 0, content: 99 }])

			expect(performance.now() - start).toBeLessThan(budget(5_000))
			expect(built.result(0, 0, 4).value).toBe(51)
		} finally {
			built.destroy()
		}
	})

	it("are not calculated over a whole column read past what an array may hold", { timeout: 60_000 }, () => {
		const formulas = ["COUNTA(UNIQUE(A:A))", "SUM(FILTER(A:A,B:B=3))", "ROWS(TAKE(A:A,5))", "ROWS(SORT(A:A))", "SUM(A:A)"]
		const built = engine(DATA)

		try {
			const start = performance.now()

			built.set(
				0,
				formulas.map((text, index) => ({ row: index, col: 4, content: cell(text) }))
			)
			built.set(0, [{ row: 1_048_575, col: 0, content: 7 }])

			expect(performance.now() - start).toBeLessThan(budget(5_000))
			expect(formulas.map((_, index) => built.result(0, index, 4).value)).toEqual(["#ERROR!", "#ERROR!", "#ERROR!", "#ERROR!", 14])
		} finally {
			built.destroy()
		}

		// More filled rows than an array may hold, without the last row.
		const rows: EngineSheet["rows"] = Array.from({ length: 200_001 }, (_, r) => [r])

		expect(results(rows, ["COUNTA(UNIQUE(A:A))", "ROWS(TAKE(A:A,5))"])).toEqual(["#ERROR!", "#ERROR!"])
	})
})
