import { describe, expect, it } from "vitest"
import type { MacroCall } from "../../core/macros/bridge/protocol"
import type { SheetCommand, SheetSessionApi } from "../../core/sheet/protocol"
import { openKeys, sheetBody } from "../sheetKeysFixtures"
import { excelHarness, FakeSheetHost } from "./fixtures/fakeSheetHost"

// The commands and copies the Excel object model sends, against the workbook session they are for: the fake page keeps
// no formula engine and answers what the model expects of a session, so what a session makes of them is checked here.

type Row = readonly (string | number | null)[]

// Runs body on the fake page, then sends the calls it logged to a session over sheetData, as the page does: in one
// history group.
async function run(body: string, sheetData: readonly Row[] | string): Promise<SheetSessionApi> {
	const page = new FakeSheetHost()
	const { result } = excelHarness(`Sub Main()\n${body}\nEnd Sub`, page).run()

	expect([result.outcome, result.error?.description]).toEqual(["done", undefined])

	const { session } = await openKeys({
		sheets: [{ name: "Sheet1", body: typeof sheetData === "string" ? sheetData : sheetBody(sheetData) }]
	})
	const clips: { readonly id: number; readonly text: string }[] = []

	await session.intent()
	expect((await session.group("begin")).ok).toBe(true)

	for (const call of page.log) {
		await send(session, call, clips)
	}

	expect((await session.group("commit")).ok).toBe(true)

	return session
}

async function send(session: SheetSessionApi, call: MacroCall, clips: { readonly id: number; readonly text: string }[]): Promise<void> {
	if (call.op === "sheet.query" && call.query.type === "copy") {
		const copy = await session.query("copy", { sheet: call.query.sheet, range: call.query.range, cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		clips.push({ id: copy.clip, text: copy.text })
	} else if (call.op === "sheet.command") {
		const { command } = call
		// The fake numbers its clips from 7; a session pastes its latest copy only.
		const clip = command.type === "clipboard.paste" ? clips[command.clip - 7] : undefined
		const sent = clip === undefined ? command : { ...command, clip: clip.id, text: clip.text }
		const result = await session.command(sent as SheetCommand)

		expect(result.ok ? "ok" : result.refusal).toBe("ok")
	}
}

async function formulas(session: SheetSessionApi, rows: number, cols: number): Promise<string[][]> {
	const block = await session.query("cells.block", {
		sheet: 0,
		range: { startRow: 0, startCol: 0, endRow: rows - 1, endCol: cols - 1 },
		what: "formulas"
	})

	if (!("kinds" in block)) throw new Error("no cells")

	return Array.from({ length: rows }, (_, row) =>
		Array.from({ length: cols }, (_, col) => {
			const i = row * cols + col

			return block.kinds[i] === 0 ? "" : (block.strings[block.numbers[i] ?? 0] ?? "")
		})
	)
}

describe("the Excel object model's commands in a workbook session", () => {
	it("inserts a copied row above itself with the references its insert moved", async () => {
		const session = await run("Rows(2).Copy: Rows(2).Insert Shift:=xlDown", [
			[1, null],
			[2, "=A2+$A$3"],
			[3, null]
		])

		expect(await formulas(session, 4, 2)).toEqual([
			["1", ""],
			["2", "=A2+$A$4"],
			["2", "=A3+$A$4"],
			["3", ""]
		])
	})

	it("inserts one copied row over several, twice", async () => {
		const session = await run('Rows(1).Copy: Rows("2:3").Insert: Rows(1).Insert', [[1, "=A1*2"], [9]])

		expect(await formulas(session, 5, 2)).toEqual([
			["1", "=A1*2"],
			["1", "=A2*2"],
			["1", "=A3*2"],
			["1", "=A4*2"],
			["9", ""]
		])
	})

	it("inserts a copied row 150 times within what one run may undo, also where the rows have a format of their own", async () => {
		const body = "Dim i As Long\nRows(1).Copy\nFor i = 1 To 150\nRows(2).Insert\nNext"

		for (const sheetData of [
			[["a", "=A1&1"], ["z"]],
			'<sheetData><row r="1" s="1" customFormat="1"><c r="A1" t="str" s="1"><v>a</v></c><c r="B1"><f>A1&amp;1</f></c></row>' +
				'<row r="2"><c r="A2" t="str"><v>z</v></c></row></sheetData>'
		]) {
			const cells = await formulas(await run(body, sheetData), 153, 2)

			expect([cells[0], cells[1], cells[150], cells[151], cells[152]]).toEqual([
				["a", "=A1&1"],
				["a", "=A2&1"],
				["a", "=A151&1"],
				["z", ""],
				["", ""]
			])
		}
	})

	it("gives inserted copied rows the cells' formats of the copy, not of the row above", async () => {
		const session = await run(
			"Rows(3).Copy: Rows(2).Insert",
			'<sheetData><row r="1"><c r="A1" s="1"><v>1</v></c><c r="F1" s="1"/></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData>'
		)
		const block = await session.query("cells.block", {
			sheet: 0,
			range: { startRow: 0, startCol: 0, endRow: 1, endCol: 9 },
			what: "formats"
		})

		if (!("styleIndex" in block)) throw new Error("no formats")

		const styles = [...block.styleIndex]

		expect(new Set(styles.slice(10)).size).toBe(1)
		expect(styles.slice(10)).not.toContain(styles[0])
	})

	it("sorts a range that does not start at column A by the column its key names", async () => {
		const session = await run('Range("B1:C3").Sort Range("C1"), xlDescending', [
			["x", "a", 1],
			["y", "b", 3],
			["z", "c", 2]
		])

		expect(await formulas(session, 3, 3)).toEqual([
			["x", "b", "3"],
			["y", "c", "2"],
			["z", "a", "1"]
		])
	})

	it("sorts columns by the row its key names", async () => {
		const session = await run('Range("A2:C3").Sort Key1:=Range("A3"), Orientation:=xlLeftToRight', [["t"], ["a", "b", "c"], [3, 1, 2]])

		expect(await formulas(session, 3, 3)).toEqual([
			["t", "", ""],
			["b", "c", "a"],
			["1", "2", "3"]
		])
	})
})
