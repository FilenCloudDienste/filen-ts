import { describe, expect, it, vi } from "vitest"
import { FormulaEngine, type EngineCell, type EngineSheet, type RecalculatedCell } from "../core/sheet/formula/index"
import { engineCellFormula, engineSpillFormula, storedFormula } from "../core/sheet/refs/formulaRefs"

// Dynamic arrays in the formula engine (support.microsoft.com "Dynamic array formulas and spilled array behavior"): a
// formula's array spills over the cells beside and below it, reported for the workbook to write, and a cell in the way
// makes it #SPILL!. "=..." is an ordinary formula, "#=..." a dynamic-array one.

type Typed = string | number | boolean | null

function content(cell: Typed): EngineCell["content"] {
	if (typeof cell !== "string") return cell
	if (cell.startsWith("#=")) return engineSpillFormula(storedFormula(cell.slice(2))) ?? ""
	if (cell.startsWith("=")) return engineCellFormula(storedFormula(cell.slice(1))) ?? ""

	return cell
}

// `spills`: the dynamic arrays and what the file has each spill over (its values already in `rows`).
function build(rows: Typed[][], spills: { cell: string; rows: number; cols: number }[] = []): FormulaEngine {
	const sheet: EngineSheet = {
		name: "S",
		rows: rows.map(row => row.map(content)),
		formulas: spills.map(({ cell, rows: height, cols }) => {
			const { row, col } = at(cell)

			return { row, col, content: content(rows[row]?.[col] ?? null), spill: { rows: height, cols } }
		})
	}

	return new FormulaEngine([sheet], [])
}

function at(a1: string): { row: number; col: number } {
	return { row: Number(a1.slice(1)) - 1, col: a1.charCodeAt(0) - 65 }
}

function value(engine: FormulaEngine, a1: string): unknown {
	const { row, col } = at(a1)
	const result = engine.result(0, row, col)

	return result.error === true ? `!${String(result.value)}` : result.value
}

function set(engine: FormulaEngine, a1: string, typed: Typed, spill?: { rows: number; cols: number }): RecalculatedCell[] {
	return engine.set(0, [{ ...at(a1), content: content(typed), ...(spill !== undefined && { spill }) }])
}

function shown(changes: readonly RecalculatedCell[]): string[] {
	return changes
		.map(cell => {
			const name = `${String.fromCharCode(65 + cell.col)}${String(cell.row + 1)}`
			const extra =
				cell.spill !== undefined
					? ` spill ${String(cell.spill.rows)}x${String(cell.spill.cols)}`
					: cell.spilled === true
						? " spilled"
						: ""

			return `${name}=${String(cell.value)}${extra}`
		})
		.sort()
}

