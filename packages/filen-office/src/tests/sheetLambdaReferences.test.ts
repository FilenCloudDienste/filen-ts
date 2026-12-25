import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import type { SheetCommandResult, SheetSessionApi } from "../core/sheet/protocol"
import { storedFormula } from "../core/sheet/refs/formulaRefs"
import { calculate, engineRows, results, shownResult, type Typed } from "./sheetEngineFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { cells, firstTile, tileEntry } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// What the names of LET and LAMBDA are bound to, read by the functions that read a reference: the rows a filter or the
// user hides (SUBTOTAL, AGGREGATE), a row or column number, and the function a selector cell chooses for GROUPBY.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

// Rows or columns of the first sheet inserted (`count` above 0) or deleted.
async function moved(session: SheetSessionApi, axis: "rows" | "cols", at: number, count: number): Promise<void> {
	const move = { sheet: 0, axis, at, count: Math.abs(count) }

	ok(await session.command(count > 0 ? { type: "axis.insert", ...move } : { type: "axis.delete", ...move }))
}

// The result of a formula in column A from `row` on, one per row.
async function shown(session: SheetSessionApi, row: number, count: number): Promise<(string | undefined)[]> {
	const tile = await firstTile(session, 0)

	return Array.from({ length: count }, (_, index) => tileEntry(tile, row + index, 0)?.text)
}

// Formulas over A2:C5 (1, 2, 4, 8 beside ones), and what they give with every row shown and with 2 and 8 alone.
const VISIBLE: readonly (readonly [formula: string, all: number, some: number])[] = [
	["SUBTOTAL(109,A2:A5)", 15, 10],
	["SUM(FILTER(A2:A5,MAP(A2:A5,LAMBDA(x,SUBTOTAL(103,x)))=1))", 15, 10],
	["SUM(FILTER(A2:A5,BYROW(A2:A5,LAMBDA(r,SUBTOTAL(103,r)))=1))", 15, 10],
	["SUM(MAP(A2:A5,LAMBDA(x,AGGREGATE(3,5,x))))", 4, 2],
	["SUM(BYROW(A2:C5,LAMBDA(r,SUBTOTAL(103,r))))", 12, 6],
	["SUM(BYCOL(A2:C5,LAMBDA(c,SUBTOTAL(109,c))))", 23, 14],
	["REDUCE(0,A2:A5,LAMBDA(a,x,a+x*SUBTOTAL(103,x)))", 15, 10],
	["MAX(SCAN(0,A2:A5,LAMBDA(a,x,a+x*SUBTOTAL(103,x))))", 15, 10],
	["LET(r,A2,SUBTOTAL(103,r))", 1, 0],
	["LET(r,INDEX(A2:A5,1),SUBTOTAL(103,r))", 1, 0],
	["LET(r,CHOOSE(1,A2:A5,B2:B5),SUBTOTAL(103,r))", 4, 2],
	["LET(r,IF(B2=1,A2:A5,B2:B5),SUBTOTAL(109,r))", 15, 10],
	["LET(r,XLOOKUP(1,A2:A5,A2:A5),SUBTOTAL(103,r))", 1, 0],
	["SUM(MAP(A2:A5,LAMBDA(x,LET(r,XLOOKUP(x,A2:A5,A2:A5),SUBTOTAL(103,r)))))", 4, 2],
	["LET(f,LAMBDA(x,SUBTOTAL(103,x)),SUM(MAP(A2:A5,LAMBDA(c,f(c)))))", 4, 2],
	// Two cells of the same value, one hidden, in calls set aside.
	["LET(f,LAMBDA(me,n,c,IF(n<=0,SUBTOTAL(103,c),me(me,n-1,c))),SUM(MAP(B2:B5,LAMBDA(c,f(f,40,c)))))", 4, 2],
	// Values calculated have no rows.
	["SUM(MAP(SEQUENCE(4),LAMBDA(x,SUBTOTAL(103,x))))", 4, 4]
]

