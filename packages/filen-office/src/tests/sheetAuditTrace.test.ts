import { describe, expect, it, vi } from "vitest"
import { firstTile, openFixture, tileEntry, tileTexts, type OpenedFixture } from "./sheetSessionFixtures"

// Trace Precedents and Dependents: one level of what a formula reads and of what reads a cell, across sheets.

const WORKBOOK = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c><c r="C1"><f>SUM(A1:B1)</f><v>3</v></c></row>' +
				'<row r="2"><c r="A2"><f>C1+1</f><v>4</v></c></row></sheetData>'
		},
		{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><f>One!B1</f><v>2</v></c></row></sheetData>' }
	],
	workbookTail: ""
}

function sorted<T extends { sheet: number; startRow: number; startCol: number }>(areas: readonly T[]): T[] {
	return [...areas].sort((a, b) => a.sheet - b.sheet || a.startRow - b.startRow || a.startCol - b.startCol)
}

describe("sheet session: tracing formulas", () => {
	it("gives what a formula reads directly, a range as one area", async () => {
		const { session, info } = await openFixture(WORKBOOK)
		const one = info.sheets[0]!.id
		const result = await session.query("audit.trace", { sheet: one, row: 0, col: 2, direction: "precedents" })

		expect(result).toEqual({ areas: [{ sheet: one, startRow: 0, startCol: 0, endRow: 0, endCol: 1 }], more: false })

		const none = await session.query("audit.trace", { sheet: one, row: 0, col: 0, direction: "precedents" })

		expect(none).toEqual({ areas: [], more: false })
		session.close()
	})

	it("gives the formulas that read a cell directly, through ranges and on other sheets, one level only", async () => {
		const { session, info } = await openFixture(WORKBOOK)
		const [one, two] = info.sheets.map(sheet => sheet.id) as [number, number]
		const ofA1 = await session.query("audit.trace", { sheet: one, row: 0, col: 0, direction: "dependents" })

		if ("refused" in ofA1) throw new Error("refused")

		// B1 reads A1, C1 through A1:B1; A2 reads C1 (a second level) and is left out.
		expect(sorted(ofA1.areas)).toEqual([
			{ sheet: one, startRow: 0, startCol: 1, endRow: 0, endCol: 1 },
			{ sheet: one, startRow: 0, startCol: 2, endRow: 0, endCol: 2 }
		])

		const ofB1 = await session.query("audit.trace", { sheet: one, row: 0, col: 1, direction: "dependents" })

		if ("refused" in ofB1) throw new Error("refused")

		expect(sorted(ofB1.areas)).toEqual([
			{ sheet: one, startRow: 0, startCol: 2, endRow: 0, endCol: 2 },
			{ sheet: two, startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
		])
		session.close()
	})
})

// What the client shows of the first tile: the tile it fetched with every patch sent since folded in.
async function screen({ session, events }: OpenedFixture): Promise<() => Map<string, string>> {
	const shown = tileTexts(await firstTile(session, 0))
	const from = events.length

	return () => {
		for (const event of events.slice(from))
			if (event.type === "change")
				for (const patch of event.change.patches)
					if (patch.sheet === 0 && patch.tileRow === 0 && patch.tileCol === 0)
						for (const [cell, text] of tileTexts(patch)) shown.set(cell, text)

		return shown
	}
}

describe("sheet session: a query that builds the engine", () => {
	const QUERIES = {
		"audit.trace": session => session.query("audit.trace", { sheet: 0, row: 0, col: 1, direction: "precedents" }),
		formulaPreview: session => session.query("formulaPreview", { sheet: 0, formula: "=A1+1" })
	} satisfies Record<string, (session: OpenedFixture["session"]) => Promise<unknown>>

	it.each(Object.entries(QUERIES))("sends the results the file lacks (%s)", async (_, query) => {
		const opened = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f></c><c r="C1"><f>B1+1</f></c></row></sheetData>'
				}
			]
		})
		const { session } = opened
		const shown = await screen(opened)

		expect(await query(session)).not.toHaveProperty("refused")
		await vi.waitFor(() => expect([shown().get("0,1"), shown().get("0,2")]).toEqual(["2", "3"]))
		session.close()
	})

	it.each(Object.entries(QUERIES))("sends the volatile results it calculates again (%s)", async (_, query) => {
		const rows = Array.from({ length: 40 }, (_row, row) => `<row r="${row + 2}"><c r="A${row + 2}"><v>${row}</v></c></row>`)
		const opened = await openFixture({
			sheets: [
				{
					name: "One",
					body: `<sheetData><row r="1"><c r="A1"><f>RAND()</f><v>0.5</v></c><c r="B1"><f>A1*100</f><v>50</v></c></row>${rows.join("")}</sheetData>`
				}
			]
		})
		const { session } = opened
		const shown = await screen(opened)

		// Calculated to be viewed, the engine dropped again.
		await vi.waitFor(() => expect(shown().get("0,0")).not.toBe("0.5"), { timeout: 5_000 })

		const before = shown().get("0,0")

		await query(session)

		const held = tileTexts(await firstTile(session, 0))

		expect(held.get("0,0")).not.toBe(before)
		expect([shown().get("0,0"), shown().get("0,1")]).toEqual([held.get("0,0"), held.get("0,1")])
		session.close()
	})
})

