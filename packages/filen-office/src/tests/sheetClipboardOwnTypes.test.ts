import { describe, expect, it } from "vitest"
import { CellFlag, type SheetCommandResult, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import type { Fixture } from "./xlsxWriteFixtures"
import { cells, firstTile, openFixture, tileEntry } from "./sheetSessionFixtures"

// A paste of the session's own copy keeps each cell's type, as Excel's Paste All does; a values paste writes the
// cells' values at full precision, without their formats.

const STYLES =
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="4"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
	'<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
	'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'

const text = (ref: string, value: string, style = 0): string =>
	`<c r="${ref}" s="${String(style)}" t="inlineStr"><is><t xml:space="preserve">${value}</t></is></c>`

const FIXTURE: Fixture = {
	styles: STYLES,
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1">' +
				text("A1", "007") +
				text("B1", "TRUE") +
				text("C1", "#N/A") +
				text("D1", "1/2/2025") +
				text("E1", "'quoted") +
				text("F1", "42", 2) +
				'<c r="G1" s="1"><v>3.14159</v></c>' +
				'<c r="H1" s="3"><v>45731</v></c>' +
				'<c r="I1"><f>G1*2</f><v>6.28318</v></c>' +
				'<c r="J1"><v>5</v></c>' +
				'</row><row r="3"><c r="J3" s="2"/></row></sheetData>'
		}
	]
}

