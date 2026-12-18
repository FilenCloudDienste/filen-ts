import { HyperFormula } from "hyperformula"
import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { engineCellFormula, spannedReferences } from "../core/sheet/refs/formulaRefs"
import { budget, cpuMs } from "./timing"

// A sheet as the workbook gives it to the engine: each formula in the engine's text.
function sheet(name: string, rows: EngineSheet["rows"], formulas: EngineSheet["formulas"] = []): EngineSheet {
	const engineText = <T>(value: T): T | string =>
		typeof value === "string" && value.startsWith("=") ? (engineCellFormula(value.slice(1)) ?? value) : value

	return {
		name,
		rows: rows.map(row => row.map(engineText)),
		formulas: formulas.map(cell => ({ ...cell, content: engineText(cell.content) }))
	}
}

function withEngine(sheets: EngineSheet[], check: (engine: FormulaEngine) => void, held?: () => void): void {
	const engine = new FormulaEngine(sheets, [], false, held)

	try {
		check(engine)
	} finally {
		engine.destroy()
	}
}

// The values of a sheet's column C after the engine built, row by row.
function columnC(engine: FormulaEngine, rows: number): unknown[] {
	return Array.from({ length: rows }, (_, row) => engine.result(0, row, 2).value)
}

describe("criteria functions", () => {
	it("count, sum, average and find extremes as Excel's do", () => {
		withEngine(
			[
				sheet("S", [
					["a", 1, '=COUNTIF(A1:A5,"a")'],
					["b", 2, '=SUMIF(A1:A5,"a",B1:B5)'],
					["a", "x", '=AVERAGEIF(A1:A5,"a",B1:B5)'],
					["a", 0, '=COUNTIFS(A1:A5,"a",B1:B5,">0")'],
					[null, 5, '=SUMIFS(B1:B5,A1:A5,"a",B1:B5,"<5")'],
					[null, null, '=MAXIFS(B1:B5,A1:A5,"zz")'],
					[null, null, '=MINIFS(B1:B5,A1:A5,"a")'],
					[null, null, "=AVERAGEIF(B4:B4,0)"],
					[null, null, '=COUNTIFS(A1:A5,"a",B1:B4,">0")'],
					[null, null, '=SUMIF(A1:A5,"")']
				])
			],
			engine => {
				expect(columnC(engine, 10)).toEqual([3, 1, 0.5, 1, 1, 0, 0, 0, "#VALUE!", 0])
			}
		)
	})

	it("give the first error among the cells they add up", () => {
		withEngine(
			[
				sheet("S", [
					["a", "=1/0", '=SUMIF(A1:A2,"a",B1:B2)'],
					["b", 2, '=SUMIF(A1:A2,"b",B1:B2)']
				])
			],
			engine => {
				expect(columnC(engine, 2)).toEqual(["#DIV/0!", 2])
			}
		)
	})

	it(
		"keep no result per range and criterion: a running count over distinct values builds in linear memory",
		{ timeout: budget(20_000) },
		() => {
			const rows = 4000
			const cells: EngineSheet["rows"] = Array.from({ length: rows }, (_, row) => [
				`v${String(row)}`,
				row,
				`=COUNTIF($A$1:A${String(row + 1)},A${String(row + 1)})+SUMIF($A$1:A${String(row + 1)},A${String(row + 1)},$B$1:B${String(row + 1)})`
			])
			const start = cpuMs()

			withEngine([sheet("S", cells)], engine => {
				const elapsed = cpuMs() - start
				const ranges = (
					engine as unknown as {
						readonly engine: {
							readonly dependencyGraph: {
								readonly rangeMapping: { readonly rangeMapping: Map<number, Map<string, unknown>> }
							}
						}
					}
				).engine.dependencyGraph.rangeMapping.rangeMapping
				const vertices = [...(ranges.get(0)?.values() ?? [])] as { readonly criterionFunctionCache: Map<unknown, unknown> }[]
				let cached = 0

				expect(vertices.length).toBeGreaterThan(0)

				for (const vertex of vertices) cached += vertex.criterionFunctionCache.size

				expect(cached).toBe(0)
				expect(engine.result(0, rows - 1, 2).value).toBe(1 + rows - 1)
				expect(elapsed).toBeLessThan(budget(4000))
			})
		}
	)
})

