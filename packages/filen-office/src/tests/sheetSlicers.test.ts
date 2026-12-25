import { describe, expect, it } from "vitest"
import { unzipSync, zipSync } from "fflate"
import { AxisFlag, type SheetSessionApi } from "../core/sheet/protocol"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { buildFixture, type Fixture } from "./xlsxWriteFixtures"
import { settle } from "./sheetNotesFixtures"
import { changeOf, firstTile, openFixture, refusalOf, savedBytes, tileTexts } from "./sheetSessionFixtures"

// Slicers and timelines: listed as the drawing's frames show them, their items and ranges read from their caches,
// and used: a table slicer sets its column's filter, a pivot slicer hides the other items in its pivot table and
// keeps each item's state in its cache, a timeline sets a date range filter; undone, saved and read back.

const SML = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
const X15 = "http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"
const MS_RELS = "http://schemas.microsoft.com/office/2007/relationships"
const MS_RELS_2011 = "http://schemas.microsoft.com/office/2011/relationships"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

function text(files: Record<string, Uint8Array>, name: string): string {
	return decodeUtf8(files[name] ?? new Uint8Array(0))
}

// A drawing holding a slicer's and a timeline's frames as Excel writes them (each with a shape as its fallback).
function frame(uri: string, element: string, name: string, row: number): string {
	return (
		'<mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006"><mc:Choice xmlns:sle15="http://schemas.microsoft.com/office/drawing/2012/slicer" Requires="sle15">' +
		`<xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
		`<xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row + 10)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
		`<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="${String(row + 2)}" name="${name}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>` +
		'<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>' +
		`<a:graphic><a:graphicData uri="${uri}">${element}</a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:twoCellAnchor></mc:Choice>` +
		`<mc:Fallback><xdr:twoCellAnchor editAs="oneCell"><xdr:from><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>` +
		`<xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>${String(row + 10)}</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>` +
		'<xdr:sp macro="" textlink=""><xdr:nvSpPr><xdr:cNvPr id="0" name=""/><xdr:cNvSpPr/></xdr:nvSpPr><xdr:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1828800" cy="1828800"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></xdr:spPr>' +
		'<xdr:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:rPr lang="en-US" sz="1100"/><a:t>This shape represents a slicer.</a:t></a:r></a:p></xdr:txBody></xdr:sp><xdr:clientData/></xdr:twoCellAnchor></mc:Fallback></mc:AlternateContent>'
	)
}

function drawing(frames: string): string {
	return `${DECLARATION}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${frames}</xdr:wsDr>`
}

const SLICER_FRAME = (name: string, row: number): string =>
	frame(
		"http://schemas.microsoft.com/office/drawing/2010/slicer",
		`<sle:slicer xmlns:sle="http://schemas.microsoft.com/office/drawing/2010/slicer" name="${name}"/>`,
		name,
		row
	)

const TIMELINE_FRAME = (name: string, row: number): string =>
	frame(
		"http://schemas.microsoft.com/office/drawing/2012/timeslicer",
		`<tsle:timeslicer xmlns:tsle="http://schemas.microsoft.com/office/drawing/2012/timeslicer" name="${name}"/>`,
		name,
		row
	)

// --- A table slicer ---

const TABLE_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}<c r="B2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}<c r="B3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "North")}<c r="B4"><v>5</v></c></row>` +
	`<row r="5">${inline("A5", "East")}<c r="B5"><v>7</v></c></row>` +
	'</sheetData><drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts>'

function tablePart(filter: string): string {
	return (
		`${DECLARATION}<table xmlns="${SML}" id="3" name="Sales" displayName="Sales" ref="A1:B5">${filter}` +
		'<tableColumns count="2"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Sales"/></tableColumns>' +
		'<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>'
	)
}

const TABLE_SLICER_CACHE =
	`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="Slicer_Region" sourceName="Region">` +
	`<extLst><x:ext uri="{2F2917AC-EB37-4324-AD4E-5DD8C200BD13}" xmlns:x15="${X15}"><x15:tableSlicerCache tableId="3" column="1"/></x:ext></extLst></slicerCacheDefinition>`

function slicersPart(name: string, cache: string): string {
	return `${DECLARATION}<slicers xmlns="${X14}"><slicer name="${name}" cache="${cache}" caption="Region" columnCount="2" rowHeight="241300" style="SlicerStyleLight2"/></slicers>`
}

function withRelationships(fixture: Fixture, workbook: string): Uint8Array {
	const built: Record<string, Uint8Array> = unzipSync(buildFixture(fixture))

	built["xl/_rels/workbook.xml.rels"] = encodeUtf8(
		text(built, "xl/_rels/workbook.xml.rels").replace("</Relationships>", `${workbook}</Relationships>`)
	)

	return zipSync(built)
}

function tableSlicerBook(filter = '<autoFilter ref="A1:B5"/>'): Uint8Array {
	return withRelationships(
		{
			sheets: [
				{
					name: "Data",
					body: TABLE_BODY,
					rels:
						relationship("rId1", "table", "../tables/table1.xml") +
						relationship("rId2", "drawing", "../drawings/drawing1.xml") +
						`<Relationship Id="rId3" Type="${MS_RELS}/slicer" Target="../slicers/slicer1.xml"/>`
				}
			],
			parts: {
				"xl/tables/table1.xml": { text: tablePart(filter), type: TYPES.table },
				"xl/drawings/drawing1.xml": { text: drawing(SLICER_FRAME("Region", 0)), type: TYPES.drawing },
				"xl/slicers/slicer1.xml": { text: slicersPart("Region", "Slicer_Region"), type: "application/vnd.ms-excel.slicer+xml" },
				"xl/slicerCaches/slicerCache1.xml": { text: TABLE_SLICER_CACHE, type: TYPES.slicerCache }
			}
		},
		`<Relationship Id="rId91" Type="${MS_RELS}/slicerCache" Target="slicerCaches/slicerCache1.xml"/>`
	)
}

async function open(bytes: Uint8Array) {
	const opened = await openFixture(bytes)
	const sheet = opened.info.sheets[0]?.id ?? 0

	await opened.session.layout(sheet)
	await settle()

	return { session: opened.session, sheet }
}

async function hiddenRows(session: SheetSessionApi, sheet: number): Promise<number[]> {
	await settle()

	const { rows } = await session.layout(sheet)
	const out: number[] = []

	rows.indices.forEach((row, k) => {
		if (((rows.flags[k] ?? 0) & AxisFlag.HIDDEN) !== 0) for (let n = 0; n < (rows.counts?.[k] ?? 1); n++) out.push(row + n)
	})

	return out
}

describe("table slicers", () => {
	it("lists the frame as a slicer, its items from the column, and filters the table by a selection", async () => {
		const { session, sheet } = await open(tableSlicerBook())
		const objects = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		expect(objects.map(object => [object.kind, object.control])).toEqual([["slicer", "Region"]])

		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer).toMatchObject({ caption: "Region", columns: 2, style: "SlicerStyleLight2", filtered: false, refusal: null })
		expect(slicer?.items.map(item => [item.label, item.selected, item.data])).toEqual([
			["East", true, true],
			["North", true, true],
			["West", true, true]
		])

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["east"] }))

		expect(await hiddenRows(session, sheet)).toEqual([2, 3])
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.items.map(item => item.selected)).toEqual([
			true,
			false,
			false
		])

		const files = unzipSync(await savedBytes(session))

		expect(text(files, "xl/tables/table1.xml")).toContain(
			'<filterColumn colId="0"><filters><filter val="East"/></filters></filterColumn>'
		)
		// The slicer's parts stay as written.
		expect(text(files, "xl/slicerCaches/slicerCache1.xml")).toBe(TABLE_SLICER_CACHE)

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: null }))
		expect(await hiddenRows(session, sheet)).toEqual([])
		session.close()
	})

	it("filters a table without filter buttons, writing them hidden", async () => {
		const { session, sheet } = await open(tableSlicerBook(""))

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["west", "north"] }))
		expect(await hiddenRows(session, sheet)).toEqual([1, 4])

		const table = text(unzipSync(await savedBytes(session)), "xl/tables/table1.xml")

		expect(table).toMatch(
			/<autoFilter ref="A1:B5"><filterColumn colId="0" hiddenButton="1"><filters><filter val="North"\/><filter val="West"\/><\/filters><\/filterColumn><filterColumn colId="1" hiddenButton="1"\/><\/autoFilter>/
		)
		session.close()
	})
})

// --- A pivot slicer and a timeline ---

const PIVOT_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Date")}${inline("C1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}<c r="B2" s="1"><v>43845</v></c><c r="C2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}<c r="B3" s="1"><v>43871</v></c><c r="C3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "East")}<c r="B4" s="1"><v>43895</v></c><c r="C4"><v>5</v></c></row>` +
	`<row r="5">${inline("A5", "West")}<c r="B5" s="1"><v>43941</v></c><c r="C5"><v>7</v></c></row>` +
	'</sheetData><drawing r:id="rId2"/>'