describe("hidden rows read through a LAMBDA's parameter", () => {
	it("are left out as a filter is set, undone and redone", async () => {
		const rows = [
			["n", "one", "one"],
			[1, 1, 1],
			[2, 1, 1],
			[4, 1, 1],
			[8, 1, 1],
			["x"],
			...VISIBLE.map(([f, v]) => [{ f: storedFormula(f), v }])
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody(rows) }] })
		const all = VISIBLE.map(([, value]) => String(value))
		const some = VISIBLE.map(([, , value]) => String(value))
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 0 }

		await session.intent()
		ok(await session.command({ type: "filter.toggle", sheet: 0, range, active: { row: 0, col: 0 } }))
		ok(
			await session.command({
				type: "filter.column",
				sheet: 0,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["2", "8"], blank: false, dates: [] }
			})
		)
		expect(await shown(session, 6, VISIBLE.length)).toEqual(some)

		ok(await session.undo())
		expect(await shown(session, 6, VISIBLE.length)).toEqual(all)

		ok(await session.redo())
		expect(await shown(session, 6, VISIBLE.length)).toEqual(some)
		session.close()
	})

	it("are left out where the user hides them", async () => {
		const [formula, all] = VISIBLE[1] as (typeof VISIBLE)[number]
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["n"], [1], [2], [4], [8], ["x"], [{ f: storedFormula(formula), v: all }]]) }]
		})

		await session.intent()
		ok(await session.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 2, end: 2 }], hidden: true }))
		expect(await shown(session, 6, 1)).toEqual(["13"])
		ok(await session.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 2, end: 2 }], hidden: false }))
		expect(await shown(session, 6, 1)).toEqual(["15"])
		session.close()
	})
})

describe("the place of a cell bound to a name", () => {
	it("is what ROW and COLUMN give", () => {
		expect(
			calculate(
				[
					[1, 10, "=LET(r,A2,ROW(r))", "=LET(r,B2:B3,COLUMN(r))"],
					[2, 20, "=SUM(MAP(A1:A3,LAMBDA(r,ROW(r))))", "=SUM(BYROW(A1:B3,LAMBDA(r,ROW(r))))"],
					[4, 30, "=SUM(BYCOL(A1:B3,LAMBDA(c,COLUMN(c))))", '=LET(r,A2,CELL("address",r))']
				],
				{ stored: true }
			)
		).toEqual({ C1: 2, D1: 2, C2: 6, D2: 6, C3: 3, D3: "$A$2" })
	})
})

describe("the size of a whole column or row bound to a name", () => {
	it("is the grid's, as written alone", () => {
		expect(
			calculate(
				[
					[1, 10, null, "=LET(c,A:B,ROWS(c)+COLUMNS(c))", "=LET(r,$8:$9,COLUMNS(r)+ROWS(r))"],
					[2, 20, null, "=LAMBDA(c,ROWS(c))(A:A)", "=LET(c,A1:B2,ROWS(c)*10+COLUMNS(c))"],
					[3, 30, null, "=LET(c,A1,ROWS(c))", "=LET(c,SEQUENCE(3,2),ROWS(c)*10+COLUMNS(c))"]
				],
				{ stored: true }
			)
		).toEqual({ D1: 1_048_578, E1: 16_386, D2: 1_048_576, E2: 22, D3: 1, E3: 32 })
	})

	it("is the grid's where nothing is filled in it", () => {
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: engineRows(
						[
							["=LET(c,Col,ROWS(c))", "=LET(c,H:H,ROWS(c)+COLUMNS(c))", "=LET(c,Col,ROW(c)*100+COLUMN(c))"],
							["=LET(r,Row,COLUMNS(r))", "=LET(r,Row,ROW(r)*100+COLUMN(r))", "=LAMBDA(c,ROWS(c))(Col)"],
							["=LET(c,Col,SUM(c))", "=LET(c,Col,COUNTA(c))", '=RIGHT(LET(c,Col,CELL("address",c)),4)']
						],
						{ stored: true }
					),
					formulas: []
				}
			],
			[
				{ name: "Col", expression: "S!$H:$H" },
				{ name: "Row", expression: "S!$9:$9" }
			]
		)

		expect([0, 1, 2].map(row => [0, 1, 2].map(col => engine.result(0, row, col).value))).toEqual([
			[1_048_576, 1_048_577, 108],
			[16_384, 901, 1_048_576],
			[0, 0, "$H$1"]
		])
		engine.destroy()
	})
})

describe("the product of blank cells", () => {
	it("is 0, bound to a name or not", () => {
		const formulas = [
			"=PRODUCT(H1)",
			"=PRODUCT(H1:H3)",
			"=PRODUCT(H:H,H1)",
			"=PRODUCT(B1:B2)",
			"=LET(d,H1,PRODUCT(d))",
			"=LET(d,H:H,PRODUCT(d))",
			"=LAMBDA(d,PRODUCT(d))(H1)",
			// With a number among them.
			"=PRODUCT(A1,H1)",
			"=PRODUCT(H1:H3,A1:A2)",
			"=LET(d,A1:B2,PRODUCT(d))",
			"=PRODUCT(TRUE)",
			"=PRODUCT(1/0)"
		]
		const values = calculate([[1, "x"], [1, true], ...formulas.map((formula): [null, null, string] => [null, null, formula])], {
			stored: true
		})

		expect(formulas.map((_, index) => values[`C${String(index + 3)}`])).toEqual([0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, "!#DIV/0!"])
	})
})

