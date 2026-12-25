import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { unzipSync, zipSync } from "fflate"
import { PIVOT_TEXT_EN } from "../core/sheet/pivot/compute"
import type { SheetSessionApi, SheetText } from "../core/sheet/protocol"
import type { SheetPivotLayout } from "../core/xlsx/pivot/protocol"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { odsBytes, table as odsTable } from "./odsFixtures"
import { XsdOracle, xsdOracleMissing } from "./oracles/xsd"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { buildFixture, type Fixture } from "./xlsxWriteFixtures"
import { settle } from "./sheetNotesFixtures"
import { cells, changeOf, openFixture, refusalOf, savedBytes, tileTexts } from "./sheetSessionFixtures"

// Pivot tables in a session: made from a range (on a new sheet or at a cell), laid out again from the field list,
// refreshed from their source, undone; their parts valid and related as Excel relates them, and read back. A table
// written by Excel keeps what this app does not write when it is refreshed.

const MISSING = xsdOracleMissing()
let oracle: XsdOracle | null = null

beforeAll(() => {
	oracle = MISSING === undefined ? new XsdOracle() : null
})

afterAll(() => {
	oracle?.dispose()
})

function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

const DATA_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Product")}${inline("C1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}${inline("B2", "A")}<c r="C2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}${inline("B3", "A")}<c r="C3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "East")}${inline("B4", "B")}<c r="C4"><v>5</v></c></row>` +
	`<row r="5">${inline("A5", "West")}${inline("B5", "B")}<c r="C5"><v>7</v></c></row>` +
	`<row r="6">${inline("A6", "East")}${inline("B6", "A")}<c r="C6"><v>3</v></c></row>` +
	"</sheetData>"

const DATA: Fixture = { sheets: [{ name: "Data", body: DATA_BODY }] }
const SOURCE = { startRow: 0, startCol: 0, endRow: 5, endCol: 2 }
const BY_REGION = { rows: [0], cols: [], filters: [], values: [{ field: 2, fn: "sum" as const }], hidden: [] }

const PIVOT_PART = "xl/pivotTables/pivotTable1.xml"
// Region by Year and Quarter in tabular form, and the same with items hidden that no record is left without.
const QUARTERS = { startRow: 0, startCol: 0, endRow: 2, endCol: 3 }
const CROSSED: SheetPivotLayout = {
	rows: [0],
	cols: [1, 2],
	filters: [],
	values: [{ field: 3, fn: "sum" }],
	hidden: [],
	compact: false
}
const NO_RECORD: SheetPivotLayout = {
	...CROSSED,
	hidden: [
		{ field: 0, keys: ["seast"] },
		{ field: 1, keys: ["n2025"] }
	]
}

const GERMAN: SheetText = {
	pivot: {
		rowLabels: "Zeilenbeschriftungen",
		columnLabels: "Spaltenbeschriftungen",
		grandTotal: "Gesamtergebnis",
		values: "Werte",
		dataField: "{function} von {field}",
		functions: { ...PIVOT_TEXT_EN.functions, sum: "Summe", count: "Anzahl" }
	},
	tableTotal: "Ergebnis"
}

async function quarters(): Promise<{ readonly session: SheetSessionApi; readonly sheet: number }> {
	const { session, info } = await openFixture({
		sheets: [
			{
				name: "Data",
				body:
					"<sheetData>" +
					`<row r="1">${inline("A1", "Region")}${inline("B1", "Year")}${inline("C1", "Quarter")}${inline("D1", "Sales")}</row>` +
					`<row r="2">${inline("A2", "East")}<c r="B2"><v>2024</v></c>${inline("C2", "Q1")}<c r="D2"><v>1</v></c></row>` +
					`<row r="3">${inline("A3", "West")}<c r="B3"><v>2025</v></c>${inline("C3", "Q2")}<c r="D3"><v>2</v></c></row>` +
					"</sheetData>"
			}
		]
	})

	return { session, sheet: info.sheets[0]?.id ?? 0 }
}

async function texts(session: SheetSessionApi, sheet: number): Promise<Map<string, string>> {
	const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
	const tile = tiles[0]

	return tile === undefined ? new Map() : tileTexts(tile)
}

function text(files: Record<string, Uint8Array>, name: string): string {
	return decodeUtf8(files[name] ?? new Uint8Array(0))
}

function valid(files: Record<string, Uint8Array>, names: readonly string[]): void {
	if (oracle === null) return

	for (const name of names)
		expect([name, [...(oracle.validate([files[name] ?? new Uint8Array(0)])[0]?.keys() ?? [])]]).toEqual([name, []])
}

const EXCEL_CACHE =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" refreshedVersion="8" recordCount="5">' +
	'<cacheSource type="worksheet"><worksheetSource ref="A1:C7" sheet="Data"/></cacheSource><cacheFields count="3">' +
	'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>' +
	'<cacheField name="Product" numFmtId="0"><sharedItems count="2"><s v="A"/><s v="B"/></sharedItems></cacheField>' +
	'<cacheField name="Sales" numFmtId="0"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="3" maxValue="20"/></cacheField>' +
	"</cacheFields></pivotCacheDefinition>"

// The cache's records as Excel writes them: the Data sheet's first five, before North was added.
const EXCEL_RECORDS =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotCacheRecords xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" count="5">' +
	'<r><x v="0"/><x v="0"/><n v="10"/></r><r><x v="1"/><x v="0"/><n v="20"/></r><r><x v="0"/><x v="1"/><n v="5"/></r>' +
	'<r><x v="1"/><x/><n v="7"/></r><r><x/><x v="0"/><n v="3"/></r></pivotCacheRecords>'

// A workbook with a pivot table part as Excel writes one (`table`) over the Data sheet, with one more record than its
// cache: with the cache's records part (`records`), more rows below the data (`rows`), defined names (`names`) and another
// cache part (`cache`).
function excelPivot(
	table: string,
	options: { readonly records?: boolean | string; readonly rows?: string; readonly names?: string; readonly cache?: string } = {}
): Uint8Array {
	const fixture: Fixture = {
		sheets: [
			{
				name: "Data",
				body:
					DATA_BODY.replace("</sheetData>", "") +
					`<row r="7">${inline("A7", "North")}${inline("B7", "B")}<c r="C7"><v>1</v></c></row>${options.rows ?? ""}</sheetData>`,
				rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml")
			}
		],
		workbookTail: `${options.names === undefined ? "" : `<definedNames>${options.names}</definedNames>`}<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>`,
		parts: {
			"xl/pivotCache/pivotCacheDefinition1.xml": { text: options.cache ?? EXCEL_CACHE, type: TYPES.pivotCache },
			...(options.records !== undefined &&
				options.records !== false && {
					"xl/pivotCache/pivotCacheRecords1.xml": {
						text: options.records === true ? EXCEL_RECORDS : options.records,
						type: "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"
					},
					"xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels": {
						text: rels(relationship("rId1", "pivotCacheRecords", "pivotCacheRecords1.xml")),
						type: TYPES.relationships
					}
				}),
			"xl/pivotTables/pivotTable1.xml": { text: table, type: TYPES.pivotTable },
			"xl/pivotTables/_rels/pivotTable1.xml.rels": {
				text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
				type: TYPES.relationships
			}
		}
	}
	const built: Record<string, Uint8Array> = unzipSync(buildFixture(fixture))

	built["xl/_rels/workbook.xml.rels"] = encodeUtf8(
		text(built, "xl/_rels/workbook.xml.rels").replace(
			"</Relationships>",
			`${relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml")}</Relationships>`
		)
	)

	return zipSync(built)
}

const EXCEL_TABLE_HEAD =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"'

