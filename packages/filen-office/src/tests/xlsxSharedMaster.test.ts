import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import type { SheetCommand } from "../core/sheet/protocol"
import { XLSX_FEATURES } from "../core/sheet/commands"
import { sheetRegistry } from "../core/sheet/registry"
import { RenderStyleTable, SheetSession, sessionFeature } from "../core/sheet/session"
import { cellName } from "../core/sheet/refs/cellRef"
import { XlsxDocument } from "../core/xlsx/edit/document"
import type { SheetStore } from "../core/xlsx/model/store"
import { moveRelativeReferences, openXlsx } from "../core/xlsx/read/index"
import { planRefEdit } from "../core/xlsx/refs/index"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { cells, changeOf, firstTile, IMMEDIATE, openFixture, savedBytes, tileEntry, type OpenedFixture } from "./sheetSessionFixtures"
import { buildFixture, openWorkbook, parts, saved, type Fixture } from "./xlsxWriteFixtures"

// A shared formula whose master is not its ref's top-left (Excel writes such groups: the master is the cell holding
// the text, ECMA-376 Part 1 §18.3.1.40): every child's references move from the master's own cell, the children
// before it included.
const SHEET =
	'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c><c r="D1"><v>4</v></c></row>' +
	'<row r="2"><c r="A2"><f t="shared" si="0"/><v>10</v></c><c r="B2"><f t="shared" si="0"/><v>20</v></c>' +
	'<c r="C2"><f t="shared" ref="A2:D3" si="0">C1*10</f><v>30</v></c><c r="D2"><f t="shared" si="0"/><v>40</v></c></row>' +
	'<row r="3"><c r="A3"><f t="shared" si="0"/><v>100</v></c></row></sheetData>'

describe("a shared formula whose master is not its range's first cell", () => {
	it("moves each child's references from the master's own cell", async () => {
		const opened = await openXlsx(bytesSource(buildXlsx({ sheets: [{ name: "One", body: SHEET }] })))

		if (!opened.ok) throw new Error(opened.reason)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

		try {
			const sheet = document.worksheets()[0]?.id ?? 0
			const model = await document.ready(sheet)
			const store = model.store as SheetStore
			const text = (row: number, col: number): string => document.formulaText(model, store.formula(store.locate(row, col)), row, col)

			expect([text(1, 0), text(1, 1), text(1, 2), text(1, 3), text(2, 0)]).toEqual(["A1*10", "B1*10", "C1*10", "D1*10", "A2*10"])

			const engine = document.buildEngine()

			expect([0, 1, 2, 3].map(col => engine.result(0, 1, col).value)).toEqual([10, 20, 30, 40])
		} finally {
			document.close()
		}
	})
})

// A filled run of one text, as the shared formula Excel writes or as ordinary formulas: each cell reads the same.
function filled(shared: boolean, at: readonly { row: number; col: number }[], master: number, text: string): Map<string, string> {
	const from = at[master]!
	const rows = at.map(cell => cell.row)
	const cols = at.map(cell => cell.col)
	// From the sheet's corner side: a constant's cell before the first member too.
	const ref = `${cellName(Math.max(0, Math.min(...rows) - 1), Math.min(...cols))}:${cellName(Math.max(...rows), Math.max(...cols))}`

	return new Map(
		at.map((cell, k) => [
			`${String(cell.row)},${String(cell.col)}`,
			!shared
				? `<f>${moveRelativeReferences(text, cell.row - from.row, cell.col - from.col)}</f>`
				: k === master
					? `<f t="shared" ref="${ref}" si="0">${text}</f>`
					: '<f t="shared" si="0"/>'
		])
	)
}

function data(formulas: ReadonlyMap<string, string>, values: ReadonlyMap<string, number> = new Map()): string {
	let out = ""

	for (let row = 0; row < 12; row++) {
		let line = ""

		for (let col = 0; col < 12; col++) {
			const key = `${String(row)},${String(col)}`
			const formula = formulas.get(key)
			const value = values.get(key)

			if (formula !== undefined || value !== undefined)
				line += `<c r="${cellName(row, col)}">${formula ?? ""}<v>${String(value ?? 0)}</v></c>`
		}

		if (line !== "") out += `<row r="${String(row + 1)}">${line}</row>`
	}

	return `<sheetData>${out}</sheetData>`
}

// Every formula of a saved package's sheets as its cell reads it.
async function read(bytes: Uint8Array): Promise<string[]> {
	const workbook = await openWorkbook(bytes)
	const out: string[] = []

	for (const entry of workbook.sheets) {
		const store = (await workbook.load(entry.id)).store as SheetStore

		for (let row = 0; row < 20; row++)
			for (let col = 0; col < 20; col++) {
				const id = store.formula(store.locate(row, col))

				if (id >= 0) out.push(`${entry.name}!${cellName(row, col)} ${store.formulas.expanded(id, row, col)}`)
			}
	}

	return out
}

