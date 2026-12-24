import { describe, expect, it } from "vitest"
import { autoFillWrites } from "../core/sheet/fill/fill"
import type { FillSourceCell, FillValue, SeriesRequest } from "../core/sheet/fill/series"
import { SHEET_MAX_EDIT_CELLS, type SheetCommandResult, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import { firstTile, openFixture, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { STYLES } from "./xlsxWriteFixtures"

// The fill handle (fill.auto) and the Series dialog (fill.series) over sessions: what the cells hold after, their
// formats, formulas moved, the selection, undo, refusals, and saves that reopen as the session held them.

async function texts(session: SheetSessionApi, at: readonly (readonly [number, number])[]): Promise<string[]> {
	const tile = await firstTile(session, 0)

	return at.map(([row, col]) => tileEntry(tile, row, col)?.text ?? "")
}

function auto(
	session: SheetSessionApi,
	source: SheetRange,
	target: SheetRange,
	mode: "auto" | "alternate" = "auto"
): Promise<SheetCommandResult> {
	return session.command({ type: "fill.auto", sheet: 0, source, target, mode })
}

const GERMAN = { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } as const

const column = (rows: number, col = 0): (readonly [number, number])[] => Array.from({ length: rows }, (_, row) => [row, col] as const)

describe("fill.auto", () => {
	it("extends numbers, steps dates in their format, moves formulas, and selects what it filled", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="1"><v>45306</v></c><c r="C1"><f>A1*10</f><v>10</v></c>' +
			'<c r="D1" t="inlineStr"><is><t>Mon</t></is></c></row>' +
			'<row r="2"><c r="A2"><v>3</v></c><c r="B2" s="1"><v>45307</v></c><c r="C2"><f>A2*10</f><v>30</v></c>' +
			'<c r="D2" t="inlineStr"><is><t>Wed</t></is></c></row></sheetData>'
		const { session } = await openFixture({ sheets: [{ name: "S", body }] })
		const result = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 3 },
			{ startRow: 0, startCol: 0, endRow: 3, endCol: 3 }
		)

		expect(result.ok).toBe(true)
		expect(result.ok ? result.change.selection : null).toEqual({
			sheet: 0,
			activeRow: 0,
			activeCol: 0,
			ranges: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 3 }]
		})
		expect(
			await texts(session, [
				[2, 0],
				[3, 0],
				[2, 1],
				[3, 1],
				[2, 2],
				[3, 2],
				[2, 3],
				[3, 3]
			])
		).toEqual(["5", "7", "1/17/2024", "1/18/2024", "50", "70", "Fri", "Sun"])

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 3, 2)?.input).toBe("=A4*10")
		expect(tileEntry(tile, 3, 1)?.style).toBe(tileEntry(tile, 1, 1)?.style)

		const reopened = await openFixture(await savedBytes(session))

		expect(
			await texts(reopened.session, [
				[3, 0],
				[3, 1],
				[3, 3]
			])
		).toEqual(["7", "1/18/2024", "Sun"])
	})

	it("steps a time-formatted cell by an hour and dates a month apart by months", async () => {
		const styles = STYLES.replace(
			'<cellXfs count="2">',
			'<cellXfs count="3"><xf numFmtId="20" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>'
		)
		// Style 0 is now h:mm, 1 General, 2 m/d/yyyy.
		const body =
			'<sheetData><row r="1"><c r="A1"><v>0.375</v></c><c r="B1" s="2"><v>45306</v></c></row>' +
			'<row r="2"><c r="B2" s="2"><v>45337</v></c></row></sheetData>'
		const { session } = await openFixture({ sheets: [{ name: "S", body }], styles })

		expect(
			(await auto(session, { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, { startRow: 0, startCol: 0, endRow: 3, endCol: 0 })).ok
		).toBe(true)
		expect(
			(await auto(session, { startRow: 0, startCol: 1, endRow: 1, endCol: 1 }, { startRow: 0, startCol: 1, endRow: 3, endCol: 1 })).ok
		).toBe(true)
		expect(
			await texts(session, [
				[1, 0],
				[2, 0],
				[3, 0],
				[2, 1],
				[3, 1]
			])
		).toEqual(["10:00", "11:00", "12:00", "3/15/2024", "4/15/2024"])
	})

	it("copies one number, or extends it with Ctrl held, and undoes in one step", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[2]]) }] })
		const one = { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
		const down = { startRow: 0, startCol: 0, endRow: 3, endCol: 0 }

		await auto(session, one, down)
		expect(await texts(session, column(4))).toEqual(["2", "2", "2", "2"])

		await session.undo()
		expect(await texts(session, column(4))).toEqual(["2", "", "", ""])

		await auto(session, one, down, "alternate")
		expect(await texts(session, column(4))).toEqual(["2", "3", "4", "5"])
	})

	it("fills up and left from the source's far end", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([[], [], [null, null, "Item 1", "Item 2"], [null, null, 5]]) }]
		})

		await auto(session, { startRow: 2, startCol: 2, endRow: 3, endCol: 2 }, { startRow: 0, startCol: 2, endRow: 3, endCol: 2 })
		expect(await texts(session, column(2, 2))).toEqual(["Item 0", "4"])

		await auto(session, { startRow: 2, startCol: 2, endRow: 2, endCol: 3 }, { startRow: 2, startCol: 0, endRow: 2, endCol: 3 })
		expect(
			await texts(session, [
				[2, 0],
				[2, 1]
			])
		).toEqual(["Item -1", "Item 0"])
	})

	it("refuses merged cells in the way and a target that is not the source grown one way", async () => {
		const body = `${sheetBody([[1], [2]])}<mergeCells count="1"><mergeCell ref="A3:B3"/></mergeCells>`
		const { session } = await openKeys({ sheets: [{ name: "S", body }] })
		const merged = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
			{ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }
		)

		expect(merged.ok ? null : merged.refusal.reason).toBe("merged")

		const sideways = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
			{ startRow: 0, startCol: 0, endRow: 4, endCol: 2 }
		)

		expect(sideways.ok && sideways.change.patches.length === 0).toBe(true)
	})

	it("fills a text file's fields", async () => {
		const { session } = await openKeys("1,Mon\n2,Tue\n")
		const result = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
			{ startRow: 0, startCol: 0, endRow: 3, endCol: 1 }
		)

		expect(result.ok).toBe(true)
		expect(
			await texts(session, [
				[2, 0],
				[3, 0],
				[2, 1],
				[3, 1]
			])
		).toEqual(["3", "4", "Wed", "Thu"])

		for (const [body, expected] of [
			["0.1\n0.2\n", ["0.3", "0.4"]],
			["1.1\n2.2\n", ["3.3", "4.4"]],
			["1000000000000001\n1000000000000002\n", ["1000000000000003", "1000000000000004"]]
		] as const) {
			const decimals = await openKeys(body)

			expect(
				(
					await auto(
						decimals.session,
						{ startRow: 0, startCol: 0, endRow: 1, endCol: 0 },
						{ startRow: 0, startCol: 0, endRow: 3, endCol: 0 }
					)
				).ok
			).toBe(true)
			expect(
				await texts(decimals.session, [
					[2, 0],
					[3, 0]
				])
			).toEqual(expected)
		}
	})

	it("keeps the zero padding of a text file's integers", async () => {
		const filled = async (body: string, source: [number, number], target: [number, number], mode?: "alternate"): Promise<string[]> => {
			const { session } = await openKeys(body)
			const range = ([startRow, endRow]: [number, number]): SheetRange => ({ startRow, startCol: 0, endRow, endCol: 0 })

			expect((await auto(session, range(source), range(target), mode)).ok).toBe(true)

			return texts(session, column(target[1] + 1))
		}

		expect(await filled("007\n008\n", [0, 1], [0, 3])).toEqual(["007", "008", "009", "010"])
		expect(await filled("098\n099\n", [0, 1], [0, 3])).toEqual(["098", "099", "100", "101"])
		expect(await filled("01\n", [0, 0], [0, 2], "alternate")).toEqual(["01", "02", "03"])
		expect(await filled("x\nx\n09\n10\n", [2, 3], [0, 3])).toEqual(["07", "08", "09", "10"])
		expect(await filled("001\n000\n", [0, 1], [0, 2])).toEqual(["001", "000", "-001"])
		// Position by position, each field its own padding.
		expect(await filled("007\nabc\n5\n", [0, 2], [0, 5])).toEqual(["007", "abc", "5", "008", "abc", "6"])
		// Not an integer, or not padded.
		expect(await filled("0.5\n1.5\n", [0, 1], [0, 2])).toEqual(["0.5", "1.5", "2.5"])
		expect(await filled("00.5\n01.5\n", [0, 1], [0, 2])).toEqual(["00.5", "01.5", "2.5"])
		expect(await filled("0\n1\n", [0, 1], [0, 2])).toEqual(["0", "1", "2"])
	})

	it("reads and writes a text file's numbers in the session's locale, leaving grouped and percent fields text", async () => {
		const { session } = await openKeys("1,5;1.234,5;1.234,5;5%\n2,5;1.234,5;x;6%\n")

		session.configure({ locale: GERMAN })

		const result = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 3 },
			{ startRow: 0, startCol: 0, endRow: 3, endCol: 3 }
		)

		expect(result.ok).toBe(true)
		expect(
			await texts(session, [
				[2, 0],
				[3, 0],
				[2, 1],
				[3, 1],
				[2, 2],
				[2, 3],
				[3, 3]
			])
		).toEqual(["3,5", "4,5", "1.234,5", "1.234,5", "1.234,6", "7%", "8%"])
	})

	it("writes a text file's numbers with the decimal point its fields used where the locale's is U+066B", async () => {
		const { session } = await openKeys("1.5;1\u066b5\n2.5;2\u066b5\n")

		session.configure({ locale: { decimal: "\u066b", group: "\u066c", argument: ";", dateOrder: "dmy" } })

		const result = await auto(
			session,
			{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
			{ startRow: 0, startCol: 0, endRow: 3, endCol: 1 }
		)

		expect(result.ok).toBe(true)
		expect(
			await texts(session, [
				[2, 0],
				[3, 0],
				[2, 1],
				[3, 1]
			])
		).toEqual(["3.5", "4.5", "3\u066b5", "4\u066b5"])
	})

	it("refuses a source block past the cells one edit takes without reading it", () => {
		let reads = 0
		const read = (): FillSourceCell => {
			reads++

			return { kind: "number", value: 1, temporal: "none" }
		}
		const copy = (): ((k: number) => FillValue) => () => ({ kind: "copy" })
		// Ten columns deep enough to pass the bound, dragged one row down: ten targets.
		const rows = Math.floor(SHEET_MAX_EDIT_CELLS / 10)

		expect(
			autoFillWrites(
				{ startRow: 0, startCol: 0, endRow: rows, endCol: 9 },
				{ startRow: 0, startCol: 0, endRow: rows + 1, endCol: 9 },
				"auto",
				read,
				copy
			)
		).toBe("tooLarge")
		expect(reads).toBe(0)

		const filled = autoFillWrites(
			{ startRow: 0, startCol: 0, endRow: rows - 1, endCol: 9 },
			{ startRow: 0, startCol: 0, endRow: rows, endCol: 9 },
			"auto",
			read,
			copy
		)

		expect(filled !== "tooLarge" && filled?.values.length).toBe(10)
		expect(reads).toBe(SHEET_MAX_EDIT_CELLS)
	})
})

