import { afterEach, describe, expect, it, vi } from "vitest"
import type { SheetCommandResult } from "../core/sheet/protocol"
import { CARRIED_ROWS_CELLS, CarriedRows } from "../core/xlsx/write/carriedRows"
import { firstTile, openFixture, savedBytes } from "./sheetSessionFixtures"
import { changedEntries, parts } from "./xlsxWriteFixtures"

// What a cell holds beyond the model (a picture in the cell: vm) goes with it through the session's own copy and
// cut: a cut moves it, a copy shares it (several cells may name one value metadata record, as Excel writes them);
// a paste of plain text carries values only, and undo and redo give each state back.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)
}

const PICTURE = '<sheetData><row r="1"><c r="A1" t="e" vm="1"><v>#VALUE!</v></c><c r="B1"><v>2</v></c></row></sheetData>'

async function opened(sheets = [{ name: "One", body: PICTURE }]) {
	const fixture = await openFixture({ sheets })
	const one = fixture.info.sheets[0]!.id

	for (const sheet of fixture.info.sheets) await firstTile(fixture.session, sheet.id)
	await fixture.session.intent()

	return { ...fixture, one }
}

async function copy(session: Awaited<ReturnType<typeof opened>>["session"], sheet: number, cut: boolean) {
	const copied = await session.query("copy", { sheet, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cut })

	if (!("clip" in copied)) throw new Error("copy refused")

	return copied
}

