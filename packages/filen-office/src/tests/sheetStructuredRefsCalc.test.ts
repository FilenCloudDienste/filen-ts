import { describe, expect, it, vi } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/formulaEngine"
import { FormulaTable } from "../core/xlsx/model/formulas"
import type { Slicing } from "../core/slicing"
import { parts } from "./xlsxWriteFixtures"
import { IMMEDIATE, type OpenedFixture, cells, changeOf, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// Structured references (ECMA-376 Part 1 §18.5; [MS-XLSX] §2.2.2) calculated as the cells they name: a table's
// column, a calculated column reading its own row, and a reference typed outside the table.

const HEADER =
	'<row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c><c r="B1" t="inlineStr"><is><t>Double</t></is></c>' +
	'<c r="D1"><f>SUM(Rates[Amount])</f><v>6</v></c></row>'

function dataRow(row: number, amount: number): string {
	return `<row r="${String(row)}"><c r="A${String(row)}"><v>${String(amount)}</v></c><c r="B${String(row)}"><f>Rates[[#This Row],[Amount]]*2</f><v>${String(amount * 2)}</v></c></row>`
}

const FIXTURE = {
	sheets: [
		{
			name: "One",
			body:
				`<sheetData>${HEADER}${dataRow(2, 1)}${dataRow(3, 2)}${dataRow(4, 3)}</sheetData>` +
				'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
			rels: relationship("rId1", "table", "../tables/table1.xml")
		}
	],
	parts: {
		"xl/tables/table1.xml": {
			type: TYPES.table,
			text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Rates" displayName="Rates" ref="A1:B4"><autoFilter ref="A1:B4"/><tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>'
		}
	}
}

// More data rows than one engine slice, each with a calculated column reading its own row and a cell outside the
// table reading the whole column, and a row under the table: growing the table over it gives the engine more than one
// slice of cells again.
const ROWS = 9000

function manyRows(): typeof FIXTURE {
	const rows = ['<row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c><c r="B1" t="inlineStr"><is><t>Double</t></is></c></row>']

	for (let r = 2; r <= ROWS + 1; r++)
		rows.push(
			`<row r="${String(r)}"><c r="A${String(r)}"><v>${String(r)}</v></c><c r="B${String(r)}"><f>Rates[[#This Row],[Amount]]*2</f><v>${String(r * 2)}</v></c>` +
				`<c r="D${String(r)}"><f>ROWS(Rates[Amount])</f><v>${String(ROWS)}</v></c></row>`
		)

	rows.push(`<row r="${String(ROWS + 2)}"><c r="A${String(ROWS + 2)}"><v>7</v></c></row>`)

	const ref = `A1:B${String(ROWS + 1)}`

	return {
		sheets: [
			{
				name: "One",
				body: `<sheetData>${rows.join("")}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		parts: {
			"xl/tables/table1.xml": {
				type: TYPES.table,
				text: `<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Rates" displayName="Rates" ref="${ref}"><autoFilter ref="${ref}"/><tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>`
			}
		}
	}
}

const GROW = { type: "table.resize", row: 1, col: 0, range: { startRow: 0, startCol: 0, endRow: ROWS + 1, endCol: 1 } } as const

function fullCalc(workbook: string): boolean {
	return /<calcPr[^>]*\sfullCalcOnLoad="(?:1|true)"/.test(workbook)
}

describe("sheet session: structured references", () => {
	it("calculates a table's column and a calculated column's row again after an edit, and keeps the references", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "10"]]) }))

		const texts = tileTexts(await firstTile(session, one))
		const files = parts(await savedBytes(session))
		const sheet = files["xl/worksheets/sheet1.xml"] ?? ""

		expect([texts.get("0,3"), texts.get("2,1"), texts.get("1,1")]).toEqual(["14", "20", "2"])
		expect(sheet).toContain("<f>SUM(Rates[Amount])</f><v>14</v>")
		expect(sheet).toContain("<f>Rates[[#This Row],[Amount]]*2</f><v>20</v>")
		expect(fullCalc(files["xl/workbook.xml"] ?? "")).toBe(false)
		session.close()
	})

	it("calculates one typed outside the table, and leaves one naming a table that is not there uncalculated", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: cells([
					[6, 3, "=AVERAGE(Rates[Amount])+COUNT(Rates[#All])"],
					[7, 3, "=SUM(Missing[Amount])"]
				])
			})
		)

		const texts = tileTexts(await firstTile(session, one))

		expect([texts.get("6,3"), texts.get("7,3")]).toEqual(["8", "#ERROR!"])
		session.close()
	})

	it("reads the table as a row inserted in it, its undo and redo leave it", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, one))

			return [texts.get("0,3"), texts.get("1,1"), texts.get("2,1"), texts.get("3,1"), texts.get("4,1")]
		}

		await session.intent()
		changeOf(await session.command({ type: "axis.insert", sheet: one, axis: "rows", at: 1, count: 1 }))
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "100"]]) }))
		expect((await shown())[0]).toBe("106")

		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await shown()).toEqual(["6", "2", "4", "6", undefined])

		changeOf(await session.redo())
		changeOf(await session.redo())
		expect((await shown())[0]).toBe("106")
		session.close()
	})

	it("keeps calculating a typed reference after a filter of the table, its undo and the typing's undo and redo", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		await session.intent()
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 4, "=SUM(Rates[Amount])"]]) }))
		changeOf(
			await session.command({
				type: "filter.column",
				sheet: one,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["1", "2"], blank: false, dates: [] }
			})
		)
		changeOf(await session.undo())
		changeOf(await session.undo())
		changeOf(await session.redo())
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "10"]]) }))

		expect(tileTexts(await firstTile(session, one)).get("0,4")).toBe("15")
		session.close()
	})

	it("spills a table's column typed after the sheet is renamed", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		await session.intent()
		changeOf(await session.command({ type: "sheet.rename", sheet: one, name: "Renamed" }))
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 5, "=Rates[Amount]*2"]]) }))

		const texts = tileTexts(await firstTile(session, one))

		expect([texts.get("0,5"), texts.get("1,5"), texts.get("2,5")]).toEqual(["2", "4", "6"])
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toMatch(/<c r="F1" cm="1"><f t="array" ref="F1:F3">/)
		session.close()
	})

	it("keeps calculating a typed reference after the sheet's rename and the typing's undo and redo", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		await session.intent()
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 4, "=SUM(Rates[Amount])"]]) }))
		changeOf(await session.command({ type: "sheet.rename", sheet: one, name: "Renamed" }))
		changeOf(await session.undo())
		changeOf(await session.undo())
		changeOf(await session.redo())
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "10"]]) }))

		expect(tileTexts(await firstTile(session, one)).get("0,4")).toBe("15")
		session.close()
	})

	it("gives the engine again only the formulas a row inserted in the table resolves differently", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		await session.intent()

		const set = vi.spyOn(FormulaEngine.prototype, "set")

		try {
			changeOf(await session.command({ type: "axis.insert", sheet: one, axis: "rows", at: 2, count: 1 }))

			const given = set.mock.calls.flatMap(([, cells]) => cells.map(cell => `${String(cell.row)},${String(cell.col)}`))

			// The column total and the calculated column's rows were moved and recalculated by the insert itself.
			expect(given).not.toContain("0,3")
			expect(given).not.toContain("1,1")
			expect(given).not.toContain("4,1")
		} finally {
			set.mockRestore()
		}

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "100"]]) }))

		const texts = tileTexts(await firstTile(session, one))

		expect([texts.get("0,3"), texts.get("1,1"), texts.get("3,1"), texts.get("4,1")]).toEqual(["106", "2", "4", "6"])
		session.close()
	})

	it("reads a table moved by a row inserted above it", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		await session.intent()
		changeOf(await session.command({ type: "axis.insert", sheet: one, axis: "rows", at: 0, count: 1 }))
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "10"]]) }))

		const texts = tileTexts(await firstTile(session, one))

		expect([texts.get("1,3"), texts.get("2,1"), texts.get("3,1")]).toEqual(["15", "20", "4"])
		session.close()
	})

	it("calculates a table whose name holds a letter outside ASCII", async () => {
		const unicode = JSON.parse(JSON.stringify(FIXTURE).replaceAll("Rates", "Umsätze").replaceAll("Amount", "Betrag")) as typeof FIXTURE
		const { session, info } = await openFixture(unicode)
		const one = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "10"]]) }))

		const texts = tileTexts(await firstTile(session, one))

		expect([texts.get("0,3"), texts.get("2,1")]).toEqual(["14", "20"])
		session.close()
	})

	it("gives the host turns while it finds and recalculates the many formulas a resized table changes, to the same values", async () => {
		const pause = vi.fn(() => Promise.resolve())
		const many = manyRows()
		const resized = async (slicing: Slicing): Promise<{ order: string; shown: string[] }> => {
			const { session, info } = await openFixture(many, { slicing })
			const one = info.sheets[0]?.id ?? 0

			await session.intent()
			pause.mockClear()

			const spies = {
				b: vi.spyOn(FormulaTable.prototype, "holdsBracket"),
				h: vi.spyOn(FormulaEngine.prototype, "holdEvaluation"),
				s: vi.spyOn(FormulaEngine.prototype, "set"),
				r: vi.spyOn(FormulaEngine.prototype, "releaseEvaluation")
			}
			const calls: [number, string][] = []

			try {
				changeOf(await session.command({ ...GROW, sheet: one }))

				for (const [name, spy] of [["p", pause], ...Object.entries(spies)] as const)
					for (const at of spy.mock.invocationCallOrder) calls.push([at, name])
			} finally {
				for (const spy of Object.values(spies)) spy.mockRestore()
			}

			const tiles = Uint32Array.from({ length: Math.ceil((ROWS + 2) / 64) * 2 }, (_, i) => (i % 2 === 0 ? i / 2 : 0))
			const shown: string[] = []

			for (const tile of (await session.tiles(one, tiles)).tiles) {
				const texts = tileTexts(tile)

				for (let r = tile.tileRow * 64; r < tile.tileRow * 64 + 64 && r <= ROWS + 1; r++)
					shown.push(`${texts.get(`${String(r)},1`) ?? ""}|${texts.get(`${String(r)},3`) ?? ""}`)
			}

			session.close()

			return {
				order: calls
					.sort((a, b) => a[0] - b[0])
					.map(call => call[1])
					.join("")
					.replaceAll(/b+/g, "b"),
				shown
			}
		}

		const sliced = await resized({ sliceMs: 0, now: () => 0, pause })
		const whole = await resized({ ...IMMEDIATE, pause })

		// b: the table scan judging formulas, p: a turn given to the host, h/s/r: evaluation held, a slice of cells given
		// again, evaluation released. The scan yields between its blocks, the cells go in slices with a turn after each,
		// and their recalculation yields too; without a slice due nothing yields.
		expect(sliced.order).toMatch(/^[bp]*bp+b[bp]*h(?:sp)+rp+$/)
		expect(whole.order).toMatch(/^bhs+r$/)
		expect(sliced.shown).toEqual(whole.shown)
		expect(sliced.shown[1]).toBe(`4|${String(ROWS + 1)}`)
	})

	it("leaves the engine alone when the session closes while the table scan gives the host a turn", async () => {
		let session: OpenedFixture["session"] | null = null
		const judged = vi.spyOn(FormulaTable.prototype, "holdsBracket")
		const pause = vi.fn(() => {
			if (judged.mock.calls.length > 0) session?.close()

			return Promise.resolve()
		})
		const opened = await openFixture(manyRows(), { slicing: { sliceMs: 0, now: () => 0, pause } })
		const one = opened.info.sheets[0]?.id ?? 0

		await opened.session.intent()
		judged.mockClear()
		session = opened.session

		const hold = vi.spyOn(FormulaEngine.prototype, "holdEvaluation")

		try {
			await opened.session.command({ ...GROW, sheet: one })
			expect(judged).toHaveBeenCalled()
			expect(hold).not.toHaveBeenCalled()
		} finally {
			judged.mockRestore()
			hold.mockRestore()
		}
	})

	it("previews a formula reading a table's column, and refuses one reading this row", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0

		expect(await session.query("formulaPreview", { sheet: one, formula: "=SUM(Rates[Amount])*2" })).toMatchObject({ value: 12 })
		expect(await session.query("formulaPreview", { sheet: one, formula: "=Rates[[#This Row],[Amount]]" })).toEqual({
			refused: "formula"
		})
		session.close()
	})
})

describe("a typed formula taking table columns into an operation", () => {
	it("is calculated over the columns whole", async () => {
		for (const live of [false, true]) {
			const { session } = await openFixture(FIXTURE)

			if (live) changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[8, 8, "1"]]) }))

			changeOf(
				await session.command({
					type: "cells.set",
					sheet: 0,
					cells: cells([
						[0, 4, "=SUM(Rates[Amount]*Rates[Double])"],
						[1, 4, "=SUM(Rates[Amount])*2"]
					])
				})
			)

			const texts = tileTexts(await firstTile(session, 0))

			expect([texts.get("0,4"), texts.get("1,4")]).toEqual(["28", "12"])

			const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			expect(xml).toMatch(/<f t="array"[^>]*>SUM\(Rates\[Amount\]\*Rates\[Double\]\)<\/f>/u)
			expect(xml).toContain("<f>SUM(Rates[Amount])*2</f>")
			session.close()
		}
	})
})
