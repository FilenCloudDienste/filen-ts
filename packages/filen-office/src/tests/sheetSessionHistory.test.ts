import { describe, expect, it, vi } from "vitest"
import { parseCsvFile } from "../core/sheet/csv/csvView"
import type { SheetCommand, SheetCommandResult, SheetDocState, SheetId, SheetSessionApi } from "../core/sheet/protocol"
import { bytesSource } from "../core/opc/index"
import { XLSX_FEATURES } from "../core/sheet/commands"
import { sheetRegistry } from "../core/sheet/registry"
import { RenderStyleTable, SESSION_HISTORY_STEPS, SheetSession, sessionFeature } from "../core/sheet/session"
import { TEXT_SHEET, TextSheetDocument, textFeature } from "../core/sheet/text"
import { XlsxDocument } from "../core/xlsx/edit/document"
import type { RowBlock, SheetStore } from "../core/xlsx/model/store"
import { openXlsx } from "../core/xlsx/read/index"
import { IMMEDIATE, buildFixture, cells, changeOf, firstTile, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { parts } from "./xlsxWriteFixtures"

// The undo history's bounds: at most SESSION_HISTORY_STEPS steps and a byte budget, never evicting the newest step,
// and a save point whose step fell out stays unreachable.

// A text session built directly, so the byte budget can be set small.
async function open(historyBytes?: number): Promise<SheetSession<TextSheetDocument>> {
	const bytes = new TextEncoder().encode("a,b\r\n")
	const parsed = parseCsvFile(bytes, false)
	const styles = new RenderStyleTable()
	const document = new TextSheetDocument(bytes, parsed.rows, parsed.format, "csv", undefined, parsed.complete)
	const session = new SheetSession(
		document,
		styles,
		{
			features: own => sheetRegistry([textFeature, sessionFeature(own)]),
			...(historyBytes !== undefined && { historyBytes })
		},
		{ kind: "csv", slicing: IMMEDIATE },
		() => undefined
	)

	await session.start()

	return session
}

function stateOf(result: SheetCommandResult): SheetDocState {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)

	return result.change.state
}

function edit(session: SheetSession<TextSheetDocument>, text: string): Promise<SheetDocState> {
	return session.command({ type: "cells.set", sheet: TEXT_SHEET, cells: cells([[0, 0, text]]) }).then(stateOf)
}

// Undoes until nothing is left; how many steps were undone and the state after the last.
async function undoAll(session: SheetSession<TextSheetDocument>): Promise<{ steps: number; state: SheetDocState }> {
	let steps = 0
	let state = stateOf(await session.undo())

	steps++

	while (state.canUndo) {
		state = stateOf(await session.undo())
		steps++
	}

	return { steps, state }
}

// A one-cell step weighs 64 + (48 + 2 × before.length) + (48 + 2 × after.length) bytes (text.ts). `1${LARGE}` over
// "a" is 764 bytes and each LARGE-over-LARGE step 1364: one fits the 1500-byte budget alone, no two fit together.
const LARGE = "x".repeat(300)
const BUDGET = 1500

// Four-character values: 170 bytes over "a", then 176 each. Five 176-byte steps (880) fit SHORT_BUDGET, six do not.
const SHORT_BUDGET = 900
const SHORT_FIT = 5

function short(index: number): string {
	return index.toString().padStart(4, "0")
}