describe("the cell a name is bound to", () => {
	it("is read by ISFORMULA, FORMULATEXT and SHEET, following its edits", async () => {
		const formulas = [
			"=SUM(--MAP(A1:A4,LAMBDA(c,ISFORMULA(c))))",
			'=TEXTJOIN("|",FALSE,MAP(A1:A4,LAMBDA(c,IFNA(FORMULATEXT(c),"-"))))',
			"=LET(r,A2,FORMULATEXT(r))",
			"=LET(r,A2,SHEET(r))",
			'=LET(r,"S",SHEET(r))'
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], ["=A1+1"], [3], ["=A1*4"]]) }] })

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(formulas.map((formula, at) => [4 + at, 0, formula])) }))
		expect(await shown(session, 4, 5)).toEqual(["2", "-|=A1+1|-|=A1*4", "=A1+1", "1", "1"])
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells([
					[0, 0, "=2+0"],
					[2, 0, "=1+2"]
				])
			})
		)
		expect(await shown(session, 4, 5)).toEqual(["4", "=2+0|=A1+1|=1+2|=A1*4", "=A1+1", "1", "1"])
		session.close()
	})
})

describe("the cell a function's result refers to", () => {
	it("is read by ISFORMULA, FORMULATEXT, SHEET and SHEETS written over it, following its edits", async () => {
		const formulas = [
			"=ISFORMULA(A1)",
			'=ISFORMULA(INDIRECT("A1"))',
			"=ISFORMULA(OFFSET(A2,-1,0))",
			"=ISFORMULA(INDEX(A1:A2,1))",
			"=ISFORMULA(IF(A2=2,A1,A2))",
			'=IFNA(FORMULATEXT(INDIRECT("A1")),"-")',
			'=SHEET(INDIRECT("T!A1"))',
			'=SHEETS(INDIRECT("A1:B2"))',
			// The sheet a text names, an error, a value.
			'=SHEET(CONCAT("T",""))',
			'=ISFORMULA(INDIRECT("none!A1"))',
			"=ISFORMULA(ABS(A1))",
			// Its own cell is no circle.
			'=ISFORMULA(INDIRECT("A14"))'
		]
		const { session } = await openKeys({
			sheets: [
				{ name: "S", body: sheetBody([[1], [2]]) },
				{ name: "T", body: sheetBody([[1]]) }
			]
		})
		const rest = ["2", "1", "2", "#REF!", "#N/A", "TRUE"]

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(formulas.map((formula, at) => [2 + at, 0, formula])) }))
		expect(await shown(session, 2, 12)).toEqual(["FALSE", "FALSE", "FALSE", "FALSE", "FALSE", "-", ...rest])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "=2-1"]]) }))
		expect(await shown(session, 2, 12)).toEqual(["TRUE", "TRUE", "TRUE", "TRUE", "TRUE", "=2-1", ...rest])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "1"]]) }))
		expect(await shown(session, 2, 12)).toEqual(["FALSE", "FALSE", "FALSE", "FALSE", "FALSE", "-", ...rest])
		session.close()
	})
})

