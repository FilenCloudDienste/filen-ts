import { describe, expect, it } from "vitest"
import { combinedEntry, transposedFormula } from "../core/sheet/clipboard/special"
import {
	CellFlag,
	SHEET_MAX_COLS,
	type SheetCommand,
	type SheetCommandResult,
	type SheetPasteSpecial,
	type SheetRange,
	type SheetSessionApi
} from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE, buildFixture, changeOf, firstTile, refusalOf, savedBytes, tileEntry } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { NOTES, VML_HEAD, commentsPart, entries, noteShape, openAnnotated, withWorkbookParts } from "./sheetNotesFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"

// Paste Special, as Excel's and Calc's dialogs offer it: what of the copy is pasted (all, formulas, values, formats,
// comments, validation, column widths, a link), an arithmetic operation with the cells pasted over, skipping blanks and transposing.

const range = (startRow: number, startCol: number, endRow: number, endCol: number): SheetRange => ({ startRow, startCol, endRow, endCol })

const SPECIAL: SheetPasteSpecial = { paste: "all", operation: "none", skipBlanks: false, transpose: false }

async function texts(session: SheetSessionApi, cells: readonly (readonly [number, number])[]): Promise<(string | null)[]> {
	const tile = await firstTile(session, 0)

	return cells.map(([row, col]) => {
		const entry = tileEntry(tile, row, col)

		return entry === null || entry.text === "" ? null : (entry.input ?? entry.text)
	})
}

async function shown(session: SheetSessionApi, cells: readonly (readonly [number, number])[]): Promise<(string | null)[]> {
	const tile = await firstTile(session, 0)

	return cells.map(([row, col]) => {
		const entry = tileEntry(tile, row, col)

		return entry === null || entry.text === "" ? null : entry.text
	})
}

async function pasteSpecial(
	session: SheetSessionApi,
	source: SheetRange,
	at: { row: number; col: number },
	special: Partial<SheetPasteSpecial>,
	options: { cut?: boolean; target?: SheetRange; sheet?: number; from?: number } = {}
): Promise<SheetCommandResult> {
	const copy = await session.query("copy", { sheet: options.from ?? 0, range: source, cut: options.cut === true })

	if (!("clip" in copy)) throw new Error("copy refused")

	return session.command({
		type: "clipboard.paste",
		sheet: options.sheet ?? 0,
		at,
		text: copy.text,
		clip: copy.clip,
		special: { ...SPECIAL, ...special },
		...(options.target !== undefined && { target: options.target })
	})
}

// A copy held while rows or columns move, pasted afterwards as often as asked.
async function heldCopy(
	session: SheetSessionApi,
	sheet: number,
	source: SheetRange
): Promise<(at: { row: number; col: number }, special: Partial<SheetPasteSpecial>, area?: SheetRange) => Promise<SheetCommandResult>> {
	const copy = await session.query("copy", { sheet, range: source, cut: false })

	if (!("clip" in copy)) throw new Error("copy refused")

	return (at, special, area) =>
		session.command({
			type: "clipboard.paste",
			sheet,
			at,
			text: copy.text,
			clip: copy.clip,
			...(area !== undefined && { area }),
			special: { ...SPECIAL, ...special }
		})
}

describe("paste special rules", () => {
	it("transposes references into the copy and moves the rest by the cell's displacement", () => {
		// A1:B1 copied to D1 transposed: B1 lands at D2, A1 at D1.
		const landing = (row: number, col: number) => (row === 0 && col >= 0 && col <= 1 ? { row: col, col: 3 } : null)

		expect(transposedFormula("A1*2", "S", landing, 1, 2)).toBe("D1*2")
		expect(transposedFormula("SUM(A1:B1)", "S", landing, 1, 2)).toBe("SUM(D1:D2)")
		// Anchors swap with the axes.
		expect(transposedFormula("$A1", "S", landing, 1, 2)).toBe("D$1")
		// Outside the copy: relative parts move, absolute ones stay.
		expect(transposedFormula("C5+$C$5", "S", landing, 1, 2)).toBe("E6+$C$5")
		// Another sheet's cells are not the copy's.
		expect(transposedFormula("T!A1", "S", landing, 1, 2)).toBe("T!C2")
		expect(transposedFormula("A1", "S", landing, -1, 0)).toBe("D1")
		expect(transposedFormula("C1", "S", landing, -1, 0)).toBe("#REF!")
	})

	it("combines numbers, and formulas into one formula", () => {
		expect(combinedEntry({ value: 5 }, { value: 3 }, "add")).toBe("8")
		expect(combinedEntry({ value: 5 }, { value: 3 }, "subtract")).toBe("2")
		expect(combinedEntry({ value: 0.1 }, { value: 0.2 }, "add")).toBe("0.3")
		expect(combinedEntry({ value: 5 }, { value: 0 }, "divide")).toBe("#DIV/0!")
		expect(combinedEntry({ formula: "A1+1" }, { value: -2 }, "multiply")).toBe("=(A1+1)*(-2)")
		expect(combinedEntry({ value: 4 }, { formula: "B2" }, "divide")).toBe("=4/(B2)")
	})
})

