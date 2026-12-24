import { describe, expect, it } from "vitest"
import { FormulaEngine, type EngineCell, type RecalculatedCell } from "../core/sheet/formula/index"
import { engineSpillFormula, storedFormula } from "../core/sheet/refs/formulaRefs"
import { cells, changeOf, openFixture, savedBytes } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"

// The engine built again with a far cell written (a formula reading a wide whole-column span held): its formulas read
// as before, whatever the sheets are named, and SUBTOTAL leaves out the rows hidden on the sheet it reads.

describe("the engine built again after a cell at the grid's far edge", () => {
	it("keeps formulas naming a sheet whose name needs quotes, and the hidden rows of the sheet SUBTOTAL reads", () => {
		const hidden = (sheet: number, row: number): number => (sheet === 1 && row === 1 ? 1 : 0)
		const engine = new FormulaEngine([{ name: "S", rows: [[null, "=SUM(C:Z)"]], formulas: [] }], [], false, () => undefined, hidden)

		try {
			engine.addSheet("2024")
			engine.set(1, [
				{ row: 0, col: 0, content: 1 },
				{ row: 1, col: 0, content: 2 },
				{ row: 2, col: 0, content: 3 }
			])
			engine.set(0, [
				{ row: 0, col: 0, content: "=SUBTOTAL(109,'2024'!A1:A3)" },
				{ row: 0, col: 2, content: "='2024'!A3*2" }
			])

			expect(engine.result(0, 0, 0)).toEqual({ value: 4 })

			engine.set(0, [{ row: 1_048_575, col: 25, content: 1 }])

			expect(engine.result(0, 0, 0)).toEqual({ value: 4 })
			expect(engine.result(0, 0, 2)).toEqual({ value: 6 })
		} finally {
			engine.destroy()
		}
	})
})

describe("SUBTOTAL calculated again when rows are hidden", () => {
	it.each(["2024", "1st"])("reads a sheet named %s, whose name needs quotes, without an error", name => {
		let hiding = false
		const hidden = (sheet: number, row: number): number => (hiding && sheet === 1 && row === 1 ? 1 : 0)
		const engine = new FormulaEngine(
			[
				{ name: "S", rows: [[`=SUBTOTAL(109,'${name}'!A1:A3)`]], formulas: [] },
				{ name, rows: [[1], [2], [3]], formulas: [] }
			],
			[],
			false,
			() => undefined,
			hidden
		)

		try {
			expect(engine.result(0, 0, 0)).toEqual({ value: 6 })

			hiding = true
			engine.rowsChanged()

			expect(engine.result(0, 0, 0)).toEqual({ value: 4 })

			engine.set(1, [{ row: 0, col: 0, content: 10 }])

			expect(engine.result(0, 0, 0)).toEqual({ value: 13 })

			hiding = false
			engine.rowsChanged()

			expect(engine.result(0, 0, 0)).toEqual({ value: 15 })
		} finally {
			engine.destroy()
		}
	})
})

// A cell whose row makes the ranges of =SUM(D:Z) more than the engine reads: it is built again.
const FAR: EngineCell = { row: 1_048_575, col: 25, content: 1 }

function array(formula: string): string {
	return engineSpillFormula(storedFormula(formula)) ?? ""
}

describe("the formulas held as the engine is built again", () => {
	// SUM(D:Z) in C1 of each sheet named H.
	function build(names: readonly string[]): { engine: FormulaEngine; held: number[][] } {
		const held: number[][] = []
		const engine = new FormulaEngine(
			names.map(name => ({ name, rows: [name === "H" ? [null, null, "=SUM(D:Z)"] : [1]], formulas: [] })),
			[],
			false,
			(sheet, row, col) => held.push([sheet, row, col])
		)

		return { engine, held }
	}

	it.each([
		["none changed", (_: FormulaEngine) => undefined, 1],
		["one was deleted", (engine: FormulaEngine) => engine.removeSheet(0), 0],
		["one was inserted", (engine: FormulaEngine) => engine.insertSheet(0, "New"), 2],
		["it was moved", (engine: FormulaEngine) => engine.moveSheet(1, 2), 2]
	])("are told by where their sheet is now, after %s", (_name, edit, sheet) => {
		const { engine, held } = build(["X", "H", "Y"])

		try {
			edit(engine)
			expect(held).toEqual([])
			engine.set(sheet, [FAR])
			expect(held).toEqual([[sheet, 0, 2]])
		} finally {
			engine.destroy()
		}
	})

	it("are saved to be calculated on open once what they read changes, after a sheet was deleted too", async () => {
		const small = '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>'
		const { session, info } = await openFixture({
			sheets: [
				{ name: "X", body: small },
				{ name: "Data", body: '<sheetData><row r="1"><c r="C1"><f>SUM(D:Z)</f><v>0</v></c></row></sheetData>' }
			]
		})
		const [first, data] = info.sheets.map(sheet => sheet.id)
		const set = async (row: number, col: number, input: string): Promise<void> => {
			changeOf(await session.command({ type: "cells.set", sheet: data ?? -1, cells: cells([[row, col, input]]) }))
		}

		await session.intent()
		await set(0, 3, "8")
		changeOf(await session.command({ type: "sheet.delete", sheet: first ?? -1 }))
		await set(1_048_575, 25, "1")
		await set(0, 3, "20")
		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toContain('fullCalcOnLoad="1"')
		session.close()
	})
})