describe("lookups", () => {
	it("build over one shared table without joining its cells again for each formula", { timeout: budget(20_000) }, () => {
		const rows = 5000
		const cells: EngineSheet["rows"] = Array.from({ length: rows }, (_, row) => [
			`v${String(row)}`,
			row,
			`=VLOOKUP(A${String(row + 1)},$A$1:$B$${String(rows)},2,FALSE)+MATCH(A${String(row + 1)},$A$1:$A$${String(rows)},0)+XLOOKUP(A${String(row + 1)},$A$1:$A$${String(rows)},$B$1:$B$${String(rows)})`
		])
		const start = cpuMs()

		withEngine([sheet("S", cells)], engine => {
			const elapsed = cpuMs() - start

			expect(engine.result(0, rows - 1, 2).value).toBe(3 * (rows - 1) + 1)
			expect(elapsed).toBeLessThan(budget(5000))
		})
	})

	it("XMATCH reads a shared table cell by cell, ending at the match", { timeout: budget(20_000) }, () => {
		const rows = 5000
		const cells: EngineSheet["rows"] = Array.from({ length: rows }, (_, row) => [
			`v${String(row)}`,
			row,
			`=XMATCH(A${String(row + 1)},$A$1:$A$${String(rows)})+XMATCH(B${String(row + 1)},$B$1:$B$${String(rows)},0,-1)`
		])
		const start = cpuMs()

		withEngine([sheet("S", cells)], engine => {
			const elapsed = cpuMs() - start

			expect(engine.result(0, rows - 1, 2).value).toBe(2 * rows)
			expect(engine.result(0, 0, 2).value).toBe(2)
			expect(elapsed).toBeLessThan(budget(2000))
		})
	})

	it("XMATCH reads rows, columns and arrays alike", () => {
		withEngine(
			[
				sheet("S", [
					[3, 1, "=XMATCH(2,A1:A4,1)"],
					[2, 2, '=XMATCH("a",A4:B4)'],
					[5, 3, "=XMATCH(4,A1:A4,-1,-1)"],
					[4, "a", "=XMATCH(3,{1,2,3})"],
					[null, null, "=XMATCH(2,A1:B2)"],
					[null, null, '=XMATCH("A",B1:B4)']
				])
			],
			engine => {
				expect(columnC(engine, 6)).toEqual([2, 2, 4, 3, "#VALUE!", 4])
			}
		)
	})
})

describe("text compared with accents and without case", () => {
	it("tells é from e in comparisons, criteria, lookups and UNIQUE", () => {
		withEngine(
			[
				sheet("S", [
					["résumé", 1, '="é"="e"'],
					["resume", 2, '=COUNTIF(A1:A2,"resume")'],
					[null, null, '=MATCH("resume",A1:A2,0)'],
					[null, null, '=VLOOKUP("resume",A1:B2,2,FALSE)'],
					[null, null, '=XLOOKUP("resume",A1:A2,B1:B2)'],
					[null, null, "=ROWS(UNIQUE(A1:A2))"],
					[null, null, '=MATCH("RESUME",A1:A2,0)'],
					[null, null, '="E"="e"'],
					[null, null, '=COUNTIF(A1:A2,"r*")'],
					[null, null, '=MATCH("RÉSUMÉ",A1:A2,0)']
				])
			],
			engine => {
				expect(columnC(engine, 10)).toEqual([false, 1, 2, 2, 2, 2, 2, true, 2, 1])
			}
		)
	})
})

describe("numbers at Excel's 15 digits", () => {
	it("keeps 1.0000000000001 and 1 apart, and 0.1+0.2 equal to 0.3", () => {
		withEngine(
			[
				sheet("S", [
					[1.0000000000001, 1, "=A1-B1"],
					[null, null, "=A1=B1"],
					[null, null, "=A1>B1"],
					[null, null, "=COUNTIF(A1:B1,1)"],
					[null, null, "=0.1+0.2=0.3"],
					[null, null, "=SUM(0.1,0.2)-0.3"]
				])
			],
			engine => {
				const [difference, ...rest] = columnC(engine, 6)

				expect(difference).not.toBe(0)
				expect(rest).toEqual([false, true, 1, true, 0])
			}
		)
	})
})

