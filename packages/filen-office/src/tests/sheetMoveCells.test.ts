import { describe, expect, it } from "vitest"
import { planCellMove, splitsMerge, usedPart } from "../core/sheet/move/plan"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetCommandResult, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import { openTextSession } from "../core/sheet/text"
import { BORDER_SLOP, cellSpot, draggable, dragKeys, dropAt, onBorder, sameDrop } from "../react/sheet/cellDrag"
import { equalBytes, parts, type Fixture } from "./xlsxWriteFixtures"
import { cells, firstTile, openFixture, savedBytes, tileEntry, changeOf } from "./sheetSessionFixtures"

// Dragging the selection's border (cells.move), as Excel: a move (formulas referring to the moved cells follow them,
// the moved formulas keep what they refer to), a copy (relative references move), an insert (the cells there shift,
// a block moved along its own band closes its gap); a move over data asks first; one undo step.

function range(startRow: number, startCol: number, endRow = startRow, endCol = startCol): SheetRange {
	return { startRow, startCol, endRow, endCol }
}

function refusal(result: SheetCommandResult): string | null {
	return result.ok ? null : result.refusal.reason
}

// What the cell holds as typed (its text when that is its entry); undefined for no cell.
async function inputAt(session: SheetSessionApi, sheet: number, row: number, col: number): Promise<string | undefined> {
	const entry = tileEntry(await firstTile(session, sheet), row, col)

	return entry === null || (entry.input === null && entry.text === "") ? undefined : (entry.input ?? entry.text)
}

async function textAt(session: SheetSessionApi, sheet: number, row: number, col: number): Promise<string | undefined> {
	return tileEntry(await firstTile(session, sheet), row, col)?.text
}

describe("planCellMove", () => {
	it("is nothing dropped where it was, or at a gridline at or inside its own place", () => {
		expect(planCellMove(range(1, 1, 2, 2), { row: 1, col: 1 }, undefined, false)).toBeNull()
		expect(planCellMove(range(1, 0, 2, 0), { row: 2, col: 0 }, "rows", false)).toBeNull()
		expect(planCellMove(range(1, 0, 2, 0), { row: 3, col: 0 }, "rows", false)).toBeNull()
	})

	it("reorders a block along its band: insert, move, then close the gap", () => {
		// Rows 2-3 (c, d) to the gridline above row 5 (f): a b e c d f.
		expect(planCellMove(range(2, 0, 3, 0), { row: 5, col: 0 }, "rows", false)).toEqual({
			insert: range(5, 0, 6, 0),
			from: range(2, 0, 3, 0),
			to: range(5, 0, 6, 0),
			close: range(2, 0, 3, 0),
			landed: range(3, 0, 4, 0)
		})
		// Rows 4-5 to the gridline above row 1: the insert pushes them to 6-7 first.
		expect(planCellMove(range(4, 0, 5, 0), { row: 1, col: 0 }, "rows", false)).toEqual({
			insert: range(1, 0, 2, 0),
			from: range(6, 0, 7, 0),
			to: range(1, 0, 2, 0),
			close: range(6, 0, 7, 0),
			landed: range(1, 0, 2, 0)
		})
	})

	it("closes no gap for a copy or another band, and refuses an insert splitting the block or off the sheet", () => {
		expect(planCellMove(range(0, 0, 1, 0), { row: 4, col: 2 }, "rows", false)).toMatchObject({ close: null, landed: range(4, 2, 5, 2) })
		expect(planCellMove(range(0, 0, 1, 0), { row: 4, col: 0 }, "rows", true)).toMatchObject({ close: null })
		expect(planCellMove(range(5, 0, 6, 1), { row: 1, col: 1 }, "rows", false)).toEqual({ reason: "tooLarge", detail: "split" })
		expect(planCellMove(range(0, 0, 0, 1), { row: 0, col: SHEET_MAX_COLS - 1 }, undefined, false)).toEqual({ reason: "tooLarge" })
	})

	it("finds a merge cut by a range, and cuts whole rows back to the used columns", () => {
		const merges = Uint32Array.of(0, 0, 1, 1)

		expect(splitsMerge(merges, range(0, 0, 0, 3))).toBe(true)
		expect(splitsMerge(merges, range(0, 0, 3, 3))).toBe(false)
		expect(usedPart(range(2, 0, 3, SHEET_MAX_COLS - 1), 10, 4)).toEqual(range(2, 0, 3, 3))
		expect(usedPart(range(2, 0, 3, SHEET_MAX_COLS - 1), 10, 0)).toBeNull()
	})
})

