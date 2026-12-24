import { describe, expect, it } from "vitest"
import { unzipSync } from "fflate"
import type { SheetSessionApi } from "../core/sheet/protocol"
import type { SheetDrawingObject } from "../core/xlsx/drawings/feature"
import { cacheFieldCells, cacheFieldDates, cacheFieldKeys, readPivotDefinition, refreshingCache } from "../core/xlsx/pivot/parts"
import { readSlicerCache, readSlicers, readTimelineCache, readTimelines, serialIso } from "../core/xlsx/slicers/parts"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { settle } from "./sheetNotesFixtures"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { cells, changeOf, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { SML, buildFixture } from "./xlsxWriteFixtures"

// What a pivot cache's attributes hold, read as the cells hold it: d items as the cells' serials to the last bit,
// text with its _xHHHH_ escapes (a line break is _x000a_), and refreshOnLoad set once.

const X14 = "http://schemas.microsoft.com/office/spreadsheetml/2009/9/main"
const X15 = "http://schemas.microsoft.com/office/spreadsheetml/2010/11/main"
const MS_RELS = "http://schemas.microsoft.com/office/2007/relationships"
const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const TABLE_PART = "xl/pivotTables/pivotTable1.xml"
const CACHE_PART = "xl/pivotCache/pivotCacheDefinition1.xml"

function inline(ref: string, value: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`
}

function numeric(ref: string, value: number): string {
	return `<c r="${ref}"><v>${String(value)}</v></c>`
}

function cacheOf(fields: string, attributes = ""): string {
	return (
		`${DECLARATION}<pivotCacheDefinition xmlns="${SML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"${attributes} refreshedVersion="8" recordCount="3">` +
		`<cacheSource type="worksheet"><worksheetSource ref="A1:B4" sheet="Data"/></cacheSource><cacheFields count="2">${fields}</cacheFields></pivotCacheDefinition>`
	)
}

function field(name: string, items: string): string {
	return `<cacheField name="${name}" numFmtId="0"><sharedItems>${items}</sharedItems></cacheField>`
}

const SALES = '<cacheField name="Sales" numFmtId="0"><sharedItems/></cacheField>'

interface PivotBook {
	// The key column's header and its three cells (sales 1, 4 and 4), as markup.
	readonly header: string
	readonly keys: readonly [string, string, string]
	readonly cache: string
	readonly records?: string
	// The rows' first and second item, the second hidden.
	readonly hidden?: boolean
	readonly dataName?: string
	readonly root?: string
	readonly parts?: Readonly<Record<string, { readonly text: string; readonly type: string }>>
	readonly sheetRels?: string
	// The sheet's drawing, as frames.
	readonly frames?: string
	readonly workbookRels?: string
	readonly dataField?: number
	readonly date1904?: boolean
}

// A pivot table of Sales by the key column at E1, over A1:B4.
function pivotBook(book: PivotBook): Uint8Array {
	const [first, second, third] = book.keys
	const table =
		`${DECLARATION}<pivotTableDefinition xmlns="${SML}" name="P" cacheId="7" dataCaption="Values"${book.root ?? ""}>` +
		'<location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="2">' +
		`<pivotField axis="axisRow" showAll="0"${book.dataField === 0 ? ' dataField="1"' : ""}><items count="3"><item x="0"/><item${book.hidden === true ? ' h="1"' : ""} x="1"/><item t="default"/></items></pivotField>` +
		'<pivotField dataField="1" showAll="0"/></pivotFields><rowFields count="1"><field x="0"/></rowFields>' +
		`<dataFields count="1"><dataField name="${book.dataName ?? "Total"}" fld="${String(book.dataField ?? 1)}" baseField="0" baseItem="0"/></dataFields></pivotTableDefinition>`

	return buildFixture({
		sheets: [
			{
				name: "Data",
				body:
					`<sheetData><row r="1">${inline("A1", book.header)}${inline("B1", "Sales")}</row>` +
					`<row r="2">${first}${numeric("B2", 1)}</row><row r="3">${second}${numeric("B3", 4)}</row><row r="4">${third}${numeric("B4", 4)}</row></sheetData>${book.frames === undefined ? "" : '<drawing r:id="rId2"/>'}`,
				rels:
					relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml") +
					(book.frames === undefined ? "" : relationship("rId2", "drawing", "../drawings/drawing1.xml")) +
					(book.sheetRels ?? "")
			}
		],
		workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
		workbookRelationships:
			relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml") + (book.workbookRels ?? ""),
		parts: {
			[CACHE_PART]: { text: book.cache, type: TYPES.pivotCache },
			[TABLE_PART]: { text: table, type: TYPES.pivotTable },
			"xl/pivotTables/_rels/pivotTable1.xml.rels": {
				text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
				type: TYPES.relationships
			},
			...(book.frames !== undefined && {
				"xl/drawings/drawing1.xml": {
					text: `${DECLARATION}<xdr:wsDr xmlns:xdr="http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">${book.frames}</xdr:wsDr>`,
					type: TYPES.drawing
				}
			}),
			...(book.records !== undefined && {
				"xl/pivotCache/pivotCacheRecords1.xml": {
					text: `${DECLARATION}<pivotCacheRecords xmlns="${SML}" count="3">${book.records}</pivotCacheRecords>`,
					type: "application/vnd.openxmlformats-officedocument.spreadsheetml.pivotCacheRecords+xml"
				},
				"xl/pivotCache/_rels/pivotCacheDefinition1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheRecords", "pivotCacheRecords1.xml")),
					type: TYPES.relationships
				}
			}),
			...book.parts
		}
	})
}

async function open(bytes: Uint8Array): Promise<{ session: SheetSessionApi; sheet: number }> {
	const { session, info } = await openFixture(bytes)

	return { session, sheet: info.sheets[0]?.id ?? 0 }
}

// The pivot table's cells: E and F of the first rows.
async function shown(session: SheetSessionApi, sheet: number): Promise<string[]> {
	const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
	const texts = tiles[0] === undefined ? new Map<string, string>() : tileTexts(tiles[0])

	return [0, 1, 2, 3].flatMap(row => [4, 5].map(col => texts.get(`${String(row)},${String(col)}`) ?? ""))
}

// The sheet's drawing objects, once its drawing part is read.
async function drawn(session: SheetSessionApi, sheet: number): Promise<readonly SheetDrawingObject[]> {
	await session.layout(sheet)
	await settle()

	return (await session.layout(sheet)).extensions?.drawings?.objects ?? []
}

async function savedPart(session: SheetSessionApi, name: string): Promise<string> {
	return decodeUtf8(unzipSync(await savedBytes(session))[name] ?? new Uint8Array(0))
}

function dates(values: readonly string[]): Uint8Array {
	return encodeUtf8(cacheOf(field("When", values.map(value => `<d v="${value}"/>`).join("")) + SALES))
}

function serials(values: readonly string[], date1904: boolean): number[] {
	return cacheFieldCells(dates(values), 0, date1904).cells.map(cell => cell.number)
}

describe("dates in a pivot cache", () => {
	it("gives every minute of a day the serial its cell holds", () => {
		const minutes = Array.from({ length: 1440 }, (_, minute) => minute)
		const time = (minute: number): string =>
			`${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}:00`
		const day = dates(minutes.map(minute => `2023-03-15T${time(minute)}`))

		expect(cacheFieldKeys(day, false).keys[0]).toEqual(minutes.map(minute => `n${String(45000 + minute / 1440)}`))
		expect(cacheFieldKeys(day, true).keys[0]).toEqual(minutes.map(minute => `n${String(45000 - 1462 + minute / 1440)}`))
	})

	it("counts days before March 1900 from 1899-12-30, as Excel writes them", () => {
		const values = [
			"1899-12-30T00:00:00",
			"1899-12-30T06:30:00",
			"1899-12-31T12:00:00",
			"1900-02-27T12:00:00",
			"1900-02-28T00:00:00",
			"1900-03-01T06:00:00"
		]

		expect(serials(values, false)).toEqual([0, 6.5 / 24, 1.5, 59.5, 60, 61.25])
		expect(cacheFieldDates(dates(values), false)[0]).toEqual({ start: 0, end: 61 })
	})

	it("counts the 1904 system's from 1904-01-01", () => {
		expect(serials(["1904-01-01T06:30:00", "1904-01-02T12:00:00"], true)).toEqual([6.5 / 24, 1.5])
	})

	it("reads a timeline's dates back as they are written, in both date systems", () => {
		for (const date1904 of [false, true])
			for (const start of [1, 59, 61, 43831]) {
				const cache = readTimelineCache(
					"t.xml",
					encodeUtf8(
						`<timelineCacheDefinition xmlns="${X15}" name="T" sourceName="Date"><state filterType="unknown"><bounds startDate="${serialIso(start, date1904)}" endDate="${serialIso(start + 400, date1904)}"/></state></timelineCacheDefinition>`
					),
					date1904
				)

				expect(cache?.bounds).toEqual({ start, end: start + 400 })
			}
	})

	it("keeps a hidden time and a hidden date-time out of a refreshed table", async () => {
		for (const [iso, serial] of [
			["1899-12-30T06:30:00", 6.5 / 24],
			["2023-03-15T00:02:00", 45000 + 2 / 1440]
		] as const) {
			const { session, sheet } = await open(
				pivotBook({
					header: "When",
					keys: [numeric("A2", 0.25), numeric("A3", serial), numeric("A4", 0.25)],
					cache: cacheOf(field("When", `<d v="1899-12-30T06:00:00"/><d v="${iso}"/>`) + SALES),
					hidden: true
				})
			)

			changeOf(await session.command({ type: "pivot.refresh", sheet, part: TABLE_PART }))
			expect((await shown(session, sheet)).slice(2, 6)).toEqual(["0.25", "5", "Grand Total", "5"])
			session.close()
		}
	})

	it("sums durations of the records for GETPIVOTDATA", async () => {
		const { session, sheet } = await open(
			pivotBook({
				header: "Hours",
				keys: [numeric("A2", 0.25), numeric("A3", 0.5), numeric("A4", 1.5)],
				cache: cacheOf(
					field("Hours", '<d v="1899-12-30T06:00:00"/><d v="1899-12-30T12:00:00"/><d v="1899-12-31T12:00:00"/>') + SALES
				),
				records: '<r><x v="0"/><n v="1"/></r><r><x v="1"/><n v="4"/></r><r><x v="2"/><n v="4"/></r>',
				dataField: 0
			})
		)

		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[8, 0, '=GETPIVOTDATA("Total",$E$1)'],
					[9, 0, '=GETPIVOTDATA("Total",$E$1,"Hours",0.5)']
				])
			})
		)

		const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
		const texts = tiles[0] === undefined ? new Map<string, string>() : tileTexts(tiles[0])

		expect([texts.get("8,0"), texts.get("9,0")]).toEqual(["2.25", "0.5"])
		session.close()
	})
})

describe("escaped text in a pivot cache", () => {
	const escaped = (options: Partial<PivotBook> = {}): Uint8Array =>
		pivotBook({
			header: "Region&#10;Name",
			keys: [inline("A2", "East"), inline("A3", "South&#10;East"), inline("A4", "East")],
			cache: cacheOf(field("Region_x000a_Name", '<s v="East"/><s v="South_x000a_East"/>') + SALES),
			...options
		})

	it("refreshes a table whose header and hidden item hold a line break", async () => {
		const { session, sheet } = await open(escaped({ hidden: true, dataName: "Total_x000a_sales" }))

		expect((await session.query("pivot.get", { sheet, part: TABLE_PART }))?.layout.hidden).toEqual([
			{ field: 0, keys: ["ssouth\neast"] }
		])
		changeOf(await session.command({ type: "pivot.refresh", sheet, part: TABLE_PART }))
		expect((await shown(session, sheet)).slice(1, 6)).toEqual(["Total\nsales", "East", "5", "Grand Total", "5"])
		session.close()
	})

	it("reads the plain line breaks earlier versions wrote the same", async () => {
		const { session, sheet } = await open(
			escaped({ hidden: true, cache: cacheOf(field("Region&#10;Name", '<s v="East"/><s v="South&#10;East"/>') + SALES) })
		)

		changeOf(await session.command({ type: "pivot.refresh", sheet, part: TABLE_PART }))
		expect((await shown(session, sheet)).slice(2, 6)).toEqual(["East", "5", "Grand Total", "5"])
		session.close()
	})

	it("writes text as Excel escapes it when the table is written again, a literal _xHHHH_ kept", async () => {
		const { session, sheet } = await open(
			pivotBook({
				header: "_x005F_x0041_&#10;Name",
				keys: [inline("A2", "_x005F_x0042_"), inline("A3", "South&#10;East"), inline("A4", "_x005F_x0042_")],
				cache: cacheOf(field("_x005F_x0041__x000a_Name", '<s v="_x005F_x0042_"/><s v="South_x000a_East"/>') + SALES),
				root: ' grandTotalCaption="All_x000a_of it"'
			})
		)
		const info = await session.query("pivot.get", { sheet, part: TABLE_PART })

		expect(info?.fields.map(entry => entry.name)).toEqual(["_x0041_\nName", "Sales"])
		expect(info?.rewriteRefusal).toBeNull()
		changeOf(
			await session.command({
				type: "pivot.update",
				sheet,
				part: TABLE_PART,
				layout: {
					rows: [0],
					cols: [],
					filters: [],
					values: [{ field: 1, fn: "sum", name: "Total_x0043_\nsales" }],
					hidden: [{ field: 0, keys: ["ssouth\neast"] }]
				}
			})
		)

		const after = await shown(session, sheet)
		const saved = await savedBytes(session)
		const cache = decodeUtf8(unzipSync(saved)[CACHE_PART] ?? new Uint8Array(0))
		const table = decodeUtf8(unzipSync(saved)[TABLE_PART] ?? new Uint8Array(0))

		expect(after.slice(2, 6)).toEqual(["_x0042_", "5", "All\nof it", "5"])
		expect(cache).toContain('<cacheField name="_x005F_x0041__x000a_Name"')
		expect(cache).toContain('<s v="_x005F_x0042_"/><s v="South_x000a_East"/>')
		expect(table).toContain('<dataField name="Total_x005F_x0043__x000a_sales"')
		expect(table).toContain('grandTotalCaption="All_x000a_of it"')
		session.close()

		const again = await open(saved)

		changeOf(await again.session.command({ type: "pivot.refresh", sheet: again.sheet, part: TABLE_PART }))
		expect(await shown(again.session, again.sheet)).toEqual(after)
		again.session.close()
	})

	it("lists and selects a slicer over such a field", async () => {
		const { session, sheet } = await open(
			escaped({
				sheetRels: `<Relationship Id="rId3" Type="${MS_RELS}/slicer" Target="../slicers/slicer1.xml"/>`,
				workbookRels: `<Relationship Id="rId91" Type="${MS_RELS}/slicerCache" Target="slicerCaches/slicerCache1.xml"/>`,
				parts: {
					"xl/slicers/slicer1.xml": {
						text: `${DECLARATION}<slicers xmlns="${X14}"><slicer name="Region" cache="Slicer_Region" caption="Region_x000a_Name" rowHeight="241300"/></slicers>`,
						type: "application/vnd.ms-excel.slicer+xml"
					},
					"xl/slicerCaches/slicerCache1.xml": {
						text:
							`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" name="Slicer_Region" sourceName="Region_x000a_Name"><pivotTables><pivotTable tabId="1" name="P"/></pivotTables>` +
							'<data><tabular pivotCacheId="1"><items count="2"><i x="0" s="1"/><i x="1" s="1"/></items></tabular></data></slicerCacheDefinition>',
						type: TYPES.slicerCache
					}
				}
			})
		)
		const slicer = await session.query("slicer.get", { sheet, name: "Region" })

		expect([slicer?.refusal, slicer?.caption, slicer?.items.map(item => item.label)]).toEqual([
			null,
			"Region\nName",
			["East", "South\nEast"]
		])
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))
		expect((await shown(session, sheet)).slice(2, 6)).toEqual(["South\nEast", "4", "Grand Total", "4"])
		session.close()
	})

	it("reads a timeline's field and caption", () => {
		const cache = `<timelineCacheDefinition xmlns="${X15}" name="T" sourceName="Order_x000a_date"/>`
		const view = `<timelines xmlns="${X15}"><timeline name="T" cache="T" caption="Order_x000a_date"/></timelines>`

		expect(readTimelineCache("t.xml", encodeUtf8(cache), false)?.sourceName).toBe("Order\ndate")
		expect(readTimelines(encodeUtf8(view))[0]?.caption).toBe("Order\ndate")
	})

	// A slicer and a timeline over the field, named `inPart` in their parts and `inFrame` in the drawing's frames.
	const namedViews = (inPart: string, inFrame: string, kinds: readonly ("slicer" | "timeline")[]): Partial<PivotBook> => {
		const tables = '<pivotTables><pivotTable tabId="1" name="P"/></pivotTables>'
		const slicer = kinds.includes("slicer")
		const timeline = kinds.includes("timeline")

		return {
			sheetRels:
				(slicer ? `<Relationship Id="rId3" Type="${MS_RELS}/slicer" Target="../slicers/slicer1.xml"/>` : "") +
				(timeline
					? '<Relationship Id="rId4" Type="http://schemas.microsoft.com/office/2011/relationships/timeline" Target="../timelines/timeline1.xml"/>'
					: ""),
			frames:
				(slicer ? frame("http://schemas.microsoft.com/office/drawing/2010/slicer", "slicer", inFrame) : "") +
				(timeline ? frame("http://schemas.microsoft.com/office/drawing/2012/timeslicer", "timeslicer", inFrame) : ""),
			parts: {
				...(slicer && {
					"xl/slicers/slicer1.xml": {
						text: `${DECLARATION}<slicers xmlns="${X14}"><slicer name="${inPart}" cache="Slicer_Region" rowHeight="241300"/></slicers>`,
						type: "application/vnd.ms-excel.slicer+xml"
					},
					"xl/slicerCaches/slicerCache1.xml": {
						text:
							`${DECLARATION}<slicerCacheDefinition xmlns="${X14}" name="Slicer_Region" sourceName="Region_x000a_Name">${tables}` +
							'<data><tabular pivotCacheId="1"><items count="2"><i x="0" s="1"/><i x="1" s="1"/></items></tabular></data></slicerCacheDefinition>',
						type: TYPES.slicerCache
					}
				}),
				...(timeline && {
					"xl/timelines/timeline1.xml": {
						text: `${DECLARATION}<timelines xmlns="${X15}"><timeline name="${inPart}" cache="NativeTimeline_Region"/></timelines>`,
						type: "application/vnd.ms-excel.timeline+xml"
					},
					"xl/timelineCaches/timelineCache1.xml": {
						text:
							`${DECLARATION}<timelineCacheDefinition xmlns="${X15}" name="NativeTimeline_Region" sourceName="Region_x000a_Name">${tables}` +
							'<state filterType="unknown"><bounds startDate="2024-01-01T00:00:00" endDate="2025-01-01T00:00:00"/></state></timelineCacheDefinition>',
						type: "application/vnd.ms-excel.timelineCache+xml"
					}
				})
			}
		}
	}

	function frame(uri: string, element: string, name: string): string {
		return (
			'<xdr:absoluteAnchor><xdr:pos x="0" y="0"/><xdr:ext cx="1828800" cy="1828800"/><xdr:graphicFrame macro=""><xdr:nvGraphicFramePr>' +
			`<xdr:cNvPr id="2" name="${name}"/><xdr:cNvGraphicFramePr/></xdr:nvGraphicFramePr><xdr:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/></xdr:xfrm>` +
			`<a:graphic><a:graphicData uri="${uri}"><v:${element} xmlns:v="${uri}" name="${name}"/></a:graphicData></a:graphic></xdr:graphicFrame><xdr:clientData/></xdr:absoluteAnchor>`
		)
	}

	// Excel escapes the part's name alone; earlier versions of this app wrote the escape in the frame too.
	it.each([
		["Region_x000a_Name", "Region&#10;Name"],
		["Region_x000a_Name", "Region_x000a_Name"],
		["_x005F_x0041_ Name", "_x0041_ Name"]
	])("finds the slicer and timeline named %s in their parts by the frame's %s", async (inPart, inFrame) => {
		for (const kind of ["slicer", "timeline"] as const) {
			const { session, sheet } = await open(escaped(namedViews(inPart, inFrame, [kind])))
			const objects = await drawn(session, sheet)
			const name = objects[0]?.control ?? ""

			expect(objects.map(object => object.kind)).toEqual([kind])
			expect((await session.query("pivot.get", { sheet, part: TABLE_PART }))?.rewriteRefusal).toEqual({
				reason: "pivotUnsupported",
				detail: "slicer"
			})
			expect(
				await session.command({
					type: "pivot.update",
					sheet,
					part: TABLE_PART,
					layout: { rows: [0], cols: [], filters: [], values: [{ field: 1, fn: "sum", name: "Total" }], hidden: [] }
				})
			).toMatchObject({ refusal: { reason: "pivotUnsupported", detail: "slicer" } })

			if (kind === "slicer") {
				const slicer = await session.query("slicer.get", { sheet, name })

				expect([slicer?.refusal, slicer?.items.map(item => item.label)]).toEqual([null, ["East", "South\nEast"]])
				changeOf(await session.command({ type: "slicer.select", sheet, name, keys: ["1"] }))
				expect((await shown(session, sheet)).slice(2, 6)).toEqual(["South\nEast", "4", "Grand Total", "4"])
			} else {
				const timeline = await session.query("timeline.get", { sheet, name })

				expect([timeline?.refusal, timeline?.bounds]).toEqual([null, { start: 45292, end: 45658 }])
				changeOf(await session.command({ type: "timeline.select", sheet, name, range: { start: 45292, end: 45322 } }))
			}

			session.close()
		}
	})

	const FROM = { row: 6, rowOff: 0, col: 6, colOff: 0 }

	it("names an inserted slicer the same in its part and its frame", async () => {
		const { session, sheet } = await open(
			escaped({
				header: "_x005F_x0041__x0001_Name",
				cache: cacheOf(field("_x005F_x0041__x0001_Name", '<s v="East"/><s v="South_x000a_East"/>') + SALES)
			})
		)

		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["_x0041_\u0001Name"], from: FROM }))

		const saved = await savedBytes(session)
		const files = unzipSync(saved)

		session.close()
		expect(decodeUtf8(files["xl/slicers/slicer1.xml"] ?? new Uint8Array(0))).toContain('name="_x005F_x0041_ Name"')
		expect(decodeUtf8(files["xl/drawings/drawing1.xml"] ?? new Uint8Array(0))).toContain(' name="_x0041_ Name"/>')

		const again = await open(saved)
		const name = (await drawn(again.session, again.sheet))[0]?.control ?? ""

		changeOf(await again.session.command({ type: "slicer.select", sheet: again.sheet, name, keys: ["0"] }))
		expect((await shown(again.session, again.sheet)).slice(2, 6)).toEqual(["East", "5", "Grand Total", "5"])
		again.session.close()
	})

	it("inserts a slicer over such a field of a pivot table, its field and caption escaped", async () => {
		const { session, sheet } = await open(escaped())
		const source = await session.query("slicer.source", { sheet, row: 1, col: 4 })

		expect(source?.fields).toEqual(["Region\nName"])
		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 4, fields: ["Region\nName"], from: FROM }))
		changeOf(await session.command({ type: "slicer.select", sheet, name: "Region Name", keys: ["0"] }))
		expect((await shown(session, sheet)).slice(2, 6)).toEqual(["East", "5", "Grand Total", "5"])

		const files = unzipSync(await savedBytes(session))
		const views = files["xl/slicers/slicer1.xml"] ?? new Uint8Array(0)

		expect(decodeUtf8(files["xl/slicerCaches/slicerCache1.xml"] ?? new Uint8Array(0))).toContain('sourceName="Region_x000a_Name"')
		expect(decodeUtf8(views)).toContain('caption="Region_x000a_Name"')
		expect(readSlicers(views)[0]).toMatchObject({ name: "Region Name", caption: "Region\nName" })
		session.close()
	})

	it("inserts a slicer over a table column holding a line break, its field escaped once", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						`<sheetData><row r="1">${inline("A1", "Net&#10;price")}</row><row r="2">${numeric("A2", 1)}</row><row r="3">${numeric("A3", 2)}</row></sheetData>` +
						'<tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": {
					text: `${DECLARATION}<table xmlns="${SML}" id="3" name="T" displayName="T" ref="A1:A3"><autoFilter ref="A1:A3"/><tableColumns count="1"><tableColumn id="1" name="Net_x000a_price"/></tableColumns></table>`,
					type: TYPES.table
				}
			}
		})
		const sheet = info.sheets[0]?.id ?? 0

		expect((await session.query("slicer.source", { sheet, row: 1, col: 0 }))?.fields).toEqual(["Net\nprice"])
		changeOf(await session.command({ type: "slicer.insert", sheet, row: 1, col: 0, fields: ["Net\nprice"], from: FROM }))

		const cache = unzipSync(await savedBytes(session))["xl/slicerCaches/slicerCache1.xml"] ?? new Uint8Array(0)

		expect(decodeUtf8(cache)).toContain('sourceName="Net_x000a_price"')
		expect(readSlicerCache("s.xml", cache)?.sourceName).toBe("Net\nprice")
		session.close()
	})
})

