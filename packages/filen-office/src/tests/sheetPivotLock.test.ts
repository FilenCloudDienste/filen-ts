import { describe, expect, it } from "vitest"
import { unzipSync, zipSync } from "fflate"
import type { SheetCommand, SheetRefusal, SheetSessionApi } from "../core/sheet/protocol"
import { decodeUtf8, encodeUtf8 } from "../core/xml/index"
import { TYPES, relationship, rels } from "./xlsxRefsFixtures"
import { SML, buildFixture } from "./xlsxWriteFixtures"
import { settle } from "./sheetNotesFixtures"
import { cells, changeOf, firstTile, openFixture, refusalOf, savedBytes, tileTexts } from "./sheetSessionFixtures"

// A pivot table a slicer or timeline reads cannot be laid out again (its cache's items would no longer be the slicer's):
// from the moment one is inserted, until its insert is undone or its last frame deleted.

const DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
const PART = "xl/pivotTables/pivotTable1.xml"
const FROM = { row: 0, col: 8, rowOff: 0, colOff: 0 }
const LOCKED: SheetRefusal = { reason: "pivotUnsupported", detail: "slicer" }

function inline(ref: string, text: string): string {
	return `<c r="${ref}" t="inlineStr"><is><t>${text}</t></is></c>`
}

const row = (n: number, region: string, date: number, sales: number): string =>
	`<row r="${String(n)}">${inline(`A${String(n)}`, region)}<c r="B${String(n)}"><v>${String(date)}</v></c><c r="C${String(n)}"><v>${String(sales)}</v></c></row>`

// A pivot table of Sales by Region at E1, as Excel writes one, with a date field a timeline can filter.
function pivotBook(): Uint8Array {
	const cache =
		`${DECLARATION}<pivotCacheDefinition xmlns="${SML}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" refreshedVersion="8" recordCount="2">` +
		'<cacheSource type="worksheet"><worksheetSource ref="A1:C3" sheet="Data"/></cacheSource><cacheFields count="3">' +
		'<cacheField name="Region" numFmtId="0"><sharedItems count="2"><s v="East"/><s v="West"/></sharedItems></cacheField>' +
		'<cacheField name="Date" numFmtId="14"><sharedItems containsSemiMixedTypes="0" containsNonDate="0" containsDate="1" containsString="0" minDate="2020-01-15T00:00:00" maxDate="2020-02-10T00:00:00"/></cacheField>' +
		'<cacheField name="Sales" numFmtId="0"><sharedItems containsSemiMixedTypes="0" containsString="0" containsNumber="1" containsInteger="1" minValue="10" maxValue="20"/></cacheField>' +
		"</cacheFields></pivotCacheDefinition>"
	const table =
		`${DECLARATION}<pivotTableDefinition xmlns="${SML}" name="P" cacheId="7" dataCaption="Values">` +
		'<location ref="E1:F4" firstHeaderRow="1" firstDataRow="1" firstDataCol="1"/><pivotFields count="3">' +
		'<pivotField axis="axisRow" showAll="0"><items count="3"><item x="0"/><item x="1"/><item t="default"/></items></pivotField>' +
		'<pivotField showAll="0"/><pivotField dataField="1" showAll="0"/></pivotFields><rowFields count="1"><field x="0"/></rowFields>' +
		'<dataFields count="1"><dataField name="Sum of Sales" fld="2" baseField="0" baseItem="0"/></dataFields></pivotTableDefinition>'
	const built: Record<string, Uint8Array> = unzipSync(
		buildFixture({
			sheets: [
				{
					name: "Data",
					body: `<sheetData><row r="1">${inline("A1", "Region")}${inline("B1", "Date")}${inline("C1", "Sales")}</row>${row(2, "East", 43845, 10)}${row(3, "West", 43871, 20)}</sheetData>`,
					rels: relationship("rId1", "pivotTable", "../pivotTables/pivotTable1.xml")
				}
			],
			workbookTail: '<pivotCaches><pivotCache cacheId="7" r:id="rId90"/></pivotCaches>',
			parts: {
				"xl/pivotCache/pivotCacheDefinition1.xml": { text: cache, type: TYPES.pivotCache },
				[PART]: { text: table, type: TYPES.pivotTable },
				"xl/pivotTables/_rels/pivotTable1.xml.rels": {
					text: rels(relationship("rId1", "pivotCacheDefinition", "../pivotCache/pivotCacheDefinition1.xml")),
					type: TYPES.relationships
				}
			}
		})
	)

	built["xl/_rels/workbook.xml.rels"] = encodeUtf8(
		decodeUtf8(built["xl/_rels/workbook.xml.rels"] ?? new Uint8Array(0)).replace(
			"</Relationships>",
			`${relationship("rId90", "pivotCacheDefinition", "pivotCache/pivotCacheDefinition1.xml")}</Relationships>`
		)
	)

	return zipSync(built)
}

