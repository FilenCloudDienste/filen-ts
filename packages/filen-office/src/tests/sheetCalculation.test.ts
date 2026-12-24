import { describe, expect, it, vi } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/formulaEngine"
import { numFmt } from "../core/sheet/numfmt/format"
import { displayedNumber } from "../core/sheet/numfmt/index"
import type { SheetCommand, SheetCommandResult, SheetDocState, SheetEvent } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { cells, firstTile, IMMEDIATE, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { parts, STYLES } from "./xlsxWriteFixtures"

// When a workbook calculates (calcPr calcMode): manual calculation holds back what an edit does not write itself until
// Calculate Now (F9); and precision as displayed (calcPr fullPrecision="0") calculates with numbers as they show.

// The workbook's calculation as the session's state carries it, from a call's answer or the state itself.
function calculationOf(from: SheetCommandResult | SheetDocState) {
	const state = "version" in from ? from : from.ok ? from.change.state : from.state

	return state.extensions?.calculation
}

// The last state a change event carried.
function lastEventState(events: readonly SheetEvent[]): SheetDocState | undefined {
	for (let i = events.length - 1; i >= 0; i--) {
		const event = events[i]

		if (event?.type === "change") return event.change.state
	}

	return undefined
}

// A1 1, B1 = A1*2, C1 = B1+1, the file's results current.
const CHAIN =
	'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c><c r="C1"><f>B1+1</f><v>3</v></c></row></sheetData>'

async function chain(calcPr: string, second?: string) {
	const opened = await openFixture({
		sheets: [{ name: "One", body: CHAIN }, ...(second === undefined ? [] : [{ name: "Two", body: second }])],
		workbookTail: calcPr
	})
	const one = opened.info.sheets[0]?.id ?? 0
	const two = opened.info.sheets[1]?.id ?? 0
	const shown = async (sheet = one): Promise<(string | undefined)[]> => {
		const tile = tileTexts(await firstTile(opened.session, sheet))

		return ["0,0", "0,1", "0,2", "0,3"].map(key => tile.get(key))
	}

	return { ...opened, one, two, shown }
}

describe("manual calculation", () => {
	it("calculates what an edit writes itself and holds the rest back until Calculate Now", async () => {
		const { session, info, one, shown } = await chain('<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>')

		expect(calculationOf(info.state)).toEqual({ mode: "manual", pending: false, displayedPrecision: false })

		const edited = await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })

		expect(edited.ok).toBe(true)
		// The dependents keep what they showed.
		expect(await shown()).toEqual(["5", "2", "3", undefined])
		expect(calculationOf(edited)).toEqual({ mode: "manual", pending: true, displayedPrecision: false })

		// A formula entered is calculated as it is entered, from the cells as they now stand.
		expect((await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 3, "=A1*10"]]) })).ok).toBe(true)
		expect(await shown()).toEqual(["5", "2", "3", "50"])

		// Saved while results wait, calcOnSave off: the results as they show, Excel asked to calculate on open.
		const held = parts(await savedBytes(session))

		expect(held["xl/workbook.xml"] ?? "").toMatch(/fullCalcOnLoad="1"/)
		expect(held["xl/workbook.xml"] ?? "").toMatch(/calcOnSave="0"/)
		expect(held["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<f>A1\*2<\/f><v>2<\/v>/)
		expect(await shown()).toEqual(["5", "2", "3", "50"])

		const calculated = await session.command({ type: "calc.now" })

		expect(calculated.ok).toBe(true)
		expect(await shown()).toEqual(["5", "10", "11", "50"])
		expect(calculationOf(calculated)).toEqual({ mode: "manual", pending: false, displayedPrecision: false })

		const workbook = parts(await savedBytes(session))["xl/workbook.xml"] ?? ""

		expect(workbook).toMatch(/calcMode="manual"/)
		expect(workbook).not.toMatch(/fullCalcOnLoad="1"/)
		session.close()
	})

	it("calculates what waits before a save under calcOnSave, Excel's default", async () => {
		const { session, events, one, shown } = await chain('<calcPr calcId="191029" calcMode="manual"/>')

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
		expect(await shown()).toEqual(["5", "2", "3", undefined])

		const saved = parts(await savedBytes(session))

		// The file holds every result as calculated, so nothing asks to calculate on open; the grid shows them too.
		expect(saved["xl/workbook.xml"] ?? "").not.toMatch(/fullCalcOnLoad="1"/)
		expect(saved["xl/workbook.xml"] ?? "").toMatch(/calcMode="manual"/)
		expect(saved["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<f>A1\*2<\/f><v>10<\/v>/)
		expect(await shown()).toEqual(["5", "10", "11", undefined])

		const state = lastEventState(events)

		expect(state === undefined ? undefined : calculationOf(state)).toEqual({
			mode: "manual",
			pending: false,
			displayedPrecision: false
		})
		session.close()
	})

	it("gives the source's workbook part back once every edit is undone, the undone value edits left uncalculated", async () => {
		const { session, bytes, one, shown } = await chain('<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>')

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 3, "=A1*10"]]) })
		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "7"]]) })
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").toMatch(/fullCalcOnLoad="1"/)

		for (let undone = 0; undone < 3; undone++) expect((await session.undo()).ok).toBe(true)

		expect(await shown()).toEqual(["1", "2", "3", undefined])

		const saved = parts(await savedBytes(session))

		expect(saved["xl/workbook.xml"]).toBe(parts(bytes)["xl/workbook.xml"])
		expect(saved["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<f>A1\*2<\/f><v>2<\/v>/)
		session.close()
	})

	it("gives the source's workbook part back when Calculate Now stored only into cells the undone edits wrote", async () => {
		const { session, bytes, one } = await chain('<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>')

		// D1 reads E1, which only an edit after it writes: Calculate Now stores D1's result, which undoing D1 takes back.
		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 3, "=E1*2"]]) })
		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 4, "3"]]) })
		expect((await session.command({ type: "calc.now" })).ok).toBe(true)
		expect(tileTexts(await firstTile(session, one)).get("0,3")).toBe("6")

		for (let undone = 0; undone < 2; undone++) expect((await session.undo()).ok).toBe(true)

		expect(parts(await savedBytes(session))["xl/workbook.xml"]).toBe(parts(bytes)["xl/workbook.xml"])
		session.close()
	})

	it("asks Excel to calculate on open when a result Calculate Now stored outlives the undone edit it came from", async () => {
		const { session, one, shown } = await chain('<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>')

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
		await session.command({ type: "calc.now" })
		expect((await session.undo()).ok).toBe(true)
		// Calculate Now is not undone: the dependents keep what it stored from the value undone.
		expect(await shown()).toEqual(["1", "10", "11", undefined])

		const saved = parts(await savedBytes(session))

		expect(saved["xl/workbook.xml"] ?? "").toMatch(/fullCalcOnLoad="1"/)
		expect(saved["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<f>A1\*2<\/f><v>10<\/v>/)
		session.close()
	})

	it.each([
		["rows", 0, 1],
		["cols", 1, 2]
	] as const)(
		"asks Excel to calculate on open when deleted %s bring back results Calculate Now stored on undo",
		async (axis, at, count) => {
			const { session, one, shown } = await chain('<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>')

			await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
			await session.command({ type: "calc.now" })
			expect((await session.command({ type: "axis.delete", sheet: one, axis, at, count })).ok).toBe(true)

			for (let undone = 0; undone < 2; undone++) expect((await session.undo()).ok).toBe(true)

			expect(await shown()).toEqual(["1", "10", "11", undefined])

			const saved = parts(await savedBytes(session))

			expect(saved["xl/workbook.xml"] ?? "").toMatch(/fullCalcOnLoad="1"/)
			expect(saved["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<f>A1\*2<\/f><v>10<\/v>/)
			session.close()
		}
	)

	it("leaves value edits uncalculated in the engine until Calculate Now, reading what formulas last gave meanwhile", async () => {
		const manual = vi.spyOn(FormulaEngine.prototype, "setManual")

		try {
			const { session, one, shown } = await chain('<calcPr calcMode="manual"/>')

			await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
			await session.command({ type: "cells.set", sheet: one, cells: cells([[1, 0, "6"]]) })

			const engine = manual.mock.contexts.at(-1) as FormulaEngine

			// Nothing reading them was calculated: the engine holds them.
			expect(engine.manualHeld).toBe(true)
			expect(engine.preview(0, "=B1+C1")).toMatchObject({ value: 5 })
			expect(await shown()).toEqual(["5", "2", "3", undefined])

			await session.command({ type: "calc.now" })
			expect(engine.manualHeld).toBe(false)
			expect(await shown()).toEqual(["5", "10", "11", undefined])
			session.close()
		} finally {
			manual.mockRestore()
		}
	})

	it("calculates one sheet alone with Calculate Sheet", async () => {
		const { session, one, two, shown } = await chain('<calcPr calcMode="manual"/>', CHAIN)

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "4"]]) })
		await session.command({ type: "cells.set", sheet: two, cells: cells([[0, 0, "7"]]) })
		expect(await shown(one)).toEqual(["4", "2", "3", undefined])
		expect(await shown(two)).toEqual(["7", "2", "3", undefined])

		const sheetOnly = await session.command({ type: "calc.now", sheet: two })

		expect(await shown(two)).toEqual(["7", "14", "15", undefined])
		expect(await shown(one)).toEqual(["4", "2", "3", undefined])
		expect(calculationOf(sheetOnly)?.pending).toBe(true)

		await session.command({ type: "calc.now" })
		expect(await shown(one)).toEqual(["4", "8", "9", undefined])
		session.close()
	})

	it("keeps held-back results with their cells when rows are inserted above them", async () => {
		const { session, one } = await chain('<calcPr calcMode="manual"/>')

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "6"]]) })
		expect((await session.command({ type: "axis.insert", sheet: one, axis: "rows", at: 0, count: 2 })).ok).toBe(true)
		await session.command({ type: "calc.now" })

		const tile = tileTexts(await firstTile(session, one))

		expect(["2,0", "2,1", "2,2"].map(key => tile.get(key))).toEqual(["6", "12", "13"])
		session.close()
	})

	it("switches to manual and back, calculating what waited once automatic again, the switch undone as an edit", async () => {
		const { session, info, one, shown } = await chain("")

		expect(calculationOf(info.state)).toBeUndefined()
		expect((await session.command({ type: "calc.mode", mode: "manual" })).ok).toBe(true)
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").toMatch(/calcMode="manual"/)

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "3"]]) })
		expect(await shown()).toEqual(["3", "2", "3", undefined])

		const automatic = await session.command({ type: "calc.mode", mode: "auto" })

		expect(await shown()).toEqual(["3", "6", "7", undefined])
		expect(calculationOf(automatic)).toBeUndefined()
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").not.toMatch(/calcMode="manual"/)

		expect(calculationOf(await session.undo())).toEqual({ mode: "manual", pending: false, displayedPrecision: false })
		session.close()
	})

	it("undoes a switch back to the file's own mode exactly, automatic except tables too", async () => {
		const { session, info } = await chain('<calcPr calcId="191029" calcMode="autoNoTable"/>')

		expect(calculationOf(info.state)).toEqual({ mode: "autoNoTable", pending: false, displayedPrecision: false })
		expect((await session.command({ type: "calc.mode", mode: "manual" })).ok).toBe(true)
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").toMatch(/calcMode="manual"/)

		expect(calculationOf(await session.undo())).toEqual({ mode: "autoNoTable", pending: false, displayedPrecision: false })
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").toMatch(/calcMode="autoNoTable"/)
		session.close()
	})

	it("calculates automatically all but data tables under automatic except tables, those at Calculate Now", async () => {
		// A1 the input, B1 = A1*2; a one-variable data table down C2:C3 (values) into D2:D3 (formula D1 = B1); E1 sums the
		// table; G1 reads a table cell through INDIRECT and H1 reads G1; I1 reads B1 through INDIRECT.
		const { session, info, shown } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c><c r="D1"><f>B1</f><v>2</v></c>' +
						'<c r="E1"><f>SUM(D2:D3)</f><v>22</v></c><c r="G1"><f>INDIRECT("D2")</f><v>10</v></c>' +
						'<c r="H1"><f>G1+1</f><v>11</v></c><c r="I1"><f>INDIRECT("B1")</f><v>2</v></c></row>' +
						'<row r="2"><c r="C2"><v>5</v></c><c r="D2"><f t="dataTable" ref="D2:D3" dt2D="0" dtr="0" r1="A1"/><v>10</v></c></row>' +
						'<row r="3"><c r="C3"><v>6</v></c><c r="D3"><v>12</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr calcId="191029" calcMode="autoNoTable"/>'
		}).then(opened => {
			const one = opened.info.sheets[0]?.id ?? 0

			return {
				...opened,
				shown: async (): Promise<(string | undefined)[]> => {
					const tile = tileTexts(await firstTile(opened.session, one))

					return ["0,1", "0,3", "1,3", "2,3", "0,4", "0,6", "0,7", "0,8"].map(key => tile.get(key))
				}
			}
		})
		const one = info.sheets[0]?.id ?? 0

		expect(await shown()).toEqual(["2", "2", "10", "12", "22", "10", "11", "2"])

		// The formula the table runs changes: everything but the table and what reads it calculates.
		const edited = await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=A1*3"]]) })

		expect(edited.ok).toBe(true)
		expect(await shown()).toEqual(["3", "3", "10", "12", "22", "10", "11", "3"])
		expect(calculationOf(edited)).toEqual({ mode: "autoNoTable", pending: true, displayedPrecision: false })

		// An edit after it still leaves what reads the table on the results the table shows.
		expect((await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=A1*4"]]) })).ok).toBe(true)
		expect(await shown()).toEqual(["4", "4", "10", "12", "22", "10", "11", "4"])

		const calculated = await session.command({ type: "calc.now" })

		expect(await shown()).toEqual(["4", "4", "20", "24", "44", "20", "21", "4"])
		expect(calculationOf(calculated)).toEqual({ mode: "autoNoTable", pending: false, displayedPrecision: false })
		session.close()
	})

	it("calculates volatile functions again at Calculate Now in automatic mode", async () => {
		const random = vi.spyOn(Math, "random").mockReturnValue(0.5)

		try {
			const { session, one } = await openFixture({
				sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData>' }]
			}).then(opened => ({ ...opened, one: opened.info.sheets[0]?.id ?? 0 }))

			await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=RANDBETWEEN(1,100)"]]) })
			expect(tileTexts(await firstTile(session, one)).get("0,1")).toBe("51")

			random.mockReturnValue(0.9)
			await session.command({ type: "calc.now" })
			expect(tileTexts(await firstTile(session, one)).get("0,1")).toBe("91")
			session.close()
		} finally {
			random.mockRestore()
		}
	})
})

