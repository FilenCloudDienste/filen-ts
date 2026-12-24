import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetSessionApi, SheetTile } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { seekGoal } from "../core/sheet/formula/goalSeek"
import { unzipSync, strFromU8 } from "fflate"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE } from "./sheetSessionFixtures"

// What-If Analysis: Goal Seek, data tables made over a range, and scenarios.

async function texts(session: SheetSessionApi, sheet: number, cells: readonly string[]): Promise<string[]> {
	const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
	const tile = tiles[0] as SheetTile

	return cells.map(cell => {
		const position = ((Number(cell.slice(1)) - 1) << 5) | (cell.charCodeAt(0) - 65)

		for (let i = 0; i < tile.count; i++) {
			if (tile.positions[i] !== position) continue

			const text = tile.texts[i] ?? -1

			return text < 0 ? "" : (tile.strings[text] ?? "")
		}

		return ""
	})
}

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)
}

async function open(body: string, protection = ""): Promise<{ session: SheetSessionApi; sheet: number }> {
	const bytes = buildXlsx({
		sheets: [{ name: "S", body: body + protection }],
		application: { name: "Microsoft Excel", version: "16.0300" },
		calcPr: 'calcId="191029"'
	})
	const result = await inThreadSheetHost().open(bytes, { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	const sheet = result.info.sheets[0]?.id ?? 0

	await result.session.tiles(sheet, Uint32Array.of(0, 0))
	await result.session.intent()

	return { session: result.session, sheet }
}

async function savedSheet(session: SheetSessionApi): Promise<string> {
	const saved = await session.save()

	if (!saved.ok) throw new Error(`save failed: ${saved.reason}`)

	return strFromU8(unzipSync(saved.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))
}

describe("seekGoal", () => {
	it("solves a line in a step or two and a curve to the tolerance", () => {
		let calls = 0
		const line = seekGoal(
			x => {
				calls++

				return 3 * x + 4
			},
			0,
			19
		)

		expect(line?.found).toBe(true)
		expect(line?.input).toBeCloseTo(5, 9)
		expect(calls).toBeLessThan(5)

		const root = seekGoal(x => x * x, 1, 2)

		expect(root?.found).toBe(true)
		expect(root?.input).toBeCloseTo(Math.SQRT2, 8)
	})

	it("finds a root across a region with no result, and reports the nearest for a target out of reach", () => {
		const sqrt = seekGoal(x => (x < 0 ? null : Math.sqrt(x)), -50, 3)

		expect(sqrt?.found).toBe(true)
		expect(sqrt?.input).toBeCloseTo(9, 6)

		const squared = seekGoal(x => x * x, 3, -1)

		expect(squared?.found).toBe(false)
		expect(Math.abs(squared?.input ?? 1)).toBeLessThan(1e-3)
		expect(seekGoal(() => null, 0, 1)).toBeNull()
	})

	it("closes in on a step it cannot reach without claiming it", () => {
		const step = seekGoal(x => (x < 2 ? 0 : 10), 0, 5)

		expect(step?.found).toBe(false)
		expect(step?.input).toBeCloseTo(2, 6)
	})

	it("keeps the start for a formula that does not read the input, and stays near it for one flat past some input", () => {
		expect(seekGoal(() => 5, 3, 10)).toEqual({ found: false, input: 3, result: 5 })

		const capped = seekGoal(x => Math.min(x, 7), 3, 10)

		expect(capped?.found).toBe(false)
		expect(capped?.result).toBe(7)
		expect(capped?.input).toBeGreaterThanOrEqual(7)
		expect(capped?.input).toBeLessThan(100)
	})

	it("finds a root beside a region with no result inside the pair, on either side of it", () => {
		const beyond = seekGoal(x => (x > 0.5 && x < 7.9 ? null : Math.cbrt(x - 8)), 0, 0)

		expect(beyond?.found).toBe(true)
		expect(beyond?.input).toBeCloseTo(8, 6)

		const before = seekGoal(x => (x > 8.1 && x < 20 ? null : Math.cbrt(x - 8)), 0, 0)

		expect(before?.found).toBe(true)
		expect(before?.input).toBeCloseTo(8, 6)
	})

	it("finds a root between regions with no result on both sides of it at once", () => {
		const gaps = (x: number): boolean => (x > 0.5 && x < 7.9) || (x > 8.1 && x < 20)

		for (const f of [Math.cbrt, Math.tanh]) {
			const found = seekGoal(x => (gaps(x) ? null : f(x - 8)), 0, 0)

			expect(found?.found).toBe(true)
			expect(found?.input).toBeCloseTo(8, 6)
		}

		const narrow = seekGoal(x => ((x > 0.5 && x < 7.99) || (x > 8.01 && x < 20) ? null : Math.cbrt(x - 8)), 0, 0)

		expect(narrow?.found).toBe(true)
		expect(narrow?.input).toBeCloseTo(8, 6)
	})
})

const LOAN =
	"<sheetData>" +
	'<row r="1"><c r="A1"><v>100000</v></c><c r="B1"><v>0.05</v></c><c r="C1"><v>10</v></c></row>' +
	'<row r="2"><c r="A2"><f>-PMT(B1/12,C1*12,A1)</f></c><c r="B2"><f>A2*2</f></c></row>' +
	"</sheetData>"

describe("Goal Seek", () => {
	it("finds the input for a target through a chain of formulas, writing nothing until kept", async () => {
		const { session, sheet } = await open(LOAN)
		const answer = await session.query("whatIf.goalSeek", {
			sheet,
			formula: { row: 1, col: 1 },
			target: 2000,
			input: { row: 0, col: 0 }
		})

		if ("refused" in answer) throw new Error(answer.refused.detail)

		expect(answer.found).toBe(true)
		expect(answer.result).toBeCloseTo(2000, 6)
		expect(answer.input).toBeCloseTo(94_281.35, 1)
		expect(await texts(session, sheet, ["A1"])).toEqual(["100000"])

		ok(await session.command({ type: "whatIf.setValue", sheet, at: { row: 0, col: 0 }, value: answer.input }))
		expect(Number(await texts(session, sheet, ["B2"]).then(values => values[0]))).toBeCloseTo(2000, 6)
		ok(await session.undo())
		expect(await texts(session, sheet, ["A1"])).toEqual(["100000"])
		session.close()
	})

	it("refuses a set cell without a formula and a changing cell holding one", async () => {
		const { session, sheet } = await open(LOAN)

		expect(
			await session.query("whatIf.goalSeek", { sheet, formula: { row: 0, col: 1 }, target: 1, input: { row: 0, col: 0 } })
		).toEqual({
			refused: { reason: "whatIf", detail: "goalSeekFormula" }
		})
		expect(
			await session.query("whatIf.goalSeek", { sheet, formula: { row: 1, col: 1 }, target: 1, input: { row: 1, col: 0 } })
		).toEqual({
			refused: { reason: "whatIf", detail: "goalSeekInput" }
		})
		session.close()
	})
})

describe("Data tables", () => {
	it("makes a one-variable table, saved as Excel writes it", async () => {
		const { session, sheet } = await open(
			"<sheetData>" +
				'<row r="1"><c r="A1"><v>2</v></c><c r="B1"><f>A1*10</f></c><c r="C1"><f>A1+1</f></c></row>' +
				'<row r="2"><c r="A2"><v>3</v></c></row>' +
				'<row r="3"><c r="A3"><v>4</v></c></row>' +
				"</sheetData>"
		)

		ok(
			await session.command({
				type: "whatIf.dataTable",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 2 },
				rowInput: null,
				colInput: { row: 4, col: 4 }
			})
		)

		const saved = await savedSheet(session)

		expect(saved).toMatch(/<c r="B2"[^>]*><f t="dataTable" ref="B2:C3" r1="E5"[^>]*\/>/)
		session.close()
	})

	it("calculates a column table and a two-variable table from their input cells", async () => {
		const { session, sheet } = await open(
			"<sheetData>" +
				'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>1</v></c></row>' +
				'<row r="3"><c r="B3"><f>A1*10+B1</f></c><c r="C3"><v>1</v></c><c r="D3"><v>2</v></c></row>' +
				'<row r="4"><c r="B4"><v>5</v></c></row>' +
				'<row r="5"><c r="B5"><v>6</v></c></row>' +
				"</sheetData>"
		)

		ok(
			await session.command({
				type: "whatIf.dataTable",
				sheet,
				range: { startRow: 2, startCol: 1, endRow: 4, endCol: 3 },
				rowInput: { row: 0, col: 1 },
				colInput: { row: 0, col: 0 }
			})
		)
		expect(await texts(session, sheet, ["C4", "D4", "C5", "D5", "B3"])).toEqual(["51", "52", "61", "62", "11"])

		// The formula's inputs change: the table calculates again.
		ok(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(2), cols: Uint16Array.of(1), inputs: ["=A1*100+B1"] }
			})
		)
		expect(await texts(session, sheet, ["C4", "D5"])).toEqual(["501", "602"])

		expect(await savedSheet(session)).toMatch(/<f t="dataTable" ref="C4:D5" dt2D="1" dtr="1" r1="B1" r2="A1"\/>/)
		ok(await session.undo())
		ok(await session.undo())
		expect(await texts(session, sheet, ["C4", "D5"])).toEqual(["", ""])
		session.close()
	})

	it("refuses a table without an input, or one whose input is inside it", async () => {
		const { session, sheet } = await open('<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>')
		const range = { startRow: 0, startCol: 0, endRow: 2, endCol: 2 }
		const none = await session.command({ type: "whatIf.dataTable", sheet, range, rowInput: null, colInput: null })
		const within = await session.command({ type: "whatIf.dataTable", sheet, range, rowInput: { row: 1, col: 1 }, colInput: null })
		const thin = await session.command({
			type: "whatIf.dataTable",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 0, endCol: 2 },
			rowInput: { row: 5, col: 5 },
			colInput: null
		})

		expect([none, within, thin].map(result => (result.ok ? null : result.refusal.detail))).toEqual([
			"dataTableInput",
			"dataTableInput",
			"dataTableRange"
		])
		session.close()
	})

	it("refuses a table in an OpenDocument spreadsheet before adding anything", async () => {
		const opened = await inThreadSheetHost().open(
			odsBytes({
				body: table("S", '<table:table-row><table:table-cell office:value-type="float" office:value="1"/></table:table-row>')
			}),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const sheet = opened.info.sheets[0]?.id ?? 0
		const result = await opened.session.command({
			type: "whatIf.dataTable",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 2 },
			rowInput: null,
			colInput: { row: 5, col: 5 }
		})

		expect(result.ok ? null : result.refusal).toEqual({ reason: "unsupported", detail: "dataTable" })
		opened.session.close()
	})
})