describe("ISFORMULA of a cell", () => {
	const formulas = [
		"ISFORMULA(A3)",
		'IF(ISFORMULA(A3),"calc","typed")',
		"ISFORMULA(OFFSET(A3,0,0))",
		"ISFORMULA(Third)",
		"MyIs(A3)",
		"LET(c,A3,ISFORMULA(c))"
	]
	const calculated = ["TRUE", "calc", "TRUE", "TRUE", "TRUE", "TRUE"]
	const typed = ["FALSE", "typed", "FALSE", "FALSE", "FALSE", "FALSE"]
	const open = async (): Promise<SheetSessionApi> => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([[1], [2], ["=2+2"], [4], [5]]) }],
			workbookTail:
				'<definedNames><definedName name="MyIs">_xlfn.LAMBDA(_xlpm.c,ISFORMULA(_xlpm.c))</definedName><definedName name="Third">S!$A$3</definedName></definedNames>'
		})

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(formulas.map((formula, at) => [7 + at, 0, `=${formula}`])) }))
		expect(await shown(session, 7, formulas.length)).toEqual(calculated)

		return session
	}

	it("follows the cell's edits after rows are inserted above it, between and deleted, and after an undo", async () => {
		for (const [at, by, cell] of [
			[0, 1, 3],
			[5, 1, 2],
			[0, -1, 1]
		] as const) {
			const session = await open()

			await moved(session, "rows", at, by)
			expect(await shown(session, 7 + by, formulas.length)).toEqual(calculated)
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[cell, 0, "99"]]) }))
			expect([at, by, await shown(session, 7 + by, formulas.length)]).toEqual([at, by, typed])
			ok(await session.undo())
			ok(await session.undo())
			expect(await shown(session, 7, formulas.length)).toEqual(calculated)
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[2, 0, "99"]]) }))
			expect([at, by, await shown(session, 7, formulas.length)]).toEqual([at, by, typed])
			session.close()
		}
	})

	it("is an error once the cell is deleted", async () => {
		const session = await open()

		ok(await session.command({ type: "axis.delete", sheet: 0, axis: "rows", at: 2, count: 1 }))
		expect(await shown(session, 6, formulas.length)).toEqual(formulas.map(() => "#REF!"))
		session.close()
	})
})

// An engine over sheet "S" with one defined name.
function withName(rows: readonly (readonly Typed[])[], name: string, expression: string): FormulaEngine {
	return new FormulaEngine([{ name: "S", rows: engineRows(rows, { stored: true }), formulas: [] }], [{ name, expression }])
}

describe("a name bound to a defined name giving one cell", () => {
	it("keeps one value where the defined name picks at random", () => {
		const formulas = ["=LET(p,Pick,p-SUM(p))", "=LET(p,Pick,p-MAX(p))", "=LAMBDA(p,p-SUM(p))(Pick)"]
		const engine = withName(
			Array.from({ length: 30 }, (_, row) => [row + 1, ...formulas]),
			"Pick",
			"INDEX(S!$A$1:$A$30,RANDBETWEEN(1,30))"
		)

		for (let row = 0; row < 30; row++) for (const col of [1, 2, 3]) expect(shownResult(engine.result(0, row, col))).toBe(0)

		engine.destroy()
	})

	it("refers to the cell the defined name gives now, as its input or the rows change", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						[10, 2],
						[20],
						[30],
						...["LET(p,Pos,ROW(p))", "LET(p,Pos,p+ROW(p))", "LET(p,Pos,p-SUM(p))", "ROW(Pos)"].map(f => [
							{ f: storedFormula(f), v: 0 }
						])
					])
				}
			],
			workbookTail: '<definedNames><definedName name="Pos">INDEX(S!$A$1:$A$3,S!$B$1)</definedName></definedNames>'
		})

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "3"]]) }))
		expect(await shown(session, 3, 4)).toEqual(["3", "33", "0", "3"])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "1"]]) }))
		expect(await shown(session, 3, 4)).toEqual(["1", "11", "0", "1"])
		// To another cell of the same value.
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[2, 0, "10"]]) }))
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "3"]]) }))
		expect(await shown(session, 3, 4)).toEqual(["3", "13", "0", "3"])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "1"]]) }))
		expect(await shown(session, 3, 4)).toEqual(["1", "11", "0", "1"])
		ok(await session.command({ type: "axis.insert", sheet: 0, axis: "rows", at: 0, count: 2 }))
		expect(await shown(session, 5, 4)).toEqual(["3", "13", "0", "3"])
		ok(await session.undo())
		expect(await shown(session, 3, 4)).toEqual(["1", "11", "0", "1"])
		session.close()
	})

	it("follows a name defined as another", async () => {
		const formulas = [
			"LET(p,Alias,ROW(p))",
			"LET(p,Alias,p+ROW(p))",
			"LET(p,Alias,SUM(OFFSET(p,0,0,2)))",
			"ROW(Alias)",
			"LET(p,Third,ROW(p))"
		]
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([[10, 1], [10], [10], [7], ...formulas.map(f => [{ f: storedFormula(f), v: 0 }])]) }],
			workbookTail:
				'<definedNames><definedName name="Alias">Pos</definedName><definedName name="Pos">INDEX(S!$A$1:$A$4,S!$B$1)</definedName><definedName name="Third">Alias</definedName></definedNames>'
		})

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "2"]]) }))
		expect(await shown(session, 4, 5)).toEqual(["2", "12", "20", "2", "2"])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "3"]]) }))
		expect(await shown(session, 4, 5)).toEqual(["3", "13", "17", "3", "3"])
		ok(await session.undo())
		expect(await shown(session, 4, 5)).toEqual(["2", "12", "20", "2", "2"])
		session.close()
	})

	it("is no input of A1 for a formula asked whether it gives an array", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["=1+1", 1], [20], [30]]) }],
			workbookTail: '<definedNames><definedName name="Pos">INDEX(S!$A$1:$A$3,S!$B$1)</definedName></definedNames>'
		})

		await session.intent()

		for (const formula of ["=LET(p,Pos,ROW(p))+SUM(B1:B2)", "=ROW(Pos)+SUM(B1:B2)"]) {
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[4, 0, formula]]) }))
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 1, "2"]]) }))
			expect([formula, await shown(session, 0, 5)]).toEqual([formula, ["2", "20", "30", undefined, "4"]])
			ok(await session.undo())
		}

		session.close()
	})

	it("does not search for the cell again in every formula", () => {
		const count = 20_000
		const formulas = 5_000
		const engine = withName(
			Array.from({ length: count }, (_, row) => [
				row + 1,
				row + 0.5,
				row < formulas ? `=LET(q,Rate,q*A${String(row + 1)})` : null,
				row === 0 ? count - 10 : null
			]),
			"Rate",
			"IF(SUM(S!$A$1:$A$20000)>0,XLOOKUP(S!$D$1,S!$A$1:$A$20000,S!$B$1:$B$20000),S!$B$1)"
		)

		expect(engine.result(0, 1, 2).value).toBe((count - 10.5) * 2)

		const started = cpuMs()

		engine.set(0, [{ row: 0, col: 3, content: count - 20 }])
		expect(cpuMs() - started).toBeLessThan(budget(600))
		expect(engine.result(0, 1, 2).value).toBe((count - 20.5) * 2)
		engine.destroy()
	})
})