describe("a picture in a cell", () => {
	it.each([
		["within its row", { row: 0, col: 3 }, '<c r="D1" t="e" vm="1">'],
		["to another row", { row: 4, col: 0 }, '<c r="A5" t="e" vm="1">']
	])("moves with a cut %s, and undo and redo give each state back", async (_, at, moved) => {
		const { session, one, bytes } = await opened()
		const copied = await copy(session, one, true)

		ok(await session.command({ type: "clipboard.paste", sheet: one, at, text: copied.text, clip: copied.clip }))

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain(moved)
		expect(sheet.match(/vm="1"/g)).toHaveLength(1)

		ok(await session.undo())
		expect(await changedEntries(bytes, await savedBytes(session))).toEqual({ changed: [], added: [], removed: [] })

		ok(await session.redo())
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain(moved)
		session.close()
	})

	it("is shared by a copy pasted elsewhere", async () => {
		const { session, one } = await opened()
		const copied = await copy(session, one, false)

		ok(await session.command({ type: "clipboard.paste", sheet: one, at: { row: 2, col: 0 }, text: copied.text, clip: copied.clip }))

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain('<c r="A1" t="e" vm="1">')
		expect(sheet).toContain('<c r="A3" t="e" vm="1">')
		session.close()
	})

	it("is not carried by a paste of plain text", async () => {
		const { session, one } = await opened()
		const copied = await copy(session, one, false)

		ok(await session.command({ type: "clipboard.paste", sheet: one, at: { row: 2, col: 0 }, text: copied.text }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]?.match(/vm="1"/g)).toHaveLength(1)
		session.close()
	})

	it("goes with a copy to another sheet", async () => {
		const { session, one, info } = await opened([
			{ name: "One", body: PICTURE },
			{ name: "Two", body: "<sheetData/>" }
		])
		const two = info.sheets[1]!.id
		const copied = await copy(session, one, false)

		ok(await session.command({ type: "clipboard.paste", sheet: two, at: { row: 1, col: 1 }, text: copied.text, clip: copied.clip }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet2.xml"]).toContain('<c r="B2" t="e" vm="1">')
		session.close()
	})
})

describe("the source rows decoded for carried cells", () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	// Counts a save's decodes and the most cells its rows held.
	function counted(): { decodes: number; peak: number } {
		const counts = { decodes: 0, peak: 0 }
		const read = CarriedRows.prototype.read

		vi.spyOn(CarriedRows.prototype, "read").mockImplementation(function (this: CarriedRows<never>, key, target, decode) {
			const row = read.call(this, key, target, () => {
				counts.decodes++

				return decode()
			})

			counts.peak = Math.max(counts.peak, this.heldCells)

			return row
		})

		return counts
	}

	const column = (col: number): string =>
		(col < 26 ? "" : String.fromCharCode(64 + Math.floor(col / 26))) + String.fromCharCode(65 + (col % 26))

	// Rows of `width` numbers, those `marked` picks with phonetic guides shown.
	function numbers(rows: number, width: number, marked: (row: number, col: number) => boolean): string {
		let body = "<sheetData>"

		for (let row = 0; row < rows; row++) {
			body += `<row r="${row + 1}">`

			for (let col = 0; col < width; col++)
				body += `<c r="${column(col)}${row + 1}"${marked(row, col) ? ' ph="1"' : ""}><v>${row * width + col}</v></c>`

			body += "</row>"
		}

		return `${body}</sheetData>`
	}

	// A block copied to another sheet, transposed: that sheet's markup.
	async function transposed(rows: number, width: number, marked: (row: number, col: number) => boolean): Promise<string> {
		const { session, info, one } = await opened([
			{ name: "One", body: numbers(rows, width, marked) },
			{ name: "Two", body: "<sheetData/>" }
		])
		const range = { startRow: 0, startCol: 0, endRow: rows - 1, endCol: width - 1 }
		const copied = await session.query("copy", { sheet: one, range, cut: false })

		if (!("clip" in copied)) throw new Error("copy refused")

		ok(
			await session.command({
				type: "clipboard.paste",
				sheet: info.sheets[1]!.id,
				at: { row: 0, col: 0 },
				text: copied.text,
				clip: copied.clip,
				special: { paste: "all", operation: "none", skipBlanks: false, transpose: true }
			})
		)

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		session.close()

		return sheet
	}

	it("are dropped once a duplicated sheet's writing has passed them", async () => {
		const rows = 4000
		const width = 10
		const { session, one } = await opened([{ name: "One", body: numbers(rows, width, () => true) }])
		const counts = counted()

		ok(await session.command({ type: "sheet.duplicate", sheet: one }))

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet2.xml"] ?? ""

		expect(sheet.match(/ ph="1"/g)).toHaveLength(rows * width)
		expect(sheet).toContain(`<c r="J${rows}" ph="1"><v>${rows * width - 1}</v></c>`)
		expect(counts.decodes).toBe(rows)
		expect(counts.peak).toBeLessThanOrEqual(CARRIED_ROWS_CELLS + width)
		session.close()
	})

	it("are kept, each decoded once, while a transposed block reads them again for every row", async () => {
		const rows = 500
		const width = 40
		const counts = counted()
		const sheet = await transposed(rows, width, () => true)

		expect(rows * width).toBeGreaterThan(CARRIED_ROWS_CELLS * 2)
		expect(sheet.match(/ ph="1"/g)).toHaveLength(rows * width)
		expect(counts.decodes).toBe(rows)
	})

	it("are decoded twice at most when a transposed block reads them now and then", async () => {
		const rows = 500
		const width = 40
		const marked = (row: number, col: number): boolean => col % 5 === row % 5
		const counts = counted()
		const sheet = await transposed(rows, width, marked)

		expect(sheet.match(/ ph="1"/g)).toHaveLength((rows * width) / 5)
		expect(counts.decodes).toBeLessThanOrEqual(rows * 2)
	})
})

describe("an error value", () => {
	it.each(["#N/A", "#value!", "#DIV/0!"])("typed as %s is that error, as Excel takes it, and quoted is text", async input => {
		const { session, one } = await opened([{ name: "One", body: "<sheetData/>" }])

		ok(
			await session.command({
				type: "cells.set",
				sheet: one,
				cells: { rows: Uint32Array.of(0, 1), cols: Uint16Array.of(0, 0), inputs: [input, `'${input}`] }
			})
		)

		const sheet = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheet).toContain(`<c r="A1" t="e"><v>${input.toUpperCase()}</v></c>`)
		expect(sheet).not.toContain('<c r="A2" t="e"')
		session.close()
	})
})
