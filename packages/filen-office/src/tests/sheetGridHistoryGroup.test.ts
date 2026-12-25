import { describe, expect, it } from "vitest"
import { inThreadSheetHost } from "../dom/sheet/host"
import type { SheetCommand, SheetEditApi } from "../core/sheet/protocol"
import { SheetGridModel, type SheetGridShift } from "../react/sheet/model"
import { entryText } from "../react/sheet/tiles"
import { IMMEDIATE, cells } from "./sheetSessionFixtures"

// The grid model's history groups: the session's group opened and closed through the model, the size layer's
// shifts of the group's steps kept as the one step the session keeps.

async function textModel(): Promise<{ model: SheetGridModel; sheet: number; follows: SheetGridShift[]; edit: SheetEditApi }> {
	const host = inThreadSheetHost()
	const opened = await host.open(new TextEncoder().encode("a,b\nc,d\ne,f\n"), { kind: "csv", slicing: IMMEDIATE }, () => undefined)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const model = new SheetGridModel({ source: opened.session, edit: opened.session, info: opened.info })
	const follows: SheetGridShift[] = []

	model.setSizes({ sizes: () => undefined, update: () => undefined, follow: (_sheet, shift) => follows.push(shift) })

	return { model, sheet: opened.info.activeSheet, follows, edit: opened.session }
}

async function shown(model: SheetGridModel, sheet: number, row: number, col: number): Promise<string | null> {
	model.need(sheet, [0, 0, 0, 0])

	for (let k = 0; k < 6; k++) await new Promise(resolve => setTimeout(resolve, 0))

	const found = model.entry(sheet, row, col)

	return found === null ? null : entryText(found.tile, found.entry)
}

describe("sheet grid model history groups", () => {
	it("undoes and redoes a committed group's steps and shifts as one", async () => {
		const { model, sheet, follows } = await textModel()

		expect((await model.group("begin")).ok).toBe(true)
		expect((await model.command({ type: "axis.insert", sheet, axis: "rows", at: 1, count: 1 })).ok).toBe(true)
		expect((await model.command({ type: "cells.set", sheet, cells: cells([[0, 0, "x"]]) })).ok).toBe(true)
		expect((await model.command({ type: "axis.insert", sheet, axis: "cols", at: 0, count: 2 })).ok).toBe(true)
		expect(model.getSnapshot().state.canUndo).toBe(false)

		const committed = await model.group("commit")

		expect(committed.ok && committed.steps).toBe(3)
		expect(model.getSnapshot().state.canUndo).toBe(true)

		follows.length = 0
		await model.undo()

		expect(follows).toEqual([
			{ type: "insert", axis: "cols", at: 0, count: 2, revert: true },
			{ type: "insert", axis: "rows", at: 1, count: 1, revert: true }
		])
		expect(model.getSnapshot().state.canUndo).toBe(false)
		expect(await shown(model, sheet, 0, 0)).toBe("a")

		follows.length = 0
		await model.redo()

		expect(follows).toEqual([
			{ type: "insert", axis: "rows", at: 1, count: 1, revert: false },
			{ type: "insert", axis: "cols", at: 0, count: 2, revert: false }
		])
	})

	it("follows a rolled-back group's shifts back and keeps what could be redone", async () => {
		const { model, sheet, follows } = await textModel()

		await model.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })
		await model.undo()
		await model.group("begin")
		await model.command({ type: "axis.delete", sheet, axis: "rows", at: 2, count: 1 })

		follows.length = 0

		const rolled = await model.group("rollback")

		expect(rolled.ok && rolled.steps).toBe(1)
		expect(follows).toEqual([{ type: "delete", axis: "rows", at: 2, count: 1, revert: true }])
		expect(model.getSnapshot().state).toMatchObject({ canUndo: false, canRedo: true })

		follows.length = 0
		await model.redo()

		expect(follows).toEqual([{ type: "insert", axis: "rows", at: 0, count: 1, revert: false }])
		expect(await shown(model, sheet, 1, 0)).toBe("a")
	})

	it("drops what could be redone when a group's edits reach the session directly", async () => {
		const { model, sheet, follows, edit } = await textModel()

		await model.command({ type: "axis.insert", sheet, axis: "rows", at: 0, count: 1 })
		await model.undo()
		await model.group("begin")

		expect((await edit.command({ type: "cells.set", sheet, cells: cells([[0, 0, "x"]]) })).ok).toBe(true)

		const committed = await model.group("commit")

		expect(committed.ok && committed.steps).toBe(1)
		expect(committed.ok && committed.change.state.canRedo).toBe(false)

		follows.length = 0
		await model.redo()

		expect(follows).toEqual([])
	})

	it("ends a waiting cut when a committed group made steps", async () => {
		const { model, sheet, edit } = await textModel()

		model.setClip({ id: 7, sheet, range: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 }, cut: true })
		await model.group("begin")

		expect((await edit.command({ type: "cells.set", sheet, cells: cells([[1, 0, "x"]]) })).ok).toBe(true)
		expect(model.clipMark()).not.toBeNull()

		const committed = await model.group("commit")

		expect(committed.ok && committed.steps).toBe(1)
		expect(model.clipMark()).toBeNull()
		expect(model.clipId()).toBeUndefined()
	})

	it("keeps the cut border when a committed group made no steps", async () => {
		const { model, sheet } = await textModel()

		model.setClip({ id: 8, sheet, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cut: true })
		await model.group("begin")

		const committed = await model.group("commit")

		expect(committed.ok && committed.steps).toBe(0)
		expect(model.clipId()).toBe(8)
		expect(model.clipMark()).not.toBeNull()
	})

	it("answers a refused group action without touching its steps", async () => {
		const { model } = await textModel()
		const refused = await model.group("commit")

		expect(refused.ok).toBe(false)
		expect(model.getSnapshot().state.canUndo).toBe(false)
	})
})

describe("the size layer's shifts beside the session's steps", () => {
	const INSERT = { type: "insert", axis: "cols", at: 0, count: 1 } as const

	async function inserted() {
		const opened = await textModel()

		await opened.model.command({ sheet: opened.sheet, ...INSERT, type: "axis.insert" })

		return opened
	}

	it("stay in step when undo or redo is asked for with nothing left to take", async () => {
		const undone = await inserted()

		await undone.model.undo()
		await undone.model.undo()
		await undone.model.redo()
		expect(undone.follows.map(shift => shift.revert)).toEqual([false, true, false])

		const redone = await inserted()

		await redone.model.redo()
		await redone.model.undo()
		expect(redone.follows.map(shift => shift.revert)).toEqual([false, true])
	})

	it("stay in step past a text file's view commands, which leave no step", async () => {
		const views = [
			{ type: "view.freeze", rows: 1, cols: 0 },
			{ type: "view.split", x: 100, y: 0 },
			{ type: "view.show", gridLines: false }
		] as const

		for (const view of views) {
			const undone = await inserted()

			expect((await undone.model.command({ ...view, sheet: undone.sheet } as SheetCommand)).ok).toBe(true)
			await undone.model.undo()
			expect([view.type, undone.follows]).toEqual([
				view.type,
				[
					{ ...INSERT, revert: false },
					{ ...INSERT, revert: true }
				]
			])

			const redone = await inserted()

			await redone.model.undo()
			await redone.model.command({ ...view, sheet: redone.sheet } as SheetCommand)
			await redone.model.redo()
			expect([view.type, redone.follows.map(shift => shift.revert)]).toEqual([view.type, [false, true, false]])
		}
	})
})