describe("powers of zero", () => {
	const rows = (): EngineSheet["rows"] =>
		sheet("S", [
			[0, null, "=0^0"],
			[null, null, "=POWER(0,0)"],
			[null, null, "=A1^B1"],
			[null, null, "=POWER(A1,B1)"],
			[null, null, "=0^-1"],
			[null, null, "=POWER(0,-1)"],
			[null, null, "=0^2+POWER(0,3)+2^10+POWER(2,0.5)^2"],
			[null, null, "=(-8)^(1/3)"],
			[null, null, "=SUM({0,1}^{0,0})"]
		]).rows

	it("are #NUM! for 0^0 and #DIV/0! for a negative power, by POWER and ^ alike, as Excel gives them", () => {
		withEngine([{ name: "S", rows: rows(), formulas: [] }], engine => {
			expect(columnC(engine, 9)).toEqual(["#NUM!", "#NUM!", "#NUM!", "#NUM!", "#DIV/0!", "#DIV/0!", 1026, "#NUM!", "#NUM!"])
		})
	})

	it("keep the engine's in a workbook from an .ods file, as LibreOffice gives 0^0 as 1", () => {
		const engine = new FormulaEngine(
			[{ name: "S", rows: rows(), formulas: [] }],
			[],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			true
		)

		try {
			expect(columnC(engine, 4)).toEqual([1, 1, 1, 1])
			expect(columnC(engine, 7)[6]).toBe(1026)
		} finally {
			engine.destroy()
		}
	})
})

describe("Excel's newer error values", () => {
	it("reads a cell holding #NULL!, #CALC! or #GETTING_DATA as that error", () => {
		withEngine(
			[
				sheet("S", [
					["#NULL!", "=ISERROR(A1)", "=ERROR.TYPE(A1)"],
					["#CALC!", "=IFERROR(A2,7)", "=ERROR.TYPE(A2)"],
					["#GETTING_DATA", "=A3", "=ERROR.TYPE(A3)"],
					["#BUSY!", "=ISERR(A4)", "=ERROR.TYPE(A4)"],
					["#FIELD!", "=A5", "=ERROR.TYPE(A5)"]
				])
			],
			engine => {
				expect(columnC(engine, 5)).toEqual([1, 14, 8, "#N/A", 13])
				expect(engine.result(0, 0, 1)).toEqual({ value: true })
				expect(engine.result(0, 1, 1)).toEqual({ value: 7 })
				expect(engine.result(0, 2, 1)).toEqual({ value: "#GETTING_DATA", error: true })
				expect(engine.result(0, 3, 1)).toEqual({ value: true })
				expect(engine.result(0, 0, 0)).toEqual({ value: "#NULL!", error: true })
			}
		)
	})

	it("reads #NULL!, #CALC! and #GETTING_DATA written in formula text as those errors", () => {
		withEngine(
			[
				sheet("S", [
					["=ERROR.TYPE(#NULL!)", "=IFERROR(#CALC!,1)", "=ISERROR(#null!)"],
					["=SUM(#NULL!)", "=ERROR.TYPE(#GETTING_DATA)", "=#GETTING_DATA"],
					["=ERROR.TYPE(#CALC!)", "=IF(TRUE, #BUSY!)", "=ERROR.TYPE(#DIV/0!)"],
					["=ERROR.TYPE( #FIELD!)+0*ERROR.TYPE(#NULL!)"]
				])
			],
			engine => {
				expect(engine.result(0, 0, 0)).toEqual({ value: 1 })
				expect(engine.result(0, 0, 1)).toEqual({ value: 1 })
				expect(engine.result(0, 0, 2)).toEqual({ value: true })
				expect(engine.result(0, 1, 0)).toEqual({ value: "#NULL!", error: true })
				expect(engine.result(0, 1, 1)).toEqual({ value: 8 })
				expect(engine.result(0, 1, 2)).toEqual({ value: "#GETTING_DATA", error: true })
				expect(engine.result(0, 2, 0)).toEqual({ value: 14 })
				expect(engine.result(0, 2, 1)).toEqual({ value: "#BUSY!", error: true })
				expect(engine.result(0, 2, 2)).toEqual({ value: 2 })
				expect(engine.result(0, 3, 0)).toEqual({ value: 13 })
			}
		)
	})

	it("builds and pastes errors typed in lowercase beside a sheet's own name", () => {
		const engine = new FormulaEngine(
			[sheet("S", [["=X+ISERROR(#null!)", "=ISERROR(#div/0!)", "=IFERROR(#calc!,X)"]]), sheet("T", [[1]])],
			[{ name: "X", expression: "1", scope: 0 }],
			false
		)

		try {
			expect(engine.result(0, 0, 0)).toEqual({ value: 2 })
			expect(engine.result(0, 0, 1)).toEqual({ value: true })
			expect(engine.result(0, 0, 2)).toEqual({ value: 1 })
		} finally {
			engine.destroy()
		}

		const hf = HyperFormula.buildFromArray([["=ISERROR(#null!)", "=ISERROR(#div/0!)", "=SUM( #calc!)"]], {
			licenseKey: "gpl-v3"
		})

		try {
			// Adding a sheet's own name, and copying and pasting, find each parsed formula again by its written text.
			hf.addNamedExpression("Y", "=1", 0)
			hf.copy({ start: { sheet: 0, row: 0, col: 0 }, end: { sheet: 0, row: 0, col: 2 } })
			hf.paste({ sheet: 0, row: 1, col: 0 })

			expect([0, 1, 2].map(col => hf.getCellFormula({ sheet: 0, row: 1, col }))).toEqual([
				"=ISERROR(#NULL!)",
				"=ISERROR(#DIV/0!)",
				"=SUM( #CALC!)"
			])
			expect([0, 1].map(col => hf.getCellValue({ sheet: 0, row: 1, col }))).toEqual([true, true])
		} finally {
			hf.destroy()
		}
	})

	it("writes those errors back in formula text as they read, each its own", () => {
		// The engine's patches are installed with the first FormulaEngine.
		withEngine([sheet("S", [[1]])], () => {})

		const engine = HyperFormula.buildFromArray([["=ERROR.TYPE(#NULL!)", "=ERROR.TYPE(#CALC!)", "=SUM( #GETTING_DATA)"]], {
			licenseKey: "gpl-v3"
		})

		try {
			// Moved: the engine keys the moved formulas by their written text.
			engine.addRows(0, [0, 1])
			engine.moveCells({ start: { sheet: 0, row: 1, col: 0 }, end: { sheet: 0, row: 1, col: 2 } }, { sheet: 0, row: 2, col: 1 })

			expect([1, 2, 3].map(col => engine.getCellFormula({ sheet: 0, row: 2, col }))).toEqual([
				"=ERROR.TYPE(#NULL!)",
				"=ERROR.TYPE(#CALC!)",
				"=SUM( #GETTING_DATA)"
			])
			expect([1, 2].map(col => engine.getCellValue({ sheet: 0, row: 2, col }))).toEqual([1, 14])
		} finally {
			engine.destroy()
		}
	})
})

