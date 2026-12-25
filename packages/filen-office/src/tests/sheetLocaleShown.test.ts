import { describe, expect, it } from "vitest"
import { NUMFMT_EN_US, type NumFmtLocale } from "../core/sheet/numfmt/index"
import { STYLES_WITH } from "./sheetCfFixtures"
import { firstTile, openFixture, tileEntry, tileTexts } from "./sheetSessionFixtures"

// What a cell shows to edit (the formula bar, the in-cell editor) in the session's locale: a commit of it unchanged
// reads back the same cell.

const DE = { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } as const

describe("inputs shown in the session's locale", () => {
	it("shows a number with the locale's decimal and a formula with its separators", async () => {
		const { session, info } = await openFixture(
			{
				sheets: [
					{
						name: "One",
						body: '<sheetData><row r="1"><c r="A1"><v>1.5</v></c><c r="B1"><f>ROUND(A1,2)+0.5</f><v>2</v></c></row></sheetData>'
					}
				]
			},
			{ settings: { locale: DE } }
		)
		const sheet = info.sheets[0]!.id
		const input = async (col: number): Promise<string> => (await session.query("cell", { sheet, row: 0, col })).input

		expect(await input(0)).toBe("1,5")
		expect(await input(1)).toBe("=ROUND(A1;2)+0,5")
		expect(tileEntry(await firstTile(session, sheet), 0, 1)?.input).toBe("=ROUND(A1;2)+0,5")

		await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.of(0, 0), cols: Uint16Array.of(0, 1), inputs: ["1,5", "=ROUND(A1;2)+0,5"] }
		})

		expect(await input(0)).toBe("1,5")
		expect(await input(1)).toBe("=ROUND(A1;2)+0,5")
	})

	it("shows a time or date no entry can write as its number with the locale's decimal", async () => {
		const styles =
			'<numFmts count="1"><numFmt numFmtId="164" formatCode="[h]:mm"/></numFmts>' +
			'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
			'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			'<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
			'<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
		const { session, info } = await openFixture(
			{ sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" s="1"><v>-1.5</v></c></row></sheetData>' }], styles },
			{ settings: { locale: DE } }
		)
		const sheet = info.sheets[0]!.id
		const cell = async (col: number) => tileEntry(await firstTile(session, sheet), 0, col)

		expect((await cell(0))?.input).toBe("-1,5")

		await session.command({
			type: "cells.set",
			sheet,
			cells: { rows: Uint32Array.of(0, 0), cols: Uint16Array.of(0, 1), inputs: ["-1,5", "=ISNUMBER(A1)"] }
		})

		expect((await cell(1))?.text).toBe("TRUE")
		session.close()
	})
})

const GERMAN: NumFmtLocale = {
	...NUMFMT_EN_US,
	decimal: ",",
	group: ".",
	months: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
	am: "vorm.",
	pm: "nachm."
}

// 2023-03-15 and 2023-09-21 at 18:00.
const MARCH = 45000.75
const SEPTEMBER = 45190.75

describe("number formats tagged with a language", () => {
	it("shows a cell's names in the tag's language and its numbers in the session's", async () => {
		const codes = ["[$-409]mmmm", "[$-407]mmmm", "[$-809]mmm h:mm AM/PM", "[$€-409]#,##0.00"]
		const styles =
			`<numFmts count="${codes.length}">${codes.map((code, i) => `<numFmt numFmtId="${164 + i}" formatCode="${code}"/>`).join("")}</numFmts>` +
			'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
			'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
			'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
			'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
			`<cellXfs count="${codes.length + 1}"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>` +
			codes.map((_, i) => `<xf numFmtId="${164 + i}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("") +
			"</cellXfs>"
		const cells = [MARCH, MARCH, SEPTEMBER, 1234.5].map((value, i) => `<c r="${"ABCD"[i]}1" s="${i + 1}"><v>${value}</v></c>`)
		const fixture = { sheets: [{ name: "One", body: `<sheetData><row r="1">${cells.join("")}</row></sheetData>` }], styles }
		const shown = async (numFmt?: NumFmtLocale): Promise<(string | undefined)[]> => {
			const { session, info } = await openFixture(fixture, numFmt === undefined ? {} : { settings: { locale: { ...DE, numFmt } } })
			const texts = tileTexts(await firstTile(session, info.sheets[0]!.id))

			return codes.map((_, col) => texts.get(`0,${col}`))
		}

		expect(await shown(GERMAN)).toEqual(["March", "März", "Sep 6:00 PM", "€1.234,50"])
		expect(await shown()).toEqual(["March", "März", "Sep 6:00 PM", "€1,234.50"])
	})

	it("shows a conditional format's number format alike", async () => {
		const { session, info } = await openFixture(
			{
				sheets: [
					{
						name: "One",
						body: `<sheetData><row r="1"><c r="A1"><v>${MARCH}</v></c></row></sheetData><conditionalFormatting sqref="A1"><cfRule type="cellIs" dxfId="0" priority="1" operator="greaterThan"><formula>1</formula></cfRule></conditionalFormatting>`
					}
				],
				styles: STYLES_WITH(['<dxf><numFmt numFmtId="164" formatCode="[$-409]mmmm"/></dxf>'])
			},
			{ settings: { locale: { ...DE, numFmt: GERMAN } } }
		)
		const sheet = info.sheets[0]!.id

		await session.layout(sheet)

		expect(tileTexts(await firstTile(session, sheet)).get("0,0")).toBe("March")
	})
})
