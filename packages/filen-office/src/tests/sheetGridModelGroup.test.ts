import { describe, expect, it } from "vitest"
import type { SheetKind, SheetSummary } from "../core/sheet/protocol"
import { SheetGridModel, groupOf, type SheetGridSnapshot } from "../react/sheet/model"
import { BASIC, buildFixture, cells, openFixture } from "./sheetSessionFixtures"

function summary(id: number, kind: SheetKind, state: SheetSummary["state"] = "visible"): SheetSummary {
	return { id, name: `S${String(id)}`, state, kind, ready: true }
}

describe("sheet groups", () => {
	it("hold only visible worksheets: chart, dialog and macro sheets have no cells to edit", () => {
		const sheets = [
			summary(1, "worksheet"),
			summary(2, "chartsheet"),
			summary(3, "worksheet"),
			summary(4, "dialogsheet"),
			summary(5, "macrosheet"),
			summary(6, "worksheet", "hidden")
		]

		expect(groupOf(sheets, [1, 2, 3, 4, 5, 6])).toEqual([1, 3])
		expect(groupOf(sheets, [1, 2])).toEqual([])
	})

	it("count a command's edit in the snapshot its change makes, not one of its own", async () => {
		const { session, info } = await openFixture(buildFixture(BASIC))
		const model = new SheetGridModel({ source: session, edit: session, info })
		let previous = model.getSnapshot()
		// The snapshot fields each update changed, of the updates that counted an edit.
		const counted: (keyof SheetGridSnapshot)[][] = []
		const unsubscribe = model.subscribe(() => {
			const next = model.getSnapshot()
			const changed = (Object.keys(next) as (keyof SheetGridSnapshot)[]).filter(key => next[key] !== previous[key])

			if (changed.includes("edits")) counted.push(changed)

			previous = next
		})

		expect((await model.command({ type: "cells.set", sheet: info.activeSheet, cells: cells([[0, 0, "x"]]) })).ok).toBe(true)
		expect((await model.undo()).ok).toBe(true)
		expect((await model.redo()).ok).toBe(true)
		expect(model.getSnapshot().edits).toBe(3)
		expect(counted).toHaveLength(3)

		for (const changed of counted) expect(changed).toContain("state")

		unsubscribe()
		session.close()
	})
})