describe("sheet session: paste special", () => {
	it("transposes values and formulas, references into the copy following their cells", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2, "=A1+B1"]]) }] })
		const result = await pasteSpecial(session, range(0, 0, 0, 2), { row: 2, col: 4 }, { transpose: true })

		expect(changeOf(result).selection?.ranges).toEqual([range(2, 4, 4, 4)])
		expect(
			await texts(session, [
				[2, 4],
				[3, 4],
				[4, 4],
				[2, 5]
			])
		).toEqual(["1", "2", "=E3+E4", null])
		expect(await shown(session, [[4, 4]])).toEqual(["3"])

		await session.undo()

		expect(await texts(session, [[2, 4]])).toEqual([null])
	})

	it("pastes formulas without formats, and formats without contents", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						[0.5, "=A1*2"],
						[null, 7]
					])
				}
			]
		})

		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 1)], patch: { numFmt: "0.00%" } }))

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 3, col: 0 }, { paste: "formulas" })

		expect(await texts(session, [[3, 1]])).toEqual(["=A4*2"])
		expect((await session.query("cell", { sheet: 0, row: 3, col: 0 })).numFmt).toBe("General")

		// Formats over B2's 7: the number stays, shown as a percent.
		await pasteSpecial(session, range(0, 0, 0, 0), { row: 1, col: 1 }, { paste: "formats" })

		expect(await shown(session, [[1, 1]])).toEqual(["700.00%"])
		expect((await session.query("cell", { sheet: 0, row: 1, col: 1 })).input).toBe("700%")
	})

	it("adds, subtracts, multiplies and divides into the cells pasted over", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						[2, null, "x"],
						[10, 10, 10],
						[null, null, null],
						[8, "=A1", "text"]
					])
				}
			]
		})

		await pasteSpecial(session, range(0, 0, 0, 2), { row: 1, col: 0 }, { paste: "values", operation: "add" })
		// 10+2; 10+blank (unchanged); text pasted replaces.
		expect(
			await texts(session, [
				[1, 0],
				[1, 1],
				[1, 2]
			])
		).toEqual(["12", "10", "x"])

		await pasteSpecial(session, range(0, 0, 0, 0), { row: 3, col: 0 }, { paste: "values", operation: "multiply" })
		expect(await texts(session, [[3, 0]])).toEqual(["16"])

		// Onto a formula: one formula; onto text: left as it is.
		await pasteSpecial(session, range(0, 0, 0, 0), { row: 3, col: 1 }, { paste: "values", operation: "subtract" })
		expect(await texts(session, [[3, 1]])).toEqual(["=(A1)-2"])
		await pasteSpecial(session, range(0, 0, 0, 0), { row: 3, col: 2 }, { paste: "values", operation: "divide" })
		expect(await texts(session, [[3, 2]])).toEqual(["text"])

		// Dividing by a blank.
		await pasteSpecial(session, range(2, 0, 2, 0), { row: 1, col: 0 }, { paste: "values", operation: "divide" })
		expect(await shown(session, [[1, 0]])).toEqual(["#DIV/0!"])
	})

	it("skips blanks, leaving the cells under them as they are", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						[1, null, 3],
						["a", "b", "c"]
					])
				}
			]
		})

		await pasteSpecial(session, range(0, 0, 0, 2), { row: 1, col: 0 }, { skipBlanks: true })

		expect(
			await texts(session, [
				[1, 0],
				[1, 1],
				[1, 2]
			])
		).toEqual(["1", "b", "3"])
	})

	it("links each copied cell, naming the sheet from another", async () => {
		const { session } = await openKeys({
			sheets: [
				{ name: "Data", body: sheetBody([[1, 2]]) },
				{ name: "T", body: sheetBody([[]]) }
			]
		})

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 2, col: 0 }, { paste: "link" })
		expect(
			await texts(session, [
				[2, 0],
				[2, 1]
			])
		).toEqual(["=A1", "=B1"])

		await pasteSpecial(session, range(0, 0, 0, 0), { row: 3, col: 0 }, { paste: "link" })
		expect(await texts(session, [[3, 0]])).toEqual(["=$A$1"])

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 0, col: 0 }, { paste: "link", transpose: true }, { sheet: 1 })
		const tile = await firstTile(session, 1)

		expect([tileEntry(tile, 0, 0)?.input, tileEntry(tile, 1, 0)?.input]).toEqual(["=Data!A1", "=Data!B1"])
	})

	it("links the copied cells where rows and columns inserted or deleted since moved them, as undo and redo do", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["a"], ["b"], ["c"], ["first"], ["second"], ["third"]]) }]
		})
		const move = (type: "axis.insert" | "axis.delete", axis: "rows" | "cols", at: number, count: number) =>
			session.command(type === "axis.insert" ? { type, sheet: 0, axis, at, count } : { type, sheet: 0, axis, at, count })

		changeOf(await move("axis.insert", "rows", 0, 1))

		// "second" is A6 as copied.
		const paste = await heldCopy(session, 0, range(5, 0, 5, 0))
		const linked = async (): Promise<string | null> => {
			const result = await paste({ row: 0, col: 5 }, { paste: "link" })

			if (!result.ok) return `${result.refusal.reason}:${result.refusal.detail ?? ""}`

			const [input] = await texts(session, [[0, 5]])

			await session.undo()

			return input ?? null
		}

		expect(await linked()).toBe("=$A$6")

		// The insert older than the copy undone, done again and undone once more.
		await session.undo()
		await session.redo()
		await session.undo()
		expect(await linked()).toBe("=$A$5")
		changeOf(await move("axis.insert", "rows", 0, 1))
		expect(await linked()).toBe("=$A$6")

		changeOf(await move("axis.insert", "rows", 2, 3))
		expect(await linked()).toBe("=$A$9")
		await session.undo()
		expect(await linked()).toBe("=$A$6")
		changeOf(await move("axis.delete", "rows", 1, 2))
		expect(await linked()).toBe("=$A$4")
		changeOf(await move("axis.insert", "cols", 0, 1))
		expect(await linked()).toBe("=$B$4")
		// Past the copied cell.
		changeOf(await move("axis.insert", "rows", 4, 1))
		expect(await linked()).toBe("=$B$4")
		// Cells shifted beside it, and with it.
		changeOf(await session.command({ type: "cells.shift", sheet: 0, range: range(0, 3, 0, 3), edit: "insert", axis: "rows" }))
		expect(await linked()).toBe("=$B$4")
		changeOf(await session.command({ type: "cells.shift", sheet: 0, range: range(0, 1, 0, 1), edit: "insert", axis: "rows" }))
		expect(await linked()).toBe("=$B$5")
		expect((await paste({ row: 20, col: 5 }, { paste: "values" })).ok).toBe(true)
		expect(await texts(session, [[20, 5]])).toEqual(["second"])
		session.close()
	})

	it("refuses what is read from the copied cells once an edit cut through them, until it is undone", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([["a"], ["b"], ["c"], ["d"]]) }] })
		const paste = await heldCopy(session, 0, range(1, 0, 2, 0))
		const refused = { reason: "unsupported", detail: "pasteSpecialCopy" }

		const edits: readonly SheetCommand[] = [
			{ type: "axis.insert", sheet: 0, axis: "rows", at: 2, count: 1 },
			{ type: "axis.delete", sheet: 0, axis: "rows", at: 1, count: 1 }
		]

		for (const edit of edits) {
			changeOf(await session.command(edit))

			for (const kind of ["link", "comments", "validation"] as const)
				expect(await paste({ row: 0, col: 5 }, { paste: kind })).toMatchObject({ ok: false, refusal: refused })

			// The columns are as they were.
			expect((await paste({ row: 0, col: 5 }, { paste: "columnWidths" })).ok).toBe(true)

			// Rows moved meanwhile, then all of it undone.
			changeOf(await session.command({ type: "axis.insert", sheet: 0, axis: "rows", at: 0, count: 1 }))
			await session.undo()
			await session.undo()

			changeOf(await paste({ row: 0, col: 5 }, { paste: "link" }))
			expect(await texts(session, [[1, 5]])).toEqual(["=A3"])
			await session.undo()
		}

		// A row put in where the copied one was deleted is not that row.
		changeOf(await session.command({ type: "axis.delete", sheet: 0, axis: "rows", at: 1, count: 1 }))
		changeOf(await session.command({ type: "axis.insert", sheet: 0, axis: "rows", at: 1, count: 1 }))
		expect(await paste({ row: 0, col: 5 }, { paste: "link" })).toMatchObject({ ok: false, refusal: refused })
		session.close()
	})

	it("refuses what is read from the copied cells once they were dragged elsewhere, until that is undone", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: sheetBody([["a"], ["b"], ["c"], ["d"]]) }]
		})
		const refused = { ok: false, refusal: { reason: "unsupported", detail: "pasteSpecialCopy" } }
		const link = { paste: "link" } as const
		const drag = (from: SheetRange, row: number, col: number): SheetCommand => ({
			type: "cells.move",
			sheet: 0,
			range: from,
			to: { row, col },
			copy: false,
			replace: true
		})
		const paste = await heldCopy(session, 0, range(1, 0, 1, 0))
		const linked = async (): Promise<string | null | undefined> => {
			changeOf(await paste({ row: 0, col: 5 }, link))

			const [input] = await texts(session, [[0, 5]])

			await session.undo()

			return input
		}

		changeOf(await session.command(drag(range(1, 0, 1, 0), 4, 2)))

		for (const kind of ["link", "comments", "validation"] as const)
			expect(await paste({ row: 0, col: 5 }, { paste: kind })).toMatchObject(refused)

		// The copy itself and the columns' widths are as they were.
		expect((await paste({ row: 0, col: 5 }, { paste: "columnWidths" })).ok).toBe(true)
		changeOf(await paste({ row: 20, col: 5 }, { paste: "values" }))
		expect(await texts(session, [[20, 5]])).toEqual(["b"])
		await session.undo()
		await session.undo()
		await session.undo()
		expect(await linked()).toBe("=$A$2")
		changeOf(await session.command(drag(range(1, 0, 1, 0), 4, 2)))
		await session.undo()
		await session.redo()
		expect(await paste({ row: 0, col: 5 }, link)).toMatchObject(refused)
		await session.undo()

		// Another cell dragged onto the copied one, and beside it.
		changeOf(await session.command(drag(range(2, 0, 2, 0), 1, 0)))
		await session.undo()
		expect(await linked()).toBe("=$A$2")
		changeOf(await session.command(drag(range(2, 0, 2, 0), 5, 0)))
		expect(await linked()).toBe("=$A$2")

		// A copy of cells a drag brought, that drag then undone.
		const brought = await heldCopy(session, 0, range(5, 0, 5, 0))

		await session.undo()
		expect(await brought({ row: 0, col: 5 }, link)).toMatchObject(refused)
		await session.redo()
		expect((await brought({ row: 0, col: 5 }, link)).ok).toBe(true)
		session.close()
	})

	it("pastes the widths of the copied columns where they moved, cells inserted beside them leaving them alone", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2]]) }] })

		changeOf(
			await session.command({
				type: "axis.resize",
				sheet: 0,
				axis: "cols",
				indices: Uint32Array.of(0, 1),
				sizes: Float32Array.of(280, 140)
			})
		)

		const paste = await heldCopy(session, 0, range(0, 1, 0, 1))

		changeOf(await session.command({ type: "axis.insert", sheet: 0, axis: "cols", at: 0, count: 1 }))
		changeOf(await session.command({ type: "cells.shift", sheet: 0, range: range(0, 0, 0, 0), edit: "insert", axis: "cols" }))
		changeOf(await paste({ row: 0, col: 6 }, { paste: "columnWidths" }))

		const { cols } = await session.layout(0)

		expect(cols.sizes[Array.from(cols.indices).indexOf(6)]).toBe(140)
		session.close()
	})

	it("pastes column widths alone", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2]]) }] })

		changeOf(
			await session.command({ type: "axis.resize", sheet: 0, axis: "cols", indices: Uint32Array.of(1), sizes: Float32Array.of(150) })
		)

		const change = changeOf(await pasteSpecial(session, range(0, 0, 0, 1), { row: 0, col: 4 }, { paste: "columnWidths" }))
		const cols = change.layouts[0]?.layout.cols

		expect(Array.from(cols?.indices ?? [])).toContain(5)
		expect(cols?.sizes[Array.from(cols.indices).indexOf(5)]).toBe(150)
		expect(
			await texts(session, [
				[0, 4],
				[0, 5]
			])
		).toEqual([null, null])
	})

	it("pastes a cut as a copy, its cells staying", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2]]) }] })

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 2, col: 0 }, { paste: "values" }, { cut: true })

		expect(
			await texts(session, [
				[0, 0],
				[2, 0],
				[2, 1]
			])
		).toEqual(["1", "1", "2"])
	})

	it("pastes formats from the held copy named by its clip alone, the copy's text never sent", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[0.5], [null, 7]]) }] })

		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 0)], patch: { numFmt: "0.00%" } }))

		const copy = await session.query("copy", { sheet: 0, range: range(0, 0, 0, 0), cut: false, text: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		expect(copy.text).toBe("")
		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: 0,
				at: { row: 1, col: 1 },
				clip: copy.clip,
				special: { ...SPECIAL, paste: "formats" }
			})
		)
		expect(await shown(session, [[1, 1]])).toEqual(["700.00%"])

		// A clip the session no longer holds names nothing: refused as other text is.
		const stale = await session.command({
			type: "clipboard.paste",
			sheet: 0,
			at: { row: 1, col: 1 },
			clip: copy.clip + 1,
			special: { ...SPECIAL, paste: "formats" }
		})

		expect(stale.ok ? "ok" : stale.refusal).toEqual({ reason: "unsupported", detail: "pasteSpecialCopy" })
	})

	it("transposes plain clipboard text, and pastes nothing of formats from it", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[]]) }] })
		const paste = (special: Partial<SheetPasteSpecial>) =>
			session.command({
				type: "clipboard.paste",
				sheet: 0,
				at: { row: 0, col: 0 },
				text: "a\tb\r\n",
				special: { ...SPECIAL, ...special }
			})

		changeOf(await paste({ transpose: true }))

		expect(
			await texts(session, [
				[0, 0],
				[1, 0],
				[0, 1]
			])
		).toEqual(["a", "b", null])

		// Formats, comments, validation, column widths and links come from the session's own copy only.
		for (const paste of ["formats", "comments", "validation", "columnWidths", "link"] as const) {
			const result = await session.command({
				type: "clipboard.paste",
				sheet: 0,
				at: { row: 0, col: 0 },
				text: "a\tb\r\n",
				special: { ...SPECIAL, paste }
			})

			expect(result.ok ? "ok" : result.refusal, paste).toEqual({ reason: "unsupported", detail: "pasteSpecialCopy" })
		}

		// No step of its own: one undo takes back the transposed paste.
		await session.undo()

		expect(
			await texts(session, [
				[0, 0],
				[1, 0]
			])
		).toEqual([null, null])
	})

	it("refuses pasting into locked cells of a protected sheet", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: `${sheetBody([[1]])}<sheetProtection sheet="1"/>` }] })

		expect(refusalOf(await pasteSpecial(session, range(0, 0, 0, 0), { row: 1, col: 0 }, { paste: "formats" }))).toBe("protectedSheet")
	})

	it("formats unlocked cells of a protected sheet only where it allows formatting cells, as Format Cells does", async () => {
		const protectedWith = async (allows: readonly ("selectLockedCells" | "selectUnlockedCells" | "formatCells")[]) => {
			const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[0.5], [7]]) }] })

			changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 0)], patch: { numFmt: "0.00%" } }))
			changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(1, 0, 1, 0)], patch: { locked: false } }))
			changeOf(await session.command({ type: "sheet.protect", sheet: 0, allows }))

			return session
		}
		const denied = await protectedWith(["selectLockedCells", "selectUnlockedCells"])
		const refused = await pasteSpecial(denied, range(0, 0, 0, 0), { row: 1, col: 0 }, { paste: "formats" })

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "protectedSheet", detail: "formatCells" })
		// Its contents still paste into the unlocked cell.
		changeOf(await pasteSpecial(denied, range(0, 0, 0, 0), { row: 1, col: 0 }, { paste: "values" }))
		expect(await texts(denied, [[1, 0]])).toEqual(["0.5"])

		const allowed = await protectedWith(["selectLockedCells", "selectUnlockedCells", "formatCells"])

		changeOf(await pasteSpecial(allowed, range(0, 0, 0, 0), { row: 1, col: 0 }, { paste: "formats" }))
		expect(await shown(allowed, [[1, 0]])).toEqual(["700.00%"])
	})

	it("pastes formats over whole columns and rows as their own formats, a block repeated across them", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						[0.5, 1],
						[null, 7]
					])
				}
			]
		})
		const numFmt = async (row: number, col: number) => (await session.query("cell", { sheet: 0, row, col })).numFmt
		const LAST_ROW = 1048575
		const LAST_COL = 16383

		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 0)], patch: { numFmt: "0.00%" } }))
		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 1, 0, 1)], patch: { numFmt: "0.0" } }))

		// One cell over a whole column: the column's format, past the used rows too.
		changeOf(
			await pasteSpecial(session, range(0, 0, 0, 0), { row: 0, col: 1 }, { paste: "formats" }, { target: range(0, 1, LAST_ROW, 1) })
		)
		expect(await shown(session, [[1, 1]])).toEqual(["700.00%"])
		expect(await numFmt(500000, 1)).toBe("0.00%")

		await session.undo()
		expect(await numFmt(500000, 1)).toBe("General")

		// A two-cell row over four whole columns: each column takes its cell's format.
		changeOf(
			await pasteSpecial(session, range(0, 0, 0, 1), { row: 0, col: 2 }, { paste: "formats" }, { target: range(0, 2, LAST_ROW, 5) })
		)
		expect(await Promise.all([2, 3, 4, 5].map(col => numFmt(900000, col)))).toEqual(["0.00%", "0.0", "0.00%", "0.0"])

		// One cell over a whole row.
		changeOf(
			await pasteSpecial(session, range(0, 0, 0, 0), { row: 9, col: 0 }, { paste: "formats" }, { target: range(9, 0, 9, LAST_COL) })
		)
		expect(await numFmt(9, 10000)).toBe("0.00%")
	})

	it("pastes a block deeper than one cell over whole columns on their used rows, rather than refusing it", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[0.5], [1], [null, 2], [null, 3], [null, 4]]) }] })
		const numFmt = async (row: number, col: number) => (await session.query("cell", { sheet: 0, row, col })).numFmt

		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 0)], patch: { numFmt: "0.00%" } }))
		changeOf(
			await pasteSpecial(session, range(0, 0, 1, 0), { row: 0, col: 1 }, { paste: "formats" }, { target: range(0, 1, 1048575, 1) })
		)

		expect(await Promise.all([0, 1, 2, 3, 4, 5].map(row => numFmt(row, 1)))).toEqual([
			"0.00%",
			"General",
			"0.00%",
			"General",
			"0.00%",
			"General"
		])
		expect(await numFmt(100, 1)).toBe("General")
	})

	it("pastes the formats of a copied blank cell, whose copy is empty text", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[null, 3]]) }] })

		changeOf(await session.command({ type: "format.apply", sheet: 0, ranges: [range(0, 0, 0, 0)], patch: { numFmt: "0.00%" } }))

		const copy = await session.query("copy", { sheet: 0, range: range(0, 0, 0, 0), cut: false })

		if (!("clip" in copy)) throw new Error("copy refused")

		expect(copy.text).toBe("")
		changeOf(
			await session.command({
				type: "clipboard.paste",
				sheet: 0,
				at: { row: 0, col: 1 },
				text: copy.text,
				clip: copy.clip,
				special: { ...SPECIAL, paste: "formats" }
			})
		)
		expect(await shown(session, [[0, 1]])).toEqual(["300.00%"])
	})

	it("repeats the copy over a paste area that is a whole multiple of it, each copy's formulas moved by its own offset", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, "=A1*2"]]) }] })
		const result = await pasteSpecial(
			session,
			range(0, 0, 0, 1),
			{ row: 2, col: 0 },
			{ paste: "formulas" },
			{ target: range(2, 0, 3, 3) }
		)

		expect(changeOf(result).selection?.ranges).toEqual([range(2, 0, 3, 3)])
		expect(
			await texts(session, [
				[2, 0],
				[2, 1],
				[2, 2],
				[2, 3],
				[3, 1],
				[3, 3]
			])
		).toEqual(["1", "=A3*2", "1", "=C3*2", "=A4*2", "=C4*2"])
	})

	it("repeats a transposed copy over a paste area, references into the copy following their cells in each copy", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, "=A1*2"]]) }] })

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 2, col: 0 }, { transpose: true }, { target: range(2, 0, 5, 1) })

		expect(
			await texts(session, [
				[2, 0],
				[3, 0],
				[4, 0],
				[5, 0],
				[2, 1],
				[3, 1],
				[5, 1]
			])
		).toEqual(["1", "=A3*2", "1", "=A5*2", "1", "=B3*2", "=B5*2"])
	})

	it("combines a transposed copy with the cells pasted over", async () => {
		const { session } = await openKeys({ sheets: [{ name: "S", body: sheetBody([[1, 2], [10], [20]]) }] })

		await pasteSpecial(session, range(0, 0, 0, 1), { row: 1, col: 0 }, { paste: "values", operation: "add", transpose: true })

		expect(
			await texts(session, [
				[1, 0],
				[2, 0],
				[1, 1]
			])
		).toEqual(["11", "22", null])
	})

	it("pastes one row down a filtered area on its visible rows only", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "S",
					body: sheetBody([
						["Fruit", "Count"],
						["apple", 1],
						["pear", 2],
						["apple", 3],
						["fig", 4],
						["apple", 5]
					])
				}
			]
		})

		await session.intent()
		changeOf(await session.command({ type: "filter.toggle", sheet: 0, range: range(0, 0, 5, 1), active: { row: 0, col: 0 } }))
		changeOf(
			await session.command({
				type: "filter.column",
				sheet: 0,
				row: 0,
				col: 0,
				criteria: { kind: "values", values: ["apple"], blank: false, dates: [] }
			})
		)
		changeOf(
			await pasteSpecial(
				session,
				range(1, 1, 1, 1),
				{ row: 1, col: 1 },
				{ paste: "values", operation: "add" },
				{ target: range(1, 1, 5, 1) }
			)
		)

		expect(
			await shown(session, [
				[1, 1],
				[2, 1],
				[3, 1],
				[4, 1],
				[5, 1]
			])
		).toEqual(["2", "2", "4", "4", "6"])
	})
})

