import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetSessionApi } from "../core/sheet/protocol"
import { firstTile, tileEntry } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// SUBTOTAL leaves out the rows a filter hides for every function, and rows hidden by hand too for 101-111
// (support.microsoft.com "SUBTOTAL function"); hiding, showing, filtering and their undo and redo recalculate it.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

async function shown(session: SheetSessionApi, row: number, col: number): Promise<string | undefined> {
	return tileEntry(await firstTile(session, 0), row, col)?.text
}

const NUMBERS = sheetBody([
	[1],
	[2],
	[4],
	[8],
	[
		{ f: "SUBTOTAL(109,A1:A4)", v: 15 },
		{ f: "SUBTOTAL(9,A1:A4)", v: 15 }
	]
])

describe("SUBTOTAL over hidden rows", () => {
	it("leaves rows hidden by hand out of 101-111 only, through undo and redo", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: NUMBERS }] })

		await session.intent()
		ok(await session.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 1, end: 1 }], hidden: true }))
		expect([await shown(session, 4, 0), await shown(session, 4, 1)]).toEqual(["13", "15"])

		ok(await session.undo())
		expect(await shown(session, 4, 0)).toBe("15")

		ok(await session.redo())
		expect(await shown(session, 4, 0)).toBe("13")

		ok(await session.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 1, end: 1 }], hidden: false }))
		expect(await shown(session, 4, 0)).toBe("15")
		session.close()
	})

	it("leaves the rows an autofilter hides out of every function", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: NUMBERS }] })
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 0 }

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
		expect([await shown(session, 4, 0), await shown(session, 4, 1)]).toEqual(["11", "11"])

		ok(await session.undo())
		expect([await shown(session, 4, 0), await shown(session, 4, 1)]).toEqual(["15", "15"])

		ok(await session.redo())
		expect(await shown(session, 4, 1)).toBe("11")

		ok(await session.command({ type: "filter.clear", sheet: 0, row: 0, col: 0 }))
		expect(await shown(session, 4, 1)).toBe("15")
		session.close()
	})

	it("follows a filter put on rows hidden by hand, which shows them", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: NUMBERS }] })

		await session.intent()
		ok(await session.command({ type: "axis.hide", sheet: 0, axis: "rows", spans: [{ start: 2, end: 2 }], hidden: true }))
		expect(await shown(session, 4, 0)).toBe("11")

		ok(
			await session.command({
				type: "filter.toggle",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 0 },
				active: { row: 0, col: 0 }
			})
		)
		expect(await shown(session, 4, 0)).toBe("15")

		ok(await session.undo())
		expect(await shown(session, 4, 0)).toBe("11")

		ok(await session.redo())
		expect(await shown(session, 4, 0)).toBe("15")
		session.close()
	})

	it("keeps a table's total row on what its filter shows", async () => {
		const rows: (number | string | { f: string; v: number })[][] = [
			["Fruit", "Count"],
			["apple", 3],
			["pear", 7],
			["apple", 1],
			["fig", 5],
			["pear", 9]
		]
		const body = sheetBody([...rows, ["Total", { f: "SUBTOTAL(109,B2:B6)", v: 25 }]])
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: `${body}<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": {
					type: TYPES.table,
					text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Fruit" displayName="Fruit" ref="A1:B7" totalsRowCount="1"><autoFilter ref="A1:B6"/><tableColumns count="2"><tableColumn id="1" name="Fruit" totalsRowLabel="Total"/><tableColumn id="2" name="Count" totalsRowFunction="sum"/></tableColumns></table>'
				}
			}
		})

		await session.intent()
		ok(
			await session.command({
				type: "filter.column",
				sheet: 0,
				row: 0,
				col: 1,
				criteria: { kind: "dynamic", type: "aboveAverage" }
			})
		)
		expect(await shown(session, 6, 1)).toBe("16")

		ok(await session.undo())
		expect(await shown(session, 6, 1)).toBe("25")
		session.close()
	})

	// Excel's formulas for the rows shown that match: a SUBTOTAL of each row's own cell.
	it("leaves them out row by row where OFFSET or INDIRECT gives each row's cell", async () => {
		const formulas = [
			{ f: 'SUMPRODUCT(SUBTOTAL(103,OFFSET(B2,ROW(B2:B6)-ROW(B2),0))*(A2:A6="x")*B2:B6)', v: 9 },
			{ f: 'SUMPRODUCT(SUBTOTAL(3,OFFSET(B2,ROW(B2:B6)-MIN(ROW(B2:B6)),0,1)),--(A2:A6="y"))', v: 2 },
			{ f: "SUMPRODUCT(SUBTOTAL(109,OFFSET(B2,ROW(B2:B6)-ROW(B2),0)))", v: 15 },
			{ f: 'SUMPRODUCT(SUBTOTAL(103,INDIRECT("B"&ROW(B2:B6)))*B2:B6)', v: 15 },
			{ f: "SUMPRODUCT(AGGREGATE(9,5,OFFSET(B2,ROW(B2:B6)-ROW(B2),0)))", v: 15 },
			// One cell.
			{ f: "SUBTOTAL(103,OFFSET(B2,B2,0))", v: 1 },
			{ f: "_xlfn.LET(_xlpm.r,B3:B3,SUBTOTAL(103,_xlpm.r))", v: 1 }
		]
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["Kind", "Count"], ["x", 1], ["y", 2], ["x", 3], ["y", 4], ["x", 5], [], formulas]) }]
		})
		const all = async () => Promise.all(formulas.map((_, col) => shown(session, 7, col)))
		const before = ["9", "2", "15", "15", "15", "1", "1"]

		await session.intent()
		expect(await all()).toEqual(before)

		ok(
			await session.command({
				type: "axis.hide",
				sheet: 0,
				axis: "rows",
				spans: [
					{ start: 2, end: 2 },
					{ start: 4, end: 4 }
				],
				hidden: true
			})
		)
		// Function 3 counts what is hidden by hand.
		expect(await all()).toEqual(["9", "2", "9", "9", "9", "0", "0"])
		ok(await session.undo())
		expect(await all()).toEqual(before)

		ok(
			await session.command({
				type: "filter.toggle",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: 5, endCol: 1 },
				active: { row: 0, col: 0 }
			})
		)
		ok(
			await session.command({
				type: "filter.column",
				sheet: 0,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["y"], blank: false, dates: [] }
			})
		)
		expect(await all()).toEqual(["0", "2", "6", "6", "6", "1", "1"])
		ok(await session.undo())
		expect(await all()).toEqual(before)
		session.close()
	})
})

describe("Subtotal over many groups", () => {
	it("is undone after a further edit, and redone, with a formula in every row", async () => {
		const ROWS = 3000
		const GROUPS = 600
		const body = sheetBody([
			["Group", "Count", "Double"],
			...Array.from({ length: ROWS }, (_, k) => [Math.floor((k * GROUPS) / ROWS), k, { f: `B${String(k + 2)}*2`, v: k * 2 }])
		])
		const { session } = await openKeys({ sheets: [{ name: "S", body }] })
		const rows = async (): Promise<number> => (await session.layout(0)).rowCount
		const set = async (text: string): Promise<void> =>
			ok(
				await session.command({
					type: "cells.set",
					sheet: 0,
					cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(1), inputs: [text] }
				})
			)

		await session.intent()
		await set("5")
		ok(
			await session.command({
				type: "data.subtotal",
				sheet: 0,
				range: { startRow: 0, startCol: 0, endRow: ROWS, endCol: 2 },
				groupBy: 0,
				fn: 9,
				columns: [1],
				replace: false,
				labels: { group: "{value} Total", grand: "Grand" }
			})
		)
		expect(await rows()).toBe(ROWS + GROUPS + 2)
		expect(await shown(session, 6, 1)).toBe("15")
		await set("6")

		for (let k = 0; k < 2; k++) ok(await session.undo())

		expect(await rows()).toBe(ROWS + 1)
		expect([await shown(session, 6, 1), await shown(session, 6, 2)]).toEqual(["5", "10"])

		// What was typed before it is still there to undo.
		expect((await session.undo()).ok).toBe(true)
		expect(await shown(session, 1, 2)).toBe("0")

		for (let k = 0; k < 2; k++) ok(await session.redo())

		expect(await rows()).toBe(ROWS + GROUPS + 2)
		expect([await shown(session, 6, 1), await shown(session, 7, 2)]).toEqual(["15", "10"])
		session.close()
	}, 60_000)
})