async function open(bytes: Uint8Array): Promise<{ session: SheetSessionApi; sheet: number; update: SheetCommand }> {
	const { session, info } = await openFixture(bytes)
	const sheet = info.sheets[0]?.id ?? 0

	await session.layout(sheet)
	await settle()

	return {
		session,
		sheet,
		update: {
			type: "pivot.update",
			sheet,
			part: PART,
			layout: { rows: [1], cols: [], filters: [], values: [{ field: 2, fn: "sum" }], hidden: [] }
		}
	}
}

async function refusal(session: SheetSessionApi, sheet: number): Promise<SheetRefusal | null | undefined> {
	return (await session.query("pivot.get", { sheet, part: PART }))?.rewriteRefusal
}

const CACHE_IDS = /\bpivotCacheId="(\d+)"/g

// The pivotCacheIds slicer and timeline caches name that no pivot cache of the saved file has.
async function strayIds(session: SheetSessionApi): Promise<string[]> {
	const files = unzipSync(await savedBytes(session))
	const ids = (folder: string): string[] =>
		Object.entries(files).flatMap(([name, bytes]) =>
			name.startsWith(folder) ? [...decodeUtf8(bytes).matchAll(CACHE_IDS)].map(match => match[1] ?? "") : []
		)
	const held = new Set(ids("xl/pivotCache/"))

	return [...ids("xl/slicerCaches/"), ...ids("xl/timelineCaches/")].filter(id => !held.has(id))
}

const INSERTS = [
	{ type: "slicer.insert", row: 1, col: 4, fields: ["Region"], from: FROM },
	{ type: "timeline.insert", row: 1, col: 4, field: "Date", from: FROM }
] as const

describe.each(INSERTS)("a pivot table with a $type", insert => {
	it("is not laid out again until the insert is undone", async () => {
		const { session, sheet, update } = await open(pivotBook())

		expect(await refusal(session, sheet)).toBeNull()
		changeOf(await session.command({ ...insert, sheet }))
		expect(await refusal(session, sheet)).toEqual(LOCKED)
		expect(refusalOf(await session.command(update))).toBe("pivotUnsupported")

		// Refreshing it writes no other items.
		changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))

		await session.undo()
		await session.undo()
		expect(await refusal(session, sheet)).toBeNull()
		changeOf(await session.command(update))
		session.close()
	})

	it("is laid out again once it is deleted, also saved and opened again", async () => {
		const { session, sheet, update } = await open(pivotBook())

		changeOf(await session.command({ ...insert, sheet }))

		const saved = await savedBytes(session)
		const objects = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: objects.map(({ key, stamp }) => ({ key, stamp })) }))
		expect(await refusal(session, sheet)).toBeNull()

		const without = await savedBytes(session)

		changeOf(await session.command(update))
		expect(await strayIds(session)).toEqual([])
		session.close()

		const locked = await open(saved)

		expect(await refusal(locked.session, locked.sheet)).toEqual(LOCKED)
		locked.session.close()

		const free = await open(without)

		expect(await refusal(free.session, free.sheet)).toBeNull()
		changeOf(await free.session.command(free.update))
		expect(await strayIds(free.session)).toEqual([])
		free.session.close()
	})
})

