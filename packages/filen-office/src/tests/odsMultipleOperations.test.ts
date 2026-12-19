import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { bytesSource } from "../core/opc/index"
import { convertSheet } from "../core/ods/convert/index"
import { translateFormula } from "../core/ods/formula/toXlsx"
import { openFormula } from "../core/ods/formula/toOf"
import { openXlsx } from "../core/xlsx/package/open"
import type { SheetRenderStyle, SheetStyleAppend } from "../core/sheet/protocol"
import type { SheetStore } from "../core/xlsx/model/store"
import { CellKind } from "../core/xlsx/model/types"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { cells, firstTile, IMMEDIATE, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"

// OpenFormula's MULTIPLE.OPERATIONS (LibreOffice's Data > Multiple Operations, a what-if table): each cell is the
// formula cell's result with the input cells taking the replacement cells' values, calculated again whenever anything
// it depends on changes, and written back as it was read.

function cell(formula: string, value: number): string {
	return `<table:table-cell table:formula="${formula}" office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`
}

function number(value: number): string {
	return `<table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`
}

const EMPTY = "<table:table-cell/>"

// A1 input 1, B1 = A1*10+D1, D1 2. A3 5, B3 = MULTIPLE.OPERATIONS(B1; A1; A3) = 52; C2 3, C3 the two-variable case
// (A1 taking A3, D1 taking C2) = 53; A4 7, B4 = 72.
const BODY = table(
	"One",
	`<table:table-row>${number(1)}${cell("of:=[.A1]*10+[.D1]", 12)}${EMPTY}${number(2)}</table:table-row>` +
		`<table:table-row>${EMPTY}${EMPTY}${number(3)}</table:table-row>` +
		`<table:table-row>${number(5)}${cell("of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3])", 52)}${cell(
			"of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3];[.$D$1];[.C$2])",
			53
		)}</table:table-row>` +
		`<table:table-row>${number(7)}${cell("of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A4])*2", 144)}</table:table-row>`
)

const BAD =
	'<style:style style:name="Default" style:family="table-cell"/><style:style style:name="Bad" style:family="table-cell" style:parent-style-name="Default"><style:table-cell-properties fo:background-color="#ffc7ce"/></style:style>'

// A1:A4 shaded where B1, with A1 taking the row's A cell, passes 30: A3 (52) and A4 (72).
const SHADED =
	'<calcext:conditional-formats><calcext:conditional-format calcext:target-range-address="One.A1:One.A4"><calcext:condition calcext:apply-style-name="Bad" calcext:value="formula-is(MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A1])&gt;30)" calcext:base-cell-address="One.A1"/></calcext:conditional-format></calcext:conditional-formats>'

async function open(bytes: Uint8Array) {
	const result = await inThreadSheetHost().open(bytes, { kind: "ods", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	await result.session.intent()

	const sheet = result.info.sheets[0]?.id ?? 0
	const texts = async (keys: readonly string[]): Promise<(string | undefined)[]> => {
		const shown = tileTexts(await firstTile(result.session, sheet))

		return keys.map(key => shown.get(key))
	}

	return { session: result.session, sheet, texts }
}

describe("OpenDocument multiple operations", () => {
	it("reads MULTIPLE.OPERATIONS and writes it back to the same OpenFormula", () => {
		const read = translateFormula("of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3];[.$D$1];[.C$2])")

		expect(read).toEqual({ text: "MULTIPLE.OPERATIONS($B$1,$A$1,$A3,$D$1,C$2)" })
		expect(openFormula("MULTIPLE.OPERATIONS($B$1,$A$1,$A3,$D$1,C$2)")).toEqual({
			text: "of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3];[.$D$1];[.C$2])"
		})
	})

	it("calculates again when a replacement, an input's formula or what it reads changes, the cells it reads keeping theirs", async () => {
		const { session, sheet, texts } = await open(odsBytes({ body: BODY }))

		// A replacement value.
		await session.command({ type: "cells.set", sheet, cells: cells([[2, 0, "6"]]) })
		expect(await texts(["2,1", "2,2"])).toEqual(["62", "63"])

		// The formula cell's formula.
		await session.command({ type: "cells.set", sheet, cells: cells([[0, 1, "=A1*100+D1"]]) })
		expect(await texts(["2,1", "2,2", "3,1"])).toEqual(["602", "603", "1404"])

		// A cell the formula reads that no case replaces.
		await session.command({ type: "cells.set", sheet, cells: cells([[0, 3, "4"]]) })
		expect(await texts(["2,1", "2,2", "3,1"])).toEqual(["604", "603", "1408"])

		// The input and formula cells keep their own values.
		expect(await texts(["0,0", "0,1", "0,3"])).toEqual(["1", "104", "4"])

		const content = odsContent(await savedBytes(session))

		expect(content).toContain(
			'table:formula="of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3])" office:value-type="float" office:value="604"'
		)
		expect(content).toContain(
			'table:formula="of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3];[.$D$1];[.C$2])" office:value-type="float" office:value="603"'
		)
		session.close()
	})

	it("calculates a matrix formula over a block that gives no array of its own, filling the block", async () => {
		// B1:B2 the matrix {=SUM(A1:A2)}: one value repeated over its block, as a legacy array formula fills it.
		const body = table(
			"One",
			`<table:table-row>${number(1)}<table:table-cell table:formula="of:=SUM([.A1:.A2])" table:number-matrix-columns-spanned="1" table:number-matrix-rows-spanned="2" office:value-type="float" office:value="3"><text:p>3</text:p></table:table-cell></table:table-row>` +
				`<table:table-row>${number(2)}${number(3)}</table:table-row>`
		)
		const { session, sheet, texts } = await open(odsBytes({ body }))

		await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "5"]]) })
		expect(await texts(["0,1", "1,1"])).toEqual(["7", "7"])
		session.close()
	})

	it("calculates one typed in an OpenDocument spreadsheet", async () => {
		const { session, sheet, texts } = await open(odsBytes({ body: BODY }))

		await session.command({
			type: "cells.set",
			sheet,
			cells: cells([
				[4, 1, "=MULTIPLE.OPERATIONS(B1,A1,A5)"],
				[4, 0, "9"]
			])
		})
		expect(await texts(["4,1"])).toEqual(["92"])
		session.close()
	})

	it("is no function in a SpreadsheetML workbook, as in Excel", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*10</f><v>10</v></c></row></sheetData>' }
			]
		})
		const sheet = info.sheets[0]?.id ?? 0

		await session.command({
			type: "cells.set",
			sheet,
			cells: cells([
				[2, 0, "5"],
				[2, 1, "=MULTIPLE.OPERATIONS(B1,A1,A3)"]
			])
		})
		expect(tileTexts(await firstTile(session, sheet)).get("2,1")).toBe("#NAME?")
		session.close()
	})

	it("calculates one in a conditional format's formula", async () => {
		const result = await inThreadSheetHost().open(
			odsBytes({ styles: BAD, body: BODY.replace("</table:table>", `${SHADED}</table:table>`) }),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		const styles: SheetRenderStyle[] = []
		const add = (append: SheetStyleAppend | undefined): void => append?.styles.forEach((style, i) => (styles[append.from + i] = style))

		add(result.info.styles)

		const sheet = result.info.sheets[0]?.id ?? 0

		await result.session.layout(sheet)
		await new Promise(resolve => setTimeout(resolve, 0))

		const { tiles, styles: appended } = await result.session.tiles(sheet, Uint32Array.of(0, 0))

		add(appended)

		const tile = tiles[0]

		if (tile === undefined) throw new Error("No tile")

		expect([0, 1, 2, 3].map(row => styles[tileEntry(tile, row, 0)?.style ?? 0]?.fill)).toEqual([
			undefined,
			undefined,
			0xffc7ce,
			0xffc7ce
		])
		result.session.close()
	})

	async function validated(condition: string) {
		const validation = `<table:content-validations><table:content-validation table:name="val1" table:condition="${condition}" table:base-cell-address="One.F5"><table:error-message table:display="true" table:message-type="stop"/></table:content-validation></table:content-validations>`
		const body =
			validation +
			BODY.replace(
				"</table:table>",
				'<table:table-row><table:table-cell table:number-columns-repeated="5"/><table:table-cell table:content-validation-name="val1"/></table:table-row></table:table>'
			)
		const { session, sheet } = await open(odsBytes({ body }))
		const check = (input: string) => session.query("validation.check", { sheet, row: 4, col: 5, input })

		return { session, check }
	}

	// The call takes the entry's cell as a reference, where no value can stand: no entry is judged, as with what the
	// rules cannot calculate at all (never #NAME?, which rejects).
	it("lets an entry through a validation's custom formula passing its cell to one", async () => {
		const { session, check } = await validated("of:is-true-formula(MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.F5])&gt;30)")

		expect(await check("5")).toBeNull()
		expect(await check("1")).toBeNull()
		session.close()
	})

	it("judges an entry a validation's custom formula reads outside one", async () => {
		const { session, check } = await validated("of:is-true-formula([.F5]&lt;MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A$3]))")

		expect(await check("5")).toBeNull()
		expect(await check("60")).toMatchObject({ style: "stop" })
		session.close()
	})

	it("refuses one in a name, a validation or a conditional format converted to SpreadsheetML, each reported", async () => {
		const validation =
			'<table:content-validations><table:content-validation table:name="val1" table:condition="of:is-true-formula(MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A1])&gt;0)" table:base-cell-address="One.F1"/></table:content-validations>'
		const scale =
			'<calcext:conditional-format calcext:target-range-address="One.D1:One.D4"><calcext:color-scale>' +
			'<calcext:color-scale-entry calcext:value="MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A$3])" calcext:type="formula" calcext:color="#ff0000"/>' +
			'<calcext:color-scale-entry calcext:value="0" calcext:type="maximum" calcext:color="#00ff00"/></calcext:color-scale></calcext:conditional-format>'
		const names =
			'<table:named-expressions><table:named-expression table:name="Case" table:base-cell-address="$One.$A$1" table:expression="of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A$3])"/>' +
			'<table:named-range table:name="Kept" table:base-cell-address="$One.$A$1" table:cell-range-address="$One.$A$1"/></table:named-expressions>'
		const body =
			validation +
			BODY.replace(
				"</table:table>",
				`<table:table-row><table:table-cell table:number-columns-repeated="5"/><table:table-cell table:content-validation-name="val1"/></table:table-row>${SHADED.replace("</calcext:conditional-formats>", `${scale}</calcext:conditional-formats>`)}</table:table>`
			) +
			names
		const result = await convertSheet(odsBytes({ styles: BAD, body }), "ods", "xlsx")

		if (!result.ok) throw new Error(result.message)

		const files = unzipSync(result.bytes)
		const workbook = strFromU8(files["xl/workbook.xml"] ?? new Uint8Array(0))
		const worksheet = strFromU8(files["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

		// Nothing calling it is written: the cells keep their results, the rest is left out.
		for (const xml of Object.values(files)) expect(strFromU8(xml)).not.toContain("MULTIPLE.OPERATIONS")
		expect(workbook).toContain('<definedName name="Kept">')
		expect(workbook).not.toContain('name="Case"')
		expect(worksheet).not.toContain("<conditionalFormatting")
		expect(worksheet).not.toContain("<dataValidation")
		expect(result.lossy).toContainEqual({ kind: "definedName", count: 1, sheets: [] })
		expect(result.lossy).toContainEqual({ kind: "conditionalFormat", count: 2, sheets: ["One"] })
		expect(result.lossy).toContainEqual({ kind: "dataValidation", count: 1, sheets: ["One"] })
	})

	it("converts to SpreadsheetML as its results, each cell reported", async () => {
		const result = await convertSheet(odsBytes({ body: BODY }), "ods", "xlsx")

		if (!result.ok) throw new Error(result.message)

		const opened = await openXlsx(bytesSource(result.bytes))

		if (!opened.ok) throw new Error(opened.message)

		const entry = opened.workbook.sheets[0]

		if (entry === undefined) throw new Error("No sheet")

		await opened.workbook.load(entry.id)

		const store = entry.model?.store as SheetStore

		for (const [row, col, value] of [
			[2, 1, 52],
			[2, 2, 53],
			[3, 1, 144]
		] as const) {
			const slot = store.locate(row, col)

			expect(store.formula(slot)).toBe(-1)
			expect(store.kind(slot)).toBe(CellKind.NUMBER)
			expect(store.value(slot)).toBe(value)
		}

		// The formula cell it read stays a formula.
		expect(store.formula(store.locate(0, 1))).toBeGreaterThanOrEqual(0)
		expect(result.lossy).toContainEqual({
			kind: "formula",
			count: 3,
			sheets: ["One"],
			formulas: [
				{ sheet: "One", cell: "B3", formula: "of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3])" },
				{ sheet: "One", cell: "C3", formula: "of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A3];[.$D$1];[.C$2])" },
				{ sheet: "One", cell: "B4", formula: "of:=MULTIPLE.OPERATIONS([.$B$1];[.$A$1];[.$A4])*2" }
			]
		})
	})
})
