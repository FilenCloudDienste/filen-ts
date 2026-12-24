import { describe, expect, it } from "vitest"
import type { SheetCommandResult, SheetLocale, SheetRenderStyle, SheetStyleAppend, SheetTile } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { IMMEDIATE, STYLES_WITH, cells, tileEntry } from "./sheetCfFixtures"
import { buildFixture, type Fixture } from "./xlsxWriteFixtures"

// Conditional formats read what the cells show: a volatile formula's result calculated again on open, not the one the
// file stores, and text dates and numbers in the session's locale.

const RED = 0xffc7ce
const GREEN = 0xc6efce
const fill = (rgb: string): string => `<dxf><fill><patternFill><bgColor rgb="${rgb}"/></patternFill></fill></dxf>`

function fixture(rows: string, rules: string): Fixture {
	return {
		sheets: [
			{ name: "One", body: `<sheetData>${rows}</sheetData><conditionalFormatting sqref="B1:B3">${rules}</conditionalFormatting>` }
		],
		styles: STYLES_WITH([fill("FFFFC7CE"), fill("FFC6EFCE")])
	}
}

async function open(source: Fixture, locale?: SheetLocale) {
	const styles: SheetRenderStyle[] = []
	const add = (append: SheetStyleAppend | undefined): void => {
		append?.styles.forEach((style, i) => {
			styles[append.from + i] = style
		})
	}
	const result = await inThreadSheetHost().open(
		buildFixture(source),
		{ kind: "xlsx", slicing: IMMEDIATE, settings: { ...(locale !== undefined && { locale }) } },
		event => {
			if (event.type === "change") add(event.change.styles)
		}
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	add(result.info.styles)

	const sheet = result.info.sheets[0]?.id ?? 0
	const session = result.session

	await session.layout(sheet)

	// Column B's first three cells: what they show and their fill.
	const shown = async (): Promise<{ texts: (string | undefined)[]; fills: (number | null | undefined)[] }> => {
		const answer = await session.tiles(sheet, Uint32Array.of(0, 0))

		add(answer.styles)

		const tile = answer.tiles[0] as SheetTile
		const entries = [0, 1, 2].map(row => tileEntry(tile, row, 1))

		return { texts: entries.map(entry => entry?.text), fills: entries.map(entry => styles[entry?.style ?? 0]?.fill) }
	}

	return { session, sheet, shown }
}

type Opened = Awaited<ReturnType<typeof open>>

// The results calculated again on open, shown (an intent to edit has them calculated at once).
async function calculated(opened: Opened, texts: readonly string[]): Promise<void> {
	await opened.session.intent()
	expect((await opened.shown()).texts).toEqual(texts)
}

describe("conditional formats over results calculated again on open", () => {
	// B is A plus a volatile 0; the file's results are of another day: 3 now -4, -2 now 5, and one it still has right.
	const row = (r: number, value: number, stored: number): string =>
		`<row r="${String(r)}"><c r="A${String(r)}"><v>${String(value)}</v></c><c r="B${String(r)}"><f>A${String(r)}+0*TODAY()</f><v>${String(stored)}</v></c></row>`
	const rows = row(1, -4, 3) + row(2, 5, -2) + row(3, -20, -20)

	it.each([
		[
			"a cell value rule",
			'<cfRule type="cellIs" dxfId="0" priority="1" operator="lessThan"><formula>0</formula></cfRule>',
			[RED, undefined, RED]
		],
		["a formula rule", '<cfRule type="expression" dxfId="0" priority="1"><formula>$B1&lt;0</formula></cfRule>', [RED, undefined, RED]],
		["a rule over the range's statistics", '<cfRule type="top10" dxfId="0" priority="1" rank="1"/>', [undefined, RED, undefined]]
	])("judges %s on what the cell shows", async (_name, rule, fills) => {
		const opened = await open(fixture(rows, rule))

		await calculated(opened, ["-4", "5", "-20"])
		expect((await opened.shown()).fills).toEqual(fills)

		// An edit that reads none of them changes nothing of it.
		expect((await opened.session.command({ type: "cells.set", sheet: opened.sheet, cells: cells([[8, 5, "x"]]) })).ok).toBe(true)
		expect((await opened.shown()).fills).toEqual(fills)
		opened.session.close()
	})

	it("judges text on what the cell shows", async () => {
		const status = (r: number, value: number, stored: string): string =>
			`<row r="${String(r)}"><c r="A${String(r)}"><v>${String(value)}</v></c><c r="B${String(r)}" t="str"><f>IF(A${String(r)}&lt;TODAY(),"Overdue","OK")</f><v>${stored}</v></c></row>`
		const equal = (text: string, dxf: number): string =>
			`<cfRule type="cellIs" dxfId="${String(dxf)}" priority="${String(dxf + 1)}" operator="equal"><formula>"${text}"</formula></cfRule>`
		const opened = await open(
			fixture(
				status(1, 40_000, "OK") + status(2, 2_000_000, "Overdue") + status(3, 40_000, "Overdue"),
				equal("Overdue", 0) + equal("OK", 1)
			)
		)

		await calculated(opened, ["Overdue", "OK", "Overdue"])
		expect((await opened.shown()).fills).toEqual([RED, GREEN, RED])
		opened.session.close()
	})
})

describe("conditional formats over dates held as text", () => {
	const text = (r: number, value: string): string =>
		`<row r="${String(r)}"><c r="A${String(r)}" t="inlineStr"><is><t>${value}</t></is></c><c r="B${String(r)}"><v>${String(r)}</v></c></row>`

	it("reads them in the session's locale, and again in a new one", async () => {
		// 3 April or 4 March; the second rule reads nothing relative (calculated once and kept).
		const opened = await open(
			fixture(
				text(1, "3/4/2024") + text(2, "stone") + text(3, "5/6/2024"),
				'<cfRule type="expression" dxfId="0" priority="1"><formula>MONTH($A1)=3</formula></cfRule>' +
					'<cfRule type="expression" dxfId="1" priority="2"><formula>MONTH($A$1)=4</formula></cfRule>'
			)
		)

		expect((await opened.shown()).fills).toEqual([RED, undefined, undefined])

		opened.session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })
		expect((await opened.shown()).fills).toEqual([GREEN, GREEN, GREEN])
		opened.session.close()
	})
})