describe("dynamic arrays", () => {
	// Past U's two numbers DATE of a whole column is not told (blankTails.ts).
	it("keep the file's results where one of theirs cannot be told", () => {
		const table = "CHOOSE({1,2},A1:A5,DATE(U!A:A,1,1))"

		for (const [formula, rows, cols] of [
			[`VLOOKUP({"k1";"k4"},${table},2,0)`, 2, 1],
			[`IFERROR(VLOOKUP({"k1";"k4"},${table},2,0),"none")`, 2, 1],
			[table, 5, 2]
		] as const) {
			const kept = (row: number, col: number): string => `file ${String(row)} ${String(col)}`
			const engine = new FormulaEngine(
				[
					{
						name: "S",
						rows: ["k1", "k2", "k3", "k4", "k5"].map((key, row) => [
							key,
							null,
							...Array.from({ length: cols }, (_, col) =>
								row + col === 0 ? content(`#=${formula}`) : row < rows ? kept(row, col) : null
							)
						]),
						formulas: [{ row: 0, col: 2, content: content(`#=${formula}`), fallback: kept(0, 0), spill: { rows, cols } }]
					},
					{ name: "U", rows: [[7], [8]], formulas: [] }
				],
				[]
			)

			try {
				const shownNow = (): unknown[] =>
					Array.from({ length: rows * cols }, (_, k) => engine.result(0, Math.floor(k / cols), 2 + (k % cols)).value)
				const file = Array.from({ length: rows * cols }, (_, k) => kept(Math.floor(k / cols), k % cols))

				expect(shownNow(), formula).toEqual(file)
				engine.set(1, [{ row: 0, col: 0, content: 9 }])
				expect(shownNow(), formula).toEqual(file)
			} finally {
				engine.destroy()
			}
		}

		// Every row told: calculated.
		const engine = build([["k1"], ["k2"], ["k3"]])

		try {
			set(engine, "C1", '#=VLOOKUP({"k1";"k3"},CHOOSE({1,2},A1:A3,DATE({7;8;9},1,1)),2,0)', { rows: 1, cols: 1 })
			expect([value(engine, "C1"), value(engine, "C2")]).toEqual([2558, 3289])
		} finally {
			engine.destroy()
		}
	})

	it("spill a new array formula over the cells below, and report them", () => {
		const engine = build([[1], [2], [3]])

		try {
			expect(shown(set(engine, "B1", "#=A1:A3*10", { rows: 1, cols: 1 }))).toEqual([
				"B1=10 spill 3x1",
				"B2=20 spilled",
				"B3=30 spilled"
			])
			expect([value(engine, "B2"), value(engine, "B3")]).toEqual([20, 30])
		} finally {
			engine.destroy()
		}
	})

	it("grow and shrink with their array, clearing what they no longer reach", () => {
		const engine = build(
			[
				[3, "#=SEQUENCE(A1)", null],
				[null, 2, null],
				[null, 3, null]
			],
			[{ cell: "B1", rows: 3, cols: 1 }]
		)

		try {
			expect(shown(set(engine, "A1", 2))).toEqual(["A1=2", "B1=1 spill 2x1", "B3=null spilled"])
			expect(shown(set(engine, "A1", 4))).toEqual(["A1=4", "B1=1 spill 4x1", "B3=3 spilled", "B4=4 spilled"])
		} finally {
			engine.destroy()
		}
	})

	it("are #SPILL! while a cell is in the way, and spill again once it is cleared", () => {
		const engine = build(
			[
				[1, "#=A1:A3"],
				[2, 2],
				[3, 3]
			],
			[{ cell: "B1", rows: 3, cols: 1 }]
		)

		try {
			// A value typed over one of its values blocks it; what it spilled elsewhere is cleared.
			expect(shown(set(engine, "B2", "x"))).toEqual(["B1=#SPILL! spill 1x1", "B2=x", "B3=null spilled"])
			expect(shown(set(engine, "B2", null))).toEqual(["B1=1 spill 3x1", "B2=2 spilled", "B3=3 spilled"])
			// A value beside it, where it would grow.
			set(engine, "B4", 9)
			expect(shown(set(engine, "A4", 4))).toEqual(["A4=4"])
		} finally {
			engine.destroy()
		}
	})

	it("spill where another one they block spilled until then", () => {
		const engine = build([[1], [2], [3], [4]])

		try {
			set(engine, "B1", "#=A1:A4", { rows: 1, cols: 1 })
			set(engine, "B3", "#=A1:A2*10", { rows: 1, cols: 1 })
			expect(["B1", "B2", "B3", "B4"].map(cell => value(engine, cell))).toEqual(["!#SPILL!", null, 10, 20])
			// The other one again once this one goes.
			set(engine, "B3", null)
			expect(["B1", "B2", "B3", "B4"].map(cell => value(engine, cell))).toEqual([1, 2, 3, 4])
		} finally {
			engine.destroy()
		}
	})

	it("leave the file's spilled values as they are until they calculate, which their dependents read", () => {
		const engine = build(
			[
				[1, "#=A1:A2*2", "=SUM(B1:B2)"],
				[5, 99]
			],
			[{ cell: "B1", rows: 2, cols: 1 }]
		)

		try {
			expect([value(engine, "B1"), value(engine, "B2"), value(engine, "C1")]).toEqual([2, 99, 101])
			expect(shown(set(engine, "A2", 6))).toEqual(["A2=6", "B1=2 spill 2x1", "B2=12 spilled", "C1=14"])
		} finally {
			engine.destroy()
		}
	})

	it("clear what they spilled when the formula goes", () => {
		const engine = build(
			[
				[1, "#=A1:A2"],
				[2, 2]
			],
			[{ cell: "B1", rows: 2, cols: 1 }]
		)

		try {
			expect(shown(set(engine, "B1", 7))).toEqual(["B1=7", "B2=null spilled"])
		} finally {
			engine.destroy()
		}
	})

	it("read a spill range (A1#) as the cells it spills over now", () => {
		const engine = build(
			[
				[2, "#=SEQUENCE(A1)", "=SUM(_xlfn.ANCHORARRAY(B1))", "=ROWS(_xlfn.ANCHORARRAY(B1))"],
				[null, 2]
			],
			[{ cell: "B1", rows: 2, cols: 1 }]
		)

		try {
			expect([value(engine, "C1"), value(engine, "D1")]).toEqual([3, 2])
			set(engine, "A1", 4)
			expect([value(engine, "C1"), value(engine, "D1")]).toEqual([10, 4])
		} finally {
			engine.destroy()
		}
	})

	it("read a spill range (A1#) whose first value is an error as its cells, a blocked one as its error", () => {
		for (const first of ["=NA()", "=1/0", "=FILTER(1,FALSE)"]) {
			const engine = build([
				[
					first,
					null,
					"=ROWS(_xlfn.ANCHORARRAY(B1))",
					"=COUNT(_xlfn.ANCHORARRAY(B1))",
					"=INDEX(_xlfn.ANCHORARRAY(B1),2)",
					"=AGGREGATE(9,6,_xlfn.ANCHORARRAY(B1))"
				],
				[4],
				[6]
			])
			const read = (): unknown[] => ["C1", "D1", "E1", "F1", "G1", "G2", "G3"].map(cell => value(engine, cell))

			try {
				set(engine, "B1", "#=A1:A3*1", { rows: 1, cols: 1 })
				set(engine, "G1", "#=IFERROR(_xlfn.ANCHORARRAY(B1),0)", { rows: 1, cols: 1 })
				expect(read()).toEqual([3, 2, 4, 10, 0, 4, 6])

				set(engine, "B2", "x")
				expect(value(engine, "B1")).toBe("!#SPILL!")
				expect(read()).toEqual(["!#SPILL!", 0, "!#SPILL!", 0, 0, null, null])

				set(engine, "B2", null)
				expect(read()).toEqual([3, 2, 4, 10, 0, 4, 6])
			} finally {
				engine.destroy()
			}
		}
	})

	it("move with their cell when rows are inserted above or through them", () => {
		const engine = build(
			[
				[1, "#=A1:A2"],
				[2, 2]
			],
			[{ cell: "B1", rows: 2, cols: 1 }]
		)

		try {
			engine.insert(0, "rows", 0, 1)
			expect(shown(set(engine, "A2", 5))).toEqual(["A2=5", "B2=5 spill 2x1"])
		} finally {
			engine.destroy()
		}
	})

	it("report a formula typed among the cells they spilled over as its own, whatever of theirs it reads", () => {
		const rows: Typed[][] = [
			[1, "#=A1:A5"],
			[2, 2],
			[3, 3],
			[4, 4],
			[5, 5, "=B3+10"]
		]

		for (const [typed, expected] of [
			["=B2+1", "B4=1"],
			["=SUM(B2:B3)", "B4=0"],
			["=C5*2", "B4=20"]
		] as const) {
			const engine = build(rows, [{ cell: "B1", rows: 5, cols: 1 }])

			try {
				const changes = shown(set(engine, "B4", typed))

				expect(changes).toContain("B1=#SPILL! spill 1x1")
				expect(changes).toContain(expected)
				expect(changes).toEqual(expect.arrayContaining(["B2=null spilled", "B3=null spilled", "B5=null spilled"]))
			} finally {
				engine.destroy()
			}
		}
	})
})

