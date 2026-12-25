import { describe, expect, it, vi } from "vitest"
import { builtInTableStyle, tableExpansion, type SheetTableLayout } from "../core/sheet/tables"
import { columnReference } from "../core/xlsx/edit/tables"
import { PIVOT_TEXT_EN } from "../core/sheet/pivot/compute"
import type {
	SheetCommand,
	SheetCommandResult,
	SheetOpened,
	SheetSessionApi,
	SheetRange,
	SheetRenderStyle,
	SheetStyleAppend
} from "../core/sheet/protocol"
import { applyTint } from "../core/sheet/style/color"
import { SheetGridModel } from "../react/sheet/model"
import { cells, firstTile, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { STYLES, parts, type Fixture } from "./xlsxWriteFixtures"

// Table Design over a workbook's table: resizing, the style and its options, and the header and totals rows shown
// or not; what the saved table part holds, the cells it writes, and undo.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

function refusal(result: SheetCommandResult): { reason: string; detail?: string } | null {
	return result.ok ? null : result.refusal
}

const inline = (ref: string, text: string): string => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`

function dataRow(row: number, amount: number): string {
	return `<row r="${String(row)}"><c r="A${String(row)}"><v>${String(amount)}</v></c><c r="B${String(row)}"><f>Rates[[#This Row],[Amount]]*2</f><v>${String(amount * 2)}</v></c></row>`
}

const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"

// Rates (A1:B4): Amount, and Double as a calculated column; D1 sums Amount.
function fixture(extraRows = "", table?: string, more: { afterData?: string; styles?: string } = {}): Fixture {
	return {
		...(more.styles !== undefined && { styles: more.styles }),
		sheets: [
			{
				name: "One",
				body:
					`<sheetData><row r="1">${inline("A1", "Amount")}${inline("B1", "Double")}<c r="D1"><f>SUM(Rates[Amount])</f><v>6</v></c></row>` +
					`${dataRow(2, 1)}${dataRow(3, 2)}${dataRow(4, 3)}${extraRows}</sheetData>${more.afterData ?? ""}` +
					'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		parts: {
			"xl/tables/table1.xml": {
				type: TYPES.table,
				text:
					table ??
					`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><autoFilter ref="A1:B4"/>` +
						'<tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double">' +
						"<calculatedColumnFormula>Rates[[#This Row],[Amount]]*2</calculatedColumnFormula></tableColumn></tableColumns>" +
						'<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>'
			}
		}
	}
}

async function texts(opened: SheetOpened): Promise<Map<string, string>> {
	return tileTexts(await firstTile(opened.session, opened.info.sheets[0]?.id ?? 0))
}

async function tableLayout(opened: SheetOpened) {
	return (await opened.session.layout(opened.info.sheets[0]?.id ?? 0)).extensions?.tables?.tables[0]
}

async function savedTable(opened: SheetOpened): Promise<string> {
	return parts(await savedBytes(opened.session))["xl/tables/table1.xml"] ?? ""
}

async function open(source: Fixture): Promise<SheetOpened & { sheet: number }> {
	const opened = await openFixture(source)

	await opened.session.intent()

	return { ...opened, sheet: opened.info.sheets[0]?.id ?? 0 }
}

describe("columnReference", () => {
	it("names a plain column in one bracket and any other in two, escaping brackets, # and quotes", () => {
		expect(columnReference("T", "Amount")).toBe("T[Amount]")
		expect(columnReference("T", "Unit price")).toBe("T[[Unit price]]")
		expect(columnReference("T", "a[1]#'")).toBe("T[[a'[1']'#'']]")
	})
})

describe("tableExpansion", () => {
	const table = (range: SheetRange, totalsRows = 0): SheetTableLayout => ({
		name: "T",
		range,
		headerRows: 1,
		totalsRows,
		style: null,
		firstColumn: false,
		lastColumn: false,
		rowStripes: false,
		columnStripes: false,
		filter: true
	})
	const rates = table({ startRow: 0, startCol: 0, endRow: 3, endCol: 1 })

	it("grows a table by the row just below it or the column just right of it", () => {
		expect(tableExpansion([rates], 4, 1)).toEqual({ row: 0, col: 0, range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 } })
		expect(tableExpansion([rates], 0, 2)).toEqual({ row: 0, col: 0, range: { startRow: 0, startCol: 0, endRow: 3, endCol: 2 } })
	})

	it("leaves a cell inside a table, further away, diagonal, or below a totals row", () => {
		expect(tableExpansion([rates], 2, 1)).toBeNull()
		expect(tableExpansion([rates], 5, 0)).toBeNull()
		expect(tableExpansion([rates], 4, 2)).toBeNull()
		expect(tableExpansion([table({ startRow: 0, startCol: 0, endRow: 4, endCol: 1 }, 1)], 5, 0)).toBeNull()
		expect(tableExpansion([rates, table({ startRow: 4, startCol: 0, endRow: 6, endCol: 1 })], 4, 0)).toBeNull()
	})

	it("knows the built-in style names", () => {
		expect(["TableStyleLight1", "TableStyleMedium28", "TableStyleDark11"].map(builtInTableStyle)).toEqual([true, true, true])
		expect(["TableStyleLight0", "TableStyleDark12", "TableStyleMedium02", "Mine"].map(builtInTableStyle)).toEqual([
			false,
			false,
			false,
			false
		])
	})
})

describe("table.style", () => {
	it("sets the style and its options, shown in the layout and saved, and undoes", async () => {
		const opened = await open(fixture())
		const before = await savedTable(opened)

		expect(await tableLayout(opened)).toMatchObject({
			style: "TableStyleMedium2",
			rowStripes: true,
			firstColumn: false,
			filter: true
		})

		ok(
			await opened.session.command({
				type: "table.style",
				sheet: opened.sheet,
				row: 2,
				col: 1,
				style: "TableStyleDark3",
				firstColumn: true,
				rowStripes: false
			})
		)
		expect(await tableLayout(opened)).toMatchObject({ style: "TableStyleDark3", firstColumn: true, rowStripes: false })
		expect(await savedTable(opened)).toContain(
			'<tableStyleInfo name="TableStyleDark3" showFirstColumn="1" showLastColumn="0" showRowStripes="0" showColumnStripes="0"/>'
		)

		ok(await opened.session.command({ type: "table.style", sheet: opened.sheet, row: 0, col: 0, style: null }))
		expect((await tableLayout(opened))?.style).toBeNull()
		expect(await savedTable(opened)).not.toContain('name="TableStyleDark3"')

		ok(await opened.session.undo())
		ok(await opened.session.undo())
		expect(await savedTable(opened)).toBe(before)
		opened.session.close()
	})

	it("refuses a style that is not built in, and a cell outside any table", async () => {
		const opened = await open(fixture())

		expect(refusal(await opened.session.command({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, style: "Mine" }))).toEqual({
			reason: "unsupported",
			detail: "tableStyle"
		})
		expect(
			refusal(await opened.session.command({ type: "table.style", sheet: opened.sheet, row: 1, col: 6, style: "TableStyleLight1" }))
		).toEqual({ reason: "unsupported", detail: "noTable" })
		expect(
			refusal(await opened.session.command({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, style: "TableStyleLight22" }))
		).toEqual({ reason: "unsupported", detail: "tableStyle" })
		opened.session.close()
	})

	it("adds the style element a table without one lacks", async () => {
		const opened = await open(
			fixture(
				"",
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>`
			)
		)

		expect(await tableLayout(opened)).toMatchObject({ style: null, rowStripes: false, filter: false })
		ok(
			await opened.session.command({
				type: "table.style",
				sheet: opened.sheet,
				row: 1,
				col: 0,
				style: "TableStyleLight9",
				rowStripes: true
			})
		)
		expect(await savedTable(opened)).toContain(
			'</tableColumns><tableStyleInfo name="TableStyleLight9" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>'
		)
		opened.session.close()
	})
})

describe("table.totals", () => {
	it("shows a totals row below the data, a label first and a sum last, then hides and restores it", async () => {
		const opened = await open(fixture())

		ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: true }))

		let shown = await texts(opened)

		expect([shown.get("4,0"), shown.get("4,1")]).toEqual(["Total", "12"])
		expect(await tableLayout(opened)).toMatchObject({ range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 }, totalsRows: 1 })

		let saved = parts(await savedBytes(opened.session))

		expect(saved["xl/tables/table1.xml"]).toContain('ref="A1:B5" totalsRowCount="1"')
		expect(saved["xl/tables/table1.xml"]).toContain('<autoFilter ref="A1:B4"/>')
		expect(saved["xl/tables/table1.xml"]).toContain('<tableColumn id="1" name="Amount" totalsRowLabel="Total"/>')
		expect(saved["xl/tables/table1.xml"]).toContain('name="Double" totalsRowFunction="sum"')
		expect(saved["xl/worksheets/sheet1.xml"]).toContain("<f>SUBTOTAL(109,Rates[Double])</f>")

		// An edit in the data is totalled.
		ok(await opened.session.command({ type: "cells.set", sheet: opened.sheet, cells: cells([[1, 0, "10"]]) }))
		expect((await texts(opened)).get("4,1")).toBe("30")

		ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: false }))
		shown = await texts(opened)
		expect([shown.get("4,0"), shown.get("4,1")]).toEqual([undefined, undefined])
		saved = parts(await savedBytes(opened.session))
		expect(saved["xl/tables/table1.xml"]).toContain('ref="A1:B4"')
		expect(saved["xl/tables/table1.xml"]).not.toContain("totalsRowCount")
		// What the row totalled is remembered.
		expect(saved["xl/tables/table1.xml"]).toContain('totalsRowFunction="sum"')

		ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: true }))
		shown = await texts(opened)
		expect([shown.get("4,0"), shown.get("4,1")]).toEqual(["Total", "30"])

		ok(await opened.session.undo())
		ok(await opened.session.undo())
		ok(await opened.session.undo())
		ok(await opened.session.undo())
		expect(await savedTable(opened)).not.toContain("totals")
		expect((await texts(opened)).get("4,0")).toBeUndefined()
		opened.session.close()
	})

	it("labels a first totals row in the app's language, and keeps the label the table remembers", async () => {
		const settings = { sheetText: { pivot: PIVOT_TEXT_EN, tableTotal: "Ergebnis" } }
		const show = async (session: SheetSessionApi, sheet: number, shown: boolean): Promise<void> => {
			ok(await session.command({ type: "table.totals", sheet, row: 1, col: 0, show: shown }))
		}
		const first = await openFixture(fixture(), { settings })
		const sheet = first.info.sheets[0]?.id ?? 0

		await first.session.intent()
		await show(first.session, sheet, true)
		expect((await texts(first)).get("4,0")).toBe("Ergebnis")
		await show(first.session, sheet, false)

		const saved = await savedBytes(first.session)

		first.session.close()
		expect(parts(saved)["xl/tables/table1.xml"]).toContain('totalsRowLabel="Ergebnis"')

		const again = await openFixture(saved)

		await again.session.intent()
		await show(again.session, sheet, true)
		expect((await texts(again)).get("4,0")).toBe("Ergebnis")
		again.session.close()
	})

	it("shifts the cells below down when the row is not free; a single column takes no label", async () => {
		const opened = await open(
			fixture(
				`<row r="5">${inline("A5", "below")}<c r="C5"><v>7</v></c></row>`,
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:A4"><autoFilter ref="A1:A4"/><tableColumns count="1"><tableColumn id="1" name="Amount"/></tableColumns></table>`
			)
		)

		ok(await opened.session.command({ type: "cells.set", sheet: opened.sheet, cells: cells([[2, 0, "x"]]) }))
		ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: true }))

		const shown = await texts(opened)

		// One column: no label, a sum of a column holding numbers.
		expect([shown.get("4,0"), shown.get("5,0"), shown.get("4,2")]).toEqual(["4", "below", "7"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain("<f>SUBTOTAL(109,Rates[Amount])</f>")
		opened.session.close()
	})
})

describe("table.header", () => {
	it("hides the header row, clearing it and its filter buttons, and shows it again in the row above", async () => {
		const opened = await open(fixture())

		ok(await opened.session.command({ type: "table.header", sheet: opened.sheet, row: 1, col: 0, show: false }))

		let shown = await texts(opened)

		expect([shown.get("0,0"), shown.get("0,1"), shown.get("0,3")]).toEqual([undefined, undefined, "6"])
		expect(await tableLayout(opened)).toMatchObject({
			range: { startRow: 1, startCol: 0, endRow: 3, endCol: 1 },
			headerRows: 0,
			filter: false
		})

		const hidden = await savedTable(opened)

		expect(hidden).toContain('ref="A2:B4" headerRowCount="0"')
		expect(hidden).not.toContain("autoFilter")

		ok(await opened.session.command({ type: "table.header", sheet: opened.sheet, row: 1, col: 0, show: true }))
		shown = await texts(opened)
		expect([shown.get("0,0"), shown.get("0,1"), shown.get("1,0")]).toEqual(["Amount", "Double", "1"])
		expect(await tableLayout(opened)).toMatchObject({
			range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
			headerRows: 1,
			filter: true
		})
		expect(await savedTable(opened)).toContain('ref="A1:B4"><autoFilter ref="A1:B4"/>')
		opened.session.close()
	})

	it("shifts the table down when the row above is not free", async () => {
		const opened = await open(
			fixture(
				"",
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A2:B4" headerRowCount="0"><tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>`
			)
		)

		ok(await opened.session.command({ type: "table.header", sheet: opened.sheet, row: 1, col: 0, show: true }))

		const shown = await texts(opened)

		// Row 1 holds plain cells: the table moved down a row, its header above it.
		expect([shown.get("0,0"), shown.get("1,0"), shown.get("1,1"), shown.get("2,0"), shown.get("0,3")]).toEqual([
			"Amount",
			"Amount",
			"Double",
			"1",
			"6"
		])
		expect((await tableLayout(opened))?.range).toEqual({ startRow: 1, startCol: 0, endRow: 4, endCol: 1 })
		opened.session.close()
	})
})

describe("table.filter", () => {
	it("hides the filter buttons, showing the rows the filter hid, and shows them again", async () => {
		const opened = await open(fixture())

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet: opened.sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["1"], blank: false, dates: [] }
			})
		)

		const hiddenRows = async (): Promise<number> =>
			(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? "").split('hidden="1"').length - 1

		expect(await hiddenRows()).toBe(2)

		ok(await opened.session.command({ type: "table.filter", sheet: opened.sheet, row: 1, col: 0, show: false }))
		expect(await tableLayout(opened)).toMatchObject({ filter: false })
		expect(await savedTable(opened)).not.toContain("autoFilter")
		expect(await hiddenRows()).toBe(0)

		ok(await opened.session.command({ type: "table.filter", sheet: opened.sheet, row: 1, col: 0, show: true }))
		expect(await tableLayout(opened)).toMatchObject({ filter: true })
		expect(await savedTable(opened)).toContain('ref="A1:B4"><autoFilter ref="A1:B4"/>')
		opened.session.close()
	})
})

