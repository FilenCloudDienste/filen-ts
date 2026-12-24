import { describe, expect, it } from "vitest"
import { strFromU8, unzipSync } from "fflate"
import { bytesSource } from "@filen/office/core/opc"
import { convertSheet, type SheetConversion } from "../core/ods/convert/index"
import { openOds } from "../core/ods/open"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { buildFixture } from "./xlsxWriteFixtures"
import { SML } from "./sheetSessionFixtures"
import { readPivotDefinition } from "../core/xlsx/pivot/parts"

// SpreadsheetML pivot tables and sparklines converted to OpenDocument as LibreOffice holds them: DataPilot tables
// (ODF 1.3 Part 3 §9.6) and calcext:sparkline-groups; what those cannot hold reported.

function converted(result: SheetConversion): Extract<SheetConversion, { ok: true }> {
	if (!result.ok) throw new Error(`${result.reason}: ${result.message}`)

	return result
}

function content(result: Extract<SheetConversion, { ok: true }>): string {
	return strFromU8(unzipSync(result.bytes)["content.xml"] ?? new Uint8Array(0))
}

async function reopens(bytes: Uint8Array): Promise<void> {
	const opened = await openOds(bytesSource(bytes))

	expect(opened.ok ? null : opened.message).toBeNull()
}

function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

const DATA_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Product")}${inline("C1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}${inline("B2", "A")}<c r="C2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}${inline("B3", "A")}<c r="C3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "East")}${inline("B4", "B")}<c r="C4"><v>5</v></c></row>` +
	"</sheetData>"

const CACHE_HEAD =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotCacheDefinition xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" refreshedVersion="8" recordCount="3">'

const CACHE_FIELDS =
	'<cacheFields count="3">' +
	'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>' +
	'<cacheField name="Product" numFmtId="0"><sharedItems count="2"><s v="A"/><s v="B"/></sharedItems></cacheField>' +
	'<cacheField name="Sales" numFmtId="0"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="5" maxValue="20" count="3"><n v="10"/><n v="20"/><n v="5"/></sharedItems></cacheField>' +
	"</cacheFields></pivotCacheDefinition>"

function cacheOf(source: string): string {
	return `${CACHE_HEAD}<cacheSource type="worksheet">${source}</cacheSource>${CACHE_FIELDS}`
}

const RANGE_SOURCE = '<worksheetSource ref="A1:C4" sheet="Data"/>'

const TABLE_HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<pivotTableDefinition xmlns="${SML}"`

