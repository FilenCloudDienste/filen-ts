import { describe, expect, it, vi } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/formulaEngine"
import { numFmt } from "../core/sheet/numfmt/format"
import { displayedNumber } from "../core/sheet/numfmt/index"
import type { SheetCommand, SheetCommandResult, SheetDocState, SheetEvent } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { cells, changeOf, firstTile, IMMEDIATE, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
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

	it("puts back what reads a reformatted cell on its own sheet, reported, through undo and redo", async () => {
		// One!B5 and Two!B5 share an address; One!A2000 reads A1 from another tile.
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1.234</v></c><c r="C1"><f>1+1</f><v>2</v></c></row>' +
						'<row r="5"><c r="B5"><v>777</v></c></row><row r="2000"><c r="A2000"><f>A1*10</f><v>12.34</v></c></row></sheetData>'
				},
				{ name: "Two", body: '<sheetData><row r="5"><c r="B5"><f>One!A1*1000</f><v>1234</v></c></row></sheetData>' }
			],
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const [one = 0, two = 0] = info.sheets.map(sheet => sheet.id)
		const far = Uint32Array.of(1999 >> 6, 0)
		const shown = async (): Promise<(string | undefined)[]> => {
			const near = tileTexts(await firstTile(session, one))
			const [tile] = (await session.tiles(one, far)).tiles

			return [
				near.get("0,0"),
				near.get("4,1"),
				tile === undefined ? undefined : tileTexts(tile).get("1999,0"),
				tileTexts(await firstTile(session, two)).get("4,1")
			]
		}
		// The cells a call's patches bring, by sheet.
		const patched = (result: SheetCommandResult): Record<string, string | undefined> => {
			const texts: Record<string, string | undefined> = {}

			for (const tile of changeOf(result).patches)
				for (const [key, text] of tileTexts(tile)) texts[`${tile.sheet === one ? "One" : "Two"}!${key}`] = text

			return { far: texts["One!1999,0"], other: texts["Two!4,1"] }
		}

		await session.intent()
		await shown()
		changeOf(
			await session.command({
				type: "format.apply",
				sheet: one,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				patch: { numFmt: "0.0" }
			})
		)
		expect(await shown()).toEqual(["1.2", "777", "12", "1200"])

		const formatted = parts(await savedBytes(session))

		expect(patched(await session.undo())).toEqual({ far: "12.34", other: "1234" })
		expect(await shown()).toEqual(["1.234", "777", "12.34", "1234"])
		expect(await savedBytes(session)).toEqual(bytes)

		expect(patched(await session.redo())).toEqual({ far: "12", other: "1200" })
		expect(await shown()).toEqual(["1.2", "777", "12", "1200"])
		expect(parts(await savedBytes(session))).toEqual(formatted)
		session.close()
	})

	it("calculates again what reads a cell given another number format right after opening, and after its undo", async () => {
		const { session, info, bytes } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1.234</v></c><c r="B1"><f>A1*1000</f><v>1234</v></c></row></sheetData>'
				},
				{ name: "Two", body: '<sheetData><row r="1"><c r="A1"><f>One!A1*1000</f><v>1234</v></c></row></sheetData>' }
			],
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const [one = 0, two = 0] = info.sheets.map(sheet => sheet.id)
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return [tile.get("0,0"), tile.get("0,1"), tileTexts(await firstTile(session, two)).get("0,0")]
		}

		changeOf(
			await session.command({
				type: "format.apply",
				sheet: one,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				patch: { numFmt: "0.0" }
			})
		)
		expect(await shown()).toEqual(["1.2", "1200", "1200"])

		changeOf(await session.undo())
		expect(await shown()).toEqual(["1.234", "1234", "1234"])
		expect(await savedBytes(session)).toEqual(bytes)

		changeOf(await session.redo())
		expect(await shown()).toEqual(["1.2", "1200", "1200"])

		changeOf(await session.undo())
		changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 2, "=A1*1000"]]) }))
		expect(tileTexts(await firstTile(session, one)).get("0,2")).toBe("1234")
		session.close()
	})

	it("calculates with a number as shown after the undo of a format given before the workbook had a formula", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1"><v>1.234</v></c></row></sheetData>' }],
			workbookTail: '<calcPr fullPrecision="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0
		const typed = async (): Promise<string | undefined> => {
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 1, "=A1*1000"]]) }))

			return tileTexts(await firstTile(session, sheet)).get("0,1")
		}

		changeOf(
			await session.command({
				type: "format.apply",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				patch: { numFmt: "0.0" }
			})
		)
		expect(await typed()).toBe("1200")

		changeOf(await session.undo())
		changeOf(await session.undo())
		expect(await typed()).toBe("1234")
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