describe("conditional formats turning numbers into text and back", () => {
	it("keep them in a locale with a decimal comma, whatever their digits", async () => {
		const opened = await open(
			fixture(
				[12.345, 12.5, 2000]
					.map(
						(value, index) =>
							`<row r="${String(index + 1)}"><c r="A${String(index + 1)}"><v>${String(value)}</v></c><c r="B${String(index + 1)}"><v>1</v></c></row>`
					)
					.join(""),
				'<cfRule type="expression" dxfId="0" priority="1"><formula>SUBSTITUTE($A1," ","")*1&gt;100</formula></cfRule>' +
					'<cfRule type="expression" dxfId="1" priority="2"><formula>VALUE(TEXT($A1,"0.000"))&lt;12.4</formula></cfRule>'
			),
			{ decimal: ",", group: ".", argument: ";", dateOrder: "dmy" }
		)

		expect((await opened.shown()).fills).toEqual([GREEN, undefined, RED])
		opened.session.close()
	})
})

describe("conditional formats reading a sheet by its name", () => {
	it("are drawn again when a sheet of that name comes, goes or is renamed", async () => {
		const opened = await open(
			fixture(
				[1, 2, 3]
					.map(
						r =>
							`<row r="${String(r)}"><c r="A${String(r)}" t="inlineStr"><is><t>${["One", "Gone", "Else"][r - 1] ?? ""}</t></is></c><c r="B${String(r)}"><v>1</v></c></row>`
					)
					.join(""),
				'<cfRule type="expression" dxfId="0" priority="1"><formula>ISERROR(INDIRECT("\'"&amp;$A1&amp;"\'!A1"))</formula></cfRule>'
			)
		)
		const { session, sheet } = opened
		// The change names the sheet's tiles, which are held, and they show the fills.
		const drawn = async (result: SheetCommandResult, fills: (number | undefined)[]): Promise<void> => {
			if (!result.ok) throw new Error(result.refusal.reason)

			expect([...result.change.patches, ...result.change.invalidated].some(part => part.sheet === sheet)).toBe(true)
			expect((await opened.shown()).fills).toEqual(fills)
		}

		expect((await opened.shown()).fills).toEqual([undefined, RED, RED])
		await drawn(await session.command({ type: "sheet.add", name: "Gone" }), [undefined, undefined, RED])
		await drawn(await session.undo(), [undefined, RED, RED])
		await drawn(await session.command({ type: "sheet.rename", sheet, name: "Else" }), [RED, RED, undefined])
		await drawn(await session.command({ type: "sheet.duplicate", sheet, name: "Gone" }), [RED, undefined, undefined])
		await drawn(await session.undo(), [RED, RED, undefined])
		session.close()
	})
})