describe("a name bound to a defined name for a range", () => {
	const names = [
		["Data", "S!$A$2:$A$5"],
		["Alias", "Data"],
		// The whole range, by an empty cell.
		["Part", "INDEX(S!$A$2:$A$5,S!$H$12)"]
	] as const
	const kept: readonly (readonly [formula: (name: string) => string, value: number | string])[] = [
		[name => `LET(d,${name},INDEX(S!$A:$A,ROW(d)+ROWS(d)-1))`, 40],
		[name => `LET(d,${name},ROW(d))`, 2],
		[name => `RIGHT(LET(d,${name},CELL("address",d)),4)`, "$A$2"],
		[name => `LET(d,${name},ROWS(d))`, 4],
		[name => `SUM(OFFSET(${name},0,0,2))`, 30],
		[name => `SUM(${name})`, 100]
	]
	const open = async (): Promise<SheetSessionApi> => {
		const { session } = await openKeys({
			sheets: [
				{ name: "S", body: sheetBody([["n"], [10], [20], [30], [40]]) },
				{ name: "T", body: sheetBody(names.map(([name]) => kept.map(([f, v]) => ({ f: storedFormula(f(name)), v })))) }
			],
			workbookTail: `<definedNames>${names.map(([name, text]) => `<definedName name="${name}">${text}</definedName>`).join("")}</definedNames>`
		})

		await session.intent()

		return session
	}
	const rows = async (session: SheetSessionApi): Promise<(string | undefined)[][]> => {
		const tile = await firstTile(session, 1)

		return names.map((_, row) => kept.map((__, col) => tileEntry(tile, row, col)?.text))
	}
	const each = (...values: readonly string[]): (readonly string[])[] => names.map(() => values)

	it("refers to where the range is as rows and columns are inserted and deleted, and after an undo", async () => {
		const start = each("40", "2", "$A$2", "4", "30", "100")

		for (const [axis, at, count, expected] of [
			["rows", 0, 2, each("40", "4", "$A$4", "4", "30", "100")],
			["rows", 2, 1, each("40", "2", "$A$2", "5", "10", "100")],
			["rows", 8, 1, start],
			["cols", 0, 1, each("40", "2", "$B$2", "4", "30", "100")],
			["rows", 0, -1, each("40", "1", "$A$1", "4", "30", "100")],
			["rows", 1, -1, each("40", "2", "$A$2", "3", "50", "90")]
		] as const) {
			const session = await open()

			expect(await rows(session)).toEqual(start)
			await moved(session, axis, at, count)
			expect([axis, at, count, await rows(session)]).toEqual([axis, at, count, expected])
			ok(await session.undo())
			expect(await rows(session)).toEqual(start)
			ok(await session.redo())
			expect(await rows(session)).toEqual(expected)
			session.close()
		}
	})

	it("refers to the one cell deletions leave of it", async () => {
		const session = await open()

		await moved(session, "rows", 2, -3)
		expect((await rows(session)).slice(0, 2).map(row => [...row.slice(0, 4), row[5]])).toEqual([
			["10", "2", "$A$2", "1", "10"],
			["10", "2", "$A$2", "1", "10"]
		])
		session.close()
	})

	it("does not have every formula reading the range calculated again as the range moves", () => {
		const count = 2_000
		const total = (count * (count + 1)) / 2

		for (const expression of [`S!$A$1:$A$${String(count)}`, `INDEX(S!$A$1:$B$${String(count)},0,1)`]) {
			const engine = withName(
				Array.from({ length: count }, (_, at) => [at + 1, null, `=SUM(Data)+${String(at)}`]),
				"Data",
				expression
			)
			const { evaluator } = (
				engine as unknown as { engine: { evaluator: { recomputeFormulaVertexValue(vertex: unknown): unknown } } }
			).engine
			const calculate = evaluator.recomputeFormulaVertexValue
			let calculated = 0

			engine.set(0, [{ row: 0, col: 0, content: 1 }])
			evaluator.recomputeFormulaVertexValue = function (vertex) {
				calculated++

				return calculate.call(this, vertex)
			}
			expect(engine.insert(0, "rows", 0, 1)).toEqual([])
			expect(calculated).toBeLessThan(10)
			expect(engine.result(0, 2, 2).value).toBe(total + 1)
			engine.set(0, [{ row: 1, col: 0, content: 101 }])
			expect(engine.result(0, 2, 2).value).toBe(total + 101)
			engine.destroy()
		}
	})

	it("is another range where its function gives one as the rows move", async () => {
		const { session } = await openKeys({
			sheets: [
				{ name: "S", body: sheetBody([[1], [2], [3], [4]]) },
				{
					name: "T",
					body: sheetBody([
						[
							{ f: "SUM(Own)", v: 3 },
							{ f: "SUM(Next)", v: 3 }
						]
					])
				}
			],
			workbookTail:
				'<definedNames><definedName name="Next">INDEX(Own,0,1)</definedName><definedName name="Own">INDEX(S!$A:$A,1):INDEX(S!$A:$A,ROW(S!$A$2))</definedName></definedNames>'
		})
		const totals = async (): Promise<(string | undefined)[]> => {
			const tile = await firstTile(session, 1)

			return [0, 1].map(col => tileEntry(tile, 0, col)?.text)
		}

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "10"]]) }))
		expect(await totals()).toEqual(["12", "12"])
		// From row 1 still, now an empty one.
		await moved(session, "rows", 0, 1)
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "100"]]) }))
		expect(await totals()).toEqual(["112", "112"])
		await moved(session, "rows", 1, -1)
		expect(await totals()).toEqual(["102", "102"])
		ok(await session.undo())
		expect(await totals()).toEqual(["112", "112"])
		session.close()
	})

	it("follows its cells once a deletion is undone, one before having taken another range of it", async () => {
		const names = [
			["Either", "IF(S!$A$1&gt;2,S!$B$4:$B$7,S!$C$4:$C$7)"],
			["Total", "IF(S!$A$1&gt;2,SUM(S!$B$4:$B$7),SUM(S!$C$4:$C$7))"]
		] as const
		const { session } = await openKeys({
			sheets: [
				{ name: "S", body: sheetBody([[3], [null], [null], ...[1, 2, 3, 4].map(value => [null, value, value * 100])]) },
				{
					name: "T",
					body: sheetBody([
						[
							{ f: "SUM(Either)", v: 10 },
							{ f: "Total", v: 10 }
						]
					])
				}
			],
			workbookTail: `<definedNames>${names.map(([name, text]) => `<definedName name="${name}">${text}</definedName>`).join("")}</definedNames>`
		})
		const totals = async (): Promise<(string | undefined)[]> => {
			const tile = await firstTile(session, 1)

			return [0, 1].map(col => tileEntry(tile, 0, col)?.text)
		}

		await session.intent()
		await moved(session, "cols", 2, -1)
		await moved(session, "rows", 3, -1)
		ok(await session.undo())
		expect(await totals()).toEqual(["10", "10"])
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[6, 1, "1004"]]) }))
		expect(await totals()).toEqual(["1010", "1010"])
		ok(await session.undo())
		ok(await session.undo())
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "1"]]) }))
		expect(await totals()).toEqual(["1000", "1000"])
		session.close()
	})
})

