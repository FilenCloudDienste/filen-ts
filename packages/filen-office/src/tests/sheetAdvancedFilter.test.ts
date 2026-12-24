import { describe, expect, it } from "vitest"
import type { SheetCommand, SheetCommandResult, SheetRange, SheetTile } from "../core/sheet/protocol"
import { openFixture, savedBytes, tileTexts, type OpenedFixture } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { parts, type Fixture } from "./xlsxWriteFixtures"

// An advanced filter shown in place beside a table that filters, on other rows or the same ones: what is offered for
// the list, what SUBTOTAL leaves out, clearing, reapplying, undo and redo.

const LIST: SheetRange = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }

const text = (ref: string, value: string): string => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`

// Letter over a, a, b, b, c in A1:A6 with 1 to 5 beside it, SUBTOTAL(9) of those in J1, and a table of one column, its
// header in G at row `top`: "x", "y", "x", "y". A _FilterDatabase name was left over on the list. `hidden`: rows hidden by hand.
function workbook(top: number, hidden: readonly number[] = []): Fixture {
	const cells = new Map<number, string>()
	const add = (row: number, cell: string): void => {
		cells.set(row, (cells.get(row) ?? "") + cell)
	}

	add(1, text("A1", "Letter") + text("B1", "Count"))
	;["a", "a", "b", "b", "c"].forEach((letter, k) => {
		add(k + 2, `${text(`A${String(k + 2)}`, letter)}<c r="B${String(k + 2)}"><v>${String(k + 1)}</v></c>`)
	})
	add(top, text(`G${String(top)}`, "Item"))
	;["x", "y", "x", "y"].forEach((item, k) => {
		add(top + k + 1, text(`G${String(top + k + 1)}`, item))
	})
	add(1, '<c r="J1"><f>SUBTOTAL(9,B2:B6)</f><v>15</v></c>')

	const ref = `G${String(top)}:G${String(top + 4)}`

	return {
		sheets: [
			{
				name: "Data",
				body: `<sheetData>${[...cells]
					.sort(([a], [b]) => a - b)
					.map(([row, body]) => `<row r="${String(row)}"${hidden.includes(row) ? ' hidden="1"' : ""}>${body}</row>`)
					.join("")}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		workbookTail:
			'<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$A$6</definedName></definedNames>',
		parts: {
			"xl/tables/table1.xml": {
				type: TYPES.table,
				text: `<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Items" displayName="Items" ref="${ref}"><autoFilter ref="${ref}"/><tableColumns count="1"><tableColumn id="1" name="Item"/></tableColumns></table>`
			}
		}
	}
}

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

async function session(top: number, hidden: readonly number[] = []) {
	const opened: OpenedFixture = await openFixture(workbook(top, hidden))
	const { session: api } = opened
	const sheet = opened.info.sheets[0]!.id

	await api.intent()

	return {
		api,
		run: (command: SheetCommand): Promise<SheetCommandResult> => api.command(command),
		undo: async (): Promise<void> => ok(await api.undo()),
		redo: async (): Promise<void> => ok(await api.redo()),
		advanced: { type: "filter.advanced", sheet, range: LIST, criteria: null, unique: true } as const,
		everything: { type: "filter.advanced", sheet, range: LIST, criteria: null, unique: false } as const,
		clear: { type: "filter.clear", sheet, row: 0, col: 0 } as const,
		clearTable: { type: "filter.clear", sheet, row: top - 1, col: 6 } as const,
		hideRow: (row: number): SheetCommand => ({
			type: "axis.hide",
			sheet,
			axis: "rows",
			spans: [{ start: row - 1, end: row - 1 }],
			hidden: true
		}),
		reapply: { type: "filter.reapply", sheet, row: 0, col: 0 } as const,
		toggle: { type: "filter.toggle", sheet, range: LIST, active: { row: 0, col: 0 } } as const,
		items: (value: string | null): SheetCommand => ({
			type: "filter.column",
			sheet,
			row: top - 1,
			col: 6,
			criteria: value === null ? null : { kind: "values", values: [value], blank: false, dates: [] }
		}),
		// The hidden rows (as the file numbers them), the list shown filtered, what SUBTOTAL reads, and filterMode.
		state: async () => {
			const xml = parts(await savedBytes(api))["xl/worksheets/sheet1.xml"] ?? ""
			const { tiles } = await api.tiles(sheet, Uint32Array.of(0, 0))

			return {
				hidden: [...xml.matchAll(/<row r="(\d+)"[^>]*hidden="1"/g)].map(match => Number(match[1])),
				list: (await api.layout(sheet)).extensions?.filters?.advanced,
				total: tileTexts(tiles[0] as SheetTile).get("0,9"),
				mode: xml.includes('filterMode="1"')
			}
		}
	}
}

const noFilter = { ok: false, refusal: { reason: "unsupported", detail: "noFilter" } }

