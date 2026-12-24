import { describe, expect, it } from "vitest"
import { convertSheet } from "../core/ods/convert/index"
import { callsOpenDocumentOnly, translateFormula } from "../core/ods/formula/toXlsx"
import { openFormula } from "../core/ods/formula/toOf"
import { FormulaEngine } from "../core/sheet/formula/index"
import { ISO_1900 } from "../core/sheet/numfmt/date"
import { engineCellFormula, engineLacks } from "../core/sheet/refs/formulaRefs"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, odsContent, table } from "./odsFixtures"
import { cells, firstTile, IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"

// LibreOffice functions that SpreadsheetML has no counterpart for (EASTERSUNDAY, its date add-in's DAYSINMONTH, WEEKS
// and kin, ROT13, STYLE) are calculated in an OpenDocument spreadsheet and written back under the names LibreOffice
// writes; OpenFormula's B and CHISQDIST are Excel's BINOM.DIST.RANGE and CHISQ.DIST. Expected values are LibreOffice's.

function stored(formula: string): string {
	const translated = translateFormula(`of:=${formula}`)

	if ("refused" in translated) throw new Error(translated.refused)

	return translated.text
}

// Each OpenFormula expression's value as an OpenDocument spreadsheet's engine (1899-12-30 null date) calculates it.
function values(formulas: readonly string[]): unknown[] {
	const rows = formulas.map(formula => [engineCellFormula(stored(formula)) ?? ""])
	const engine = new FormulaEngine([{ name: "S", rows, formulas: [] }], [], ISO_1900)

	try {
		return formulas.map((_, row) => engine.result(0, row, 0).value)
	} finally {
		engine.destroy()
	}
}

function cell(formula: string, value: number): string {
	return `<table:table-cell table:formula="${formula}" office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`
}

function number(value: number): string {
	return `<table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`
}

// A1 2024, B1 Easter Sunday of it, C1 the days in its month, D1 whether its year is a leap year.
const BODY = table(
	"One",
	`<table:table-row>${number(2024)}${cell("of:=EASTERSUNDAY([.A1])", 45382)}${cell("of:=ORG.OPENOFFICE.DAYSINMONTH([.B1])", 31)}${cell(
		"of:=ORG.OPENOFFICE.ISLEAPYEAR([.B1])",
		1
	)}</table:table-row>`
)

describe("LibreOffice functions without a SpreadsheetML counterpart", () => {
	it("are read under LibreOffice's names and written back to the same OpenFormula", () => {
		for (const formula of [
			"EASTERSUNDAY([.A1])",
			"ORG.OPENOFFICE.EASTERSUNDAY(2024)",
			"ORG.OPENOFFICE.DAYSINMONTH([.A1])",
			"ORG.OPENOFFICE.DAYSINYEAR([.A1])",
			"ORG.OPENOFFICE.WEEKSINYEAR([.A1])",
			"ORG.OPENOFFICE.ISLEAPYEAR([.A1])",
			"ORG.OPENOFFICE.WEEKS([.A1];[.B1];1)",
			"ORG.OPENOFFICE.MONTHS([.A1];[.B1];0)",
			"ORG.OPENOFFICE.YEARS([.A1];[.B1];0)",
			'ORG.OPENOFFICE.ROT13("abc")',
			'ORG.OPENOFFICE.STYLE("Accent";2;"Default")'
		]) {
			const text = stored(formula)

			expect(callsOpenDocumentOnly(text)).toBe(true)
			expect(openFormula(text)).toEqual({ text: `of:=${formula}` })
		}

		expect(stored("ORG.OPENOFFICE.WEEKS([.A1];[.B1];1)")).toBe("ORG.OPENOFFICE.WEEKS(A1,B1,1)")
	})

	it("read B and CHISQDIST as Excel's BINOM.DIST.RANGE and CHISQ.DIST, Cumulative defaulting to TRUE", () => {
		expect(stored("B(10;0.5;3;5)")).toBe("_xlfn.BINOM.DIST.RANGE(10,0.5,3,5)")
		expect(stored("CHISQDIST(2;3)")).toBe("_xlfn.CHISQ.DIST(2,3,TRUE)")
		expect(stored("CHISQDIST(2;3;0)")).toBe("_xlfn.CHISQ.DIST(2,3,0)")
		expect(callsOpenDocumentOnly(stored("CHISQDIST(2;3)"))).toBe(false)

		const [range, single, cumulative, density] = values(["B(10;0.5;3;5)", "B(10;0.5;3)", "CHISQDIST(2;3)", "CHISQDIST(2;3;0)"])

		expect(range).toBeCloseTo(0.568359375, 12)
		expect(single).toBeCloseTo(0.1171875, 12)
		expect(cumulative).toBeCloseTo(0.42759329552912, 12)
		expect(density).toBeCloseTo(0.207553748710297, 12)
	})

	it("write BINOM.DIST.RANGE under the bare name LibreOffice reads, not in the COM.MICROSOFT namespace", async () => {
		expect(openFormula(stored("B(10;0.5;[.A1];5)"))).toEqual({ text: "of:=BINOM.DIST.RANGE(10;0.5;[.A1];5)" })
		expect(openFormula("_xlfn.BINOM.DIST.RANGE(10,0.5,3)")).toEqual({ text: "of:=BINOM.DIST.RANGE(10;0.5;3)" })

		const body = table("One", `<table:table-row>${number(3)}${cell("of:=B(10;0.5;[.A1];5)", 0.568359375)}</table:table-row>`)
		const result = await inThreadSheetHost().open(odsBytes({ body }), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session

		await session.intent()

		const sheet = result.info.sheets[0]?.id ?? 0

		// Edited, the formula is written again from the store.
		expect(
			(await session.command({ type: "cells.set", sheet, cells: cells([[0, 1, "=_xlfn.BINOM.DIST.RANGE(10,0.5,A1,4)"]]) })).ok
		).toBe(true)

		const content = odsContent(await savedBytes(session))

		expect(content).toContain('table:formula="of:=BINOM.DIST.RANGE(10;0.5;[.A1];4)"')
		expect(content).not.toContain("COM.MICROSOFT.BINOM.DIST.RANGE")
		session.close()
	})

	it("write the complex functions of LibreOffice's analysis add-in under their bare names, and read both spellings", () => {
		for (const name of ["IMCOSH", "IMCOT", "IMCSC", "IMCSCH", "IMSEC", "IMSECH", "IMSINH", "IMTAN"]) {
			expect(openFormula(`_xlfn.${name}("1+2i")`)).toEqual({ text: `of:=${name}("1+2i")` })
			expect(stored(`${name}([.A1])`)).toBe(`_xlfn.${name}(A1)`)
			expect(stored(`COM.MICROSOFT.${name}([.A1])`)).toBe(`_xlfn.${name}(A1)`)
		}
	})

	it("are refused without their ORG.OPENOFFICE namespace, which LibreOffice reads as no function", async () => {
		for (const formula of [
			"DAYSINMONTH([.A1])",
			"DAYSINYEAR([.A1])",
			"WEEKSINYEAR([.A1])",
			"ISLEAPYEAR([.A1])",
			"WEEKS([.A1];[.B1];0)",
			"MONTHS([.A1];[.B1];0)",
			"YEARS([.A1];[.B1];0)",
			'ROT13("a")',
			'STYLE("Default")'
		]) {
			const translated = translateFormula(`of:=${formula}`)

			expect("refused" in translated ? translated.refused : translated.text).toBe(
				`function ${formula.slice(0, formula.indexOf("("))}`
			)
		}

		const result = await inThreadSheetHost().open(odsBytes({ body: BODY }), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const sheet = result.info.sheets[0]?.id ?? 0
		const refusal = await result.session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "=DAYSINMONTH(A1)"]]) })

		expect(refusal.ok ? undefined : refusal.refusal).toEqual({ reason: "formula", detail: "openFormula" })
		result.session.close()
	})

	it("calculate as LibreOffice does", () => {
		const cases: [string, unknown][] = [
			["EASTERSUNDAY(2024)", 45382],
			["EASTERSUNDAY(24)", 45382],
			["EASTERSUNDAY(30)", 11068],
			["EASTERSUNDAY(1583)", -115681],
			["EASTERSUNDAY(9956)", 2942507],
			["ORG.OPENOFFICE.DAYSINMONTH(DATE(2023;2;10))", 28],
			["ORG.OPENOFFICE.DAYSINMONTH(DATE(2024;2;10))", 29],
			["ORG.OPENOFFICE.DAYSINYEAR(DATE(2024;5;1))", 366],
			["ORG.OPENOFFICE.WEEKSINYEAR(DATE(2024;5;1))", 52],
			["ORG.OPENOFFICE.WEEKSINYEAR(DATE(2020;6;1))", 53],
			["ORG.OPENOFFICE.WEEKSINYEAR(DATE(2026;6;1))", 53],
			["ORG.OPENOFFICE.ISLEAPYEAR(DATE(1900;3;1))", 0],
			["ORG.OPENOFFICE.ISLEAPYEAR(DATE(2000;3;1))", 1],
			["ORG.OPENOFFICE.WEEKS(DATE(2024;1;7);DATE(2024;1;8);1)", 1],
			["ORG.OPENOFFICE.WEEKS(DATE(2024;1;7);DATE(2024;1;8);0)", 0],
			["ORG.OPENOFFICE.WEEKS(DATE(2024;1;10);DATE(2024;1;1);0)", -1],
			["ORG.OPENOFFICE.WEEKS(45382;131;1)", -6464],
			["ORG.OPENOFFICE.MONTHS(DATE(2024;1;31);DATE(2024;2;29);0)", 0],
			["ORG.OPENOFFICE.MONTHS(DATE(2024;1;31);DATE(2024;2;29);1)", 1],
			["ORG.OPENOFFICE.MONTHS(DATE(2024;2;29);DATE(2024;1;31);0)", 0],
			["ORG.OPENOFFICE.MONTHS(DATE(2024;5;15);DATE(2024;3;20);0)", -1],
			["ORG.OPENOFFICE.YEARS(DATE(2020;2;29);DATE(2021;2;28);0)", 0],
			["ORG.OPENOFFICE.YEARS(DATE(2020;2;29);DATE(2021;2;28);1)", 1],
			["ORG.OPENOFFICE.YEARS(DATE(2024;5;1);DATE(2020;6;1);0)", -3],
			["ORG.OPENOFFICE.YEARS(45382;1031;0)", -121],
			["ORG.OPENOFFICE.YEARS(45382;1031;1)", -122],
			['ORG.OPENOFFICE.ROT13("Hello, World!")', "Uryyb, Jbeyq!"],
			['ORG.OPENOFFICE.STYLE("Default")', 0],
			['ORG.OPENOFFICE.STYLE("Default";1;"x")+5', 5]
		]

		expect(values(cases.map(([formula]) => formula))).toEqual(cases.map(([, value]) => value))
	})

	it("give LibreOffice's errors for years outside the Gregorian range it takes", () => {
		expect(values(["EASTERSUNDAY(1582)", "EASTERSUNDAY(100)", "EASTERSUNDAY(9957)", "EASTERSUNDAY(-5)"])).toEqual([
			"#VALUE!",
			"#VALUE!",
			"#VALUE!",
			"#VALUE!"
		])
	})

	it("are no function in a SpreadsheetML workbook", () => {
		expect(engineLacks("ORG.OPENOFFICE.DAYSINMONTH(A1)")).toBe(true)
		expect(engineLacks("ORG.OPENOFFICE.DAYSINMONTH(A1)", undefined, undefined, true)).toBe(false)
		expect(engineLacks("EASTERSUNDAY(2024)+1")).toBe(true)
	})

	it("calculate again in an OpenDocument spreadsheet and are saved under LibreOffice's names", async () => {
		const result = await inThreadSheetHost().open(odsBytes({ body: BODY }), { kind: "ods", slicing: IMMEDIATE }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		const session = result.session

		await session.intent()

		const sheet = result.info.sheets[0]?.id ?? 0

		await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "2023"]]) })

		const shown = tileTexts(await firstTile(session, sheet))

		// Easter 2023 fell on April 9th.
		expect([shown.get("0,2"), shown.get("0,3")]).toEqual(["30", "0"])

		const content = odsContent(await savedBytes(session))

		expect(content).toContain('table:formula="of:=EASTERSUNDAY([.A1])" office:value-type="float" office:value="45025"')
		expect(content).toContain('table:formula="of:=ORG.OPENOFFICE.DAYSINMONTH([.B1])" office:value-type="float" office:value="30"')
		expect(content).toContain('table:formula="of:=ORG.OPENOFFICE.ISLEAPYEAR([.B1])" office:value-type="float" office:value="0"')
		session.close()
	})

	it("keep their results in a conversion to SpreadsheetML", async () => {
		const converted = await convertSheet(odsBytes({ body: BODY }), "ods", "xlsx")

		if (!converted.ok) throw new Error("conversion failed")

		expect(converted.lossy).toContainEqual(expect.objectContaining({ kind: "formula", count: 3 }))
	})
})