describe("a range an ordinary formula gets from a LET or a LAMBDA", () => {
	it("is read in the formula's row where it is the formula's value, whole where a function takes it", () => {
		const formulas: readonly (readonly [formula: string, value: unknown])[] = [
			["LET(x,B1:B3,x)", 20],
			["LET(x,1,IF(TRUE,B1:B3))", 20],
			["LET(x,CHOOSE(2,A1:A3,B1:B3),x)", 20],
			["LAMBDA(v,v)(B1:B3)", 20],
			["LET(f,LAMBDA(v,v),f(B1:B3))", 20],
			["IF(TRUE,LET(x,B1:B3,x))", 20],
			["LET(x,A1:B3,x)", "!#VALUE!"],
			// Of an array, its first value.
			["LAMBDA(x,{7,8})(1)", 7],
			["LAMBDA(x,CHOOSE(x,{7,8},1))(1)", 7],
			["LET(x,CHOOSE(1,{7,8},A1),x)", 7],
			["SUM(LAMBDA(x,CHOOSE(x,{7,8},1))(1))", 15],
			["SUM(LAMBDA(v,v)(B1:B3))", 60],
			["LET(x,LET(y,1,B1:B3),SUM(x))", 60],
			["LET(x,IF(TRUE,B1:B3),y,x,SUM(y)+y)", 80]
		]

		for (const [formula, value] of formulas)
			expect([
				formula,
				calculate(
					[
						[1, 10],
						[2, 20, null, `=${formula}`],
						[3, 30]
					],
					{ stored: true }
				)["D2"]
			]).toEqual([formula, value])
	})
})

