import { describe, expect, it, vi } from "vitest"
import { SheetGridModel } from "../react/sheet/model"
import { entryText } from "../react/sheet/tiles"
import { buildFixture, openFixture } from "./sheetSessionFixtures"

// Tiles read outside a frame: only those not held are asked of the session, they are cached until the grid evicts them
// (which releases them), and a cell that could not be read never passes for an empty one.

const ROWS = 3000

async function open() {
	let rows = ""

	for (let row = 1; row <= ROWS; row++) rows += `<row r="${String(row)}"><c r="A${String(row)}"><v>${String(row)}</v></c></row>`

	const { session, info } = await openFixture(buildFixture({ sheets: [{ name: "Data", body: `<sheetData>${rows}</sheetData>` }] }))

	return { session, sheet: info.activeSheet, model: new SheetGridModel({ source: session, edit: session, info }) }
}

async function settle(): Promise<void> {
	for (let k = 0; k < 4; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

describe("the grid model's loaded tiles", () => {
	it("asks the session for the tiles not held only, and releases them once the grid evicts them", async () => {
		const { session, sheet, model } = await open()
		const tiles = vi.spyOn(session, "tiles")
		const release = vi.spyOn(session, "release")

		model.need(sheet, [0, 0])
		await settle()
		tiles.mockClear()

		const cell = await model.loadRange(sheet, { startRow: 60, startCol: 0, endRow: 70, endCol: 1 })

		expect(tiles.mock.calls).toEqual([[sheet, Uint32Array.of(1, 0)]])

		const texts = [60, 63, 64, 70].map(row => {
			const found = cell(row, 0)

			return found === null ? null : entryText(found.tile, found.entry)
		})

		expect(texts).toEqual(["61", "64", "65", "71"])
		expect(cell(60, 1)).toBeNull()
		expect(model.tileHeld(sheet, 64, 0)).toBe(true)

		// Held now: nothing is asked again.
		await model.loadRange(sheet, { startRow: 0, startCol: 0, endRow: 100, endCol: 0 })
		expect(tiles).toHaveBeenCalledTimes(1)

		for (let tileRow = 2; tileRow < 40; tileRow++) {
			model.need(sheet, [tileRow, 0])
			await settle()
		}

		const released = release.mock.calls.flatMap(([keys]) => [...keys])

		expect(model.tileHeld(sheet, 64, 0)).toBe(false)
		expect(released).toHaveLength(new Set(released).size)
		// What was read stays readable.
		expect(cell(64, 0)).not.toBeNull()
		session.close()
	})

	it("leaves a tile the grid is fetching to that fetch, so changes made meanwhile are not lost", async () => {
		const { session, sheet, model } = await open()
		const put = vi.spyOn(model.tiles, "put")

		const loading = model.loadRange(sheet, { startRow: 640, startCol: 0, endRow: 640, endCol: 0 })

		model.need(sheet, [10, 0])

		const found = (await loading)(640, 0)

		expect(found === null ? null : entryText(found.tile, found.entry)).toBe("641")
		await settle()
		expect(put.mock.calls.filter(([tile]) => tile.tileRow === 10)).toHaveLength(1)
		session.close()
	})

	it("rejects when the session has no such tiles", async () => {
		const { session, sheet, model } = await open()

		vi.spyOn(session, "tiles").mockResolvedValue({ tiles: [] })
		await expect(model.loadRange(sheet, { startRow: 640, startCol: 0, endRow: 640, endCol: 0 })).rejects.toThrow()
		session.close()
	})
})