describe("table.resize", () => {
	const resize = (opened: { sheet: number }, range: SheetRange) => ({
		type: "table.resize" as const,
		sheet: opened.sheet,
		row: 1,
		col: 0,
		range
	})

	it("grows the table: a new column named from its header cell, new rows taking the calculated column", async () => {
		const opened = await open(fixture('<row r="5"><c r="A5"><v>4</v></c></row>'))

		ok(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 5, endCol: 2 })))

		const shown = await texts(opened)

		expect([shown.get("0,2"), shown.get("4,1"), shown.get("5,1")]).toEqual(["Column3", "8", "0"])
		// The sum reads the rows gained.
		expect(shown.get("0,3")).toBe("10")
		expect(await tableLayout(opened)).toMatchObject({ range: { startRow: 0, startCol: 0, endRow: 5, endCol: 2 } })

		const table = await savedTable(opened)

		expect(table).toContain('ref="A1:C6"><autoFilter ref="A1:C6"/>')
		expect(table).toContain('<tableColumns count="3">')
		expect(table).toContain('<tableColumn id="3" name="Column3"/></tableColumns>')

		ok(await opened.session.undo())
		expect((await tableLayout(opened))?.range).toEqual({ startRow: 0, startCol: 0, endRow: 3, endCol: 1 })
		expect((await texts(opened)).get("0,2")).toBeUndefined()
		opened.session.close()
	})

	// Amount, a running Balance and Next, their column formulas written with plain cell references; its last row `end`.
	const running = (balance = "SUM($A$2:A2)", next = "A2*2", formulaRows: readonly number[] = [2, 3, 4], end = 4): Fixture => {
		const row = (n: number): string =>
			`<row r="${String(n)}"><c r="A${String(n)}"><v>${String(n * 10)}</v></c>` +
			(formulaRows.includes(n)
				? `<c r="B${String(n)}"><f>SUM($A$2:A${String(n)})</f><v>0</v></c><c r="C${String(n)}"><f>A${String(n)}*2</f><v>0</v></c>`
				: "") +
			"</row>"

		return {
			sheets: [
				{
					name: "One",
					body:
						`<sheetData><row r="1">${inline("A1", "Amount")}${inline("B1", "Balance")}${inline("C1", "Next")}</row>` +
						`${Array.from({ length: end - 1 }, (_, k) => row(k + 2)).join("")}</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": {
					type: TYPES.table,
					text:
						`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:C${String(end)}"><tableColumns count="3">` +
						`<tableColumn id="1" name="Amount"/><tableColumn id="2" name="Balance"><calculatedColumnFormula>${balance}</calculatedColumnFormula></tableColumn>` +
						`<tableColumn id="3" name="Next"><calculatedColumnFormula>${next}</calculatedColumnFormula></tableColumn></tableColumns></table>`
				}
			}
		}
	}
	const formulas = async (opened: SheetOpened): Promise<Record<string, string>> =>
		Object.fromEntries(
			[
				...(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? "").matchAll(
					/<c r="([A-Z]+\d+)"[^>]*><f>([^<]*)<\/f>/g
				)
			].map(match => [match[1] ?? "", match[2] ?? ""])
		)
	const columnFormulas = async (opened: SheetOpened): Promise<string[]> =>
		[...(await savedTable(opened)).matchAll(/<calculatedColumnFormula>([^<]*)</g)].map(match => match[1] ?? "")
	const grownTo = (opened: { sheet: number }, endRow: number) => resize(opened, { startRow: 0, startCol: 0, endRow, endCol: 2 })

	it("moves a column formula's relative references to each row gained", async () => {
		const opened = await open(running())

		ok(await opened.session.command(grownTo(opened, 5)))
		expect(await formulas(opened)).toMatchObject({ B5: "SUM($A$2:A5)", C5: "A5*2", B6: "SUM($A$2:A6)", C6: "A6*2" })
		opened.session.close()
	})

	it("keeps a column formula at the first data row through a row inserted under the header", async () => {
		const opened = await open(running())

		ok(await opened.session.command({ type: "axis.insert", sheet: opened.sheet, axis: "rows", at: 1, count: 1 }))
		expect(await columnFormulas(opened)).toEqual(["SUM($A$3:A2)", "A2*2"])
		ok(await opened.session.command(grownTo(opened, 5)))
		expect(await formulas(opened)).toMatchObject({ B5: "SUM($A$3:A5)", C5: "A5*2", B6: "SUM($A$3:A6)", C6: "A6*2" })
		opened.session.close()
	})

	it("keeps a column formula through the first data row deleted, and through rows inserted above the table", async () => {
		const opened = await open(running())

		ok(await opened.session.command({ type: "axis.delete", sheet: opened.sheet, axis: "rows", at: 1, count: 1 }))
		expect(await columnFormulas(opened)).toEqual(["SUM($A$2:A2)", "A2*2"])
		ok(await opened.session.command(grownTo(opened, 4)))
		expect(await formulas(opened)).toMatchObject({ B4: "SUM($A$2:A4)", C4: "A4*2", B5: "SUM($A$2:A5)", C5: "A5*2" })

		ok(await opened.session.command({ type: "axis.insert", sheet: opened.sheet, axis: "rows", at: 0, count: 2 }))
		expect(await columnFormulas(opened)).toEqual(["SUM($A$4:A4)", "A4*2"])

		for (let step = 0; step < 3; step++) ok(await opened.session.undo())

		expect(await columnFormulas(opened)).toEqual(["SUM($A$2:A2)", "A2*2"])
		opened.session.close()
	})

	it("keeps a headerless table's column formula through rows deleted above and at its first row", async () => {
		const source = running()
		const table = source.parts?.["xl/tables/table1.xml"]
		const opened = await open({
			...source,
			parts: {
				"xl/tables/table1.xml": {
					type: TYPES.table,
					text: (table?.text ?? "").replace('ref="A1:C4"', 'ref="A2:C4" headerRowCount="0"')
				}
			}
		})

		ok(await opened.session.command({ type: "axis.delete", sheet: opened.sheet, axis: "rows", at: 0, count: 2 }))
		expect(await savedTable(opened)).toContain('ref="A1:C2"')
		expect(await columnFormulas(opened)).toEqual(["SUM($A$1:A1)", "A1*2"])
		opened.session.close()
	})

	it("reads a stored column formula another row's cell holds, or with its references lost, by the column's cells", async () => {
		// A row inserted under the header, the stored formulas left at the row below it.
		const shifted = await open(running("SUM($A$2:A3)", "A3*2", [3, 4]))

		ok(await shifted.session.command(grownTo(shifted, 4)))
		expect(await formulas(shifted)).toMatchObject({ B5: "SUM($A$2:A5)", C5: "A5*2" })
		shifted.session.close()

		const lost = await open(running("SUM(#REF!)", "#REF!*2"))

		ok(await lost.session.command(grownTo(lost, 4)))
		expect(await formulas(lost)).toMatchObject({ B5: "SUM($A$2:A5)", C5: "A5*2" })
		lost.session.close()

		// No cell holds the stored text any more: the cells left agree, next to each other or not.
		for (const [stored, formulaRows] of [
			["A2*2", [3, 5]],
			["A3*2", [4, 5]],
			["A3*2", [3, 5]],
			["A3*2", [5]]
		] as const) {
			const cleared = await open(running(undefined, stored, formulaRows, 5))

			ok(await cleared.session.command(grownTo(cleared, 5)))
			expect(await formulas(cleared), `${stored} in ${formulaRows.join()}`).toMatchObject({ C6: "A6*2" })
			cleared.session.close()
		}

		// Rows added on top, filled down since: many cells above the one that holds the stored text.
		const filled = await open(
			running(
				undefined,
				"A702*2",
				Array.from({ length: 710 }, (_, k) => k + 2),
				711
			)
		)

		ok(await filled.session.command(grownTo(filled, 711)))
		expect(await formulas(filled)).toMatchObject({ C711: "A711*2", C712: "A712*2" })
		filled.session.close()

		// A cell of its own at the end is not the column's formula.
		const exception = running()
		const sheet = exception.sheets[0]
		const own = await open({
			...exception,
			sheets: [{ ...sheet, name: "One", body: (sheet?.body ?? "").replace("<f>A4*2</f>", "<f>A4*7</f>") }]
		})

		ok(await own.session.command(grownTo(own, 4)))
		expect(await formulas(own)).toMatchObject({ C4: "A4*7", C5: "A5*2" })
		own.session.close()
	})

	it("reads a stored running balance by the cells that agree, not by the one whose text it is", async () => {
		// Saved after a row was inserted under the header: the cell below it still reads the balance above the insert.
		const source = running(undefined, "SUM(C1,A3)", [3, 4, 5], 5)
		const sheet = source.sheets[0]
		const body = (sheet?.body ?? "")
			.replace("<f>A3*2</f>", "<f>SUM(C1,A3)</f>")
			.replace("<f>A4*2</f>", "<f>SUM(C3,A4)</f>")
			.replace("<f>A5*2</f>", "<f>SUM(C4,A5)</f>")
		const opened = await open({ ...source, sheets: [{ ...sheet, name: "One", body }] })

		ok(await opened.session.command(grownTo(opened, 6)))
		expect(await formulas(opened)).toMatchObject({ C5: "SUM(C4,A5)", C6: "SUM(C5,A6)", C7: "SUM(C6,A7)" })
		opened.session.close()
	})

	it("reads a stored column formula whose references are lost by the one cell left with it", async () => {
		// The first of two data rows deleted, or the other cells cleared since.
		for (const [formulaRows, end] of [
			[[2], 2],
			[[3], 4]
		] as const) {
			const opened = await open(running("SUM(#REF!)", "#REF!*2", formulaRows, end))

			ok(await opened.session.command(grownTo(opened, end)))
			expect(await formulas(opened), String(end)).toMatchObject({
				[`B${String(end + 1)}`]: `SUM($A$2:A${String(end + 1)})`,
				[`C${String(end + 1)}`]: `A${String(end + 1)}*2`
			})
			opened.session.close()
		}

		// A reference kept beside the lost one, and one cell alone that holds another formula.
		for (const [stored, expected] of [
			["SUM(A1,#REF!)", "SUM(A2,A3)"],
			["#REF!*7", "#REF!*7"]
		] as const) {
			const source = running(undefined, stored, [2], 2)
			const sheet = source.sheets[0]
			const body = (sheet?.body ?? "").replace("<f>A2*2</f>", "<f>SUM(A1,A2)</f>")
			const opened = await open({ ...source, sheets: [{ ...sheet, name: "One", body }] })

			ok(await opened.session.command(grownTo(opened, 2)))
			expect(await formulas(opened), stored).toMatchObject({ C3: expected })
			opened.session.close()
		}
	})

	it("keeps the stored column formula where the cells left hold another one", async () => {
		const source = running()
		const sheet = source.sheets[0]
		const body = (sheet?.body ?? "").replace(/<f>A(\d)\*2<\/f>/g, "<f>A$1*7</f>")
		const opened = await open({ ...source, sheets: [{ ...sheet, name: "One", body }] })

		ok(await opened.session.command(grownTo(opened, 4)))
		expect(await formulas(opened)).toMatchObject({ C4: "A4*7", C5: "A5*2" })
		opened.session.close()
	})

	it("drops a column no formula names, and refuses one a formula names", async () => {
		const opened = await open(fixture())

		expect(refusal(await opened.session.command(resize(opened, { startRow: 0, startCol: 1, endRow: 3, endCol: 1 })))).toEqual({
			reason: "structureLocked",
			detail: "tableColumn"
		})

		ok(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 3, endCol: 0 })))

		const table = await savedTable(opened)

		expect(table).toContain('<tableColumns count="1"><tableColumn id="1" name="Amount"/></tableColumns>')
		opened.session.close()
	})

	it("keeps a filter as the table grows, its range and sort following, and turns it off when rows it hides would leave", async () => {
		const opened = await open(
			fixture(
				'<row r="5"><c r="A5"><v>9</v></c></row>',
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><autoFilter ref="A1:B4"/>` +
					'<sortState ref="A2:B4"><sortCondition descending="1" ref="A2:A4"/></sortState>' +
					'<tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>'
			)
		)
		const hiddenRows = async (): Promise<number> =>
			(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? "").split('hidden="1"').length - 1

		ok(
			await opened.session.command({
				type: "filter.column",
				sheet: opened.sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["1"], blank: false, dates: [] }
			})
		)
		expect(await hiddenRows()).toBe(2)

		ok(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 4, endCol: 1 })))
		expect(await hiddenRows()).toBe(2)

		const table = await savedTable(opened)

		expect(table).toContain('<autoFilter ref="A1:B5"><filterColumn colId="0">')
		expect(table).toContain('<sortState ref="A2:B5"><sortCondition descending="1" ref="A2:A5"/></sortState>')
		expect(await tableLayout(opened)).toMatchObject({ filter: true, range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 } })

		// Rows it hides would leave the table: shown again, the filter off.
		ok(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 2, endCol: 1 })))
		expect(await hiddenRows()).toBe(0)
		expect(await savedTable(opened)).not.toContain("filterColumn")

		ok(await opened.session.undo())
		expect(await hiddenRows()).toBe(2)
		opened.session.close()
	})

	it("follows the resize with a sort state inside the filter", async () => {
		const opened = await open(
			fixture(
				"",
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><autoFilter ref="A1:B4">` +
					'<sortState ref="A2:B4"><sortCondition ref="B2:B4"/><sortCondition descending="1" ref="A2:A4"/></sortState></autoFilter>' +
					'<tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>'
			)
		)

		ok(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 2, endCol: 0 })))
		expect(await savedTable(opened)).toContain(
			'<autoFilter ref="A1:A3"><sortState ref="A2:A3"><sortCondition descending="1" ref="A2:A3"/></sortState></autoFilter>'
		)
		opened.session.close()
	})

	it("refuses leaving no data row, and a table bound to a query or an XML map", async () => {
		const plain = await open(fixture())

		expect(refusal(await plain.session.command(resize(plain, { startRow: 0, startCol: 0, endRow: 0, endCol: 1 })))).toEqual({
			reason: "structureLocked",
			detail: "tableRows"
		})
		plain.session.close()

		for (const type of ["queryTable", "xml"]) {
			const opened = await open(
				fixture(
					"",
					`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4" tableType="${type}"><autoFilter ref="A1:B4"/>` +
						'<tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns></table>'
				)
			)
			const locked = { reason: "structureLocked", detail: "queryTable" }

			expect(refusal(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 4, endCol: 1 })))).toEqual(
				locked
			)
			expect(
				refusal(await opened.session.command({ type: "table.header", sheet: opened.sheet, row: 1, col: 0, show: false }))
			).toEqual(locked)
			// The totals row names no field of its source.
			ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: true }))
			opened.session.close()
		}
	})

	it("refuses moving the header row, missing the table, or changing the rows under a totals row", async () => {
		const opened = await open(fixture())

		expect(refusal(await opened.session.command(resize(opened, { startRow: 1, startCol: 0, endRow: 3, endCol: 1 })))).toEqual({
			reason: "structureLocked",
			detail: "tableResize"
		})
		expect(refusal(await opened.session.command(resize(opened, { startRow: 0, startCol: 5, endRow: 3, endCol: 6 })))).toEqual({
			reason: "structureLocked",
			detail: "tableResize"
		})

		ok(await opened.session.command({ type: "table.totals", sheet: opened.sheet, row: 1, col: 0, show: true }))
		expect(refusal(await opened.session.command(resize(opened, { startRow: 0, startCol: 0, endRow: 6, endCol: 1 })))).toEqual({
			reason: "structureLocked",
			detail: "tableTotals"
		})
		opened.session.close()
	})
})