const PIVOT_CACHE =
	`${DECLARATION}<pivotCacheDefinition xmlns="${SML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" refreshedVersion="8" recordCount="4">` +
	'<cacheSource type="worksheet"><worksheetSource ref="A1:C5" sheet="Data"/></cacheSource><cacheFields count="3">' +
	'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>' +
	'<cacheField name="Date" numFmtId="14"><sharedItems containsSemiMixedTypes="0" containsNonDate="0" containsDate="1" containsString="0" minDate="2020-01-15T00:00:00" maxDate="2020-04-21T00:00:00"/></cacheField>' +
	'<cacheField name="Sales" numFmtId="0"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="5" maxValue="20"/></cacheField>' +
	"</cacheFields></pivotCacheDefinition>"

const PIVOT_TABLE =
	`${DECLARATION}<pivotTableDefinition xmlns="${SML}" name="P" cacheId="7" dataCaption="Values" applyNumberFormats="0" applyBorderFormats="0" applyFontFormats="0" applyPatternFormats="0" applyAlignmentFormats="0" applyWidthHeightFormats="1" updatedVersion="8" minRefreshableVersion="3" useAutoFormatting="1" itemPrintTitles="1" createdVersion="8" indent="0" outline="1" outlineData="1" multipleFieldFilters="0">` +
	'<location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="3">' +
	'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
	'<pivotField numFmtId="0" showAll="0"/><pivotField dataField="1" showAll="0"/></pivotFields>' +
	'<rowFields count="1"><field x="0"/></rowFields><rowItems count="3"><i><x/></i><i><x v="1"/></i><i t="grand"><x/></i></rowItems>' +
	'<colItems count="1"><i/></colItems><dataFields count="1"><dataField name="Sum of Sales" fld="2" baseField="0" baseItem="0"/></dataFields>' +
	'<pivotTableStyleInfo name="PivotStyleLight16" showRowHeaders="1" showColHeaders="1" showRowStripes="0" showColStripes="0" showLastColumn="1"/></pivotTableDefinition>'

const PIVOT_SLICER_CACHE =
	`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="Slicer_Region1" sourceName="Region">` +
	'<pivotTables><pivotTable tabId="1" name="P"/></pivotTables><data><tabular pivotCacheId="1"><items count="2"><i x="0" s="1"/><i x="1" s="1"/></items></tabular></data></slicerCacheDefinition>'

const TIMELINE_CACHE =
	`${DECLARATION}<timelineCacheDefinition xmlns="${X15}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="NativeTimeline_Date" sourceName="Date">` +
	'<pivotTables><pivotTable tabId="1" name="P"/></pivotTables>' +
	'<state minimalRefreshVersion="6" lastRefreshVersion="6" pivotCacheId="1" filterType="unknown"><bounds startDate="2020-01-01T00:00:00" endDate="2021-01-01T00:00:00"/></state></timelineCacheDefinition>'

const TIMELINES_PART = `${DECLARATION}<timelines xmlns="${X15}"><timeline name="Date" cache="NativeTimeline_Date" caption="Date" level="2" selectionLevel="2" scrollPosition="2020-01-01T00:00:00"/></timelines>`

function pivotBook(): Uint8Array {
	return withRelationships(
		{
			sheets: [
				{
					name: "Data",
					body: PIVOT_BODY,
					rels:
						relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") +
						relationship("rId2", "drawing", "../drawings/drawing1.xml") +
						`<Relationship Id="rId3" Type="${MS_RELS}/slicer" Target="../slicers/slicer1.xml"/>` +
						`<Relationship Id="rId4" Type="${MS_RELS_2011}/timeline" Target="../timelines/timeline1.xml"/>`
				}
			],
			styles:
				'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
				'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
				'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/><xf numFmtId="14" fontId="0" fillId="0" borderId="0" applyNumberFormat="1"/></cellXfs>',
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: PIVOT_CACHE, type: TYPES.pivotCache },
				"xl/pivotTables/pivotTable1.xml": { text: PIVOT_TABLE, type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				},
				"xl/drawings/drawing1.xml": { text: drawing(SLICER_FRAME("Region", 0) + TIMELINE_FRAME("Date", 12)), type: TYPES.drawing },
				"xl/slicers/slicer1.xml": { text: slicersPart("Region", "Slicer_Region1"), type: "application/vnd.ms-excel.slicer+xml" },
				"xl/timelines/timeline1.xml": { text: TIMELINES_PART, type: "application/vnd.ms-excel.timeline+xml" },
				"xl/slicerCaches/slicerCache1.xml": { text: PIVOT_SLICER_CACHE, type: TYPES.slicerCache },
				"xl/timelineCaches/timelineCache1.xml": { text: TIMELINE_CACHE, type: TYPES.timelineCache }
			}
		},
		relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml") +
			`<Relationship Id="rId91" Type="${MS_RELS}/slicerCache" Target="slicerCaches/slicerCache1.xml"/>` +
			`<Relationship Id="rId92" Type="${MS_RELS_2011}/timelineCache" Target="timelineCaches/timelineCache1.xml"/>`
	)
}