// A workbook of the Data sheet and a Report sheet holding pivot table `table` over a cache of source `source`.
function workbook(table: string, source = RANGE_SOURCE, names = "", cache = cacheOf(source)): Uint8Array {
	return buildFixture({
		sheets: [
			{ name: "Data", body: DATA_BODY },
			{ name: "Report", body: "<sheetData/>", rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") }
		],
		workbookTail: `${names === "" ? "" : `<definedNames>${names}</definedNames>`}<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>`,
		workbookRelationships: relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"),
		parts: {
			"xl/pivotCache/pivotCacheDefinition1.xml": { text: cache, type: TYPES.pivotCache },
			"xl/pivotTables/pivotTable1.xml": { text: table, type: TYPES.pivotTable },
			"xl/pivotTables/_rels/pivotTable1.xml.rels": {
				text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
				type: TYPES.relationships
			}
		}
	})
}

function pivotLoss(result: Extract<SheetConversion, { ok: true }>): unknown[] {
	return result.lossy.filter(feature => feature.kind === "pivotTable")
}

// Region on rows, Product a report filter on item `page` (none: all), Sales summed; `regionItems` its items' markup.
function byRegion(
	options: { readonly page?: number; readonly regionItems?: string; readonly data?: string; readonly cols?: string } = {}
): string {
	return (
		`${TABLE_HEAD} name="Sales by region" cacheId="7" dataCaption="Values">` +
		'<location ref="A3:B6" firstHeaderRow="1" firstDataRow="1" firstDataCol="1" rowPageCount="1" colPageCount="1"/><pivotFields count="3">' +
		`<pivotField axis="axisRow" showAll="0"><items count="3">${options.regionItems ?? '<item x="0"/><item x="1"/>'}<item t="default"/></items></pivotField>` +
		'<pivotField axis="axisPage" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
		'<pivotField dataField="1" showAll="0"/></pivotFields>' +
		'<rowFields count="1"><field x="0"/></rowFields>' +
		(options.cols ?? "") +
		`<pageFields count="1"><pageField fld="1"${options.page === undefined ? "" : ` item="${String(options.page)}"`} hier="-1"/></pageFields>` +
		`<dataFields count="1">${options.data ?? '<dataField name="Sum of Sales" fld="2" baseField="0" baseItem="0"/>'}</dataFields>` +
		"</pivotTableDefinition>"
	)
}

describe("xlsx to ods: pivot tables", () => {
	it("writes a pivot table over a range as a DataPilot table", async () => {
		const result = converted(await convertSheet(workbook(byRegion({ page: 0 })), "xlsx", "ods"))
		const text = content(result)

		expect(text).toContain(
			'<table:data-pilot-tables><table:data-pilot-table table:name="Sales by region" table:target-range-address="Report.A1:Report.B6" table:grand-total="both" table:show-filter-button="false">' +
				'<table:source-cell-range table:cell-range-address="Data.A1:Data.C4"/>' +
				'<table:data-pilot-field table:source-field-name="Region" table:orientation="row"><table:data-pilot-level><table:data-pilot-subtotals><table:data-pilot-subtotal table:function="auto"/></table:data-pilot-subtotals></table:data-pilot-level></table:data-pilot-field>' +
				'<table:data-pilot-field table:source-field-name="Product" table:orientation="page" table:selected-page="A"/>' +
				'<table:data-pilot-field table:source-field-name="Sales" table:orientation="data" table:function="sum"/>' +
				"</table:data-pilot-table></table:data-pilot-tables>"
		)
		expect(result.lossy.filter(feature => feature.kind === "pivotTable")).toEqual([])
		await reopens(result.bytes)
	})

	it("names a field and a hidden item holding a line break as their cells do", async () => {
		const cache = cacheOf(RANGE_SOURCE)
			.replace('name="Region"', 'name="Sales_x000a_region"')
			.replace('<s v="West"/>', '<s v="We_x000a_st"/>')
		const table = byRegion({ regionItems: '<item x="0"/><item h="1" x="1"/>' })
		const result = converted(await convertSheet(workbook(table, RANGE_SOURCE, "", cache), "xlsx", "ods"))
		const text = content(result)

		expect(text).toContain('table:source-field-name="Sales&#10;region"')
		expect(text).toContain('<table:data-pilot-member table:name="We&#10;st" table:display="false"/>')
		expect(pivotLoss(result)).toEqual([])
		await reopens(result.bytes)
	})

	it("converts a pivot table over a sheet named as a new spreadsheet's first sheet", async () => {
		const bytes = buildFixture({
			sheets: [
				{ name: "Sheet1", body: DATA_BODY },
				{ name: "Report", body: "<sheetData/>", rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") }
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			workbookRelationships: relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"),
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": {
					text: cacheOf('<worksheetSource ref="A1:C4" sheet="Sheet1"/>'),
					type: TYPES.pivotCache
				},
				"xl/pivotTables/pivotTable1.xml": { text: byRegion(), type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				}
			}
		})
		const result = converted(await convertSheet(bytes, "xlsx", "ods"))

		expect(content(result)).toContain('<table:source-cell-range table:cell-range-address="Sheet1.A1:Sheet1.C4"/>')
		await reopens(result.bytes)
	})

	it("writes each data function, more data fields' captions as a column field, grand totals and no subtotals", async () => {
		const table = byRegion({
			data: '<dataField name="Count" fld="2" subtotal="count"/><dataField name="Dev" fld="2" subtotal="stdDevp"/>',
			cols: '<colFields count="1"><field x="-2"/></colFields>'
		})
			.replace('<pivotField axis="axisRow" showAll="0">', '<pivotField axis="axisRow" showAll="0" defaultSubtotal="0">')
			.replace('dataCaption="Values">', 'dataCaption="Values" rowGrandTotals="0">')
		const text = content(converted(await convertSheet(workbook(table), "xlsx", "ods")))

		expect(text).toContain(
			'table:grand-total="column" table:show-filter-button="false"><table:source-cell-range table:cell-range-address="Data.A1:Data.C4"/>' +
				'<table:data-pilot-field table:source-field-name="Region" table:orientation="row"/>' +
				'<table:data-pilot-field table:source-field-name="Data" table:orientation="column" table:is-data-layout-field="true"/>' +
				'<table:data-pilot-field table:source-field-name="Product" table:orientation="page" table:selected-page="" loext:ignore-selected-page="true"/>' +
				'<table:data-pilot-field table:source-field-name="Sales" table:orientation="data" table:function="count"/>' +
				'<table:data-pilot-field table:source-field-name="Sales" table:orientation="data" table:function="stdevp"/>'
		)
	})

	it("hides a text item as a member, and reports a filter on items it cannot name", async () => {
		const hidden = converted(await convertSheet(workbook(byRegion({ regionItems: '<item x="0"/><item x="1" h="1"/>' })), "xlsx", "ods"))

		expect(content(hidden)).toContain(
			'<table:data-pilot-members><table:data-pilot-member table:name="West" table:display="false"/></table:data-pilot-members>'
		)
		expect(hidden.lossy.filter(feature => feature.kind === "pivotTable")).toEqual([])

		// Sales on rows with its 20 hidden: LibreOffice names a number's member by its own format.
		const numeric = byRegion()
			.replace(
				'<pivotField dataField="1" showAll="0"/>',
				'<pivotField axis="axisCol" dataField="1" showAll="0"><items count="4"><item x="0"/><item x="1" h="1"/><item x="2"/><item t="default"/></items></pivotField>'
			)
			.replace("<pageFields", '<colFields count="1"><field x="2"/></colFields><pageFields')
		const result = converted(await convertSheet(workbook(numeric), "xlsx", "ods"))

		expect(content(result)).toContain('table:source-field-name="Sales" table:orientation="column"')
		expect(result.lossy).toContainEqual({ kind: "pivotTable", count: 1, sheets: ["Report"] })
	})

	it("reads the text of hidden and chosen items with the table, only when asked", () => {
		const table = new TextEncoder().encode(byRegion({ page: 1, regionItems: '<item x="0"/><item x="1" h="1"/>' }))
		const cache = new TextEncoder().encode(cacheOf(RANGE_SOURCE))
		const definition = readPivotDefinition(table, cache, false, { memberTexts: true })

		expect([...definition.memberTexts.keys()].sort()).toEqual([0, 1])
		expect(definition.memberTexts.get(0)?.get("swest")).toBe("West")
		expect(definition.memberTexts.get(1)?.get("sb")).toBe("B")
		expect(readPivotDefinition(table, cache, false).memberTexts.size).toBe(0)
	})

	it("takes a table's cells as the source, and reports a pivot table over a defined name", async () => {
		const fromTable = buildFixture({
			sheets: [
				{
					name: "Data",
					body: `${DATA_BODY}<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
					rels: relationship("rId1", "table", "../tables/table1.xml")
				},
				{ name: "Report", body: "<sheetData/>", rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") }
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			workbookRelationships: relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"),
			parts: {
				"xl/tables/table1.xml": {
					text: `<?xml version="1.0" encoding="UTF-8"?><table xmlns="${SML}" id="1" name="Sales" displayName="Sales" ref="A1:C4"><tableColumns count="3"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Product"/><tableColumn id="3" name="Sales"/></tableColumns></table>`,
					type: TYPES.table
				},
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: cacheOf('<worksheetSource name="Sales"/>'), type: TYPES.pivotCache },
				"xl/pivotTables/pivotTable1.xml": { text: byRegion(), type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				}
			}
		})

		const viaTable = converted(await convertSheet(fromTable, "xlsx", "ods"))

		expect(content(viaTable)).toContain('<table:source-cell-range table:cell-range-address="Data.A1:Data.C4"/>')
		expect(viaTable.lossy.filter(feature => feature.kind === "pivotTable")).toEqual([])

		const viaName = converted(
			await convertSheet(
				workbook(byRegion(), '<worksheetSource name="Region"/>', '<definedName name="Region">Data!$A$1:$C$4</definedName>'),
				"xlsx",
				"ods"
			)
		)

		expect(content(viaName)).not.toContain("data-pilot")
		expect(viaName.lossy).toContainEqual({ kind: "pivotTable", count: 1, sheets: ["Report"] })
	})

	it("takes a whole-column source to the sheet's last row", async () => {
		const result = converted(await convertSheet(workbook(byRegion(), '<worksheetSource ref="A:C" sheet="Data"/>'), "xlsx", "ods"))

		expect(content(result)).toContain('<table:source-cell-range table:cell-range-address="Data.A1:Data.C4"/>')
		expect(pivotLoss(result)).toEqual([])
	})

	it("reports a calculation after a setting that only changes the look", async () => {
		const table = byRegion({ data: '<dataField name="Share" fld="2" showDataAs="percentOfTotal"/>' }).replace(
			'dataCaption="Values">',
			'dataCaption="Values" showHeaders="0">'
		)
		const result = converted(await convertSheet(workbook(table), "xlsx", "ods"))

		expect(content(result)).toContain("<table:data-pilot-table ")
		expect(pivotLoss(result)).toEqual([{ kind: "pivotTable", count: 1, sheets: ["Report"] }])

		const lookOnly = converted(
			await convertSheet(
				workbook(byRegion().replace('dataCaption="Values">', 'dataCaption="Values" showHeaders="0">')),
				"xlsx",
				"ods"
			)
		)

		expect(pivotLoss(lookOnly)).toEqual([])
	})

	it("keeps the cells of a table over another workbook or over fields the cache calculates or groups", async () => {
		const external = workbook(byRegion(), '<worksheetSource ref="A1:C4" sheet="Data" r:id="rId5"/>')
		const calculated = workbook(
			byRegion(),
			RANGE_SOURCE,
			"",
			cacheOf(RANGE_SOURCE).replace(
				'<cacheField name="Sales" numFmtId="0">',
				'<cacheField name="Sales" numFmtId="0" formula="Region*2" databaseField="0">'
			)
		)
		const grouped = workbook(
			byRegion(),
			RANGE_SOURCE,
			"",
			cacheOf(RANGE_SOURCE).replace(
				'<s v="A"/><s v="B"/></sharedItems>',
				'<s v="A"/><s v="B"/></sharedItems><fieldGroup base="1"><rangePr groupBy="range" startNum="0" endNum="10" groupInterval="5"/></fieldGroup>'
			)
		)

		for (const bytes of [external, calculated, grouped]) {
			const result = converted(await convertSheet(bytes, "xlsx", "ods"))

			expect(content(result)).not.toContain("data-pilot")
			expect(pivotLoss(result)).toEqual([{ kind: "pivotTable", count: 1, sheets: ["Report"] }])
		}
	})

	it("puts values on rows at their place among the row fields", async () => {
		const table = byRegion({ data: '<dataField name="Sum" fld="2"/><dataField name="Count" fld="2" subtotal="count"/>' })
			.replace('<rowFields count="1"><field x="0"/></rowFields>', '<rowFields count="2"><field x="-2"/><field x="0"/></rowFields>')
			.replace('dataCaption="Values">', 'dataCaption="Values" dataOnRows="1">')
		const result = converted(await convertSheet(workbook(table), "xlsx", "ods"))

		expect(content(result)).toContain(
			'<table:source-cell-range table:cell-range-address="Data.A1:Data.C4"/>' +
				'<table:data-pilot-field table:source-field-name="Data" table:orientation="row" table:is-data-layout-field="true"/>' +
				'<table:data-pilot-field table:source-field-name="Region" table:orientation="row">'
		)
		expect(content(result)).not.toContain('table:orientation="column"')
		expect(pivotLoss(result)).toEqual([])
		await reopens(result.bytes)
	})

	it("writes hidden items of a field on no axis as a hidden field filtering the records", async () => {
		const table = byRegion()
			.replace(
				'<pivotField axis="axisPage" showAll="0"><items count="3"><item x="0"/><item x="1"/>',
				'<pivotField showAll="0"><items count="3"><item x="0"/><item x="1" h="1"/>'
			)
			.replace('<pageFields count="1"><pageField fld="1" hier="-1"/></pageFields>', "")
			.replace('rowPageCount="1" colPageCount="1"', "")
		const result = converted(await convertSheet(workbook(table), "xlsx", "ods"))

		expect(content(result)).toContain(
			'<table:data-pilot-field table:source-field-name="Product" table:orientation="hidden"><table:data-pilot-level><table:data-pilot-members><table:data-pilot-member table:name="B" table:display="false"/></table:data-pilot-members></table:data-pilot-level></table:data-pilot-field>' +
				'<table:data-pilot-field table:source-field-name="Sales" table:orientation="data" table:function="sum"/>'
		)
		expect(pivotLoss(result)).toEqual([])
		await reopens(result.bytes)
	})

	it("names DataPilot tables apart, as Excel names each sheet's own", async () => {
		const table = byRegion()
		const twice = buildFixture({
			sheets: [
				{ name: "Data", body: DATA_BODY },
				{
					name: "Report",
					body: "<sheetData/>",
					rels:
						relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") +
						relationship("rId2", "pivotTable", "../pivotTables/pivotTable2.xml")
				}
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			workbookRelationships: relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml"),
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: cacheOf(RANGE_SOURCE), type: TYPES.pivotCache },
				"xl/pivotTables/pivotTable1.xml": { text: table, type: TYPES.pivotTable },
				"xl/pivotTables/pivotTable2.xml": { text: table.replace('ref="A3:B6"', 'ref="E3:F6"'), type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				},
				"xl/pivotTables/_rels/pivotTable2.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				}
			}
		})
		const result = converted(await convertSheet(twice, "xlsx", "ods"))
		const names = [
			...content(result).matchAll(/<table:data-pilot-table table:name="([^"]*)" table:target-range-address="([^"]*)"/g)
		].map(match => [match[1], match[2]])

		expect(names).toEqual([
			["Sales by region", "Report.A1:Report.B6"],
			["Sales by region_2", "Report.E1:Report.F6"]
		])
		await reopens(result.bytes)
	})
})