const SCENARIOS =
	'<scenarios current="0" show="0" sqref="C1">' +
	'<scenario name="Best" count="2" user="Ann" comment="High sales"><inputCells r="A1" val="10"/><inputCells r="B1" val="20"/></scenario>' +
	'<scenario name="Worst" locked="1" count="1"><inputCells r="A1" val="1"/></scenario>' +
	"</scenarios>"

const CELLS =
	"<sheetData>" + '<row r="1"><c r="A1"><v>5</v></c><c r="B1"><v>6</v></c><c r="C1"><f>A1+B1</f><v>11</v></c></row>' + "</sheetData>"

describe("Scenarios", () => {
	it("lists a file's scenarios and shows one, undoably", async () => {
		const { session, sheet } = await open(CELLS + SCENARIOS)
		const list = await session.query("scenario.list", { sheet })

		if ("refused" in list) throw new Error(list.refused.reason)

		expect(list.scenarios.map(scenario => [scenario.name, scenario.locked, scenario.comment, scenario.cells.length])).toEqual([
			["Best", false, "High sales", 2],
			["Worst", true, "", 1]
		])
		expect(list.current).toBe(0)

		ok(await session.command({ type: "scenario.show", sheet, index: 0 }))
		expect(await texts(session, sheet, ["A1", "B1", "C1"])).toEqual(["10", "20", "30"])
		ok(await session.command({ type: "scenario.show", sheet, index: 1 }))
		expect(await texts(session, sheet, ["A1", "C1"])).toEqual(["1", "21"])
		ok(await session.undo())
		ok(await session.undo())
		expect(await texts(session, sheet, ["A1", "B1", "C1"])).toEqual(["5", "6", "11"])
		session.close()
	})

	it("adds, edits and deletes scenarios, saved in Excel's markup", async () => {
		const { session, sheet } = await open(CELLS)

		ok(
			await session.command({
				type: "scenario.set",
				sheet,
				index: null,
				scenario: { name: "Plan", comment: "Q1", locked: true, hidden: false, cells: [{ row: 0, col: 0 }], values: ["7.5"] }
			})
		)
		ok(
			await session.command({
				type: "scenario.set",
				sheet,
				index: null,
				scenario: { name: "Text", comment: "", locked: false, hidden: true, cells: [{ row: 0, col: 1 }], values: ["abc"] }
			})
		)

		const duplicate = await session.command({
			type: "scenario.set",
			sheet,
			index: null,
			scenario: { name: "plan", comment: "", locked: false, hidden: false, cells: [{ row: 0, col: 0 }], values: ["1"] }
		})
		const formula = await session.command({
			type: "scenario.set",
			sheet,
			index: null,
			scenario: { name: "F", comment: "", locked: false, hidden: false, cells: [{ row: 0, col: 2 }], values: ["1"] }
		})

		expect([duplicate, formula].map(result => (result.ok ? null : result.refusal.detail))).toEqual(["scenarioName", "scenarioFormula"])

		ok(
			await session.command({
				type: "scenario.set",
				sheet,
				index: 0,
				scenario: { name: "Plan A", comment: "Q1", locked: true, hidden: false, cells: [{ row: 0, col: 0 }], values: ["8"] }
			})
		)

		expect(await savedSheet(session)).toContain(
			'<scenarios><scenario name="Plan A" locked="1" count="1" comment="Q1"><inputCells r="A1" val="8"/></scenario>' +
				'<scenario name="Text" hidden="1" count="1"><inputCells r="B1" val="abc"/></scenario></scenarios>'
		)

		ok(await session.command({ type: "scenario.show", sheet, index: 1 }))
		expect(await texts(session, sheet, ["B1", "C1"])).toEqual(["abc", "#VALUE!"])

		ok(await session.command({ type: "scenario.delete", sheet, index: 0 }))
		ok(await session.command({ type: "scenario.delete", sheet, index: 0 }))
		expect(await savedSheet(session)).not.toContain("scenarios")
		ok(await session.undo())

		const list = await session.query("scenario.list", { sheet })

		expect("refused" in list ? [] : list.scenarios.map(scenario => scenario.name)).toEqual(["Text"])
		session.close()
	})

	it("reads and writes the escapes of a scenario's texts, a comment's line break among them", async () => {
		const escaped =
			'<scenarios><scenario name="Best_x000a_case" count="2" user="Ann_x0009_B" comment="Created by Ann_x000a_Modified by _x005F_x0041_">' +
			'<inputCells r="A1" val="a_x000a_b" numFmtId="1"/><inputCells r="B1" val="20"/></scenario></scenarios>'
		const { session, sheet } = await open(CELLS + escaped)
		const read = async () => {
			const list = await session.query("scenario.list", { sheet })

			return "refused" in list ? [] : list.scenarios
		}
		const [first] = await read()

		expect([first?.name, first?.user, first?.comment, first?.cells[0]?.value]).toEqual([
			"Best\ncase",
			"Ann\tB",
			"Created by Ann\nModified by _x0041_",
			"a\nb"
		])

		ok(await session.command({ type: "scenario.show", sheet, index: 0 }))
		expect(await texts(session, sheet, ["A1"])).toEqual(["a\nb"])

		ok(
			await session.command({
				type: "scenario.set",
				sheet,
				index: null,
				scenario: {
					name: "Plan",
					comment: "one\ntwo _x0042_",
					locked: false,
					hidden: false,
					cells: [{ row: 0, col: 0 }],
					values: ["c\nd"]
				}
			})
		)
		expect((await read())[1]?.comment).toBe("one\ntwo _x0042_")

		const saved = await savedSheet(session)

		expect(saved).toContain(
			'comment="Created by Ann_x000a_Modified by _x005F_x0041_"><inputCells r="A1" numFmtId="1" val="a_x000a_b"/>'
		)
		expect(saved).toContain(
			'<scenario name="Plan" count="1" comment="one_x000a_two _x005F_x0042_"><inputCells r="A1" val="c_x000a_d"/></scenario>'
		)
	})

	it("moves a scenario's changing cells with the rows inserted above them", async () => {
		const { session, sheet } = await open(CELLS + SCENARIOS)

		ok(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))

		const list = await session.query("scenario.list", { sheet })

		expect("refused" in list ? [] : list.scenarios[0]?.cells.map(cell => [cell.row, cell.col])).toEqual([
			[2, 0],
			[2, 1]
		])
		session.close()
	})

	it("keeps a locked scenario on a protected sheet", async () => {
		const { session, sheet } = await open(
			CELLS + SCENARIOS.replace("<scenarios", '<sheetProtection sheet="1" scenarios="1"/><scenarios')
		)
		const removed = await session.command({ type: "scenario.delete", sheet, index: 1 })

		expect(removed.ok ? null : removed.refusal.detail).toBe("scenarioLocked")
		session.close()
	})
})
