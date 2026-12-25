import { describe, expect, it, vi } from "vitest"
import { SHEET_MAX_CELL_TEXT, type SheetRefusal, type SheetSessionApi } from "../core/sheet/protocol"
import { inThreadSheetHost } from "../dom/sheet/host"
import type { SheetEntryCheck, SheetEntryVerdict } from "../react/sheet/layers"
import { SheetGridModel } from "../react/sheet/model"
import { cellSelection, type GridSelection } from "../react/sheet/selection"
import { BASIC, IMMEDIATE, buildFixture, cells, openFixture, savedBytes } from "./sheetSessionFixtures"

// An entry's text shown until the session answers: a later commit of the same cell owns what the cell shows, so an
// earlier commit's answer (dropped, or written) leaves it alone.

describe("entries waiting for their check", () => {
	it("keep showing a later entry of the same cell when an earlier one's check drops it", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const sheet = info.activeSheet
		const answers: ((verdict: "commit" | "discard") => void)[] = []

		model.setEntryHooks([
			(_entry: SheetEntryCheck) =>
				new Promise<"commit" | "discard">(resolve => {
					answers.push(resolve)
				})
		])

		model.startEditing("50", "enter")

		const first = model.commitEditing(null)

		model.startEditing("5", "enter")

		const second = model.commitEditing(null)

		expect(model.pendingText(sheet, 0, 0)).toBe("5")

		answers[0]?.("discard")
		expect(await first).toBe(false)
		// The second entry is still being checked: the cell shows it.
		expect(model.pendingText(sheet, 0, 0)).toBe("5")

		answers[1]?.("commit")
		expect(await second).toBe(true)
		expect(model.pendingText(sheet, 0, 0)).toBeUndefined()
		session.close()
	})
})

interface Checked {
	readonly model: SheetGridModel
	readonly session: SheetSessionApi
	readonly sheet: number
	// The checks still out, in the order the entries were made.
	readonly answers: ((verdict: SheetEntryVerdict) => void)[]
}

// A model whose entries are each checked until answered.
async function checked(fixture = BASIC): Promise<Checked> {
	const { session, info } = await openFixture(buildFixture(fixture))
	const model = new SheetGridModel({ source: session, edit: session, info })
	const answers: ((verdict: SheetEntryVerdict) => void)[] = []

	model.setEntryHooks([() => new Promise<SheetEntryVerdict>(resolve => answers.push(resolve))])

	return { model, session, sheet: info.activeSheet, answers }
}

function enter(model: SheetGridModel, row: number, col: number, text: string): Promise<boolean> {
	model.select(cellSelection({ row, col }, []))
	model.startEditing(text, "enter")

	return model.commitEditing(null)
}