describe("the sheet undo history", () => {
	it("keeps the last SESSION_HISTORY_STEPS steps", async () => {
		const session = await open()

		for (let index = 0; index <= SESSION_HISTORY_STEPS; index++) await edit(session, `v${index}`)

		const { steps, state } = await undoAll(session)

		expect(steps).toBe(SESSION_HISTORY_STEPS)
		expect(state.canUndo).toBe(false)
		// The first edit fell out: undoing every kept step lands on it.
		expect(tileTexts(await firstTile(session, TEXT_SHEET)).get("0,0")).toBe("v0")
		session.close()
	})

	it("evicts older steps past the byte budget but never the newest", async () => {
		const session = await open(BUDGET)

		await edit(session, `1${LARGE}`)
		await edit(session, `2${LARGE}`)

		const state = await edit(session, `3${LARGE}`)

		expect(state.canUndo).toBe(true)

		const { steps } = await undoAll(session)

		expect(steps).toBe(1)
		expect(tileTexts(await firstTile(session, TEXT_SHEET)).get("0,0")).toBe(`2${LARGE}`)
		session.close()
	})

	it("keeps as many steps as fit the byte budget", async () => {
		const session = await open(SHORT_BUDGET)

		for (let index = 0; index < SHORT_FIT * 4; index++) await edit(session, short(index))

		expect((await undoAll(session)).steps).toBe(SHORT_FIT)
		session.close()
	})

	it("keeps the same steps across repeated undo and redo", async () => {
		const session = await open(SHORT_BUDGET)

		for (let index = 0; index < SHORT_FIT * 4; index++) await edit(session, short(index))

		for (let cycle = 0; cycle < 3; cycle++) {
			stateOf(await session.undo())
			stateOf(await session.redo())
		}

		expect((await undoAll(session)).steps).toBe(SHORT_FIT)
		expect(tileTexts(await firstTile(session, TEXT_SHEET)).get("0,0")).toBe(short(SHORT_FIT * 3 - 1))
		session.close()
	})

	it("keeps one step larger than the budget on its own", async () => {
		const session = await open(64)
		const state = await edit(session, LARGE)

		expect(state.canUndo).toBe(true)
		expect((await undoAll(session)).steps).toBe(1)
		expect(tileTexts(await firstTile(session, TEXT_SHEET)).get("0,0")).toBe("a")
		session.close()
	})

	it("counts a redone step against the budget again", async () => {
		const session = await open(BUDGET)

		await edit(session, `1${LARGE}`)
		stateOf(await session.undo())

		expect(stateOf(await session.redo()).canUndo).toBe(true)

		// The redone step and a new one pass the budget together: only the new one stays.
		await edit(session, `2${LARGE}`)

		expect((await undoAll(session)).steps).toBe(1)
		expect(tileTexts(await firstTile(session, TEXT_SHEET)).get("0,0")).toBe(`1${LARGE}`)
		session.close()
	})

	it("stays dirty when undoing back past a save point whose step fell out", async () => {
		const session = await open()

		await edit(session, "saved")

		const saved = await session.save()

		if (!saved.ok) throw new Error(saved.message)

		expect((await session.markSaved(saved.version)).dirty).toBe(false)

		for (let index = 0; index <= SESSION_HISTORY_STEPS; index++) await edit(session, `v${index}`)

		const { state } = await undoAll(session)

		expect(state.canUndo).toBe(false)
		expect(state.dirty).toBe(true)
		session.close()
	})
})

// Rows with cells in columns A and D only.
const GAPPED = `<sheetData>${Array.from({ length: 6 }, (_, r) => `<row r="${r + 1}"><c r="A${r + 1}"><v>${6 - r}</v></c><c r="D${r + 1}"><v>7</v></c></row>`).join("")}</sheetData>`

describe("row heights across undo and redo", () => {
	// A structure edit whose step keeps the store's blocks, a cell added to one of them, row 4 resized, then the block
	// built again for a new row.
	const edits = (sheet: SheetId, first: SheetCommand): SheetCommand[] => [
		first,
		{ type: "cells.set", sheet, cells: cells([[2, 1, "x"]]) },
		{ type: "axis.resize", sheet, axis: "rows", indices: Uint32Array.of(3), sizes: Float32Array.of(90) },
		{ type: "cells.set", sheet, cells: cells([[8, 0, "new"]]) }
	]
	const heights = async (session: SheetSessionApi, sheet: SheetId): Promise<number[][]> => {
		const { rows } = await session.layout(sheet)

		return [[...rows.indices], [...rows.sizes]]
	}

	it("undoes a row's height under the deletion of an empty column", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: GAPPED }] })
		const sheet = info.activeSheet
		const start = await heights(session, sheet)

		for (const command of edits(sheet, { type: "axis.delete", sheet, axis: "cols", at: 2, count: 1 }))
			changeOf(await session.command(command))

		for (let k = 0; k < 4; k++) await session.undo()

		expect(await heights(session, sheet)).toEqual(start)
		expect(parts(await savedBytes(session))["xl/worksheets/sheet1.xml"]).toContain('<row r="4">')
		session.close()
	})

	it("redoes inserted cells without a height set after them", async () => {
		const { session, info } = await openFixture({ sheets: [{ name: "One", body: GAPPED }] })
		const sheet = info.activeSheet
		const start = await heights(session, sheet)
		const range = { startRow: 0, startCol: 1, endRow: 0, endCol: 1 }

		for (const command of edits(sheet, { type: "cells.shift", sheet, range, edit: "insert", axis: "rows" }))
			changeOf(await session.command(command))

		for (let k = 0; k < 4; k++) await session.undo()

		expect(await heights(session, sheet)).toEqual(start)

		changeOf(await session.redo())

		expect(await heights(session, sheet)).toEqual(start)
		session.close()
	})
})