describe("sheet session: error checking", () => {
	it("steps through the cells holding errors, round past the end", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="C1" t="e"><f>1/0</f><v>#DIV/0!</v></c></row>' +
						'<row r="3"><c r="B3" t="e"><v>#N/A</v></c></row></sheetData>'
				}
			],
			workbookTail: ""
		})
		const one = info.sheets[0]!.id

		expect(await session.query("audit.nextError", { sheet: one, row: 0, col: 0 })).toEqual({ row: 0, col: 2 })
		expect(await session.query("audit.nextError", { sheet: one, row: 0, col: 2 })).toEqual({ row: 2, col: 1 })
		expect(await session.query("audit.nextError", { sheet: one, row: 2, col: 1 })).toEqual({ row: 0, col: 2 })
		session.close()
	})

	it("answers null for a sheet without errors", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }],
			workbookTail: ""
		})

		expect(await session.query("audit.nextError", { sheet: info.sheets[0]!.id, row: 0, col: 0 })).toBeNull()
		session.close()
	})

	// B1 beside A1 (0), which shows `text` once the workbook opened is calculated.
	async function calculated(b1: string, text: string, workbookTail = "") {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: `<sheetData><row r="1"><c r="A1"><v>0</v></c>${b1}</row></sheetData>` }],
			workbookTail
		})
		const sheet = info.sheets[0]!.id

		await session.intent()
		expect(tileEntry(await firstTile(session, sheet), 0, 1)?.text).toBe(text)

		return { session, sheet }
	}

	it.each([
		["the file keeps no result for", '<c r="B1"><f>1/A1</f></c>', ""],
		["kept stale under fullCalcOnLoad", '<c r="B1"><f>1/A1</f><v>0</v></c>', '<calcPr calcId="1" fullCalcOnLoad="1"/>'],
		["of a volatile formula", '<c r="B1"><f>1/OFFSET(A1,0,0)</f><v>4</v></c>', ""]
	])("finds an error calculated here %s", async (_, b1, workbookTail) => {
		const { session, sheet } = await calculated(b1, "#DIV/0!", workbookTail)

		expect(await session.query("audit.nextError", { sheet, row: 0, col: 0 })).toEqual({ row: 0, col: 1 })
		expect(await session.query("audit.nextError", { sheet, row: 5, col: 5 })).toEqual({ row: 0, col: 1 })
		session.close()
	})

	it("passes over a stored error whose formula gives none now", async () => {
		const { session, sheet } = await calculated('<c r="B1" t="e"><f>OFFSET(A1,0,0)+1</f><v>#DIV/0!</v></c>', "1")

		expect(await session.query("audit.nextError", { sheet, row: 0, col: 0 })).toBeNull()
		session.close()
	})
})
