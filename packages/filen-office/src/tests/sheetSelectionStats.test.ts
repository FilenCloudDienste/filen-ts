import { describe, expect, it } from "vitest"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetQueryRequest, type SheetRange } from "../core/sheet/protocol"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { cells, changeOf, firstTile, workerPair } from "./sheetSessionFixtures"
import { budget, cpuMs } from "./timing"

// The status bar's Count, Numerical Count, Sum, Average, Minimum and Maximum of a selection (Excel's "View summary
// data on the status bar").

const range = (startRow: number, startCol: number, endRow: number, endCol: number): SheetRange => ({ startRow, startCol, endRow, endCol })
const WHOLE = range(0, 0, SHEET_MAX_ROWS - 1, SHEET_MAX_COLS - 1)

describe("selection stats", () => {
	it("counts what cells hold and sums their numbers, formula results included", async () => {
		const rows = [
			[1, "text", { f: "A1*2", v: 2 }],
			[3, null, { f: '"x"', v: "x" }]
		]
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody(rows) }] })
		const stats = await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 1, 2)] })

		expect(stats).toMatchObject({ count: 5, numericCount: 3, sum: "6", average: "2", min: "1", max: "3", error: false })
	})

	it("gives the least and greatest number, negatives included", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([[-4, "x", 7.5, 0]]) }] })

		expect(await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 0, 3)] })).toMatchObject({
			numericCount: 3,
			min: "-4",
			max: "7.5"
		})
	})

	it("walks only the cells a whole-sheet selection holds", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([[4], [null, 6]]) }] })

		expect(await session.query("selectionStats", { sheet: 0, ranges: [WHOLE] })).toMatchObject({ count: 2, sum: "10", average: "5" })
	})

	it("counts a cell twice where ranges overlap, as Excel does", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([[2, 3]]) }] })
		const stats = await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 0, 1), range(0, 1, 0, 1)] })

		expect(stats).toMatchObject({ count: 3, numericCount: 3, sum: "8" })
	})

	it("shows no Sum or Average when a cell shows an error", async () => {
		const body = sheetBody([[1], [2]]).replace("</row></sheetData>", '<c r="B2" t="e"><v>#DIV/0!</v></c></row></sheetData>')
		const { session } = await openKeys({ sheets: [{ name: "One", body }] })

		expect(await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 1, 1)] })).toMatchObject({
			count: 3,
			numericCount: 2,
			sum: "",
			average: "",
			min: "",
			max: "",
			error: true
		})
	})

	it("counts an error whose stored text reads as a formula as an error", async () => {
		const body = sheetBody([[5], [6]]).replace("</row></sheetData>", '<c r="B2" t="e"><v>=1+1</v></c></row></sheetData>')
		const { session } = await openKeys({ sheets: [{ name: "One", body }] })

		expect(await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 1, 1)] })).toMatchObject({
			count: 3,
			numericCount: 2,
			sum: "",
			average: "",
			error: true
		})
	})

	it("leaves out hidden rows and columns", async () => {
		const body = sheetBody([
			[1, 10],
			[2, 20],
			[4, 40]
		])
			.replace('<row r="2">', '<row r="2" hidden="1">')
			.replace("<sheetData>", '<cols><col min="2" max="2" width="9" hidden="1"/></cols><sheetData>')
		const { session } = await openKeys({ sheets: [{ name: "One", body }] })

		expect(await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 2, 1)] })).toMatchObject({
			count: 2,
			sum: "5",
			average: "2.5"
		})
	})

	it("reads a text file's fields as numbers, errors and text", async () => {
		const { session } = await openKeys("1,2.5\nname,\n3,#N/A\n")

		expect(await session.query("selectionStats", { sheet: 0, ranges: [range(0, 0, 1, 1)] })).toMatchObject({
			count: 3,
			numericCount: 2,
			sum: "3.5",
			average: "1.75",
			min: "1",
			max: "2.5",
			error: false
		})
		expect(await session.query("selectionStats", { sheet: 0, ranges: [WHOLE] })).toMatchObject({ count: 5, error: true, sum: "" })
	})

	it("add up a text file's numbers grouped by lakhs and crores where the locale groups so", async () => {
		const indian = { decimal: ".", group: ",", argument: ",", dateOrder: "dmy", indianGrouping: true } as const
		const request = { sheet: 0, ranges: [WHOLE] }
		const text = '"1,23,456","12,34,567"\n"1,234",x'
		const grouped = await openKeys(text, { settings: { locale: indian } })
		const plain = await openKeys(text)

		expect(await grouped.session.query("selectionStats", request)).toMatchObject({ count: 4, numericCount: 3, sum: "1359257" })
		expect(await plain.session.query("selectionStats", request)).toMatchObject({ count: 4, numericCount: 1, sum: "1234" })
	})

	// Fractions whose sum depends on the order they are added in, text and empty cells among them.
	const LARGE = Array.from({ length: 12_000 }, (_, row) => [row / 7, row % 5 === 0 ? "x" : -row / 3, row % 11 === 0 ? null : row * 1.1])
	const LARGE_FILES = [
		{ kind: "text file", source: LARGE.map(row => row.map(value => value ?? "").join(",")).join("\n") },
		{ kind: "workbook", source: { sheets: [{ name: "One", body: sheetBody(LARGE) }] } }
	]
	// A slice is up whenever it is looked at; a turn is a macrotask, as a worker's are.
	const turn = (): Promise<void> =>
		new Promise(resolve => {
			setTimeout(resolve, 0)
		})
	const TURNS = { slicing: { sliceMs: 0, now: () => 0, pause: turn } }

	it.each(LARGE_FILES)("lets a tile asked for during a large $kind's summary answer first, and goes on after it", async ({ source }) => {
		const request = { sheet: 0, ranges: [range(0, 0, 8_999, 2), range(5_000, 1, SHEET_MAX_ROWS - 1, 2)] }
		const unsliced = await openKeys(source)
		const whole = await unsliced.session.query("selectionStats", request)
		const { session } = await openKeys(source, TURNS)

		await session.layout(0)
		await turn()
		// Nothing waits behind it: one call answers it all, turns or not.
		expect(await session.query("selectionStats", request)).toEqual({ ...whole, version: expect.any(Number) as number })

		// Asked, given time to start, stopped by a tile and asked again until it reaches the end.
		const walk = async (asked: SheetQueryRequest<"selectionStats">) => {
			let next = asked
			let stops = 0

			for (;;) {
				const order: string[] = []
				const stats = session.query("selectionStats", next).finally(() => order.push("stats"))

				await turn()

				const tile = firstTile(session, 0).finally(() => order.push("tile"))
				const answer = await stats

				expect((await tile).count).toBeGreaterThan(0)
				expect(order).toEqual(["stats", "tile"])

				if (answer.resume === undefined) return { answer, stops }

				// What it holds crosses to the page and back.
				next = { ...asked, resume: structuredClone(answer.resume) }
				stops++

				if (stops > 100) throw new Error("The walk makes no progress")
			}
		}
		const resumed = await walk(request)

		expect(resumed.stops).toBeGreaterThan(2)
		expect(resumed.answer).toEqual({ ...whole, version: resumed.answer.version })

		// An edit starts a stopped walk over, and an error found before a stop is kept past it.
		const stopped = session.query("selectionStats", request)

		await turn()
		await session.layout(0)

		const { resume } = await stopped

		if (resume === undefined) throw new Error("The walk was not stopped")

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 0, "#N/A"]]) }))

		const edited = await session.query("selectionStats", request)

		expect(edited).toMatchObject({ count: whole.count, numericCount: whole.numericCount - 1, error: true, sum: "" })
		expect(await session.query("selectionStats", { ...request, resume })).toEqual(edited)
		expect((await walk(request)).answer).toEqual(edited)

		unsliced.session.close()
		session.close()
	})

	it("stops an aborted summary, saying it did not finish", async () => {
		const { session } = await openKeys(LARGE_FILES[0]?.source ?? "", TURNS)

		await session.layout(0)
		await turn()

		let reads = 0
		const signal = {
			get aborted(): boolean {
				reads++

				return reads > 2
			}
		}
		const stats = await session.query("selectionStats", { sheet: 0, ranges: [WHOLE] }, { signal })

		expect(stats.resume).toBeDefined()
		expect(reads).toBe(3)
		session.close()
	})

	it("answers a tile between the parts of a worker's summary", async () => {
		const pair = workerPair()
		const text = Array.from({ length: 200_000 }, (_, row) => `${String(row)},a,b,c,d`).join("\n")
		const opened = await pair.host.open(new TextEncoder().encode(text), { kind: "csv" }, () => undefined)

		if (opened.kind !== "opened") throw new Error(`expected an open, got ${opened.kind}`)

		const session = opened.session

		await session.layout(0)

		const stats = session.query("selectionStats", { sheet: 0, ranges: [WHOLE] })
		const tile = firstTile(session, 0)
		const stopped = await stats

		expect((await tile).count).toBeGreaterThan(0)
		expect(stopped.resume).toBeDefined()

		let answer = stopped

		while (answer.resume !== undefined)
			answer = await session.query("selectionStats", { sheet: 0, ranges: [WHOLE], resume: answer.resume })

		expect(answer).toMatchObject({ count: 1_000_000, numericCount: 200_000, sum: "19999900000" })
		pair.close()
	})

	it("sums 100k cells of a whole-sheet selection within budget", async () => {
		const rows = Array.from({ length: 20_000 }, (_, row) => [row, row + 1, row + 2, row + 3, row + 4])
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody(rows) }] })

		await session.query("selectionStats", { sheet: 0, ranges: [WHOLE] })

		let least = Number.POSITIVE_INFINITY
		let stats = null

		for (let run = 0; run < 3; run++) {
			const start = cpuMs()

			stats = await session.query("selectionStats", { sheet: 0, ranges: [WHOLE] })
			least = Math.min(least, cpuMs() - start)
		}

		expect(stats).toMatchObject({ count: 100_000, numericCount: 100_000 })
		expect(least).toBeLessThanOrEqual(budget(100))
	})
})