function changed(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`)
}

async function copyPaste(
	session: SheetSessionApi,
	sheet: number,
	range: SheetRange,
	at: { row: number; col: number },
	values: boolean
): Promise<void> {
	const copy = await session.query("copy", { sheet, range, cut: false })

	if (!("clip" in copy)) throw new Error("copy refused")

	changed(await session.command({ type: "clipboard.paste", sheet, at, text: copy.text, clip: copy.clip, ...(values && { values }) }))
}

const TYPED = CellFlag.NUMBER | CellFlag.BOOLEAN | CellFlag.ERROR

describe("sheet session: pasting the session's own copy", () => {
	it("keeps text that reads as a number, boolean, error or date as text", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]!.id

		session.configure({ locale: { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" } })
		await copyPaste(session, one, { startRow: 0, startCol: 0, endRow: 0, endCol: 5 }, { row: 2, col: 0 }, false)

		const tile = await firstTile(session, one)

		for (const [col, shown] of ["007", "TRUE", "#N/A", "1/2/2025", "'quoted", "42"].entries()) {
			const entry = tileEntry(tile, 2, col)

			expect(entry?.text).toBe(shown)
			expect((entry?.flags ?? 0) & TYPED).toBe(0)
		}

		session.close()
	})

	it("reads an entry by the format it pastes, not the format it lands on", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]!.id

		// J1 holds 5 in General; J3 is formatted as Text.
		await copyPaste(session, one, { startRow: 0, startCol: 9, endRow: 0, endCol: 9 }, { row: 2, col: 9 }, false)

		const entry = tileEntry(await firstTile(session, one), 2, 9)

		expect(entry?.text).toBe("5")
		expect((entry?.flags ?? 0) & CellFlag.NUMBER).toBe(CellFlag.NUMBER)
		session.close()
	})
})

describe("sheet session: pasting values of the session's own copy", () => {
	it("writes the values at full precision without formats, and formula results", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]!.id

		await copyPaste(session, one, { startRow: 0, startCol: 0, endRow: 0, endCol: 8 }, { row: 4, col: 0 }, true)

		const tile = await firstTile(session, one)
		const at = (col: number) => tileEntry(tile, 4, col)

		// 3.14159 shown "3.14" through 0.00 pastes in full, in General.
		expect(at(6)?.text).toBe("3.14159")
		expect(at(6)?.style).toBe(at(0)?.style)
		// A date pastes as its serial.
		expect(at(7)?.text).toBe("45731")
		expect((at(7)?.flags ?? 0) & CellFlag.NUMBER).toBe(CellFlag.NUMBER)
		// A formula pastes as its result.
		expect(at(8)?.text).toBe("6.28318")
		expect((at(8)?.flags ?? 0) & CellFlag.FORMULA).toBe(0)
		// Text stays text, the Text-formatted "42" too.
		expect(at(0)?.text).toBe("007")
		expect((at(0)?.flags ?? 0) & TYPED).toBe(0)
		expect(at(5)?.text).toBe("42")
		expect((at(5)?.flags ?? 0) & TYPED).toBe(0)
		session.close()
	})

	it("treats a cut as a copy: the source stays", async () => {
		const { session, info } = await openFixture(FIXTURE)
		const one = info.sheets[0]!.id
		const copy = await session.query("copy", { sheet: one, range: { startRow: 0, startCol: 6, endRow: 0, endCol: 6 }, cut: true })

		if (!("clip" in copy)) throw new Error("copy refused")

		changed(
			await session.command({
				type: "clipboard.paste",
				sheet: one,
				at: { row: 6, col: 0 },
				text: copy.text,
				clip: copy.clip,
				values: true
			})
		)

		const tile = await firstTile(session, one)

		expect(tileEntry(tile, 0, 6)?.text).toBe("3.14")
		expect(tileEntry(tile, 6, 0)?.text).toBe("3.14159")
		session.close()
	})
})

// A cell format of its own per code: 1 mm:ss.0, 2 [h]:mm:ss, 3 yyyy-mm-dd hh:mm:ss.000, 4 Text, 5 0.00%.
const KINDS: Fixture = {
	styles:
		'<numFmts count="1"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm:ss.000"/></numFmts>' +
		'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
		'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
		'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
		'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
		`<cellXfs count="6">${[0, 47, 46, 164, 49, 10].map(id => `<xf numFmtId="${String(id)}" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>`).join("")}</cellXfs>` +
		'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1">' +
				'<c r="A1" s="1"><v>0.000725</v></c><c r="B1" s="2"><v>60.5</v></c><c r="C1" s="3"><v>45731.123456789</v></c>' +
				`<c r="D1" s="5"><v>${String(1 / 3)}</v></c><c r="E1" s="1"><f>A1*1</f><v>0.000725</v></c></row>` +
				'<row r="2"><c r="A2" s="4"><v>5</v></c><c r="B2" s="4"><f>A2*2</f><v>10</v></c><c r="C2" s="4" t="b"><v>1</v></c>' +
				'<c r="D2" s="4" t="e"><v>#N/A</v></c>' +
				text("E2", "3/15", 4) +
				text("F2", "=A1", 4) +
				"</row></sheetData>"
		}
	]
}

// The ways a block of the session's own cells lands elsewhere with what its cells are.
const WAYS = ["copy", "cut", "move", "all", "html"] as const

async function land(
	session: SheetSessionApi,
	sheet: number,
	range: SheetRange,
	at: { row: number; col: number },
	way: (typeof WAYS)[number]
): Promise<void> {
	if (way === "move") return changed(await session.command({ type: "cells.move", sheet, range, to: at, copy: false }))

	const copy = await session.query("copy", { sheet, range, cut: way === "cut" })

	if (!("clip" in copy)) throw new Error("copy refused")

	const own = { sheet, at, text: copy.text, clip: copy.clip }

	changed(
		await session.command(
			way === "html"
				? { type: "clipboard.pasteHtml", html: "<table><tr><td>x</td></tr></table>", ...own }
				: {
						type: "clipboard.paste",
						...own,
						...(way === "all" && { special: { paste: "all", operation: "none", skipBlanks: false, transpose: false } })
					}
		)
	)
}

describe("sheet session: what a pasted cell is", () => {
	it.each(WAYS)("keeps a number to its last digit whatever its format shows (%s)", async way => {
		const { session, info } = await openFixture(KINDS)
		const one = info.sheets[0]!.id

		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })
		await land(session, one, { startRow: 0, startCol: 0, endRow: 0, endCol: 4 }, { row: 5, col: 0 }, way)
		changed(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: cells([
					[8, 0, "=A6=0,000725"],
					[8, 1, "=B6=60,5"],
					[8, 2, "=C6=45731,123456789"],
					[8, 3, "=D6=1/3"]
				])
			})
		)

		const tile = await firstTile(session, one)

		expect([0, 1, 2, 3].map(col => tileEntry(tile, 8, col)?.text)).toEqual(["TRUE", "TRUE", "TRUE", "TRUE"])
		expect((tileEntry(tile, 5, 4)?.flags ?? 0) & CellFlag.FORMULA).toBe(CellFlag.FORMULA)
		session.close()
	})

	it.each(WAYS)("keeps formulas, numbers, booleans and errors in the Text format, and text text (%s)", async way => {
		const { session, info } = await openFixture(KINDS)
		const one = info.sheets[0]!.id

		session.configure({ locale: { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" } })
		await land(session, one, { startRow: 1, startCol: 0, endRow: 1, endCol: 5 }, { row: 5, col: 0 }, way)

		const tile = await firstTile(session, one)
		const at = (col: number) => tileEntry(tile, 5, col)
		const kinds = TYPED | CellFlag.FORMULA

		expect([0, 1, 2, 3, 4, 5].map(col => at(col)?.text)).toEqual(["5", "10", "TRUE", "#N/A", "3/15", "=A1"])
		expect(at(1)?.input).toBe("=A6*2")
		expect([0, 1, 2, 3, 4, 5].map(col => (at(col)?.flags ?? 0) & kinds)).toEqual([
			CellFlag.NUMBER,
			CellFlag.NUMBER | CellFlag.FORMULA,
			CellFlag.BOOLEAN,
			CellFlag.ERROR,
			0,
			0
		])
		session.close()
	})

	it("combines numbers with cells pasted in the Text format into numbers", async () => {
		const { session, info } = await openFixture(KINDS)
		const one = info.sheets[0]!.id
		const range = { startRow: 1, startCol: 0, endRow: 1, endCol: 0 }
		const copy = await session.query("copy", { sheet: one, range, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changed(await session.command({ type: "cells.set", sheet: one, cells: cells([[5, 0, "2"]]) }))
		changed(
			await session.command({
				type: "clipboard.paste",
				sheet: one,
				at: { row: 5, col: 0 },
				text: copy.text,
				clip: copy.clip,
				special: { paste: "all", operation: "add", skipBlanks: false, transpose: false }
			})
		)

		const entry = tileEntry(await firstTile(session, one), 5, 0)

		expect(entry?.text).toBe("7")
		expect((entry?.flags ?? 0) & CellFlag.NUMBER).toBe(CellFlag.NUMBER)
		session.close()
	})

	it("keeps the Text format's rule for entries typed and for other text pasted", async () => {
		const { session, info } = await openFixture(KINDS)
		const one = info.sheets[0]!.id

		changed(await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "7"]]) }))
		changed(await session.command({ type: "clipboard.paste", sheet: one, at: { row: 1, col: 1 }, text: "=A1\tTRUE" }))

		const tile = await firstTile(session, one)

		for (const [col, shown] of ["7", "=A1", "TRUE"].entries()) {
			expect(tileEntry(tile, 1, col)?.text).toBe(shown)
			expect((tileEntry(tile, 1, col)?.flags ?? 0) & (TYPED | CellFlag.FORMULA)).toBe(0)
		}

		session.close()
	})

	it.each(["copy", "cut", "move", "all", "html", "values"] as const)("keeps text that reads as a date without a year (%s)", async way => {
		const kept = ["3/15", "1-2", "MAR-1", "3/15 10:00"]
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: `<sheetData><row r="1">${kept.map((value, col) => text(`${"ABCD"[col] ?? ""}1`, value)).join("")}</row></sheetData>`
				}
			]
		})
		const one = info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 0, endCol: 3 }

		session.configure({ locale: { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" }, clock: () => Date.UTC(2026, 5, 1) })

		if (way === "values") await copyPaste(session, one, range, { row: 4, col: 0 }, true)
		else await land(session, one, range, { row: 4, col: 0 }, way)

		const tile = await firstTile(session, one)

		for (const [col, shown] of kept.entries()) {
			expect(tileEntry(tile, 4, col)?.text).toBe(shown)
			expect((tileEntry(tile, 4, col)?.flags ?? 0) & TYPED).toBe(0)
		}

		session.close()
	})
})