const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
const XM = "http://schemas.microsoft.com/office/excel/2006/main"
const URI = "{05C60535-1F16-4fd2-B633-F4F36F0B64E0}"

function sparklineSheet(groups: string): Uint8Array {
	const data =
		'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>3</v></c><c r="C1"><v>2</v></c></row>' +
		'<row r="2"><c r="A2"><v>-1</v></c><c r="B2"><v>4</v></c><c r="C2"><v>2</v></c></row></sheetData>'

	return buildFixture({
		sheets: [
			{
				name: "My sheet",
				xml: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<worksheet xmlns="${SML}">${data}<extLst><ext uri="${URI}" xmlns:x14="${X14}"><x14:sparklineGroups xmlns:xm="${XM}">${groups}</x14:sparklineGroups></ext></extLst></worksheet>`
			}
		]
	})
}

describe("xlsx to ods: sparklines", () => {
	it("writes sparkline groups as LibreOffice's, with their look, axes and colours", async () => {
		const groups =
			'<x14:sparklineGroup displayEmptyCellsAs="gap" markers="1" high="1" lineWeight="1.5">' +
			'<x14:colorSeries rgb="FF376092"/><x14:colorNegative rgb="FFD00000"/><x14:colorHigh rgb="FF00B050"/>' +
			"<x14:sparklines><x14:sparkline><xm:f>'My sheet'!A1:C1</xm:f><xm:sqref>E1</xm:sqref></x14:sparkline>" +
			"<x14:sparkline><xm:f>A2:C2</xm:f><xm:sqref>E2</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup>" +
			'<x14:sparklineGroup type="column" minAxisType="custom" maxAxisType="group" manualMin="0" negative="1">' +
			"<x14:sparklines><x14:sparkline><xm:f>'My sheet'!1:2</xm:f><xm:sqref>F1</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup>"
		const result = converted(await convertSheet(sparklineSheet(groups), "xlsx", "ods"))

		expect(content(result)).toContain(
			"<calcext:sparkline-groups>" +
				'<calcext:sparkline-group calcext:id="{00000000-0000-4000-8000-000000000000}" calcext:line-width="1.5pt" calcext:display-empty-cells-as="gap" calcext:markers="true" calcext:high="true" calcext:color-series="#376092" calcext:color-negative="#d00000" calcext:color-high="#00b050">' +
				"<calcext:sparklines>" +
				'<calcext:sparkline calcext:cell-address="&apos;My sheet&apos;.E1" calcext:data-range="&apos;My sheet&apos;.A1:&apos;My sheet&apos;.C1"/>' +
				'<calcext:sparkline calcext:cell-address="&apos;My sheet&apos;.E2" calcext:data-range="&apos;My sheet&apos;.A2:&apos;My sheet&apos;.C2"/>' +
				"</calcext:sparklines></calcext:sparkline-group>" +
				'<calcext:sparkline-group calcext:id="{00000000-0000-4000-8000-000000000001}" calcext:type="column" calcext:negative="true" calcext:min-axis-type="custom" calcext:max-axis-type="group" calcext:manual-min="0">' +
				'<calcext:sparklines><calcext:sparkline calcext:cell-address="&apos;My sheet&apos;.F1" calcext:data-range="&apos;My sheet&apos;.A1:&apos;My sheet&apos;.XFD2"/></calcext:sparklines>' +
				"</calcext:sparkline-group></calcext:sparkline-groups></table:table>"
		)
		expect(result.lossy).toEqual([])
		await reopens(result.bytes)

		// Back to SpreadsheetML: LibreOffice's sparklines named, each one.
		const opened = await openOds(bytesSource(result.bytes))

		expect(opened.ok ? opened.issues.filter(issue => issue.kind === "sparkline") : null).toEqual([
			{ kind: "sparkline", sheet: "My sheet", detail: undefined, count: 3 }
		])
		expect(converted(await convertSheet(result.bytes, "ods", "xlsx")).lossy).toContainEqual({
			kind: "sparkline",
			count: 3,
			sheets: ["My sheet"]
		})
	})

	it("reports a sparkline whose range does not read and a date axis's dates", async () => {
		const groups =
			'<x14:sparklineGroup dateAxis="1"><xm:f>A1:C1</xm:f><x14:sparklines>' +
			"<x14:sparkline><xm:f>#REF!</xm:f><xm:sqref>E1</xm:sqref></x14:sparkline>" +
			"<x14:sparkline><xm:f>A2:C2</xm:f><xm:sqref>E2</xm:sqref></x14:sparkline></x14:sparklines></x14:sparklineGroup>"
		const result = converted(await convertSheet(sparklineSheet(groups), "xlsx", "ods"))
		const text = content(result)

		expect(text).not.toContain("E1")
		expect(text).toContain('calcext:cell-address="&apos;My sheet&apos;.E2"')
		expect(result.lossy).toEqual([{ kind: "sparkline", count: 2, sheets: ["My sheet"] }])
	})
})