describe("a defined name whose expression is a LET or a LAMBDA's result", () => {
	it("stands for the whole range, which a formula reads as it does a range", async () => {
		const names = {
			DYN: "_xlfn.LET(_xlpm.n,COUNTA(S!$B$1:$B$4),S!$B$1:INDEX(S!$B$1:$B$4,_xlpm.n))",
			OFF: "_xlfn.LET(_xlpm.n,COUNTA(S!$B$1:$B$4),OFFSET(S!$B$1,0,0,_xlpm.n,1))",
			COL: "_xlfn.LET(_xlpm.d,S!$A$1:$C$4,INDEX(_xlpm.d,,2))",
			PICK: "_xlfn.LET(_xlpm.k,1,IF(_xlpm.k=1,S!$B$1:$B$4,S!$A$1:$A$4))",
			CALLED: "_xlfn.LAMBDA(_xlpm.v,_xlpm.v)(S!$B$1:$B$4)",
			CHOSEN: "IF(TRUE,S!$B$1:$B$4)"
		}
		const formulas = Object.keys(names).flatMap(name => [
			{ f: `SUM(${name})`, v: 100 },
			{ f: `COUNTIF(${name},">10")`, v: 3 },
			{ f: `MATCH(20,${name},0)`, v: 2 }
		])
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([[1, 10, 5], [2, 20, 6], [3, 30, 7], [4, 40, 8], ...formulas.map(cell => [cell])]) }],
			workbookTail: `<definedNames>${Object.entries(names)
				.map(([name, text]) => `<definedName name="${name}">${text}</definedName>`)
				.join("")}</definedNames>`
		})
		const each = (values: readonly string[]): string[] => Object.keys(names).flatMap(() => values)

		await session.intent()
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[3, 1, "41"]]) }))
		expect(await shown(session, 4, formulas.length)).toEqual(each(["101", "3", "2"]))
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[1, 1, "5"]]) }))
		expect(await shown(session, 4, formulas.length)).toEqual(each(["86", "2", "#N/A"]))
		// Typed anew.
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells(formulas.map(({ f }, index) => [4 + index, 0, `=${f}`])) }))
		expect(await shown(session, 4, formulas.length)).toEqual(each(["86", "2", "#N/A"]))
		session.close()
	})
})