describe("dynamic arrays as the engine is built again", () => {
	it.each([
		["Data", "Other"],
		["Data", "2024"],
		["2024", "2023"],
		["Data", "2024", "2023"]
	])("spill on where they did, the sheets named %s, %s", (...names) => {
		const engine = new FormulaEngine(
			names.map((name, index) => ({
				name,
				rows:
					index === 0
						? [
								[3, array("SEQUENCE(A1)"), "=SUM(D:Z)"],
								[null, 2],
								[null, 3]
							]
						: [[1]],
				formulas: index === 0 ? [{ row: 0, col: 1, content: array("SEQUENCE(A1)"), spill: { rows: 3, cols: 1 } }] : []
			})),
			[],
			false,
			() => undefined
		)

		try {
			engine.set(0, [FAR])
			expect(engine.result(0, 0, 1)).toEqual({ value: 1 })
			engine.set(0, [{ row: 0, col: 0, content: 4 }])
			expect([0, 1, 2, 3].map(row => engine.result(0, row, 1))).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }, { value: 4 }])
		} finally {
			engine.destroy()
		}
	})

	// A1 3, B1 =SEQUENCE(A1) over B1:B3, C1 =SUM(D:Z), F1 =SUM(B1:B9).
	function build(): FormulaEngine {
		return new FormulaEngine(
			[
				{
					name: "S",
					rows: [
						[3, array("SEQUENCE(A1)"), "=SUM(D:Z)", null, null, "=SUM(B1:B9)"],
						[null, 2],
						[null, 3]
					],
					formulas: [{ row: 0, col: 1, content: array("SEQUENCE(A1)"), spill: { rows: 3, cols: 1 } }]
				}
			],
			[],
			false,
			() => undefined
		)
	}

	// What an edit tells of columns A, B and F, and what the engine then holds there.
	function told(cells: readonly EngineCell[]): { changes: Record<string, RecalculatedCell>; values: unknown[] } {
		const engine = build()

		try {
			// Calculated once before.
			engine.set(0, [{ row: 0, col: 0, content: 3 }])

			const changes = Object.fromEntries(
				engine
					.set(0, cells)
					.filter(cell => [0, 1, 5].includes(cell.col))
					.map(cell => [`${String(cell.row)},${String(cell.col)}`, cell])
			)
			const values = Array.from({ length: 8 }, (_, row) => [0, 1, 5].map(col => engine.result(0, row, col)))

			return { changes, values }
		} finally {
			engine.destroy()
		}
	}

	it.each<[string, EngineCell[]]>([
		["grown", [{ row: 0, col: 0, content: 5 }]],
		["shrunk", [{ row: 0, col: 0, content: 2 }]],
		["written over", [{ row: 0, col: 1, content: 9 }]],
		["cleared", [{ row: 0, col: 1, content: null }]],
		["blocked", [{ row: 1, col: 1, content: "x" }]],
		[
			"written over with the cells it spilled over",
			[
				{ row: 0, col: 1, content: 1 },
				{ row: 1, col: 1, content: 2 }
			]
		],
		["put in place of another", [{ row: 0, col: 1, content: array("SEQUENCE(2)*7"), spill: { rows: 1, cols: 1 } }]],
		[
			"put back over what it spilled",
			[
				{ row: 0, col: 1, content: array("SEQUENCE(A1)*2"), spill: { rows: 4, cols: 1 }, restored: true },
				{ row: 1, col: 1, content: 4 },
				{ row: 2, col: 1, content: 6 },
				{ row: 3, col: 1, content: 8 }
			]
		],
		["new", [{ row: 4, col: 0, content: array("SEQUENCE(3)"), spill: { rows: 1, cols: 1 } }]]
	])("are told as in any other edit when %s with it", (_name, cells) => {
		const { changes, values } = told([...cells, { row: 9, col: 25, content: 1 }])
		const rebuilt = told([...cells, FAR])

		// Every array is calculated as the engine is built, and told whether its values changed or not.
		expect(rebuilt.values).toEqual(values)
		expect(rebuilt.changes).toEqual(expect.objectContaining(changes))
	})
})
