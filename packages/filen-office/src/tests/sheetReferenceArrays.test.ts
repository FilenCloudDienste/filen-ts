import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import type { IndirectHost } from "../core/sheet/formula/functions/indirect"
import type { SheetCommandResult, SheetSessionApi } from "../core/sheet/protocol"
import { engineSpillFormula } from "../core/sheet/refs/formulaRefs"
import { calculate, engineRows, results, shownResult, type Typed } from "./sheetEngineFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { cells, firstTile, tileEntry } from "./sheetSessionFixtures"

// OFFSET and INDIRECT given arrays of shifts or texts (a reference for each), OFFSET with a negative height or width, and
// INDIRECT naming a table.

const STORED = { stored: true }

const DATA: Typed[][] = [
	[1, "x", 5],
	[2, "y", 6],
	[3, "x", 7],
	[4, "z", 8]
]

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`)
}

async function shown(session: SheetSessionApi, row: number, cols: readonly number[]): Promise<(string | undefined)[]> {
	const tile = await firstTile(session, 0)

	return cols.map(col => tileEntry(tile, row, col)?.text)
}

describe("OFFSET and INDIRECT given an array", () => {
	it("give SUBTOTAL and AGGREGATE a reference for each of its values", () => {
		expect(
			results(
				DATA,
				[
					"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(A1:A4)-ROW(A1),0)))",
					'=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(A1:A4)-ROW(A1),0,1))*(B1:B4="x"))',
					'=SUMPRODUCT(SUBTOTAL(3,OFFSET(A1,ROW(A1:A4)-ROW(A1),0,1)),--(B1:B4="x"))',
					'=SUMPRODUCT(SUBTOTAL(9,INDIRECT("A"&ROW(A1:A4))))',
					// Running totals: 1, 3, 6 and 10.
					"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,0,0,ROW(A1:A4))))",
					"=SUMPRODUCT(AGGREGATE(9,5,OFFSET(A1,ROW(A1:A4)-ROW(A1),0)))",
					// A row of references and a column of them: each with each, and A4 with every one.
					"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,{0,1},0),A4,OFFSET(A1,{0;1},0)))",
					// One of them off the grid.
					"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,A1:A4-2,0)))"
				],
				STORED
			)
		).toEqual([10, 4, 2, 10, 20, 10, 28, "!#REF!"])
	})

	it("give AGGREGATE in an ordinary formula the first of its results", () => {
		expect(results(DATA, ["=AGGREGATE(9,6,OFFSET(A1,ROW(A2:A4)-1,0))", "=AGGREGATE(9,6,A1:A4)"], STORED)).toEqual([2, 10])
	})

	it("calculate again when a cell one of the references reaches changes", () => {
		const engine = new FormulaEngine(
			[
				{
					name: "S",
					rows: engineRows([...DATA, ["=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(B1:B4)-ROW(B1),0)))"]], STORED),
					formulas: []
				}
			],
			[]
		)

		try {
			expect(engine.result(0, 4, 0).value).toBe(10)
			engine.set(0, [{ row: 2, col: 0, content: 30 }])
			expect(engine.result(0, 4, 0).value).toBe(37)
		} finally {
			engine.destroy()
		}
	})

	it("record what adjoining references read as one block", () => {
		const formulas = [
			"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,ROW(B1:B4)-ROW(B1),0)))",
			'=SUMPRODUCT(SUBTOTAL(9,INDIRECT("C"&5-ROW(B1:B4))))',
			"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,0,0,ROW(B1:B4))))",
			"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,{0;1;2;3},{0,1,2})))",
			"=SUMPRODUCT(SUBTOTAL(9,OFFSET(A1,{0,2,3},0)))"
		]
		const rows = engineRows([...DATA, ...formulas.map(formula => [null, null, null, null, formula])], STORED)
		const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [])
		const block = (startRow: number, startCol: number, endRow: number, endCol: number) => ({
			sheet: 0,
			startRow,
			startCol,
			endRow,
			endCol
		})

		try {
			engine.set(0, [{ row: 2, col: 0, content: 30 }])
			expect(formulas.map((_, index) => engine.result(0, 4 + index, 4).value)).toEqual([37, 26, 1 + 3 + 33 + 37, 37 + 26, 35])

			const readers = [...(engine as unknown as { readonly indirect: IndirectHost }).indirect.readers()]

			expect(formulas.map((_, index) => readers.find(({ address }) => address.row === 4 + index)?.reads)).toEqual([
				[block(0, 0, 3, 0)],
				[block(0, 2, 3, 2)],
				[block(0, 0, 3, 0)],
				[block(0, 0, 3, 2)],
				[block(0, 0, 0, 0), block(2, 0, 3, 0)]
			])
		} finally {
			engine.destroy()
		}
	})

	it("keep one value for an array of one, and an ordinary formula's own row of a range", () => {
		const cells = calculate(
			[
				[1, "=SUMPRODUCT(SUM(OFFSET(A1,ROW(A2:A2)-ROW(A1),0)))", "=OFFSET(A1,A1:A3-1,0)"],
				[2, null, "=OFFSET(A1,A1:A3-1,0)"],
				[3, "A2", null],
				[null, "A3", "=INDIRECT(B3:B4)"]
			],
			STORED
		)

		expect([cells["B1"], cells["C1"], cells["C2"], cells["C4"]]).toEqual([2, 1, 2, 3])
	})

	it("keep the file's result where what reads them takes no array of references", async () => {
		const formulas = [
			{ f: 'SUMPRODUCT(SUMIF(OFFSET(A1,ROW(A1:A4)-ROW(A1),0),">0"))', v: 10 },
			{ f: 'SUMPRODUCT(SUMIF(INDIRECT("A"&ROW(A1:A4)),">0"))', v: 10 },
			{ f: 'SUMPRODUCT(N(INDIRECT("A"&{1,2,3})))', v: 6 },
			{ f: "SUMPRODUCT(N(OFFSET(A1,{0,1,2},0)))", v: 6 }
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [2], [3], [4], formulas]) }] })

		await session.intent()
		expect(await shown(session, 4, [0, 1, 2, 3])).toEqual(["10", "10", "6", "6"])
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(9), cols: Uint16Array.of(0), inputs: ["1"] }
			})
		)
		expect(await shown(session, 4, [0, 1, 2, 3])).toEqual(["10", "10", "6", "6"])
		session.close()
	})
})

describe("OFFSET with a negative height or width", () => {
	it("reaches up and left of the cell it is moved to", () => {
		expect(
			results(
				DATA,
				[
					"=SUM(OFFSET(A4,0,0,-3,1))",
					"=SUM(OFFSET(A4,0,0,-3))",
					"=SUM(OFFSET(A4,0,0,-A3))",
					"=SUM(OFFSET(C2,0,0,1,-3))",
					"=SUM(OFFSET(C2,1,0,-2,-3))",
					"=SUM(OFFSET(A4,0,0,0))",
					"=SUM(OFFSET(A4,0,0,-A1/2))",
					"=SUM(OFFSET(A2,0,0,-3))"
				],
				STORED
			)
		).toEqual([9, 9, 9, 8, 18, "!#REF!", "!#REF!", "!#REF!"])
	})

	it("finds its own cell among what it reaches as a circle", () => {
		expect(calculate([[1], ["=SUM(OFFSET(A3,0,0,-A1-1))"], [3]], STORED)["A2"]).toBe("!#CYCLE!")
	})
})

describe("a formula typed over a reference holding A1", () => {
	it("reads all of it, and finds a circle in its own cell alone", async () => {
		const formulas = [
			'=INDIRECT("A1:A3")',
			null,
			null,
			'=SUM(LEN(INDIRECT("A1:A3")))',
			"=SUM(LEN(OFFSET(A1,0,0,COUNT(A1:A3))))",
			'=SUM(LEN(INDIRECT("D1:D9")))'
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [2], [3]]) }] })

		await session.intent()

		for (const [row, formula] of formulas.entries())
			if (formula !== null)
				ok(
					await session.command({
						type: "cells.set",
						sheet: 0,
						cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(3), inputs: [formula] }
					})
				)

		expect((await Promise.all(formulas.map((_, row) => shown(session, row, [3])))).flat()).toEqual(["1", "2", "3", "3", "3", "0"])
		session.close()
	})
})

describe("INDIRECT naming a table", () => {
	it("asks for what is no reference and no defined name, and reads the reference it is given", () => {
		const asked: string[] = []
		const table: NonNullable<IndirectHost["table"]> = (text, formula) => {
			asked.push(`${text} ${String(formula.row)}`)

			return text === "Sales[Amount]" ? { text: "$A$1:$A$4", sheet: 0 } : text === "Sales[@Amount]" ? null : undefined
		}
		const formulas = [
			'=SUM(INDIRECT("Sales["&B1&"]"))',
			'=SUM(INDIRECT("Sales["&B1&"]",FALSE))',
			'=SUM(INDIRECT("Alias"))',
			'=SUM(INDIRECT("Sales[@"&B1&"]"))',
			'=SUM(INDIRECT("Other["&B1&"]"))',
			'=SUM(INDIRECT("A1:A"&LEN(B1)-2))'
		]
		const rows = engineRows([...DATA.map(([number]) => [number ?? null, null, null]), ...formulas.map(formula => [formula])], STORED)
		const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [{ name: "Alias", expression: "Sales[Amount]" }])

		try {
			Object.assign((engine as unknown as { readonly indirect: IndirectHost }).indirect, { table })
			engine.set(0, [{ row: 0, col: 1, content: "Amount" }])
			// The name's formula reads no cell the edit changed.
			engine.set(0, [{ row: 6, col: 0, content: rows[6]?.[0] ?? null }])
			expect(formulas.map((_, index) => shownResult(engine.result(0, 4 + index, 0)))).toEqual([10, 10, 10, "!#ERROR!", "!#REF!", 10])
			expect(asked).not.toContain("A1:A4 9")

			// A cell of the table is read as any other's.
			engine.set(0, [{ row: 3, col: 0, content: 40 }])
			expect(engine.result(0, 4, 0).value).toBe(46)
		} finally {
			engine.destroy()
		}
	})
})

describe("a formula typed over an array of references", () => {
	const typed = async (session: SheetSessionApi, row: number, input: string): Promise<void> => {
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(3), inputs: [input] }
			})
		)
	}
	const column = async (session: SheetSessionApi): Promise<(string | undefined)[]> =>
		(await Promise.all([5, 6, 7].map(row => shown(session, row, [3])))).flat().map(text => text ?? "")

	it("shows an error where it is not calculated, over nothing the cell spilled before", async () => {
		for (const formula of ['=SUM(N(INDIRECT("A"&A1:A3)))', '=SUMPRODUCT(SUMIF(OFFSET(A1,ROW(A1:A4)-1,0),">0"))', "=TAKE(A:A,-2)"]) {
			for (const before of [null, "7", "=SEQUENCE(3)"]) {
				const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [2], [3], [4]]) }] })

				await session.intent()
				if (before !== null) await typed(session, 5, before)
				await typed(session, 5, formula)
				expect(await column(session)).toEqual(["#ERROR!", "", ""])
				await typed(session, 0, "9")
				expect(await column(session)).toEqual(["#ERROR!", "", ""])
				ok(await session.undo())
				ok(await session.undo())
				expect(await column(session)).toEqual(before === "=SEQUENCE(3)" ? ["1", "2", "3"] : [before ?? "", "", ""])
				session.close()
			}
		}
	})

	it("keeps the file's result where the same one is given again, not where another is", () => {
		const text = engineSpillFormula('SUM(N(INDIRECT("A"&A1:A3)))') ?? ""
		const spill = { rows: 1, cols: 1 }
		const engine = new FormulaEngine(
			[{ name: "S", rows: [[1, null, text], [2], [3]], formulas: [{ row: 0, col: 2, content: text, fallback: 6, spill }] }],
			[]
		)

		try {
			// Held as the engine was built, then with its formula beside.
			for (let index = 0; index < 2; index++) {
				engine.set(0, [{ row: 0, col: 2, content: text, spill }])
				expect(engine.result(0, 0, 2).value).toBe(6)
			}

			engine.set(0, [{ row: 0, col: 2, content: engineSpillFormula('SUM(N(INDIRECT("A"&A1:A2)))') ?? "", spill }])
			expect(shownResult(engine.result(0, 0, 2))).toBe("!#ERROR!")
		} finally {
			engine.destroy()
		}
	})

	// A file whose C1 spills over C1:C3 with `formula`, 1, 2 and 3 kept.
	const spilling = async (formula: string): Promise<Uint8Array> => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [2], [3], [null, null, null, "=SUM(C1:C3)"]]) }] })

		await session.intent()
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(2), inputs: ["=SEQUENCE(3)"] }
			})
		)

		const saved = await session.save()

		session.close()

		if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

		const files = unzipSync(saved.bytes)
		const sheet = "xl/worksheets/sheet1.xml"
		const xml = strFromU8(files[sheet] as Uint8Array)

		expect(xml).toContain('ref="C1:C3">_xlfn.SEQUENCE(3)</f>')
		files[sheet] = strToU8(xml.replace("_xlfn.SEQUENCE(3)", formula))

		return zipSync(files)
	}

	it("keeps the file's results where a cell is given the formula it has", async () => {
		const { session } = await openKeys(await spilling('N(INDIRECT("A"&amp;S!A1:A3))'))
		const cells = async (): Promise<(string | undefined)[]> =>
			[...(await Promise.all([0, 1, 2].map(row => shown(session, row, [2])))), await shown(session, 3, [3])].flat()
		const give = async (input: string): Promise<void> => {
			ok(
				await session.command({
					type: "cells.set",
					sheet: 0,
					cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(2), inputs: [input] }
				})
			)
		}

		await session.intent()
		expect(await cells()).toEqual(["1", "2", "3", "6"])
		await give('=N(INDIRECT("A"&S!A1:A3))')
		expect(await cells()).toEqual(["1", "2", "3", "6"])

		// The formula and results as they were, and calculated by Excel as it opens the file.
		const saved = await session.save()

		if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

		const files = unzipSync(saved.bytes)

		expect(strFromU8(files["xl/worksheets/sheet1.xml"] as Uint8Array)).toMatch(
			/<c r="C1"[^>]*><f t="array" ref="C1:C3">N\(INDIRECT\("A"&amp;S!A1:A3\)\)<\/f><v>1<\/v><\/c>/
		)
		expect(strFromU8(files["xl/workbook.xml"] as Uint8Array)).toContain('fullCalcOnLoad="1"')

		// Edits after it leave it, an undo gives what it was, and another formula there is not taken for it.
		await typed(session, 8, "1")
		await give('=N(INDIRECT("A"&S!A1:A3))')
		expect(await cells()).toEqual(["1", "2", "3", "6"])
		await give('=N(INDIRECT("A"&S!A1:A2))')
		expect(await cells()).toEqual(["#ERROR!", undefined, undefined, "6"])
		ok(await session.undo())
		expect(await cells()).toEqual(["1", "2", "3", "6"])
		ok(await session.undo())
		ok(await session.undo())
		ok(await session.undo())
		expect(await cells()).toEqual(["1", "2", "3", "6"])
		session.close()
	})

	it("reads all of them where no range stands in its text", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, "1:3"], [5], [3]]) }] })

		await session.intent()
		await typed(session, 5, "=SUM(ROW(OFFSET(A1,0,0,3)))")
		await typed(session, 6, "=SUM(ROW(INDIRECT(B1)))")
		await typed(session, 7, "=SUM(SUBTOTAL(9,OFFSET(A1,{0,1,2},0)))")
		expect(await column(session)).toEqual(["6", "6", "9"])
		// One holding A1, which stands for no cell of the formula being typed.
		await typed(session, 5, "=SUM(LEN(OFFSET(A1,0,0,A3)))")
		expect((await column(session))[0]).toBe("3")
		session.close()
	})

	it("reads all the rows of a defined name bound by LET or LAMBDA", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["n"], [10], [20], [30]]) }],
			workbookTail:
				'<definedNames><definedName name="Data">S!$A$2:$A$4</definedName><definedName name="Top">S!$A$2</definedName></definedNames>'
		})

		await session.intent()

		for (const [formula, below] of [
			["=LET(d,Data,SUM(ROW(d)))", ["9", "", ""]],
			["=LET(d,Data,MAX(ROW(d)))", ["4", "", ""]],
			["=LET(d,Data,q,d,SUM(ROW( (q) )))", ["9", "", ""]],
			["=LAMBDA(d,SUM(ROW(d)))(Data)", ["9", "", ""]],
			["=LET(d,Data,SUM(COLUMN(d)))", ["1", "", ""]],
			["=LET(d,Data,ROW(d)-MIN(ROW(d))+1)", ["1", "2", "3"]],
			["=LET(d,Top,ROW(d))", ["2", "", ""]]
		] as const) {
			await typed(session, 5, formula)
			expect([formula, await column(session)]).toEqual([formula, below])
		}

		session.close()
	})

	it("leaves an array a defined name holds as it is, also when calculated again", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([[10], [20], [30]]) }],
			workbookTail: '<definedNames><definedName name="Weights">{0.2;0.3;0.5}</definedName></definedNames>'
		})
		const typed = [
			"=SUMPRODUCT(OFFSET(A1,0,0,3)*Weights)",
			'=SUMPRODUCT(Weights*INDIRECT("A1:A3"))',
			"=SUMPRODUCT(A1:A3*Weights)",
			"=LET(w,Weights,a,OFFSET(A1,0,0,3),SUMPRODUCT(w*a)+SUM(w*2)-SUM(w+w))",
			"=SUMPRODUCT(IF(A1>0,Weights,0)*A1:A3)",
			"=SUMPRODUCT(SORT(Weights)*A1:A3)",
			"=SUM(Weights)"
		]
		const cols = typed.map((_, index) => 2 + index)

		await session.intent()

		for (const [index, formula] of typed.entries())
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 2 + index, formula]]) }))

		expect(await shown(session, 0, cols)).toEqual(["23", "23", "23", "23", "23", "23", "1"])

		for (const [value, result] of [
			["11", "23.2"],
			["15", "24"]
		] as const) {
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, value]]) }))
			expect(await shown(session, 0, cols)).toEqual([result, result, result, result, result, result, "1"])
		}

		session.close()
	})

	it("shows an error past what an array holds, not its first number", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1]]) }] })

		await session.intent()
		await typed(session, 5, '=ROW(INDIRECT("A:A"))')
		await typed(session, 6, '=SUM(ROW(INDIRECT("1:250000")))')
		await typed(session, 7, '=MIN(ROW(INDIRECT("A:A")))')
		expect(await column(session)).toEqual(["#ERROR!", "#ERROR!", "1"])
		session.close()
	})

	it("finds no circle where LET gives the rows it stands in for their place", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1], [2], [3]]) }] })

		await session.intent()

		for (const [formula, value] of [
			['=ROW(LET(r,INDIRECT("6:6"),r))', "6"],
			['=ROWS(LET(r,INDIRECT("4:8"),r))', "5"],
			['=SUM(ROW(LET(n,8,r,INDIRECT("4:"&n),q,r,q)))', "30"],
			['=LET(r,INDIRECT("4:8"),SUM(ROW(r)))', "30"],
			['=LET(r,INDIRECT("4:8"),ROWS(r)+COLUMN(A1))', "6"],
			// What its cells hold is read, the formula's own among them.
			['=LET(r,INDIRECT("4:8"),ROWS(r)+SUM(r))', "0"]
		] as const) {
			await typed(session, 5, formula)
			expect([formula, (await column(session))[0]]).toEqual([formula, value])
		}

		session.close()
	})
})

describe("a running total over the rows up to its own", () => {
	it("is an ordinary formula where SUMPRODUCT takes the row numbers, which a sort moves and a table takes", async () => {
		const formulas = [
			"=SUMPRODUCT(A$2:A$4,--(ROW(A$2:A$4)<=ROW()))",
			"=SUMPRODUCT(--(ROW(A$2:A$4)<ROW()))",
			'=SUMPRODUCT(ROW(INDIRECT("1:3"))*2)'
		]
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([["n"], [3], [1], [2]]) }] })
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 3 }

		await session.intent()
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells([1, 2, 3].flatMap(row => formulas.map((formula, at): [number, number, string] => [row, 1 + at, formula])))
			})
		)
		expect(await Promise.all([1, 2, 3].map(row => shown(session, row, [1, 2, 3])))).toEqual([
			["3", "0", "12"],
			["4", "1", "12"],
			["6", "2", "12"]
		])

		// Beside row numbers wanted one for each row, it spills.
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[5, 0, "=ROW(A$2:A$3)+SUMPRODUCT(ROW(A$2:A$3))"]]) }))
		expect((await Promise.all([5, 6].map(row => shown(session, row, [0])))).flat()).toEqual(["7", "8"])

		ok(
			await session.command({
				type: "sort.apply",
				sheet: 0,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			})
		)
		expect((await Promise.all([1, 2, 3].map(row => shown(session, row, [0, 1])))).map(row => row.join())).toEqual(["1,1", "2,3", "3,6"])
		ok(await session.command({ type: "table.create", sheet: 0, range, header: true }))
		session.close()
	})
})

describe("a formula over a range it makes or a name stands for", () => {
	const open = async (): Promise<SheetSessionApi> => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([["n", "v"], [10, 1], [20, 2], [30, 3], [40, 4], [], ["k", "f"], [3, null], [2, null]])
				}
			],
			workbookTail: '<definedNames><definedName name="Data">S!$A$2:$A$5</definedName></definedNames>'
		})

		await session.intent()

		return session
	}
	const typed = async (session: SheetSessionApi, formula: string): Promise<string | undefined> => {
		ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[7, 1, formula]]) }))

		return (await shown(session, 7, [1]))[0]
	}
	// Whether the formula typed is stored as a dynamic array.
	const dynamic = async (session: SheetSessionApi): Promise<boolean> => {
		const saved = await session.save()

		if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

		return /<c r="B8"[^>]* cm="1"[^>]*><f t="array"/.test(strFromU8(unzipSync(saved.bytes)["xl/worksheets/sheet1.xml"] as Uint8Array))
	}
	const range = { startRow: 6, startCol: 0, endRow: 8, endCol: 1 }
	const sort = {
		type: "sort.apply",
		sheet: 0,
		range,
		orientation: "rows",
		header: true,
		caseSensitive: false,
		keys: [{ index: 0, descending: false }]
	} as const

	it("is an ordinary formula where that shows the same, which a sort moves and a table takes", async () => {
		// true: a dynamic array, as with the range itself where the name stands for it.
		for (const [formula, value, array = false] of [
			["=LET(d,Data,SUMPRODUCT((MOD(ROW(d),2)=0)*d))", "40", true],
			["=LET(d,Data,LOOKUP(2,1/(d>10),ROW(d)))", "5"],
			["=LET(d,Data,AGGREGATE(14,6,ROW(d)/(d>10),1))", "5"],
			// As SUMPRODUCT(IF(Data>10,Data,0)), its text holding no range.
			["=LET(d,Data,SUMPRODUCT(IF(ROW(d)>2,d,0)))", "90", true],
			// IFS with nothing lifted beside it.
			["=SUMPRODUCT(IFS(OFFSET(A$2:A$5,0,0)>20,1,TRUE,0))", "2"],
			["=LET(d,A$2:A$5,AGGREGATE(14,6,IFS(ROW(d)>2,d,TRUE,0),1))", "40"],
			["=LET(d,A$2:A$5,LOOKUP(2,1/(d>10),ROW(d)))", "5"],
			["=SUMPRODUCT(ABS(OFFSET($A$2,0,0,4)))", "100"],
			['=SUMPRODUCT(LEN(INDIRECT("Data")))', "8"],
			// Two calculations of it differ, and read the same.
			['=SUMPRODUCT(MOD(INDIRECT("Data"),20))+RAND()/1E9', "20"],
			// The rows of a range written in it, which these number in an ordinary formula too.
			["=INDEX($B$2:$B$5,AGGREGATE(14,6,ROW($A$2:$A$5)/(Data=A3),1)-1)", "2", true],
			["=LOOKUP(2,1/(Data=A3),ROW($A$2:$A$5))", "3", true]
		] as const) {
			const session = await open()

			expect([formula, await typed(session, formula)]).toEqual([formula, value])
			expect([formula, await dynamic(session)]).toEqual([formula, array])
			ok(await session.command(sort))
			ok(await session.command({ type: "table.create", sheet: 0, range, header: true }))
			session.close()
		}
	})

	it("is a dynamic array where a range stands in it and a function in it is given an array for one value", async () => {
		const formulas = [
			['=SUMPRODUCT(IF(INDIRECT("A2:A5")>20,1,0))', "2"],
			["=SUMPRODUCT(IF(OFFSET(A2:A5,0,0)>20,1,0))", "2"],
			["=LET(d,A2:A5,SUMPRODUCT(IF(ROW(d)>3,d,0)))", "70"],
			['=SUMPRODUCT(IFERROR(INDIRECT("A2:A5")*1,0))', "100"],
			['=SUMPRODUCT(IFNA(INDIRECT("A2:A5")*1,0))', "100"],
			['=SUMPRODUCT(SWITCH(INDIRECT("A2:A5"),20,1,0))', "1"],
			['=SUMPRODUCT(CHOOSE(1+(INDIRECT("A2:A5")>20),1,2))', "6"],
			["=LET(d,A2:A5,AGGREGATE(14,6,IF(d>10,ROW(d)),1))", "5"],
			['=SUMPRODUCT(VLOOKUP(INDIRECT("A2:A3"),A2:B5,2,FALSE))', "3"],
			["=LET(d,A2:A5,SUMPRODUCT(IFS(MOD(ROW(d),2)=0,d,TRUE,0)))", "40"],
			['=SUMPRODUCT(IFS(ABS(INDIRECT("A2:A5"))>20,1,TRUE,0))', "2"],
			// Its second test is not calculated until B2 is 0.
			["=SUMPRODUCT(IFS($B$2>0,1,OFFSET(A2:A5,0,0)>20,2,TRUE,0)*LEN(OFFSET(A2,0,0,4)))", "8"]
		] as const
		const session = await open()

		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells(formulas.map(([formula], row): [number, number, string] => [row, 3, formula]))
			})
		)
		expect((await Promise.all(formulas.map((_, row) => shown(session, row, [3])))).flat()).toEqual(formulas.map(([, value]) => value))

		const saved = await session.save()

		if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

		const xml = strFromU8(unzipSync(saved.bytes)["xl/worksheets/sheet1.xml"] as Uint8Array)

		for (const [row, [formula]] of formulas.entries())
			expect([formula, new RegExp(`<c r="D${String(row + 1)}"[^>]* cm="1"[^>]*><f t="array"`).test(xml)]).toEqual([formula, true])

		session.close()
	})

	it("is a dynamic array where that reads fewer and shows another value, and follows an edit", async () => {
		for (const [formula, value, later] of [
			["=LET(d,Data,SUM((ROW(d)>2)*d))", "90", "93"],
			["=LET(d,Data,SUMPRODUCT(ROW(d)*d)+SUM(ROW(d)))", "414", "426"],
			["=SUM(OFFSET($A$2,0,0,3)*2)", "120", "126"],
			["=MAX(-OFFSET($A$2,0,0,3))", "-10", "-10"],
			// No error to tell it by.
			['=IFERROR(SUM(INDIRECT("A2:A5")*1),0)', "100", "103"],
			["=SUM((OFFSET($A$1,1,0,4)>1000)*1)", "0", "0"]
		] as const) {
			const session = await open()

			expect([formula, await typed(session, formula)]).toEqual([formula, value])
			expect([formula, await dynamic(session)]).toEqual([formula, true])
			ok(await session.command({ type: "cells.set", sheet: 0, cells: cells([[3, 0, "33"]]) }))
			expect([formula, (await shown(session, 7, [1]))[0]]).toEqual([formula, later])
			session.close()
		}
	})
})

describe("rows numbered from the first row of a range", () => {
	it("are ordinary formulas, which a sort moves and a table takes", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						["a", "b", "c"],
						[1, 3],
						[2, 1],
						[3, 2]
					])
				}
			]
		})
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 2 }

		await session.intent()
		ok(
			await session.command({
				type: "cells.set",
				sheet: 0,
				cells: cells([1, 2, 3].map(row => [row, 2, "=ROW()-MIN(ROW(A$2:A$4))+1"]))
			})
		)
		expect((await Promise.all([1, 2, 3].map(row => shown(session, row, [2])))).flat()).toEqual(["1", "2", "3"])

		const saved = await session.save()

		if (!saved.ok) throw new Error(`not saved: ${saved.reason}`)

		expect(strFromU8(unzipSync(saved.bytes)["xl/worksheets/sheet1.xml"] as Uint8Array)).toContain("<f>ROW()-MIN(ROW(A$2:A$4))+1</f>")
		ok(
			await session.command({
				type: "sort.apply",
				sheet: 0,
				range,
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 1, descending: false }]
			})
		)
		expect((await Promise.all([1, 2, 3].map(row => shown(session, row, [0, 1, 2])))).map(row => row.join())).toEqual([
			"2,1,1",
			"3,2,2",
			"1,3,3"
		])
		ok(await session.command({ type: "table.create", sheet: 0, range, header: true }))
		session.close()
	})
})