async function pivotTexts(session: SheetSessionApi, sheet: number): Promise<string[]> {
	const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
	const texts = tiles[0] === undefined ? new Map<string, string>() : tileTexts(tiles[0])

	// E2:F4.
	return ["1,4", "1,5", "2,4", "2,5", "3,4", "3,5"].map(key => texts.get(key) ?? "")
}

describe("pivot slicers and timelines", () => {
	it("hides the items not selected in the pivot table and keeps each item's state in the cache", async () => {
		const { session, sheet } = await open(pivotBook())
		const objects = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		expect(objects.map(object => [object.kind, object.control])).toEqual([
			["slicer", "Region"],
			["timeline", "Date"]
		])

		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer?.refusal).toBeNull()
		expect(slicer?.items.map(item => [item.key, item.label, item.selected])).toEqual([
			["0", "East", true],
			["1", "West", true]
		])

		const before = await pivotTexts(session, sheet)

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))

		expect(await pivotTexts(session, sheet)).toEqual(["West", "27", "Grand Total", "27", "", ""])
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.items.map(item => item.selected)).toEqual([false, true])

		const files = unzipSync(await savedBytes(session))

		expect(text(files, "xl/slicerCaches/slicerCache1.xml")).toContain('<items count="2"><i x="0"/><i x="1" s="1"/></items>')
		expect(text(files, "xl/pivotTables/pivotTable1.xml")).toContain(
			'<items count="3"><item x="0" h="1"/><item x="1"/><item t="default"/></items>'
		)

		// Undone: the cells as the file had them (none written), every item selected.
		await session.undo()
		expect(await pivotTexts(session, sheet)).toEqual(before)
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.items.every(item => item.selected)).toBe(true)
		session.close()
	})

	it("sets a timeline's range as a date filter on its field, read back from the saved file", async () => {
		const { session, sheet } = await open(pivotBook())
		const timeline = await session.query("timeline.get", { sheet, name: "Date" })

		expect(timeline).toMatchObject({ caption: "Date", level: 2, selection: null, refusal: null, bounds: { start: 43831, end: 44197 } })

		// February and March 2020.
		changeOf(await session.command({ type: "timeline.select", sheet, name: "Date", range: { start: 43862, end: 43921 } }))
		expect(await pivotTexts(session, sheet)).toEqual(["East", "5", "West", "20", "Grand Total", "25"])
		expect((await session.query("timeline.get", { sheet, name: "Date" }))?.selection).toEqual({ start: 43862, end: 43921 })

		const saved = await savedBytes(session)
		const files = unzipSync(saved)
		const cache = text(files, "xl/timelineCaches/timelineCache1.xml")

		expect(cache).toContain('<selection startDate="2020-02-01T00:00:00" endDate="2020-03-31T00:00:00"/>')
		expect(cache).toMatch(/filterType="dateBetween" filterId="1" filterTabId="1" filterPivotName="P"/)
		expect(text(files, "xl/pivotTables/pivotTable1.xml")).toContain(
			'<filters count="1"><filter fld="1" type="dateBetween" evalOrder="-1" id="1" name="NativeTimeline_Date">'
		)
		session.close()

		// Read back: the filter is calculated, and cleared.
		const again = await open(saved)

		expect((await again.session.query("timeline.get", { sheet: again.sheet, name: "Date" }))?.refusal).toBeNull()
		changeOf(await again.session.command({ type: "pivot.refresh", sheet: again.sheet, part: "xl/pivotTables/pivotTable1.xml" }))
		expect(await pivotTexts(again.session, again.sheet)).toEqual(["East", "5", "West", "20", "Grand Total", "25"])
		changeOf(await again.session.command({ type: "timeline.select", sheet: again.sheet, name: "Date", range: null }))
		expect(await pivotTexts(again.session, again.sheet)).toEqual(["East", "15", "West", "27", "Grand Total", "42"])
		expect(text(unzipSync(await savedBytes(again.session)), "xl/pivotTables/pivotTable1.xml")).not.toContain("<filters")
		again.session.close()
	})

	it("refuses a slicer whose cache is missing", async () => {
		const files: Record<string, Uint8Array> = unzipSync(pivotBook())

		files["xl/slicers/slicer1.xml"] = encodeUtf8(slicersPart("Region", "Slicer_Missing"))

		const { session, sheet } = await open(zipSync(files))

		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.refusal?.reason).toBe("slicerUnavailable")
		expect(refusalOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["0"] }))).toBe("slicerUnavailable")
		session.close()
	})
})

// pivotBook with a second pivot table (Q, H1:I4) on its cache, the slicer connected to both.
function sharedPivotBook(): Uint8Array {
	const files: Record<string, Uint8Array> = unzipSync(pivotBook())
	const second = PIVOT_TABLE.replace('name="P"', 'name="Q"').replace('ref="E1:F4"', 'ref="H1:I4"')

	files["xl/pivotTables/pivotTable2.xml"] = encodeUtf8(second)
	files["xl/pivotTables/_rels/pivotTable2.xml.rels"] = encodeUtf8(
		rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml"))
	)
	files["xl/worksheets/_rels/sheet1.xml.rels"] = encodeUtf8(
		text(files, "xl/worksheets/_rels/sheet1.xml.rels").replace(
			"</Relationships>",
			`${relationship("rId9", "pivotTable", "../pivotTables/pivotTable2.xml")}</Relationships>`
		)
	)
	files["[Content_Types].xml"] = encodeUtf8(
		text(files, "[Content_Types].xml").replace(
			"</Types>",
			`<Override PartName="/xl/pivotTables/pivotTable2.xml" ContentType="${TYPES.pivotTable}"/></Types>`
		)
	)
	files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(
		PIVOT_SLICER_CACHE.replace('<pivotTable tabId="1" name="P"/>', '<pivotTable tabId="1" name="P"/><pivotTable tabId="1" name="Q"/>')
	)

	return zipSync(files)
}

