import { describe, expect, it } from "vitest"
import type { SheetRange } from "../core/sheet/protocol"
import { MAX_SHEET_LINKS } from "../core/xlsx/hyperlinks/edit"
import { MAX_READ_LINKS } from "../core/xlsx/read/limits"
import { odsToXlsx } from "../core/ods/convert/toXlsx"
import { odsBytes, openOdsFixture, table } from "./odsFixtures"
import { buildFixture, savedBytes } from "./sheetSessionFixtures"
import { changeOf, openAnnotated, range, refusalOf } from "./sheetNotesFixtures"
import { parts } from "./xlsxWriteFixtures"

// Links taken off part of a row stay as their pieces: more links than Excel takes, never more than open again.

const LAST_COL = 200

function wideLinks(rows: number): Uint8Array {
	let markup = ""

	for (let row = 1; row <= rows; row++) markup += `<hyperlink ref="A${String(row)}:GS${String(row)}" location="A1"/>`

	return buildFixture({ sheets: [{ name: "One", body: `<sheetData/><hyperlinks>${markup}</hyperlinks>` }] })
}

// Every other column, which leaves a link over all of them as 101 pieces.
const everyOther = (rows: number): SheetRange[] => Array.from({ length: LAST_COL / 2 }, (_, k) => range(0, 2 * k + 1, rows - 1, 2 * k + 1))

describe("links removed from part of what they cover", () => {
	it("are refused where the pieces are more than a sheet opens with", async () => {
		const rows = Math.ceil(MAX_READ_LINKS / 101)
		const { session, sheets } = await openAnnotated(wideLinks(rows))
		const sheet = sheets[0] ?? 0

		const ranges = everyOther(rows)

		// In two steps: one alone formats more cells than an edit may.
		changeOf(await session.command({ type: "link.remove", sheet, ranges: ranges.slice(50) }))
		expect(refusalOf(await session.command({ type: "link.remove", sheet, ranges: ranges.slice(0, 50) }))).toBe("tooLarge")
		expect(await session.query("link.get", { sheet, row: 0, col: 1 })).not.toBeNull()
		session.close()
	})

	it("may leave more links than Excel takes, which opens again", async () => {
		const rows = Math.ceil((MAX_SHEET_LINKS + 1) / 101)
		const { session, sheets } = await openAnnotated(wideLinks(rows))

		changeOf(await session.command({ type: "link.remove", sheet: sheets[0] ?? 0, ranges: everyOther(rows) }))

		const again = await openAnnotated(await savedBytes(session))
		const sheet = again.sheets[0] ?? 0

		session.close()
		expect(await again.session.query("link.get", { sheet, row: rows - 1, col: 1 })).toBeNull()
		expect(await again.session.query("link.get", { sheet, row: rows - 1, col: 2 })).not.toBeNull()
		again.session.close()
	})
})

describe("an OpenDocument sheet", () => {
	const linked = (count: number): string =>
		table(
			"One",
			Array.from(
				{ length: count },
				(_, k) =>
					`<table:table-row><table:table-cell office:value-type="string"><text:p><text:a xlink:href="https://a.test/${String(k)}">a</text:a></text:p></table:table-cell></table:table-row>`
			).join("")
		)

	it("opens with more links than Excel takes", async () => {
		expect((await openOdsFixture({ body: linked(MAX_SHEET_LINKS + 1) })).ok).toBe(true)
	})

	it("converts to a workbook with as many links as Excel takes, the rest reported", async () => {
		const converted = await odsToXlsx(odsBytes({ body: linked(MAX_SHEET_LINKS + 2) }))

		if (!converted.ok) throw new Error(converted.message)

		const written = parts(converted.bytes)
		const targets = written["xl/worksheets/_rels/sheet1.xml.rels"] ?? ""

		expect(written["xl/worksheets/sheet1.xml"]?.match(/<hyperlink /g)).toHaveLength(MAX_SHEET_LINKS)
		expect(targets).toContain(`https://a.test/${String(MAX_SHEET_LINKS - 1)}"`)
		expect(targets).not.toContain(`https://a.test/${String(MAX_SHEET_LINKS)}"`)
		expect(converted.lossy).toEqual([{ kind: "other", count: 2, sheets: ["One"] }])
	})
})