describe("complex-number functions", () => {
	it("write each part at Excel's 15 significant digits", () => {
		withEngine(
			[
				sheet("S", [
					['=IMPOWER("2+3i",3)', '=IMSQRT("1+i")', '=IMREAL(IMPOWER("2+3i",3))'],
					['=COMPLEX(1,1,"j")', '=IMSUM("0.1+0.2i","0.2+0.1i")', '=IMSUB("1+i","1")'],
					['=IMEXP("100+i")', '=IMDIV("1","3")', '=IMPRODUCT("i","i")']
				])
			],
			engine => {
				expect(engine.result(0, 0, 0)).toEqual({ value: "-46+9.00000000000001i" })
				expect(engine.result(0, 0, 1)).toEqual({ value: "1.09868411346781+0.455089860562227i" })
				expect(engine.result(0, 0, 2)).toEqual({ value: -46 })
				expect(engine.result(0, 1, 0)).toEqual({ value: "1+j" })
				expect(engine.result(0, 1, 1)).toEqual({ value: "0.3+0.3i" })
				expect(engine.result(0, 1, 2)).toEqual({ value: "i" })
				expect(engine.result(0, 2, 0)).toEqual({ value: "1.45239589016693E+43+2.26197257860301E+43i" })
				expect(engine.result(0, 2, 1)).toEqual({ value: "0.333333333333333" })
				expect(engine.result(0, 2, 2)).toEqual({ value: "-1" })
			}
		)
	})

	it("read back their own text with Excel's capital exponent", () => {
		withEngine(
			[
				sheet("S", [
					['=IMEXP("100+i")', "=IMREAL(A1)", "=IMAGINARY(A1)"],
					['=IMSUM("1E+2+3E-1i","1e+2")', "=COMPLEX(1E+25,0)", '=IMSUB("1E+25-2E+25i","i")'],
					["=COMPLEX(1234567890123450000,1)", "=COMPLEX(1E+20,0)", "=COMPLEX(0.0000000001,-0.0000001)"],
					["=IMREAL(A3)", "=IMAGINARY(C3)", "=COMPLEX(999999999999999,0.000000001)"]
				])
			],
			engine => {
				expect(engine.result(0, 0, 1)).toEqual({ value: 1.45239589016693e43 })
				expect(engine.result(0, 0, 2)).toEqual({ value: 2.26197257860301e43 })
				expect(engine.result(0, 1, 0)).toEqual({ value: "200+0.3i" })
				expect(engine.result(0, 1, 1)).toEqual({ value: "1E+25" })
				expect(engine.result(0, 1, 2)).toEqual({ value: "1E+25-2E+25i" })
				expect(engine.result(0, 2, 0)).toEqual({ value: "1.23456789012345E+18+i" })
				expect(engine.result(0, 2, 1)).toEqual({ value: "1E+20" })
				expect(engine.result(0, 2, 2)).toEqual({ value: "1E-10-0.0000001i" })
				expect(engine.result(0, 3, 0)).toEqual({ value: 1.23456789012345e18 })
				expect(engine.result(0, 3, 1)).toEqual({ value: -1e-7 })
				expect(engine.result(0, 3, 2)).toEqual({ value: "999999999999999+0.000000001i" })
			}
		)
	})
})