describe("an advanced filter shown in place beside a table that filters", () => {
	const both = { hidden: [3, 5, 12, 14], list: LIST, total: "9", mode: true }

	it.each(["the table first", "the list first"])("is offered, reapplied and cleared as any other: %s", async order => {
		const { api, run, undo, redo, advanced, items, clear, reapply, state } = await session(10)

		for (const command of order === "the table first" ? [items("x"), advanced] : [advanced, items("x")]) ok(await run(command))

		expect(await state()).toEqual(both)

		await undo()
		await redo()
		expect(await state()).toEqual(both)

		ok(await run(reapply))
		expect(await state()).toEqual(both)

		// The table's rows stay hidden, and the sheet filtered.
		ok(await run(clear))
		expect(await state()).toEqual({ hidden: [12, 14], list: undefined, total: "15", mode: true })
		expect(await run(clear)).toMatchObject(noFilter)

		await undo()
		expect(await state()).toEqual(both)
		await redo()
		expect(await state()).toEqual({ hidden: [12, 14], list: undefined, total: "15", mode: true })

		ok(await run(items(null)))
		expect(await state()).toEqual({ hidden: [], list: undefined, total: "15", mode: false })
		api.close()
	})

	it("stays filtered when the table's filter goes", async () => {
		const { api, run, advanced, items, state } = await session(10)

		ok(await run(advanced))
		ok(await run(items("x")))
		ok(await run(items(null)))
		expect(await state()).toEqual({ hidden: [3, 5], list: LIST, total: "9", mode: true })
		api.close()
	})

	it("is gone once cleared, undone or replaced by an autofilter, though its name is left over", async () => {
		const { api, run, undo, redo, advanced, items, clear, toggle, state } = await session(10, [4])
		// Row 4 hidden by hand is no list's.
		const left = { hidden: [4, 12, 14], list: undefined, total: "15", mode: true }

		ok(await run(advanced))
		await undo()
		ok(await run(items("x")))
		expect(await state()).toEqual(left)
		expect(await run(clear)).toMatchObject(noFilter)
		await undo()

		ok(await run(advanced))
		ok(await run(clear))
		ok(await run(items("x")))
		expect(await state()).toEqual({ ...left, hidden: [12, 14] })
		await undo()
		await undo()

		ok(await run(toggle))
		expect((await state()).list).toBeUndefined()
		ok(await run(toggle))
		ok(await run(items("x")))
		expect(await state()).toEqual({ ...left, hidden: [12, 14] })

		// Undone to where it was shown.
		await undo()
		await undo()
		await undo()
		expect(await state()).toEqual({ hidden: [3, 5], list: LIST, total: "9", mode: true })
		await redo()
		await redo()
		await redo()
		expect(await state()).toEqual({ ...left, hidden: [12, 14] })
		api.close()
	})

	it("takes rows hidden by hand over as its own", async () => {
		const { api, run, undo, advanced, clear, state } = await session(10, [3, 5])

		expect((await state()).total).toBe("15")
		ok(await run(advanced))
		expect(await state()).toEqual({ hidden: [3, 5], list: LIST, total: "9", mode: true })
		await undo()
		expect(await state()).toEqual({ hidden: [3, 5], list: undefined, total: "15", mode: false })
		ok(await run(advanced))
		ok(await run(clear))
		expect(await state()).toEqual({ hidden: [], list: undefined, total: "15", mode: false })
		api.close()
	})

	it("leaves the rows of a table beside it hidden as that filters them", async () => {
		// The table's rows 3 and 5 hold "y", the list's repeated letters are in rows 3 and 5 too, and "x" in 2 and 4.
		const { api, run, undo, advanced, items, clear, state } = await session(1)

		ok(await run(items("y")))
		expect((await state()).hidden).toEqual([2, 4])

		ok(await run(advanced))
		expect(await state()).toEqual({ hidden: [2, 3, 4, 5], list: LIST, total: "5", mode: true })

		ok(await run(clear))
		expect((await state()).hidden).toEqual([2, 4])
		await undo()
		expect((await state()).hidden).toEqual([2, 3, 4, 5])
		api.close()
	})
})

describe("an advanced filter whose rows the filter of a table beside it shows again", () => {
	it("is over, and back when that is undone", async () => {
		const { api, run, undo, redo, advanced, items, clear, clearTable, hideRow, state } = await session(1)
		const over = { hidden: [], list: undefined, total: "15", mode: false }
		const shown = { hidden: [3, 5], list: LIST, total: "9", mode: true }

		ok(await run(advanced))
		expect(await state()).toEqual(shown)
		ok(await run(clearTable))
		expect(await state()).toEqual(over)

		await undo()
		expect(await state()).toEqual(shown)
		await redo()
		expect(await state()).toEqual(over)

		// A row hidden by hand is no list's, nor is one the table hides from here on.
		ok(await run(hideRow(6)))
		expect(await state()).toEqual({ ...over, hidden: [6] })
		expect(await run(clear)).toMatchObject(noFilter)
		ok(await run(items("y")))
		expect((await state()).list).toBeUndefined()
		api.close()
	})
})

describe("an advanced filter's unique records", () => {
	it.each([
		[true, [3, 5]],
		[false, []]
	])("are what Reapply leaves out after a later one is undone (unique: %s)", async (unique, hidden) => {
		const { api, run, undo, redo, advanced, everything, reapply, state } = await session(10)
		const [first, second] = unique ? [advanced, everything] : [everything, advanced]
		const other = unique ? [] : [3, 5]

		ok(await run(first))
		ok(await run(second))
		expect((await state()).hidden).toEqual(other)

		await undo()
		ok(await run(reapply))
		expect((await state()).hidden).toEqual(hidden)

		await undo()
		await redo()
		ok(await run(reapply))
		expect((await state()).hidden).toEqual(hidden)
		await undo()

		ok(await run(second))
		await undo()
		await redo()
		ok(await run(reapply))
		expect((await state()).hidden).toEqual(other)
		api.close()
	})
})
