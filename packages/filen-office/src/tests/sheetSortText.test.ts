import { describe, expect, it } from "vitest"
import type { SheetCommand, SheetOpened } from "../core/sheet/protocol"
import { inThreadTextHost } from "../dom/sheet/text"
import { IMMEDIATE } from "./sheetSessionFixtures"

// Sorting a text file: its fields read as Excel reads them (numbers, logical values, errors, text), the header row
// kept, whole rows moved as the file holds them, part of a row taking another's fields, columns left to right, and
// undo giving the file back byte for byte.

const encoder = new TextEncoder()
const decoder = new TextDecoder()

async function open(text: string): Promise<SheetOpened> {
	const result = await inThreadTextHost().open(encoder.encode(text), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	return result
}

async function saved(opened: SheetOpened): Promise<string> {
	const result = await opened.session.save()

	if (!result.ok) throw new Error(result.reason)

	return decoder.decode(result.bytes)
}

function sort(
	range: { startRow: number; startCol: number; endRow: number; endCol: number },
	more: Partial<Extract<SheetCommand, { type: "sort.apply" }>> = {}
): SheetCommand {
	return {
		type: "sort.apply",
		sheet: 0,
		range,
		orientation: "rows",
		header: true,
		caseSensitive: false,
		keys: [{ index: 1, descending: false }],
		...more
	}
}

describe("sorting a text file", () => {
	it("orders numbers, text, logical values and errors, blanks last, the header kept", async () => {
		const source = "name,value,\r\na,TRUE,x\r\nb,10\r\nc,2\r\nd,#N/A\r\ne,banana\r\nf,\r\ng,-1\r\n"
		const opened = await open(source)

		expect((await opened.session.command(sort({ startRow: 0, startCol: 0, endRow: 7, endCol: 2 }))).ok).toBe(true)
		// Whole rows move with their own fields (row a keeps its trailing x, row f its empty field).
		expect(await saved(opened)).toBe("name,value,\r\ng,-1\r\nc,2\r\nb,10\r\ne,banana\r\na,TRUE,x\r\nd,#N/A\r\nf,\r\n")

		expect((await opened.session.undo()).ok).toBe(true)
		expect(await saved(opened)).toBe(source)
		opened.session.close()
	})

	it("orders percentages by the numbers Excel reads them as", async () => {
		const opened = await open("v\r\n50%\r\n7\r\nabc\r\n5%\r\n")

		expect(
			(
				await opened.session.command(
					sort({ startRow: 0, startCol: 0, endRow: 4, endCol: 0 }, { keys: [{ index: 0, descending: false }] })
				)
			).ok
		).toBe(true)
		expect(await saved(opened)).toBe("v\r\n5%\r\n50%\r\n7\r\nabc\r\n")
		opened.session.close()
	})

	it("sorts part of the rows, columns left to right, and descending", async () => {
		const opened = await open("k,3,x\nk,1,y\nk,2\n")

		expect((await opened.session.command(sort({ startRow: 0, startCol: 1, endRow: 2, endCol: 1 }, { header: false }))).ok).toBe(true)
		expect(await saved(opened)).toBe("k,1,x\nk,2,y\nk,3\n")

		expect(
			(
				await opened.session.command(
					sort(
						{ startRow: 0, startCol: 0, endRow: 0, endCol: 2 },
						{ orientation: "cols", header: false, keys: [{ index: 0, descending: true }] }
					)
				)
			).ok
		).toBe(true)
		// Text sorts after numbers: descending, it comes first.
		expect((await saved(opened)).split("\n")[0]).toBe("x,k,1")
		opened.session.close()
	})
})

describe("undoing and redoing a sort of a text file among other edits", () => {
	const source = "3,c,z\n1,a,x\n2,b,y\n"
	const byFirst = (endCol = 2): SheetCommand =>
		sort({ startRow: 0, startCol: 0, endRow: 2, endCol }, { header: false, keys: [{ index: 0, descending: false }] })

	it("sorts again as it did after a later column delete was undone", async () => {
		const opened = await open(source)
		const { session } = opened

		expect((await session.command(byFirst())).ok).toBe(true)

		const sortedText = await saved(opened)

		expect(sortedText).toBe("1,a,x\n2,b,y\n3,c,z\n")
		expect((await session.command({ type: "axis.delete", sheet: 0, axis: "cols", at: 1, count: 1 })).ok).toBe(true)

		const deletedText = await saved(opened)

		expect((await session.undo()).ok).toBe(true)
		expect((await session.undo()).ok).toBe(true)
		expect(await saved(opened)).toBe(source)
		expect((await session.redo()).ok).toBe(true)
		expect(await saved(opened)).toBe(sortedText)
		expect((await session.redo()).ok).toBe(true)
		expect(await saved(opened)).toBe(deletedText)
		session.close()
	})

	it("sorts columns again as it did after a later column delete was undone", async () => {
		const opened = await open("c,a,b\n1,2,3\n")
		const { session } = opened
		const range = { startRow: 0, startCol: 0, endRow: 1, endCol: 2 }

		expect(
			(await session.command(sort(range, { orientation: "cols", header: false, keys: [{ index: 0, descending: false }] }))).ok
		).toBe(true)
		expect((await session.command({ type: "axis.delete", sheet: 0, axis: "cols", at: 1, count: 1 })).ok).toBe(true)
		expect((await session.undo()).ok).toBe(true)
		expect((await session.undo()).ok).toBe(true)
		expect((await session.redo()).ok).toBe(true)
		expect(await saved(opened)).toBe("a,b,c\n2,3,1\n")
		session.close()
	})

	it("gives back the edits made before it once everything was undone and redone", async () => {
		const opened = await open(source)
		const { session } = opened

		expect((await session.command({ type: "axis.insert", sheet: 0, axis: "cols", at: 1, count: 1 })).ok).toBe(true)
		expect(
			(
				await session.command({
					type: "cells.set",
					sheet: 0,
					cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["EDIT"] }
				})
			).ok
		).toBe(true)

		const edited = await saved(opened)

		expect(edited).toBe("3,EDIT,c,z\n1,,a,x\n2,,b,y\n")
		expect((await session.command(byFirst(3))).ok).toBe(true)

		for (let step = 0; step < 3; step++) expect((await session.undo()).ok).toBe(true)

		expect(await saved(opened)).toBe(source)

		for (let step = 0; step < 3; step++) expect((await session.redo()).ok).toBe(true)

		expect(await saved(opened)).toBe("1,,a,x\n2,,b,y\n3,EDIT,c,z\n")
		expect((await session.undo()).ok).toBe(true)
		expect(await saved(opened)).toBe(edited)
		session.close()
	})
})

describe("sorting a text file in the session's locale", () => {
	const source = "Artikel;Preis\na;1,5\nb;1,25\nc;1,75\nd;1.234,56\ne;2\n"
	const range = { startRow: 0, startCol: 0, endRow: 5, endCol: 1 }

	it("reads decimal-comma numbers by their value where the locale writes them", async () => {
		const opened = await open(source)

		opened.session.configure({ locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy" } })

		expect((await opened.session.command(sort(range))).ok).toBe(true)
		expect(await saved(opened)).toBe("Artikel;Preis\nb;1,25\na;1,5\nc;1,75\ne;2\nd;1.234,56\n")
		opened.session.close()
	})

	it("sorts what the locale reads as no number as text, after the numbers", async () => {
		const opened = await open(source)

		expect((await opened.session.command(sort(range))).ok).toBe(true)
		expect(await saved(opened)).toBe("Artikel;Preis\ne;2\nb;1,25\na;1,5\nc;1,75\nd;1.234,56\n")
		opened.session.close()
	})
})