const LINEAR: SeriesRequest = { type: "linear", dateUnit: "day", step: 1, stop: null, trend: false }

describe("fill.series", () => {
	it("steps each column from its first cell, keeping its format", async () => {
		const body = '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1" s="1"><v>45322</v></c></row></sheetData>'
		const { session } = await openFixture({ sheets: [{ name: "S", body }] })
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 0 }

		await session.command({ type: "fill.series", sheet: 0, range, orientation: "cols", options: { ...LINEAR, step: 5 } })
		await session.command({
			type: "fill.series",
			sheet: 0,
			range: { ...range, startCol: 1, endCol: 1 },
			orientation: "cols",
			options: { ...LINEAR, type: "date", dateUnit: "month" }
		})

		expect(
			await texts(session, [
				[1, 0],
				[2, 0],
				[3, 0],
				[1, 1],
				[2, 1],
				[3, 1]
			])
		).toEqual(["6", "11", "16", "2/29/2024", "3/31/2024", "4/30/2024"])
	})

	it("leaves a line whose first cell is not a number", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([["x"], [7]]) }] })
		const result = await session.command({
			type: "fill.series",
			sheet: 0,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 },
			orientation: "cols",
			options: LINEAR
		})

		expect(result.ok && result.change.patches.length === 0).toBe(true)
		expect(await texts(session, column(3))).toEqual(["x", "7", ""])
	})

	it("keeps the zero padding of a text file's integers, but not in dates' serials or by a broken step", async () => {
		const filled = async (body: string, options: Partial<SeriesRequest>): Promise<string[]> => {
			const { session } = await openKeys(body)
			const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 0 }

			await session.command({ type: "fill.series", sheet: 0, range, orientation: "cols", options: { ...LINEAR, ...options } })

			return texts(session, column(4))
		}

		expect(await filled("007\n", { stop: "9" })).toEqual(["007", "008", "009", ""])
		expect(await filled("007\n008\n", { trend: true })).toEqual(["007", "008", "009", "010"])
		expect(await filled("007\n008\n", { type: "autoFill" })).toEqual(["007", "008", "009", "010"])
		expect(await filled("05\n", { type: "growth", step: 4 })).toEqual(["05", "20", "80", "320"])
		expect(await filled("07\n", { step: 0.5 })).toEqual(["07", "7.5", "8", "8.5"])
		expect(await filled("007\n", { type: "date" })).toEqual(["007", "8", "9", "10"])
	})

	it("reads a text file's stop value and fields in the session's locale", async () => {
		const { session } = await openKeys("0,5;x;y\n;a;b\n")

		session.configure({ locale: GERMAN })

		const range = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }

		await session.command({
			type: "fill.series",
			sheet: 0,
			range,
			orientation: "cols",
			options: { ...LINEAR, step: 2.5, stop: "10,5" }
		})

		expect(await texts(session, column(6))).toEqual(["0,5", "3", "5,5", "8", "10,5", ""])

		for (const stop of ["1.234,5", "50%"]) {
			const refused = await session.command({
				type: "fill.series",
				sheet: 0,
				range,
				orientation: "cols",
				options: { ...LINEAR, stop }
			})

			expect(refused.ok ? null : refused.refusal).toEqual({ reason: "unsupported", detail: "stop" })
		}
	})

	it("reads the stop value as an entry: a date in a workbook, and refuses one that is not a number", async () => {
		const body = '<sheetData><row r="1"><c r="A1" s="1"><v>45322</v></c></row></sheetData>'
		const { session } = await openFixture({ sheets: [{ name: "S", body }] })
		const range = { startRow: 0, startCol: 0, endRow: 5, endCol: 0 }
		const options: SeriesRequest = { ...LINEAR, type: "date", dateUnit: "month", stop: "2024-04-15" }

		await session.command({ type: "fill.series", sheet: 0, range, orientation: "cols", options })

		expect(await texts(session, column(5))).toEqual(["1/31/2024", "2/29/2024", "3/31/2024", "", ""])

		const refused = await session.command({
			type: "fill.series",
			sheet: 0,
			range,
			orientation: "cols",
			options: { ...options, stop: "soon" }
		})

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "unsupported", detail: "stop" })
	})
})