async function settle(): Promise<void> {
	for (let k = 0; k < 6; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

async function inputOf(session: SheetSessionApi, sheet: number, row: number, col: number): Promise<string> {
	return (await session.query("cell", { sheet, row, col })).input
}

describe("what the user does while an entry is checked", () => {
	it("undoes the entry, not the edit before it, and keeps both to redo", async () => {
		const { model, session, sheet, answers } = await checked()
		const first = enter(model, 0, 0, "111")

		answers[0]?.("commit")
		await first

		const second = enter(model, 5, 3, "typo")
		const undone = model.undo()

		answers[1]?.("commit")
		expect(await second).toBe(true)
		expect((await undone).ok).toBe(true)
		expect([await inputOf(session, sheet, 0, 0), await inputOf(session, sheet, 5, 3)]).toEqual(["111", ""])
		expect(model.getSnapshot().state.canRedo).toBe(true)

		await model.redo()
		expect(await inputOf(session, sheet, 5, 3)).toBe("typo")
		session.close()
	})

	it("sends a command, a group and a later entry after it, in the order they were asked for", async () => {
		const { model, session, sheet, answers } = await checked()
		const sent = vi.spyOn(session, "command")
		const grouped = vi.spyOn(session, "group")
		const order = () => sent.mock.calls.map(([command]) => (command.type === "cells.set" ? command.cells.inputs[0] : command.type))
		const first = enter(model, 5, 3, "one")
		const cleared = model.command({
			type: "cells.clear",
			sheet,
			ranges: [{ startRow: 5, startCol: 3, endRow: 5, endCol: 3 }],
			what: "contents"
		})
		const second = enter(model, 6, 3, "two")
		const group = model.group("begin")

		// The later entry's check comes back first: it is still written second.
		answers[1]?.("commit")
		await settle()
		expect(sent).not.toHaveBeenCalled()

		answers[0]?.("commit")
		await Promise.all([first, cleared, second, group])

		expect(order()).toEqual(["one", "cells.clear", "two"])
		expect(grouped.mock.invocationCallOrder[0]).toBeGreaterThan(sent.mock.invocationCallOrder[2] ?? Number.POSITIVE_INFINITY)
		expect(await inputOf(session, sheet, 5, 3)).toBe("")
		session.close()
	})

	it.each(["discard", "edit"] as const)("goes on once the check answers %s", async verdict => {
		const { model, session, sheet, answers } = await checked()

		await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "7"]]) })

		const entry = enter(model, 5, 3, "no")
		const undone = model.undo()

		answers[0]?.(verdict)
		expect(await entry).toBe(false)
		expect((await undone).ok).toBe(true)
		expect(model.entryChecking()).toBe(false)
		session.close()
	})

	it("sends at once with no entry being checked", async () => {
		const { model, session, sheet } = await checked()
		const command = vi.spyOn(session, "command")
		const undo = vi.spyOn(session, "undo")

		const cleared = model.command({ type: "cells.set", sheet, cells: cells([[0, 0, "7"]]) })
		const undone = model.undo()

		expect([command.mock.calls.length, undo.mock.calls.length]).toEqual([1, 1])
		await Promise.all([cleared, undone])
		session.close()
	})

	it("makes a command on the sheets grouped when it was asked for", async () => {
		const { model, session, sheet, answers } = await checked({
			sheets: [
				{ name: "One", body: "<sheetData/>" },
				{ name: "Two", body: "<sheetData/>" }
			]
		})
		const other = model.getSnapshot().sheets[1]?.id ?? -1

		model.setGroup([sheet, other])

		const entry = enter(model, 0, 0, "x")
		const made = model.command({ type: "cells.set", sheet, cells: cells([[1, 0, "both"]]) })

		model.setGroup([])
		answers[0]?.("commit")
		await Promise.all([entry, made])

		expect([await inputOf(session, other, 0, 0), await inputOf(session, other, 1, 0)]).toEqual(["x", "both"])
		session.close()
	})

	it("holds the entry in a save asked for right after it", async () => {
		const { model, session, sheet, answers } = await checked()
		const entry = enter(model, 5, 3, "typed")

		expect(model.entryChecking()).toBe(true)

		const sent = model.entriesSent()

		answers[0]?.("commit")
		expect(await sent).toBe(true)
		expect(model.entryChecking()).toBe(false)

		const reopened = await openFixture(await savedBytes(session))

		expect(await inputOf(reopened.session, sheet, 5, 3)).toBe("typed")
		expect(await entry).toBe(true)
		expect(await model.entriesSent()).toBe(true)

		const dropped = enter(model, 6, 3, "no")
		const asked = model.entriesSent()

		answers[1]?.("discard")
		expect([await dropped, await asked]).toEqual([false, false])
		// The next one is asked about itself only.
		expect(await model.entriesSent()).toBe(true)
		reopened.session.close()
		session.close()
	})
})