describe("the errors a dynamic array spills", () => {
	// Each gives an error in its third row and on: a lookup miss, a type mismatch, an array too short, a number past
	// what there is, one of the errors the engine has no type for.
	const FORMULAS = [
		["VLOOKUP(SEQUENCE(A1),{1,10;2,20},2,FALSE)", "#N/A"],
		["MATCH(SEQUENCE(A1),{1;2},0)", "#N/A"],
		['VALUE(IF(SEQUENCE(A1)<3,"1","x"))', "#VALUE!"],
		["DROP(HSTACK(SEQUENCE(2),SEQUENCE(A1)),0,-1)", "#N/A"],
		["SQRT(2-SEQUENCE(A1))", "#NUM!"],
		["LN(3-SEQUENCE(A1))", "#NUM!"],
		["10^(SEQUENCE(A1)*150)", "#NUM!"],
		["IF(SEQUENCE(A1)<3,1,#NULL!)", "#NULL!"]
	] as const

	it.each(FORMULAS)("go with its cells when =%s shrinks, and are not in its way when it grows", (formula, error) => {
		const engine = build([[4]])

		try {
			set(engine, "C1", `#=${formula}`, { rows: 1, cols: 1 })
			expect([value(engine, "C3"), value(engine, "C4")]).toEqual([`!${error}`, `!${error}`])

			const shrunk = shown(set(engine, "A1", 2))

			expect(shrunk).toEqual(expect.arrayContaining(["C3=null spilled", "C4=null spilled"]))
			expect(shown(set(engine, "A1", 5)).find(cell => cell.startsWith("C1="))).toMatch(/ spill 5x1$/u)
			expect([value(engine, "C2"), value(engine, "C5")]).not.toContain(null)
			expect(value(engine, "C5")).toBe(`!${error}`)

			set(engine, "C1", null)
			expect(["C1", "C2", "C3", "C4", "C5"].map(cell => value(engine, cell))).toEqual([null, null, null, null, null])
		} finally {
			engine.destroy()
		}
	})

	it("stay its own when another of its inputs changes", () => {
		const engine = build([[4], [9], [-1]])

		try {
			set(engine, "B1", "#=SQRT(A1:A3)", { rows: 1, cols: 1 })
			expect(shown(set(engine, "A1", 16))).toEqual(["A1=16", "B1=4 spill 3x1"])
			expect(value(engine, "B3")).toBe("!#NUM!")
		} finally {
			engine.destroy()
		}
	})

	it("go with the row its formula is deleted with", () => {
		const engine = build([[1], [7], [2]])

		try {
			set(engine, "C1", "#=VLOOKUP(A1:A3,{1,10;2,20},2,FALSE)", { rows: 1, cols: 1 })
			expect(value(engine, "C2")).toBe("!#N/A")
			engine.remove(0, "rows", 0, 1)
			expect([value(engine, "C1"), value(engine, "C2")]).toEqual([null, null])
		} finally {
			engine.destroy()
		}
	})
})