describe("a slicer over pivot tables sharing a cache", () => {
	it("filters each of them, the cache read once per version of its bytes", async () => {
		const { session, sheet } = await open(sharedPivotBook())

		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.refusal).toBeNull()
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))

		const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
		const texts = tiles[0] === undefined ? new Map<string, string>() : tileTexts(tiles[0])

		expect(["1,4", "1,5", "1,7", "1,8"].map(key => texts.get(key) ?? "")).toEqual(["West", "27", "West", "27"])
		session.close()
	})
})

// --- Inserted ---

function plainTableBook(): Uint8Array {
	return buildFixture({
		sheets: [
			{
				name: "Data",
				body: TABLE_BODY.replace('<drawing r:id="rId2"/>', ""),
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		parts: { "xl/tables/table1.xml": { text: tablePart('<autoFilter ref="A1:B5"/>'), type: TYPES.table } }
	})
}

function plainPivotBook(cache = PIVOT_CACHE): Uint8Array {
	return withRelationships(
		{
			sheets: [
				{
					name: "Data",
					body: PIVOT_BODY.replace('<drawing r:id="rId2"/>', ""),
					rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml")
				}
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: cache, type: TYPES.pivotCache },
				"xl/pivotTables/pivotTable1.xml": { text: PIVOT_TABLE, type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				}
			}
		},
		relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml")
	)
}

const FROM = { row: 0, col: 8, rowOff: 0, colOff: 0 }

// The pivot cache with its date field's items listed: a second field a slicer can filter.
const TWO_FIELD_CACHE = PIVOT_CACHE.replace(
	/(<cacheField name="Date".*?)\/><\/cacheField>/,
	`$1 count="4">${["01-15", "02-10", "03-05", "04-21"].map(day => `<d v="2020-${day}T00:00:00"/>`).join("")}</sharedItems></cacheField>`
)

describe("inserting slicers and timelines", () => {
	it("inserts a table slicer that filters, saves the parts Excel reads and reads them back", async () => {
		const { session, sheet } = await open(plainTableBook())

		expect(await session.query("slicer.source", { sheet, row: 2, col: 0 })).toEqual({
			kind: "table",
			name: "Sales",
			range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
			fields: ["Region", "Sales"],
			dateFields: []
		})
		expect(await session.query("slicer.source", { sheet, row: 9, col: 9 })).toBeNull()

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 2, col: 0, fields: ["Region"], from: FROM }))

		const objects = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		expect(objects.map(object => [object.kind, object.control])).toEqual([["slicer", "Region"]])
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.items.map(item => item.label)).toEqual([
			"East",
			"North",
			"West"
		])

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["west"] }))
		expect(await hiddenRows(session, sheet)).toEqual([1, 3, 4])

		const saved = await savedBytes(session)
		const files = unzipSync(saved)
		const workbook = text(files, "xl/workbook.xml")

		expect(workbook).toContain('<definedName name="Slicer_Region">#N/A</definedName>')
		expect(workbook).toMatch(
			/<ext uri="\{46BE6895-7355-4a93-B00E-2C351335B9C9\}"[^>]*><x15:slicerCaches><x14:slicerCache [^>]*r:id="rId\d+"\/>/
		)
		expect(text(files, "xl/slicerCaches/slicerCache1.xml")).toContain('<x15:tableSlicerCache tableId="3" column="1"/>')
		expect(text(files, "xl/slicers/slicer1.xml")).toContain(
			'<slicer name="Region" cache="Slicer_Region" caption="Region" rowHeight="241300"/>'
		)
		expect(text(files, "xl/worksheets/sheet1.xml")).toMatch(
			/<ext uri="\{3A4CF648-6AED-40f4-86FF-DC5316D8AED3\}"[^>]*><x14:slicerList><x14:slicer /
		)
		expect(text(files, "[Content_Types].xml")).toContain('ContentType="application/vnd.ms-excel.slicer+xml"')
		expect(text(files, "xl/drawings/drawing1.xml")).toContain(
			'<sle:slicer xmlns:sle="http://schemas.microsoft.com/office/drawing/2010/slicer" name="Region"/>'
		)
		session.close()

		const again = await open(saved)

		expect((await again.session.query("slicer.get", { sheet: again.sheet, name: "Region" }))?.items.map(item => item.selected)).toEqual(
			[false, false, true]
		)
		again.session.close()
	})

	it("numbers a second slicer of the same field, and undoes an insert whole", async () => {
		const { session, sheet } = await open(plainTableBook())

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 2, col: 0, fields: ["Region"], from: FROM }))
		changeOf(await session.command({ type: "slicer.insert", sheet, row: 2, col: 0, fields: ["Region", "Sales"], from: FROM }))

		const names = (await session.layout(sheet)).extensions?.drawings?.objects.map(object => object.control)

		expect(names).toEqual(["Region", "Region 1", "Sales"])

		await session.undo()
		expect((await session.layout(sheet)).extensions?.drawings?.objects.map(object => object.control)).toEqual(["Region"])
		expect(await session.query("names.list", {})).toEqual(
			expect.not.arrayContaining([expect.objectContaining({ name: "Slicer_Region1" })])
		)

		const workbook = text(unzipSync(await savedBytes(session)), "xl/workbook.xml")

		expect(workbook).toContain('<definedName name="Slicer_Region">')
		expect(workbook).not.toContain("Slicer_Region1")
		expect(workbook).not.toContain("Slicer_Sales")
		session.close()
	})

	it("inserts a pivot slicer naming the cache by its pivotCacheId, its items sorted and usable", async () => {
		const { session, sheet } = await open(plainPivotBook())

		expect(await session.query("slicer.source", { sheet, row: 1, col: 4 })).toEqual({
			kind: "pivot",
			name: "P",
			range: { startRow: 0, startCol: 4, endRow: 3, endCol: 5 },
			fields: ["Region"],
			dateFields: ["Date"]
		})

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.refusal).toBeNull()
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))
		expect(await pivotTexts(session, sheet)).toEqual(["West", "27", "Grand Total", "27", "", ""])

		const files = unzipSync(await savedBytes(session))

		expect(text(files, "xl/pivotCache/pivotCacheDefinition1.xml")).toContain(
			'<ext uri="{725AE2AE-9491-48be-B2B4-4EB974FC3084}" xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"><x14:pivotCacheDefinition pivotCacheId="7"/></ext>'
		)
		expect(text(files, "xl/slicerCaches/slicerCache1.xml")).toContain(
			'<pivotTables><pivotTable tabId="1" name="P"/></pivotTables><data><tabular pivotCacheId="7"><items count="2"><i x="0"/><i x="1" s="1"/></items></tabular></data>'
		)
		expect(text(files, "xl/workbook.xml")).toMatch(/<ext uri="\{BBE1A952-AA13-448e-AADC-164F8A28A991\}"[^>]*><x14:slicerCaches>/)
		expect(text(files, "xl/worksheets/sheet1.xml")).toMatch(/<ext uri="\{A8765BA9-456A-4dab-B4F3-ACF838C121DE\}"[^>]*><x14:slicerList>/)
		session.close()
	})

	it("shares a pivot slicer's cache with a second slicer of its field, and undoes the second alone", async () => {
		const { session, sheet } = await open(plainPivotBook(TWO_FIELD_CACHE))
		const insert = (fields: readonly string[]) => ({ type: "slicer.insert" as const, sheet, row: 1, col: 4, fields, from: FROM })
		const selected = async (name: string) => (await session.query("slicer.get", { sheet, name }))?.items.map(item => item.selected)
		const caches = (files: Record<string, Uint8Array>) => Object.keys(files).filter(name => name.startsWith("xl/slicerCaches/"))

		changeOf(await session.command(insert(["Region"])))

		const first = unzipSync(await savedBytes(session))

		changeOf(await session.command(insert(["region"])))
		expect((await session.layout(sheet)).extensions?.drawings?.objects.map(object => object.control)).toEqual(["Region", "Region 1"])

		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))
		expect([await selected("Region"), await selected("Region 1")]).toEqual([
			[false, true],
			[false, true]
		])
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region 1", keys: ["0"] }))
		expect([await selected("Region"), await selected("Region 1")]).toEqual([
			[true, false],
			[true, false]
		])

		const second = unzipSync(await savedBytes(session))

		expect(caches(second)).toEqual(["xl/slicerCaches/slicerCache1.xml"])
		expect(text(second, "xl/slicers/slicer2.xml")).toContain('<slicer name="Region 1" cache="Slicer_Region" ')
		expect(text(second, "xl/workbook.xml")).toBe(text(first, "xl/workbook.xml"))

		// The selections, then the second insert.
		for (let k = 0; k < 3; k++) await session.undo()

		expect((await session.layout(sheet)).extensions?.drawings?.objects.map(object => object.control)).toEqual(["Region"])
		expect(text(unzipSync(await savedBytes(session)), "xl/slicerCaches/slicerCache1.xml")).toBe(
			text(first, "xl/slicerCaches/slicerCache1.xml")
		)
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))
		expect(await selected("Region")).toEqual([false, true])

		// A field without a slicer takes a cache of its own beside one that has.
		changeOf(await session.command(insert(["Region", "Date"])))

		const mixed = unzipSync(await savedBytes(session))

		expect(caches(mixed)).toEqual(["xl/slicerCaches/slicerCache1.xml", "xl/slicerCaches/slicerCache2.xml"])
		expect(text(mixed, "xl/slicerCaches/slicerCache2.xml")).toContain('name="Slicer_Date" sourceName="Date"')
		expect(text(mixed, "xl/workbook.xml")).not.toContain("Slicer_Region1")
		expect(await selected("Region 1")).toEqual([false, true])
		session.close()
	})

	it("brings a shared cache in step with its pivot table, as it was once undone", async () => {
		// The table filtered without its slicer: West hidden there, selected in the cache.
		const files: Record<string, Uint8Array> = unzipSync(pivotBook())

		files["xl/pivotTables/pivotTable1.xml"] = encodeUtf8(PIVOT_TABLE.replace('<item x="1"/>', '<item x="1" h="1"/>'))

		const { session, sheet } = await open(zipSync(files))

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))

		for (const name of ["Region", "Region 1"])
			expect((await session.query("slicer.get", { sheet, name }))?.items.map(item => item.selected)).toEqual([true, false])

		// The pivot cache is not written: no slicer cache was added to name it.
		expect(text(unzipSync(await savedBytes(session)), "xl/pivotCache/pivotCacheDefinition1.xml")).toBe(PIVOT_CACHE)
		await session.undo()
		expect(text(unzipSync(await savedBytes(session)), "xl/slicerCaches/slicerCache1.xml")).toBe(PIVOT_SLICER_CACHE)
		session.close()
	})

	it("leaves a shared cache's items beyond the field's shared items as they are", async () => {
		const files: Record<string, Uint8Array> = unzipSync(pivotBook())
		const cache = PIVOT_SLICER_CACHE.replace(
			/<items count="2">.*<\/items>/,
			'<items count="4"><i x="0" s="1"/><i x="1" s="1"/><i x="2"/><i x="3"/></items>'
		)

		files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(cache)

		const { session, sheet } = await open(zipSync(files))

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))

		const saved = unzipSync(await savedBytes(session))

		expect(text(saved, "xl/slicers/slicer2.xml")).toContain('cache="Slicer_Region1"')
		expect(text(saved, "xl/slicerCaches/slicerCache1.xml")).toBe(cache)
		session.close()
	})

	it("shares a slicer cache on a sheet that keeps its pivot tables from being filtered", async () => {
		const both = PIVOT_SLICER_CACHE.replace("</pivotTables>", '<pivotTable tabId="1" name="Q"/></pivotTables>')

		for (const cache of [PIVOT_SLICER_CACHE, both]) {
			const files: Record<string, Uint8Array> = unzipSync(pivotBook())
			const edit = (name: string, before: string, after: string): void => {
				files[name] = encodeUtf8(text(files, name).replace(before, after))
			}

			// Objects can be added, pivot tables not used.
			edit("xl/worksheets/sheet1.xml", "</sheetData>", '</sheetData><sheetProtection sheet="1"/>')
			edit(
				"xl/worksheets/_rels/sheet1.xml.rels",
				"</Relationships>",
				`${relationship("rId9", "pivotTable", "../pivotTables/pivotTable2.xml")}</Relationships>`
			)
			edit(
				"[Content_Types].xml",
				"</Types>",
				`<Override PartName="/xl/pivotTables/pivotTable2.xml" ContentType="${TYPES.pivotTable}"/></Types>`
			)
			files["xl/pivotTables/pivotTable2.xml"] = encodeUtf8(
				PIVOT_TABLE.replace('name="P"', 'name="Q"').replace('ref="E1:F4"', 'ref="H1:I4"')
			)
			files["xl/pivotTables/_rels/pivotTable2.xml.rels"] = files["xl/pivotTables/_rels/pivotTable1.xml.rels"] ?? new Uint8Array()
			files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(cache)

			const { session, sheet } = await open(zipSync(files))

			changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))
			expect((await session.query("slicer.get", { sheet, name: "Region 1" }))?.refusal).toEqual({
				reason: "protectedSheet",
				detail: "pivotTables"
			})

			const saved = unzipSync(await savedBytes(session))

			expect(Object.keys(saved).filter(name => name.startsWith("xl/slicerCaches/"))).toEqual(["xl/slicerCaches/slicerCache1.xml"])
			expect(text(saved, "xl/slicers/slicer2.xml")).toContain('<slicer name="Region 1" cache="Slicer_Region1" ')
			session.close()
		}
	})

	it("gives a slicer a cache of its own when the field's names another pivot table, lacks an item or cannot be used", async () => {
		for (const cache of [
			PIVOT_SLICER_CACHE.replace('name="P"', 'name="Q"'),
			PIVOT_SLICER_CACHE.replace('tabId="1"', 'tabId="2"'),
			// Also filters a pivot table the file lacks: no selection in it is taken.
			PIVOT_SLICER_CACHE.replace("</pivotTables>", '<pivotTable tabId="1" name="Q"/></pivotTables>'),
			PIVOT_SLICER_CACHE.replace('<items count="2"><i x="0" s="1"/>', '<items count="1">')
		]) {
			const files: Record<string, Uint8Array> = unzipSync(pivotBook())

			files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(cache)

			const { session, sheet } = await open(zipSync(files))

			changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))

			const slicer = await session.query("slicer.get", { sheet, name: "Region 1" })

			expect(slicer?.refusal).toBeNull()
			expect(slicer?.items.map(item => item.label)).toEqual(["East", "West"])
			expect(text(unzipSync(await savedBytes(session)), "xl/slicerCaches/slicerCache1.xml")).toBe(cache)
			session.close()
		}
	})

	it("leaves the other pivot tables alone when the slicer connected to them was deleted before", async () => {
		const { session, sheet } = await open(sharedPivotBook())
		const [slicer] = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		if (slicer === undefined) throw new Error("no slicer")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: slicer.key, stamp: slicer.stamp }] }))
		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region"], from: FROM }))

		const inserted = (await session.layout(sheet)).extensions?.drawings?.objects.find(object => object.kind === "slicer")?.control ?? ""

		changeOf(await session.command({ type: "slicer.select", sheet, name: inserted, keys: ["1"] }))

		const texts = tileTexts(await firstTile(session, sheet))

		// The file leaves Q's cells out: a filter would write them.
		expect(["1,4", "1,5", "1,7", "1,8"].map(key => texts.get(key) ?? "")).toEqual(["West", "27", "", ""])
		session.close()
	})

	it("inserts a timeline over a copy of the pivot cache marked as a timeline's, and filters by it", async () => {
		const { session, sheet } = await open(plainPivotBook())

		expect(refusalOf(await session.command({ type: "timeline.insert", sheet, row: 1, col: 4, field: "Region", from: FROM }))).toBe(
			"slicerUnavailable"
		)
		changeOf(await session.command({ type: "timeline.insert", sheet, row: 1, col: 4, field: "Date", from: FROM }))

		const timeline = await session.query("timeline.get", { sheet, name: "Date" })

		expect(timeline).toMatchObject({ refusal: null, selection: null, bounds: { start: 43831, end: 44196 } })

		changeOf(await session.command({ type: "timeline.select", sheet, name: "Date", range: { start: 43862, end: 43921 } }))
		expect(await pivotTexts(session, sheet)).toEqual(["East", "5", "West", "20", "Grand Total", "25"])

		const saved = await savedBytes(session)
		const files = unzipSync(saved)
		const copy = text(files, "xl/pivotCache/pivotCacheDefinition2.xml")

		expect(copy).toContain('<x15:timelinePivotCacheDefinition timelineData="1"/>')
		expect(copy).toContain('<x14:pivotCacheDefinition pivotCacheId="1"/>')
		expect(text(files, "xl/pivotCache/pivotCacheDefinition1.xml")).not.toContain("timelineData")
		expect(text(files, "xl/timelineCaches/timelineCache1.xml")).toContain('pivotCacheId="1"')

		const workbook = text(files, "xl/workbook.xml")

		expect(workbook).toContain('<definedName name="NativeTimeline_Date">#N/A</definedName>')
		expect(workbook).toMatch(/<x15:timelineCachePivotCaches><pivotCache [^>]*cacheId="1" r:id="rId\d+"\/>/)
		expect(workbook).toMatch(/<x15:timelineCacheRefs><x15:timelineCacheRef [^>]*r:id="rId\d+"\/>/)
		expect(text(files, "xl/worksheets/sheet1.xml")).toMatch(
			/<ext uri="\{7E03D99C-DC04-49d9-9315-930204A7B6E9\}"[^>]*><x15:timelineRefs>/
		)
		session.close()

		const again = await open(saved)

		expect((await again.session.query("timeline.get", { sheet: again.sheet, name: "Date" }))?.selection).toEqual({
			start: 43862,
			end: 43921
		})
		again.session.close()
	})

	it("gives a pivot table made after a timeline a cacheId other than the timeline cache's", async () => {
		const files: Record<string, Uint8Array> = unzipSync(plainPivotBook())

		for (const name of ["xl/workbook.xml", "xl/pivotTables/pivotTable1.xml"])
			files[name] = encodeUtf8(text(files, name).replace('cacheId="7"', 'cacheId="1"'))

		const { session, sheet } = await open(zipSync(files))

		changeOf(await session.command({ type: "timeline.insert", sheet, row: 1, col: 4, field: "Date", from: FROM }))
		changeOf(
			await session.command({
				type: "pivot.create",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 2 },
				target: null,
				layout: { rows: [0], cols: [], filters: [], values: [{ field: 2, fn: "sum" }], hidden: [] }
			})
		)

		const workbook = text(unzipSync(await savedBytes(session)), "xl/workbook.xml")
		const ids = [...workbook.matchAll(/<(?:\w+:)?pivotCache\b[^>]*?\bcacheId="(\d+)"/g)].map(match => match[1])

		expect(ids).toHaveLength(3)
		expect(new Set(ids).size).toBe(3)
		session.close()
	})
})

