import { describe, expect, it } from "vitest"
import { renameTables, rewriteStructured, type TableEdit } from "../core/xlsx/refs/structured"
import { budget, cpuMs } from "./timing"
import { cols, edited, refused, relationship, TYPES } from "./xlsxRefsFixtures"
import type { Fixture } from "./xlsxWriteFixtures"

// Structured references as edits rewrite them: escaped column names, tables of other workbooks, and columns whose names
// the table part escapes.

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

describe("tables renamed in formulas", () => {
	const rename = (text: string): string => renameTables(text, new Map([["T1", "T12"]]))

	it("renames every reference after an escaped column name", () => {
		expect(rename("SUM(T1['#Items])*SUM(T1[Price])")).toBe("SUM(T12['#Items])*SUM(T12[Price])")
		expect(rename("T1[[#This Row],['# X]]*T1[[#This Row],[Price]]")).toBe("T12[[#This Row],['# X]]*T12[[#This Row],[Price]]")
		expect(rename("[@['# X]]*T1[Price]")).toBe("[@['# X]]*T12[Price]")
		expect(rename("SUM(T1[Owner''s])*SUM(T1[Price])")).toBe("SUM(T12[Owner''s])*SUM(T12[Price])")
	})

	it("renames every reference after a column name holding a double quote", () => {
		expect(rename('SUM(T1[5" pipe])*SUM(T1[Price])')).toBe('SUM(T12[5" pipe])*SUM(T12[Price])')
	})

	it("leaves strings and sheet names, and goes on after a bracket that never closes", () => {
		expect(rename("\"T1[A]\"&'T1[A]'!B2&T1[A]")).toBe("\"T1[A]\"&'T1[A]'!B2&T12[A]")
		expect(rename('"["&T1[A]')).toBe('"["&T12[A]')
		expect(rename("[&T1[A]&T1[B]")).toBe("[&T12[A]&T12[B]")
	})
})

describe("brackets that never close", () => {
	const tables: ReadonlyMap<string, TableEdit> = new Map([["T1", { deleted: true }]])

	for (const [label, unit] of [
		["alone", "["],
		["after a table's name", "T1["],
		["after another workbook's", "[1]!["],
		["after another workbook's table", "[1]!T1["]
	] as const)
		it(`cost one pass or a few over the formula: ${label}`, () => {
			const text = unit.repeat(50_000)
			const started = cpuMs()

			renameTables(text, new Map([["T1", "T12"]]))
			rewriteStructured(text, "T1", tables)
			expect(cpuMs() - started).toBeLessThan(budget(500))
		})
})

describe("structured references into other workbooks", () => {
	const tables: ReadonlyMap<string, TableEdit> = new Map([["T1", { deleted: false, columns: new Set(["PRICE"]) }]])
	const rename = (text: string): string => renameTables(text, new Map([["T1", "T12"]]))

	it("stay as written", () => {
		for (const text of [
			"[1]!T1[Price]",
			"[Book 2.xlsx]!T1[Price]",
			"SUM([12]!T1[[#Data],[Price]])",
			"[1]Sheet1!T1[Price]",
			"'[1]My sheet'!T1[Price]"
		]) {
			expect(rewriteStructured(text, null, tables)).toBe(text)
			expect(rewriteStructured(text, "T1", tables)).toBe(text)
			expect(rename(text)).toBe(text)
		}
	})

	it("do not hide the local table's beside them", () => {
		expect(rewriteStructured("[1]!T1[Price]+T1[Price]+[1]Sheet!A1*T1[Price]", null, tables)).toBe(
			"[1]!T1[Price]+#REF!+[1]Sheet!A1*#REF!"
		)
		expect(rewriteStructured("[1]!T1[Price]+[@Price]", "T1", tables)).toBe("[1]!T1[Price]+#REF!")
		expect(rename("[1]!T1[Price]+T1[Price]+[1]Sheet!A1*T1[Price]")).toBe("[1]!T1[Price]+T12[Price]+[1]Sheet!A1*T12[Price]")
	})

	it("are told from a column name holding a bracket and an exclamation mark", () => {
		const own: ReadonlyMap<string, TableEdit> = new Map([["T1", { deleted: true }]])

		expect(rewriteStructured("[@[x']y!z]]", "T1", own)).toBe("#REF!")
		expect(rewriteStructured("[x']y!z]", "T1", own)).toBe("#REF!")
		expect(rewriteStructured("[[#This Row],[x']y!z]]*2", "T1", own)).toBe("#REF!*2")
		expect(rename("[@[x']y!z]]*T1[Price]")).toBe("[@[x']y!z]]*T12[Price]")
	})

	it("are told from this workbook's own, [0]! or behind a sheet's name", () => {
		expect(rewriteStructured("[0]!T1[Price]", null, tables)).toBe("[0]!#REF!")
		expect(rename("[0]!T1[Price]")).toBe("[0]!T12[Price]")
		expect(rewriteStructured("'My sheet'!T1[Price]", null, tables)).toBe("'My sheet'!#REF!")
		expect(rename("'My sheet'!T1[Price]")).toBe("'My sheet'!T12[Price]")
	})
})