it("hides an item the source gained beside those a slicer hides, for GETPIVOTDATA too, saved and refreshed", async () => {
	const { session, sheet } = await open(pivotBook())
	const total = (row: number): SheetCommand => ({
		type: "cells.set",
		sheet,
		cells: cells([[row, 8, '=GETPIVOTDATA("Sum of Sales",$E$1)']])
	})
	const shown = async (from: SheetSessionApi, id: number, row: number): Promise<(string | undefined)[]> => {
		const texts = tileTexts(await firstTile(from, id))

		return ["1,4", "1,5", "2,4", "2,5", "3,4", `${String(row)},8`].map(key => texts.get(key))
	}
	const west = ["West", "20", "Grand Total", "20", undefined, "20"]

	changeOf(await session.command({ ...INSERTS[0], sheet }))
	changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "South"]]) }))
	changeOf(await session.command(total(10)))
	changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: ["1"] }))
	expect(await shown(session, sheet, 10)).toEqual(west)

	const again = await open(await savedBytes(session))

	changeOf(await again.session.command({ ...total(11), sheet: again.sheet } as SheetCommand))
	expect(await shown(again.session, again.sheet, 11)).toEqual(west)
	again.session.close()

	changeOf(await session.command({ type: "pivot.refresh", sheet, part: PART }))
	expect(await shown(session, sheet, 10)).toEqual(west)

	// The filter cleared shows every item.
	changeOf(await session.command({ type: "slicer.select", sheet, name: "Region", keys: null }))
	expect((await shown(session, sheet, 10)).at(-1)).toBe("30")
	session.close()
})

describe("the cache of a deleted slicer", () => {
	const SLICERS = "xl/slicers/slicer1.xml"
	const SLICER_CACHE = "xl/slicerCaches/slicerCache1.xml"
	const text = (files: Record<string, Uint8Array>, name: string): string => decodeUtf8(files[name] ?? new Uint8Array(0))

	// The table's file with a slicer for its Region field, `edit` made to the parts saved.
	async function withSlicer(edit: (files: Record<string, Uint8Array>) => void): Promise<Awaited<ReturnType<typeof open>>> {
		const made = await open(pivotBook())

		changeOf(await made.session.command({ ...INSERTS[0], fields: ["Region"], sheet: made.sheet }))

		const files: Record<string, Uint8Array> = unzipSync(await savedBytes(made.session))

		made.session.close()
		edit(files)

		return open(zipSync(files))
	}

	async function deleteSlicer({ session, sheet }: { readonly session: SheetSessionApi; readonly sheet: number }): Promise<void> {
		const objects = (await session.layout(sheet)).extensions?.drawings?.objects ?? []

		changeOf(await session.command({ type: "drawing.delete", sheet, objects: objects.map(({ key, stamp }) => ({ key, stamp })) }))
	}

	it("goes with all that names it once the table is laid out again, and is back on undo", async () => {
		const opened = await withSlicer(() => undefined)
		const { session, sheet, update } = opened

		await deleteSlicer(opened)

		const before = unzipSync(await savedBytes(session))

		expect(text(before, SLICER_CACHE)).toContain('pivotCacheId="7"')
		changeOf(await session.command(update))

		const after = unzipSync(await savedBytes(session))
		const all = ["[Content_Types].xml", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/worksheets/sheet1.xml"]

		expect(Object.keys(after).filter(name => /slicer/i.test(name))).toEqual([])
		expect(all.filter(name => /slicerCache|slicerList|slicers\/|<extLst/i.test(text(after, name)))).toEqual([])
		expect(text(after, "xl/worksheets/_rels/sheet1.xml.rels")).not.toContain("slicer")

		await session.undo()

		const undone = unzipSync(await savedBytes(session))

		for (const name of [...all, SLICERS, SLICER_CACHE, "xl/worksheets/_rels/sheet1.xml.rels"])
			expect(text(undone, name)).toBe(text(before, name))

		await session.redo()
		expect(await strayIds(session)).toEqual([])
		await session.undo()
		await session.undo()
		expect(await refusal(session, sheet)).toEqual(LOCKED)
		expect((await session.query("slicer.get", { sheet, name: "Region" }))?.items.map(item => item.label)).toEqual(["East", "West"])
		session.close()
	})

	it("leaves the other slicers listed with it", async () => {
		const opened = await withSlicer(files => {
			files[SLICERS] = encodeUtf8(
				text(files, SLICERS).replace(
					"</slicers>",
					'<slicer name="Kept" cache="Slicer_Kept" caption="Kept" rowHeight="241300"/></slicers>'
				)
			)
		})

		await deleteSlicer(opened)
		changeOf(await opened.session.command(opened.update))

		const files = unzipSync(await savedBytes(opened.session))

		expect([...text(files, SLICERS).matchAll(/<slicer name="([^"]*)"/g)].map(match => match[1])).toEqual(["Kept"])
		expect(text(files, "xl/worksheets/sheet1.xml")).toContain("slicerList")
		expect(files[SLICER_CACHE]).toBeUndefined()
		opened.session.close()
	})
})