const LINKED: Fixture = {
	sheets: [
		{
			name: "One",
			body:
				'<sheetData><row r="1"><c r="A1"><v>5</v></c><c r="B1"><f>A1*2</f><v>10</v></c><c r="D1"><f>A1+1</f><v>6</v></c></row>' +
				'<row r="2"><c r="A2"><v>3</v></c></row><row r="4"><c r="C4"><v>9</v></c></row></sheetData>'
		}
	]
}

async function opened(fixture: Fixture = LINKED) {
	const result = await openFixture(fixture)

	return { ...result, sheet: result.info.sheets[0]!.id }
}

describe("cells.move in a workbook", () => {
	it("moves cells: what refers to them follows, the moved formula keeps its reference, undo is one step", async () => {
		const { session, sheet, bytes } = await opened()
		const change = changeOf(
			await session.command({ type: "cells.move", sheet, range: range(0, 0, 0, 1), to: { row: 5, col: 0 }, copy: false })
		)

		expect(await inputAt(session, sheet, 5, 0)).toBe("5")
		// The moved formula referred to a moved cell: it follows it.
		expect(await inputAt(session, sheet, 5, 1)).toBe("=A6*2")
		expect(await inputAt(session, sheet, 0, 3)).toBe("=A6+1")
		expect(await inputAt(session, sheet, 0, 0)).toBeUndefined()
		expect(change.selection).toEqual({ sheet, activeRow: 5, activeCol: 0, ranges: [range(5, 0, 5, 1)] })
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("moves on after a move onto the sheet's only linked, validated or conditionally formatted cell", async () => {
		const data = '<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>2</v></c><c r="C1"><v>3</v></c></row></sheetData>'

		for (const section of [
			'<conditionalFormatting sqref="C1"><cfRule type="expression" priority="1"><formula>C1&gt;1</formula></cfRule></conditionalFormatting>',
			'<dataValidations count="1"><dataValidation type="whole" sqref="C1"><formula1>1</formula1><formula2>9</formula2></dataValidation></dataValidations>',
			'<hyperlinks><hyperlink ref="C1" location="One!A1"/></hyperlinks>'
		]) {
			const { session, sheet } = await opened({ sheets: [{ name: "One", body: data + section }] })

			changeOf(
				await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 0, col: 2 }, copy: false, replace: true })
			)
			changeOf(await session.command({ type: "cells.move", sheet, range: range(0, 1), to: { row: 4, col: 0 }, copy: false }))
			expect(await textAt(session, sheet, 4, 0)).toBe("2")
			await savedBytes(session)
			session.close()
		}
	})

	it("keeps the moved formula's reference to a cell it did not move", async () => {
		const { session, sheet } = await opened()

		changeOf(await session.command({ type: "cells.move", sheet, range: range(0, 1), to: { row: 6, col: 4 }, copy: false }))
		expect(await inputAt(session, sheet, 6, 4)).toBe("=A1*2")
		expect(await textAt(session, sheet, 6, 4)).toBe("10")
		session.close()
	})

	it("copies cells, moving relative references, and leaves the source and the clipboard's copy alone", async () => {
		const { session, sheet } = await opened()
		const copy = await session.query("copy", { sheet, range: range(1, 0), cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		changeOf(await session.command({ type: "cells.move", sheet, range: range(0, 1), to: { row: 2, col: 1 }, copy: true }))
		expect(await inputAt(session, sheet, 2, 1)).toBe("=A3*2")
		expect(await inputAt(session, sheet, 0, 1)).toBe("=A1*2")
		// The clipboard's copy still pastes as itself.
		changeOf(await session.command({ type: "clipboard.paste", sheet, at: { row: 9, col: 9 }, text: copy.text, clip: copy.clip }))
		expect(await inputAt(session, sheet, 9, 9)).toBe("3")
		session.close()
	})

	it("copies a spill reference pushed off the sheet as #REF!, as any other reference", async () => {
		const { session, sheet } = await opened()

		await session.intent()
		changeOf(
			await session.command({
				type: "cells.set",
				sheet,
				cells: cells([
					[5, 0, "=SEQUENCE(3)"],
					[9, 2, "=SUM(A6#)+1"],
					[10, 2, "=SUM(One!A6#)+SUM(A6:A7)"]
				])
			})
		)
		changeOf(await session.command({ type: "cells.move", sheet, range: range(9, 2, 10, 2), to: { row: 0, col: 4 }, copy: true }))
		expect(await textAt(session, sheet, 9, 2)).toBe("7")
		expect([await textAt(session, sheet, 0, 4), await textAt(session, sheet, 1, 4)]).toEqual(["#REF!", "#REF!"])

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toContain(">SUM(_xlfn.ANCHORARRAY(#REF!))+1</f>")
		expect(xml).toContain(">SUM(_xlfn.ANCHORARRAY(One!#REF!))+SUM(#REF!)</f>")
		session.close()
	})

	it("copies a file's formulas taking one value of a range pushed off the sheet, with the cells beside them", async () => {
		const formulas = [
			"C2:C4*2",
			"LEN(C2:E2)",
			"VLOOKUP(C2:C4,C2:D4,2,FALSE)",
			"SUM(LEN(C2:C4))",
			"_xlfn.SINGLE(C2:C4)",
			"_xlfn.SINGLE(One!C2:C4)+_xlfn.SINGLE(_xlfn.ANCHORARRAY(C2))"
		]
		const { session, sheet } = await opened({
			sheets: [
				{
					name: "One",
					body: `<sheetData><row r="2"><c r="C2"><v>4</v></c></row><row r="10">${formulas.map((formula, index) => `<c r="${"ABCDEFG".charAt(index)}10"><f>${formula}</f><v>1</v></c>`).join("")}<c r="G10"><v>7</v></c></row></sheetData>`
				}
			]
		})

		await session.intent()

		const copied = await session.query("copy", { sheet, range: range(9, 0, 9, 6), cut: false })

		if ("refused" in copied) throw new Error("copy refused")

		changeOf(await session.command({ type: "cells.move", sheet, range: range(9, 0, 9, 6), to: { row: 0, col: 7 }, copy: true }))
		changeOf(await session.command({ type: "clipboard.paste", sheet, at: { row: 1, col: 7 }, text: copied.text, clip: copied.clip }))

		for (const row of [0, 1])
			expect(await Promise.all([7, 8, 9, 10, 11, 12, 13].map(col => textAt(session, sheet, row, col)))).toEqual([
				...formulas.map(() => "#REF!"),
				"7"
			])

		const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

		for (const row of ["1", "2"])
			expect([...xml.matchAll(new RegExp(`<c r="[H-M]${row}"[^>]*><f[^>]*>(.*?)</f>`, "g"))].map(match => match[1])).toEqual([
				"_xlfn.SINGLE(#REF!)*2",
				"LEN(_xlfn.SINGLE(#REF!))",
				"VLOOKUP(_xlfn.SINGLE(#REF!),#REF!,2,FALSE)",
				"SUM(LEN(_xlfn.SINGLE(#REF!)))",
				"_xlfn.SINGLE(#REF!)",
				"_xlfn.SINGLE(One!#REF!)+_xlfn.SINGLE(_xlfn.ANCHORARRAY(#REF!))"
			])

		session.close()
	})

	it("refuses a move over data until it is told to replace it; a copy replaces without asking", async () => {
		const { session, sheet } = await opened()
		const command = { type: "cells.move", sheet, range: range(0, 0), to: { row: 3, col: 2 }, copy: false } as const

		expect(refusal(await session.command(command))).toBe("occupied")
		expect(await inputAt(session, sheet, 3, 2)).toBe("9")
		changeOf(await session.command({ ...command, replace: true }))
		expect(await inputAt(session, sheet, 3, 2)).toBe("5")
		changeOf(await session.command({ type: "cells.move", sheet, range: range(1, 0), to: { row: 3, col: 2 }, copy: true }))
		expect(await inputAt(session, sheet, 3, 2)).toBe("3")
		session.close()
	})

	it("does not ask about the moved cells' own place", async () => {
		const { session, sheet } = await opened()

		changeOf(await session.command({ type: "cells.move", sheet, range: range(0, 0, 1, 0), to: { row: 1, col: 0 }, copy: false }))
		expect(await inputAt(session, sheet, 1, 0)).toBe("5")
		expect(await inputAt(session, sheet, 2, 0)).toBe("3")
		session.close()
	})

	it("inserts the moved cells, shifting the cells there down, and reorders a column closing the gap", async () => {
		const { session, sheet, bytes } = await opened({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c></row><row r="2"><c r="A2"><v>2</v></c></row>' +
						'<row r="3"><c r="A3"><v>3</v></c></row><row r="4"><c r="A4"><v>4</v></c><c r="B4"><f>A1</f><v>1</v></c></row></sheetData>'
				}
			]
		})
		// A1 to the gridline above A4: 2 3 1 4.
		const change = changeOf(
			await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 3, col: 0 }, copy: false, insert: "rows" })
		)

		expect(await inputAt(session, sheet, 0, 0)).toBe("2")
		expect(await inputAt(session, sheet, 1, 0)).toBe("3")
		expect(await inputAt(session, sheet, 2, 0)).toBe("1")
		expect(await inputAt(session, sheet, 3, 0)).toBe("4")
		// The reference followed the moved cell.
		expect(await inputAt(session, sheet, 3, 1)).toBe("=A3")
		expect(change.selection?.ranges).toEqual([range(2, 0)])
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("keeps a rule's formula reading its own cells when its first cell is dragged out with an insert", async () => {
		const { session, sheet, bytes } = await opened({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="E1"><v>4</v></c></row><row r="2"><c r="A2"><v>2</v></c></row><row r="3"><c r="A3"><v>3</v></c></row></sheetData>' +
						'<conditionalFormatting sqref="A1:A3"><cfRule type="expression" priority="1"><formula>A1&gt;5</formula></cfRule></conditionalFormatting>'
				}
			]
		})

		changeOf(
			await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 0, col: 4 }, copy: false, insert: "rows" })
		)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toMatch(
			/<conditionalFormatting sqref="[^"]*E1"><cfRule type="expression" priority="1"><formula>A1&gt;5<\/formula>/u
		)
		changeOf(await session.undo())
		expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
		session.close()
	})

	it("keeps rules reading the column or row that decides their cells when it is dragged", async () => {
		const values = Array.from(
			{ length: 10 },
			(_, i) => `<row r="${i + 1}">${[..."ABCD"].map(name => `<c r="${name}${i + 1}"><v>${i + 1}</v></c>`).join("")}</row>`
		).join("")
		const dragged = async (
			sqref: string,
			formula: string,
			source: SheetRange,
			to: { row: number; col: number },
			insert?: "rows" | "cols"
		): Promise<string> => {
			const { session, sheet, bytes } = await opened({
				sheets: [
					{
						name: "One",
						body:
							`<sheetData>${values}</sheetData>` +
							`<conditionalFormatting sqref="${sqref}"><cfRule type="expression" priority="1"><formula>${formula}</formula></cfRule></conditionalFormatting>` +
							`<dataValidations count="1"><dataValidation type="custom" sqref="${sqref}"><formula1>${formula}</formula1></dataValidation></dataValidations>`
					}
				]
			})

			changeOf(
				await session.command({
					type: "cells.move",
					sheet,
					range: source,
					to,
					copy: false,
					replace: true,
					...(insert !== undefined && { insert })
				})
			)

			const xml = parts(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""
			const found = [...xml.matchAll(/<formula1?>([^<]*)/gu)].map(match => match[1] ?? "")

			changeOf(await session.undo())
			expect(equalBytes(await savedBytes(session), bytes)).toBe(true)
			session.close()

			return found.join(" ")
		}
		const column = (col: number, last = SHEET_MAX_ROWS - 1): SheetRange => range(0, col, last, col)
		const row = (at: number): SheetRange => range(at, 0, at, SHEET_MAX_COLS - 1)

		// To the filled rows, past them, and over whole columns.
		for (const last of [10, 11, 1000, SHEET_MAX_ROWS]) {
			expect(await dragged(`A1:D${last}`, "$D1=9", column(3), { row: 0, col: 1 }, "cols")).toBe("$B1=9 $B1=9")
			expect(await dragged(`A1:D${last}`, "$D1=9", column(3), { row: 0, col: 5 })).toBe("$F1=9 $F1=9")
			expect(await dragged(`A1:D${last}`, "$D1=9", column(3, 9), { row: 0, col: 5 })).toBe("$F1=9 $F1=9")
			expect(await dragged(`A1:D${last}`, "$A1=9", column(0), { row: 0, col: 3 }, "cols")).toBe("$C1=9 $C1=9")
			expect(await dragged(`A2:D${last}`, "$D2=9", column(3), { row: 0, col: 1 }, "cols")).toBe("$B2=9 $B2=9")
		}

		for (const last of ["D", "Z", "XFD"]) {
			expect(await dragged(`A1:${last}10`, "A$1=9", row(0), { row: 11, col: 0 })).toBe("A$12=9 A$12=9")
			expect(await dragged(`A1:${last}10`, "A$5=9", row(4), { row: 1, col: 0 }, "rows")).toBe("A$2=9 A$2=9")
		}

		// The rule's own cells go: those left behind hold nothing.
		expect(await dragged("A1:A1000", "A1=9", column(0, 9), { row: 0, col: 5 })).toBe("A1=9 A1=9")
		// A whole column goes with all of its rules.
		expect(await dragged("A1:A1000", "A1=9", column(0), { row: 0, col: 5 })).toBe("F1=9 F1=9")
	})

	it("copies with an insert, shifting the cells there right", async () => {
		const { session, sheet } = await opened()

		changeOf(
			await session.command({ type: "cells.move", sheet, range: range(1, 0), to: { row: 0, col: 0 }, copy: true, insert: "cols" })
		)
		expect(await inputAt(session, sheet, 0, 0)).toBe("3")
		expect(await inputAt(session, sheet, 0, 1)).toBe("5")
		expect(await inputAt(session, sheet, 0, 2)).toBe("=B1*2")
		expect(await inputAt(session, sheet, 1, 0)).toBe("3")
		session.close()
	})

	it("refuses to move part of a merged cell, or onto part of one", async () => {
		const { session, sheet } = await opened({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><mergeCells count="1"><mergeCell ref="C3:D4"/></mergeCells>'
				}
			]
		})

		expect(refusal(await session.command({ type: "cells.move", sheet, range: range(2, 2), to: { row: 8, col: 8 }, copy: false }))).toBe(
			"merged"
		)
		expect(refusal(await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 3, col: 3 }, copy: true }))).toBe(
			"merged"
		)
		// A whole merge moves with its cells.
		changeOf(await session.command({ type: "cells.move", sheet, range: range(2, 2, 3, 3), to: { row: 6, col: 6 }, copy: false }))
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('<mergeCell ref="G7:H8"/>')
		session.close()
	})

	it("refuses on a protected sheet's locked cells", async () => {
		const { session, sheet } = await opened({
			sheets: [
				{
					name: "One",
					body: '<sheetData><row r="1"><c r="A1"><v>7</v></c></row></sheetData><sheetProtection sheet="1" objects="1" scenarios="1"/>'
				}
			]
		})

		expect(refusal(await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 4, col: 4 }, copy: false }))).toBe(
			"protectedSheet"
		)
		expect(refusal(await session.command({ type: "cells.move", sheet, range: range(0, 0), to: { row: 4, col: 4 }, copy: true }))).toBe(
			"protectedSheet"
		)
		session.close()
	})
})