describe("dynamic arrays that read one another", () => {
	const LETTERS = Array.from({ length: 25 }, (_, col) => String.fromCharCode(65 + col))

	// Column B to Y each the one before it plus 1, by `reference` to the column before.
	function chain(reference: (column: string) => string): FormulaEngine {
		const engine = build([[1], [2], [3]])

		LETTERS.slice(1).forEach((column, index) => {
			set(engine, `${column}1`, `#=${reference(LETTERS[index] ?? "")}+1`, { rows: 1, cols: 1 })
		})

		return engine
	}

	function row3(engine: FormulaEngine): unknown[] {
		return LETTERS.map(column => value(engine, `${column}3`))
	}

	it.each([
		["spill ranges", (column: string) => (column === "A" ? "A1:A3" : `_xlfn.ANCHORARRAY(${column}1)`)],
		["ranges", (column: string) => `${column}1:${column}3`],
		["ranges named in text", (column: string) => `INDIRECT("${column}1:${column}3")`]
	])("follow a change through a long chain of %s", (_, reference) => {
		const engine = chain(reference)

		try {
			set(engine, "A3", 100)
			expect(row3(engine)).toEqual(LETTERS.map((_letter, index) => 100 + index))
		} finally {
			engine.destroy()
		}
	})

	it.each([
		["a cell with today's date", (column: string) => `IF($Z$1>0,${column}1:${column}3,0)`],
		["today's date", (column: string) => `${column}1:${column}3+0*TODAY()`],
		["today's date and spill ranges", (column: string) => (column === "A" ? "A1:A3" : `_xlfn.ANCHORARRAY(${column}1)`) + "+0*TODAY()"],
		["today's date and ranges named in text", (column: string) => `INDIRECT("${column}1:${column}3")+0*TODAY()`]
	])("follow it when each array is calculated every time, reading %s", (_, reference) => {
		const engine = chain(reference)
		const settling = vi.spyOn(engine as unknown as { writeSpills: () => unknown }, "writeSpills")

		try {
			set(engine, "Z1", "=TODAY()")
			settling.mockClear()
			set(engine, "A3", 100)
			expect(row3(engine)).toEqual(LETTERS.map((_letter, index) => 100 + index))
			expect(settling.mock.calls.length).toBeLessThan(30)
		} finally {
			engine.destroy()
		}
	})

	it("follow it through arrays of one cell and cells naming them in text", () => {
		const engine = build([[1]])

		try {
			set(engine, "Z1", "=TODAY()")

			for (let row = 2; row <= 60; row += 2) {
				set(engine, `A${String(row)}`, `#=IF($Z$1>0,INDIRECT("A${String(row - 1)}")+1,0)`, { rows: 1, cols: 1 })
				set(engine, `A${String(row + 1)}`, `=IF($Z$1>0,INDIRECT("A${String(row)}")+1,0)`)
			}

			set(engine, "A1", 100)
			expect(value(engine, "A61")).toBe(160)
		} finally {
			engine.destroy()
		}
	})

	it("follow it beside an array that never settles, which stops once only that one changes", () => {
		const engine = chain(column => `${column}1:${column}3`)
		const settling = vi.spyOn(engine as unknown as { writeSpills: () => unknown }, "writeSpills")

		try {
			for (let row = 5; row < 45; row++)
				for (const column of LETTERS) set(engine, `${column}${String(row)}`, "#=SEQUENCE(1)", { rows: 1, cols: 1 })

			// Reading each other's cells, in a circle the engine sees none in.
			set(engine, "A47", "#=VSTACK(0,C48:C49+1)", { rows: 1, cols: 1 })
			set(engine, "C47", '#=VSTACK(0,INDIRECT("A47:A48")+1)', { rows: 1, cols: 1 })
			settling.mockClear()
			set(engine, "A3", 100)
			expect(row3(engine)).toEqual(LETTERS.map((_letter, index) => 100 + index))
			expect(settling.mock.calls.length).toBeLessThan(40)

			settling.mockClear()
			set(engine, "A60", 1)
			expect(settling.mock.calls.length).toBeLessThanOrEqual(16)
		} finally {
			engine.destroy()
		}
	})

	// Each changes a round after the one before it in the circle, so no two rounds running change the same.
	it.each([
		["two", ["A1", "#=C3:C402+SEQUENCE(400)+Z1"], ["C2", "#=A2:A401+SEQUENCE(400)"]],
		["three", ["A1", "#=VSTACK(0,E2:E401+Z1)"], ["C1", "#=VSTACK(0,A2:A401+1)"], ["E1", "#=VSTACK(0,C2:C401+1)"]]
	])("stop where %s take turns in a circle, however many others there are", (_, ...circle) => {
		const engine = build([[1]])
		const settling = vi.spyOn(engine as unknown as { writeSpills: () => unknown }, "writeSpills")

		try {
			engine.set(
				0,
				Array.from({ length: 300 }, (_other, row) => ({
					row,
					col: 7,
					content: content("#=SEQUENCE(1)"),
					spill: { rows: 1, cols: 1 }
				}))
			)

			for (const [cell = "", formula = ""] of circle as string[][]) {
				settling.mockClear()
				set(engine, cell, formula, { rows: 1, cols: 1 })
				expect(settling.mock.calls.length).toBeLessThan(40)
			}

			settling.mockClear()
			set(engine, "Z1", 5)
			expect(settling.mock.calls.length).toBeLessThan(40)
		} finally {
			engine.destroy()
		}
	})

	it("calculate each array of a chain a few times where they all read a cell of today's date", () => {
		const rows = 120
		const engine = build(Array.from({ length: rows }, (_, row) => [row, 1]))
		const spilled = vi.spyOn((engine as unknown as { spillHost: { spilled: () => void } }).spillHost, "spilled")

		try {
			set(engine, "Z1", "=TODAY()-1")
			engine.set(
				0,
				Array.from({ length: rows }, (_, row) => ({
					row,
					col: 3,
					content: content(
						row === 0
							? "#=_xlfn.HSTACK(A1,B1+0*$Z$1)"
							: `#=_xlfn.HSTACK(A${String(row + 1)},E${String(row)}+B${String(row + 1)}+0*$Z$1)`
					),
					spill: { rows: 1, cols: 1 }
				}))
			)
			spilled.mockClear()
			set(engine, "B1", 1001)
			expect(value(engine, `E${String(rows)}`)).toBe(1000 + rows)
			expect(spilled.mock.calls.length).toBeLessThan(5 * rows)
		} finally {
			engine.destroy()
		}
	})

	it("leave what read one through its spill range with #REF! once its formula is gone", () => {
		const engine = build([[1]])

		try {
			set(engine, "B1", "#=SEQUENCE(A1)", { rows: 1, cols: 1 })
			set(engine, "D1", "=IFERROR(_xlfn.ANCHORARRAY(B1),99)")
			expect(value(engine, "D1")).toBe(1)
			expect(shown(set(engine, "B1", null))).toContain("D1=99")
			expect(value(engine, "D1")).toBe(99)

			set(engine, "A1", 3)
			set(engine, "B1", "#=SEQUENCE(A1)", { rows: 1, cols: 1 })
			set(engine, "D1", "#=IFERROR(_xlfn.ANCHORARRAY(B1),99)", { rows: 1, cols: 1 })
			expect(["D1", "D2", "D3"].map(cell => value(engine, cell))).toEqual([1, 2, 3])
			set(engine, "B1", null)
			expect(["D1", "D2", "D3"].map(cell => value(engine, cell))).toEqual([99, null, null])
		} finally {
			engine.destroy()
		}
	})

	it("follow it when each array draws random numbers", () => {
		const engine = chain(column => `${column}1:${column}3+0*RAND()`)

		try {
			set(engine, "A3", 100)
			expect(row3(engine)).toEqual(LETTERS.map((_letter, index) => 100 + index))
		} finally {
			engine.destroy()
		}
	})
})

