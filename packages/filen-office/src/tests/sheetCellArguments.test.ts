import { afterEach, describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineName } from "../core/sheet/formula/index"
import { engineCellFormula, engineFormula } from "../core/sheet/refs/formulaRefs"
import { calculate, engineRows, shownResult, type Typed } from "./sheetEngineFixtures"
import { sheetBody } from "./sheetKeysFixtures"
import { cells, changeOf, firstTile, openFixture, tileTexts } from "./sheetSessionFixtures"

// Aggregations read one cell reached through a function or a name as they read it written there: text, a logical value
// or nothing in it is left out, as in a range, and not converted as a value typed as the argument.

const NAMES: EngineName[] = [
	{ name: "One", expression: "S!$A$2" },
	{ name: "Alias", expression: "One" },
	{ name: "Idx", expression: "INDEX(S!$A$2:$A$3,1)" },
	{ name: "Off", expression: engineFormula('OFFSET(S!$A$3,0-LEN("x"),0)') },
	{ name: "Inner", expression: "INDEX(Idx,1)" },
	{ name: "Line", expression: engineFormula("INDEX(XLOOKUP(1,S!$B$2:$B$3,S!$A$2:$B$3),1)") }
]

// Each a reference to A2, beside B2:B3 holding 1 and 2.
const REFERENCES = [
	"A2:A2",
	"(A2)",
	"(A2:A2)",
	'INDIRECT("A2")',
	'INDIRECT("One")',
	"INDEX(A2:A3,1)",
	"INDEX(A2:A2,1)",
	"INDEX(A:A,2)",
	'OFFSET(A3,0-LEN("x"),0)',
	"IF(TRUE,A2)",
	"IF(TRUE,INDEX(A2:A3,1),7)",
	"IFS(TRUE,A2)",
	"CHOOSE(1,A2)",
	"SWITCH(1,1,A2)",
	"XLOOKUP(1,B2:B3,A2:A3)",
	"XLOOKUP(1,B2,A2)",
	"INDEX(XLOOKUP(1,B2:B3,A2:B3),1)",
	"XLOOKUP(9,B2:B3,A2:A3,A2)",
	"LET(x,A2,x)",
	"LAMBDA(x,x)(A2)",
	"One",
	"(One)",
	"Alias",
	"Idx",
	"Off",
	"Inner",
	"Line"
]

const AGGREGATIONS = [
	"SUM",
	"SUMSQ",
	"COUNT",
	"COUNTA",
	"AVERAGE",
	"AVERAGEA",
	"MAX",
	"MAXA",
	"MIN",
	"MINA",
	"PRODUCT",
	"STDEV",
	"STDEV.S",
	"STDEV.P",
	"STDEVP",
	"STDEVA",
	"STDEVPA",
	"VAR",
	"VAR.S",
	"VAR.P",
	"VARP",
	"VARA",
	"VARPA",
	"MODE",
	"MODE.SNGL",
	"KURT",
	"COUNTBLANK"
]

const CELLS: [string, Typed][] = [
	["text", "abc"],
	["a number as text", "'7"],
	["TRUE", true],
	["nothing", null],
	["empty text", '=""'],
	["a number", 5],
	["an error", "=1/0"]
]

function engineOf(rows: Typed[][], names: EngineName[] = NAMES): FormulaEngine {
	return new FormulaEngine([{ name: "S", rows: engineRows(rows, { stored: true }), formulas: [] }], names, false, () => undefined)
}

afterEach(() => {
	vi.restoreAllMocks()
})

