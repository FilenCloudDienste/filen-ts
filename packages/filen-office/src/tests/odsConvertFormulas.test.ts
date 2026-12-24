import { strFromU8, unzipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { convertSheet, type SheetConversion } from "../core/ods/convert/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { cells, changeOf, firstTile, IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { buildWorkbook } from "./xlsxReadFixtures"

// Formulas and early dates through a session's save and the conversions between SpreadsheetML and OpenDocument.

function converted(result: SheetConversion): Extract<SheetConversion, { ok: true }> {
	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result
}

// The values of an attribute in an .ods' content, in document order.
function valuesOf(content: string, attribute: string): string[] {
	return [...content.matchAll(new RegExp(`${attribute}="([^"]*)"`, "g"))].map(match => (match[1] ?? "").replaceAll("&gt;", ">"))
}

function formulasOf(content: string): string[] {
	return valuesOf(content, "table:formula")
}

describe("logical constants in an .ods", () => {
	it("are taken in each spelling a formula is typed with, calculated and saved", async () => {
		const body = table(
			"One",
			'<table:table-row><table:table-cell office:value-type="float" office:value="1"><text:p>1</text:p></table:table-cell></table:table-row>'
		)
		const result = await inThreadSheetHost().open(odsBytes({ body }), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session

		await session.intent()

		const sheet = result.info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 1, "=IF(A1>0,TRUE(),FALSE())"],
					[0, 2, "=IF(A1>0,false,true)"],
					[0, 3, "=vlookup(1,A1:A1,1,false)"],
					[0, 4, "=SUMPRODUCT({TRUE,FALSE,TRUE}*1)"]
				])
			})
		)

		const shown = tileTexts(await firstTile(session, sheet))

		expect(["0,1", "0,2", "0,3", "0,4"].map(at => shown.get(at))).toEqual(["TRUE", "FALSE", "1", "2"])
		expect(formulasOf(odsContent(await savedBytes(session)))).toEqual([
			"of:=IF([.A1]>0;TRUE();FALSE())",
			"of:=IF([.A1]>0;FALSE();TRUE())",
			"of:=VLOOKUP(1;[.A1:.A1];1;FALSE())",
			"of:=SUMPRODUCT({TRUE;FALSE;TRUE}*1)"
		])
		session.close()
	})

	it("keep their formula in a conversion from SpreadsheetML", async () => {
		const source = buildWorkbook({
			sheets: [
				{
					name: "S",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" t="b"><f>IF(A1&gt;0,TRUE(),FALSE())</f><v>1</v></c><c r="C1"><f>VLOOKUP(1,A1:A1,1,false)</f><v>1</v></c></row></sheetData>'
				}
			]
		})
		const result = converted(await convertSheet(source, "xlsx", "ods"))

		expect(result.lossy).toEqual([])
		expect(formulasOf(odsContent(result.bytes))).toEqual(["of:=IF([.A1]>0;TRUE();FALSE())", "of:=VLOOKUP(1;[.A1:.A1];1;FALSE())"])
	})
})

describe("a data validation's formula in an .ods", () => {
	// Spellings the reader does not give back as typed: the logical constants, a function's name in lower case.
	const RULES = [
		["IF(A1>0,TRUE(),FALSE())", "of:is-true-formula(IF([.A1]>0;TRUE();FALSE()))"],
		["IF(A1>0,true,false)", "of:is-true-formula(IF([.A1]>0;TRUE();FALSE()))"],
		["isnumber(A1)", "of:is-true-formula(ISNUMBER([.A1]))"]
	] as const

	it.each(RULES)("is kept in a conversion from SpreadsheetML: %s", async (formula, condition) => {
		const source = buildWorkbook({
			sheets: [
				{
					name: "S",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' +
						`<dataValidations count="1"><dataValidation type="custom" sqref="A1:A3"><formula1>${formula.replaceAll(">", "&gt;")}</formula1></dataValidation></dataValidations>`
				}
			]
		})
		const result = converted(await convertSheet(source, "xlsx", "ods"))

		expect(result.lossy).toEqual([])
		expect(valuesOf(odsContent(result.bytes), "table:condition")).toEqual([condition])
	})

	it.each(RULES)("is taken and saved by a session: %s", async (formula, condition) => {
		const result = await inThreadSheetHost().open(
			odsBytes({ body: table("One", "<table:table-row><table:table-cell/></table:table-row>") }),
			{ kind: "ods", slicing: IMMEDIATE },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session

		await session.intent()
		changeOf(
			await session.command({
				type: "validation.set",
				sheet: result.info.sheets[0]?.id ?? 0,
				ranges: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 0 }],
				rule: {
					type: "custom",
					operator: "between",
					value1: `=${formula}`,
					value2: "",
					allowBlank: true,
					inCellDropdown: true,
					showInputMessage: false,
					promptTitle: "",
					prompt: "",
					showErrorMessage: true,
					errorStyle: "stop",
					errorTitle: "",
					error: ""
				}
			})
		)

		expect(valuesOf(odsContent(await savedBytes(session)), "table:condition")).toEqual([condition])
		session.close()
	})
})