describe("rows and columns inserted and deleted around a shared formula", () => {
	it("leave each cell reading what an ordinary formula would, wherever the master lies", { timeout: 120_000 }, async () => {
		const mismatches: string[] = []
		let compared = 0

		for (const axis of ["rows", "cols"] as const)
			for (const own of [true, false])
				for (const master of [0, 1, 3])
					for (const offset of [-3, -1, 0, 2]) {
						// Four cells along the axis from the fourth row (column), reading `offset` away along it.
						const at = [3, 4, 5, 6].map(k => (axis === "rows" ? { row: k, col: 5 } : { row: 5, col: k }))
						const to = 3 + master + offset
						const cell = axis === "rows" ? cellName(to, 1) : cellName(1, to)
						const text = own ? `${cell}*2` : `SUM(Data!${cell}:${cell})`
						const fixture = (shared: boolean): Uint8Array =>
							buildFixture({
								sheets: own
									? [{ name: "Data", body: data(filled(shared, at, master, text)) }]
									: [
											{ name: "Data", body: "<sheetData/>" },
											{ name: "Two", body: data(filled(shared, at, master, text)) }
										]
							})
						const sources = [fixture(true), fixture(false)]

						for (const type of ["insert", "delete"] as const)
							for (let k = 0; k < 10; k += type === "insert" ? 1 : 2) {
								const results: string[][] = []

								for (const source of sources) {
									const workbook = await openWorkbook(source)
									const planned = await planRefEdit(workbook, {
										kind: "axis",
										sheet: 0,
										shift: { type, axis, at: k, count: type === "insert" ? 1 : 2 }
									})

									if (!planned.ok) throw new Error(JSON.stringify(planned.refusal))

									planned.plan.apply()
									results.push(await read(await saved(workbook)))
								}

								compared++

								if (JSON.stringify(results[0]) !== JSON.stringify(results[1]))
									mismatches.push(
										`${text} from ${cellName(at[master]!.row, at[master]!.col)}, ${type} ${axis} ${String(k)}`
									)
							}
					}

		expect(compared).toBe(720)
		expect(mismatches).toEqual([])
	})
})