// C1:C3 filled by one formula, formatted 0.00 but for `plain`, over A1:A3 = 1, 2, 4; D1 = C2*3.
describe("precision as displayed over cells one formula fills", () => {
	// To 15 digits, as the engine gives them.
	const third = (n: number): string => (n / 3).toPrecision(15)
	const kinds = {
		"a dynamic array": { first: "", typed: "=A1:A3/3", results: [third(1), third(2), third(4)] },
		"a legacy array": { first: '<f t="array" ref="C1:C3">A1:A3/3</f>', typed: null, results: [third(1), third(2), third(4)] },
		// A one-variable table of E1 = F1/3 for the values of A1:A3... laid out below.
		"a data table": { first: "", typed: null, results: [] }
	}
	const NUMBERS = [1, 2, 4]
	const row = (r: number, cells: string): string => `<row r="${String(r)}">${cells}</row>`

	const open = async (kind: keyof typeof kinds, styled: boolean, calcPr = "") => {
		const s = styled ? ' s="2"' : ""
		const { first, typed, results } = kinds[kind]
		// The data table fills C2:C4 with F1/3 for F1 = B2:B4, its formula above in C1.
		const body =
			kind === "a data table"
				? row(1, '<c r="C1"><f>F1/3</f><v>0</v></c><c r="D1"><f>C3*3</f><v>2</v></c><c r="F1"><v>0</v></c>') +
					NUMBERS.map((n, i) =>
						row(
							i + 2,
							`<c r="B${String(i + 2)}"><v>${String(n)}</v></c><c r="C${String(i + 2)}"${s}>${i === 0 ? '<f t="dataTable" ref="C2:C4" dt2D="0" dtr="0" r1="F1"/>' : ""}<v>${third(n)}</v></c>`
						)
					).join("")
				: NUMBERS.map((n, i) =>
						row(
							i + 1,
							`<c r="A${String(i + 1)}"><v>${String(n)}</v></c><c r="C${String(i + 1)}"${s}>${i === 0 ? first : ""}${results.length > 0 && typed === null ? `<v>${results[i] ?? ""}</v>` : ""}</c>` +
								(i === 0 ? '<c r="D1"><f>C2*3</f><v>2</v></c>' : "")
						)
					).join("")
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: `<sheetData>${body}</sheetData>` }],
			styles: ROUNDING_STYLES,
			workbookTail: calcPr
		})
		const sheet = info.sheets[0]?.id ?? 0
		const ok = (result: SheetCommandResult): void => expect(result.ok).toBe(true)
		const top = kind === "a data table" ? 1 : 0

		if (typed !== null) ok(await session.command({ type: "cells.set", sheet, cells: cells([[0, 2, typed]]) }))
		else await session.intent()

		return {
			session,
			ok,
			run: async (command: SheetCommand) => ok(await session.command(command)),
			// The middle value's input set to `value`.
			input: async (value: string) =>
				ok(await session.command({ type: "cells.set", sheet, cells: cells([[top + 1, kind === "a data table" ? 1 : 0, value]]) })),
			format: async (from: number, to: number) =>
				ok(
					await session.command({
						type: "format.apply",
						sheet,
						ranges: [{ startRow: top + from, startCol: 2, endRow: top + to, endCol: 2 }],
						patch: { numFmt: "0.00" }
					})
				),
			shown: async (): Promise<(string | undefined)[]> => {
				const tile = tileTexts(await firstTile(session, sheet))

				return [...[0, 1, 2].map(r => tile.get(`${String(top + r)},2`)), tile.get("0,3")]
			},
			xml: async (): Promise<string> => parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
		}
	}

	for (const kind of Object.keys(kinds) as (keyof typeof kinds)[]) {
		it(`keeps ${kind} calculating, on, undone and redone`, async () => {
			const { session, ok, run, input, shown, xml } = await open(kind, true)
			const before = await xml()

			expect(await shown()).toEqual(["0.33", "0.67", "1.33", "2"])
			await run({ type: "calc.precision", displayed: true })
			expect(await shown()).toEqual(["0.33", "0.67", "1.33", "2.01"])

			const after = await xml()

			ok(await session.undo())
			expect(await xml()).toBe(before)
			ok(await session.redo())
			expect(await xml()).toBe(after)

			await input("5")
			expect(await shown()).toEqual(["0.33", "1.67", "1.33", "5.01"])
			ok(await session.undo())
			ok(await session.undo())
			await input("5")
			expect(await shown()).toEqual(["0.33", "1.67", "1.33", "5"])
			session.close()
		})

		it.each([
			["every cell", 0, 2],
			["its cells but the first", 1, 2]
		] as const)(`calculates ${kind} again once %s take another format`, async (_, from, to) => {
			const { session, ok, input, format, shown, xml } = await open(kind, false, '<calcPr fullPrecision="0"/>')
			const before = await xml()

			await format(from, to)
			expect((await shown()).slice(1)).toEqual(["0.67", "1.33", "2.01"])
			ok(await session.undo())
			expect((await shown())[3]).toBe("2")
			expect(await xml()).toBe(before)
			ok(await session.redo())
			await input("5")
			expect((await shown()).slice(1)).toEqual(["1.67", "1.33", "5.01"])
			session.close()
		})
	}
})