// FORMULA() gives a formula's OpenFormula text, which the engine does not calculate: the model holds only its cached result.
const KEPT_FORMULA =
	'<table:table-cell table:formula="of:=FORMULA([.C3])" office:value-type="float" office:value="0.15625"><text:p>0.15625</text:p></table:table-cell>'
const odsCell = (value: number): string =>
	`<table:table-cell office:value-type="float" office:value="${String(value)}"><text:p>${String(value)}</text:p></table:table-cell>`

async function openOds(): Promise<SheetSessionApi> {
	const rows = [`<table:table-row>${KEPT_FORMULA}<table:table-cell/>${odsCell(1)}</table:table-row>`, 2, 3]
		.map(row =>
			typeof row === "string"
				? row
				: `<table:table-row><table:table-cell table:number-columns-repeated="2"/>${odsCell(row)}</table:table-row>`
		)
		.join("")
	const body = table("S", rows, '<table:table-column table:number-columns-repeated="4"/>')
	const result = await inThreadSheetHost().open(
		odsBytes({ body }),
		{ kind: "ods", slicing: IMMEDIATE, settings: { author: "Test" } },
		() => undefined
	)

	if (result.kind !== "opened") throw new Error(result.kind)

	expect(await result.session.intent()).toEqual({ state: "writable" })

	return result.session
}