describe("cells.move in a text file", () => {
	async function csv(text: string): Promise<SheetSessionApi> {
		const result = await openTextSession(new TextEncoder().encode(text), { kind: "csv" }, () => undefined)

		if (result.kind !== "opened") throw new Error(result.kind)

		return result.session
	}

	const text = async (session: SheetSessionApi): Promise<string> => new TextDecoder().decode(await savedBytes(session))

	it("moves, asks before replacing, copies and reorders, each undone as one", async () => {
		const session = await csv("a,b\r\n1,2\r\n")

		changeOf(await session.command({ type: "cells.move", sheet: 0, range: range(0, 0), to: { row: 0, col: 2 }, copy: false }))
		expect(await text(session)).toBe(",b,a\r\n1,2\r\n")
		expect(
			refusal(await session.command({ type: "cells.move", sheet: 0, range: range(0, 2), to: { row: 1, col: 1 }, copy: false }))
		).toBe("occupied")
		changeOf(await session.command({ type: "cells.move", sheet: 0, range: range(1, 0), to: { row: 0, col: 0 }, copy: true }))
		expect(await text(session)).toBe("1,b,a\r\n1,2\r\n")
		await session.undo()
		await session.undo()
		expect(await text(session)).toBe("a,b\r\n1,2\r\n")

		changeOf(
			await session.command({ type: "cells.move", sheet: 0, range: range(0, 0), to: { row: 2, col: 0 }, copy: false, insert: "rows" })
		)
		expect(await text(session)).toBe("1,b\r\na,2\r\n")
		await session.undo()
		expect(await text(session)).toBe("a,b\r\n1,2\r\n")
		session.close()
	})
})