describe("results waiting for Calculate Now across an edit of the sheets", () => {
	const MANUAL = '<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>'
	// Two: A1 = One!A1*3, B1 a value nothing reads.
	const TWO = '<sheetData><row r="1"><c r="A1"><f>One!A1*3</f><v>3</v></c><c r="B1"><v>9</v></c></row></sheetData>'
	const pendingOf = (result: SheetCommandResult): boolean | undefined => {
		expect(result.ok).toBe(true)

		return calculationOf(result)?.pending
	}

	const sheetEdits: readonly { readonly label: string; readonly command: (one: number, two: number) => SheetCommand }[] = [
		{ label: "their sheet deleted", command: one => ({ type: "sheet.delete", sheet: one }) },
		{ label: "another sheet deleted", command: (_, two) => ({ type: "sheet.delete", sheet: two }) },
		{ label: "a sheet added", command: () => ({ type: "sheet.add" }) },
		{ label: "their sheet copied", command: one => ({ type: "sheet.duplicate", sheet: one }) },
		{ label: "their sheet moved", command: one => ({ type: "sheet.move", sheet: one, to: 1 }) },
		{ label: "their sheet renamed", command: one => ({ type: "sheet.rename", sheet: one, name: "Uno" }) }
	]

	for (const { label, command } of sheetEdits)
		for (const between of [false, true])
			it(`still wait once it is undone: ${label}${between ? ", calculated in between" : ""}`, async () => {
				const { session, one, two, shown } = await chain(MANUAL, TWO)

				expect(pendingOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) }))).toBe(true)
				pendingOf(await session.command(command(one, two)))

				if (between) expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)

				pendingOf(await session.undo())
				expect((await shown())[0]).toBe("5")
				expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)
				expect(await shown()).toEqual(["5", "10", "11", undefined])
				expect((await shown(two)).slice(0, 2)).toEqual(["15", "9"])

				pendingOf(await session.redo())
				expect(pendingOf(await session.undo())).toBe(false)
				expect(await shown()).toEqual(["5", "10", "11", undefined])
				session.close()
			})

	it("are asked of Excel in a file saved before they are calculated", async () => {
		const { session, one } = await chain(MANUAL, TWO)

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
		await session.command({ type: "sheet.delete", sheet: one })
		await session.command({ type: "calc.now" })
		expect(pendingOf(await session.undo())).toBe(true)
		expect(parts(await savedBytes(session))["xl/workbook.xml"] ?? "").toMatch(/fullCalcOnLoad="1"/)
		session.close()
	})

	it("are none where an undo puts back what the cells hold", async () => {
		const { session, one, two } = await chain(MANUAL, '<sheetData><row r="1"><c r="A1"><v>9</v></c></row></sheetData>')

		// An engine to edit under.
		await session.command({ type: "cells.set", sheet: one, cells: cells([[4, 4, "=1+1"]]) })

		for (const command of [
			{ type: "sheet.delete", sheet: two },
			{ type: "sheet.delete", sheet: one },
			{ type: "sheet.duplicate", sheet: one },
			{ type: "sheet.move", sheet: one, to: 1 }
		] satisfies SheetCommand[]) {
			pendingOf(await session.command(command))
			expect(pendingOf(await session.undo())).toBe(false)
			pendingOf(await session.redo())
			expect(pendingOf(await session.undo())).toBe(false)
		}

		session.close()
	})

	it("are not calculated as the session closes, but as the engine goes for new settings", async () => {
		const release = vi.spyOn(FormulaEngine.prototype, "releaseManualNow")
		const { session, one, shown } = await chain(MANUAL)

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "5"]]) })
		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })
		expect(release).toHaveBeenCalledTimes(1)
		await session.command({ type: "calc.now" })
		expect(await shown()).toEqual(["5", "10", "11", undefined])

		await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 0, "6"]]) })
		session.close()
		expect(release).toHaveBeenCalledTimes(1)
	})

	it("wait for a data table alone under automatic except tables, whose deleted rows an undo puts back", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c><c r="D1"><f>B1</f><v>2</v></c>' +
						'<c r="E1"><f>SUM(D2:D3)</f><v>22</v></c></row>' +
						'<row r="2"><c r="C2"><v>5</v></c><c r="D2"><f t="dataTable" ref="D2:D3" dt2D="0" dtr="0" r1="A1"/><v>10</v></c></row>' +
						'<row r="3"><c r="C3"><v>6</v></c><c r="D3"><v>12</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr calcId="191029" calcMode="autoNoTable"/>'
		})
		const one = info.sheets[0]!.id
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return ["0,1", "1,3", "2,3", "0,4"].map(key => tile.get(key))
		}

		expect(pendingOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=A1*3"]]) }))).toBe(true)
		pendingOf(await session.command({ type: "axis.delete", sheet: one, axis: "rows", at: 1, count: 2 }))
		pendingOf(await session.command({ type: "calc.now" }))
		expect(pendingOf(await session.undo())).toBe(true)
		expect(await shown()).toEqual(["3", "10", "12", "22"])
		expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)
		expect(await shown()).toEqual(["3", "15", "18", "33"])
		session.close()
	})

	it("wait for a data table again under automatic except tables once an undo takes its calculated results back", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c><c r="D1"><f>B1</f><v>2</v></c>' +
						'<c r="E1"><f>SUM(D2:D3)</f><v>22</v></c></row>' +
						'<row r="2"><c r="C2"><v>5</v></c><c r="D2"><f t="dataTable" ref="D2:D3" dt2D="0" dtr="0" r1="A1"/><v>10</v></c></row>' +
						'<row r="3"><c r="C3"><v>6</v></c><c r="D3"><v>12</v></c></row>' +
						'<row r="5"><c r="F5"><v>7</v></c></row><row r="6"><c r="F6"><v>3</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr calcId="191029" calcMode="autoNoTable"/>'
		})
		const one = info.sheets[0]!.id
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return ["0,1", "1,3", "2,3", "0,4", "4,5"].map(key => tile.get(key))
		}

		expect(pendingOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[0, 1, "=A1*3"]]) }))).toBe(true)
		pendingOf(
			await session.command({
				type: "sort.apply",
				sheet: one,
				range: { startRow: 4, startCol: 5, endRow: 5, endCol: 5 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 5, descending: false }]
			})
		)
		expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)
		expect(await shown()).toEqual(["3", "15", "18", "33", "3"])
		expect(pendingOf(await session.undo())).toBe(true)
		expect(await shown()).toEqual(["3", "10", "12", "22", "7"])
		expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)
		expect(await shown()).toEqual(["3", "15", "18", "33", "7"])
		session.close()
	})

	it("wait for a data table again under automatic except tables once cells are deleted again by a redo", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2+COUNT(F5:F6)</f><v>4</v></c><c r="D1"><f>B1</f><v>4</v></c></row>' +
						'<row r="2"><c r="C2"><v>5</v></c><c r="D2"><f t="dataTable" ref="D2:D3" dt2D="0" dtr="0" r1="A1"/><v>12</v></c></row>' +
						'<row r="3"><c r="C3"><v>6</v></c><c r="D3"><v>14</v></c></row>' +
						'<row r="5"><c r="F5"><v>7</v></c></row><row r="6"><c r="F6"><v>3</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr calcId="191029" calcMode="autoNoTable"/>'
		})
		const one = info.sheets[0]!.id
		const shown = async (): Promise<(string | undefined)[]> => {
			const tile = tileTexts(await firstTile(session, one))

			return ["0,1", "1,3", "2,3"].map(key => tile.get(key))
		}
		const range = { startRow: 4, startCol: 5, endRow: 4, endCol: 5 }

		expect(pendingOf(await session.command({ type: "cells.shift", sheet: one, range, edit: "delete", axis: "rows" }))).toBe(true)
		expect(await shown()).toEqual(["3", "12", "14"])
		expect(pendingOf(await session.undo())).toBe(false)
		expect(await shown()).toEqual(["4", "12", "14"])
		expect(pendingOf(await session.redo())).toBe(true)
		expect(pendingOf(await session.command({ type: "calc.now" }))).toBe(false)
		expect(await shown()).toEqual(["3", "11", "13"])
		session.close()
	})
})

