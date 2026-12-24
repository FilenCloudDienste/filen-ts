import { HyperFormula } from "hyperformula"
import { describe, expect, it, vi } from "vitest"
import { FormulaEngine } from "../core/sheet/formula/index"
import type { SheetCommandResult, SheetSessionApi } from "../core/sheet/protocol"
import type { SheetSession } from "../core/sheet/session"
import type { XlsxDocument } from "../core/xlsx/edit/document"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { cells, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"

// sheet.delete of a sheet nothing calculated reads takes it out of the live engine in place: the next entry never
// waits for the whole workbook's engine to be built again.

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason}`)
}

async function open(
	sheets: { name: string; body: string }[],
	definedNames = ""
): Promise<{
	session: SheetSessionApi
	document: XlsxDocument
	sheet: number
	ids: number[]
}> {
	const { session, info } = await openFixture(
		definedNames === ""
			? buildXlsx({ sheets, application: { name: "Microsoft Excel", version: "16.0300" }, calcPr: 'calcId="191029"' })
			: { sheets, workbookTail: `<definedNames>${definedNames}</definedNames><calcPr calcId="191029"/>` }
	)
	const document = (session as unknown as SheetSession<XlsxDocument>).document

	const sheet = info.sheets[0]?.id ?? 0

	// The intent builds the engine after it answers; a call queued behind that build waits for it.
	await session.intent()
	await new Promise(resolve => setTimeout(resolve, 0))
	await firstTile(session, sheet)

	return { session, document, sheet, ids: info.sheets.map(summary => summary.id) }
}

async function shown(session: SheetSessionApi, sheet: number, keys: readonly string[]): Promise<string[]> {
	const texts = tileTexts(await firstTile(session, sheet))

	return keys.map(key => texts.get(key) ?? "")
}

function typed(session: SheetSessionApi, sheet: number, row: number, col: number, input: string): Promise<SheetCommandResult> {
	return session.command({ type: "cells.set", sheet, cells: cells([[row, col, input]]) })
}

const S = {
	name: "S",
	body: '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>A1+1</f><v>2</v></c></row></sheetData>'
}

describe("sheet.delete keeps the engine", () => {
	it("takes an added sheet out of the live engine and puts it back on undo", async () => {
		const { session, document, sheet } = await open([S])
		const engine = document.engine

		expect(engine).not.toBeNull()
		ok(await session.command({ type: "sheet.add", name: "New" }))

		const added = document.workbook.sheets.find(entry => entry.name === "New")?.id ?? -1

		expect(document.engineIndex(added)).toBe(1)
		ok(await session.command({ type: "sheet.delete", sheet: added }))
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(added)).toBe(-1)

		ok(await typed(session, sheet, 0, 0, "10"))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,0", "0,1"])).toEqual(["10", "11"])

		// Undo the entry, then the deletion: the sheet is the engine's again; redone, it goes in place again.
		ok(await session.undo())
		ok(await session.undo())
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(added)).toBe(1)
		ok(await session.redo())
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(added)).toBe(-1)
		ok(await session.undo())
		expect(document.engineIndex(added)).toBe(1)

		// What is typed on the sheet put back is read where it is named.
		ok(await typed(session, added, 0, 0, "7"))
		ok(await typed(session, sheet, 0, 2, "=New!A1*2"))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,2"])).toEqual(["14"])
		session.close()
	})

	it("takes the workbook's last sheet out in place; undone, a sheet with formulas is built again", async () => {
		const { session, document, sheet, ids } = await open([
			S,
			{ name: "T", body: '<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><f>A1*3</f><v>15</v></c></row></sheetData>' }
		])
		const engine = document.engine
		const other = ids[1] ?? -1

		expect(engine).not.toBeNull()

		ok(await session.command({ type: "sheet.delete", sheet: other }))
		expect(document.engine).toBe(engine)
		ok(await typed(session, sheet, 0, 0, "3"))
		expect(await shown(session, sheet, ["0,1"])).toEqual(["4"])

		ok(await session.undo())
		ok(await session.undo())
		ok(await typed(session, sheet, 0, 2, "=T!B1+B1"))
		expect(await shown(session, sheet, ["0,2"])).toEqual(["17"])
		session.close()
	})

	it("puts a deleted sheet holding values only back into the live engine on undo", async () => {
		const { session, document, sheet, ids } = await open([
			S,
			{ name: "T", body: '<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><v>6</v></c></row></sheetData>' }
		])
		const engine = document.engine
		const other = ids[1] ?? -1

		expect(engine).not.toBeNull()
		ok(await session.command({ type: "sheet.delete", sheet: other }))
		expect(document.engine).toBe(engine)
		ok(await session.undo())
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(other)).toBe(1)

		// Redone, it goes in place again.
		ok(await session.redo())
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(other)).toBe(-1)
		ok(await session.undo())
		expect(document.engineIndex(other)).toBe(1)

		// Its values are the engine's again: read where they are named, and recalculated when typed over.
		ok(await typed(session, sheet, 0, 2, "=T!A1+T!B1"))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,2"])).toEqual(["11"])
		ok(await typed(session, other, 0, 0, "9"))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,2"])).toEqual(["15"])
		session.close()
	})

	it("gives back on undo a recalculated result the engine built again no longer shows", async () => {
		// fullCalcOnLoad shows A1 as calculated (N, naming X!A1: 5) over the error the file stores; deleting X rewrites N
		// to #REF!, so the engine built again gives what the file stores and drops the shown result.
		const bytes = buildXlsx({
			sheets: [
				{ name: "S", body: '<sheetData><row r="1"><c r="A1" t="e"><f>N</f><v>#REF!</v></c></row></sheetData>' },
				{ name: "X", body: '<sheetData><row r="1"><c r="A1"><v>5</v></c></row></sheetData>' }
			],
			definedNames: '<definedName name="N">X!$A$1</definedName>',
			application: { name: "Microsoft Excel", version: "16.0300" },
			calcPr: 'calcId="191029" fullCalcOnLoad="1"'
		})
		const { session, info } = await openFixture(bytes)
		const document = (session as unknown as SheetSession<XlsxDocument>).document
		const sheet = info.sheets[0]?.id ?? 0
		const deleted = info.sheets[1]?.id ?? -1

		await session.intent()
		await new Promise(resolve => setTimeout(resolve, 0))
		expect(document.engine).not.toBeNull()
		expect(await shown(session, sheet, ["0,0"])).toEqual(["5"])

		ok(await session.command({ type: "sheet.delete", sheet: deleted }))
		// The build removed the shown result: A1 shows what the file stores.
		expect(document.shownResults.get(sheet)?.size ?? 0).toBe(0)
		expect(await shown(session, sheet, ["0,0"])).toEqual(["#REF!"])

		ok(await session.undo())
		expect(document.shownResults.get(sheet)?.size ?? 0).toBe(1)
		expect(await shown(session, sheet, ["0,0"])).toEqual(["5"])
		ok(await session.redo())
		expect(await shown(session, sheet, ["0,0"])).toEqual(["#REF!"])
		session.close()
	})

	it("builds the engine again where an INDIRECT on another sheet may name the deleted one", async () => {
		const { session, document, sheet } = await open([
			{
				name: "S",
				body: '<sheetData><row r="1"><c r="A1"><f>INDIRECT("New!A1")</f><v>0</v></c></row></sheetData>'
			}
		])

		ok(await session.command({ type: "sheet.add", name: "New" }))

		const added = document.workbook.sheets.find(entry => entry.name === "New")?.id ?? -1

		ok(await typed(session, added, 0, 0, "4"))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["4"])
		ok(await session.command({ type: "sheet.delete", sheet: added }))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["#REF!"])
		ok(await session.undo())
		expect(await shown(session, sheet, ["0,0"])).toEqual(["4"])
		session.close()
	})

	it("takes a sheet other sheets read out of the live engine wherever it is, and puts it back on undo", async () => {
		const { session, document, sheet, ids } = await open([
			{
				name: "S",
				body:
					'<sheetData><row r="1"><c r="A1"><f>T!A1*2</f><v>10</v></c><c r="B1"><f>SUM(S:U!C1)</f><v>7</v></c>' +
					'<c r="C1"><v>1</v></c></row></sheetData>'
			},
			{
				name: "T",
				body: '<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><f>A1+1</f><v>6</v></c><c r="C1"><v>2</v></c></row></sheetData>'
			},
			{ name: "U", body: '<sheetData><row r="1"><c r="C1"><v>4</v></c></row></sheetData>' }
		])
		const engine = document.engine
		const middle = ids[1] ?? -1
		const last = ids[2] ?? -1

		expect(engine).not.toBeNull()
		ok(await session.command({ type: "sheet.delete", sheet: middle }))
		expect(document.engine).toBe(engine)
		// The span reads the sheets left.
		expect(await shown(session, sheet, ["0,1"])).toEqual(["5"])

		// The sheet after it is read where it now is.
		ok(await typed(session, last, 0, 2, "40"))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,1"])).toEqual(["41"])

		ok(await session.undo())
		ok(await session.undo())
		expect(document.engine).toBe(engine)
		expect(document.engineIndex(middle)).toBe(1)
		expect(await shown(session, sheet, ["0,0", "0,1"])).toEqual(["10", "7"])
		ok(await typed(session, middle, 0, 0, "8"))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["16"])
		expect(await shown(session, middle, ["0,1"])).toEqual(["9"])
		session.close()
	})

	it("moves a sheet into and out of a 3-D span in the live engine", async () => {
		const { session, document, sheet, ids } = await open([
			{ name: "S", body: '<sheetData><row r="1"><c r="A1"><f>SUM(S:T!C1)</f><v>3</v></c><c r="C1"><v>1</v></c></row></sheetData>' },
			{ name: "T", body: '<sheetData><row r="1"><c r="C1"><v>2</v></c></row></sheetData>' },
			{ name: "U", body: '<sheetData><row r="1"><c r="C1"><v>4</v></c></row></sheetData>' }
		])
		const engine = document.engine
		const outside = ids[2] ?? -1

		ok(await session.command({ type: "sheet.move", sheet: outside, to: 1 }))
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,0"])).toEqual(["7"])
		ok(await session.undo())
		expect(document.engine).toBe(engine)
		expect(await shown(session, sheet, ["0,0"])).toEqual(["3"])
		ok(await session.redo())
		expect(await shown(session, sheet, ["0,0"])).toEqual(["7"])
		ok(await typed(session, outside, 0, 2, "10"))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["13"])
		session.close()
	})

	it("adds a sheet where the workbook has it, inside a 3-D span", async () => {
		const { session, document, sheet } = await open([
			{ name: "S", body: '<sheetData><row r="1"><c r="A1"><f>SUM(S:T!C1)</f><v>3</v></c><c r="C1"><v>1</v></c></row></sheetData>' },
			{ name: "T", body: '<sheetData><row r="1"><c r="C1"><v>2</v></c></row></sheetData>' }
		])
		const engine = document.engine

		ok(await session.command({ type: "sheet.add", name: "Mid", index: 1 }))

		const added = document.workbook.sheets.find(entry => entry.name === "Mid")?.id ?? -1

		expect(document.engine).toBe(engine)
		expect(document.engineIndex(added)).toBe(1)
		ok(await typed(session, added, 0, 2, "5"))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["8"])
		ok(await session.undo())
		ok(await session.undo())
		expect(document.engineIndex(added)).toBe(-1)
		expect(document.engine).toBe(engine)
		ok(await typed(session, sheet, 0, 2, "11"))
		expect(await shown(session, sheet, ["0,0"])).toEqual(["13"])
		session.close()
	})

	it("builds an engine an edit dropped again after the edit, before the next one", async () => {
		const { session, document } = await open([S])

		expect(document.engine).not.toBeNull()
		session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })
		expect(document.engine).toBeNull()
		await new Promise(resolve => setTimeout(resolve, 0))
		await session.query("commandState", { sheet: 0, ranges: [], types: [] }).catch(() => undefined)
		expect(document.engine).not.toBeNull()
		session.close()
	})
})

describe("a deletion of rows undone gives the engine its cells back", () => {
	const row = (r: number, body: string): string => `<row r="${String(r)}">${body}</row>`
	const formula = (at: string, text: string, value: number): string => `<c r="${at}"><f>${text}</f><v>${String(value)}</v></c>`
	// A1:A8 1 to 8, A6 what `sixth` says; D1 reads A6 by name, E1 D1, F1 the whole range; T!A1 A6 itself, T!B1 a name of it.
	const sheets = (sixth: string): { name: string; body: string }[] => [
		{
			name: "S",
			body: `<sheetData>${Array.from({ length: 8 }, (_, r) =>
				row(
					r + 1,
					(r === 5 ? sixth : `<c r="A${String(r + 1)}"><v>${String(r + 1)}</v></c>`) +
						(r === 0 ? formula("D1", 'INDIRECT("A6")', 6) + formula("E1", "D1+C1", 6) + formula("F1", "SUM(A1:A8)+C1", 36) : "")
				)
			).join("")}</sheetData>`
		},
		{ name: "T", body: `<sheetData>${row(1, formula("A1", "S!A6*2", 12) + formula("B1", "Six+1", 7))}</sheetData>` }
	]
	for (const [kind, sixth] of [
		["a value", '<c r="A6"><v>6</v></c>'],
		["a formula", '<c r="A6"><f>A5+1</f><v>6</v></c>']
	] as const)
		for (const manual of [false, true])
			it(`${kind} read by reference, name and INDIRECT, in one evaluation (${manual ? "manual" : "automatic"})`, async () => {
				const { session, document, sheet, ids } = await open(sheets(sixth), '<definedName name="Six">S!$A$6</definedName>')
				const other = ids[1] ?? 0
				const engine = document.engine
				const results = async (): Promise<string[]> => [
					...(await shown(session, sheet, ["0,3", "0,4", "0,5"])),
					...(await shown(session, other, ["0,0", "0,1"]))
				]
				const held = (): unknown[] =>
					[
						[0, 3],
						[0, 4],
						[0, 5]
					]
						.map(([r = 0, c = 0]) => document.engine?.result(0, r, c).value)
						.concat([document.engine?.result(1, 0, 0).value, document.engine?.result(1, 0, 1).value])

				expect(engine).not.toBeNull()
				expect(await results()).toEqual(["6", "6", "36", "12", "7"])

				if (manual) ok(await session.command({ type: "calc.mode", mode: "manual" }))

				ok(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 5, count: 1 }))

				const evaluated = vi.spyOn(HyperFormula.prototype, "resumeEvaluation")
				const inserted = vi.spyOn(FormulaEngine.prototype, "insertSliced")
				const released = vi.spyOn(FormulaEngine.prototype, "releaseEvaluation")

				try {
					ok(await session.undo())
					expect(inserted).toHaveBeenCalledTimes(1)
					expect(released).toHaveBeenCalledTimes(1)
					// The insert, the cells given back, and what INDIRECT reads followed after each.
					expect(evaluated.mock.calls.length).toBeLessThanOrEqual(4)
				} finally {
					evaluated.mockRestore()
					inserted.mockRestore()
					released.mockRestore()
				}

				expect(document.engine).toBe(engine)
				expect(await results()).toEqual(["6", "6", "36", "12", "7"])
				expect(held()).toEqual([6, 6, 36, 12, 7])

				// What reads them next is calculated from the values put back.
				ok(await typed(session, sheet, 0, 2, "1"))

				if (manual) ok(await session.command({ type: "calc.now" }))

				expect(document.engine).toBe(engine)
				expect(await results()).toEqual(["6", "7", "37", "12", "7"])
				session.close()
			})

	it("recalculates what reads the rows once for the insert and once for the cells", async () => {
		const { session, sheet } = await open([
			{
				name: "S",
				body: `<sheetData>${Array.from({ length: 20 }, (_, r) =>
					row(r + 1, `<c r="A${String(r + 1)}"><v>${String(r + 1)}</v></c>${formula(`B${String(r + 1)}`, "SUM(A1:A20)", 210)}`)
				).join("")}</sheetData>`
			}
		])

		ok(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 5, count: 1 }))

		const evaluated = vi.spyOn(HyperFormula.prototype, "resumeEvaluation")

		try {
			ok(await session.undo())
			expect(evaluated).toHaveBeenCalledTimes(2)
		} finally {
			evaluated.mockRestore()
		}

		expect(await shown(session, sheet, ["0,1", "5,0", "5,1"])).toEqual(["210", "6", "210"])
		session.close()
	})

	// Which of two dynamic arrays spills, each in the other's way, is what the edit left.
	for (const [inTheWay, blocked, third] of [
		["=SEQUENCE(3)", "=A8:B8*2", "3"],
		["=SORT(A1:A8)", "=TRANSPOSE(A6:A8)", "2"]
	] as const)
		it(`leaves an array blocked by another blocked: ${blocked} by ${inTheWay}`, async () => {
			const numbers = [3, 1, 4, 1, 5, 2, 3, 6]
			const { session, document, sheet } = await open([
				{
					name: "S",
					body: `<sheetData>${numbers
						.map((value, r) =>
							row(
								r + 1,
								`<c r="A${String(r + 1)}"><v>${String(value)}</v></c><c r="B${String(r + 1)}"><v>${String(r + 1)}</v></c>`
							)
						)
						.join("")}</sheetData>`
				}
			])
			const keys = ["2,4", "3,3", "4,4", "0,7"]

			// E3 spills through E4, where D4 would spill; H1 reads D4.
			ok(await typed(session, sheet, 2, 4, inTheWay))
			ok(await typed(session, sheet, 3, 3, blocked))
			ok(await typed(session, sheet, 0, 7, "=D4+B1"))

			const before = await shown(session, sheet, keys)

			expect(before).toEqual(["1", "#SPILL!", third, "#SPILL!"])
			ok(await session.command({ type: "axis.delete", sheet, axis: "rows", at: 2, count: 1 }))
			ok(await session.undo())
			expect(await shown(session, sheet, keys)).toEqual(before)
			expect(document.engine?.result(0, 3, 3).value).toBe("#SPILL!")

			// What reads it next is calculated from that.
			ok(await typed(session, sheet, 0, 1, "100"))
			expect(await shown(session, sheet, keys)).toEqual(before)

			const { session: again, info } = await openFixture(await savedBytes(session))

			expect(await shown(again, info.sheets[0]?.id ?? 0, keys)).toEqual(before)
			again.close()
			session.close()
		})
})
