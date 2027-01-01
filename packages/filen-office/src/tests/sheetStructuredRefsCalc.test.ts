import { describe, expect, it, vi } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/formulaEngine"
import { FormulaTable } from "../core/xlsx/model/formulas"
import type { SheetCommand, SheetRange } from "../core/sheet/protocol"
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
	// No engine is built yet: what the edit changes is calculated all the same, as after any other edit.
	it("calculates what names a table again when changing its shape is the workbook's first edit", async () => {
		const range = (endRow: number): SheetRange => ({ startRow: 0, startCol: 0, endRow, endCol: 1 })
		const edits = [
			[{ type: "table.resize", row: 0, col: 0, range: range(2) }, "3", "3"],
			[{ type: "table.totals", row: 0, col: 0, show: true }, "6", "5"],
			[{ type: "table.header", row: 0, col: 0, show: false }, "6", "3"]
		] as const

		for (const [edit, sum, rows] of edits) {
			const first = FIXTURE.sheets[0] as (typeof FIXTURE.sheets)[number]
			const { session, info } = await openFixture({
				...FIXTURE,
				sheets: [{ ...first, body: first.body.replace("</row>", '<c r="E1"><f>ROWS(Rates[#All])</f><v>4</v></c></row>') }]
			})
			const one = info.sheets[0]?.id ?? 0

			changeOf(await session.command({ ...edit, sheet: one }))

			const texts = tileTexts(await firstTile(session, one))
			const sheet = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			expect([texts.get("0,3"), texts.get("0,4")], edit.type).toEqual([sum, rows])
			expect(sheet, edit.type).toContain(`<f>SUM(Rates[Amount])</f><v>${sum}</v>`)
			expect(sheet, edit.type).toContain(`<f>ROWS(Rates[#All])</f><v>${rows}</v>`)
			session.close()
		}
	})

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

	it("reads a table moved by cells inserted above it alone, undone and redone", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, one))

			return [texts.get("0,3"), texts.get("2,1"), texts.get("3,1"), texts.get("4,1")]
		}

		await session.intent()
		changeOf(
			await session.command({
				type: "cells.shift",
				sheet: one,
				range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
				edit: "insert",
				axis: "rows"
			})
		)
		expect(await shown()).toEqual(["6", "2", "4", "6"])
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[4, 0, "10"]]) }))
		expect(await shown()).toEqual(["13", "2", "4", "20"])
		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await shown()).toEqual(["6", "4", "6", undefined])
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "5"]]) }))
		expect(await shown()).toEqual(["10", "4", "6", undefined])
		session.close()
	})

	it("reads the header a column inserted in the table is given, undone and redone", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]?.id ?? 0
		const read = async (col: number): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, one))

			return [6, 7, 8].map(row => texts.get(`${String(row)},${String(col)}`))
		}

		await session.intent()
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: cells([
					[6, 4, "=LEN($B$1)"],
					[7, 4, '=INDIRECT("B1")&"!"'],
					[8, 4, "=COUNTA(OFFSET($A$1,0,0,1,3))"]
				])
			})
		)
		expect(await read(4)).toEqual(["6", "Double!", "2"])
		changeOf(await session.command({ type: "axis.insert", sheet: one, axis: "cols", at: 1, count: 1 }))
		expect(await read(5)).toEqual(["6", "Column1!", "3"])
		changeOf(await session.undo())
		expect(await read(4)).toEqual(["6", "Double!", "2"])
		changeOf(await session.redo())
		expect(await read(5)).toEqual(["6", "Column1!", "3"])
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

// The fixture with a second sheet of INDIRECT formulas naming the table, their results as the file keeps them.
const INDIRECT = {
	...FIXTURE,
	sheets: [
		...FIXTURE.sheets,
		{
			name: "Two",
			body:
				'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Amount</t></is></c>' +
				[
					['SUM(INDIRECT("Rates[Amount]"))', 6],
					['SUM(INDIRECT("rates"))', 18],
					['SUM(INDIRECT("Rates["&amp;A1&amp;"]"))', 6],
					['ROWS(INDIRECT("Rates[#All]"))', 4],
					["B1*2", 12],
					['IFERROR(SUM(INDIRECT("Later")),"none")', "none"]
				]
					.map(([f, v], k) => {
						const ref = `${String.fromCharCode(66 + k)}1`

						return typeof v === "number"
							? `<c r="${ref}"><f>${f}</f><v>${v}</v></c>`
							: `<c r="${ref}" t="str"><f>${f}</f><v>${v}</v></c>`
					})
					.join("") +
				"</row></sheetData>"
		}
	]
}