describe("pivot tables", () => {
	it("makes one on a new sheet before the source: cells, parts, relationships, content types, valid", async () => {
		const { session, info } = await openFixture(DATA)
		const data = info.sheets[0]?.id ?? 0
		const change = changeOf(
			await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: null, layout: BY_REGION })
		)
		const sheets = change.sheets ?? []

		expect(sheets.map(sheet => sheet.name)).toEqual(["Sheet2", "Data"])

		const pivotSheet = sheets[0]?.id ?? -1

		expect(change.selection).toMatchObject({ sheet: pivotSheet, activeRow: 2, activeCol: 0 })

		const shown = await texts(session, pivotSheet)

		expect([shown.get("2,0"), shown.get("2,1"), shown.get("3,0"), shown.get("3,1"), shown.get("5,0"), shown.get("5,1")]).toEqual([
			"Row Labels",
			"Sum of Sales",
			"East",
			"18",
			"Grand Total",
			"45"
		])

		const layout = await session.layout(pivotSheet)

		expect(layout.extensions?.pivots).toEqual([
			{
				part: "xl/pivotTables/pivotTable1.xml",
				name: "PivotTable1",
				range: { startRow: 2, startCol: 0, endRow: 5, endCol: 1 },
				area: { startRow: 2, startCol: 0, endRow: 5, endCol: 1 }
			}
		])

		const files = unzipSync(await savedBytes(session))
		const workbook = text(files, "xl/workbook.xml")
		const types = text(files, "[Content_Types].xml")
		const cache = text(files, "xl/pivotCache/pivotCacheDefinition1.xml")
		const table = text(files, "xl/pivotTables/pivotTable1.xml")

		expect(workbook).toMatch(/<pivotCaches><pivotCache cacheId="1" r:id="(rId\d+)"\/><\/pivotCaches>/)
		expect(workbook.indexOf("<pivotCaches>")).toBeGreaterThan(workbook.indexOf("</sheets>"))
		expect(types).toContain(`<Override PartName="/xl/pivotTables/pivotTable1.xml" ContentType="${TYPES.pivotTable}"/>`)
		expect(types).toContain(`<Override PartName="/xl/pivotCache/pivotCacheDefinition1.xml" ContentType="${TYPES.pivotCache}"/>`)
		expect(types).toContain('<Override PartName="/xl/pivotCache/pivotCacheRecords1.xml"')
		expect(text(files, "xl/_rels/workbook.xml.rels")).toMatch(
			/Type="[^"]*\/pivotCacheDefinition" Target="pivotCache\/pivotCacheDefinition1\.xml"/
		)
		expect(text(files, "xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels")).toMatch(
			/\/pivotCacheRecords" Target="pivotCacheRecords1\.xml"/
		)
		expect(text(files, "xl/pivotTables/_rels/pivotTable1.xml.rels")).toMatch(
			/\/pivotCacheDefinition" Target="\.\.\/pivotCache\/pivotCacheDefinition1\.xml"/
		)
		expect(text(files, "xl/worksheets/_rels/sheet2.xml.rels")).toMatch(/\/pivotTable" Target="\.\.\/pivotTables\/pivotTable1\.xml"/)
		expect(cache).toContain('refreshOnLoad="1"')
		expect(cache).toContain('<worksheetSource ref="A1:C6" sheet="Data"/>')
		expect(cache).toContain(
			'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>'
		)
		expect(cache).toContain('<cacheField name="Sales" numFmtId="0"><sharedItems/></cacheField>')
		expect(table).toContain('<location ref="A3:B6" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>')
		expect(table).toContain(
			'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>'
		)
		expect(table).toContain('<rowFields count="1"><field x="0"/></rowFields>')
		expect(table).toContain('<dataFields count="1"><dataField name="Sum of Sales" fld="2" baseField="0" baseItem="0"/></dataFields>')
		valid(files, [
			"xl/pivotCache/pivotCacheDefinition1.xml",
			"xl/pivotCache/pivotCacheRecords1.xml",
			"xl/pivotTables/pivotTable1.xml",
			"xl/workbook.xml",
			"[Content_Types].xml"
		])

		// Undone: no sheet, part or cache left.
		await session.undo()

		const undone = unzipSync(await savedBytes(session))

		expect(Object.keys(undone).filter(name => name.includes("pivot"))).toEqual([])
		expect(text(undone, "xl/workbook.xml")).not.toContain("pivotCache")
		session.close()
	})

	it("reads its own table back, lays it out again and refreshes it from changed data", async () => {
		const first = await openFixture(DATA)
		const data = first.info.sheets[0]?.id ?? 0

		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet: data,
				range: SOURCE,
				target: { sheet: data, row: 0, col: 5 },
				layout: BY_REGION
			})
		)

		const saved = await savedBytes(first.session)

		first.session.close()

		const { session, info } = await openFixture(saved)
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"

		await settle()

		expect((await session.layout(sheet)).extensions?.pivots?.map(pivot => pivot.range)).toEqual([
			{ startRow: 0, startCol: 5, endRow: 3, endCol: 6 }
		])

		const got = await session.query("pivot.get", { sheet, part })

		expect(got).toMatchObject({
			name: "PivotTable1",
			source: "Data!$A$1:$C$6",
			layout: {
				rows: [0],
				cols: [],
				filters: [],
				values: [{ field: 2, fn: "sum", name: "Sum of Sales" }],
				hidden: [],
				compact: true
			},
			rewriteRefusal: null,
			refreshRefusal: null
		})
		expect(got?.fields.map(field => [field.name, field.items.map(item => item.label)])).toEqual([
			["Region", ["East", "West"]],
			["Product", ["A", "B"]],
			["Sales", ["3", "5", "7", "10", "20"]]
		])

		// Product across, Region as a report filter showing East only: the body moves down under the filter.
		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part,
				layout: { rows: [], cols: [1], filters: [0], values: [{ field: 2, fn: "sum" }], hidden: [{ field: 0, keys: ["swest"] }] }
			})
		)

		let shown = await texts(session, sheet)

		expect([
			shown.get("0,5"),
			shown.get("0,6"),
			shown.get("2,5"),
			shown.get("2,6"),
			shown.get("3,6"),
			shown.get("3,7"),
			shown.get("4,6"),
			shown.get("4,8")
		]).toEqual(["Region", "East", "Sum of Sales", "Column Labels", "A", "B", "13", "18"])

		// The data changes; a refresh takes it in.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 2, "100"]]) }))
		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))
		shown = await texts(session, sheet)
		expect([shown.get("4,6"), shown.get("4,8")]).toEqual(["103", "108"])

		const files = unzipSync(await savedBytes(session))
		const table = text(files, part)

		expect(table).toContain(
			'<location ref="F3:I5" firstHeaderRow="1" firstDataRow="2" firstDataCol="1" rowPageCount="1" colPageCount="1"/>'
		)
		expect(table).toContain(
			'<pivotField axis="axisPage" showAll="0" multipleItemSelectionAllowed="1"><items count="3"><item x="0"/><item h="1" x="1"/><item t="default"/></items></pivotField>'
		)
		expect(table).toContain('<pageFields count="1"><pageField fld="0" hier="-1"/></pageFields>')
		valid(files, [part, "xl/pivotCache/pivotCacheDefinition1.xml"])

		// Undo twice: the layout as it was, cells and part.
		await session.undo()
		await session.undo()
		await session.undo()
		shown = await texts(session, sheet)
		expect([shown.get("0,5"), shown.get("1,5"), shown.get("2,5"), shown.get("4,5")]).toEqual(["Row Labels", "East", "West", undefined])
		expect((await session.layout(sheet)).extensions?.pivots?.[0]?.range).toEqual({ startRow: 0, startCol: 5, endRow: 3, endCol: 6 })
		session.close()
	})

	it("moves a table and grows its source with rows inserted above or inside them, refreshed where it now is", async () => {
		const { session, info } = await openFixture(DATA)
		const data = info.sheets[0]?.id ?? 0
		const change = changeOf(
			await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: null, layout: BY_REGION })
		)
		const sheet = change.sheets?.[0]?.id ?? -1
		const part = "xl/pivotTables/pivotTable1.xml"
		const body = { startRow: 2, startCol: 0, endRow: 5, endCol: 1 }

		// A row inside the source grows it; the table keeps its records until it is refreshed.
		changeOf(await session.command({ type: "axis.insert", sheet: data, axis: "rows", at: 3, count: 1 }))
		expect((await session.query("pivot.get", { sheet, part }))?.source).toBe("Data!$A$1:$C$7")
		await session.undo()
		expect((await session.query("pivot.get", { sheet, part }))?.source).toBe("Data!$A$1:$C$6")

		// Rows above the table move it whole; GETPIVOTDATA finds it where it now is.
		const sheetName = change.sheets?.[0]?.name ?? ""

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: data,
				cells: cells([[0, 7, `=GETPIVOTDATA("Sales",'${sheetName}'!$A$3,"Region","East")`]])
			})
		)
		expect((await texts(session, data)).get("0,7")).toBe("18")
		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 2 }))
		expect((await session.layout(sheet)).extensions?.pivots?.map(pivot => pivot.range)).toEqual([{ ...body, startRow: 4, endRow: 7 }])
		changeOf(
			await session.command({
				type: "cells.set",
				sheet: data,
				cells: cells([[1, 7, `=GETPIVOTDATA("Sales",'${sheetName}'!$A$8,"Region","East")`]])
			})
		)

		let shownData = await texts(session, data)

		expect([shownData.get("0,7"), shownData.get("1,7")]).toEqual(["18", "18"])
		expect(text(unzipSync(await savedBytes(session)), part)).toContain('<location ref="A5:B8"')

		// A row into it, or a deletion of part of it, is refused.
		expect(refusalOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 5, count: 1 }))).toBe("pivot")
		expect(refusalOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 7, count: 1 }))).toBe("pivot")

		// A refresh writes it where it now is.
		changeOf(await session.command({ type: "cells.set", sheet: data, cells: cells([[1, 2, "100"]]) }))
		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))

		const shown = await texts(session, sheet)

		expect([shown.get("4,0"), shown.get("5,0"), shown.get("5,1"), shown.get("2,0")]).toEqual(["Row Labels", "East", "108", undefined])

		expect((await texts(session, data)).get("0,7")).toBe("108")

		await session.undo()
		await session.undo()
		await session.undo()
		await session.undo()
		expect((await session.layout(sheet)).extensions?.pivots?.map(pivot => pivot.range)).toEqual([body])
		expect((await texts(session, sheet)).get("2,0")).toBe("Row Labels")
		shownData = await texts(session, data)
		expect([shownData.get("0,7"), shownData.get("1,7")]).toEqual(["18", undefined])
		session.close()
	})

	it("removes a table whose every row is deleted, with the cache only it reads, and puts both back on undo", async () => {
		const { session, info } = await openFixture(DATA)
		const data = info.sheets[0]?.id ?? 0
		const change = changeOf(
			await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: null, layout: BY_REGION })
		)
		const sheet = change.sheets?.[0]?.id ?? -1
		const sheetName = change.sheets?.[0]?.name ?? ""
		const body = { startRow: 2, startCol: 0, endRow: 5, endCol: 1 }
		const parts = ["xl/pivotTables/pivotTable1.xml", "xl/pivotCache/pivotCacheDefinition1.xml", "xl/pivotCache/pivotCacheRecords1.xml"]

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: data,
				cells: cells([[0, 7, `=GETPIVOTDATA("Sales",'${sheetName}'!$A$3,"Region","East")`]])
			})
		)
		expect((await texts(session, data)).get("0,7")).toBe("18")

		changeOf(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 8 }))
		expect((await session.layout(sheet)).extensions?.pivots ?? []).toEqual([])
		expect((await texts(session, data)).get("0,7")).toBe("#REF!")

		let files = unzipSync(await savedBytes(session))

		for (const name of parts) expect(files[name], name).toBeUndefined()

		expect(text(files, "xl/workbook.xml")).not.toContain("pivotCache")

		await session.undo()
		expect((await session.layout(sheet)).extensions?.pivots?.map(pivot => pivot.range)).toEqual([body])
		expect((await texts(session, data)).get("0,7")).toBe("18")
		files = unzipSync(await savedBytes(session))

		for (const name of parts) expect(files[name], name).toBeDefined()

		expect(text(files, "xl/workbook.xml")).toContain("<pivotCaches>")

		await session.redo()
		expect((await session.layout(sheet)).extensions?.pivots ?? []).toEqual([])
		await session.undo()
		expect((await session.layout(sheet)).extensions?.pivots?.map(pivot => pivot.range)).toEqual([body])
		session.close()
	})

	it("calculates GETPIVOTDATA from the table as last laid out or refreshed, and again when it changes", async () => {
		const first = await openFixture(DATA)
		const sheet = first.info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const at = (shown: Map<string, string>): (string | undefined)[] => [
			shown.get("9,7"),
			shown.get("10,7"),
			shown.get("11,7"),
			shown.get("12,7"),
			shown.get("13,7")
		]

		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet,
				range: SOURCE,
				target: { sheet, row: 0, col: 5 },
				layout: BY_REGION
			})
		)
		changeOf(
			await first.session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[9, 7, '=GETPIVOTDATA("Sum of Sales",$F$1,"Region","East")'],
					[10, 7, '=GETPIVOTDATA("Sales",G3)'],
					[11, 7, '=GETPIVOTDATA("Sales",$A$1,"Region","East")'],
					[12, 7, '=GETPIVOTDATA("Sales",$F$1,"Region","North")'],
					[13, 7, '=GETPIVOTDATA("Sales",$F$1,"Region",A3)']
				])
			})
		)
		expect(at(await texts(first.session, sheet))).toEqual(["18", "45", "#REF!", "#REF!", "27"])

		// The source changes: the table, and what GETPIVOTDATA reads of it, wait for a refresh.
		changeOf(await first.session.command({ type: "cells.set", sheet, cells: cells([[1, 2, "100"]]) }))
		expect(at(await texts(first.session, sheet))).toEqual(["18", "45", "#REF!", "#REF!", "27"])
		changeOf(await first.session.command({ type: "pivot.refresh", sheet, part }))
		expect(at(await texts(first.session, sheet))).toEqual(["108", "135", "#REF!", "#REF!", "27"])
		await first.session.undo()
		expect(at(await texts(first.session, sheet))).toEqual(["18", "45", "#REF!", "#REF!", "27"])
		await first.session.redo()
		expect(at(await texts(first.session, sheet))).toEqual(["108", "135", "#REF!", "#REF!", "27"])

		// Laid out by product instead: Region is no longer in it.
		changeOf(
			await first.session.command({
				type: "pivot.update",
				sheet,
				part,
				layout: { rows: [1], cols: [], filters: [], values: [{ field: 2, fn: "sum" }], hidden: [] }
			})
		)
		expect(at(await texts(first.session, sheet))).toEqual(["#REF!", "135", "#REF!", "#REF!", "#REF!"])

		const saved = await savedBytes(first.session)

		first.session.close()

		// Read back: the table's records come from its source as the file has it.
		const { session } = await openFixture(saved)

		await settle()
		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([[9, 7, '=GETPIVOTDATA("Sales",$F$1,"Product","A")']])
			})
		)
		expect(at(await texts(session, sheet))).toEqual(["123", "135", "#REF!", "#REF!", "#REF!"])
		session.close()
	})

	it("answers GETPIVOTDATA for each of the table's own labels, those with outer spaces too", async () => {
		const { session, info } = await openFixture(DATA)
		const sheet = info.sheets[0]?.id ?? 0
		const regions = ["East ", "West", "West ", "West", "East "]

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells(regions.map((region, index) => [index + 1, 0, region] as const))
			})
		)
		changeOf(
			await session.command({ type: "pivot.create", sheet, range: SOURCE, target: { sheet, row: 0, col: 5 }, layout: BY_REGION })
		)
		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([1, 2, 3].map(row => [row, 7, `=GETPIVOTDATA("Sales",$F$1,"Region",F${String(row + 1)})`] as const))
			})
		)

		const shown = await texts(session, sheet)

		expect([1, 2, 3].map(row => [shown.get(`${String(row)},5`), shown.get(`${String(row)},6`), shown.get(`${String(row)},7`)])).toEqual(
			[
				["East ", "13", "13"],
				["West", "27", "27"],
				["West ", "5", "5"]
			]
		)
		session.close()
	})

	it("reads a refreshed-on-load table's source for GETPIVOTDATA only while its range is as the file has it", async () => {
		const first = await openFixture({
			sheets: [
				{ name: "Data", body: DATA_BODY },
				{ name: "Other", body: "<sheetData/>" }
			]
		})
		const sheet = first.info.sheets[0]?.id ?? 0
		const other = first.info.sheets[1]?.id ?? 1

		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet,
				range: SOURCE,
				target: { sheet, row: 0, col: 5 },
				layout: BY_REGION
			})
		)
		// A source value read from the other sheet, and a volatile result beside the source, calculated again on each edit.
		changeOf(
			await first.session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[5, 2, "=Other!A1+3"],
					[19, 7, "=RAND()"]
				])
			})
		)

		const saved = await savedBytes(first.session)

		first.session.close()

		const typed = async (edit: { sheet: number; row: number; col: number } | null): Promise<string | undefined> => {
			const { session } = await openFixture(saved)

			await settle()

			// The records are read once a formula calls GETPIVOTDATA: after an edit of the source, it no longer holds them.
			if (edit !== null)
				changeOf(await session.command({ type: "cells.set", sheet: edit.sheet, cells: cells([[edit.row, edit.col, "100"]]) }))

			changeOf(
				await session.command({
					type: "cells.set",
					sheet,
					cells: cells([[9, 7, '=GETPIVOTDATA("Sum of Sales",$F$1,"Region","East")']])
				})
			)

			const shown = (await texts(session, sheet)).get("9,7")

			session.close()

			return shown
		}

		expect(await typed(null)).toBe("18")
		// Another sheet's cell no source value reads: only the volatile result beside the source is stored again.
		expect(await typed({ sheet: other, row: 0, col: 1 })).toBe("18")
		expect(await typed({ sheet, row: 1, col: 2 })).toBe("#ERROR!")
		// The cell a source value reads.
		expect(await typed({ sheet: other, row: 0, col: 0 })).toBe("#ERROR!")
	})

	it("stops reading a refreshed-on-load table's source once an edit that writes no cell changes a result in it", async () => {
		const first = await openFixture({
			sheets: [
				{ name: "Data", body: DATA_BODY },
				{ name: "Other", body: "<sheetData/>" }
			],
			workbookTail: '<definedNames><definedName name="Rate">1</definedName></definedNames>'
		})
		const sheet = first.info.sheets[0]?.id ?? 0
		const other = first.info.sheets[1]?.id ?? 1

		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet,
				range: SOURCE,
				target: { sheet, row: 0, col: 5 },
				layout: BY_REGION
			})
		)
		// Source values read through a name and through a text reference to the other sheet.
		changeOf(
			await first.session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[5, 2, "=3*Rate"],
					[3, 2, '=INDIRECT("Other!A1")+5']
				])
			})
		)

		const saved = await savedBytes(first.session)

		first.session.close()

		const typed = async (edit: Parameters<SheetSessionApi["command"]>[0] | null): Promise<string | undefined> => {
			const { session } = await openFixture(saved)

			await settle()

			if (edit !== null) changeOf(await session.command(edit))

			changeOf(
				await session.command({
					type: "cells.set",
					sheet,
					cells: cells([[9, 7, '=GETPIVOTDATA("Sum of Sales",$F$1,"Region","East")']])
				})
			)

			const shown = (await texts(session, sheet)).get("9,7")

			session.close()

			return shown
		}

		expect(await typed(null)).toBe("18")
		expect(
			await typed({ type: "names.define", name: "Rate", scope: null, formula: "100", replaces: { name: "Rate", scope: null } })
		).toBe("#ERROR!")
		expect(await typed({ type: "sheet.rename", sheet: other, name: "Else" })).toBe("#ERROR!")
	})

	it("stops reading a refreshed-on-load table's source table once an edit reshapes it", async () => {
		const first = await openFixture(DATA)
		const sheet = first.info.sheets[0]?.id ?? 0

		changeOf(await first.session.command({ type: "table.create", sheet, range: SOURCE, header: true }))
		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet,
				range: SOURCE,
				target: { sheet, row: 0, col: 5 },
				layout: BY_REGION
			})
		)

		const files: Record<string, Uint8Array> = unzipSync(await savedBytes(first.session))

		first.session.close()

		// The cache reads the table by name.
		const tableName = /<table [^>]*\bname="([^"]+)"/.exec(text(files, "xl/tables/table1.xml"))?.[1] ?? ""
		const cacheName = Object.keys(files).find(name => /^xl\/pivotCache\/pivotCacheDefinition\d+\.xml$/.test(name)) ?? ""

		expect(tableName).not.toBe("")
		files[cacheName] = encodeUtf8(text(files, cacheName).replace(/<worksheetSource [^>]*\/>/, `<worksheetSource name="${tableName}"/>`))
		expect(text(files, cacheName)).toContain(`<worksheetSource name="${tableName}"/>`)

		const saved = zipSync(files)
		const typed = async (resized: boolean): Promise<string | undefined> => {
			const { session } = await openFixture(saved)

			await settle()

			// The last row out of the table: no cell written, no result changed.
			if (resized)
				changeOf(
					await session.command({
						type: "table.resize",
						sheet,
						row: 1,
						col: 0,
						range: { ...SOURCE, endRow: SOURCE.endRow - 1 }
					})
				)

			changeOf(
				await session.command({
					type: "cells.set",
					sheet,
					cells: cells([[9, 7, '=GETPIVOTDATA("Sum of Sales",$F$1,"Region","East")']])
				})
			)

			const shown = (await texts(session, sheet)).get("9,7")

			session.close()

			return shown
		}

		expect(await typed(false)).toBe("18")
		expect(await typed(true)).toBe("#ERROR!")
	})

	it("calculates GETPIVOTDATA of a table Excel wrote from its cache's records, not from its source, until it is refreshed", async () => {
		const stored = (formula: string, row: number, value: string): string =>
			`<row r="${String(row)}"><c r="H${String(row)}"><f>${formula}</f><v>${value}</v></c></row>`
		const { session, info } = await openFixture(
			excelPivot(excelTable({}), {
				records: true,
				rows: stored("GETPIVOTDATA(&quot;Total&quot;,$E$1)", 9, "45") + stored("total", 10, "45"),
				names: '<definedName name="pt">Data!$E$1</definedName><definedName name="total">GETPIVOTDATA("Total",Data!$E$1)</definedName>'
			})
		)
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const at = async (): Promise<(string | undefined)[]> => {
			const shown = await texts(session, sheet)

			return [8, 9, 10, 11, 12, 13].map(row => shown.get(`${String(row)},7`))
		}
		const typed = [
			[10, 7, '=GETPIVOTDATA("Total",$E$1,"Region","East")'],
			[11, 7, '=GETPIVOTDATA("Total",$E$1,"Region","North")'],
			[12, 7, '=GETPIVOTDATA("Total",pt)'],
			[13, 7, '=GETPIVOTDATA("Total",$E$1,"Region","West")']
		] as const

		// The cache holds five records (North came after): the table's 45, where the source sums to 46. A call through
		// a defined name keeps the file's result.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells(typed.slice(0, 3)) }))
		expect(await at()).toEqual(["45", "45", "18", "#REF!", "45", undefined])

		// The source changes: GETPIVOTDATA still reads the cache.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 2, "100"], ...typed.slice(3)]) }))
		expect(await at()).toEqual(["45", "45", "18", "#REF!", "45", "27"])

		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))
		expect(await at()).toEqual(["136", "45", "108", "1", "136", "27"])
		await session.undo()
		expect(await at()).toEqual(["45", "45", "18", "#REF!", "45", "27"])
		session.close()
	})

	it("keeps GETPIVOTDATA's stored result for a table whose records it cannot read", async () => {
		const rows =
			'<row r="9"><c r="H9"><f>GETPIVOTDATA("Total",$E$1,"Region",K9)</f><v>42</v></c>' +
			`<c r="I9"><f>GETPIVOTDATA("Total",$A$1,"Region",K9)</f><v>7</v></c>${inline("K9", "East")}</row>`
		const shownAfterEdit = async (bytes: Uint8Array): Promise<(string | undefined)[]> => {
			const { session, info } = await openFixture(bytes)
			const sheet = info.sheets[0]?.id ?? 0

			// What they read changes: each is calculated again.
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[8, 10, "West"]]) }))

			const shown = await texts(session, sheet)

			session.close()

			return [shown.get("8,7"), shown.get("8,8")]
		}

		// A cache without its records: its table's result is kept; a cell no table covers is #REF!.
		expect(await shownAfterEdit(excelPivot(excelTable({}), { rows }))).toEqual(["42", "#REF!"])

		// Records naming an item past the cache's: none read, the result kept.
		expect(
			await shownAfterEdit(excelPivot(excelTable({}), { rows, records: EXCEL_RECORDS.replace('<x v="1"/><x/>', '<x v="2"/><x/>') }))
		).toEqual(["42", "#REF!"])

		// A table part that cannot be read may cover any cell of its sheet: every result there is kept.
		expect(await shownAfterEdit(excelPivot(`${EXCEL_TABLE_HEAD} name="P" cacheId="7"/>`, { rows }))).toEqual(["42", "7"])
	})

	it("keeps GETPIVOTDATA's stored result in an OpenDocument file", async () => {
		const row = (cells: string): string => `<table:table-row>${cells}</table:table-row>`
		const bytes = odsBytes({
			body: odsTable(
				"One",
				row(
					'<table:table-cell office:value-type="string"><text:p>Region</text:p></table:table-cell><table:table-cell office:value-type="string"><text:p>East</text:p></table:table-cell>'
				) +
					row(
						'<table:table-cell table:formula="of:=GETPIVOTDATA(&quot;Sales&quot;;[.A1];&quot;Region&quot;;[.B1])" office:value-type="float" office:value="42"><text:p>42</text:p></table:table-cell>'
					)
			)
		})
		const { session, info } = await openFixture(bytes, { kind: "ods" })
		const sheet = info.sheets[0]?.id ?? 0

		// What it reads changes: it is calculated again, and keeps its result.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 1, "West"]]) }))
		expect((await texts(session, sheet)).get("1,0")).toBe("42")
		session.close()
	})

	it("refuses to cover cells that hold something, and a source column without a name", async () => {
		const { session, info } = await openFixture(DATA)
		const data = info.sheets[0]?.id ?? 0

		expect(
			refusalOf(
				await session.command({
					type: "pivot.create",
					sheet: data,
					range: SOURCE,
					target: { sheet: data, row: 3, col: 1 },
					layout: BY_REGION
				})
			)
		).toBe("pivotOverlap")
		changeOf(await session.command({ type: "cells.set", sheet: data, cells: cells([[0, 1, ""]]) }))
		expect(refusalOf(await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: null }))).toBe("pivotSource")
		session.close()
	})

	it("covers the captions over fewer columns than they are: filtered to no record and back, beside a user's cell", async () => {
		const { session, sheet } = await quarters()
		const update = (layout: SheetPivotLayout) => session.command({ type: "pivot.update", sheet, part: PIVOT_PART, layout })

		changeOf(
			await session.command({ type: "pivot.create", sheet, range: QUARTERS, target: { sheet, row: 0, col: 5 }, layout: CROSSED })
		)
		changeOf(await update(NO_RECORD))
		expect((await session.layout(sheet)).extensions?.pivots?.[0]?.range).toEqual({ startRow: 0, startCol: 5, endRow: 3, endCol: 7 })
		expect((await texts(session, sheet)).get("0,7")).toBe("Quarter")
		changeOf(await update(CROSSED))

		// Narrow again, with a cell of the user's where a wider table's caption would go.
		changeOf(await update({ ...CROSSED, cols: [] }))
		expect((await texts(session, sheet)).get("0,7")).toBeUndefined()
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 7, "MINE"]]) }))
		expect(refusalOf(await update(NO_RECORD))).toBe("pivotOverlap")
		expect((await texts(session, sheet)).get("0,7")).toBe("MINE")
		session.close()
	})

	it("takes back the captions a narrower stored location left beside the table, and only those", async () => {
		const first = await quarters()

		changeOf(
			await first.session.command({
				type: "pivot.create",
				sheet: first.sheet,
				range: QUARTERS,
				target: { sheet: first.sheet, row: 0, col: 5 },
				layout: NO_RECORD
			})
		)

		// The location as wide as the columns only, the last caption outside it.
		const files: Record<string, Uint8Array> = unzipSync(await savedBytes(first.session))

		first.session.close()
		expect(text(files, PIVOT_PART)).toContain('ref="F1:H4"')
		files[PIVOT_PART] = encodeUtf8(text(files, PIVOT_PART).replace('ref="F1:H4"', 'ref="F1:G4"'))

		const stored = zipSync(files)
		const reopened = async () => {
			const { session, info } = await openFixture(stored)
			const sheet = info.sheets[0]?.id ?? 0

			await settle()

			return {
				session,
				sheet,
				update: (layout: SheetPivotLayout) => session.command({ type: "pivot.update", sheet, part: PIVOT_PART, layout })
			}
		}
		const wide = await reopened()

		changeOf(await wide.session.command({ type: "pivot.refresh", sheet: wide.sheet, part: PIVOT_PART }))
		await wide.session.undo()
		changeOf(await wide.update(CROSSED))
		wide.session.close()

		// A layout without the caption clears it; undone, it is back.
		const narrow = await reopened()

		changeOf(await narrow.update({ ...CROSSED, cols: [] }))
		expect((await texts(narrow.session, narrow.sheet)).get("0,7")).toBeUndefined()
		await narrow.session.undo()
		expect((await texts(narrow.session, narrow.sheet)).get("0,7")).toBe("Quarter")
		narrow.session.close()

		// Another text there is the user's.
		const mine = await reopened()

		changeOf(await mine.session.command({ type: "cells.set", sheet: mine.sheet, cells: cells([[0, 7, "MINE"]]) }))
		expect(refusalOf(await mine.update(CROSSED))).toBe("pivotOverlap")
		changeOf(await mine.update({ ...CROSSED, cols: [] }))
		expect((await texts(mine.session, mine.sheet)).get("0,7")).toBe("MINE")
		mine.session.close()
	})

	it("knows a caption beside a narrower stored location when the source's header changed case since", async () => {
		const { session, sheet } = await quarters()

		changeOf(
			await session.command({ type: "pivot.create", sheet, range: QUARTERS, target: { sheet, row: 0, col: 5 }, layout: NO_RECORD })
		)
		// A refresh writes the header as it is now; the table's cache keeps the name it was made with.
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 2, "QUARTER"]]) }))
		changeOf(await session.command({ type: "pivot.refresh", sheet, part: PIVOT_PART }))
		expect((await texts(session, sheet)).get("0,7")).toBe("QUARTER")

		const files: Record<string, Uint8Array> = unzipSync(await savedBytes(session))

		session.close()
		expect(text(files, PIVOT_PART)).toContain('ref="F1:H4"')
		files[PIVOT_PART] = encodeUtf8(text(files, PIVOT_PART).replace('ref="F1:H4"', 'ref="F1:G4"'))

		const reopened = await openFixture(zipSync(files))
		const first = reopened.info.sheets[0]?.id ?? 0

		await settle()
		changeOf(await reopened.session.command({ type: "pivot.update", sheet: first, part: PIVOT_PART, layout: CROSSED }))
		reopened.session.close()
	})

	it("labels a new table in the app's language, written as its own captions and kept when it is laid out again", async () => {
		const { session, info } = await openFixture(DATA, { settings: { sheetText: GERMAN } })
		const sheet = info.sheets[0]?.id ?? 0
		const crossed = { ...BY_REGION, cols: [1] }

		changeOf(await session.command({ type: "pivot.create", sheet, range: SOURCE, target: { sheet, row: 0, col: 5 }, layout: crossed }))

		let shown = await texts(session, sheet)

		expect([shown.get("0,5"), shown.get("0,6"), shown.get("1,5"), shown.get("1,8"), shown.get("4,5")]).toEqual([
			"Summe von Sales",
			"Spaltenbeschriftungen",
			"Zeilenbeschriftungen",
			"Gesamtergebnis",
			"Gesamtergebnis"
		])

		// A value added later, and the values' caption of the tabular form.
		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part: PIVOT_PART,
				layout: {
					...crossed,
					values: [
						{ field: 2, fn: "sum", name: "Summe von Sales" },
						{ field: 2, fn: "count" }
					],
					compact: false
				}
			})
		)
		shown = await texts(session, sheet)
		expect([shown.get("0,7"), shown.get("2,7"), shown.get("5,5")]).toEqual(["Werte", "Anzahl von Sales", "Gesamtergebnis"])

		const files = unzipSync(await savedBytes(session))
		const written = text(files, PIVOT_PART)

		for (const caption of [
			'dataCaption="Werte"',
			'grandTotalCaption="Gesamtergebnis"',
			'rowHeaderCaption="Zeilenbeschriftungen"',
			'colHeaderCaption="Spaltenbeschriftungen"'
		])
			expect(written.split(caption)).toHaveLength(2)

		valid(files, [PIVOT_PART])
		session.close()

		// Opened by an app in English, it keeps them.
		const again = await openFixture(zipSync(files))

		await settle()
		changeOf(await again.session.command({ type: "pivot.update", sheet, part: PIVOT_PART, layout: { ...BY_REGION, compact: true } }))
		shown = await texts(again.session, sheet)
		expect([shown.get("0,5"), shown.get("0,6"), shown.get("3,5")]).toEqual(["Zeilenbeschriftungen", "Sum of Sales", "Gesamtergebnis"])
		again.session.close()
	})

	it("writes no captions where the app's are the ones a table shows without", async () => {
		const { session, info } = await openFixture(DATA, { settings: { sheetText: { pivot: PIVOT_TEXT_EN, tableTotal: "Total" } } })
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(
			await session.command({ type: "pivot.create", sheet, range: SOURCE, target: { sheet, row: 0, col: 5 }, layout: BY_REGION })
		)

		const written = text(unzipSync(await savedBytes(session)), PIVOT_PART)

		expect(written).toContain('dataCaption="Values"')
		expect(written).not.toMatch(/grandTotalCaption|HeaderCaption/)
		session.close()
	})

	it("refreshes a table Excel wrote: its location and cells again, everything else kept, its cache refreshed on load", async () => {
		const table =
			'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotTableDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" name="Sales by region" cacheId="7" dataCaption="Values" updatedVersion="8">' +
			'<location ref="E1:F3" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="3">' +
			'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item h="1" x="1"/><item t="default"/></items></pivotField>' +
			'<pivotField showAll="0"/><pivotField dataField="1" showAll="0"/></pivotFields>' +
			'<rowFields count="1"><field x="0"/></rowFields><rowItems count="2"><i><x/></i><i t="grand"><x/></i></rowItems><colItems count="1"><i/></colItems>' +
			'<dataFields count="1"><dataField name="Total sales" fld="2" baseField="0" baseItem="0" numFmtId="3"/></dataFields>' +
			'<formats count="1"><format><pivotArea type="all" dataOnly="1" outline="0" fieldPosition="0"/></format></formats>' +
			'<pivotTableStyleInfo name="PivotStyleMedium2" showRowHeaders="1" showColHeaders="1" showRowStripes="0" showColStripes="0" showLastColumn="1"/></pivotTableDefinition>'
		const { session, info } = await openFixture(excelPivot(table))
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const got = await session.query("pivot.get", { sheet, part })

		// West, and North, which the source gained since: the filter keeps the items shown.
		expect(got?.layout.hidden).toEqual([{ field: 0, keys: ["swest", "snorth"] }])
		expect(got?.rewriteRefusal).toEqual({ reason: "pivotUnsupported", detail: "formats" })
		expect(got?.refreshRefusal).toBeNull()
		expect(refusalOf(await session.command({ type: "pivot.update", sheet, part, layout: BY_REGION }))).toBe("pivotUnsupported")

		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))

		const shown = await texts(session, sheet)

		// West stays filtered out, and the new North item with it.
		expect([
			shown.get("0,4"),
			shown.get("0,5"),
			shown.get("1,4"),
			shown.get("1,5"),
			shown.get("2,4"),
			shown.get("2,5"),
			shown.get("3,4")
		]).toEqual(["Row Labels", "Total sales", "East", "18", "Grand Total", "18", undefined])

		const files = unzipSync(await savedBytes(session))
		const written = text(files, part)

		expect(written).toContain('<location ref="E1:F3" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>')
		expect(written).not.toContain("rowItems")
		expect(written).toContain('<formats count="1">')
		expect(written).toContain('name="PivotStyleMedium2"')
		expect(text(files, "xl/pivotCache/pivotCacheDefinition1.xml")).toMatch(/^[^>]*>\s*<pivotCacheDefinition refreshOnLoad="1" xmlns=/)
		session.close()
	})

	it("hides the items a filtered field's source gained until they are chosen, unless the field shows new items", async () => {
		const part = "xl/pivotTables/pivotTable1.xml"
		const items = '<item x="0"/><item h="1" x="1"/>'
		const labels = async (session: SheetSessionApi, sheet: number): Promise<(string | undefined)[]> => {
			const shown = await texts(session, sheet)

			return [1, 2, 3, 4].map(row => shown.get(`${String(row)},4`))
		}
		const filtered = await openFixture(excelPivot(excelTable({ items })))
		const sheet = filtered.info.sheets[0]?.id ?? 0

		changeOf(await filtered.session.command({ type: "pivot.refresh", sheet, part }))
		expect(await labels(filtered.session, sheet)).toEqual(["East", "Grand Total", undefined, undefined])

		const got = await filtered.session.query("pivot.get", { sheet, part })

		if (got === null) throw new Error("no pivot table")

		expect(got.layout.hidden).toEqual([{ field: 0, keys: ["swest", "snorth"] }])

		// Laid out as the field list has it, then with North chosen: known to the cache since, it stays as chosen.
		changeOf(await filtered.session.command({ type: "pivot.update", sheet, part, layout: got.layout }))
		expect(await labels(filtered.session, sheet)).toEqual(["East", "Grand Total", undefined, undefined])
		changeOf(
			await filtered.session.command({
				type: "pivot.update",
				sheet,
				part,
				layout: { ...got.layout, hidden: [{ field: 0, keys: ["swest"] }] }
			})
		)
		expect(await labels(filtered.session, sheet)).toEqual(["East", "North", "Grand Total", undefined])
		changeOf(await filtered.session.command({ type: "pivot.refresh", sheet, part }))
		expect(await labels(filtered.session, sheet)).toEqual(["East", "North", "Grand Total", undefined])
		filtered.session.close()

		for (const options of [{ items, region: ' axis="axisRow" showAll="0" includeNewItemsInFilter="1"' }, {}]) {
			const { session } = await openFixture(excelPivot(excelTable(options)))

			changeOf(await session.command({ type: "pivot.refresh", sheet, part }))
			expect(await labels(session, sheet)).toContain("North")
			session.close()
		}
	})

	it("answers GETPIVOTDATA of a refreshed table as its cells show it, also saved and opened again", async () => {
		const part = "xl/pivotTables/pivotTable1.xml"
		const { session, info } = await openFixture(excelPivot(excelTable({ items: '<item x="0"/><item h="1" x="1"/>' })))
		const sheet = info.sheets[0]?.id ?? 0

		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))

		const saved = await savedBytes(session)
		const answers = async (from: SheetSessionApi): Promise<(string | undefined)[]> => {
			const value = (await texts(from, sheet)).get("1,5")

			changeOf(
				await from.command({
					type: "cells.set",
					sheet,
					cells: cells([
						[10, 7, '=GETPIVOTDATA("Total",$E$1)'],
						[11, 7, '=GETPIVOTDATA("Total",$E$1,"Region","North")']
					])
				})
			)

			const shown = await texts(from, sheet)

			return [value, shown.get("10,7"), shown.get("11,7")]
		}

		expect(await answers(session)).toEqual(["18", "18", "#REF!"])
		session.close()

		const { session: again } = await openFixture(saved)

		expect(await answers(again)).toEqual(["18", "18", "#REF!"])
		again.close()
	})

	it("still shows a date-time its cache holds to the second only, beside hidden ones", async () => {
		const part = "xl/pivotTables/pivotTable1.xml"
		const table = excelTable({ items: '<item x="0"/><item h="1" x="1"/>' })
		const cache = EXCEL_CACHE.replace('<s v="East"/><s v="West"/>', '<d v="2020-01-15T12:00:01"/><d v="2020-01-16T00:00:00"/>')
		const { session, info } = await openFixture(excelPivot(table, { cache }))
		const sheet = info.sheets[0]?.id ?? 0
		const serials = ["43845.50001", "43846", "43845.50001", "43846", "43845.50001", "43847"]

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells(serials.map((serial, index) => [index + 1, 0, serial] as const))
			})
		)
		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))

		const shown = await texts(session, sheet)

		expect([shown.get("1,5"), shown.get("2,4"), shown.get("2,5")]).toEqual(["18", "Grand Total", "18"])
		session.close()
	})

	it("checks an empty table's placeholder as any table's area, and keeps what was typed there", async () => {
		const { session, info } = await openFixture(DATA)
		const data = info.sheets[0]?.id ?? 0
		const before = text(unzipSync(await savedBytes(session)), "xl/styles.xml")

		changeOf(
			await session.command({
				type: "cells.set",
				sheet: data,
				cells: cells([
					[0, 4, "KEEP"],
					[1, 4, "KEEP2"]
				])
			})
		)
		expect(
			refusalOf(await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: { sheet: data, row: 0, col: 4 } }))
		).toBe("pivotOverlap")
		// A refused table adds no styles.
		expect(
			refusalOf(
				await session.command({
					type: "pivot.create",
					sheet: data,
					range: SOURCE,
					target: { sheet: data, row: 0, col: 4 },
					layout: BY_REGION
				})
			)
		).toBe("pivotOverlap")
		expect(text(unzipSync(await savedBytes(session)), "xl/styles.xml")).toBe(before)

		changeOf(await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: { sheet: data, row: 0, col: 6 } }))
		// Another empty table over the first one's placeholder.
		expect(
			refusalOf(await session.command({ type: "pivot.create", sheet: data, range: SOURCE, target: { sheet: data, row: 5, col: 7 } }))
		).toBe("pivotOverlap")

		const part = "xl/pivotTables/pivotTable1.xml"

		changeOf(await session.command({ type: "cells.set", sheet: data, cells: cells([[2, 6, "MINE"]]) }))
		expect(refusalOf(await session.command({ type: "pivot.update", sheet: data, part, layout: BY_REGION }))).toBe("pivotOverlap")
		expect((await texts(session, data)).get("2,6")).toBe("MINE")

		changeOf(await session.command({ type: "cells.set", sheet: data, cells: cells([[2, 6, ""]]) }))
		changeOf(await session.command({ type: "pivot.update", sheet: data, part, layout: BY_REGION }))

		const shown = await texts(session, data)

		expect([shown.get("0,4"), shown.get("1,4"), shown.get("0,6"), shown.get("1,6")]).toEqual(["KEEP", "KEEP2", "Row Labels", "East"])
		session.close()
	})

	it("refuses a table with more column items than a sheet has columns", async () => {
		const records = 16_500
		let body = `<sheetData><row r="1">${inline("A1", "Id")}${inline("B1", "Value")}</row>`

		for (let r = 2; r <= records + 1; r++)
			body += `<row r="${String(r)}"><c r="A${String(r)}"><v>${String(r)}</v></c><c r="B${String(r)}"><v>1</v></c></row>`

		const { session, info } = await openFixture({ sheets: [{ name: "Data", body: `${body}</sheetData>` }] })
		const data = info.sheets[0]?.id ?? 0
		const range = { startRow: 0, startCol: 0, endRow: records, endCol: 1 }

		expect(
			refusalOf(
				await session.command({
					type: "pivot.create",
					sheet: data,
					range,
					target: null,
					layout: { rows: [], cols: [0], filters: [], values: [{ field: 1, fn: "sum" }], hidden: [] }
				})
			)
		).toBe("tooLarge")
		session.close()
	})

	it("refreshes and lays out again a table with its own captions and settings, keeping them", async () => {
		const table = excelTable({
			root: ' grandTotalCaption="All" rowHeaderCaption="Regions" useAutoFormatting="1" itemPrintTitles="1" indent="0" outline="1" outlineData="1" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="xr" xmlns:xr="http://schemas.microsoft.com/office/spreadsheetml/2014/revision" xr:uid="{6F1E5B1A-0000-4000-8000-000000000001}"',
			region: ' name="Area" axis="axisRow" showAll="0"'
		})
		const { session, info } = await openFixture(excelPivot(table))
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const got = await session.query("pivot.get", { sheet, part })

		expect([got?.rewriteRefusal, got?.refreshRefusal]).toEqual([null, null])

		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))

		let shown = await texts(session, sheet)

		expect([shown.get("0,4"), shown.get("4,4"), shown.get("4,5")]).toEqual(["Regions", "All", "46"])

		changeOf(await session.command({ type: "pivot.update", sheet, part, layout: BY_REGION }))

		const files = unzipSync(await savedBytes(session))
		const written = text(files, part)

		valid(files, [part])

		for (const kept of [
			'grandTotalCaption="All"',
			'rowHeaderCaption="Regions"',
			'mc:Ignorable="xr"',
			'xr:uid="{6F1E5B1A-0000-4000-8000-000000000001}"',
			'<pivotField name="Area" axis="axisRow"',
			'<dataField name="Sum of Sales" fld="2"'
		])
			expect(written).toContain(kept)

		expect(written).toMatch(/<pivotTableDefinition [^>]*outline="1" outlineData="1"/)
		expect(written.match(/useAutoFormatting=/g)?.length).toBe(1)

		// Tabular form: the field's own name heads its column.
		changeOf(await session.command({ type: "pivot.update", sheet, part, layout: { ...BY_REGION, compact: false } }))
		shown = await texts(session, sheet)
		expect([shown.get("0,4"), shown.get("4,4")]).toEqual(["Area", "All"])
		expect(text(unzipSync(await savedBytes(session)), part)).toMatch(/<pivotTableDefinition [^>]*compact="0" compactData="0"/)
		session.close()
	})

	it("keeps a report filter set to one item on that item when the source gains another", async () => {
		const table =
			`${EXCEL_TABLE_HEAD} name="P" cacheId="7" dataCaption="Values">` +
			'<location ref="E3:F6" firstHeaderRow="1" firstDataRow="1" firstDataCol="1" rowPageCount="1" colPageCount="1"/><pivotFields count="3">' +
			'<pivotField axis="axisPage" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
			'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
			'<pivotField dataField="1" showAll="0"/></pivotFields>' +
			'<rowFields count="1"><field x="1"/></rowFields>' +
			'<pageFields count="1"><pageField fld="0" item="0" hier="-1"/></pageFields>' +
			'<dataFields count="1"><dataField name="Total" fld="2" baseField="0" baseItem="0"/></dataFields>' +
			"</pivotTableDefinition>"
		const { session, info } = await openFixture(excelPivot(table))
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const got = await session.query("pivot.get", { sheet, part })

		expect([got?.refreshRefusal, got?.rewriteRefusal]).toEqual([null, null])

		// East only: the North record the source gained stays out (B is 5, not 6).
		const eastOnly = (shown: Map<string, string>): (string | undefined)[] =>
			[
				[0, 4],
				[0, 5],
				[3, 4],
				[3, 5],
				[4, 4],
				[4, 5],
				[5, 5]
			].map(([row, col]) => shown.get(`${String(row)},${String(col)}`))
		const expected = ["Region", "East", "A", "13", "B", "5", "18"]

		changeOf(await session.command({ type: "pivot.refresh", sheet, part }))
		expect(eastOnly(await texts(session, sheet))).toEqual(expected)

		// Laid out again with the filter as it was: still East only, written as one chosen item.
		if (got === null || got === undefined) throw new Error("no pivot table")

		changeOf(await session.command({ type: "pivot.update", sheet, part, layout: got.layout }))
		expect(eastOnly(await texts(session, sheet))).toEqual(expected)

		const files = unzipSync(await savedBytes(session))
		const written = text(files, part)

		valid(files, [part])
		expect(written).toContain('<pageField fld="0" item="0" hier="-1"/>')
		expect(written).not.toContain("multipleItemSelectionAllowed")
		expect(written).not.toContain('h="1"')
		session.close()
	})

	// A table with Region as a report filter set to `item` (0 East, 1 West) and Product on rows, over the Data sheet.
	const ONE_ITEM_FILTER = (item: number, dataFields = '<dataField name="Total" fld="2" baseField="0" baseItem="0"/>'): string =>
		`${EXCEL_TABLE_HEAD} name="P" cacheId="7" dataCaption="Values">` +
		'<location ref="E3:F6" firstHeaderRow="1" firstDataRow="1" firstDataCol="1" rowPageCount="1" colPageCount="1"/><pivotFields count="3">' +
		'<pivotField axis="axisPage" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
		'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
		'<pivotField dataField="1" showAll="0"/></pivotFields>' +
		'<rowFields count="1"><field x="1"/></rowFields>' +
		`<pageFields count="1"><pageField fld="0" item="${String(item)}" hier="-1"/></pageFields>` +
		`<dataFields count="${String((dataFields.match(/<dataField /g) ?? []).length)}">${dataFields}</dataFields>` +
		"</pivotTableDefinition>"
	const PART = "xl/pivotTables/pivotTable1.xml"

	async function openOneItemFilter(
		table: string,
		cache?: string
	): Promise<{ session: SheetSessionApi; sheet: number; layout: SheetPivotLayout }> {
		const { session, info } = await openFixture(excelPivot(table, cache === undefined ? {} : { cache }))
		const sheet = info.sheets[0]?.id ?? 0
		const got = await session.query("pivot.get", { sheet, part: PART })

		if (got === null || got === undefined) throw new Error("no pivot table")

		expect([got.refreshRefusal, got.rewriteRefusal]).toEqual([null, null])

		return { session, sheet, layout: got.layout }
	}

	it("lists the items a report filter's field gained as hidden with its other ones, and shows them once chosen", async () => {
		const { session, sheet, layout } = await openOneItemFilter(ONE_ITEM_FILTER(0))
		const hidden = async (): Promise<(readonly string[])[] | undefined> =>
			(await session.query("pivot.get", { sheet, part: PART }))?.layout.hidden.map(({ keys }) => [...keys].sort())
		const others = ["snorth", "swest"]

		expect(layout.hidden.map(({ keys }) => [...keys].sort())).toEqual([others])
		changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))
		expect(await hidden()).toEqual([others])

		// The list sent back as it is keeps the one item, also over a source typed.
		for (const source of [undefined, "Data!A1:C6"]) {
			changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout, ...(source !== undefined && { source }) }))
			expect((await texts(session, sheet)).get("0,5")).toBe("East")
			expect(text(unzipSync(await savedBytes(session)), PART)).toMatch(/<pageField fld="0" item="\d" hier="-1"\/>/)

			if (source === undefined) await session.undo()
		}

		await session.undo()
		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part: PART,
				layout: { ...layout, hidden: [{ field: 0, keys: ["swest"] }] }
			})
		)
		expect((await texts(session, sheet)).get("0,5")).toBe("(Multiple Items)")
		expect(await hidden()).toEqual([["swest"]])
		session.close()
	})

	it("answers GETPIVOTDATA of a refreshed report filter's one item, also saved and opened again", async () => {
		const made = await openOneItemFilter(ONE_ITEM_FILTER(0))

		changeOf(await made.session.command({ type: "pivot.refresh", sheet: made.sheet, part: PART }))

		const { session, info } = await openFixture(await savedBytes(made.session))
		const sheet = info.sheets[0]?.id ?? 0

		made.session.close()
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[10, 7, '=GETPIVOTDATA("Total",$E$3)']]) }))

		const shown = await texts(session, sheet)

		expect([shown.get("5,5"), shown.get("10,7")]).toEqual(["18", "18"])
		session.close()
	})

	it("shows all of a report filter whose one item the source lost, and writes no item chosen or hidden", async () => {
		const { session, sheet } = await openOneItemFilter(ONE_ITEM_FILTER(1))

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[2, 0, "South"],
					[4, 0, "South"]
				])
			})
		)

		// As the field list now has it.
		const layout = (await session.query("pivot.get", { sheet, part: PART }))?.layout

		if (layout === undefined) throw new Error("no pivot table")

		changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout }))

		const shown = await texts(session, sheet)

		expect([shown.get("0,4"), shown.get("0,5")]).toEqual(["Region", "(All)"])

		const written = text(unzipSync(await savedBytes(session)), PART)

		expect(written).toContain('<pageField fld="0" hier="-1"/>')
		expect(written).not.toContain('h="1"')
		expect(written).not.toContain("multipleItemSelectionAllowed")
		session.close()
	})

	it("keeps a report filter on its one item when its field has no other item, its caption that item", async () => {
		const { session, sheet, layout } = await openOneItemFilter(ONE_ITEM_FILTER(0))

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[2, 0, "East"],
					[4, 0, "East"],
					[6, 0, "East"]
				])
			})
		)
		changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout }))

		const shown = await texts(session, sheet)

		expect([shown.get("0,4"), shown.get("0,5")]).toEqual(["Region", "East"])

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([[9, 7, '=GETPIVOTDATA("Total",$E$3,"Region","East")']])
			})
		)
		expect((await texts(session, sheet)).get("9,7")).toBe("46")

		const written = text(unzipSync(await savedBytes(session)), PART)

		expect(written).toContain('<pageField fld="0" item="0" hier="-1"/>')
		expect(written).not.toContain('h="1"')
		expect(written).not.toContain("multipleItemSelectionAllowed")
		session.close()
	})

	it("drops a report filter's one chosen item when other items are hidden instead", async () => {
		const { session, sheet, layout } = await openOneItemFilter(ONE_ITEM_FILTER(0))

		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part: PART,
				layout: { ...layout, hidden: [{ field: 0, keys: ["seast", "snorth"] }] }
			})
		)

		const shown = await texts(session, sheet)

		expect([shown.get("0,4"), shown.get("0,5")]).toEqual(["Region", "West"])

		const written = text(unzipSync(await savedBytes(session)), PART)

		expect(written).toContain('<pageField fld="0" hier="-1"/>')
		expect(written).toContain('multipleItemSelectionAllowed="1"')
		expect(written.match(/h="1"/g)?.length).toBe(2)
		session.close()
	})

	it("carries a report filter's one item and data field formats to another source by name, a cache name's spaces aside", async () => {
		// Excel keeps a header's spaces in its cache's field names.
		const { session, sheet, layout } = await openOneItemFilter(
			ONE_ITEM_FILTER(1, '<dataField name="Total" fld="2" baseField="0" baseItem="0" numFmtId="3"/>'),
			EXCEL_CACHE.replace('name="Region"', 'name="Region "').replace('name="Sales"', 'name=" Sales"')
		)

		changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout, source: "Data!A1:C7" }))

		const shown = await texts(session, sheet)

		expect([shown.get("0,4"), shown.get("0,5"), shown.get("5,5")]).toEqual(["Region", "West", "27"])

		const written = text(unzipSync(await savedBytes(session)), PART)

		expect(written).toContain('<pageField fld="0" item="2" hier="-1"/>')
		expect(written).toContain('<dataField name="Total" fld="2" baseField="0" baseItem="0" numFmtId="3"/>')
		expect(written).not.toContain('h="1"')
		session.close()
	})

	it("keeps each data field's number format when the file names a field it does not have", async () => {
		const { session, sheet, layout } = await openOneItemFilter(
			ONE_ITEM_FILTER(
				0,
				'<dataField name="Lost" fld="9" baseField="0" baseItem="0" numFmtId="4"/>' +
					'<dataField name="Total" fld="2" baseField="0" baseItem="0" numFmtId="3"/>'
			)
		)

		expect(layout.values.map(value => value.name)).toEqual(["Total"])

		changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))
		changeOf(await session.command({ type: "pivot.update", sheet, part: PART, layout }))
		expect(text(unzipSync(await savedBytes(session)), PART)).toContain(
			'<dataField name="Total" fld="2" baseField="0" baseItem="0" numFmtId="3"/>'
		)
		session.close()
	})

	it("keeps data field names as written and their number formats when the source's columns shift", async () => {
		const table =
			`${EXCEL_TABLE_HEAD} name="P" cacheId="7" dataCaption="Values">` +
			'<location ref="E1:H4" firstHeaderRow="1" firstDataRow="2" firstDataCol="1"/><pivotFields count="3">' +
			'<pivotField showAll="0"/>' +
			'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
			'<pivotField dataField="1" showAll="0"/></pivotFields>' +
			'<rowFields count="1"><field x="1"/></rowFields><colFields count="1"><field x="-2"/></colFields>' +
			'<dataFields count="3"><dataField name="Sales " fld="2" baseField="0" baseItem="0" numFmtId="3"/>' +
			'<dataField name="Count" fld="2" subtotal="count" baseField="0" baseItem="0" numFmtId="4"/>' +
			'<dataField name=" Share" fld="2" baseField="0" baseItem="0" numFmtId="10"/></dataFields>' +
			"</pivotTableDefinition>"
		const { session, info } = await openFixture(excelPivot(table))
		const sheet = info.sheets[0]?.id ?? 0
		const part = "xl/pivotTables/pivotTable1.xml"
		const got = await session.query("pivot.get", { sheet, part })

		if (got === null || got === undefined) throw new Error("no pivot table")

		expect(got.rewriteRefusal).toBeNull()

		changeOf(await session.command({ type: "pivot.update", sheet, part, layout: got.layout, source: "Data!B1:C7" }))

		const written = text(unzipSync(await savedBytes(session)), part)

		expect(written).toContain(
			'<dataField name="Sales " fld="1" baseField="0" baseItem="0" numFmtId="3"/>' +
				'<dataField name="Count" fld="1" subtotal="count" baseField="0" baseItem="0" numFmtId="4"/>' +
				'<dataField name=" Share" fld="1" baseField="0" baseItem="0" numFmtId="10"/>'
		)

		// A name the source has (any case) is not a data field's.
		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part,
				layout: { rows: [0], cols: [], filters: [], hidden: [], values: [{ field: 1, fn: "sum", name: "sales" }] }
			})
		)
		expect(text(unzipSync(await savedBytes(session)), part)).toContain('<dataField name="Sum of Sales" fld="1"')
		session.close()
	})

	it("refuses to lay out what it would show differently or lose from a table Excel wrote", async () => {
		const DATA_FIELDS_2 =
			'<dataFields count="2"><dataField name="Total" fld="2" baseField="0" baseItem="0"/><dataField name="Count" fld="2" subtotal="count" baseField="0" baseItem="0"/></dataFields>'
		const cases: readonly (readonly [Parameters<typeof excelTable>[0], string | null, string])[] = [
			[{ region: ' axis="axisRow" compact="0" showAll="0"' }, "outline form", "outline form"],
			[{ items: '<item x="0" sd="0"/><item x="1"/>' }, "collapsed items", "collapsed items"],
			[{ items: '<item x="1"/><item x="0"/>' }, "item order", "item order"],
			[{ region: ' axis="axisRow" insertBlankRow="1" showAll="0"' }, "blank rows", "blank rows"],
			[{ region: ' axis="axisRow" subtotalTop="0" showAll="0"' }, "subtotal position", "subtotal position"],
			[{ region: ' axis="axisRow"' }, "items without data", "items without data"],
			[{ root: ' mergeItem="1"' }, "merged labels", "merged labels"],
			[{ root: ' showHeaders="0"' }, "field headers hidden", "field headers hidden"],
			[
				{
					product: ' axis="axisCol" showAll="0"',
					cols: '<colFields count="2"><field x="-2"/><field x="1"/></colFields>',
					data: DATA_FIELDS_2
				},
				"values position",
				"values position"
			],
			[{ root: ' pageWrap="1"' }, null, "report filter arrangement"],
			[{ root: ' dataOnRows="1"' }, null, "values on rows"],
			[{ region: ' axis="axisRow" dragToRow="0" showAll="0"' }, null, "field settings"],
			[{ product: ' showAll="1"' }, null, "items without data"],
			[{ product: ' compact="0" outline="0" showAll="0"' }, null, "mixed layout forms"]
		]

		for (const [options, refresh, rewrite] of cases) {
			const { session, info } = await openFixture(excelPivot(excelTable(options)))
			const sheet = info.sheets[0]?.id ?? 0
			const got = await session.query("pivot.get", { sheet, part: "xl/pivotTables/pivotTable1.xml" })

			expect([options, got?.refreshRefusal?.detail ?? null, got?.rewriteRefusal?.detail ?? null]).toEqual([options, refresh, rewrite])
			session.close()
		}
	})
})

// A pivot table part as Excel writes one: Region in rows, Sum of Sales, with what `options` adds or replaces.
function excelTable(options: {
	readonly root?: string
	readonly region?: string
	readonly items?: string
	readonly product?: string
	readonly cols?: string
	readonly data?: string
}): string {
	return (
		`${EXCEL_TABLE_HEAD} name="P" cacheId="7" dataCaption="Values"${options.root ?? ""}>` +
		'<location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="3">' +
		`<pivotField${options.region ?? ' axis="axisRow" showAll="0"'}><items count="3">${options.items ?? '<item x="0"/><item x="1"/>'}<item t="default"/></items></pivotField>` +
		`<pivotField${options.product ?? ' showAll="0"'}/><pivotField dataField="1" showAll="0"/></pivotFields>` +
		'<rowFields count="1"><field x="0"/></rowFields>' +
		(options.cols ?? "") +
		(options.data ?? '<dataFields count="1"><dataField name="Total" fld="2" baseField="0" baseItem="0"/></dataFields>') +
		"</pivotTableDefinition>"
	)
}
