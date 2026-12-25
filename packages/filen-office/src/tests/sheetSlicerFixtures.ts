import { unzipSync, zipSync } from "fflate"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { buildFixture, type Fixture } from "./xlsxWriteFixtures"

// Workbooks with slicers and timelines as Excel writes them: a table slicer's, and a pivot slicer's with a timeline.

const SML = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
export const X15 = "http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"
export const MS_RELS = "http://schemas.microsoft.com/office/2007/relationships"
const MS_RELS_2011 = "http://schemas.microsoft.com/office/2011/relationships"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

export function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

export function text(files: Record<string, Uint8Array>, name: string): string {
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

export function drawing(frames: string): string {
	return `${DECLARATION}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${frames}</xdr:wsDr>`
}

export const SLICER_FRAME = (name: string, row: number): string =>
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

export const TABLE_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}<c r="B2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}<c r="B3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "North")}<c r="B4"><v>5</v></c></row>` +
	`<row r="5">${inline("A5", "East")}<c r="B5"><v>7</v></c></row>` +
	'</sheetData><drawing r:id="rId2"/><tableParts count="1"><tablePart r:id="rId1"/></tableParts>'

export function tablePart(filter: string): string {
	return (
		`${DECLARATION}<table xmlns="${SML}" id="3" name="Sales" displayName="Sales" ref="A1:B5">${filter}` +
		'<tableColumns count="2"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Sales"/></tableColumns>' +
		'<tableStyleInfo name="TableStyleMedium2" showFirstColumn="0" showLastColumn="0" showRowStripes="1" showColumnStripes="0"/></table>'
	)
}

export const TABLE_SLICER_CACHE =
	`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="Slicer_Region" sourceName="Region">` +
	`<extLst><x:ext uri="{2F2917AC-EB37-4324-AD4E-5DD8C200BD13}" xmlns:x15="${X15}"><x15:tableSlicerCache tableId="3" column="1"/></x:ext></extLst></slicerCacheDefinition>`

export function slicersPart(name: string, cache: string): string {
	return `${DECLARATION}<slicers xmlns="${X14}"><slicer name="${name}" cache="${cache}" caption="Region" columnCount="2" rowHeight="241300" style="SlicerStyleLight2"/></slicers>`
}

export function withRelationships(fixture: Fixture, workbook: string): Uint8Array {
	const built: Record<string, Uint8Array> = unzipSync(buildFixture(fixture))

	built["xl/_rels/workbook.xml.rels"] = encodeUtf8(
		text(built, "xl/_rels/workbook.xml.rels").replace("</Relationships>", `${workbook}</Relationships>`)
	)

	return zipSync(built)
}

export function tableSlicerBook(filter = '<autoFilter ref="A1:B5"/>'): Uint8Array {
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

export const PIVOT_BODY =
	"<sheetData>" +
	`<row r="1">${inline("A1", "Region")}${inline("B1", "Date")}${inline("C1", "Sales")}</row>` +
	`<row r="2">${inline("A2", "East")}<c r="B2" s="1"><v>43845</v></c><c r="C2"><v>10</v></c></row>` +
	`<row r="3">${inline("A3", "West")}<c r="B3" s="1"><v>43871</v></c><c r="C3"><v>20</v></c></row>` +
	`<row r="4">${inline("A4", "East")}<c r="B4" s="1"><v>43895</v></c><c r="C4"><v>5</v></c></row>` +
	`<row r="5">${inline("A5", "West")}<c r="B5" s="1"><v>43941</v></c><c r="C5"><v>7</v></c></row>` +
	'</sheetData><drawing r:id="rId2"/>'

export const PIVOT_CACHE =
	`${DECLARATION}<pivotCacheDefinition xmlns="${SML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" refreshedVersion="8" recordCount="4">` +
	'<cacheSource type="worksheet"><worksheetSource ref="A1:C5" sheet="Data"/></cacheSource><cacheFields count="3">' +
	'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>' +
	'<cacheField name="Date" numFmtId="14"><sharedItems containsSemiMixedTypes="0" containsNonDate="0" containsDate="1" containsString="0" minDate="2020-01-15T00:00:00" maxDate="2020-04-21T00:00:00"/></cacheField>' +
	'<cacheField name="Sales" numFmtId="0"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="5" maxValue="20"/></cacheField>' +
	"</cacheFields></pivotCacheDefinition>"

export const PIVOT_TABLE =
	`${DECLARATION}<pivotTableDefinition xmlns="${SML}" name="P" cacheId="7" dataCaption="Values" applyNumberFormats="0" applyBorderFormats="0" applyFontFormats="0" applyPatternFormats="0" applyAlignmentFormats="0" applyWidthHeightFormats="1" updatedVersion="8" minRefreshableVersion="3" useAutoFormatting="1" itemPrintTitles="1" createdVersion="8" indent="0" outline="1" outlineData="1" multipleFieldFilters="0">` +
	'<location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="3">' +
	'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
	'<pivotField numFmtId="0" showAll="0"/><pivotField dataField="1" showAll="0"/></pivotFields>' +
	'<rowFields count="1"><field x="0"/></rowFields><rowItems count="3"><i><x/></i><i><x v="1"/></i><i t="grand"><x/></i></rowItems>' +
	'<colItems count="1"><i/></colItems><dataFields count="1"><dataField name="Sum of Sales" fld="2" baseField="0" baseItem="0"/></dataFields>' +
	'<pivotTableStyleInfo name="PivotStyleLight16" showRowHeaders="1" showColHeaders="1" showRowStripes="0" showColStripes="0" showLastColumn="1"/></pivotTableDefinition>'

export const PIVOT_SLICER_CACHE =
	`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="Slicer_Region1" sourceName="Region">` +
	'<pivotTables><pivotTable tabId="1" name="P"/></pivotTables><data><tabular pivotCacheId="1"><items count="2"><i x="0" s="1"/><i x="1" s="1"/></items></tabular></data></slicerCacheDefinition>'

const TIMELINE_CACHE =
	`${DECLARATION}<timelineCacheDefinition xmlns="${X15}" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" mc:Ignorable="x" xmlns:x="${SML}" name="NativeTimeline_Date" sourceName="Date">` +
	'<pivotTables><pivotTable tabId="1" name="P"/></pivotTables>' +
	'<state minimalRefreshVersion="6" lastRefreshVersion="6" pivotCacheId="1" filterType="unknown"><bounds startDate="2020-01-01T00:00:00" endDate="2021-01-01T00:00:00"/></state></timelineCacheDefinition>'

function timelinesPart(level: number): string {
	return `${DECLARATION}<timelines xmlns="${X15}"><timeline name="Date" cache="NativeTimeline_Date" caption="Date" level="${String(level)}" selectionLevel="${String(level)}" scrollPosition="2020-01-01T00:00:00"/></timelines>`
}

// `level`: the timeline's (0 years, 1 quarters, 2 months, 3 days).
export function pivotBook(level = 2): Uint8Array {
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
				"xl/timelines/timeline1.xml": { text: timelinesPart(level), type: "application/vnd.ms-excel.timeline+xml" },
				"xl/slicerCaches/slicerCache1.xml": { text: PIVOT_SLICER_CACHE, type: TYPES.slicerCache },
				"xl/timelineCaches/timelineCache1.xml": { text: TIMELINE_CACHE, type: TYPES.timelineCache }
			}
		},
		relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml") +
			`<Relationship Id="rId91" Type="${MS_RELS}/slicerCache" Target="slicerCaches/slicerCache1.xml"/>` +
			`<Relationship Id="rId92" Type="${MS_RELS_2011}/timelineCache" Target="timelineCaches/timelineCache1.xml"/>`
	)
}
