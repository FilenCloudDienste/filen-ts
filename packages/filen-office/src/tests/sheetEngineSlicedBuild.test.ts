import { describe, expect, it } from "vitest"
import type { SheetEvent } from "../core/sheet/protocol"
import { FormulaEngine, type EngineSheet } from "../core/sheet/formula/index"
import { cells, changeOf, openFixture, tileEntry } from "./sheetSessionFixtures"

// The engine built a slice at a time (slicedBuild.ts): the build and calculation yield between parts, and the
// session answers tiles while a build runs beside its queue, every other call waiting for it.

const ROWS = 3000

function body(): string {
	let rows = ""

	for (let row = 1; row <= ROWS; row++)
		rows += `<row r="${String(row)}"><c r="A${String(row)}"><v>${String(row)}</v></c><c r="B${String(row)}"><f>A${String(row)}*2</f><v>${String(row * 2)}</v></c></row>`

	return `<sheetData>${rows}</sheetData>`
}

// A slicing that gives the host a turn at every yield.
const EVERY_YIELD = { sliceMs: 0, now: () => 0, pause: () => new Promise<void>(resolve => setTimeout(resolve, 0)) }

async function until(check: () => boolean): Promise<void> {
	for (let turn = 0; turn < 10_000 && !check(); turn++) await new Promise(resolve => setTimeout(resolve, 0))

	if (!check()) throw new Error("never came")
}

function engineState(events: readonly SheetEvent[], state: string): boolean {
	return events.some(event => event.type === "engine" && event.state === state)
}

describe("the engine built a slice at a time", () => {
	it("yields between the parts of its build and calculation, and calculates as a build in one go", () => {
		const rows: EngineSheet["rows"] = []

		for (let row = 0; row < 20_000; row++) rows.push([row, `=A${String(row + 1)}*2`, `=SUM(A$1:A${String(row + 1)})`])

		let yields = 0

		const steps = new FormulaEngine(
			[{ name: "S", rows: structuredClone(rows), formulas: [] }],
			[],
			false,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			false,
			null,
			new Set(),
			true
		)
		const generator = steps.buildSteps()

		for (let step = generator.next(); step.done !== true; step = generator.next()) yields++

		const whole = new FormulaEngine([{ name: "S", rows: structuredClone(rows), formulas: [] }], [])

		try {
			expect(yields).toBeGreaterThan(20)

			for (const row of [0, 1, 4095, 4096, 12_345, 19_999]) {
				expect(steps.result(0, row, 1)).toEqual(whole.result(0, row, 1))
				expect(steps.result(0, row, 2)).toEqual(whole.result(0, row, 2))
			}
		} finally {
			steps.destroy()
			whole.destroy()
		}
	})

	it("answers tiles while the session builds it, and runs an edit once it is built", async () => {
		const { session, info, events } = await openFixture({ sheets: [{ name: "One", body: body() }] }, { slicing: EVERY_YIELD })
		const sheet = info.sheets[0]?.id ?? 0

		try {
			expect(await session.intent()).toEqual({ state: "writable" })

			await until(() => engineState(events, "building"))

			const [tile] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

			// Read while the build ran: its stored results.
			expect(engineState(events, "ready")).toBe(false)
			expect(tile === undefined ? null : tileEntry(tile, 2, 1)?.text).toBe("6")

			const edited = session.command({ type: "cells.set", sheet, cells: cells([[2, 0, "10"]]) })

			changeOf(await edited)

			expect(engineState(events, "ready")).toBe(true)

			const [after] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

			expect(after === undefined ? null : tileEntry(after, 2, 1)?.text).toBe("20")
		} finally {
			session.close()
		}
	})

	it("builds over an error cell whose text reads as a formula, holding that text as text", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1" t="e"><v>=1+1</v></c></row><row r="2"><c r="A2"><v>5</v></c><c r="B2"><f>A2*2</f><v>10</v></c></row></sheetData>'
				}
			]
		})
		const sheet = info.sheets[0]?.id ?? 0

		try {
			expect(await session.intent()).toEqual({ state: "writable" })

			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[1, 0, "7"]]) }))

			const [tile] = (await session.tiles(sheet, Uint32Array.of(0, 0))).tiles

			expect(tile === undefined ? null : tileEntry(tile, 1, 1)?.text).toBe("14")
			expect(tile === undefined ? null : tileEntry(tile, 0, 0)?.text).toBe("=1+1")
		} finally {
			session.close()
		}
	})
})