describe("a cell bound to a name in a function that leaves out empty, logical and text cells", () => {
	// 10, 20, an empty cell, 50, TRUE and text.
	const DATA: Typed[][] = [
		[2, 10],
		[null, 20],
		[null, null],
		[null, 50],
		[null, true],
		[null, "'7"]
	]

	it("is read as the cell written there", () => {
		const functions = [
			"SUM",
			"COUNT",
			"COUNTA",
			"AVERAGE",
			"AVERAGEA",
			"MAX",
			"MAXA",
			"MIN",
			"MINA",
			"PRODUCT",
			"SUMSQ",
			"STDEV.S",
			"VAR.P",
			"MEDIAN"
		]
		const places = ["B2", "B3", "B5", "B6"]
		const uses = functions.flatMap(name =>
			places.flatMap(place => [
				[`${name}(${place})`, `LET(r,${place},${name}(r))`, `LAMBDA(r,${name}(r))(${place})`],
				[`${name}(A1,${place},9)`, `LET(q,A1,r,${place},${name}(q,(r),9))`, `LAMBDA(q,r,${name}(q,r,9))(A1,${place})`]
			])
		)
		const calculated = (index: number): unknown[] =>
			results(
				DATA,
				uses.map(use => `=${String(use[index])}`),
				{ stored: true }
			)
		const written = calculated(0)

		expect(calculated(1)).toEqual(written)
		expect(calculated(2)).toEqual(written)
	})

	it("is left out as each cell of a range with a gap", () => {
		const formulas: readonly (readonly [formula: string, value: unknown])[] = [
			["SUM(MAP(B1:B4,LAMBDA(x,COUNTA(x))))", 3],
			["SUM(BYROW(B1:B4,LAMBDA(x,COUNTA(x))))", 3],
			["SUM(MAP(B1:B6,LAMBDA(x,COUNT(x))))", 3],
			["REDUCE(1,B1:B4,LAMBDA(a,x,PRODUCT(a,x)))", 10_000],
			["LET(x,A1,y,B3,AVERAGE(x,y))", 2],
			["LET(r,INDEX(B1:B6,5),SUM(r))", 0],
			['LET(r,INDIRECT("B3"),COUNT(r))', 0],
			// A value calculated is no cell.
			["LET(r,B3+0,COUNT(r))", 1],
			["LET(r,TRUE,SUM(r,1))", 2]
		]

		expect(
			results(
				DATA,
				formulas.map(([formula]) => `=${formula}`),
				{ stored: true }
			)
		).toEqual(formulas.map(([, value]) => value))
	})

	it("is one area to AREAS", () => {
		const formulas: readonly (readonly [formula: string, value: unknown])[] = [
			["LET(r,B4,AREAS(r))", 1],
			["LET(r,B1:B4,AREAS(r))", 1],
			["SUM(MAP(B1:B4,LAMBDA(c,AREAS(c))))", 4],
			["LET(r,B4+1,AREAS(r))", "!#VALUE!"]
		]

		expect(
			results(
				DATA,
				formulas.map(([formula]) => `=${formula}`),
				{ stored: true }
			)
		).toEqual(formulas.map(([, value]) => value))
	})
})

describe("a function chosen by a cell", () => {
	it("follows the cell in GROUPBY, as a file stores it", async () => {
		const group = (chosen: string): string => `INDEX(_xlfn.GROUPBY(A1:A4,B1:B4,${chosen}),1,2)`
		const formulas = [
			group('_xlfn.SWITCH(D1,"Sum",_xleta.SUM,"Average",_xleta.AVERAGE)'),
			group('IF(D1="Sum",_xleta.SUM,_xleta.AVERAGE)'),
			group('_xlfn.IFS(D1="Sum",_xleta.SUM,TRUE,_xleta.AVERAGE)'),
			group('CHOOSE(IF(D1="Sum",1,2),_xleta.SUM,_xleta.AVERAGE)'),
			`_xlfn.LET(_xlpm.f,_xlfn.SWITCH(D1,"Sum",_xleta.SUM,_xleta.AVERAGE),${group("_xlpm.f")})`,
			group('IF(D1="Sum",_xlfn.LAMBDA(_xlpm.x,SUM(_xlpm.x)),_xlfn.LAMBDA(_xlpm.x,AVERAGE(_xlpm.x)))')
		]
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([[1, 10, null, "Sum"], [2, 5], [1, 30], [2, 7], ...formulas.map(f => [{ f, v: 40 }])])
				}
			]
		})

		await session.intent()
		expect(await shown(session, 4, formulas.length)).toEqual(formulas.map(() => "40"))
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 3, "Average"]]) }))
		expect(await shown(session, 4, formulas.length)).toEqual(formulas.map(() => "20"))
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 3, "Sum"]]) }))
		expect(await shown(session, 4, formulas.length)).toEqual(formulas.map(() => "40"))
		session.close()
	})
})