// cellXfs 2: "0.00" (built-in 2); 3: "0%" (built-in 9).
const ROUNDING_STYLES = STYLES.replace(
	/<cellXfs count="2">(.*?)<\/cellXfs>/u,
	'<cellXfs count="4">$1<xf numFmtId="2" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
		'<xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>'
)

describe("precision as displayed", () => {
	it("rounds a number to what its format shows", () => {
		expect(displayedNumber(numFmt("0.00"), 1.005)).toBe(1.01)
		expect(displayedNumber(numFmt("0.00"), -2.345)).toBe(-2.35)
		expect(displayedNumber(numFmt("0%"), 0.1234)).toBe(0.12)
		expect(displayedNumber(numFmt("#,##0,"), 12_345)).toBe(12_000)
		expect(displayedNumber(numFmt("0.0E+00"), 123_456)).toBe(120_000)
		expect(displayedNumber(numFmt("# ?/4"), 1.3)).toBe(1.25)
		expect(displayedNumber(numFmt("General"), 1 / 3)).toBe(1 / 3)
		expect(displayedNumber(numFmt("yyyy-mm-dd hh:mm"), 45_000.123_456)).toBe(45_000.123_456)
		expect(displayedNumber(numFmt('0.00;"minus "0'), -1.6)).toBe(-2)
	})

	it("calculates with values and results as their cells show them under fullPrecision 0", async () => {
		const body =
			'<sheetData><row r="1"><c r="A1" s="2"><v>1.234</v></c><c r="B1"><f>A1*1000</f><v>1234</v></c>' +
			'<c r="C1" s="2"><f>1/3</f><v>0.333333333333333</v></c><c r="D1"><f>C1*3</f><v>1</v></c></row></sheetData>'
		const full = await openFixture({ sheets: [{ name: "One", body }], styles: ROUNDING_STYLES })
		const shown = await openFixture({
			sheets: [{ name: "One", body }],
			styles: ROUNDING_STYLES,
			workbookTail: '<calcPr calcId="191029" fullPrecision="0"/>'
		})
		const texts = async (opened: typeof full): Promise<(string | undefined)[]> => {
			const sheet = opened.info.sheets[0]?.id ?? 0

			// The engine calculates what reads the cells entered.
			await opened.session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[0, 0, "2.345"],
					[0, 2, "=2/3"]
				])
			})

			const tile = tileTexts(await firstTile(opened.session, sheet))

			return ["0,1", "0,3"].map(key => tile.get(key))
		}

		expect(await texts(full)).toEqual(["2345", "2"])
		expect(await texts(shown)).toEqual(["2350", "2.01"])

		// Written back as the file had it.
		expect(parts(await savedBytes(shown.session))["xl/workbook.xml"] ?? "").toMatch(/fullPrecision="0"/)
		full.session.close()
		shown.session.close()
	})

	it("stores a number entered as its cell shows it, as Excel does", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" s="2"/></row></sheetData>' }],
			styles: ROUNDING_STYLES,
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0

		await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1.234"]]) })
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<v>1\.23<\/v>/)
		session.close()
	})

	it("rounds each value a dynamic array or array formula gives as the cell it goes into shows it", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="B1" s="2"/><c r="D1" s="2"><f t="array" ref="D1:D2">{1.234;2.346}*1</f><v>1.234</v></c></row>' +
						'<row r="2"><c r="B2" s="2"/><c r="D2" s="2"><v>2.346</v></c></row></sheetData>'
				}
			],
			styles: ROUNDING_STYLES,
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0

		await session.command({
			type: "cells.set",
			sheet,
			cells: cells([
				[0, 1, "=SEQUENCE(2,1,1.234,1.112)"],
				[0, 2, "=B2*1000"],
				[0, 4, "=D2*1000"]
			])
		})

		const tile = tileTexts(await firstTile(session, sheet))

		expect(["0,2", "0,4"].map(key => tile.get(key))).toEqual(["2350", "2350"])
		session.close()
	})

	it("calculates again what reads a cell given another number format", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1.234</v></c><c r="B1"><f>A1*1000</f><v>1234</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0
		const result = async (): Promise<string | undefined> => tileTexts(await firstTile(session, sheet)).get("0,1")

		await session.intent()
		expect(
			(
				await session.command({
					type: "format.apply",
					sheet,
					ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
					patch: { numFmt: "0.00" }
				})
			).ok
		).toBe(true)
		expect(await result()).toBe("1230")

		await session.undo()
		expect(await result()).toBe("1234")

		await session.redo()
		expect(await result()).toBe("1230")
		session.close()
	})

	it("is switched as an edit: the numbers the cells hold rounded for good, every formula calculated again", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1" s="2"><v>1.234</v></c><c r="B1"><f>A1*1000</f><v>1234</v></c></row></sheetData>'
				}
			],
			styles: ROUNDING_STYLES
		})
		const sheet = info.sheets[0]?.id ?? 0
		const result = async (): Promise<string | undefined> => tileTexts(await firstTile(session, sheet)).get("0,1")

		expect(calculationOf(info.state)).toBeUndefined()

		const switched = await session.command({ type: "calc.precision", displayed: true })

		expect(switched.ok).toBe(true)
		expect(await result()).toBe("1230")
		expect(calculationOf(switched)).toEqual({ mode: "auto", pending: false, displayedPrecision: true })

		const saved = parts(await savedBytes(session))

		expect(saved["xl/workbook.xml"] ?? "").toMatch(/fullPrecision="0"/)
		expect(saved["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<v>1\.23<\/v>/)

		const undone = await session.undo()

		expect(await result()).toBe("1234")
		expect(calculationOf(undone)).toBeUndefined()
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "").toMatch(/<v>1\.234<\/v>/)
		session.close()
	})
})