// --- Table styles in the grid ---

class Looks {
	private readonly styles: SheetRenderStyle[] = []

	add(append: SheetStyleAppend | undefined): void {
		append?.styles.forEach((style, k) => {
			this.styles[append.from + k] = style
		})
	}

	at(style: number | undefined): SheetRenderStyle {
		return style === undefined ? {} : (this.styles[style] ?? {})
	}
}

// A table's cells as the grid draws them: the session's render styles as they reach a client, from the open, the
// commands' changes and the tiles.
async function styled(opened: SheetOpened & { sheet: number }) {
	const known = new Looks()

	known.add(opened.info.styles)

	return {
		run: async (command: SheetCommand): Promise<void> => {
			const result = await opened.session.command(command)

			ok(result)

			if (result.ok) known.add(result.change.styles)
		},
		look: async (): Promise<(row: number, col: number) => SheetRenderStyle> => {
			// The table part lands after the first tiles: their patches come later.
			await new Promise(resolve => setTimeout(resolve, 0))

			const { tiles, styles } = await opened.session.tiles(opened.sheet, Uint32Array.of(0, 0))
			const tile = tiles[0]

			known.add(styles)

			return (row, col) => known.at(tile === undefined ? undefined : tileEntry(tile, row, col)?.style)
		}
	}
}