describe("sheet session: INDIRECT of tables", () => {
	const opened = async () => {
		const { session, info } = await openFixture(INDIRECT)
		const [one = 0, two = 0] = info.sheets.map(sheet => sheet.id)

		await session.intent()

		return {
			session,
			one,
			two,
			shown: async (): Promise<(string | undefined)[]> => {
				const texts = tileTexts(await firstTile(session, two))

				return [1, 2, 3, 4, 5, 6].map(col => texts.get(`0,${String(col)}`))
			}
		}
	}

	it("reads a table's column, its data, and one named by a cell, and follows an edit", async () => {
		const { session, one, shown } = await opened()

		expect(await shown()).toEqual(["6", "18", "6", "4", "12", "none"])
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "10"]]) }))
		expect(await shown()).toEqual(["14", "42", "14", "4", "28", "none"])

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		expect(sheet).toContain('<f>SUM(INDIRECT("Rates[Amount]"))</f><v>14</v>')
		session.close()
	})

	it("gives #REF! for what names no table or cells of one, and keeps to one whole reference", async () => {
		const { session, two } = await opened()
		const texts = [
			"Missing",
			"Missing[Amount]",
			"Rates[Missing]",
			"Rates[#Totals]",
			"Rates[Amount]*2",
			"Rates[Amount],Rates[Double]",
			"[Amount]",
			"[1]One!A1"
		]

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: two,
				cells: cells(texts.map((text, k) => [2, k, `=SUM(INDIRECT("${text}"))`]))
			})
		)

		const shown = tileTexts(await firstTile(session, two))

		expect(texts.map((_, k) => shown.get(`2,${String(k)}`))).toEqual(texts.map(() => "#REF!"))
		session.close()
	})

	it("reads this row's cell inside the table, in R1C1 style too", async () => {
		const { session, one } = await opened()

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: cells([
					[2, 3, '=INDIRECT("Rates[@Amount]")*3'],
					[3, 3, '=SUM(INDIRECT("Rates[[#This Row],[Amount]:[Double]]",FALSE))']
				])
			})
		)

		const shown = tileTexts(await firstTile(session, one))

		expect([shown.get("2,3"), shown.get("3,3")]).toEqual(["6", "9"])
		session.close()
	})

	it("spills a column named by a typed INDIRECT, following an edit and a resize of the table, undone and redone", async () => {
		const { session, one, two } = await opened()
		const shown = async (): Promise<(string | undefined)[][]> => {
			const texts = tileTexts(await firstTile(session, two))

			return [0, 1, 2].map(col => [4, 5, 6].map(row => texts.get(`${String(row)},${String(col)}`)))
		}

		changeOf(await session.command({ type: "cells.set", sheet: two, cells: cells([[2, 0, "One!A2:A4"]]) }))
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: two,
				cells: cells([
					[4, 0, '=INDIRECT("Rates[Amount]")'],
					[4, 1, '=INDIRECT("Rates[Amount]")*2'],
					[4, 2, "=INDIRECT(A3)"],
					[4, 3, '=INDIRECT("One!A2")']
				])
			})
		)
		expect(await shown()).toEqual([
			["1", "2", "3"],
			["2", "4", "6"],
			["1", "2", "3"]
		])

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		expect(sheet).toContain('<f t="array" ref="A5:A7">INDIRECT("Rates[Amount]")</f>')
		expect(sheet).toContain('<f>INDIRECT("One!A2")</f>')
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[2, 0, "10"]]) }))
		changeOf(
			await session.command({
				type: "table.resize",
				sheet: one,
				row: 1,
				col: 0,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }
			})
		)

		const resized = [
			["1", "10", undefined],
			["2", "20", undefined],
			["1", "10", "3"]
		]

		expect(await shown()).toEqual(resized)
		changeOf(await session.undo())
		expect(await shown()).toEqual([
			["1", "10", "3"],
			["2", "20", "6"],
			["1", "10", "3"]
		])
		changeOf(await session.redo())
		expect(await shown()).toEqual(resized)
		session.close()
	})

	// No engine yet as the edit changes the table: the results its build shows are in no undo step.
	it("is back once the workbook's first edit, a table made smaller or a plain range, is undone", async () => {
		for (const edit of [
			{ type: "table.resize", row: 0, col: 0, range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 } },
			{ type: "table.toRange", row: 1, col: 0 }
		] as const) {
			const { session, info } = await openFixture(INDIRECT)
			const [one = 0, two = 0] = info.sheets.map(sheet => sheet.id)
			const shown = async (): Promise<(string | undefined)[]> => {
				const texts = tileTexts(await firstTile(session, two))

				return [1, 2, 3, 4, 5, 6].map(col => texts.get(`0,${String(col)}`))
			}

			changeOf(await session.command({ ...edit, sheet: one }))
			await vi.waitFor(async () => expect((await shown())[0]).not.toBe("6"))

			const edited = await shown()

			for (let round = 0; round < 2; round++) {
				changeOf(await session.undo())
				expect(await shown(), edit.type).toEqual(["6", "18", "6", "4", "12", "none"])
				changeOf(await session.redo())
				expect(await shown(), edit.type).toEqual(edited)
			}

			session.close()
		}
	})

	it("is back on a deleted sheet as the deletion took it, after the edit before it is undone and redone too", async () => {
		const [first, second] = INDIRECT.sheets
		const { session, info } = await openFixture({
			...INDIRECT,
			sheets: [
				{
					...first,
					body: (first?.body ?? "").replace("</row>", '<c r="E1"><f>SUM(INDIRECT("Rates[Amount]"))</f><v>6</v></c></row>')
				},
				second
			] as typeof INDIRECT.sheets
		})
		const one = info.sheets[0]?.id ?? 0
		const total = async (): Promise<string | undefined> => tileTexts(await firstTile(session, one)).get("0,4")

		await session.intent()
		await session.layout(one)
		changeOf(await session.command({ type: "axis.delete", sheet: one, axis: "rows", at: 2, count: 1 }))
		expect(await total()).toBe("4")
		changeOf(await session.command({ type: "sheet.delete", sheet: one }))

		for (const step of ["undo", "undo", "redo", "redo", "undo"] as const) changeOf(await session[step]())

		expect(await total()).toBe("4")
		session.close()
	})

	it("reads a table made after the formula naming it, its undo and redo", async () => {
		const { session, one, two } = await opened()
		const total = async (): Promise<string | undefined> => tileTexts(await firstTile(session, two)).get("4,0")

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: cells([
					[8, 0, "4"],
					[9, 0, "5"]
				])
			})
		)
		changeOf(await session.command({ type: "cells.set", sheet: two, cells: cells([[4, 0, '=SUM(INDIRECT("Table1"))']]) }))
		expect(await total()).toBe("#REF!")
		changeOf(
			await session.command({
				type: "table.create",
				sheet: one,
				range: { startRow: 7, startCol: 0, endRow: 9, endCol: 0 },
				header: true
			})
		)
		expect(await total()).toBe("9")
		changeOf(await session.undo())
		expect(await total()).toBe("#REF!")
		changeOf(await session.redo())
		expect(await total()).toBe("9")
		session.close()
	})

	it("lists a table's column in a cell's dropdown", async () => {
		const [first, second] = INDIRECT.sheets
		const lists = ['INDIRECT("Rates[Amount]")', 'INDIRECT("Rates[" &amp; $A$1 &amp; "]")', 'INDIRECT("Rates[Double]")']
			.map((formula, k) => `<dataValidation type="list" sqref="J${String(k + 1)}"><formula1>${formula}</formula1></dataValidation>`)
			.join("")
		const { session, info } = await openFixture({
			...INDIRECT,
			sheets: [
				first,
				{ ...second, body: `${second?.body ?? ""}<dataValidations count="3">${lists}</dataValidations>` }
			] as typeof INDIRECT.sheets
		})
		const two = info.sheets[1]?.id ?? 0
		const shown = (row: number) =>
			session.query("validation.list", { sheet: two, row, col: 9 }).then(list => list?.items.map(item => item.text))

		await session.intent()
		expect(await shown(0)).toEqual(["1", "2", "3"])
		expect(await shown(1)).toEqual(["1", "2", "3"])
		expect(await shown(2)).toEqual(["2", "4", "6"])
		session.close()
	})

	const edits = [
		[
			"cells inserted above it alone",
			one => [
				{
					type: "cells.shift",
					sheet: one,
					range: { startRow: 0, startCol: 0, endRow: 0, endCol: 1 },
					edit: "insert",
					axis: "rows"
				}
			],
			["6", "18", "6", "4", "12"]
		],
		[
			"a row inserted above it",
			one => [{ type: "axis.insert", sheet: one, axis: "rows", at: 0, count: 1 }],
			["6", "18", "6", "4", "12"]
		],
		[
			"a row inserted in it and filled",
			one => [
				{ type: "axis.insert", sheet: one, axis: "rows", at: 2, count: 1 },
				{ type: "cells.set", sheet: one, cells: cells([[2, 0, "100"]]) }
			],
			["106", "118", "106", "5", "212"]
		],
		["a row of it deleted", one => [{ type: "axis.delete", sheet: one, axis: "rows", at: 2, count: 1 }], ["4", "12", "4", "3", "8"]],
		[
			"its range made smaller",
			one => [{ type: "table.resize", sheet: one, row: 1, col: 0, range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 } }],
			["3", "9", "3", "3", "6"]
		],
		["its sheet renamed", one => [{ type: "sheet.rename", sheet: one, name: "My sheet" }], ["6", "18", "6", "4", "12"]],
		[
			"a column inserted beside it",
			one => [{ type: "axis.insert", sheet: one, axis: "cols", at: 0, count: 1 }],
			["6", "18", "6", "4", "12"]
		],
		["it made a range", one => [{ type: "table.toRange", sheet: one, row: 1, col: 0 }], ["#REF!", "#REF!", "#REF!", "#REF!", "#REF!"]]
	] as const satisfies readonly (readonly [string, (one: number) => SheetCommand[], readonly string[]])[]

	for (const [label, commands, expected] of edits)
		it(`reads the table where it is after ${label}, undone and redone`, async () => {
			const { session, one, shown } = await opened()
			const before = ["6", "18", "6", "4", "12"]
			const list = commands(one)

			for (const command of list) changeOf(await session.command(command))

			expect((await shown()).slice(0, 5)).toEqual(expected)

			for (let step = 0; step < list.length; step++) changeOf(await session.undo())

			expect((await shown()).slice(0, 5)).toEqual(before)

			for (let step = 0; step < list.length; step++) changeOf(await session.redo())

			expect((await shown()).slice(0, 5)).toEqual(expected)
			session.close()
		})

	// The sheets before the formulas' own changing in number: their own cells, where the table's are, hold other values.
	for (const [label, order, command] of [
		["added first", [], { type: "sheet.add", index: 0 }],
		["added between them", [], { type: "sheet.add", index: 1 }],
		["added last", [], { type: "sheet.add" }],
		["deleted before them", ["Front"], "delete"],
		["moved from before them", ["Front"], "move"]
	] as const)
		it(`reads the table with a sheet ${label}, undone and redone`, async () => {
			const { session, info } = await openFixture({
				...INDIRECT,
				sheets: [...order.map(name => ({ name, body: "<sheetData/>" })), ...INDIRECT.sheets]
			} as typeof INDIRECT)
			const ids = info.sheets.map(sheet => sheet.id)
			const [one = 0, two = 0] = ids.slice(order.length)
			const shown = async (): Promise<(string | undefined)[]> => {
				const texts = tileTexts(await firstTile(session, two))

				return [1, 2, 3, 4, 5, 6].map(col => texts.get(`0,${String(col)}`))
			}
			const front = ids[0] ?? 0
			const change: SheetCommand =
				command === "delete"
					? { type: "sheet.delete", sheet: front }
					: command === "move"
						? { type: "sheet.move", sheet: front, to: 2 }
						: command

			await session.intent()
			changeOf(
				await session.command({
					type: "cells.set",
					sheet: two,
					cells: cells([
						[1, 0, "1000"],
						[2, 1, "=SHEET()"]
					])
				})
			)

			const before = ["6", "18", "6", "4", "12", "none"]

			expect(await shown()).toEqual(before)
			changeOf(await session.command(change))
			expect(await shown()).toEqual(before)
			changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "101"]]) }))
			expect(await shown()).toEqual(["106", "318", "106", "4", "212", "none"])
			changeOf(await session.undo())
			changeOf(await session.undo())
			expect(await shown()).toEqual(before)
			changeOf(await session.redo())
			expect(await shown()).toEqual(before)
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