describe("an undo under manual calculation", () => {
	it.each<[string, SheetCommand]>([
		[
			"cells shifted",
			{
				type: "cells.shift",
				sheet: 0,
				range: { startRow: 3, startCol: 5, endRow: 3, endCol: 5 },
				edit: "insert",
				axis: "rows"
			}
		],
		["a row deleted", { type: "axis.delete", sheet: 0, axis: "rows", at: 2, count: 1 }],
		[
			"rows sorted",
			{
				type: "sort.apply",
				sheet: 0,
				range: { startRow: 3, startCol: 5, endRow: 4, endCol: 5 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 5, descending: false }]
			}
		]
	])("leaves results calculated since the edit to wait again: %s", async (_, command) => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1*2</f><v>2</v></c></row><row r="3"><c r="A3"><v>9</v></c></row>' +
						'<row r="4"><c r="F4"><v>7</v></c></row><row r="5"><c r="F5"><v>3</v></c></row></sheetData>'
				}
			],
			workbookTail: '<calcPr calcId="191029" calcMode="manual" calcOnSave="0"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0
		const calculated = async (): Promise<string | undefined> => {
			changeOf(await session.command({ type: "calc.now" }))

			return tileTexts(await firstTile(session, sheet)).get("0,1")
		}

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "5"]]) }))
		changeOf(await session.command({ ...command, sheet } as SheetCommand))
		expect(await calculated()).toBe("10")
		expect(calculationOf(await session.undo())?.pending).toBe(true)
		expect(await calculated()).toBe("10")
		await session.redo()
		expect(await calculated()).toBe("10")
		session.close()
	})

	it("puts back an array's result typed over, which goes with the array's cell", async () => {
		const { session, info } = await openFixture({
			sheets: [{ name: "One", body: "<sheetData/>" }],
			workbookTail: '<calcPr calcId="191029" calcMode="manual"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0
		const set = async (row: number, col: number, input: string): Promise<void> => {
			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[row, col, input]]) }))
		}
		const shown = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, sheet))

			return ["0,0", "1,0", "2,0", "3,0", "0,3"].map(key => texts.get(key))
		}

		await set(0, 0, "=SEQUENCE(4)")
		await set(0, 3, "=SUM(A1:A9)")
		changeOf(await session.command({ type: "calc.now" }))
		expect(await shown()).toEqual(["1", "2", "3", "4", "10"])

		await set(1, 0, "x")
		changeOf(await session.undo())
		changeOf(
			await session.command({
				type: "cells.clear",
				sheet,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				what: "contents"
			})
		)
		changeOf(await session.command({ type: "calc.now" }))
		expect(await shown()).toEqual([undefined, undefined, undefined, undefined, "0"])
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? "").not.toContain('r="A2"')
		session.close()
	})

	it.each([
		["a sheet duplicated", { type: "sheet.duplicate", sheet: 1 }],
		["a sheet deleted", { type: "sheet.delete", sheet: 1 }],
		["a sheet added", { type: "sheet.add" }],
		["a sheet moved", { type: "sheet.move", sheet: 1, to: 2 }],
		["a sheet renamed", { type: "sheet.rename", sheet: 1, name: "V" }]
	] as const)("saves what cells give without the edit where a save calculated them with it: %s", async (_, command) => {
		const value = (cell = ""): string => `<sheetData><row r="1"><c r="A1"><v>1</v></c>${cell}</row></sheetData>`
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "Main",
					body:
						'<sheetData><row r="1"><c r="A1"><f>SHEETS()</f><v>4</v></c><c r="B1"><f>SUM(S:U!A1)</f><v>2</v></c>' +
						'<c r="C1"><f>IFERROR(INDIRECT("T!A1"),-1)</f><v>1</v></c><c r="D1"><f>SUM(T:U!A1)</f><v>3</v></c>' +
						'<c r="E1"><f>Rate+F6</f><v>1</v></c><c r="F1"><f>F6+T!A1</f><v>1</v></c><c r="G1"><f>T!C1+1</f><v>3</v></c></row></sheetData>'
				},
				// A copy or an undone deletion gives the engine a formula after the sheet, still empty, went in.
				{ name: "T", body: value('<c r="C1"><f>A1*2</f><v>2</v></c>') },
				{ name: "S", body: value() },
				{ name: "U", body: value() }
			],
			workbookTail:
				'<definedNames><definedName name="Rate">T!$A$1</definedName></definedNames><calcPr calcId="191029" calcMode="manual"/>'
		})
		const ids = info.sheets.map(({ id }) => id)
		const main = ids[0] ?? 0
		const saved = async (): Promise<string[]> => {
			const sheet = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

			return Array.from(sheet.matchAll(/<c r="[A-G]1"[^>]*><f>[^<]*<\/f><v>([^<]*)<\/v>/g), match => match[1] ?? "")
		}
		const type = async (input: string): Promise<void> => {
			changeOf(await session.command({ type: "cells.set", sheet: main, cells: cells([[5, 5, input]]) }))
		}
		const run = async (): Promise<void> => {
			changeOf(await session.command("sheet" in command ? { ...command, sheet: ids[command.sheet] ?? 0 } : command))
		}
		const undo = async (): Promise<void> => {
			changeOf(await session.undo())
		}
		const redo = async (): Promise<void> => {
			changeOf(await session.redo())
		}

		await type("0")

		const before = ["4", "2", "1", "3", "1", "1", "3"]

		expect(await saved()).toEqual(before)
		await run()

		const after = await saved()

		expect(after).not.toEqual(before)

		// What waits is what the undo or redo itself leaves, no edit after it.
		await undo()
		expect(await saved()).toEqual(before)
		await redo()
		expect(await saved()).toEqual(after)
		await undo()
		await redo()
		expect(await saved()).toEqual(after)
		await undo()

		// An input typed and left waiting: calculated with the edit, then without it.
		await type("20")
		await run()
		await saved()
		await undo()
		expect(await saved()).toEqual(["4", "2", "1", "3", "21", "21", "3"])
		session.close()
	})

	it("puts back what reads a defined name that was deleted", async () => {
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>10</v></c><c r="B1"><f>Rate+A1</f><v>20</v></c><c r="C1"><f>B1+1</f><v>21</v></c></row></sheetData>'
				}
			],
			workbookTail:
				'<definedNames><definedName name="Rate">One!$A$1</definedName></definedNames><calcPr calcId="191029" calcMode="manual"/>'
		})
		const sheet = info.sheets[0]?.id ?? 0
		const shown = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, sheet))

			return [texts.get("0,1"), texts.get("0,2")]
		}

		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "20"]]) }))
		changeOf(await session.command({ type: "names.delete", names: [{ name: "Rate", scope: null }] }))
		changeOf(await session.command({ type: "calc.now" }))
		expect(await shown()).toEqual(["#NAME?", "#NAME?"])

		expect(calculationOf(await session.undo())?.pending).toBe(true)
		changeOf(await session.command({ type: "calc.now" }))
		expect(await shown()).toEqual(["40", "41"])
		session.close()
	})

	it("keeps what waits for Calculate Now when a deleted sheet makes a name one the engine can hold", async () => {
		const value = (n: number): string => `<sheetData><row r="1"><c r="A1"><v>${String(n)}</v></c></row></sheetData>`
		const { session, info } = await openFixture({
			sheets: [
				{
					name: "Main",
					body: '<sheetData><row r="1"><c r="A1"><v>8</v></c><c r="B1"><f>A1*10</f><v>80</v></c></row></sheetData>'
				},
				{ name: "S", body: value(1) },
				{ name: "T", body: value(2) }
			],
			workbookTail:
				'<definedNames><definedName name="Tot">_xlfn.LAMBDA(_xlpm.x,_xlpm.x+SUM(S:T!$A$1))</definedName></definedNames>' +
				'<calcPr calcId="191029" calcMode="manual"/>'
		})
		const [main = 0, first = 0] = info.sheets.map(({ id }) => id)

		changeOf(await session.command({ type: "cells.set", sheet: main, cells: cells([[0, 0, "50"]]) }))
		changeOf(await session.command({ type: "sheet.delete", sheet: first }))
		changeOf(await session.command({ type: "calc.now" }))
		expect(tileTexts(await firstTile(session, main)).get("0,1")).toBe("500")
		session.close()
	})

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
