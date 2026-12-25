import { describe, expect, it } from "vitest"
import {
	ExternalAreas,
	externalValuesFormula,
	MAX_EXTERNAL_AREA_CELLS,
	type ExternalBookValues,
	type ExternalValue
} from "../core/sheet/formula/externalValues"
import { SHEET_MAX_COLS } from "../core/sheet/protocol"
import { externalReferenceSpans } from "../core/sheet/refs/formulaRefs"
import { R, SML, buildFixture, cells, firstTile, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { TYPES } from "./xlsxRefsFixtures"
import { sheetBody } from "./sheetKeysFixtures"
import { unzipSync } from "fflate"
import { budget, cpuMs } from "./timing"

// References into other workbooks calculated from the values the file keeps of them (externalLink sheetDataSet), and
// Edit Links: the links listed, and one broken (the formulas reading it become their values).

const RELS = "application/vnd.openxmlformats-package.relationships+xml"
const LINK_TYPE = `${R}/externalLink`
const PATH_TYPE = `${R}/externalLinkPath`

function values(cells: Record<string, ExternalValue>): ExternalBookValues["data"][number] {
	const map = new Map<number, ExternalValue>()
	let lastRow = -1
	let lastCol = -1

	for (const [ref, value] of Object.entries(cells)) {
		const col = (ref.charCodeAt(0) - 65) | 0
		const row = Number(ref.slice(1)) - 1

		map.set(row * SHEET_MAX_COLS + col, value)
		lastRow = Math.max(lastRow, row)
		lastCol = Math.max(lastCol, col)
	}

	return { cells: map, lastRow, lastCol }
}

const BOOK: ExternalBookValues = {
	sheets: ["Prices", "Price list", "Failed"],
	data: [values({ B2: 10, B3: 20, A2: "tea", A3: "coffee", C2: true, D2: { error: "#N/A" }, E2: -4 }), values({ A1: 7 }), undefined],
	names: [
		{ name: "Rate", sheet: null, refersTo: "Prices!$B$2" },
		{ name: "Tax", sheet: null, refersTo: "0.2" },
		{ name: "Local", sheet: 0, refersTo: "Prices!$B$3" }
	]
}

const BOOKS = new Map([["1", BOOK]])

describe("externalReferenceSpans", () => {
	it("finds references and names of other workbooks, and nothing in strings or table references", () => {
		const formula = "[1]Prices!B2*'[1]Price list'!A1+[1]!Rate+LEN(\"[1]x!A1\")+Table1[Amount]+[2]Sheet!A1:B3"
		const spans = externalReferenceSpans(formula)

		expect(spans.map(span => [formula.slice(span.start, span.end), span.book, span.sheet, span.name])).toEqual([
			["[1]Prices!B2", "1", "Prices", null],
			["'[1]Price list'!A1", "1", "Price list", null],
			["[1]!Rate", "1", null, "Rate"],
			["[2]Sheet!A1:B3", "2", "Sheet", null]
		])
		expect(externalReferenceSpans("SUM(A1:B2)+Table1[@Amount]")).toEqual([])
	})
})

describe("externalValuesFormula", () => {
	it("writes cells holding values as their values, and ranges and blank cells as one call each", () => {
		const areas = new ExternalAreas()
		const of = (formula: string): string | null => externalValuesFormula(formula, BOOKS, areas)

		expect(of("[1]Prices!B2*A1")).toBe("10*A1")
		expect(of("'[1]Price list'!$A$1+1")).toBe("7+1")
		expect(of("[1]Prices!E2^2")).toBe("(-4)^2")
		expect(of("[1]Prices!A2&[1]Prices!C2&[1]Prices!D2")).toBe('"tea"&TRUE&#N/A')
		expect(of("[1]Prices!Z9")).toBe("FILEN.EXTERNAL(0)")
		expect(areas.area(0)).toMatchObject({ startRow: 8, startCol: 25, single: true })
		expect(of("SUM([1]Prices!B2:B4)")).toBe("SUM(FILEN.EXTERNAL(1))")
		expect(areas.area(1)).toMatchObject({ startRow: 1, startCol: 1, endRow: 3, endCol: 1, single: false })
		expect(of('VLOOKUP("coffee",[1]Prices!A2:B3,2,FALSE)')).toBe('VLOOKUP("coffee",FILEN.EXTERNAL(2),2,FALSE)')
		// A whole column as far as the file keeps values of it.
		expect(of("SUM([1]Prices!B:B)")).toBe("SUM(FILEN.EXTERNAL(3))")
		expect(areas.area(3)).toMatchObject({ startRow: 0, endRow: 2, startCol: 1, endCol: 1 })
		expect(of("[1]!Rate*[1]!Tax")).toBe("10*0.2")
		expect(of("A1+1")).toBe("A1+1")
		// The same reference again, from any formula or spelling, is the same call.
		expect(of("[1]Prices!$B$2:$B$4*2")).toBe("FILEN.EXTERNAL(1)*2")
		expect(areas.area(4)).toBeUndefined()
	})

	it("keeps the stored result where the values are not known or would read differently", () => {
		const areas = new ExternalAreas()
		const of = (formula: string): string | null => externalValuesFormula(formula, BOOKS, areas)

		// No such link, sheet, kept values or workbook name.
		expect(of("[2]Prices!B2")).toBeNull()
		expect(of("[1]Missing!B2")).toBeNull()
		expect(of("[1]Failed!A1")).toBeNull()
		expect(of("[1]!Local")).toBeNull()
		expect(of("[1]Prices!Rate")).toBeNull()
		// A 3-D span, a range too large, a call reading a reference as one, with or without the file's prefix.
		expect(of("SUM('[1]Prices:Failed'!A1)")).toBeNull()
		expect(of("SUM([1]Prices!A1:Z1000)")).toBeNull()
		expect(of("ROW([1]Prices!B2)")).toBeNull()
		expect(of("OFFSET([1]Prices!B2,1,0)")).toBeNull()
		expect(of("_xlfn.ISFORMULA([1]Prices!B2)")).toBeNull()
		expect(of("_xlfn.SHEET([1]Prices!B2)")).toBeNull()
		expect(of("_xlfn.SHEETS([1]Prices!B2:B3)")).toBeNull()
		expect(of("_xlfn.FORMULATEXT([1]Prices!B2)")).toBeNull()
		// A whole column or row where its size shows: the file keeps only part of its million cells.
		expect(of("ROWS([1]Prices!B:B)")).toBeNull()
		expect(of("COLUMNS([1]Prices!2:2)")).toBeNull()
		expect(of("COUNTBLANK([1]Prices!B:B)")).toBeNull()
		expect(of("INDEX([1]Prices!B:B,9)")).toBeNull()
		expect(of("SUM([1]Prices!B:B*2)")).toBeNull()
		// A cell holding text, a logical value or nothing passed whole to a call that may read it as a reference.
		expect(of('COUNTIF([1]Prices!A2,"tea")')).toBeNull()
		expect(of("SUMPRODUCT([1]Prices!C2)")).toBeNull()
		expect(of("IF(A1,[1]Prices!A2,0)")).toBeNull()
		// In parentheses it is still a reference.
		expect(of("SUM(([1]Prices!C2))")).toBeNull()
		expect(of("([1]Prices!C2)")).toBeNull()
		// An operand of a reference operator: range, intersection or union, its value would read as another reference.
		expect(of("SUM([1]Prices!B2:[1]Prices!B2)+A1")).toBeNull()
		expect(of("SUM([1]Prices!B2 : A1)")).toBeNull()
		expect(of("SUM(A1:[1]Prices!B2)")).toBeNull()
		expect(of("SUM([1]Prices!C2 [1]Prices!B2:C2)")).toBeNull()
		expect(of("SUM(A1:B2 [1]Prices!B2)")).toBeNull()
		expect(of("SUM(([1]Prices!B2,[1]Prices!B3))")).toBeNull()
		expect(of("SUM(((([1]Prices!B2)),A1))")).toBeNull()
		expect(of("SUM((A1,[1]Prices!B2))")).toBeNull()
	})

	it("reads a value next to an operator or separator with spaces as a value", () => {
		const of = (formula: string): string | null => externalValuesFormula(formula, BOOKS, new ExternalAreas())

		expect(of("1 + [1]Prices!B2 * 2")).toBe("1 + 10 * 2")
		expect(of("IF(A1, [1]Prices!B2 , 0)")).toBe("IF(A1, 10 , 0)")
		expect(of("SUM((A1,B1),[1]Prices!B2)")).toBe("SUM((A1,B1),10)")
		expect(of("([1]Prices!B2 )*2")).toBe("(10 )*2")
	})

	it("bounds the cells all distinct ranges span, a range past that keeping the stored result", () => {
		const areas = new ExternalAreas()
		const of = (formula: string): string | null => externalValuesFormula(formula, BOOKS, areas)

		// A running total filled down: each range one row longer than the last.
		let written = 0

		for (let row = 1; row <= 16_384; row++) if (of(`SUM([1]Prices!$B$1:B${String(row)})`) !== null) written = row

		expect(written).toBeGreaterThan(700)
		expect(written).toBeLessThan(16_384)
		expect((written * (written + 1)) / 2).toBeLessThanOrEqual(MAX_EXTERNAL_AREA_CELLS)
		// A range given before is still the same call.
		expect(of("SUM([1]Prices!$B$1:B1)")).toBe("SUM(FILEN.EXTERNAL(0))")
	})

	it("writes a cell passed whole to an aggregate as a range, which skips what a referenced cell holds", () => {
		const areas = new ExternalAreas()
		const of = (formula: string): string | null => externalValuesFormula(formula, BOOKS, areas)

		expect(of("SUM([1]Prices!C2,A1)")).toBe("SUM(FILEN.EXTERNAL(0),A1)")
		expect(areas.area(0)).toMatchObject({ startRow: 1, startCol: 2, endRow: 1, endCol: 2, single: false, padded: true })
		expect(of("COUNT( [1]Prices!A2:A2 )")).toBe("COUNT( FILEN.EXTERNAL(1) )")
		expect(areas.area(1)).toMatchObject({ padded: true })
		// A number reads the same as a value or a reference; so does any value inside an expression or as a call's value.
		expect(of("SUM([1]Prices!B2)")).toBe("SUM(10)")
		expect(of("SUM([1]Prices!C2+0)")).toBe("SUM(TRUE+0)")
		expect(of("([1]Prices!B2)*2")).toBe("(10)*2")
		expect(of("LEN([1]Prices!A2)")).toBe('LEN("tea")')
		expect(of('IF([1]Prices!C2,"y","n")')).toBe('IF(TRUE,"y","n")')
		expect(of("VLOOKUP([1]Prices!A2,A1:B9,2,FALSE)")).toBe('VLOOKUP("tea",A1:B9,2,FALSE)')
		expect(of("MAX([1]Prices!B:B)")).toBe("MAX(FILEN.EXTERNAL(2))")
	})
})

const LINK_PART =
	`<externalLink xmlns="${SML}" xmlns:r="${R}"><externalBook r:id="rId1"><sheetNames><sheetName val="Prices"/></sheetNames>` +
	'<definedNames><definedName name="Rate" refersTo="=Prices!$B$2"/></definedNames>' +
	'<sheetDataSet><sheetData sheetId="0"><row r="2"><cell r="B2"><v>10</v></cell></row>' +
	'<row r="3"><cell r="A3" t="str"><v>coffee</v></cell><cell r="B3"><v>20</v></cell></row></sheetData></sheetDataSet>' +
	"</externalBook></externalLink>"

interface LinkedSheet {
	readonly body?: string
	readonly rels?: string
	readonly parts?: Readonly<Record<string, { readonly text: string; readonly type: string }>>
}

function linked(
	formulas: readonly { readonly f: string; readonly v: number | string }[],
	links = 1,
	extraNames = "",
	link = LINK_PART,
	sheet: LinkedSheet = {}
): Uint8Array {
	const parts: Record<string, { text: string; type: string }> = { ...sheet.parts }
	let references = ""
	let relationships = ""

	for (let k = 1; k <= links; k++) {
		parts[`xl/externalLinks/externalLink${String(k)}.xml`] = { text: link, type: TYPES.externalLink }
		parts[`xl/externalLinks/_rels/externalLink${String(k)}.xml.rels`] = {
			text: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${PATH_TYPE}" Target="file:///C:/Books/Prices%20${String(k)}.xlsx" TargetMode="External"/></Relationships>`,
			type: RELS
		}
		references += `<externalReference r:id="rIdLink${String(k)}"/>`
		relationships += `<Relationship Id="rIdLink${String(k)}" Type="${LINK_TYPE}" Target="externalLinks/externalLink${String(k)}.xml"/>`
	}

	return buildFixture({
		sheets: [
			{ name: "Main", body: sheet.body ?? sheetBody([[3, ...formulas]]), ...(sheet.rels === undefined ? {} : { rels: sheet.rels }) }
		],
		workbookTail: `<externalReferences>${references}</externalReferences>${extraNames}`,
		workbookRelationships: relationships,
		parts
	})
}

async function shownAt(session: Parameters<typeof firstTile>[0], col: number): Promise<string | null> {
	const tile = await firstTile(session, 0)

	return tileEntry(tile, 0, col)?.text ?? null
}

describe("a workbook linking to another", () => {
	it("recalculates a formula reading another workbook from the values the file keeps", async () => {
		const { session } = await openFixture(
			linked([
				{ f: "[1]Prices!B2*A1", v: 30 },
				{ f: "SUM([1]Prices!B2:B3)+A1", v: 33 }
			])
		)

		await session.intent()

		const result = await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "5"]]) })

		expect(result.ok).toBe(true)
		expect(await shownAt(session, 1)).toBe("50")
		expect(await shownAt(session, 2)).toBe("35")
	})

	it("reads a blank cell of another workbook as an empty cell, in arithmetic, text and comparisons", async () => {
		const { session } = await openFixture(
			linked([
				{ f: "SUMPRODUCT([1]Prices!B2:B4*1)+A1", v: 33 },
				{ f: '[1]Prices!A9&"x"&A1', v: "x3" },
				{ f: 'IF([1]Prices!A9="",A1,0)', v: 3 },
				{ f: "[1]Prices!A9+A1", v: 3 },
				{ f: 'VLOOKUP("coffee",[1]Prices!A2:B3,2,FALSE)+A1', v: 23 },
				{ f: "COUNTA([1]Prices!A2:B4)+A1", v: 6 }
			])
		)

		await session.intent()
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "5"]]) })

		expect(await shownAt(session, 1)).toBe("35")
		expect(await shownAt(session, 2)).toBe("x5")
		expect(await shownAt(session, 3)).toBe("5")
		expect(await shownAt(session, 4)).toBe("5")
		expect(await shownAt(session, 5)).toBe("25")
		expect(await shownAt(session, 6)).toBe("8")
	})

	it("reads a range as the file keeps it at every calculation, whatever array arithmetic formulas do on it", async () => {
		const { session } = await openFixture(
			linked([
				{ f: "SUMPRODUCT([1]Prices!B2:B3*A1)", v: 90 },
				{ f: "SUM([1]Prices!B2:B3)+A1", v: 33 },
				{ f: "SUMPRODUCT(([1]Prices!B2:B3=A1)*[1]Prices!B2:B3)", v: 0 },
				{ f: 'SUMPRODUCT(([1]Prices!A2:A3="coffee")*[1]Prices!B2:B3)+A1', v: 23 },
				{ f: 'MATCH("coffee",[1]Prices!A2:A3,0)+A1', v: 5 }
			])
		)

		await session.intent()

		for (const [input, expected] of [
			["20", ["600", "50", "20", "40", "22"]],
			["10", ["300", "40", "10", "30", "12"]],
			["20", ["600", "50", "20", "40", "22"]],
			["5", ["150", "35", "0", "25", "7"]]
		] as const) {
			expect((await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, input]]) })).ok).toBe(true)

			const tile = await firstTile(session, 0)

			expect([1, 2, 3, 4, 5].map(col => tileEntry(tile, 0, col)?.text)).toEqual(expected)
		}

		session.close()
	})

	it("skips the text, logical values and blanks of a single cell in SUM, COUNT and AVERAGE, as a reference", async () => {
		const link =
			`<externalLink xmlns="${SML}" xmlns:r="${R}"><externalBook r:id="rId1"><sheetNames><sheetName val="P"/></sheetNames>` +
			'<sheetDataSet><sheetData sheetId="0"><row r="1"><cell r="A1" t="b"><v>1</v></cell><cell r="B1" t="str"><v>5</v></cell>' +
			'<cell r="D1"><v>4</v></cell></row></sheetData></sheetDataSet></externalBook></externalLink>'
		const { session } = await openFixture(
			linked(
				[
					{ f: "SUM([1]P!A1)+A1", v: 3 },
					{ f: "SUM([1]P!B1)+A1", v: 3 },
					{ f: "COUNT([1]P!B1)+A1", v: 3 },
					{ f: "AVERAGE([1]P!A1,[1]P!D1)+A1", v: 7 },
					{ f: "SUM([1]P!A1:A1)+A1", v: 3 },
					{ f: "COUNT([1]P!C1)+A1", v: 3 },
					{ f: "COUNTA([1]P!A1,[1]P!C1)+A1", v: 4 },
					{ f: "SUM([1]P!A1+0)+A1", v: 4 },
					{ f: "SUM([1]P!D1)+A1", v: 7 },
					{ f: "ROWS([1]P!D:D)+A1", v: 1048579 }
				],
				1,
				"",
				link
			)
		)

		await session.intent()
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "100"]]) })

		const tile = await firstTile(session, 0)

		expect([1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map(col => tileEntry(tile, 0, col)?.text)).toEqual([
			"100",
			"100",
			"100",
			"104",
			"100",
			"100",
			"101",
			"101",
			"104",
			// A whole column's size is not known from the values kept: the stored result stays.
			"1048579"
		])
	})

	it("keeps the stored result of a call reading a reference as one, spelled with the file's prefix", async () => {
		const { session } = await openFixture(linked([{ f: "N(_xlfn.ISFORMULA([1]Prices!B2))+A1", v: 3 }]))

		await session.intent()
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "5"]]) })

		expect(await shownAt(session, 1)).toBe("3")
	})

	it("calculates many formulas reading one large range of another workbook from one record of it", async () => {
		const rows = 4000
		let data = ""

		for (let row = 1; row <= rows; row++) {
			const r = String(row)

			data += `<row r="${r}"><cell r="A${r}" t="str"><v>item${r}</v></cell><cell r="B${r}"><v>${String(row * 2)}</v></cell>`
			data += `<cell r="C${r}"><v>1</v></cell><cell r="D${r}"><v>1</v></cell></row>`
		}

		const large = LINK_PART.replace(/<sheetData sheetId="0">.*<\/sheetData>/, `<sheetData sheetId="0">${data}</sheetData>`)
		const formulas = Array.from({ length: 300 }, (_, k) => ({
			f: `VLOOKUP("item${String(k + 1)}",[1]Prices!$A$1:$D$${String(rows)},2,FALSE)+A1`,
			v: 0
		}))
		const { session } = await openFixture(linked(formulas, 1, "", large))
		const started = cpuMs()

		await session.intent()
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "1"]]) })

		const tile = await firstTile(session, 0)

		for (const k of [0, 14, 30]) expect(tileEntry(tile, 0, k + 1)?.text).toBe(String((k + 1) * 2 + 1))
		// Each formula reaches the engine as a call naming the range, not its 16,000 values.
		expect(cpuMs() - started).toBeLessThan(budget(5000))
	})

	it("keeps the stored result of a formula reading values the file marks failed to refresh", async () => {
		const failed = LINK_PART.replace('sheetId="0"', 'sheetId="0" refreshError="1"')
		const { session } = await openFixture(linked([{ f: "[1]Prices!B2*A1", v: 30 }], 1, "", failed))

		await session.intent()
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "5"]]) })

		expect(await shownAt(session, 1)).toBe("30")
		expect(await session.query("externalLinks.list", {})).toMatchObject([{ book: "1", values: false, formulas: 1 }])
	})

	it("lists the links with their sources and the formulas reading them", async () => {
		const { session } = await openFixture(
			linked(
				[
					{ f: "[1]Prices!B2*A1", v: 30 },
					{ f: "[2]Prices!B3", v: 20 }
				],
				2
			)
		)

		expect(await session.query("externalLinks.list", {})).toEqual([
			{ book: "1", kind: "workbook", source: "file:///C:/Books/Prices 1.xlsx", sheets: ["Prices"], values: true, formulas: 1 },
			{ book: "2", kind: "workbook", source: "file:///C:/Books/Prices 2.xlsx", sheets: ["Prices"], values: true, formulas: 1 }
		])
	})

	it("breaks a link: its formulas become their values and the link goes, undone and redone", async () => {
		const { session } = await openFixture(
			linked([
				{ f: "[1]Prices!B2*A1", v: 30 },
				{ f: "B1+1", v: 31 }
			])
		)

		await session.intent()

		expect((await session.command({ type: "externalLinks.break", book: "1" })).ok).toBe(true)
		expect(await session.query("externalLinks.list", {})).toEqual([])

		// B1 is the value 30 now: a change to A1 leaves it.
		await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "5"]]) })
		expect(await shownAt(session, 1)).toBe("30")

		const saved = unzipSync(await savedBytes(session))
		const decoder = new TextDecoder()
		const sheet = decoder.decode(saved["xl/worksheets/sheet1.xml"])
		const workbook = decoder.decode(saved["xl/workbook.xml"])

		expect(sheet).not.toContain("[1]")
		expect(sheet).toContain("<f>B1+1</f>")
		expect(workbook).not.toContain("externalReference")
		expect(saved["xl/externalLinks/externalLink1.xml"]).toBeUndefined()
		expect(saved["xl/externalLinks/_rels/externalLink1.xml.rels"]).toBeUndefined()
		expect(decoder.decode(saved["xl/_rels/workbook.xml.rels"])).not.toContain("externalLink")
		expect(decoder.decode(saved["[Content_Types].xml"])).not.toContain("externalLink")

		await session.undo()
		await session.undo()
		expect((await session.query("externalLinks.list", {})).map(link => link.formulas)).toEqual([1])

		const restored = unzipSync(await savedBytes(session))

		expect(decoder.decode(restored["xl/worksheets/sheet1.xml"])).toContain("[1]Prices!B2*A1")
		expect(decoder.decode(restored["xl/workbook.xml"])).toContain("externalReference")
		expect(restored["xl/externalLinks/externalLink1.xml"]).toBeDefined()

		await session.redo()
		expect(await session.query("externalLinks.list", {})).toEqual([])
	})

	it("keeps a link a defined name still reads, and one other links follow", async () => {
		const named = await openFixture(
			linked([{ f: "[1]Prices!B2*A1", v: 30 }], 1, '<definedNames><definedName name="Rate">[1]!Rate</definedName></definedNames>')
		)

		await named.session.intent()
		expect((await named.session.command({ type: "externalLinks.break", book: "1" })).ok).toBe(true)
		expect(await named.session.query("externalLinks.list", {})).toMatchObject([{ book: "1", formulas: 0 }])

		const first = await openFixture(
			linked(
				[
					{ f: "[1]Prices!B2*A1", v: 30 },
					{ f: "[2]Prices!B3", v: 20 }
				],
				2
			)
		)

		await first.session.intent()
		expect((await first.session.command({ type: "externalLinks.break", book: "1" })).ok).toBe(true)
		// [2] keeps its number: the first link stays, read by nothing.
		expect(await first.session.query("externalLinks.list", {})).toMatchObject([
			{ book: "1", formulas: 0 },
			{ book: "2", formulas: 1 }
		])
	})

	it("keeps a link a table's calculated column still reads", async () => {
		const table =
			`<table xmlns="${SML}" id="1" name="Table1" displayName="Table1" ref="C1:C2"><tableColumns count="1">` +
			'<tableColumn id="1" name="Rate"><calculatedColumnFormula>[1]Prices!B2</calculatedColumnFormula></tableColumn>' +
			"</tableColumns></table>"
		const { session } = await openFixture(
			linked([], 1, "", LINK_PART, {
				body:
					sheetBody([
						[3, { f: "[1]Prices!B2*A1", v: 30 }, "Rate"],
						[null, null, { f: "[1]Prices!B2", v: 10 }]
					]) + '<tableParts count="1"><tablePart r:id="rIdTable1"/></tableParts>',
				rels: `<Relationship Id="rIdTable1" Type="${R}/table" Target="../tables/table1.xml"/>`,
				parts: { "xl/tables/table1.xml": { text: table, type: TYPES.table } }
			})
		)

		await session.intent()
		expect((await session.command({ type: "externalLinks.break", book: "1" })).ok).toBe(true)
		expect(await session.query("externalLinks.list", {})).toMatchObject([{ book: "1", formulas: 0 }])

		const saved = unzipSync(await savedBytes(session))

		expect(new TextDecoder().decode(saved["xl/workbook.xml"])).toContain("externalReference")
		expect(saved["xl/externalLinks/externalLink1.xml"]).toBeDefined()
	})

	it("refuses a link that is not there", async () => {
		const { session } = await openFixture(linked([{ f: "[1]Prices!B2*A1", v: 30 }]))

		await session.intent()

		const result = await session.command({ type: "externalLinks.break", book: "7" })

		expect(result.ok).toBe(false)
	})
})