describe("edits not answered yet", () => {
	it("count as unsaved from the entry's end to its answer, and no longer than that", async () => {
		const { model, session, answers } = await checked()
		const seen: boolean[] = []

		model.subscribe(() => {
			const { state, editing, unsettled } = model.getSnapshot()

			seen.push(state.dirty || editing !== null || unsettled)
		})

		const entry = enter(model, 5, 3, "typed")

		expect(model.getSnapshot()).toMatchObject({ editing: null, unsettled: true, state: { dirty: false } })
		answers[0]?.("commit")
		await entry
		expect(model.getSnapshot()).toMatchObject({ unsettled: false, state: { dirty: true } })
		// Never clean in between (the selection moved before the entry began).
		expect(seen.slice(seen.indexOf(true)).every(Boolean)).toBe(true)
		session.close()
	})

	it.each(["discard", "edit"] as const)("are over once the check answers %s", async verdict => {
		const { model, session, answers } = await checked()
		const entry = enter(model, 5, 3, "no")

		answers[0]?.(verdict)
		await entry
		expect(model.getSnapshot()).toMatchObject({ unsettled: false, state: { dirty: false } })
		session.close()
	})

	it("cover a command, and end with its refusal or a session that failed", async () => {
		const { model, session, sheet } = await checked()
		const refused = model.command({ type: "cells.set", sheet, cells: cells([[0, 0, "=SUM("]]) })

		expect(model.getSnapshot().unsettled).toBe(true)
		expect((await refused).ok).toBe(false)
		expect(model.getSnapshot().unsettled).toBe(false)

		vi.spyOn(session, "command").mockRejectedValue(new Error("closed"))

		const failed = model.command({ type: "cells.set", sheet, cells: cells([[0, 0, "1"]]) })

		expect(model.getSnapshot().unsettled).toBe(true)
		await expect(failed).rejects.toThrow("closed")
		expect(model.getSnapshot().unsettled).toBe(false)
		session.close()
	})

	it("raise nothing for an entry left as it was", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })

		model.need(info.activeSheet, [0, 0])
		await settle()
		model.startEditing(null, "edit")

		const kept = model.commitEditing(null)

		expect(model.getSnapshot().unsettled).toBe(false)
		expect(await kept).toBe(true)
		session.close()
	})
})

describe("a refused entry", () => {
	function refusals(model: SheetGridModel): SheetRefusal[] {
		const told: SheetRefusal[] = []

		model.setRefusalHandler(refusal => told.push(refusal))

		return told
	}

	it("is open again with its text when the file's encoding cannot hold it, unmarked and told", async () => {
		const bytes = Uint8Array.from([0x63, 0x61, 0x66, 0xe9, 0x2c, 0x62, 0x0a, 0x63, 0x2c, 0x64, 0x0a])
		const opened = await inThreadSheetHost().open(bytes, { kind: "csv", slicing: IMMEDIATE }, () => undefined)

		if (opened.kind !== "opened") throw new Error(opened.kind)

		const model = new SheetGridModel({ source: opened.session, edit: opened.session, info: opened.info })
		const told = refusals(model)

		expect(await enter(model, 1, 0, "a long remark \u2192 done")).toBe(false)
		expect(told).toEqual([{ reason: "encoding" }])
		expect(model.getSnapshot().editing).toMatchObject({
			row: 1,
			col: 0,
			text: "a long remark \u2192 done",
			mode: "edit",
			invalid: false
		})
		opened.session.close()
	})

	it("is open again when it is too long, and only told once the grid is read-only or another entry is open", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const told = refusals(model)
		const long = "x".repeat(SHEET_MAX_CELL_TEXT + 1)

		expect(await enter(model, 5, 0, long)).toBe(false)
		expect(told).toEqual([{ reason: "tooLarge", detail: "text" }])
		expect(model.getSnapshot().editing).toMatchObject({ row: 5, text: long, invalid: false })

		const refused = model.commitEditing(null)

		model.select(cellSelection({ row: 6, col: 0 }, []))
		model.startEditing("other", "enter")
		expect(await refused).toBe(false)
		expect(model.getSnapshot().editing?.text).toBe("other")
		expect(told).toHaveLength(2)

		model.setEditText(long)
		model.setReadOnly(true)
		await model.answered()
		expect(model.getSnapshot().editing).toBeNull()
		expect(told).toHaveLength(3)
		session.close()
	})

	it("stays ended when the sheet's protection refuses it", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const told = refusals(model)

		vi.spyOn(session, "command").mockResolvedValue({
			ok: false,
			refusal: { reason: "protectedSheet" },
			state: model.getSnapshot().state
		})

		expect(await enter(model, 5, 0, "x")).toBe(false)
		expect(model.getSnapshot().editing).toBeNull()
		expect(told).toEqual([{ reason: "protectedSheet" }])
		session.close()
	})
})