describe("a sheet's #REF! in a conversion to OpenDocument", () => {
	it("keeps its formula whatever the script of the sheet's unquoted name", async () => {
		// Accented (composed and decomposed), Cyrillic, CJK, with vowel signs, and past the Basic Multilingual Plane.
		const names = ["Sales", "Umsätze", "Umsa\u0308tze", "Übersicht", "Лист1", "売上", "हिन्दी", "\u{20000}表"]
		const source = buildWorkbook({
			sheets: [
				{
					name: "S",
					body: `<sheetData>${names.map((name, k) => `<row r="${String(k + 1)}"><c r="A${String(k + 1)}"><f>IF(B1=0,1,${name}!#REF!)</f><v>1</v></c></row>`).join("")}</sheetData>`
				}
			]
		})
		const result = converted(await convertSheet(source, "xlsx", "ods"))

		expect(result.lossy).toEqual([])
		expect(formulasOf(odsContent(result.bytes))).toEqual(names.map(() => "of:=IF([.B1]=0;1;#REF!)"))
	})
})

describe("numbers before 1900-03-01 between the 1900 date system and OpenDocument", () => {
	const FORMATS = ["dddd", "ddd", "yyyy\\-mm\\-dd", "d", "ddd dd/mm/yyyy"]
	const STYLES =
		`<numFmts count="${String(FORMATS.length)}">${FORMATS.map((format, k) => `<numFmt numFmtId="${String(164 + k)}" formatCode="${format}"/>`).join("")}</numFmts>` +
		'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
		'<borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
		`<cellXfs count="${String(FORMATS.length + 1)}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>${FORMATS.map((_, k) => `<xf numFmtId="${String(164 + k)}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("")}</cellXfs>`

	it("keeps the number a weekday's name shows, and moves a calendar date by the day only the 1900 system counts", async () => {
		const source = buildWorkbook({
			styles: STYLES,
			sheets: [
				{
					name: "S",
					body:
						'<sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="B1" s="1"><f>WEEKDAY(45000)</f><v>4</v></c><c r="C1" s="2"><v>7</v></c><c r="D1" s="1"><v>60</v></c></row>' +
						'<row r="2"><c r="A2" s="3"><v>5</v></c><c r="B2" s="4"><v>5</v></c><c r="C2" s="5"><v>5</v></c></row></sheetData>'
				}
			]
		})
		const result = converted(await convertSheet(source, "xlsx", "ods"))
		const content = odsContent(result.bytes)
		const dates = [...content.matchAll(/office:date-value="([^"]*)"[^>]*>(?:<text:p>([^<]*)<)?/g)].map(match => match.slice(1, 3))

		expect(result.lossy).toEqual([])
		expect(dates.slice(0, 4)).toEqual([
			["1899-12-31", "Sunday"],
			["1900-01-03", "Wednesday"],
			["1900-01-06", "Sat"],
			["1900-02-28", "Wednesday"]
		])
		expect(dates.slice(4).map(([date]) => date)).toEqual(["1900-01-05", "1900-01-05", "1900-01-05"])
	})

	it("keeps a weekday's number and moves a calendar date back in a conversion to SpreadsheetML", async () => {
		const automatic =
			'<number:date-style style:name="N1"><number:day-of-week number:style="long"/></number:date-style>' +
			'<number:date-style style:name="N2"><number:year number:style="long"/><number:text>-</number:text><number:month number:style="long"/><number:text>-</number:text><number:day number:style="long"/></number:date-style>' +
			'<style:style style:name="ce1" style:family="table-cell" style:data-style-name="N1"/><style:style style:name="ce2" style:family="table-cell" style:data-style-name="N2"/>'
		const date = (style: string, value: string): string =>
			`<table:table-cell table:style-name="${style}" office:value-type="date" office:date-value="${value}"/>`
		const body = table(
			"One",
			`<table:table-row>${date("ce1", "1899-12-31")}${date("ce1", "1900-01-03")}${date("ce2", "1900-01-05")}</table:table-row>`
		)
		const result = converted(await convertSheet(odsBytes({ automatic, body }), "ods", "xlsx"))
		const sheet = strFromU8(unzipSync(result.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

		expect(result.lossy).toEqual([])
		expect([...sheet.matchAll(/<v>([^<]*)<\/v>/g)].map(match => match[1])).toEqual(["1", "4", "5"])
	})

	it("reports a weekday's name on a date before the first SpreadsheetML has", async () => {
		const automatic =
			'<number:date-style style:name="N1"><number:day-of-week number:style="long"/></number:date-style>' +
			'<style:style style:name="ce1" style:family="table-cell" style:data-style-name="N1"/>'
		const date = (value: string): string =>
			`<table:table-cell table:style-name="ce1" office:value-type="date" office:date-value="${value}"/>`
		const body = table("One", `<table:table-row>${date("1899-12-25")}${date("1899-12-30")}${date("1899-12-31")}</table:table-row>`)
		const result = converted(await convertSheet(odsBytes({ automatic, body }), "ods", "xlsx"))
		const sheet = strFromU8(unzipSync(result.bytes)["xl/worksheets/sheet1.xml"] ?? new Uint8Array(0))

		expect(result.lossy).toEqual([{ kind: "other", count: 1, sheets: ["One"] }])
		expect([...sheet.matchAll(/<v>([^<]*)<\/v>/g)].map(match => match[1])).toEqual(["-5", "0", "1"])
	})
})