describe("the cells of a shared formula an edit elsewhere changes", () => {
	// What both sheets show and hold, and the values saved.
	const shown = async (opened: OpenedFixture): Promise<string[]> => {
		const out: string[] = []

		for (const sheet of opened.info.sheets) {
			const tile = await firstTile(opened.session, sheet.id)

			for (let row = 0; row < 12; row++)
				for (let col = 0; col < 12; col++) {
					const entry = tileEntry(tile, row, col)

					if (entry !== null) out.push(`${String(sheet.id)}!${cellName(row, col)}: ${entry.text} ${entry.input ?? ""}`)
				}
		}

		const files = parts(await savedBytes(opened.session))

		for (const name of ["xl/worksheets/sheet1.xml", "xl/worksheets/sheet2.xml"])
			for (const match of (files[name] ?? "").matchAll(/<c r="(\w+)"[^>]*>.*?<v>([^<]*)<\/v>/g))
				out.push(`${name} ${match[1] ?? ""}=${match[2] ?? ""}`)

		return out
	}
	// A1:B8 numbers; D3:D7 on their own sheet and on Two read `text` as filled down from the first, with their results.
	const fixture = (shared: boolean, text: string, value: (row: number) => number, two = text): Fixture => {
		const at = [2, 3, 4, 5, 6].map(row => ({ row, col: 3 }))
		const results = new Map(at.map(({ row }): [string, number] => [`${String(row)},3`, value(row)]))
		const numbers = new Map<string, number>()

		for (let row = 0; row < 8; row++) {
			numbers.set(`${String(row)},0`, row + 1)
			numbers.set(`${String(row)},1`, 10 * (row + 1))
		}

		return {
			sheets: [
				{ name: "Data", body: data(filled(shared, at, 0, text), new Map([...numbers, ...results])) },
				{ name: "Two", body: data(filled(shared, at, 0, two), results) }
			]
		}
	}
	// The commands on a shared and an ordinary copy: both show and save the same after each.
	const alike = async (
		copy: (shared: boolean) => Fixture,
		commands: readonly ((sheet: number) => SheetCommand | "undo" | "redo")[]
	): Promise<string[]> => {
		const shared = await openFixture(copy(true))
		const ordinary = await openFixture(copy(false))
		let last: string[] = []

		for (const command of commands) {
			for (const opened of [shared, ordinary]) {
				const next = command(opened.info.sheets[0]!.id)

				changeOf(
					next === "undo"
						? await opened.session.undo()
						: next === "redo"
							? await opened.session.redo()
							: await opened.session.command(next)
				)
			}

			last = await shown(ordinary)
			expect(await shown(shared), JSON.stringify(command(0))).toEqual(last)
		}

		shared.session.close()
		ordinary.session.close()

		return last
	}
	const set = (row: number, col: number, input: string) => (sheet: number) =>
		({ type: "cells.set", sheet, cells: cells([[row, col, input]]) }) as const
	const undo = () => "undo" as const
	const redo = () => "redo" as const

	it("are calculated again when cells they read are shifted", async () => {
		const copy = (shared: boolean) => fixture(shared, "A3*2", row => (row + 1) * 2, "Data!A3*2")

		for (const edit of ["insert", "delete"] as const) {
			const shift = (sheet: number) =>
				({ type: "cells.shift", sheet, range: { startRow: 3, startCol: 0, endRow: 3, endCol: 0 }, edit, axis: "rows" }) as const
			const last = await alike(copy, [shift, set(5, 0, "100"), undo, undo, redo, set(6, 0, "50")])

			if (edit === "insert") expect(last).toContain("xl/worksheets/sheet2.xml D6=100")
		}
	})

	it("are calculated again after the undo of a delete of what they read", async () => {
		const copy = (shared: boolean) => fixture(shared, "B3*$A$1", row => 10 * (row + 1), "Data!B3*Data!$A$1")
		const remove = (axis: "rows" | "cols", at: number) => (sheet: number) =>
			({ type: "axis.delete", sheet, axis, at, count: 1 }) as const

		for (const [axis, at] of [
			["rows", 0],
			["cols", 0],
			["cols", 1]
		] as const) {
			const last = await alike(copy, [remove(axis, at), undo, set(3, 1, "7"), set(0, 0, "20"), undo, undo, redo])

			expect(last).toContain("xl/worksheets/sheet1.xml D4=7")
		}
	})

	it("are calculated again after that undo whether or not the rows give them back what they read", { timeout: 60_000 }, async () => {
		const sum = (from: number, to: number): number => (10 * (to * (to + 1) - (from - 1) * from)) / 2

		for (const [text, value] of [
			["SUM(B2:B4)", (row: number) => sum(row, row + 2)],
			["SUM($B$1:B3)", (row: number) => sum(1, row + 1)],
			["SUM($B$2:$B$6)+A3", (row: number) => sum(2, 6) + row + 1]
		] as const) {
			const copy = (shared: boolean) => fixture(shared, text, value, text.replace(/(?=\$?B\$?\d:|A3)/g, "Data!"))

			// The first row read, the last one, one inside, one row before the group.
			for (const at of [1, 5, 3, 0])
				await alike(copy, [
					sheet => ({ type: "axis.delete", sheet, axis: "rows", at, count: 1 }),
					undo,
					set(1, 1, "7"),
					set(5, 1, "9"),
					undo,
					undo,
					redo
				])
		}
	})

	it("are calculated again after that undo where OFFSET reads a deleted cell their text does not name", { timeout: 60_000 }, async () => {
		// D3's text, in the group cut at a row and with a row before it deleted.
		for (const [text, value] of [
			["B3-OFFSET(B3,-1,0)", () => 10],
			["OFFSET(A3,-1,0)*2", (row: number) => row * 2],
			["SUM(OFFSET(A3,-1,0,2,1))", (row: number) => row * 2 + 1]
		] as const) {
			const copy = (shared: boolean) => fixture(shared, text, value, text.replace(/(?=[AB]3)/g, "Data!"))

			for (const at of [3, 1])
				await alike(copy, [
					sheet => ({ type: "axis.delete", sheet, axis: "rows", at, count: 1 }),
					undo,
					set(3, 0, "100"),
					set(3, 1, "7"),
					set(1, 0, "50"),
					set(1, 1, "9"),
					undo,
					redo
				])
		}
	})

	it("are given back by the undo of a delete, but for those that read a deleted cell", async () => {
		const lost = async (text: string, at: number): Promise<{ readonly changed: number; readonly lost: string[] }> => {
			const workbook = await openWorkbook(buildFixture(fixture(true, text, () => 0)))
			const planned = await planRefEdit(workbook, { kind: "axis", sheet: 0, shift: { type: "delete", axis: "rows", at, count: 1 } })

			if (!planned.ok) throw new Error(JSON.stringify(planned.refusal))

			const cells = planned.plan.lostFormulas.get(0) ?? []

			return {
				changed: (planned.plan.formulaCells.get(0)?.length ?? 0) / 2,
				lost: Array.from({ length: cells.length / 2 }, (_, k) => cellName(cells[k * 2]!, cells[k * 2 + 1]!))
			}
		}

		// The first cell alone, whose own record changes; every one, the cell they share gone. Then the same with the row
		// deleted through the group.
		expect(await lost("A3*2", 0)).toEqual({ changed: 5, lost: ["D2"] })
		expect(await lost("A3*$A$1", 0)).toEqual({ changed: 5, lost: ["D2", "D3", "D4", "D5", "D6"] })
		expect(await lost("A3*2", 3)).toEqual({ changed: 4, lost: ["D3"] })
		expect(await lost("A3*$B$4", 3)).toEqual({ changed: 4, lost: ["D3", "D4", "D5", "D6"] })
		// OFFSET reads cells the text does not name.
		expect(await lost("OFFSET(A3,-1,0)", 0)).toEqual({ changed: 5, lost: ["D2", "D3", "D4", "D5", "D6"] })
	})

	it("are held for undo as positions, not as formulas of their own", async () => {
		const bytes = async (length: number): Promise<number> => {
			const at = Array.from({ length }, (_, k) => ({ row: k, col: 1 }))
			const formulas = filled(true, at, 0, "A1*2")
			const rows = at.map(
				({ row }) => `<row r="${String(row + 1)}"><c r="B${String(row + 1)}">${formulas.get(`${String(row)},1`) ?? ""}</c></row>`
			)
			const workbook = await openWorkbook(
				buildFixture({ sheets: [{ name: "Data", body: `<sheetData>${rows.join("")}</sheetData>` }] })
			)
			const planned = await planRefEdit(workbook, {
				kind: "axis",
				sheet: 0,
				shift: { type: "insert", axis: "rows", at: 0, count: 1 }
			})

			if (!planned.ok) throw new Error(JSON.stringify(planned.refusal))

			expect(planned.plan.formulaCells.get(0)?.length).toBe(length * 2)

			return planned.plan.bytes
		}

		expect((await bytes(1100)) - (await bytes(100))).toBe(1000 * 8)
	})

	it("are shown again under a renamed sheet's name, past the first of them", async () => {
		const length = 200
		const column = (cell: (row: number) => string) =>
			`<sheetData>${Array.from({ length }, (_, k) => `<row r="${String(k + 1)}"><c r="A${String(k + 1)}">${cell(k + 1)}</c></row>`).join("")}</sheetData>`
		const opened = await openFixture({
			sheets: [
				{ name: "Data", body: column(row => `<v>${String(row)}</v>`) },
				{
					name: "Two",
					body: column(
						row =>
							`<f t="shared"${row === 1 ? ` ref="A1:A${String(length)}"` : ""} si="0">${row === 1 ? "Data!A1*2" : ""}</f><v>${String(row * 2)}</v>`
					)
				}
			]
		})
		const [data, two] = opened.info.sheets.map(sheet => sheet.id)

		await opened.session.tiles(two!, Uint32Array.of(0, 0, 2, 0))

		const change = changeOf(await opened.session.command({ type: "sheet.rename", sheet: data!, name: "New" }))

		expect(change.patches.map(patch => patch.tileRow)).toEqual([0, 2])
		opened.session.close()
	})

	it("leave earlier edits to be undone after a run of row inserts", async () => {
		const length = 2000
		const row = (k: number) =>
			`<row r="${String(k)}"><c r="B${String(k)}"><f t="shared"${k === 1 ? ` ref="B1:B${String(length)}"` : ""} si="0">${k === 1 ? "A1*2" : ""}</f><v>0</v></c></row>`
		const body = `<sheetData>${Array.from({ length }, (_, k) => row(k + 1)).join("")}</sheetData>`
		const workbook = await openWorkbook(buildFixture({ sheets: [{ name: "Data", body }] }))
		const styles = new RenderStyleTable()
		const session = new SheetSession(
			new XlsxDocument(workbook, styles, { kind: "xlsx" }),
			styles,
			{ features: own => sheetRegistry([...XLSX_FEATURES, sessionFeature(own)]), historyBytes: 1024 * 1024 },
			{ kind: "xlsx", slicing: IMMEDIATE },
			() => undefined
		)

		await session.start()
		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 5, "kept"]]) }))

		for (let k = 0; k < 12; k++) changeOf(await session.command({ type: "axis.insert", sheet: 0, axis: "rows", at: 1, count: 1 }))
		for (let k = 0; k < 13; k++) changeOf(await session.undo())

		expect(tileEntry(await firstTile(session, 0), 0, 5)).toBeNull()
		session.close()
	})
})