describe("dynamic arrays that draw random numbers", () => {
	// `formula`, ROW its row, in column C of `count` rows `step` apart, `beside` in column B of each.
	function random(formula: string, count: number, step: number, beside: string | null = null): FormulaEngine {
		const engine = build([[1], [2], [3]])

		engine.set(
			0,
			Array.from({ length: count }, (_, index) => ({
				row: index * step,
				col: 2,
				content: content(`#=${formula.replaceAll("ROW", String(index * step + 1))}`),
				spill: { rows: 1, cols: 1 }
			}))
		)

		if (beside !== null)
			engine.set(
				0,
				Array.from({ length: count }, (_, index) => ({ row: index * step, col: 1, content: content(beside) }))
			)

		return engine
	}

	// Whole numbers and picks draw the same again now and then, so a different few of the arrays change each time.
	it.each([
		["dice", "RANDARRAY(1,2,1,6,TRUE)", 1, null],
		["shuffles", "SORTBY($A$1:$A$3,RANDARRAY(3))", 3, null],
		["coins", "IF(RAND()>0.5,{1,2},{3,4})", 1, null],
		["rare events", "IF(RANDBETWEEN(1,100)=1,{1,2},{3,4})", 1, null],
		["cells that draw", "IF(BROW>0.5,{1,2},{3,4})", 1, "=RAND()"],
		["cells that draw, named in text", 'IF(INDIRECT("BROW")>0.5,{1,2},{3,4})', 1, "=RAND()"]
	])("settle in a few rounds however many there are: %s", (_, formula, step, beside) => {
		const engine = random(formula, 300, step, beside)
		const settling = vi.spyOn(engine as unknown as { writeSpills: () => unknown }, "writeSpills")

		try {
			set(engine, "Z1", 1)
			expect(settling.mock.calls.length).toBeLessThanOrEqual(16)
		} finally {
			engine.destroy()
		}
	})

	it("spill one draw, not parts of two, and what reads them reads that one", () => {
		const engine = random("SORTBY($A$1:$A$3,RANDARRAY(3))", 40, 3)

		try {
			set(engine, "D1", "=SUMPRODUCT(C1:C3,{1;10;100})")
			set(engine, "Z1", 1)

			for (let row = 1; row <= 120; row += 3)
				expect([0, 1, 2].map(by => value(engine, `C${String(row + by)}`)).sort()).toEqual([1, 2, 3])

			const [first, second, third] = ["C1", "C2", "C3"].map(cell => Number(value(engine, cell)))

			expect(value(engine, "D1")).toBe(Number(first) + 10 * Number(second) + 100 * Number(third))
		} finally {
			engine.destroy()
		}
	})

	it("draw others in every cell, and at every edit", () => {
		const engine = random("RANDARRAY(2,2)+0*RAND()", 20, 2, "=RAND()+RANDBETWEEN(0,1)")
		const drawn = (): unknown[] =>
			Array.from({ length: 40 }, (_, row) => ["B", "C", "D"].map(column => value(engine, `${column}${String(row + 1)}`)))
				.flat()
				.filter(cell => cell !== null)

		try {
			const seen = new Set<unknown>()

			for (const edit of [1, 2, 3]) {
				set(engine, "Z1", edit)
				for (const cell of drawn()) seen.add(cell)
			}

			expect(seen.size).toBe(3 * (20 + 80))
		} finally {
			engine.destroy()
		}
	})
})
