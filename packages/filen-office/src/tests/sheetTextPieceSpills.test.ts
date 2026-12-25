import { describe, expect, it } from "vitest"
import { SHEET_METADATA_CONTENT_TYPE } from "../core/xlsx/edit/spill"
import { parts, R } from "./xlsxWriteFixtures"
import { cells, changeOf, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"

// TEXTBEFORE and TEXTAFTER over a range give a text for each of its cells, as LEFT does (support.microsoft.com "Dynamic
// array formulas and spilled array behavior"); several delimiters are one set, any of which ends the text.

// The metadata part Excel writes for dynamic arrays (one XLDAPR record, cm 1).
const METADATA =
	'<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<metadata xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
	'xmlns:xda="http://schemas.microsoft.com/office/spreadsheetml/2017/dynamicarray"><metadataTypes count="1"><metadataType name="XLDAPR" ' +
	'minSupportedVersion="120000" copy="1" pasteAll="1" pasteValues="1" merge="1" splitFirst="1" rowColShift="1" clearFormats="1" ' +
	'clearComments="1" assign="1" coerce="1" cellMeta="1"/></metadataTypes><futureMetadata name="XLDAPR" count="1"><bk><extLst>' +
	'<ext uri="{bdbb8cdc-fa1e-496e-a857-3c3f30c029c3}"><xda:dynamicArrayProperties fDynamic="1" fCollapsed="0"/></ext></extLst></bk>' +
	'</futureMetadata><cellMetadata count="1"><bk><rc t="1" v="0"/></bk></cellMetadata></metadata>'

const TEXTS = ["a,b", "c;d", "e,f"]

// A1:A3 the texts, and B1:B3 as given.
async function open(column: readonly string[] = ["", "", ""]) {
	const rows = TEXTS.map(
		(text, index) =>
			`<row r="${String(index + 1)}"><c r="A${String(index + 1)}" t="inlineStr"><is><t>${text}</t></is></c>${column[index] ?? ""}</row>`
	)
	const { session, info } = await openFixture({
		sheets: [{ name: "S", body: `<sheetData>${rows.join("")}</sheetData>` }],
		parts: { "xl/metadata.xml": { text: METADATA, type: SHEET_METADATA_CONTENT_TYPE } },
		workbookRelationships: `<Relationship Id="rIdMeta" Type="${R}/sheetMetadata" Target="metadata.xml"/>`
	})
	const sheet = info.sheets[0]?.id ?? 0

	return {
		session,
		set: async (row: number, col: number, input: string): Promise<void> => {
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[row, col, input]]) }))
		},
		// Column B's first three cells.
		shown: async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, sheet))

			return ["0,1", "1,1", "2,1"].map(key => texts.get(key))
		}
	}
}

function arrayColumn(attributes: string, formula: string, values: readonly string[]): string[] {
	return values.map((value, index) =>
		index === 0
			? `<c r="B1" t="str"${attributes}><f t="array" ref="B1:B3">${formula}</f><v>${value}</v></c>`
			: `<c r="B${String(index + 1)}" t="str"><v>${value}</v></c>`
	)
}

describe("TEXTBEFORE and TEXTAFTER over a range", () => {
	it("keep every row of a spill after an edit of one source cell, shown and saved", async () => {
		const { session, set, shown } = await open(
			arrayColumn(' cm="1"', "_xlfn.TEXTBEFORE(A1:A3,{&quot;,&quot;,&quot;;&quot;})", ["a", "c", "e"])
		)

		expect(await shown()).toEqual(["a", "c", "e"])
		await set(0, 0, "x,b")
		expect(await shown()).toEqual(["x", "c", "e"])

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toMatch(/<c r="B1"[^>]*><f t="array" ref="B1:B3">/)
		expect(xml).toMatch(/<c r="B2"[^>]*><v>c<\/v>/)
		expect(xml).toMatch(/<c r="B3"[^>]*><v>e<\/v>/)
	})

	it("give each row of a legacy array block its own text", async () => {
		const { set, shown } = await open(arrayColumn("", "_xlfn.TEXTAFTER(A1:A3,{&quot;,&quot;,&quot;;&quot;})", ["b", "d", "f"]))

		await set(0, 0, "a,x")
		expect(await shown()).toEqual(["x", "d", "f"])
	})

	it("spill where typed, #N/A or if_not_found by row", async () => {
		const { set, shown } = await open()

		await set(0, 1, '=TEXTBEFORE(A1:A3,",")')
		expect(await shown()).toEqual(["a", "#N/A", "e"])
		await set(0, 1, '=TEXTAFTER(A1:A3,",",,,,"none")')
		expect(await shown()).toEqual(["b", "none", "f"])
		await set(0, 1, '=TEXTAFTER(A1:A3,{",",";"})')
		expect(await shown()).toEqual(["b", "d", "f"])
	})

	it("give one text for a single cell or with @", async () => {
		const { set, shown } = await open()

		await set(0, 1, '=TEXTBEFORE(A1,{",",";"})')
		expect(await shown()).toEqual(["a", undefined, undefined])
		await set(0, 1, '=@TEXTBEFORE(A1:A3,",")')
		expect(await shown()).toEqual(["a", undefined, undefined])
	})

	it("feed a function around them with every row", async () => {
		const { set, shown } = await open()

		await set(0, 1, '=TEXTJOIN("|",TRUE,TEXTBEFORE(A1:A3,{",",";"}))')
		await set(1, 1, '=SUMPRODUCT(LEN(TEXTAFTER(A1:A3,{",",";"})))')
		expect((await shown()).slice(0, 2)).toEqual(["a|c|e", "3"])
	})
})
