import { describe, expect, it } from "vitest"
import { CF_NO_FORMAT } from "../core/sheet/cf/edit"
import type { SheetValidationRule } from "../core/sheet/dv/xlsx"
import type { SheetCommand, SheetLocale, SheetRange, SheetSessionApi } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { settle } from "./sheetNotesFixtures"
import { cells, changeOf, firstTile, IMMEDIATE, numeric, tileEntry } from "./sheetSessionFixtures"

// A time in an .ods is edited as the time alone, and read with 1899-12-30, the file's day 0, before it too.

const US: SheetLocale = { decimal: ".", group: ",", argument: ",", dateOrder: "mdy" }
const HALF_PAST_TWELVE = "1899-12-30 12:30"
// 12.5 / 24 in the 15 digits a formula's number is written with.
const SERIAL = "0.520833333333333"
const TIME_ROW =
	'<table:table-row><table:table-cell office:value-type="time" office:time-value="PT12H30M00S"><text:p>12:30</text:p></table:table-cell></table:table-row>'
const TIME_RULE: SheetValidationRule = {
	type: "time",
	operator: "between",
	value1: "",
	value2: "",
	allowBlank: true,
	inCellDropdown: true,
	showInputMessage: true,
	promptTitle: "",
	prompt: "",
	showErrorMessage: true,
	errorStyle: "stop",
	errorTitle: "",
	error: ""
}
const COLUMN: SheetRange = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }

async function open(): Promise<SheetSessionApi> {
	const opened = await inThreadSheetHost().open(
		odsBytes({ body: table("One", TIME_ROW) }),
		{ kind: "ods", slicing: IMMEDIATE, settings: { locale: US } },
		() => undefined
	)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	await opened.session.layout(0)
	await settle()

	return opened.session
}

async function run(session: SheetSessionApi, command: SheetCommand): Promise<void> {
	changeOf(await session.command(command))
}

// What editing each of column A's first `rows` cells starts from, and whether it holds a number. No input of its own
// where the cell shows it.
async function column(session: SheetSessionApi, rows: number): Promise<{ input: string | undefined; number: boolean }[]> {
	const tile = await firstTile(session, 0)

	return Array.from({ length: rows }, (_, row) => {
		const entry = tileEntry(tile, row, 0)

		return { input: entry?.input ?? entry?.text, number: numeric(entry?.flags ?? 0) }
	})
}