describe("tables a slicer reads", () => {
	const toRange = (sheet: number) => ({ type: "table.toRange" as const, sheet, row: 1, col: 0 })
	const resize = (sheet: number, startCol: number, endCol: number) => ({
		type: "table.resize" as const,
		sheet,
		row: 1,
		col: 0,
		range: { startRow: 0, startCol, endRow: 4, endCol }
	})
	const locked = { ok: false, refusal: { reason: "structureLocked", detail: "slicerSources" } }

	async function removeSlicer(session: SheetSessionApi, sheet: number): Promise<void> {
		const object = (await session.layout(sheet)).extensions?.drawings?.objects.find(candidate => candidate.kind === "slicer")

		if (object === undefined) throw new Error("no slicer")

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: [{ key: object.key, stamp: object.stamp }] }))
	}

	// The slicer's table on "Data", its frame and slicers part on a second sheet.
	function apart(): Uint8Array {
		return buildFixture({
			sheets: [
				{
					name: "Data",
					body: TABLE_BODY.replace('<drawing r:id="rId2"/>', ""),
					rels: relationship("rId1", "table", "../tables/table1.xml")
				},
				{
					name: "Board",
					body: '<sheetData/><drawing r:id="rId2"/>',
					rels:
						relationship("rId2", "drawing", "../drawings/drawing1.xml") +
						`<Relationship Id="rId3" Type="${MS_RELS}/slicer" Target="../slicers/slicer1.xml"/>`
				}
			],
			parts: {
				"xl/tables/table1.xml": { text: tablePart(""), type: TYPES.table },
				"xl/drawings/drawing1.xml": { text: drawing(SLICER_FRAME("Region", 0)), type: TYPES.drawing },
				"xl/slicers/slicer1.xml": { text: slicersPart("Region", "Slicer_Region"), type: "application/vnd.ms-excel.slicer+xml" },
				"xl/slicerCaches/slicerCache1.xml": { text: TABLE_SLICER_CACHE, type: TYPES.slicerCache }
			}
		})
	}

	it("keeps the table and the slicer's column while the slicer is shown, on its sheet or another", async () => {
		for (const [book, board] of [
			[tableSlicerBook(), 0],
			[apart(), 1]
		] as const) {
			const opened = await openFixture(book)
			const { session } = opened
			const sheet = opened.info.sheets[0]?.id ?? 0
			const before = unzipSync(await savedBytes(session))

			expect(await session.command(toRange(sheet))).toMatchObject(locked)
			expect(await session.command(resize(sheet, 1, 1))).toMatchObject(locked)
			expect(text(unzipSync(await savedBytes(session)), "xl/tables/table1.xml")).toBe(text(before, "xl/tables/table1.xml"))

			// The slicer deleted leaves its parts: they no longer hold the table.
			await removeSlicer(session, opened.info.sheets[board]?.id ?? 0)
			changeOf(await session.command(toRange(sheet)))
			session.close()
		}
	})

	it("leaves out a column no slicer filters by", async () => {
		const { session, sheet } = await open(tableSlicerBook())

		changeOf(await session.command(resize(sheet, 0, 0)))
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.refusal).toBeNull()
		session.close()
	})

	it("counts an inserted slicer until its insert is undone, and none of another table's", async () => {
		const { session, sheet } = await open(plainTableBook())

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 2, col: 0, fields: ["Region"], from: FROM }))
		expect(await session.command(toRange(sheet))).toMatchObject(locked)
		expect(await session.command(resize(sheet, 1, 1))).toMatchObject(locked)
		await session.undo()
		changeOf(await session.command(toRange(sheet)))
		session.close()

		const files: Record<string, Uint8Array> = unzipSync(tableSlicerBook())

		files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(TABLE_SLICER_CACHE.replace('tableId="3"', 'tableId="4"'))

		const others = await open(zipSync(files))

		changeOf(await others.session.command(toRange(others.sheet)))
		others.session.close()
	})

	it("counts a slicer shown inside a group", async () => {
		const files: Record<string, Uint8Array> = unzipSync(tableSlicerBook())
		const group =
			"<xdr:twoCellAnchor><xdr:from><xdr:col>8</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>0</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:from>" +
			"<xdr:to><xdr:col>11</xdr:col><xdr:colOff>0</xdr:colOff><xdr:row>9</xdr:row><xdr:rowOff>0</xdr:rowOff></xdr:to>" +
			'<xdr:grpSp><xdr:nvGrpSpPr><xdr:cNvPr id="2" name="Group"/><xdr:cNvGrpSpPr/></xdr:nvGrpSpPr><xdr:grpSpPr/>' +
			'<xdr:graphicFrame macro=""><xdr:nvGraphicFramePr><xdr:cNvPr id="3" name="Region"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr>' +
			'<xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm><a:graphic><a:graphicData uri="http://schemas.microsoft.com/office/drawing/2010/slicer">' +
			'<sle:slicer xmlns:sle="http://schemas.microsoft.com/office/drawing/2010/slicer" name="Region"/></a:graphicData></a:graphic></xdr:graphicFrame>' +
			"</xdr:grpSp><xdr:clientData/></xdr:twoCellAnchor>"

		files["xl/drawings/drawing1.xml"] = encodeUtf8(drawing(group))

		const { session, sheet } = await open(zipSync(files))

		expect(await session.command(toRange(sheet))).toMatchObject(locked)
		session.close()
	})
})