describe("aggregations of one cell reached through a function or a name", () => {
	for (const [title, cell] of CELLS)
		it(`give what the cell written there gives: ${title}`, () => {
			// Alone, and beside numbers typed.
			const calls = AGGREGATIONS.flatMap(name =>
				(name === "COUNTBLANK" ? [""] : ["", ",4,6"]).map(rest => ({ name, rest, args: ["A2", ...REFERENCES] }))
			)
			const engine = engineOf([
				[null],
				[cell, 1],
				[9, 2],
				...calls.map(({ name, rest, args }) => [null, null, null, ...args.map(arg => `=${name}(${arg}${rest})`)])
			])

			try {
				calls.forEach(({ name, rest, args }, index) => {
					const [direct, ...results] = args.map((_, col) => shownResult(engine.result(0, 3 + index, 3 + col)))

					expect(Object.fromEntries(REFERENCES.map((arg, at) => [`${name}(${arg}${rest})`, results[at]]))).toEqual(
						Object.fromEntries(REFERENCES.map(arg => [`${name}(${arg}${rest})`, direct]))
					)
				})
			} finally {
				engine.destroy()
			}
		})

	it("leave out what a reference's cell holds but a number", () => {
		const read = (cell: Typed) =>
			Object.values(
				calculate(
					[
						[cell, 9],
						[
							'=SUM(INDIRECT("A1"))',
							"=COUNT(INDEX(A1:A2,1))",
							"=COUNTA(IF(TRUE,A1))",
							"=AVERAGE(CHOOSE(1,A1))",
							"=PRODUCT(IF(TRUE,A1),3)"
						]
					],
					{ stored: true }
				)
			)

		expect(read("abc")).toEqual([0, 0, 1, "!#DIV/0!", 3])
		expect(read("'7")).toEqual([0, 0, 1, "!#DIV/0!", 3])
		expect(read(true)).toEqual([0, 0, 1, "!#DIV/0!", 3])
		expect(read(null)).toEqual([0, 0, 0, "!#DIV/0!", 3])
	})

	it("convert a value typed as the argument that a function gives", () => {
		expect(
			calculate(
				[
					["'7", true],
					['=SUM(IF(TRUE,"7"))', '=SUM(CHOOSE(2,A1,"7"))', "=SUM(IF(TRUE,TRUE,A1))", '=SUM(IF(TRUE,"x",A1))'],
					["=SUM(IF(TRUE,A1&A1,A1))", "=COUNT(IF(TRUE,,A1))", '=SUM(XLOOKUP(9,A1:A2,B1:B2,"4"))', "=SUM(LET(x,--A1,x))"]
				],
				{ stored: true }
			)
		).toEqual({ A2: 7, B2: 7, C2: 1, D2: "!#VALUE!", A3: 77, B3: 1, C3: 4, D3: 7 })
	})

	it("read a table's column of one row", () => {
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: engineRows(
						[
							["Amount", "Key"],
							["abc", 1],
							[
								null,
								null,
								"=SUM(INDEX(A2:A2,1,1))",
								"=AVERAGE(XLOOKUP(1,B2:B2,A2:A2))",
								'=COUNT(INDIRECT("A"&ROWS(A1:A2)))',
								"=SUM(A2:INDEX(A2:A2,ROWS(A2:A2)))"
							]
						],
						{ stored: true }
					),
					formulas: []
				}
			],
			[]
		)

		try {
			expect([2, 3, 4, 5].map(col => shownResult(engine.result(0, 2, col)))).toEqual([0, "!#DIV/0!", 0, 0])
		} finally {
			engine.destroy()
		}
	})

	it("add ranges, arrays and their errors as before", () => {
		expect(
			calculate(
				[
					[1, "x", 3],
					[4, 5, true],
					[
						"=SUM(INDEX(A1:C2,1,0))",
						"=SUM(IF(TRUE,A1:C2))",
						"=COUNT(INDEX(A1:C2,0,2))",
						"=SUM(INDEX(A1:C2,9,9))",
						"=COUNT(INDEX(A1:C2,9,9))",
						'=SUM(INDIRECT("A1:C1"),INDEX(A1:A2,2),INDIRECT("C2"),2)',
						"=COUNTA(XLOOKUP(4,A1:A2,A1:C2))"
					],
					['=SUM(INDIRECT("nowhere"))', "=PRODUCT(INDEX(A1:C1,2))", "=PRODUCT(INDEX(A1:C1,3),INDEX(A2:C2,1))"]
				],
				{ stored: true }
			)
		).toEqual({ A3: 4, B3: 13, C3: 1, D3: "!#REF!", E3: 0, F3: 10, G3: 3, A4: "!#REF!", B4: 0, C4: 12 })
	})

	it("follow the cell as it is edited", () => {
		const forms = ["A2", ...REFERENCES]
		const engine = engineOf([
			[null],
			[null, 1],
			[9, 2],
			[null, null, null, ...forms.map(form => `=COUNT(${form})`)],
			[null, null, null, ...forms.map(form => `=COUNTA(${form})`)],
			[null, null, null, ...forms.map(form => `=SUM(${form},1)`)]
		])
		const shown = () => [3, 4, 5].map(row => forms.map((_, col) => shownResult(engine.result(0, row, 3 + col))))
		const all = (...values: unknown[]) => values.map(value => forms.map(() => value))

		try {
			expect(shown()).toEqual(all(0, 0, 1))

			// 0 after nothing, which reads as 0 too, then text reading as the number before it.
			for (const [content, ...expected] of [
				[0, 1, 1, 1],
				[7, 1, 1, 8],
				["'7", 0, 1, 1],
				[null, 0, 0, 1],
				[true, 0, 1, 1],
				["=B3+1", 1, 1, 4]
			] as [Typed, ...number[]][]) {
				engine.set(0, [{ row: 1, col: 0, content: engineRows([[content]], { stored: true })[0]?.[0] ?? null }])
				expect(shown()).toEqual(all(...expected))
			}
		} finally {
			engine.destroy()
		}
	})

	it("follow the cell of a name that picks another name", () => {
		const forms = (cell: string) => [`COUNT(${cell})`, `AVERAGE(${cell})`, `MIN(${cell},10)`, `PRODUCT(${cell},5)`]
		const expressions = [
			"IF(S!$B$4=1,RateLow,RateHigh)",
			"CHOOSE(1,RateLow,RateHigh)",
			"CHOOSE(1,LowAlias,RateHigh)",
			"CHOOSE(1,(RateLow),RateHigh)",
			"IF(1=1,INDEX(RateLow,1),RateHigh)",
			"CHOOSE(1,LowPicked,RateHigh)",
			'IF(1=1,INDIRECT("RateLow"))'
		]

		for (const expression of expressions) {
			// The name alone: another formula reading RateLow would have it followed.
			const names: EngineName[] = [
				{ name: "RateLow", expression: "S!$A$2" },
				{ name: "RateHigh", expression: "S!$A$3" },
				{ name: "LowAlias", expression: "RateLow" },
				{ name: "LowPicked", expression: "IF(1=1,RateLow,RateHigh)" },
				{ name: "Rate", expression }
			]
			const engine = engineOf(
				[[null], [3, 1, ...forms("Rate").map(form => `=${form}`)], [9], [null, 1, ...forms("A2").map(form => `=${form}`)]],
				names
			)
			const shown = (row: number) => [2, 3, 4, 5].map(col => shownResult(engine.result(0, row, col)))

			try {
				expect([expression, shown(1)]).toEqual([expression, [1, 3, 3, 15]])

				for (const [content, expected] of [
					[null, [0, "!#DIV/0!", 10, 5]],
					[0, [1, 0, 0, 0]],
					[null, [0, "!#DIV/0!", 10, 5]],
					["abc", [0, "!#DIV/0!", 10, 5]],
					[0, [1, 0, 0, 0]]
				] as const) {
					engine.set(0, [{ row: 1, col: 0, content }])
					expect([expression, content, shown(1)]).toEqual([expression, content, [...expected]])
					expect(shown(3)).toEqual([...expected])
				}
			} finally {
				engine.destroy()
			}
		}
	})

	it.each([
		["INDEX(One!$A$2:$A$3,1)", "AVERAGE(Rate,C1)", "5"],
		["IF(1=1,One!$A$2)", "MIN(Rate,C1)", "0"]
	])("follow the cell of a name a data table calculates for other values: %s", async (name, formula, zero) => {
		const { session } = await openFixture({
			sheets: [
				{
					name: "One",
					body: sheetBody([["r", null, 10], [0], [9, { f: formula, v: Number(zero) }]]).replace(
						"</sheetData>",
						'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><f t="dataTable" ref="B4:B6" dt2D="0" dtr="0" r1="A2"/><v>0</v></c></row><row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>0</v></c></row><row r="6"><c r="A6"><v>3</v></c><c r="B6"><v>0</v></c></row></sheetData>'
					)
				}
			],
			workbookTail: `<definedNames><definedName name="Rate">${name}</definedName></definedNames>`
		})
		const shown = async () => tileTexts(await firstTile(session, 0)).get("2,1")
		const type = (text: string) => session.command({ type: "cells.set", sheet: 0, cells: cells([[1, 0, text]]) })
		const steps: [string, () => ReturnType<typeof type>, string][] = [
			["cleared", () => type(""), "10"],
			["0", () => type("0"), zero],
			["cleared", () => type(""), "10"],
			["undone", () => session.undo(), zero],
			["cleared", () => type(""), "10"]
		]

		for (const [step, run, expected] of steps) {
			changeOf(await run())
			expect([step, await shown()]).toEqual([step, expected])
		}

		session.close()
	})

	it("follow the cell of a name in SUBTOTAL and AGGREGATE", () => {
		const forms = ["A2", "One", "Alias", "Idx", "IF(1=1,One)", "INDEX(One,1)", "CHOOSE(1,Idx)"].flatMap(form => [
			`=SUBTOTAL(2,${form})`,
			`=SUBTOTAL(3,${form})`,
			`=AGGREGATE(2,6,${form})`
		])
		const engine = engineOf([[null], [null], [9], ...forms.map(form => [null, null, form])])

		try {
			for (const [content, count] of [
				[null, 0],
				[0, 1],
				[null, 0],
				[0, 1]
			] as const) {
				engine.set(0, [{ row: 1, col: 0, content }])
				expect(forms.map((form, at) => [form, shownResult(engine.result(0, 3 + at, 2))])).toEqual(forms.map(form => [form, count]))
			}
		} finally {
			engine.destroy()
		}
	})

	it("follow the cell of a name at the end of a long chain of names", () => {
		const chain: EngineName[] = Array.from({ length: 200 }, (_, index) => ({
			name: `Step_${String(index)}`,
			expression: index === 0 ? "S!$A$2" : `CHOOSE(1,Step_${String(index - 1)})`
		}))
		const engine = engineOf([["=COUNT(Step_199)", "=AVERAGE(Step_199,5)"], [3]], chain)
		const shown = () => [0, 1].map(col => shownResult(engine.result(0, 0, col)))

		try {
			expect(shown()).toEqual([1, 4])

			for (const [content, expected] of [
				[null, [0, 5]],
				[0, [1, 2.5]],
				["abc", [0, 5]]
			] as const) {
				engine.set(0, [{ row: 1, col: 0, content }])
				expect([content, shown()]).toEqual([content, [...expected]])
			}
		} finally {
			engine.destroy()
		}
	})

	it("read a column of one cell in parentheses", () => {
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: engineRows([["=SUM((T!A:A))", "=COUNT((T!A:A))", "=SUM(T!A:A)", "=COUNT(T!A:A)"]], { stored: true }),
					formulas: []
				},
				{ name: "T", rows: [["abc"]], formulas: [] }
			],
			[]
		)

		try {
			expect([0, 1, 2, 3].map(col => shownResult(engine.result(0, 0, col)))).toEqual([0, 0, 0, 0])
		} finally {
			engine.destroy()
		}
	})

	it("search once for an array of values looked up", () => {
		const drawn = vi.spyOn(Math, "random").mockReturnValue(0.1)
		const rows = [
			[1, 5],
			[2, 6]
		]
		const count = (formula: string): [unknown, number] => {
			const before = drawn.mock.calls.length
			const engine = engineOf([...rows, [`=ARRAYFORMULA(${(engineCellFormula(formula) ?? "").slice(1)})`]], [])

			try {
				return [shownResult(engine.result(0, 2, 0)), drawn.mock.calls.length - before]
			} finally {
				engine.destroy()
			}
		}

		expect(count("SUM(RANDARRAY(3,1,1,2,TRUE))")).toEqual([3, 3])

		for (const rest of ["", ",,0", ",0", ",A1", ",,,-1"])
			expect([rest, ...count(`SUM(XLOOKUP(RANDARRAY(3,1,1,2,TRUE),A1:A2,B1:B2${rest}))`)]).toEqual([rest, 15, 3])

		expect(count("SUM(XLOOKUP(9,A1:A2,B1:B2,RANDARRAY(3,1,1,2,TRUE)))")).toEqual([3, 3])
		expect(count("SUM(XLOOKUP(RANDBETWEEN(1,2),A1:A2,B1:B2))")).toEqual([5, 1])
	})

	it("calculate a random argument once", () => {
		const drawn = vi.spyOn(Math, "random").mockReturnValue(0.1)
		const cells: Typed[][] = [["x"], ["y"]]
		const count = (formula: string): number => {
			const before = drawn.mock.calls.length

			expect(calculate([...cells, [formula]], { stored: true })).toEqual({ A3: 0 })

			return drawn.mock.calls.length - before
		}

		expect(count("=RANDBETWEEN(0,1)")).toBe(1)

		for (const name of ["SUM", "PRODUCT", "COUNT", "MAX"])
			for (const form of ["CHOOSE(RANDBETWEEN(1,2),A1,A2)", "INDEX(A1:A2,RANDBETWEEN(1,2))", "IF(RAND()<2,A1,A2)"])
				expect([name, form, count(`=${name}(${form})`)]).toEqual([name, form, 1])
	})
})