describe("ODS session: paste special", () => {
	it("refuses pasting a formula the model holds only the result of, where formulas are pasted from the copy", async () => {
		for (const paste of ["all", "formulas"] as const) {
			const session = await openOds()
			const result = await pasteSpecial(session, range(0, 0, 0, 0), { row: 6, col: 0 }, { paste })

			expect(result.ok ? "ok" : result.refusal, paste).toEqual({ reason: "formula", detail: "keptFormula" })
			session.close()
		}

		for (const paste of ["values", "formats"] as const) {
			const session = await openOds()

			changeOf(await pasteSpecial(session, range(0, 0, 0, 0), { row: 6, col: 0 }, { paste }))
			session.close()
		}
	})

	it("pastes a cut of a cell such a formula reads, the cut staying where it is", async () => {
		const session = await openOds()

		changeOf(await pasteSpecial(session, range(2, 2, 2, 2), { row: 2, col: 3 }, { paste: "values" }, { cut: true }))
		expect(
			await texts(session, [
				[2, 2],
				[2, 3]
			])
		).toEqual(["3", "3"])
		session.close()
	})
})

describe("sheet session: paste special comments", () => {
	it("pastes notes with their authors and visibility, a cell pasted from one without keeping its own", async () => {
		const { session, sheets } = await openAnnotated(NOTES)
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "note.set", sheet, row: 1, col: 6, text: "kept" }))

		// B2:D5 (notes on B2 and D5, D5's shown) pasted at F2.
		const result = await pasteSpecial(session, range(1, 1, 4, 3), { row: 1, col: 5 }, { paste: "comments" }, { sheet, from: sheet })

		expect(changeOf(result).selection?.ranges).toEqual([range(1, 5, 4, 7)])
		expect(await session.query("note.get", { sheet, row: 1, col: 5 })).toEqual(
			await session.query("note.get", { sheet, row: 1, col: 1 })
		)
		expect(await session.query("note.get", { sheet, row: 4, col: 7 })).toEqual(
			await session.query("note.get", { sheet, row: 4, col: 3 })
		)
		expect((await session.query("note.get", { sheet, row: 4, col: 7 }))?.shown).toBe(true)
		expect(await session.query("note.get", { sheet, row: 1, col: 6 })).toEqual({ text: "kept", author: "Jan", shown: false })
		// The cells' contents are not pasted: F2 holds the note alone.
		expect(tileEntry(await firstTile(session, sheet), 1, 5)).toEqual({ flags: CellFlag.NOTE, input: null, style: 0, text: "" })

		await session.undo()

		expect(await session.query("note.get", { sheet, row: 1, col: 5 })).toBeNull()
		expect(await session.query("note.get", { sheet, row: 4, col: 7 })).toBeNull()
		session.close()
	})

	it("pastes the notes of the copied cells where they moved", async () => {
		const { session, sheets } = await openAnnotated(NOTES)
		const sheet = sheets[0] ?? 0
		const paste = await heldCopy(session, sheet, range(4, 3, 4, 3))

		changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 3 }))
		changeOf(await paste({ row: 20, col: 5 }, { paste: "comments" }))
		expect(await session.query("note.get", { sheet, row: 20, col: 5 })).toEqual(
			await session.query("note.get", { sheet, row: 7, col: 3 })
		)
		expect(await session.query("note.get", { sheet, row: 20, col: 5 })).not.toBeNull()
		session.close()
	})

	it("pastes a thread under new ids, replacing the note of the cell it lands on", async () => {
		const { session, sheets } = await openAnnotated(NOTES, {
			author: "Jan",
			clock: () => Date.UTC(2026, 9, 20, 8, 5, 3, 470)
		})
		const sheet = sheets[0] ?? 0

		changeOf(await session.command({ type: "thread.add", sheet, row: 0, col: 0, text: "hello" }))
		changeOf(await session.command({ type: "thread.add", sheet, row: 0, col: 0, text: "a reply" }))
		changeOf(await pasteSpecial(session, range(0, 0, 0, 0), { row: 1, col: 1 }, { paste: "comments" }, { sheet, from: sheet }))

		const original = await session.query("thread.get", { sheet, row: 0, col: 0 })
		const pasted = await session.query("thread.get", { sheet, row: 1, col: 1 })

		expect(pasted?.comments.map(comment => [comment.author, comment.date, comment.text])).toEqual([
			["Jan", "2026-10-20T08:05:03.47Z", "hello"],
			["Jan", "2026-10-20T08:05:03.47Z", "a reply"]
		])
		expect(pasted?.comments[0]?.id).not.toBe(original?.comments[0]?.id)
		// B2's note gave way to the thread's placeholder.
		expect(await session.query("note.get", { sheet, row: 1, col: 1 })).toBeNull()

		const files = entries(await savedBytes(session))
		const comments = files["xl/comments1.xml"] ?? ""

		expect(comments).not.toContain("first note")
		expect(comments).toContain(`tc=${pasted?.comments[0]?.id ?? ""}`)
		// The times are copied as the file writes them, without a zone.
		expect(files["xl/threadedComments/threadedComment1.xml"]?.match(/dT="[^"]*"/g)).toEqual(
			Array(4).fill('dT="2026-10-20T08:05:03.47"')
		)
		session.close()
	})

	it("sets the visibility of every shape the cells already had, in one write of the drawing", async () => {
		const { session, sheets } = await openAnnotated(NOTES)
		const sheet = sheets[0] ?? 0

		// F2 shown and H5 hidden take B2's hidden and D5's shown.
		changeOf(await session.command({ type: "note.set", sheet, row: 1, col: 5, text: "was shown" }))
		changeOf(await session.command({ type: "note.show", sheet, row: 1, col: 5, shown: true }))
		changeOf(await session.command({ type: "note.set", sheet, row: 4, col: 7, text: "was hidden" }))
		changeOf(await pasteSpecial(session, range(1, 1, 4, 3), { row: 1, col: 5 }, { paste: "comments" }, { sheet, from: sheet }))

		expect((await session.query("note.get", { sheet, row: 1, col: 5 }))?.shown).toBe(false)
		expect((await session.query("note.get", { sheet, row: 4, col: 7 }))?.shown).toBe(true)

		const vml = entries(await savedBytes(session))["xl/drawings/vmlDrawing1.vml"] ?? ""

		expect(vml.match(/<x:Visible\/>/g)).toHaveLength(2)
		session.close()
	})

	it("refuses comments on a protected sheet that does not allow editing objects, as the note and thread commands do", async () => {
		const protectedWith = async (allows: readonly ("selectLockedCells" | "selectUnlockedCells" | "objects")[]) => {
			const opened = await openAnnotated(NOTES)
			const sheet = opened.sheets[0] ?? 0

			changeOf(await opened.session.command({ type: "sheet.protect", sheet, allows }))

			return { session: opened.session, sheet }
		}
		const denied = await protectedWith(["selectLockedCells", "selectUnlockedCells"])
		const refused = await pasteSpecial(
			denied.session,
			range(1, 1, 4, 3),
			{ row: 1, col: 5 },
			{ paste: "comments" },
			{ sheet: denied.sheet, from: denied.sheet }
		)

		expect(refused.ok ? null : refused.refusal).toEqual({ reason: "protectedSheet", detail: "objects" })
		expect(await denied.session.query("note.get", { sheet: denied.sheet, row: 1, col: 5 })).toBeNull()
		denied.session.close()

		const allowed = await protectedWith(["selectLockedCells", "selectUnlockedCells", "objects"])

		changeOf(
			await pasteSpecial(
				allowed.session,
				range(1, 1, 4, 3),
				{ row: 1, col: 5 },
				{ paste: "comments" },
				{ sheet: allowed.sheet, from: allowed.sheet }
			)
		)
		expect((await allowed.session.query("note.get", { sheet: allowed.sheet, row: 1, col: 5 }))?.text).toContain("first note")
		allowed.session.close()
	})

	it("pastes a thread's mentions, each under a new mention id", async () => {
		const tc = "http://schemas.microsoft.com/office/spreadsheetml/2018/threadedcomments"
		const sml = "http://schemas.openxmlformats.org/spreadsheetml/2006/main"
		const root = "{FB8EA27E-C1B6-4481-B034-193455CC7425}"
		const ann = "{4A73A60B-EAFA-41CF-BAF3-B061059D7A5C}"
		const mention = "{0C0D0E0F-1111-4222-8333-444455556666}"
		const bytes = withWorkbookParts(
			buildFixture({
				sheets: [
					{
						name: "One",
						body: '<sheetData><row r="1"><c r="A1"><v>1</v></c></row></sheetData><legacyDrawing r:id="rId1"/>',
						rels:
							relationship("rId1", "vmlDrawing", "../drawings/vmlDrawing1.vml") +
							relationship("rId2", "comments", "../comments1.xml") +
							'<Relationship Id="rId3" Type="http://schemas.microsoft.com/office/2017/10/relationships/threadedComment" Target="../threadedComments/threadedComment1.xml"/>'
					}
				],
				parts: {
					"xl/threadedComments/threadedComment1.xml": {
						text:
							`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<ThreadedComments xmlns="${tc}" xmlns:x="${sml}">` +
							`<threadedComment ref="A1" dT="2026-03-24T09:25:49.80" personId="${ann}" id="${root}"><text>@Ann look</text>` +
							`<mentions><mention mentionpersonId="${ann}" mentionId="${mention}" startIndex="0" length="4"/></mentions></threadedComment>` +
							"</ThreadedComments>",
						type: TYPES.threaded
					},
					"xl/comments1.xml": {
						text: commentsPart([`tc=${root}`], [{ ref: "A1", author: 0, text: "@Ann look" }]),
						type: TYPES.comments
					},
					"xl/drawings/vmlDrawing1.vml": { text: `${VML_HEAD}${noteShape(1025, 0, 0)}</xml>`, type: TYPES.vml }
				}
			}),
			'<Relationship Id="rIdPersons" Type="http://schemas.microsoft.com/office/2017/10/relationships/person" Target="persons/person.xml"/>',
			{
				"xl/persons/person.xml": {
					text: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<personList xmlns="${tc}" xmlns:x="${sml}"><person displayName="Ann" id="${ann}" userId="Ann" providerId="None"/></personList>`,
					type: "application/vnd.ms-excel.person+xml"
				}
			}
		)
		const { session, sheets } = await openAnnotated(bytes)
		const sheet = sheets[0] ?? 0

		changeOf(await pasteSpecial(session, range(0, 0, 0, 0), { row: 2, col: 2 }, { paste: "comments" }, { sheet, from: sheet }))

		const threaded = entries(await savedBytes(session))["xl/threadedComments/threadedComment1.xml"] ?? ""
		const pasted = /<threadedComment ref="C3"[^>]*>.*?<\/threadedComment>/.exec(threaded)?.[0] ?? ""

		expect(pasted).toMatch(
			new RegExp(
				`<mentions><mention mentionpersonId="${ann.replace(/[{}]/g, "\\$&")}" mentionId="\\{[0-9A-F-]{36}\\}" startIndex="0" length="4"/></mentions>`
			)
		)
		expect(pasted).not.toContain(mention)
		session.close()
	})
})

describe("sheet session: paste special validation", () => {
	const X14 =
		'xmlns:x14="http://schemas.microsoft.com/office/spreadsheetml/2009/9/main" xmlns:xm="http://schemas.microsoft.com/office/excel/2006/main"'
	const VALIDATED =
		sheetBody([
			[1, 2],
			[3, 4]
		]) +
		'<dataValidations count="3">' +
		'<dataValidation type="custom" showErrorMessage="1" sqref="A1:A2"><formula1>ISNUMBER(B1)</formula1></dataValidation>' +
		'<dataValidation type="list" allowBlank="1" sqref="B1"><formula1>"a,b"</formula1></dataValidation>' +
		'<dataValidation type="whole" sqref="H1:H9"><formula1>1</formula1><formula2>9</formula2></dataValidation>' +
		"</dataValidations>" +
		`<extLst><ext uri="{CCE6A557-97BC-4b89-ADB6-D9C93CAAB3DF}" ${X14}><x14:dataValidations count="1"><x14:dataValidation type="list" showErrorMessage="1">` +
		"<x14:formula1><xm:f>Two!$A$1:$A$2</xm:f></x14:formula1><xm:sqref>B2</xm:sqref></x14:dataValidation></x14:dataValidations></ext></extLst>"
	const sheetXml = async (session: SheetSessionApi): Promise<string> =>
		entries(await savedBytes(session))["xl/worksheets/sheet1.xml"] ?? ""

	const open = () =>
		openKeys({
			sheets: [
				{ name: "S", body: VALIDATED },
				{ name: "Two", body: sheetBody([["North"], ["South"]]) }
			]
		})

	it("pastes validations with their formulas moved, the cells pasted on leaving theirs", async () => {
		const { session } = await open()

		// A1:B2 pasted at G3: G3:G4 custom, H3 list, H4 the Excel 2010 list; H3:H4 leave the whole-number rule.
		changeOf(await pasteSpecial(session, range(0, 0, 1, 1), { row: 2, col: 6 }, { paste: "validation" }))

		const xml = await sheetXml(session)

		expect(xml).toContain(
			'<dataValidation type="custom" showErrorMessage="1" sqref="G3:G4"><formula1>ISNUMBER(H3)</formula1></dataValidation>'
		)
		expect(xml).toContain('<dataValidation type="list" allowBlank="1" sqref="H3"><formula1>"a,b"</formula1></dataValidation>')
		expect(xml).toMatch(/<dataValidation type="whole" sqref="H1:H2 H5:H9">/)
		expect(xml).toMatch(/<x14:formula1><xm:f>Two!\$A\$1:\$A\$2<\/xm:f><\/x14:formula1><xm:sqref>H4<\/xm:sqref>/)
		// Contents are not pasted.
		expect(await texts(session, [[2, 6]])).toEqual([null])

		await session.undo()

		expect(await sheetXml(session)).not.toContain("G3:G4")
		session.close()
	})

	it("pastes an Excel 2010 validation on a sheet without any, the file opening again with it", async () => {
		const { session, info } = await open()
		const two = info.sheets[1]?.id ?? 1

		changeOf(await pasteSpecial(session, range(1, 1, 1, 1), { row: 4, col: 0 }, { paste: "validation" }, { sheet: two }))

		const bytes = await savedBytes(session)
		const xml = entries(bytes)["xl/worksheets/sheet2.xml"] ?? ""

		expect(xml).toMatch(/<extLst><ext uri="\{CCE6A557-97BC-4B89-ADB6-D9C93CAAB3DF\}" xmlns:x14="[^"]+">/)
		expect(xml).toMatch(/<x14:formula1><xm:f>Two!\$A\$1:\$A\$2<\/xm:f><\/x14:formula1><xm:sqref>A5<\/xm:sqref>/)
		session.close()

		const reopened = await openKeys(bytes)
		const layout = await reopened.session.layout(reopened.info.sheets[1]?.id ?? 1)

		expect(layout.extensions?.validations?.entries).toEqual([{ dropdown: true, promptTitle: null, prompt: null }])
		reopened.session.close()
	})

	it("transposes a validation, its formula's references following the cells", async () => {
		const { session } = await open()

		changeOf(await pasteSpecial(session, range(0, 0, 1, 0), { row: 5, col: 0 }, { paste: "validation", transpose: true }))

		expect(await sheetXml(session)).toContain(
			'<dataValidation type="custom" showErrorMessage="1" sqref="A6:B6"><formula1>ISNUMBER(B6)</formula1></dataValidation>'
		)
		session.close()
	})

	it("pastes the validations of the copied cells where they moved, transposed too", async () => {
		const { session } = await open()
		const paste = await heldCopy(session, 0, range(0, 0, 1, 0))

		changeOf(await session.command({ type: "axis.insert", sheet: 0, axis: "rows", at: 0, count: 2 }))
		changeOf(await paste({ row: 7, col: 0 }, { paste: "validation", transpose: true }))
		expect(await sheetXml(session)).toContain(
			'<dataValidation type="custom" showErrorMessage="1" sqref="A8:B8"><formula1>ISNUMBER(B8)</formula1></dataValidation>'
		)
		await session.undo()
		changeOf(await paste({ row: 7, col: 6 }, { paste: "validation" }))
		expect(await sheetXml(session)).toContain(
			'<dataValidation type="custom" showErrorMessage="1" sqref="G8:G9"><formula1>ISNUMBER(H8)</formula1></dataValidation>'
		)
		session.close()
	})

	it("pastes the validations of whole copied rows after columns or cells were inserted or deleted in them", async () => {
		const { session } = await open()
		const paste = await heldCopy(session, 0, range(0, 0, 1, SHEET_MAX_COLS - 1))
		const target = range(20, 0, 21, SHEET_MAX_COLS - 1)
		const pasted = (): Promise<SheetCommandResult> => paste({ row: 20, col: 0 }, { paste: "validation" }, target)
		const edits: readonly SheetCommand[] = [
			{ type: "axis.insert", sheet: 0, axis: "cols", at: 3, count: 1 },
			{ type: "axis.delete", sheet: 0, axis: "cols", at: 5, count: 2 },
			{ type: "cells.shift", sheet: 0, range: range(0, 3, 1, 4), edit: "insert", axis: "cols" }
		]

		for (const edit of edits) changeOf(await session.command(edit))

		changeOf(await pasted())
		expect(await sheetXml(session)).toContain('sqref="A21:A22"><formula1>ISNUMBER(B21)</formula1>')
		expect(await sheetXml(session)).toContain('sqref="I21:I22"><formula1>1</formula1>')
		await session.undo()

		// Cells moved in one of the two rows only.
		changeOf(await session.command({ type: "cells.shift", sheet: 0, range: range(0, 3, 0, 3), edit: "insert", axis: "cols" }))
		expect(await pasted()).toMatchObject({ ok: false, refusal: { reason: "unsupported", detail: "pasteSpecialCopy" } })
		session.close()
	})

	it("refuses validation on a protected sheet, as Excel offers none there", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "S", body: `${VALIDATED.replace("<dataValidations", '<sheetProtection sheet="1"/><dataValidations')}` }]
		})

		expect(refusalOf(await pasteSpecial(session, range(0, 0, 0, 0), { row: 4, col: 0 }, { paste: "validation" }))).toBe(
			"protectedSheet"
		)
		session.close()
	})
})