describe("times edited in an ODS file", () => {
	it("stay times when entered as shown and when their minutes change", async () => {
		const session = await open()

		expect(await column(session, 1)).toEqual([{ input: "12:30", number: true }])

		const entries = [HALF_PAST_TWELVE, "1899-12-30 12:45", "14:15", "12:30"]

		await run(session, { type: "cells.set", sheet: 0, cells: cells(entries.map((text, index) => [index, 0, text] as const)) })

		expect(await column(session, 4)).toEqual([
			{ input: "12:30", number: true },
			{ input: "12:45", number: true },
			{ input: "14:15", number: true },
			{ input: "12:30", number: true }
		])

		session.close()
	})

	it("stay times at midnight", async () => {
		const session = await open()

		await run(session, { type: "cells.set", sheet: 0, cells: cells([[0, 0, "0:00"]]) })

		const [midnight] = await column(session, 1)

		expect(midnight).toEqual({ input: "00:00", number: true })

		await run(session, {
			type: "cells.set",
			sheet: 0,
			cells: cells([
				[1, 0, midnight?.input ?? ""],
				[2, 0, "1899-12-30"]
			])
		})

		expect((await column(session, 3)).slice(1)).toEqual([
			{ input: "00:00", number: true },
			{ input: "00:00", number: true }
		])

		session.close()
	})

	it("are read in a conditional format's value and thresholds", async () => {
		const session = await open()

		await run(session, {
			type: "conditionalFormat.add",
			sheet: 0,
			ranges: [COLUMN],
			rule: { kind: "cellIs", operator: "greaterThan", value1: HALF_PAST_TWELVE, value2: "", format: { ...CF_NO_FORMAT, bold: true } }
		})
		await run(session, {
			type: "conditionalFormat.add",
			sheet: 0,
			ranges: [COLUMN],
			rule: {
				kind: "colorScale",
				points: [
					{ threshold: { kind: "num", value: HALF_PAST_TWELVE, gte: true }, color: 0xff0000 },
					{ threshold: { kind: "max", value: "", gte: true }, color: 0x00ff00 }
				]
			}
		})

		const listed = await session.query("conditionalFormat.rules", { sheet: 0 })

		expect(listed?.rules.map(entry => entry.rule)).toMatchObject([
			{ kind: "colorScale", points: [{ threshold: { value: SERIAL } }, {}] },
			{ kind: "cellIs", value1: SERIAL }
		])

		session.close()
	})

	it("are read as a series' stop value", async () => {
		const session = await open()

		await run(session, {
			type: "cells.set",
			sheet: 0,
			cells: cells([[0, 0, "0"]])
		})
		await run(session, {
			type: "fill.series",
			sheet: 0,
			range: COLUMN,
			orientation: "cols",
			options: { type: "linear", dateUnit: "day", step: 0.25, stop: HALF_PAST_TWELVE, trend: false }
		})

		expect((await column(session, 4)).map(entry => entry.number)).toEqual([true, true, true, false])

		session.close()
	})

	it("are checked against a validation as the time they become", async () => {
		const session = await open()

		await run(session, {
			type: "validation.set",
			sheet: 0,
			ranges: [COLUMN],
			rule: { ...TIME_RULE, value1: "12:00", value2: "13:00" }
		})

		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: HALF_PAST_TWELVE })).toBeNull()
		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "1899-12-30 14:30" })).not.toBeNull()

		session.close()
	})

	it("are read in a validation's bounds, which show as times again", async () => {
		const session = await open()

		await run(session, {
			type: "validation.set",
			sheet: 0,
			ranges: [COLUMN],
			rule: { ...TIME_RULE, value1: "1899-12-30", value2: HALF_PAST_TWELVE }
		})

		expect(await session.query("validation.rule", { sheet: 0, row: 0, col: 0 })).toMatchObject({ value1: "00:00", value2: "12:30" })
		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "12:15" })).toBeNull()
		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "12:45" })).not.toBeNull()

		session.close()
	})

	it("take their format when pasted from HTML", async () => {
		const session = await open()

		await run(session, {
			type: "clipboard.pasteHtml",
			sheet: 0,
			at: { row: 1, col: 0 },
			html: `<table><tr><td style="font-weight: bold">${HALF_PAST_TWELVE}</td></tr></table>`,
			text: HALF_PAST_TWELVE
		})

		expect((await column(session, 2))[1]).toEqual({ input: "12:30", number: true })

		session.close()
	})
})

describe("dates before March 1900 in an ODS file", () => {
	it("are the same day in a validation's bound, its dialog and its check", async () => {
		const session = await open()

		await run(session, {
			type: "validation.set",
			sheet: 0,
			ranges: [COLUMN],
			rule: { ...TIME_RULE, type: "date", operator: "equal", value1: "1900-01-15" }
		})

		expect(await session.query("validation.rule", { sheet: 0, row: 0, col: 0 })).toMatchObject({ value1: "1900-01-15" })
		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "1900-01-15" })).toBeNull()
		expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "1900-01-16" })).not.toBeNull()

		session.close()
	})

	it("are the same day in a validation's formulas", async () => {
		const session = await open()

		for (const rule of [
			{ ...TIME_RULE, type: "date", operator: "equal", value1: "=DATE(1900,1,15)" },
			{ ...TIME_RULE, type: "custom", value1: "=DAY(A1)=15" }
		] as const) {
			await run(session, { type: "validation.set", sheet: 0, ranges: [COLUMN], rule })

			expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "1900-01-15" }), rule.value1).toBeNull()
			expect(await session.query("validation.check", { sheet: 0, row: 0, col: 0, input: "1900-01-16" }), rule.value1).not.toBeNull()
		}

		session.close()
	})
})