describe("an entry made in every selected cell", () => {
	const TWO: GridSelection = {
		active: { row: 11, col: 0 },
		anchor: { row: 10, col: 0 },
		focus: { row: 12, col: 0 },
		ranges: [
			{ startRow: 20, startCol: 2, endRow: 20, endCol: 2 },
			{ startRow: 10, startCol: 0, endRow: 12, endCol: 0 }
		]
	}

	async function filling(): Promise<{ model: SheetGridModel; session: SheetSessionApi; sheet: number; told: string[] }> {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		const told: string[] = []

		model.setRefusalHandler((refusal, command) =>
			told.push(`${typeof command === "string" ? command : command.type}: ${refusal.reason}`)
		)
		model.select(TWO)

		return { model, session, sheet: info.activeSheet, told }
	}

	it("is open again, marked, with the same cells selected when its formula does not read as one", async () => {
		const { model, session, sheet, told } = await filling()

		model.startEditing("=SUM(B1:B3*", "enter")
		expect(await model.fillEditing()).toBe(false)
		expect(model.getSnapshot()).toMatchObject({ selection: TWO, editing: { row: 11, col: 0, text: "=SUM(B1:B3*", invalid: true } })
		expect(told).toEqual([])

		model.setEditText("=A12*2")
		expect(await model.fillEditing()).toBe(true)
		expect(model.getSnapshot().editing).toBeNull()
		expect(await Promise.all([10, 11, 12].map(row => inputOf(session, sheet, row, 0)))).toEqual(["=A11*2", "=A12*2", "=A13*2"])
		expect(await inputOf(session, sheet, 20, 2)).toBe("=C21*2")
		session.close()
	})

	it("tells any other refusal, and a malformed formula's once another entry is open", async () => {
		const { model, session, told } = await filling()
		const refuse = vi.spyOn(session, "command").mockResolvedValue({
			ok: false,
			refusal: { reason: "protectedSheet" },
			state: model.getSnapshot().state
		})

		model.startEditing("x", "enter")
		expect(await model.fillEditing()).toBe(false)
		expect(model.getSnapshot().editing).toBeNull()
		expect(told).toEqual(["fill.entry: protectedSheet"])

		refuse.mockRestore()
		model.startEditing("=SUM(", "enter")

		const refused = model.fillEditing()

		model.startEditing("other", "enter")
		expect(await refused).toBe(false)
		expect(model.getSnapshot().editing?.text).toBe("other")
		expect(told).toEqual(["fill.entry: protectedSheet", "fill.entry: formula"])
		session.close()
	})

	it("is written though another sheet is shown, or the grid turned view-only, while it is checked", async () => {
		for (const leave of [
			(model: SheetGridModel): void => model.setSheet(model.getSnapshot().sheets[1]?.id ?? -1),
			(model: SheetGridModel): void => model.setReadOnly(true)
		]) {
			const { model, session, sheet, told } = await filling()
			let pass: (verdict: SheetEntryVerdict) => void = () => undefined

			model.setEntryHooks([() => new Promise<SheetEntryVerdict>(resolve => (pass = resolve))])
			model.startEditing("5", "enter")

			const filled = model.fillEditing()

			leave(model)
			pass("commit")
			expect(await filled).toBe(true)
			expect(await inputOf(session, sheet, 12, 0)).toBe("5")
			expect(told).toEqual([])
			session.close()
		}
	})

	it("is checked first, what comes after it waiting, and keeps the cells selected when the check reopens it", async () => {
		const { model, session, sheet } = await filling()
		const answers: ((verdict: SheetEntryVerdict) => void)[] = []

		model.setEntryHooks([() => new Promise<SheetEntryVerdict>(resolve => answers.push(resolve))])
		model.startEditing("5", "enter")

		const retried = model.fillEditing()

		answers[0]?.("edit")
		expect(await retried).toBe(false)
		expect(model.getSnapshot()).toMatchObject({ selection: TWO, editing: { text: "5" } })

		const filled = model.fillEditing()
		const undone = model.undo()

		expect(model.getSnapshot().unsettled).toBe(true)
		answers[1]?.("commit")
		expect(await filled).toBe(true)
		await undone
		expect(await inputOf(session, sheet, 11, 0)).toBe("")
		expect(model.getSnapshot().state.canRedo).toBe(true)
		session.close()
	})
})
