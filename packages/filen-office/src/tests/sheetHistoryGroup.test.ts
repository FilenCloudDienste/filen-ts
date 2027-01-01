import { describe, expect, it, vi } from "vitest"
import { parseCsvFile } from "../core/sheet/csv/csvView"
import type { SheetCommandResult, SheetDocState, SheetGroupResult } from "../core/sheet/protocol"
import { sheetRegistry } from "../core/sheet/registry"
import { RenderStyleTable, SheetSession, sessionFeature, type SheetSessionDocument } from "../core/sheet/session"
import { TEXT_SHEET, TextSheetDocument, textFeature } from "../core/sheet/text"
import { BASIC, IMMEDIATE, buildFixture, cells, changeOf, firstTile, openFixture, tileTexts, workerPair } from "./sheetSessionFixtures"

// History groups: from "begin", every edit joins one undo step, made at "commit" or undone at "rollback"; undo and redo
// wait for the group to close, and an edit that would take the group past the history budget is refused and undone.

async function open(historyBytes?: number, settle?: SheetSessionDocument["settle"]): Promise<SheetSession<TextSheetDocument>> {
	const bytes = new TextEncoder().encode("a,b\r\n")
	const parsed = parseCsvFile(bytes, false)
	const document = new TextSheetDocument(bytes, parsed.rows, parsed.format, "csv", undefined, parsed.complete)

	if (settle !== undefined) Object.assign(document, { settle })

	const session = new SheetSession(
		document,
		new RenderStyleTable(),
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

function stateOf(result: SheetCommandResult | SheetGroupResult): SheetDocState {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)

	return result.change.state
}

function stepsOf(result: SheetGroupResult): number {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} ${result.refusal.detail ?? ""}`)

	return result.steps
}

function refusal(result: SheetCommandResult | SheetGroupResult): string {
	if (result.ok) throw new Error("expected a refusal")

	return `${result.refusal.reason}:${result.refusal.detail ?? ""}`
}

function edit(session: SheetSession<TextSheetDocument>, col: number, text: string): Promise<SheetCommandResult> {
	return session.command({ type: "cells.set", sheet: TEXT_SHEET, cells: cells([[0, col, text]]) })
}

async function row(session: SheetSession<TextSheetDocument>): Promise<string[]> {
	const texts = tileTexts(await firstTile(session, TEXT_SHEET))

	return [texts.get("0,0") ?? "", texts.get("0,1") ?? "", texts.get("0,2") ?? ""]
}

describe("settling after undone and redone steps", () => {
	it("stores what it calculates for an edit whose own settling failed, and nothing for the others", async () => {
		const settle = vi.fn<NonNullable<SheetSessionDocument["settle"]>>(() => Promise.resolve(null))
		const session = await open(undefined, settle)

		stateOf(await edit(session, 0, "x"))
		settle.mockRejectedValueOnce(new Error("settling failed"))
		await expect(edit(session, 1, "y")).rejects.toThrow("settling failed")
		expect(await row(session)).toEqual(["x", "y", ""])

		for (const step of ["undo", "undo", "redo", "redo"] as const) stateOf(await session[step]())

		// The failed edit undone, the other undone and redone, the failed one redone.
		expect(settle.mock.calls.slice(2).map(([, restored]) => restored)).toEqual([false, true, true, false])
	})
})

describe("sheet history groups", () => {
	it("commits the group's edits as one undo step", async () => {
		const session = await open()

		stateOf(await edit(session, 0, "before"))

		expect(stepsOf(await session.group("begin"))).toBe(0)

		const during = stateOf(await edit(session, 0, "x"))

		expect(during.canUndo).toBe(false)
		expect(during.dirty).toBe(true)

		stateOf(await edit(session, 1, "y"))
		stateOf(await edit(session, 2, "z"))

		const committed = await session.group("commit")

		expect(stepsOf(committed)).toBe(3)
		expect(stateOf(committed).canUndo).toBe(true)
		expect(await row(session)).toEqual(["x", "y", "z"])

		stateOf(await session.undo())
		expect(await row(session)).toEqual(["before", "b", ""])

		stateOf(await session.redo())
		expect(await row(session)).toEqual(["x", "y", "z"])

		// The step before the group is still its own.
		stateOf(await session.undo())
		stateOf(await session.undo())
		expect(await row(session)).toEqual(["a", "b", ""])
	})

	it("rolls the group back, its redo entries and clean state with it", async () => {
		const session = await open()

		stateOf(await edit(session, 0, "one"))
		stateOf(await session.undo())

		const clean = stateOf(await session.group("begin"))

		expect(clean.dirty).toBe(false)

		stateOf(await edit(session, 0, "x"))
		stateOf(await edit(session, 1, "y"))

		const rolled = await session.group("rollback")

		expect(stepsOf(rolled)).toBe(2)
		expect(stateOf(rolled)).toMatchObject({ dirty: false, canUndo: false, canRedo: true })
		expect(await row(session)).toEqual(["a", "b", ""])

		stateOf(await session.redo())
		expect(await row(session)).toEqual(["one", "b", ""])
	})

	it("commits an empty group as nothing", async () => {
		const session = await open()

		stateOf(await edit(session, 0, "one"))
		stateOf(await session.undo())
		stateOf(await session.group("begin"))

		const committed = await session.group("commit")

		expect(stepsOf(committed)).toBe(0)
		expect(stateOf(committed)).toMatchObject({ canUndo: false, canRedo: true, dirty: false })
	})

	it("refuses undo, redo and a second begin while a group is open, and a close while none is", async () => {
		const session = await open()

		expect(refusal(await session.group("commit"))).toBe("unsupported:group")
		expect(refusal(await session.group("rollback"))).toBe("unsupported:group")

		stateOf(await edit(session, 0, "one"))
		stateOf(await session.group("begin"))

		expect(refusal(await session.group("begin"))).toBe("unsupported:group")
		expect(refusal(await session.undo())).toBe("unsupported:group")
		expect(refusal(await session.redo())).toBe("unsupported:group")
		expect(await row(session)).toEqual(["one", "b", ""])

		stateOf(await session.group("commit"))
		stateOf(await session.undo())
		expect(await row(session)).toEqual(["a", "b", ""])
	})

	it("refuses and undoes an edit that would take the group past the history budget", async () => {
		// A one-cell step over 300 characters weighs about 760 bytes (text.ts): two fit 1600, a third does not.
		const session = await open(1600)
		const large = (k: number): string => `${String(k)}${"x".repeat(300)}`

		stateOf(await session.group("begin"))
		stateOf(await edit(session, 0, large(1)))
		stateOf(await edit(session, 1, large(2)))

		expect(refusal(await edit(session, 2, large(3)))).toBe("tooLarge:history")
		expect((await row(session))[2]).toBe("")

		expect(stepsOf(await session.group("rollback"))).toBe(2)
		expect(await row(session)).toEqual(["a", "b", ""])
	})

	it("lets go of older undo steps as an open group grows, the two never weighing more than the budget", async () => {
		// Steps of about 760 bytes each: three fill 2400.
		const session = await open(2400)
		const large = (k: number): string => `${String(k)}${"x".repeat(300)}`
		const weight = (): number => (session as unknown as { readonly history: { readonly weight: number } }).history.weight

		stateOf(await edit(session, 0, large(1)))
		stateOf(await edit(session, 1, large(2)))
		stateOf(await edit(session, 2, large(3)))

		const full = weight()

		expect(full).toBeGreaterThan(1800)

		stateOf(await session.group("begin"))
		stateOf(await edit(session, 3, large(4)))
		// The oldest step gave way to the group.
		expect(weight()).toBeLessThan(full)
		expect(weight()).toBeGreaterThan(full / 2)
		stateOf(await edit(session, 4, large(5)))
		expect(weight()).toBeLessThan(full / 2)
		expect(weight()).toBeGreaterThan(0)

		expect(stepsOf(await session.group("commit"))).toBe(2)
		// The group, then the one step left before it; the older ones are gone.
		expect(stateOf(await session.undo()).canUndo).toBe(true)
		expect(stateOf(await session.undo()).canUndo).toBe(false)
		expect(await row(session)).toEqual([large(1), large(2), ""])
	})

	it("lets go of the redo entries a group set aside once they and the group would weigh more than the budget", async () => {
		// Steps of about 760 bytes each: three fill 2400.
		const session = await open(2400)
		const large = (k: number): string => `${String(k)}${"x".repeat(300)}`
		const held = (): { readonly weight: number; readonly group: { readonly bytes: number; readonly redoBytes: number } | null } =>
			(session as unknown as { readonly history: ReturnType<typeof held> }).history
		const weighed = (): number => {
			const history = held()

			return history.weight + (history.group?.bytes ?? 0) + (history.group?.redoBytes ?? 0)
		}

		stateOf(await edit(session, 0, large(1)))
		stateOf(await edit(session, 1, large(2)))
		stateOf(await edit(session, 2, large(3)))
		stateOf(await session.undo())
		stateOf(await session.undo())
		stateOf(await session.undo())

		stateOf(await session.group("begin"))
		stateOf(await edit(session, 0, large(4)))
		// The three set aside and the group's first step outweigh the budget: the set-aside entries go.
		expect(weighed()).toBeLessThanOrEqual(2400)
		stateOf(await edit(session, 1, large(5)))
		stateOf(await edit(session, 2, large(6)))
		expect(weighed()).toBeLessThanOrEqual(2400)

		// Rolled back, nothing is left to redo.
		expect(stateOf(await session.group("rollback"))).toMatchObject({ canUndo: false, canRedo: false })
		expect(await row(session)).toEqual(["a", "b", ""])
	})

	it("keeps the redo entries a group set aside while they fit beside it, bringing them back on a rollback", async () => {
		const session = await open(2400)
		const large = (k: number): string => `${String(k)}${"x".repeat(300)}`

		stateOf(await edit(session, 0, large(1)))
		stateOf(await session.undo())
		stateOf(await session.group("begin"))
		stateOf(await edit(session, 1, large(2)))
		stateOf(await session.group("rollback"))

		expect(stateOf(await session.redo())).toMatchObject({ canRedo: false })
		expect(await row(session)).toEqual([large(1), "b", ""])
	})

	it("refuses and puts back a sheets.group edit that would take the group past the history budget", async () => {
		const session = await open(1600)
		const large = (k: number): string => `${String(k)}${"x".repeat(300)}`

		stateOf(await session.group("begin"))
		stateOf(await edit(session, 0, large(1)))
		stateOf(await edit(session, 1, large(2)))

		const grouped = await session.command({
			type: "sheets.group",
			sheets: [TEXT_SHEET],
			command: { type: "cells.set", sheet: TEXT_SHEET, cells: cells([[0, 2, large(3)]]) }
		})

		expect(refusal(grouped)).toBe("tooLarge:history")
		expect((await row(session))[2]).toBe("")

		expect(stepsOf(await session.group("rollback"))).toBe(2)
		expect(await row(session)).toEqual(["a", "b", ""])
	})

	it("groups an xlsx session's edits, sheets.group included, through a worker", async () => {
		const pair = workerPair()

		try {
			const result = await pair.host.open(buildFixture(BASIC), { kind: "xlsx" }, () => undefined)

			if (result.kind !== "opened") throw new Error(result.kind)

			const { session, info } = result
			const one = info.sheets[0]?.id ?? 0
			const two = info.sheets[1]?.id ?? 1

			stateOf(await session.group("begin"))
			changeOf(await session.command({ type: "cells.set", sheet: one, cells: cells([[4, 0, "5"]]) }))
			changeOf(
				await session.command({
					type: "sheets.group",
					sheets: [one, two],
					command: { type: "cells.set", sheet: one, cells: cells([[5, 0, "g"]]) }
				})
			)
			expect(stepsOf(await session.group("commit"))).toBe(2)

			const after = tileTexts(await firstTile(session, two))

			expect(after.get("5,0")).toBe("g")

			stateOf(await session.undo())

			expect(tileTexts(await firstTile(session, one)).get("4,0") ?? "").toBe("")
			expect(tileTexts(await firstTile(session, two)).get("5,0") ?? "").toBe("")
			expect(stateOf(await session.redo()).canUndo).toBe(true)
			session.close()
		} finally {
			pair.close()
		}
	})

	it("keeps a session's groups apart from an open fixture's edits", async () => {
		const { session, info } = await openFixture(BASIC)
		const sheet = info.sheets[0]?.id ?? 0

		stateOf(await session.group("begin"))
		changeOf(await session.command({ type: "cells.set", sheet, cells: cells([[0, 0, "7"]]) }))

		const rolled = await session.group("rollback")

		expect(stepsOf(rolled)).toBe(1)
		expect(stateOf(rolled).dirty).toBe(false)
		expect(tileTexts(await firstTile(session, sheet)).get("0,2")).toBe("6")
	})
})
