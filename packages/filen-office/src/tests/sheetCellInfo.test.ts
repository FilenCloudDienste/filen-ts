import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetSessionApi, SheetTile } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { cellFormatCode } from "../core/sheet/formula/functions/info"
import { sheetFunction } from "../core/sheet/functions/catalogue"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { IMMEDIATE } from "./sheetSessionFixtures"

// CELL and INFO (support.microsoft.com "CELL function", "INFO function") answered from the workbook.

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
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`)
}

// Cell formats: 0 General, 1 "0.00" with a right alignment, 2 the currency format with red negatives, unlocked,
// 3 a date, 4 centred.
const STYLES =
	'<numFmts count="2"><numFmt numFmtId="164" formatCode="&quot;$&quot;#,##0.00_);[Red]\\(&quot;$&quot;#,##0.00\\)"/>' +
	'<numFmt numFmtId="165" formatCode="d\\-mmm\\-yy"/></numFmts>' +
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="5"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
	'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="right"/></xf>' +
	'<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyProtection="1"><protection locked="0"/></xf>' +
	'<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment horizontal="center"/></xf></cellXfs>'

async function open(body: string, other = "<sheetData/>"): Promise<{ session: SheetSessionApi; sheet: number }> {
	const bytes = buildXlsx({
		sheets: [
			{ name: "S", body },
			{ name: "Other Sheet", body: other }
		],
		styles: STYLES,
		application: { name: "Microsoft Excel", version: "16.0300" },
		calcPr: 'calcId="191029"'
	})
	const result = await inThreadSheetHost().open(
		bytes,
		{ kind: "xlsx", slicing: IMMEDIATE, settings: { fileName: "Budget.xlsx" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	const sheet = result.info.sheets[0]?.id ?? 0

	await result.session.tiles(sheet, Uint32Array.of(0, 0))
	await result.session.intent()

	return { session: result.session, sheet }
}

// Formulas typed into column C (rows 1…), read back as shown.
async function results(session: SheetSessionApi, sheet: number, inputs: readonly string[]): Promise<string[]> {
	ok(
		await session.command({
			type: "cells.set",
			sheet,
			cells: {
				rows: Uint32Array.from(inputs.map((_, index) => index)),
				cols: Uint16Array.from(inputs.map(() => 2)),
				inputs: [...inputs]
			}
		})
	)

	return texts(
		session,
		sheet,
		inputs.map((_, index) => `C${String(index + 1)}`)
	)
}

const BODY =
	'<cols><col min="2" max="2" width="20.7109375" customWidth="1"/></cols>' +
	"<sheetData>" +
	'<row r="1"><c r="A1" s="1"><v>1.5</v></c><c r="B1" s="4" t="inlineStr"><is><t>centred</t></is></c></row>' +
	'<row r="2"><c r="A2" s="2"><v>-3</v></c><c r="B2" t="inlineStr"><is><t>left</t></is></c></row>' +
	'<row r="3"><c r="A3" s="3"><v>45000</v></c></row>' +
	"</sheetData>"

describe("CELL", () => {
	it("follows a function giving a reference to its cell", async () => {
		const { session, sheet } = await open(BODY)

		expect(
			await results(session, sheet, [
				'=CELL("address",INDEX(A1:B3,2,2))',
				'=CELL("address",INDEX(A:A,MATCH(45000,A:A,0)))',
				'=CELL("row",INDEX(A1:B3,2,2))',
				'=CELL("address",XLOOKUP(-3,A1:A3,B1:B3))',
				'=CELL("address",IF(TRUE,B2,B3))',
				'=CELL("contents",INDEX(A1:B3,1,1))',
				'=CELL("address",SUM(A1:A3))'
			])
		).toEqual(["$B$2", "$A$3", "2", "$B$2", "$B$2", "1.5", "#VALUE!"])
		session.close()
	})

	it("finds no circle for a formula being typed, which stands in no cell", async () => {
		const { session, sheet } = await open(BODY)

		expect(await session.query("formulaPreview", { sheet, formula: '=CELL("contents",A1)*2' })).toMatchObject({
			value: 3,
			error: false
		})
		session.close()
	})

	it("gives a cell's place, value and kind", async () => {
		const { session, sheet } = await open(BODY)

		expect(
			await results(session, sheet, [
				'=CELL("address",B2)',
				'=CELL("row",A3:B9)',
				'=CELL("col",B2)',
				'=CELL("contents",A1)',
				'=CELL("contents",B2)',
				'=CELL("type",A1)',
				'=CELL("type",B2)',
				'=CELL("type",D20)',
				"=CELL(\"address\",'Other Sheet'!C4)",
				'=CELL("filename",A1)',
				'=CELL("row")',
				'=CELL("nonsense",A1)'
			])
		).toEqual(["$B$2", "3", "2", "1.5", "left", "v", "l", "b", "'[Budget.xlsx]Other Sheet'!$C$4", "[Budget.xlsx]S", "11", "#VALUE!"])
		session.close()
	})

	it("gives a cell's format code, protection, alignment prefix and column width", async () => {
		const { session, sheet } = await open(BODY)

		expect(
			await results(session, sheet, [
				'=CELL("format",A1)',
				'=CELL("format",A2)',
				'=CELL("format",A3)',
				'=CELL("format",D9)',
				'=CELL("color",A2)',
				'=CELL("color",A1)',
				'=CELL("protect",A1)',
				'=CELL("protect",A2)',
				'=CELL("prefix",B1)',
				'=CELL("prefix",B2)',
				'=CELL("prefix",A1)',
				'=CELL("width",B1)'
			])
		).toEqual(["F2", "C2-", "D1", "G", "1", "0", "1", "0", "^", "'", "", "21"])
		session.close()
	})

	it("calculates again when the cell it reads changes", async () => {
		const { session, sheet } = await open(BODY)

		expect(await results(session, sheet, ['=CELL("contents",A1)', '=CELL("type",E1)'])).toEqual(["1.5", "b"])
		ok(
			await session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0, 0), cols: Uint16Array.of(0, 4), inputs: ["7", "text"] }
			})
		)
		expect(await texts(session, sheet, ["C1", "C2"])).toEqual(["7", "l"])
		session.close()
	})
})

describe("INFO", () => {
	it("answers what the workbook knows, #N/A for what only Excel's host does", async () => {
		const { session, sheet } = await open(BODY)

		expect(
			await results(session, sheet, [
				'=INFO("numfile")',
				'=INFO("recalc")',
				'=INFO("origin")',
				'=INFO("directory")',
				'=INFO("osversion")',
				'=INFO("nonsense")'
			])
		).toEqual(["2", "Automatic", "$A:$A$1", "#N/A", "#N/A", "#VALUE!"])
		session.close()
	})

	it("is calculated by the app, not kept from the file", () => {
		expect(sheetFunction("CELL")?.support).toBe("plugin")
		expect(sheetFunction("INFO")?.support).toBe("plugin")
	})
})

describe("cellFormatCode", () => {
	it("follows Excel's table of format codes", () => {
		const cases: Record<string, string> = {
			General: "G",
			"0": "F0",
			"#,##0": ",0",
			"0.00": "F2",
			"#,##0.00": ",2",
			"$#,##0_);($#,##0)": "C0",
			"$#,##0_);[Red]($#,##0)": "C0-",
			"$#,##0.00_);($#,##0.00)": "C2",
			"$#,##0.00_);[Red]($#,##0.00)": "C2-",
			"[$€-407]#,##0.00": "C2",
			"0%": "P0",
			"0.00%": "P2",
			"0.00E+00": "S2",
			"# ?/?": "G",
			"# ??/??": "G",
			"m/d/yy": "D4",
			"m/d/yy h:mm": "D4",
			"mm/dd/yy": "D4",
			"d-mmm-yy": "D1",
			"dd-mmm-yy": "D1",
			"d-mmm": "D2",
			"dd-mmm": "D2",
			"mmm-yy": "D3",
			"mm/dd": "D5",
			"h:mm AM/PM": "D7",
			"h:mm:ss AM/PM": "D6",
			"h:mm": "D9",
			"h:mm:ss": "D8",
			"@": "G",
			"(0.00)": "F2()"
		}

		for (const [code, expected] of Object.entries(cases)) expect([code, cellFormatCode(code)]).toEqual([code, expected])
	})
})