describe("a cache set to refresh on load", () => {
	it("carries refreshOnLoad once, whatever it said, and saves", async () => {
		const field0 = field("Region", '<s v="East"/><s v="West"/>')

		for (const value of [undefined, "0", "false", "1"]) {
			const { session, sheet } = await open(
				pivotBook({
					header: "Region",
					keys: [inline("A2", "East"), inline("A3", "West"), inline("A4", "East")],
					cache: cacheOf(field0 + SALES, value === undefined ? "" : ` refreshOnLoad="${value}"`)
				})
			)

			changeOf(await session.command({ type: "pivot.refresh", sheet, part: TABLE_PART }))

			const written = await savedPart(session, CACHE_PART)

			expect(written.match(/refreshOnLoad="[^"]*"/g)).toEqual(['refreshOnLoad="1"'])
			session.close()
		}
	})

	it("leaves a cache that already refreshes as it is, and the value where it stands", () => {
		const set = encodeUtf8(cacheOf(SALES, ' refreshOnLoad="true"'))

		expect(refreshingCache(set)).toBe(set)
		expect(decodeUtf8(refreshingCache(encodeUtf8(cacheOf(SALES, ' refreshOnLoad="0"'))))).toBe(cacheOf(SALES, ' refreshOnLoad="1"'))
	})
})

describe("a pivot field's items its source gains", () => {
	it("tells by field whether they show", () => {
		const table =
			`<pivotTableDefinition xmlns="${SML}" name="P" cacheId="7" dataCaption="Values"><location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/>` +
			'<pivotFields count="3"><pivotField showAll="0" includeNewItemsInFilter="1"/><pivotField showAll="0"/><pivotField showAll="0" includeNewItemsInFilter="0"/></pivotFields></pivotTableDefinition>'

		expect(readPivotDefinition(encodeUtf8(table), null, false).newItemsShown).toEqual([true, false, false])
	})
})