describe("a deleted table column whose name the part escapes", () => {
	const inline = (ref: string, text: string): string => `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`

	// A table T1 over A1:C2: a column whose name attribute is `name`, B, and one calculated from both; E2 sums the two,
	// `spelled` being the first column's name as formulas write it.
	const fixture = (name: string, spelled: string): Fixture => ({
		sheets: [
			{
				name: "Data",
				body:
					`<sheetData><row r="1">${inline("A1", "x&#10;y")}${inline("B1", "B")}${inline("C1", "C")}</row>` +
					`<row r="2"><c r="A2"><v>1</v></c><c r="B2"><v>2</v></c><c r="C2"><v>3</v></c><c r="E2"><f>SUM(T1[${spelled}])+SUM(T1[B])</f><v>3</v></c></row></sheetData>` +
					'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		parts: {
			"xl/tables/table1.xml": {
				text:
					`${DECLARATION}<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T1" displayName="T1" ref="A1:C2">` +
					`<autoFilter ref="A1:C2"/><tableColumns count="3"><tableColumn id="1" name="${name}"/><tableColumn id="2" name="B"/>` +
					`<tableColumn id="3" name="C"><calculatedColumnFormula>T1[[#This Row],[${spelled}]]+T1[[#This Row],[B]]</calculatedColumnFormula></tableColumn></tableColumns></table>`,
				type: TYPES.table
			}
		}
	})

	for (const [label, name, spelled] of [
		["a line break", "x_x000a_y", "x&#10;y"],
		["a line break the formula escapes too", "x_x000a_y", "x_x000a_y"],
		["a carriage return and line feed", "x_x000d__x000a_y", "x&#10;y"],
		["a literal escape", "x_x005F_x000a_y", "x_x005F_x000a_y"],
		["a line break at its end", "x_x000a_", "x&#10;"]
	] as const)
		it(`breaks the references to it: ${label}`, async () => {
			const { files, sheet } = await edited(fixture(name, spelled), cols("delete", 0), ["tableColumns", "structuredReferences"])

			expect(sheet).toContain("<f>SUM(#REF!)+SUM(T1[B])</f>")
			expect(files["xl/tables/table1.xml"]).toContain("<calculatedColumnFormula>#REF!+T1[[#This Row],[B]]</calculatedColumnFormula>")
		})

	it("is matched with its line breaks at the ends, and without the spaces beside a name in no brackets of its own", () => {
		const tables: ReadonlyMap<string, TableEdit> = new Map([["T1", { deleted: false, columns: new Set(["X\n"]) }]])

		for (const text of ["T1[x\n]", "T1[ x\n ]", "T1[@x\n]", "T1[@ x\n ]", "T1[@[x\n]]", "T1[@ [x\n] ]", "T1[[x\n]]"])
			expect(rewriteStructured(text, null, tables)).toBe("#REF!")

		for (const text of ["T1[x]", "T1[@x]", "T1[@[x]]", "T1[\nx]"]) expect(rewriteStructured(text, null, tables)).toBe(text)
	})

	it("keeps the name of a column that stays as it was written", async () => {
		const { files, sheet } = await edited(fixture("x_x000a_y", "x&#10;y"), cols("delete", 1), ["tableColumns", "structuredReferences"])

		expect(files["xl/tables/table1.xml"]).toContain('<tableColumn id="1" name="x_x000a_y"/>')
		expect(sheet).toMatch(/<f>SUM\(T1\[x(&#10;|\n)y\]\)\+SUM\(#REF!\)<\/f>/)
	})

	it("is refused when a slicer reads it", async () => {
		const base = fixture("x_x000a_y", "x&#10;y")
		const slicer =
			`${DECLARATION}<slicerCacheDefinition xmlns="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:x15="http://schemas.microsoft.com/office/spreadsheetml/2010/11/main" name="S" sourceName="x_x000a_y">` +
			'<extLst><ext uri="{2F2917AC-EB37-4324-AD4E-5DD8C200BD13}"><x15:tableSlicerCache tableId="1" column="1"/></ext></extLst></slicerCacheDefinition>'

		expect(
			await refused(
				{ ...base, parts: { ...base.parts, "xl/slicerCaches/slicerCache1.xml": { text: slicer, type: TYPES.slicerCache } } },
				cols("delete", 0),
				"slicerSources"
			)
		).toEqual({ reason: "structureLocked", detail: "slicerSources" })
	})
})