describe("3-D references", () => {
	it("are spelled sheet by sheet as an argument of their own to SUM and its kind", () => {
		const functions = new Set(["SUM", "COUNT"])
		const sheets = ["Data", "Plan", "Mar 1", "Last"]

		expect(spannedReferences("SUM('Data:Mar 1'!A1)*2", sheets, functions)).toBe("SUM(Data!A1,Plan!A1,'Mar 1'!A1)*2")
		expect(spannedReferences("COUNT( Last:Plan!$A$1:B2 ,1)", sheets, functions)).toBe(
			"COUNT( Plan!$A$1:B2,'Mar 1'!$A$1:B2,Last!$A$1:B2 ,1)"
		)
		expect(spannedReferences("A1+1", sheets, functions)).toBe("A1+1")
		expect(spannedReferences("Data:Plan!A1+1", sheets, functions)).toBeNull()
		expect(spannedReferences("SUM(Data:Plan!A1+1)", sheets, functions)).toBeNull()
		expect(spannedReferences("VLOOKUP(1,Data:Plan!A1:B2,2)", sheets, functions)).toBeNull()
		expect(spannedReferences("SUM(Data:May!A1)", sheets, functions)).toBeNull()
		expect(spannedReferences('SUM(Data:Plan!A1,"(")', sheets, functions)).toBe('SUM(Data!A1,Plan!A1,"(")')
		// The engine's text quotes a 3-D reference whole.
		expect(engineCellFormula("SUM(Jan:Mar!A1)")).toBe("=SUM('Jan:Mar'!A1)")
	})

	it("calculate across the sheets between their ends, and follow an edit on one", () => {
		const engine = new FormulaEngine(
			[
				sheet("Jan", [[1], [10]]),
				sheet("Feb", [[2], ["x"]]),
				sheet("Mar", [[3], [30]]),
				sheet("Sum", [["=SUM(Jan:Mar!A1)", "=COUNT(Mar:Jan!A1:A2)", "=AVERAGE(Feb:Mar!A1)"]])
			],
			[],
			false,
			() => undefined
		)

		try {
			expect(engine.result(3, 0, 0)).toEqual({ value: 6 })
			expect(engine.result(3, 0, 1)).toEqual({ value: 5 })
			expect(engine.result(3, 0, 2)).toEqual({ value: 2.5 })

			const changed = engine.set(1, [{ row: 0, col: 0, content: 20 }])

			expect(changed.find(cell => cell.sheet === 3 && cell.col === 0)?.value).toBe(24)
			expect(engine.result(3, 0, 2)).toEqual({ value: 11.5 })
			expect(engine.set(3, [{ row: 1, col: 0, content: "=MAX(Jan:Feb!A2)", fallback: 0 }])[0]?.value).toBe(10)
		} finally {
			engine.destroy()
		}
	})

	it("keep the stored result where Excel takes no 3-D reference", () => {
		const held: string[] = []
		const engine = new FormulaEngine(
			[sheet("Jan", [[1]]), sheet("Feb", [["=Jan:Feb!A1+1"]], [{ row: 0, col: 0, content: "=Jan:Feb!A1+1", fallback: 9 }])],
			[],
			false,
			(sheetIndex, row, col) => held.push(`${String(sheetIndex)}:${String(row)},${String(col)}`)
		)

		try {
			expect(engine.result(1, 0, 0)).toEqual({ value: 9 })
			expect(held).toEqual(["1:0,0"])
		} finally {
			engine.destroy()
		}
	})
})