// The fixture workbook has no theme: Office's default colours.
const ACCENT1 = 0x4f81bd

describe("table styles in the grid", () => {
	it("draws a built-in style's header, stripes and borders, its options, and nothing for no style", async () => {
		const red = '<fill><patternFill patternType="solid"><fgColor rgb="FFFF0000"/></patternFill></fill>'
		const styles = STYLES.replace('<fills count="2">', '<fills count="3">')
			.replace("</fills>", `${red}</fills>`)
			.replace('<cellXfs count="2">', '<cellXfs count="3">')
			.replace("</cellXfs>", '<xf numFmtId="0" fontId="0" fillId="2" borderId="0" xfId="0" applyFill="1"/></cellXfs>')
		const opened = await open(fixture('<row r="6"><c r="B6" s="2"/></row>', undefined, { styles }))
		const { run, look: looks } = await styled(opened)
		let look = await looks()

		// Medium 2: a header in Accent 1, white and bold.
		expect(look(0, 0)).toMatchObject({ fill: ACCENT1, color: 0xffffff, bold: true })
		// The first stripe lightened, the second plain; lines between the rows.
		expect(look(1, 0).fill).toBe(applyTint(ACCENT1, 0.8))
		expect(look(2, 0).fill).toBeUndefined()
		expect(look(2, 0).top?.color).toBe(applyTint(ACCENT1, 0.4))
		// Outside the table: the cells' own.
		expect(look(5, 1).fill).toBe(0xff0000)
		expect(look(1, 2).fill).toBeUndefined()

		// Banded rows off and the first column on: no stripe, the first column bold.
		await run({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, rowStripes: false, firstColumn: true })
		look = await looks()
		expect(look(1, 0)).toMatchObject({ bold: true })
		expect(look(1, 0).fill).toBeUndefined()
		expect(look(1, 1).bold).toBeUndefined()

		await run({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, style: null })
		look = await looks()
		expect(look(0, 0).fill).toBeUndefined()
		opened.session.close()
	})

	it("bands the rows shown, drawing the table again as rows are hidden and shown", async () => {
		const opened = await open(fixture())
		const { look: looks } = await styled(opened)
		const stripe = applyTint(ACCENT1, 0.8)
		let look = await looks()

		expect([look(1, 0).fill, look(2, 0).fill, look(3, 0).fill]).toEqual([stripe, undefined, stripe])

		const hide = await opened.session.command({
			type: "axis.hide",
			sheet: opened.sheet,
			axis: "rows",
			spans: [{ start: 2, end: 2 }],
			hidden: true
		})

		ok(hide)
		// The held tile is patched: its stripes moved.
		expect(hide.ok && hide.change.patches.length).toBeGreaterThan(0)
		look = await looks()
		expect([look(1, 0).fill, look(3, 0).fill]).toEqual([stripe, undefined])

		const undo = await opened.session.undo()

		ok(undo)
		expect(undo.ok && undo.change.patches.length).toBeGreaterThan(0)
		look = await looks()
		expect([look(1, 0).fill, look(2, 0).fill, look(3, 0).fill]).toEqual([stripe, undefined, stripe])
		opened.session.close()
	})

	it("draws the table again as rows are shown that were hidden while it had no stripes", async () => {
		const opened = await open(fixture())
		const { run, look: looks } = await styled(opened)
		const stripe = applyTint(ACCENT1, 0.8)
		const rows = (look: (row: number, col: number) => SheetRenderStyle) => [1, 2, 3].map(row => look(row, 0).fill)

		expect(rows(await looks())).toEqual([stripe, undefined, stripe])
		// A layout change while the table is banded.
		await run({ type: "axis.resize", sheet: opened.sheet, axis: "cols", indices: Uint32Array.of(3), sizes: Float32Array.of(90) })
		await run({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, rowStripes: false })
		await run({ type: "axis.hide", sheet: opened.sheet, axis: "rows", spans: [{ start: 2, end: 2 }], hidden: true })
		await run({ type: "table.style", sheet: opened.sheet, row: 1, col: 0, rowStripes: true })

		const look = await looks()

		expect([look(1, 0).fill, look(3, 0).fill]).toEqual([stripe, undefined])

		const show = await opened.session.command({
			type: "axis.hide",
			sheet: opened.sheet,
			axis: "rows",
			spans: [{ start: 2, end: 2 }],
			hidden: false
		})

		ok(show)
		expect(show.ok && show.change.patches.length).toBeGreaterThan(0)
		expect(rows(await looks())).toEqual([stripe, undefined, stripe])
		opened.session.close()
	})

	it("draws the built-in styles as ECMA-376's presets define them", async () => {
		const table = (style: string): string =>
			`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><autoFilter ref="A1:B4"/>` +
			'<tableColumns count="2"><tableColumn id="1" name="Amount"/><tableColumn id="2" name="Double"/></tableColumns>' +
			`<tableStyleInfo name="${style}" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>`
		// Light 1: stripes in Background 1 darkened 15%, a Text 1 line under the header and across the table's top and
		// bottom.
		const light = await open(fixture("", table("TableStyleLight1")))
		let look = await (await styled(light)).look()

		expect(look(1, 0).fill).toBe(applyTint(0xffffff, -0.1499984740745262))
		expect(look(2, 0).fill).toBeUndefined()
		expect(look(0, 0)).toMatchObject({ bold: true })
		expect(look(0, 0).bottom?.color).toBe(0x000000)
		expect(look(3, 0).bottom?.color).toBe(0x000000)
		light.session.close()

		// Dark 2: Accent 1 with white text throughout, its stripes darkened 25%, a Text 1 header.
		const dark = await open(fixture("", table("TableStyleDark2")))

		look = await (await styled(dark)).look()
		expect(look(0, 0)).toMatchObject({ fill: 0x000000, color: 0xffffff, bold: true })
		expect(look(2, 0)).toMatchObject({ fill: ACCENT1, color: 0xffffff })
		expect(look(1, 0).fill).toBe(applyTint(ACCENT1, -0.249977111117893))
		dark.session.close()
	})

	it("keeps a cell's own fill over the style's", async () => {
		const opened = await open(fixture())
		const { run, look: looks } = await styled(opened)

		await run({
			type: "format.apply",
			sheet: opened.sheet,
			ranges: [{ startRow: 1, startCol: 0, endRow: 1, endCol: 0 }],
			patch: { fill: 0xff0000 }
		})

		const look = await looks()

		expect(look(1, 0).fill).toBe(0xff0000)
		expect(look(1, 1).fill).toBe(applyTint(ACCENT1, 0.8))
		opened.session.close()
	})

	it("draws a style the workbook defines from its dxfs", async () => {
		const styles =
			`${STYLES}<dxfs count="1"><dxf><font><b/></font><fill><patternFill><bgColor rgb="FF00FF00"/></patternFill></fill></dxf></dxfs>` +
			'<tableStyles count="1"><tableStyle name="Mine" count="1"><tableStyleElement type="headerRow" dxfId="0"/></tableStyle></tableStyles>'
		const opened = await open(
			fixture(
				"",
				`<table xmlns="${MAIN}" id="1" name="Rates" displayName="Rates" ref="A1:B4"><tableColumns count="2"><tableColumn id="1" name="Amount"/>` +
					'<tableColumn id="2" name="Double"/></tableColumns><tableStyleInfo name="Mine" showRowStripes="1"/></table>',
				{ styles }
			)
		)
		const look = await (await styled(opened)).look()

		expect(look(0, 1)).toMatchObject({ fill: 0x00ff00, bold: true })
		expect(look(1, 1).fill).toBeUndefined()
		opened.session.close()
	})
})