describe("cellDrag geometry", () => {
	it("grabs the outline of the selection only", () => {
		const rects = [{ x: 100, y: 50, width: 80, height: 20 }]

		expect(onBorder(rects, 179, 60, BORDER_SLOP)).toBe(true)
		expect(onBorder(rects, 98, 60, BORDER_SLOP)).toBe(true)
		expect(onBorder(rects, 140, 60, BORDER_SLOP)).toBe(false)
		expect(onBorder(rects, 190, 60, BORDER_SLOP)).toBe(false)
	})

	it("leaves the middle of a small cell, and the cell beside it on a grid zoomed out, to selecting", () => {
		const box = (height: number) => [{ x: 100, y: 50, width: 24, height }]

		// Rows at 40 % and 25 %, with the slop the grid gives there, and a short row at 100 %.
		for (const [height, slop] of [
			[8, 1.6],
			[5, 1],
			[8, BORDER_SLOP]
		] as const) {
			expect(onBorder(box(height), 112, 50 + height / 2, slop)).toBe(false)
			expect(onBorder(box(height), 112, 50, slop)).toBe(true)
		}

		expect(onBorder(box(5), 112, 57.5, 1)).toBe(false)
	})

	it("keeps the grabbed cell under the pointer, on the sheet, and whole rows on their axis", () => {
		const source = range(2, 2, 3, 3)

		expect(dropAt(source, { row: 3, col: 3 }, { row: 10, col: 10 }, null)).toEqual({ to: { row: 9, col: 9 }, insert: null })
		expect(dropAt(source, { row: 3, col: 3 }, { row: 0, col: 0 }, null).to).toEqual({ row: 0, col: 0 })
		expect(dropAt(range(2, 0, 2, SHEET_MAX_COLS - 1), { row: 2, col: 5 }, { row: 7, col: 9 }, null).to).toEqual({ row: 7, col: 0 })
	})

	it("inserts at the nearest edge's gridline, after a merge's last row", () => {
		const spot = cellSpot({ x: 0, y: 0, width: 80, height: 20 }, 40, 18)

		expect(spot).toEqual({ edge: "bottom", below: true, after: false })
		expect(dropAt(range(0, 0), { row: 0, col: 0 }, { row: 5, col: 2 }, spot)).toEqual({ to: { row: 6, col: 2 }, insert: "rows" })
		expect(dropAt(range(0, 0), { row: 0, col: 0 }, { row: 5, col: 2 }, spot, range(4, 2, 7, 2)).to).toEqual({ row: 8, col: 2 })
		expect(
			dropAt(range(0, 0), { row: 0, col: 0 }, { row: 5, col: 2 }, cellSpot({ x: 0, y: 0, width: 80, height: 20 }, 78, 10))
		).toEqual({
			to: { row: 5, col: 3 },
			insert: "cols"
		})
	})

	it("drops nothing where a move changes nothing; a copy onto itself still copies", () => {
		const source = range(2, 0, 3, 0)

		expect(sameDrop(source, { to: { row: 2, col: 0 }, insert: null }, false)).toBe(true)
		expect(sameDrop(source, { to: { row: 4, col: 0 }, insert: "rows" }, false)).toBe(true)
		expect(sameDrop(source, { to: { row: 5, col: 0 }, insert: "rows" }, false)).toBe(false)
		expect(sameDrop(source, { to: { row: 2, col: 0 }, insert: null }, true)).toBe(false)
	})

	it("reads Ctrl on Windows and Option on a Mac as copy, Shift as insert; one range only", () => {
		expect(dragKeys({ ctrlKey: true, altKey: false, shiftKey: true }, false)).toEqual({ copy: true, insert: true })
		expect(dragKeys({ ctrlKey: true, altKey: false, shiftKey: false }, true)).toEqual({ copy: false, insert: false })
		expect(dragKeys({ ctrlKey: false, altKey: true, shiftKey: false }, true)).toEqual({ copy: true, insert: false })
		expect(draggable([range(0, 0), range(2, 2)])).toBeNull()
	})
})
