import { describe, expect, it } from "vitest"
import { SheetGridModel, nextShown } from "../react/sheet/model"
import { buildFixture, openFixture } from "./sheetSessionFixtures"

// Which sheet the grid shows once the one on screen is gone or hidden by a change that names no selection: an undo, a
// redo.

async function opened(count = 4): Promise<{ model: SheetGridModel; ids: number[]; close: () => void }> {
	const { session, info } = await openFixture(
		buildFixture({ sheets: Array.from({ length: count }, (_, k) => ({ name: `S${String(k + 1)}`, body: "<sheetData/>" })) })
	)

	return {
		model: new SheetGridModel({ source: session, edit: session, info }),
		ids: info.sheets.map(sheet => sheet.id),
		close: () => {
			session.close()
		}
	}
}

async function settle(): Promise<void> {
	for (let k = 0; k < 6; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

describe("the sheet shown", () => {
	it("is the next one once showing it again is undone", async () => {
		const { model, ids, close } = await opened()
		const second = ids[1] ?? -1

		await model.command({ type: "sheet.state", sheet: second, state: "hidden" })
		expect(model.getSnapshot().sheet).toBe(ids[0])
		await model.command({ type: "sheet.state", sheet: second, state: "visible" })
		model.setSheet(second)
		await settle()

		await model.undo()
		await settle()
		expect(model.getSnapshot()).toMatchObject({ sheet: ids[2], layout: expect.any(Object) })
		close()
	})

	it("is the one before when the last is hidden again by a redo", async () => {
		const { model, ids, close } = await opened()
		const last = ids[3] ?? -1

		await model.command({ type: "sheet.state", sheet: last, state: "hidden" })
		await model.undo()
		model.setSheet(last)
		await settle()

		await model.redo()
		expect(model.getSnapshot().sheet).toBe(ids[2])
		close()
	})

	it("is the one beside an added sheet once adding it is undone", async () => {
		const { model, ids, close } = await opened()

		await model.command({ type: "sheet.add", name: "Added", index: 4 })
		model.setSheet(model.getSnapshot().sheets[4]?.id ?? -1)
		await settle()

		await model.undo()
		expect(model.getSnapshot().sheet).toBe(ids[3])
		close()
	})

	it("stays a hidden one opened on purpose when other sheets change", async () => {
		const { model, ids, close } = await opened()
		const second = ids[1] ?? -1

		await model.command({ type: "sheet.state", sheet: second, state: "hidden" })
		model.setSheet(second)
		await settle()
		await model.command({ type: "sheet.rename", sheet: ids[3] ?? -1, name: "Renamed" })
		expect(model.getSnapshot().sheet).toBe(second)
		close()
	})
})

describe("nextShown", () => {
	const sheet = (id: number, state: "visible" | "hidden" = "visible") => ({
		id,
		name: String(id),
		kind: "worksheet" as const,
		state,
		ready: true
	})

	it("takes the next visible sheet, else the one before, else none", () => {
		const sheets = [sheet(1), sheet(2), sheet(3, "hidden"), sheet(4)]

		expect([1, 2, 4].map(id => nextShown(sheets, id))).toEqual([2, 4, 2])
		expect(nextShown([sheet(1), sheet(2, "hidden")], 1)).toBeNull()
		// Judged by the sheets left, from where the sheet was.
		expect(nextShown(sheets, 2, [sheet(1), sheet(3)])).toBe(3)
	})
})