// --- Reading ---

describe("slicer lists", () => {
	const HIDE = `<x:ext uri="{470722E0-AACD-4C17-9CDC-17EF765DBC7E}" xmlns:x15="${X15}"><x15:slicerCacheHideItemsWithNoData/></x:ext>`

	// A book's slicer cache with `crossFilter` set, and its items without data hidden.
	function crossFiltered(book: Uint8Array, value: string | null, hide: boolean): Uint8Array {
		const files: Record<string, Uint8Array> = unzipSync(book)
		let cache = text(files, "xl/slicerCaches/slicerCache1.xml")

		if (value !== null) cache = cache.replace(/<(x15:tableSlicerCache|tabular)/, `<$1 crossFilter="${value}"`)
		if (hide)
			cache = cache.includes("</extLst>")
				? cache.replace("</extLst>", `${HIDE}</extLst>`)
				: cache.replace("</slicerCacheDefinition>", `<extLst>${HIDE}</extLst></slicerCacheDefinition>`)

		files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(cache)

		return zipSync(files)
	}

	async function listed(book: Uint8Array) {
		const { session, sheet } = await open(book)
		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		session.close()

		return {
			items: slicer?.items.map(item => [item.label, item.selected, item.data]),
			filtered: slicer?.filtered,
			...(slicer?.unlisted === undefined ? {} : { unlisted: slicer.unlisted.map(item => [item.label, item.selected]) })
		}
	}

	it("lists a table slicer's items without data as its cache asks", async () => {
		// West is not selected, and the other column lets only East's rows through.
		const book = tableSlicerBook(
			'<autoFilter ref="A1:B5"><filterColumn colId="0"><filters><filter val="East"/><filter val="North"/></filters></filterColumn>' +
				'<filterColumn colId="1"><filters><filter val="10"/><filter val="7"/></filters></filterColumn></autoFilter>'
		)

		expect(await listed(book)).toEqual({
			items: [
				["East", true, true],
				["North", true, false],
				["West", false, false]
			],
			filtered: true
		})
		expect(await listed(crossFiltered(book, "none", false))).toEqual({
			items: [
				["East", true, true],
				["North", true, true],
				["West", false, true]
			],
			filtered: true
		})

		for (const value of [null, "none"])
			expect(await listed(crossFiltered(book, value, true))).toEqual({
				items: [["East", true, true]],
				filtered: true,
				unlisted: [
					["North", true],
					["West", false]
				]
			})
	})

	it("selects an item a table slicer hides when a selection names it", async () => {
		const { session, sheet } = await open(
			crossFiltered(
				tableSlicerBook(
					'<autoFilter ref="A1:B5"><filterColumn colId="1"><filters><filter val="10"/><filter val="20"/></filters></filterColumn></autoFilter>'
				),
				null,
				true
			)
		)
		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer?.items.map(item => item.key)).toEqual(["east", "west"])
		expect(slicer?.unlisted).toEqual([{ key: "north", label: "North", selected: true, data: false }])

		// West toggled off.
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["east", "north"] }))
		expect(text(unzipSync(await savedBytes(session)), "xl/tables/table1.xml")).toContain(
			'<filterColumn colId="0"><filters><filter val="East"/><filter val="North"/></filters></filterColumn>'
		)
		session.close()
	})

	it("lists a pivot slicer's items without data as its cache asks", async () => {
		const files: Record<string, Uint8Array> = unzipSync(pivotBook())

		files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(PIVOT_SLICER_CACHE.replace('<i x="0" s="1"/>', '<i x="0" s="1" nd="1"/>'))

		const book = zipSync(files)

		expect((await listed(book)).items).toEqual([
			["West", true, true],
			["East", true, false]
		])
		expect((await listed(crossFiltered(book, "none", false))).items).toEqual([
			["East", true, true],
			["West", true, true]
		])

		// What the file marks as without data may have gained some since: dimmed, never left out.
		for (const value of [null, "none"])
			expect(await listed(crossFiltered(book, value, true))).toEqual({
				items: [
					["West", true, true],
					["East", true, false]
				],
				filtered: false
			})
	})

	it("keeps every item of a pivot slicer to pick from once a timeline gives those without data some", async () => {
		const files: Record<string, Uint8Array> = unzipSync(pivotBook())

		files["xl/slicerCaches/slicerCache1.xml"] = encodeUtf8(PIVOT_SLICER_CACHE.replace('<i x="0" s="1"/>', '<i x="0" s="1" nd="1"/>'))

		const { session, sheet } = await open(crossFiltered(zipSync(files), null, true))

		// East's first sale only.
		changeOf(await session.command({ type: "timeline.select", sheet, name: "Date", range: { start: 43845, end: 43845 } }))
		expect((await pivotTexts(session, sheet)).slice(0, 2)).toEqual(["East", "10"])

		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer?.items.map(item => item.label).sort()).toEqual(["East", "West"])
		session.close()
	})

	it("dims a listed item only no let-through row holds, past the list's limit too, and a blank only when no such row is blank", async () => {
		const rows = [`<row r="1">${inline("A1", "Region")}${inline("B1", "Kind")}</row>`]

		// East is first met in a row the other column's filter hides, then in one it lets through.
		rows.push(`<row r="2">${inline("A2", "East")}${inline("B2", "out")}</row>`)
		rows.push(`<row r="3">${inline("A3", "East")}${inline("B3", "in")}</row>`)
		rows.push(`<row r="4">${inline("A4", "West")}${inline("B4", "out")}</row>`)
		rows.push(`<row r="5"><c r="A5"/>${inline("B5", "out")}</row>`)

		const body = `<sheetData>${rows.join("")}</sheetData><drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
		const filter = '<autoFilter ref="A1:B5"><filterColumn colId="1"><filters><filter val="in"/></filters></filterColumn></autoFilter>'
		const files: Record<string, Uint8Array> = unzipSync(tableSlicerBook(filter))

		files["xl/worksheets/sheet1.xml"] = encodeUtf8(
			text(files, "xl/worksheets/sheet1.xml").replace(/<sheetData>[\s\S]*<\/tableParts>/, body)
		)
		files["xl/tables/table1.xml"] = encodeUtf8(
			text(files, "xl/tables/table1.xml").replace('<tableColumn id="2" name="Sales"/>', '<tableColumn id="2" name="Kind"/>')
		)

		const { session, sheet } = await open(zipSync(files))
		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer?.items.map(item => [item.label, item.data])).toEqual([
			["East", true],
			["West", false],
			[expect.any(String), false]
		])
		session.close()
	})

	it("marks an item a let-through row holds after the list is full", async () => {
		const rows = [
			`<row r="1">${inline("A1", "Region")}${inline("B1", "Kind")}</row>`,
			`<row r="2">${inline("A2", "East")}${inline("B2", "out")}</row>`
		]

		// Enough other values, all in hidden rows, to fill the list past East.
		for (let k = 0; k < 10_000; k++)
			rows.push(
				`<row r="${String(k + 3)}">${inline(`A${String(k + 3)}`, `V${String(k)}`)}${inline(`B${String(k + 3)}`, "out")}</row>`
			)

		const last = 10_003

		rows.push(`<row r="${String(last)}">${inline(`A${String(last)}`, "East")}${inline(`B${String(last)}`, "in")}</row>`)

		const body = `<sheetData>${rows.join("")}</sheetData><drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts>`
		const ref = `A1:B${String(last)}`
		const files: Record<string, Uint8Array> = unzipSync(
			tableSlicerBook(
				`<autoFilter ref="${ref}"><filterColumn colId="1"><filters><filter val="in"/></filters></filterColumn></autoFilter>`
			)
		)

		files["xl/worksheets/sheet1.xml"] = encodeUtf8(
			text(files, "xl/worksheets/sheet1.xml").replace(/<sheetData>[\s\S]*<\/tableParts>/, body)
		)
		files["xl/tables/table1.xml"] = encodeUtf8(text(files, "xl/tables/table1.xml").replace('ref="A1:B5"', `ref="${ref}"`))

		const { session, sheet } = await open(zipSync(files))
		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect(slicer?.more).toBe(true)
		expect(slicer?.items.find(item => item.label === "East")?.data).toBe(true)
		session.close()
	})
})