describe("sheet data undo steps keep", () => {
	const ROWS = 4000
	const COLS = 8
	const name = (row: number, col: number): string => `${String.fromCharCode(65 + col)}${row + 1}`
	const body = `<sheetData>${Array.from({ length: ROWS }, (_, r) => `<row r="${r + 1}">${Array.from({ length: COLS }, (_, c) => `<c r="${name(r, c)}"><v>${r * COLS + c}</v></c>`).join("")}</row>`).join("")}</sheetData>`
	const workbook = buildFixture({
		sheets: [
			{ name: "One", body },
			{ name: "Two", body }
		]
	})

	interface Opened {
		readonly session: SheetSession<XlsxDocument>
		readonly document: XlsxDocument
		readonly sheets: readonly SheetId[]
		// The bytes of the blocks the undo stack's snapshots hold and no sheet has.
		held(): number
		// What the history counts, and how many steps it keeps.
		weight(): number
		steps(): number
		content(): string
	}

	async function openWorkbook(historyBytes?: number): Promise<Opened> {
		const read = await openXlsx(bytesSource(workbook.slice()), { slicing: IMMEDIATE })

		if (!read.ok) throw new Error(read.message)

		const styles = new RenderStyleTable()
		const document = new XlsxDocument(read.workbook, styles, { kind: "xlsx" })
		const session = new SheetSession(
			document,
			styles,
			{
				features: own => sheetRegistry([...XLSX_FEATURES, sessionFeature(own)]),
				...(historyBytes !== undefined && { historyBytes })
			},
			{ kind: "xlsx", slicing: IMMEDIATE },
			() => undefined
		)

		await session.start()
		await document.readyAllSheets()

		const history = (session as unknown as { readonly history: { readonly weight: number; readonly undos: readonly unknown[] } })
			.history
		const sheets = document.workbook.sheets.map(sheet => sheet.id)
		const stores = (): SheetStore[] => sheets.map(sheet => document.store(sheet) as SheetStore)
		const seen = new Set<RowBlock>()

		for (const store of stores()) {
			const hold = store.hold.bind(store)

			store.hold = (blocks, copied) => {
				for (const block of blocks) seen.add(block)

				hold(blocks, copied)
			}
		}

		return {
			session,
			document,
			sheets,
			held: () => {
				const live = new Set(stores().flatMap(store => store.blocks))

				return [...seen].reduce((sum, block) => sum + (live.has(block) ? 0 : block.bytes()), 0)
			},
			weight: () => history.weight,
			steps: () => history.undos.length,
			content: () =>
				stores()
					.map(store => {
						let hash = 0

						store.forEachCell({ startRow: 0, startCol: 0, endRow: ROWS, endCol: COLS }, (row, col, slot) => {
							hash = (Math.imul(hash, 31) + store.value(slot) * 7 + row * COLS + col) | 0
						})

						return hash
					})
					.join()
		}
	}

	const deleteCol = (sheet: SheetId): SheetCommand => ({ type: "axis.delete", sheet, axis: "cols", at: 1, count: 1 })
	const deleteRow = (sheet: SheetId): SheetCommand => ({ type: "axis.delete", sheet, axis: "rows", at: 50, count: 1 })
	const set = (sheet: SheetId, text: string): SheetCommand => ({ type: "cells.set", sheet, cells: cells([[0, 0, text]]) })

	it("counts the blocks a column deletion replaced, on every sheet", async () => {
		const { session, sheets, held, weight, steps } = await openWorkbook()

		for (const sheet of [sheets[0] ?? 0, sheets[1] ?? 0, sheets[0] ?? 0]) changeOf(await session.command(deleteCol(sheet)))

		expect(steps()).toBe(3)
		expect(held()).toBeGreaterThan(3 * ROWS * 15)
		expect(weight()).toBeGreaterThanOrEqual(held())
		session.close()
	})

	it("keeps the sheet once, however many columns or rows one command deletes", async () => {
		for (const axis of ["cols", "rows"] as const) {
			const { session, document, sheets, held, weight, content } = await openWorkbook()
			const sheet = sheets[0] ?? 0
			const before = content()
			const sheetBytes = (document.store(sheet)?.blocks ?? []).reduce((sum, block) => sum + block.bytes(), 0)

			changeOf(await session.command({ type: "axis.delete", sheet, axis, spans: [0, 2, 4, 6].map(at => ({ at, count: 1 })) }))

			const after = content()

			expect(held()).toBeLessThanOrEqual(sheetBytes)
			expect(weight()).toBeLessThan(sheetBytes * 2.5)
			await session.undo()
			expect(content()).toBe(before)
			await session.redo()
			expect(content()).toBe(after)
			session.close()
		}
	})

	it("counts a formula once, however many rows one command inserts or deletes", async () => {
		const FORMULAS = 1000
		const rows = Array.from(
			{ length: FORMULAS },
			(_, k) =>
				`<row r="${k + 1}"><c r="A${k + 1}"><v>${k}</v></c><c r="B${k + 1}"><f>SUM(A$1:A${k + 1})</f><v>${(k * (k + 1)) / 2}</v></c></row>`
		)

		for (const type of ["axis.insert", "axis.delete"] as const) {
			const { session, info } = await openFixture({ sheets: [{ name: "One", body: `<sheetData>${rows.join("")}</sheetData>` }] })
			const spans = Array.from({ length: 50 }, (_, k) => ({ at: 10 + k * 10, count: 1 }))

			changeOf(await session.command({ type, sheet: info.activeSheet, axis: "rows", spans } as SheetCommand))

			// The first move keeps its own of each, the rest another: a record and a result, 216 bytes.
			const { weight } = (session as unknown as { readonly history: { readonly weight: number } }).history

			expect(weight).toBeLessThan(2 * FORMULAS * 256 + 50 * 2048)
			session.close()
		}
	})

	it("evicts older steps for the sheet data they keep, and undoes the kept ones exactly", async () => {
		const { session, sheets, steps, content } = await openWorkbook(2_000_000)
		const sheet = sheets[0] ?? 0
		const states: string[] = []

		for (let k = 0; k < 6; k++) {
			states.push(content())
			changeOf(await session.command(deleteCol(sheet)))
		}

		const kept = steps()

		expect(kept).toBeGreaterThan(0)
		expect(kept).toBeLessThan(6)

		for (let k = 0; k < kept; k++) await session.undo()

		expect(content()).toBe(states[6 - kept])
		session.close()
	})

	it("counts a block a row deletion holds once a later edit replaces it, the edit undone too", async () => {
		const { session, sheets, held, weight } = await openWorkbook()
		const sheet = sheets[0] ?? 0

		for (let k = 0; k < 8; k++) {
			changeOf(await session.command(deleteRow(sheet)))
			changeOf(await session.command(set(sheet, String(k))))
			await session.undo()
		}

		changeOf(await session.command(deleteRow(sheet)))

		expect(held()).toBeGreaterThan(0)
		expect(weight()).toBeGreaterThanOrEqual(held())
		session.close()
	})

	it("counts a block a row deletion holds once an edit refused after it ran has replaced it", async () => {
		const { session, document, sheets, held, weight, steps } = await openWorkbook()
		const sheet = sheets[0] ?? 0
		const every = cells(Array.from({ length: ROWS }, (_, row) => [row, 0, "x"] as [number, number, string]))
		const check = vi.spyOn(document, "checkEdit")

		for (let k = 0; k < 4; k++) {
			changeOf(await session.command(deleteRow(sheet)))
			check.mockReturnValueOnce({ reason: "unsupported", detail: "stub" })
			expect((await session.command({ type: "cells.set", sheet, cells: every })).ok).toBe(false)
		}

		check.mockRestore()
		changeOf(await session.command(deleteRow(sheet)))

		expect(steps()).toBe(5)
		expect(held()).toBeGreaterThan(3 * ROWS * COLS * 10)
		expect(weight()).toBeGreaterThanOrEqual(held())
		session.close()
	})

	it("counts nothing more for steps undone and done again, or undone for good", async () => {
		const { session, sheets, weight } = await openWorkbook()
		const sheet = sheets[0] ?? 0
		const range = { startRow: 0, startCol: 1, endRow: 0, endCol: 1 }

		for (const command of [deleteCol(sheet), { type: "cells.shift", sheet, range, edit: "insert", axis: "rows" } as const]) {
			changeOf(await session.command(command))

			const once = weight()

			for (let k = 0; k < 5; k++) {
				await session.undo()
				await session.redo()
			}

			expect(weight()).toBe(once)

			for (let k = 0; k < 5; k++) {
				await session.undo()
				changeOf(await session.command(command))
			}

			expect(weight()).toBeLessThan(once * 1.1)
			await session.undo()
			expect(weight()).toBe(0)
		}

		session.close()
	})

	it("keeps nothing counted for an undone edit of several structure changes, nor the older steps' room", async () => {
		const spans = [1, 3, 5].map(at => ({ at, count: 1 }))
		const { session, sheets, weight, steps } = await openWorkbook(4_000_000)
		const sheet = sheets[0] ?? 0
		const deletions = async (): Promise<void> => {
			for (const at of [5, 3, 1]) changeOf(await session.command({ type: "axis.delete", sheet, axis: "cols", at, count: 1 }))
		}
		const undone: (() => Promise<void>)[] = [
			async () => {
				changeOf(await session.command({ type: "axis.delete", sheet, axis: "cols", spans }))
				await session.undo()
			},
			async () => {
				await session.group("begin")
				await deletions()
				await session.group("rollback")
			},
			async () => {
				await session.group("begin")
				await deletions()
				await session.group("commit")
				await session.undo()
			},
			// A row insertion holds the blocks the deletion made, which typing then replaces.
			async () => {
				await session.group("begin")
				changeOf(await session.command(deleteCol(sheet)))
				changeOf(await session.command({ type: "axis.insert", sheet, axis: "rows", at: ROWS, count: 1 }))

				for (let row = 0; row < ROWS; row += 200)
					changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[row, 0, "x"]]) }))

				await session.group("commit")
				await session.undo()
				await session.redo()
				await session.undo()
			}
		]

		for (let k = 0; k < 5; k++) changeOf(await session.command(set(sheet, String(k))))

		for (const run of undone) {
			for (let k = 0; k < 3; k++) {
				const kept = steps()
				const before = weight()

				await run()
				changeOf(await session.command(set(sheet, "typed")))

				expect(steps()).toBe(kept + 1)
				// Typing replaces a block or two at most.
				expect(weight() - before).toBeLessThan(200_000)
			}
		}

		session.close()
	})

	it("still counts what an older step holds once a group that replaced it is undone", async () => {
		const { session, document, sheets, weight } = await openWorkbook()
		const sheet = sheets[0] ?? 0
		const store = document.store(sheet) as SheetStore
		const before = store.blocks.slice()

		changeOf(await session.command(deleteRow(sheet)))

		const held = (): number => before.reduce((sum, block) => sum + (store.blocks.includes(block) ? 0 : block.bytes()), 0)

		for (const action of ["commit", "rollback"] as const) {
			await session.group("begin")

			for (let row = 0; row < ROWS; row += 200)
				changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[row, 0, "x"]]) }))

			changeOf(await session.command(deleteCol(sheet)))
			await session.group(action)

			if (action === "commit") await session.undo()

			changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "y"]]) }))
			expect(held()).toBeGreaterThan(300_000)
			expect(weight()).toBeGreaterThanOrEqual(held())
		}

		session.close()
	})

	it("commits a group whose steps keep more sheet data than the budget, dropping the older steps", async () => {
		const { session, sheets, steps, content } = await openWorkbook(1_200_000)
		const sheet = sheets[0] ?? 0

		changeOf(await session.command(set(sheet, "9")))

		const before = content()

		await session.group("begin")

		for (let k = 0; k < 4; k++) changeOf(await session.command(deleteCol(sheet)))

		expect((await session.group("commit")).ok).toBe(true)
		expect(steps()).toBe(1)
		await session.undo()
		expect(content()).toBe(before)
		session.close()
	})
})