describe("an undo under manual calculation", () => {
	// A1:A4 = 2, 3, 1, 4.
	const NUMBERS = [2, 3, 1, 4]
	const opened = {
		xlsx: async () => {
			const { session, info } = await openFixture({
				sheets: [
					{
						name: "One",
						body: `<sheetData>${NUMBERS.map((n, i) => `<row r="${i + 1}"><c r="A${i + 1}"><v>${n}</v></c></row>`).join("")}</sheetData>`
					}
				]
			})

			return { session, sheet: info.sheets[0]?.id ?? 0 }
		},
		ods: async () => {
			const rows = NUMBERS.map(
				n =>
					`<table:table-row><table:table-cell office:value-type="float" office:value="${n}"><text:p>${n}</text:p></table:table-cell></table:table-row>`
			)
			const result = await inThreadSheetHost().open(
				odsBytes({ body: table("One", rows.join("")) }),
				{ kind: "ods", slicing: IMMEDIATE },
				() => undefined
			)

			if (result.kind !== "opened") throw new Error(result.kind)

			return { session: result.session, sheet: result.info.sheets[0]?.id ?? 0 }
		}
	}

	for (const kind of ["xlsx", "ods"] as const) {
		const start = async () => {
			const { session, sheet } = await opened[kind]()
			const pending = (result: SheetCommandResult): boolean | undefined => {
				expect(result.ok).toBe(true)

				return calculationOf(result)?.pending
			}

			await session.intent()

			return {
				session,
				run: async (command: SheetCommand) => pending(await session.command(command)),
				undo: async () => pending(await session.undo()),
				redo: async () => pending(await session.redo()),
				set: async (...entries: [number, number, string][]) =>
					pending(await session.command({ type: "cells.set", sheet, cells: cells(entries) })),
				clear: async (startRow: number, startCol: number, endRow: number, endCol: number) =>
					pending(
						await session.command({
							type: "cells.clear",
							sheet,
							ranges: [{ startRow, startCol, endRow, endCol }],
							what: "contents"
						})
					),
				sheet,
				shown: async (...keys: string[]) => {
					const tile = tileTexts(await firstTile(session, sheet))

					return keys.map(key => tile.get(key))
				}
			}
		}

		for (const formula of ["=SUM(OFFSET(A1,0,0,A2,1))", "=SUM(A1:INDEX(A:A,A2))"])
			for (const between of [false, true])
				it(`of a row inserted and ${formula} cleared leaves the results right${between ? ", calculated in between" : ""} (${kind})`, async () => {
					const { session, sheet, run, undo, set, clear, shown } = await start()

					await run({ type: "calc.mode", mode: "manual" })
					await set([1, 4, formula])
					await set([0, 5, "=E2*100"])
					await run({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 1 })
					await clear(2, 4, 2, 4)
					await undo()

					if (between) {
						// Of 2, a blank and 3, as the rows stand.
						await run({ type: "calc.now" })
						expect(await shown("2,4", "0,5")).toEqual(["5", "500"])
					}

					expect(await undo()).toBe(between)
					expect(await run({ type: "calc.now" })).toBe(false)
					expect(await shown("1,4", "0,5")).toEqual(["6", "600"])
					// What reads it calculates with what it shows.
					await set([4, 5, "=E2+1"])
					expect(await shown("4,5")).toEqual(["7"])
					session.close()
				})

		it(`of a row inserted, redone, waits for Calculate Now again (${kind})`, async () => {
			const { session, sheet, run, undo, redo, set, shown } = await start()

			await run({ type: "calc.mode", mode: "manual" })
			await set([0, 4, "=SUM(OFFSET(A1,0,0,A2,1))"])
			expect(await run({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 1 })).toBe(true)
			expect(await undo()).toBe(false)
			expect(await redo()).toBe(true)
			expect(await run({ type: "calc.now" })).toBe(false)
			expect(await shown("0,4")).toEqual(["5"])
			session.close()
		})

		// With B1 = A1*2 and text in C1, the results current as each edit is made; `redone`: whether something waits once
		// it is redone.
		const edits: readonly { readonly label: string; readonly redone: boolean; readonly command: (sheet: number) => SheetCommand }[] = [
			{
				label: "their row deleted",
				redone: false,
				command: sheet => ({ type: "axis.delete", sheet, axis: "rows", at: 0, count: 1 })
			},
			{
				label: "the rows sorted",
				redone: false,
				command: sheet => ({
					type: "sort.apply",
					sheet,
					range: { startRow: 0, startCol: 0, endRow: 1, endCol: 1 },
					orientation: "rows",
					header: false,
					caseSensitive: false,
					keys: [{ index: 0, descending: true }]
				})
			},
			{
				// B1 is left =#REF!*2, its result not calculated yet.
				label: "the cell the formula reads deleted",
				redone: true,
				command: sheet => ({
					type: "cells.shift",
					sheet,
					range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					edit: "delete",
					axis: "rows"
				})
			},
			{
				// Values alone are left for the engine to calculate with, whatever reads them.
				label: "values and a formula cleared",
				redone: true,
				command: sheet => ({
					type: "cells.clear",
					sheet,
					ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 }],
					what: "contents"
				})
			}
		]

		for (const { label, redone, command } of edits)
			it(`leaves nothing waiting where the results put back are current: ${label} (${kind})`, async () => {
				const { session, sheet, run, undo, redo, set, shown } = await start()

				await set([0, 1, "=A1*2"], [0, 2, "x"])
				await run({ type: "calc.mode", mode: "manual" })
				await run(command(sheet))
				await run({ type: "calc.now" })

				const calculated = await shown("0,0", "0,1", "1,1", "0,2")

				expect(await undo()).toBe(false)
				expect(await shown("0,0", "0,1", "0,2")).toEqual(["2", "4", "x"])
				expect(await redo()).toBe(redone)
				expect(await run({ type: "calc.now" })).toBe(false)
				expect(await shown("0,0", "0,1", "1,1", "0,2")).toEqual(calculated)
				session.close()
			})

		it(`leaves nothing waiting once values typed with a formula are typed again (${kind})`, async () => {
			const { session, run, undo, redo, set, shown } = await start()

			await run({ type: "calc.mode", mode: "manual" })
			expect(await set([5, 0, "4"], [5, 1, "=A6+1"])).toBe(false)
			await undo()
			expect(await redo()).toBe(false)
			expect(await shown("5,0", "5,1")).toEqual(["4", "5"])
			session.close()
		})
	}
})