// --- AutoExpansion in the grid ---

describe("AutoExpansion", () => {
	async function grid(source: Fixture) {
		const opened = await open(source)
		const layout = await opened.session.layout(opened.sheet)
		const model = new SheetGridModel({ source: opened.session, edit: opened.session, info: { ...opened.info, activeLayout: layout } })
		const range = () => model.layout(opened.sheet)?.extensions?.tables?.tables[0]?.range
		const type = async (row: number, col: number, text: string, wait = true): Promise<boolean> => {
			model.select({
				active: { row, col },
				anchor: { row, col },
				focus: { row, col },
				ranges: [{ startRow: row, startCol: col, endRow: row, endCol: col }]
			})
			model.startEditing(text, "enter")

			const committed = model.commitEditing(null)

			return wait ? committed : true
		}

		return { opened, model, range, type }
	}

	it("grows the table by an entry below it, as an undo step of its own after the entry's", async () => {
		const { opened, model, range, type } = await grid(fixture())

		expect(await type(4, 0, "4")).toBe(true)
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 4, endCol: 1 })
		// The calculated column filled the new row.
		expect((await texts(opened)).get("4,1")).toBe("8")

		ok(await model.undo())
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 3, endCol: 1 })
		expect((await texts(opened)).get("4,0")).toBe("4")

		ok(await model.undo())
		expect((await texts(opened)).get("4,0")).toBeUndefined()
		opened.session.close()
	})

	it("grows it by each of several entries typed one after another", async () => {
		const { opened, range, type } = await grid(fixture())
		const first = type(4, 0, "4")
		const second = type(5, 0, "5")

		expect(await first).toBe(true)
		expect(await second).toBe(true)
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 5, endCol: 1 })
		opened.session.close()
	})

	it.each([
		["straight after it", false],
		["while it is checked", true]
	])("does not grow it by an entry undone %s, which stays to redo", async (_when, hooked) => {
		const { opened, model, range, type } = await grid(fixture())
		const sent = vi.spyOn(opened.session, "command")

		if (hooked) model.setEntryHooks([() => new Promise(resolve => setTimeout(() => resolve("commit"), 0))])

		const typed = type(4, 0, "4")
		const undone = model.undo()

		expect(await typed).toBe(true)
		ok(await undone)
		await model.answered()

		expect(sent.mock.calls.map(([command]) => command.type)).toEqual(["cells.set"])
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 3, endCol: 1 })
		expect([...(await texts(opened)).keys()].filter(key => key.startsWith("4,"))).toEqual([])
		expect(model.getSnapshot().state).toMatchObject({ canUndo: false, canRedo: true, dirty: false })

		// A later entry grows it again.
		expect(await type(4, 0, "5")).toBe(true)
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 4, endCol: 1 })
		opened.session.close()
	})

	it("leaves the entry when the table cannot grow there", async () => {
		const { opened, range, type } = await grid(
			fixture("", undefined, { afterData: '<mergeCells count="1"><mergeCell ref="A5:C5"/></mergeCells>' })
		)

		expect(await type(4, 0, "4")).toBe(true)
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 3, endCol: 1 })
		expect((await texts(opened)).get("4,0")).toBe("4")
		opened.session.close()
	})

	it("keeps the filter of a filtered table it grows", async () => {
		const { opened, model, range, type } = await grid(fixture())

		ok(
			await model.command({
				type: "filter.column",
				sheet: opened.sheet,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["1"], blank: false, dates: [] }
			})
		)
		expect(await type(4, 0, "9")).toBe(true)
		expect(range()).toEqual({ startRow: 0, startCol: 0, endRow: 4, endCol: 1 })

		const sheet = parts(await savedBytes(opened.session))

		expect((sheet["xl/worksheets/sheet1.xml"] ?? "").split('hidden="1"').length - 1).toBe(2)
		expect(sheet["xl/tables/table1.xml"]).toContain('<autoFilter ref="A1:B5"><filterColumn colId="0">')
		opened.session.close()
	})
})
