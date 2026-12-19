import { describe, expect, it } from "vitest"
import { inThreadSheetHost } from "../dom/sheet/host"
import { nameElement } from "../core/ods/write/names"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { cells, firstTile, IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"

// 3-D references (ODF 1.3 Part 4 §5.8, [$North.A1:$West.A1]) in an OpenDocument spreadsheet: read and calculated on
// open, typed and written back.

const number = (value: number): string =>
	`<table:table-row><table:table-cell office:value-type="float" office:value="${value}"><text:p>${value}</text:p></table:table-cell></table:table-row>`

// Total!A1 sums A1 of North, South and West; its cached result is stale, B1 is empty.
const BODY =
	table(
		"Total",
		'<table:table-row><table:table-cell table:formula="of:=SUM([$North.A1:$West.A1])" office:value-type="float" office:value="0"><text:p>0</text:p></table:table-cell><table:table-cell/></table:table-row>'
	) +
	table("North", number(1)) +
	table("South", number(2)) +
	table("West", number(4))

async function open(bytes: Uint8Array) {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	expect(await result.session.intent()).toEqual({ state: "writable" })

	const ids = result.info.sheets.map(sheet => sheet.id)
	const total = ids[0] ?? 0
	const shown = async (row: number, col: number): Promise<string | undefined> =>
		tileTexts(await firstTile(result.session, total)).get(`${row},${col}`)

	return { session: result.session, ids, total, shown }
}

describe("3-D references in an OpenDocument spreadsheet", () => {
	it("calculates a 3-D reference read from the file when a sheet it spans changes", async () => {
		const { session, ids, shown } = await open(odsBytes({ body: BODY }))
		const south = ids[2] ?? 0

		// The file's cached result is shown until something it reads changes.
		expect(await shown(0, 0)).toBe("0")
		expect((await session.command({ type: "cells.set", sheet: south, cells: cells([[0, 0, "20"]]) })).ok).toBe(true)
		expect(await shown(0, 0)).toBe("25")
		session.close()
	})

	it("takes a 3-D reference typed in a cell and saves it as OpenFormula", async () => {
		const { session, total, shown } = await open(odsBytes({ body: BODY }))

		expect((await session.command({ type: "cells.set", sheet: total, cells: cells([[0, 1, "=SUM(North:West!A1)*2"]]) })).ok).toBe(true)
		expect(await shown(0, 1)).toBe("14")

		const saved = await savedBytes(session)

		expect(odsContent(saved)).toContain('table:formula="of:=SUM([$North.A1:$West.A1])*2"')
		session.close()

		const back = await open(saved)

		expect(await back.shown(0, 1)).toBe("14")
		back.session.close()
	})
})

describe("3-D references in an OpenDocument spreadsheet's names", () => {
	it("writes a name spanning sheets whose names need quotes as a named-expression, never a range on a sheet named by the span", () => {
		expect(nameElement({ name: "N", formula: "'Jan:Dec'!B2", sheet: null, hidden: false, source: null }, "Jan")).toBe(
			'<table:named-expression table:name="N" table:expression="of:=[$Jan.B2:$Dec.B2]" table:base-cell-address="$Jan.$A$1"/>'
		)
		expect(nameElement({ name: "Q", formula: "'Q 1:Q 4'!$A$1", sheet: null, hidden: false, source: null }, "Q 1")).toContain(
			'table:expression="of:=[$&apos;Q 1&apos;.$A$1:$&apos;Q 4&apos;.$A$1]"'
		)
		// A quoted sheet name holding an escaped quote is still one sheet's range.
		expect(nameElement({ name: "O", formula: "'O''Neil'!A1", sheet: null, hidden: false, source: null }, "O'Neil")).toContain(
			'table:cell-range-address="$&apos;O&apos;&apos;Neil&apos;.A1"'
		)
	})

	it("reads a 3-D named-expression, keeps it through edits that rewrite it and saves it as a named-expression", async () => {
		const body =
			table(
				"Total",
				'<table:table-row><table:table-cell table:formula="of:=SUM(Months)" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell></table:table-row>'
			) +
			table("Jan", `<table:table-row><table:table-cell/></table:table-row>${number(1)}`) +
			table("Dec", `<table:table-row><table:table-cell/></table:table-row>${number(2)}`) +
			'<table:named-expressions><table:named-expression table:name="Months" table:base-cell-address="$Total.$A$1" table:expression="of:=[$Jan.$A$2:$Dec.$A$2]"/></table:named-expressions>'
		const first = await open(odsBytes({ body }))

		expect(await first.shown(0, 0)).toBe("3")
		expect((await first.session.command({ type: "sheet.rename", sheet: first.ids[2] ?? 0, name: "December" })).ok).toBe(true)

		const renamed = await savedBytes(first.session)

		expect(odsContent(renamed)).toContain('table:name="Months" table:expression="of:=[$Jan.$A$2:$December.$A$2]"')
		expect(odsContent(renamed)).not.toContain("table:cell-range-address")
		first.session.close()

		const second = await open(renamed)

		expect((await second.session.command({ type: "sheet.rename", sheet: second.ids[1] ?? 0, name: "Q 1" })).ok).toBe(true)

		const quoted = odsContent(await savedBytes(second.session))

		expect(quoted).toContain('table:name="Months" table:expression="of:=[$&apos;Q 1&apos;.$A$2:$December.$A$2]"')
		expect(quoted).not.toContain("table:cell-range-address")
		second.session.close()
	})

	it("reads a 3-D named-range as LibreOffice writes one and saves it back", async () => {
		const body =
			table(
				"Total",
				'<table:table-row><table:table-cell table:formula="of:=SUM(Months)" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell></table:table-row>'
			) +
			table("Jan", `<table:table-row><table:table-cell/></table:table-row>${number(1)}`) +
			table("Dec", `<table:table-row><table:table-cell/></table:table-row>${number(2)}`) +
			'<table:named-expressions><table:named-range table:name="Months" table:base-cell-address="$Total.$A$1" table:cell-range-address="$Jan.$A$2:$Dec.$A$2"/></table:named-expressions>'
		const first = await open(odsBytes({ body }))

		expect(await first.session.query("names.list", {})).toEqual([{ name: "Months", sheet: null, formula: "'Jan:Dec'!$A$2" }])
		expect(await first.shown(0, 0)).toBe("3")

		const kept = odsContent(await savedBytes(first.session))

		expect(kept).toContain('table:name="Months" table:base-cell-address="$Total.$A$1" table:cell-range-address="$Jan.$A$2:$Dec.$A$2"')

		// A rename rewrites the name.
		expect((await first.session.command({ type: "sheet.rename", sheet: first.ids[2] ?? 0, name: "December" })).ok).toBe(true)

		const renamed = odsContent(await savedBytes(first.session))

		expect(renamed).toContain('table:name="Months" table:expression="of:=[$Jan.$A$2:$December.$A$2]"')
		expect(renamed).not.toContain("table:cell-range-address")
		first.session.close()
	})
})
