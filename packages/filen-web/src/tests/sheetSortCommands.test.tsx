// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { SheetFileKind, SheetRange } from "@filen/office/core/sheet"
import { cellSelection, type SheetGridModel } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { SortDialog } from "@/features/spreadsheet/data/sortDialog"
import { openCustomSort, quickSort, sortTarget, toggleFilter } from "@/features/spreadsheet/data/sortCommands"
import { useSortFilterOpen } from "@/features/spreadsheet/data/sortFilterState"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"

// Sorting a long list from far down it: the header row stays first though the grid no longer holds its tile, and a
// header that cannot be read sorts nothing.

const ROWS = 3000

const name = (row: number): string => `n${String(ROWS - row).padStart(4, "0")}`

type Row = (string | number | null)[]

// `width` columns, the first of text and the last of numbers, under a header row starting at row `at`.
function list(at = 0, width = 2): Row[] {
	const middle = Array.from({ length: width - 2 }, () => null)
	const rows: Row[] = Array.from({ length: at }, () => [])

	rows.push(["Name", ...middle.map((_, k) => `M${String(k)}`), "Amount"])

	for (let row = 1; row < ROWS; row++) rows.push([name(row), ...middle, row])

	return rows
}

async function settle(): Promise<void> {
	for (let k = 0; k < 4; k++) await new Promise(resolve => setTimeout(resolve, 0))
}

async function open(rows: Row[], kind: SheetFileKind = "xlsx"): Promise<{ model: SheetGridModel; sheet: number }> {
	const bytes =
		kind === "xlsx" ? await workbook([{ name: "Data", rows }]) : new TextEncoder().encode(rows.map(row => row.join(",")).join("\n"))
	const model = await openGrid(bytes, kind)

	return { model, sheet: model.getSnapshot().sheet }
}

// Scrolls the grid from its top to its end, the active cell along with it, until the first tiles are evicted.
async function scrollDown(model: SheetGridModel, sheet: number): Promise<void> {
	model.need(sheet, [0, 0])
	await settle()

	for (let tileRow = 1; tileRow < 46; tileRow++) {
		model.select(cellSelection({ row: tileRow * 64, col: 0 }, []))
		model.need(sheet, [tileRow, 0])
		await settle()
	}

	expect(model.tileHeld(sheet, 0, 0)).toBe(false)
}

async function column(model: SheetGridModel, sheet: number, startRow: number, endRow: number): Promise<string[]> {
	const { text } = await model.session.query("text", { sheet, range: { startRow, endRow, startCol: 0, endCol: 0 }, maxChars: 10_000 })

	return text.trim().split("\n")
}

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("sorting from far down a list", () => {
	it.each(["xlsx", "csv"] as const)("keeps the header row of a list in a %s first", async kind => {
		const { model, sheet } = await open(list(), kind)

		await scrollDown(model, sheet)
		expect(await quickSort(model, false)).toBe(true)
		await settle()
		expect(await column(model, sheet, 0, 2)).toEqual(["Name", name(ROWS - 1), name(ROWS - 2)])
	})

	it("reads a header whose next row lies in the next tile", async () => {
		const { model, sheet } = await open(list(63))

		await scrollDown(model, sheet)
		expect(await sortTarget(model)).toEqual({
			range: { startRow: 63, startCol: 0, endRow: 62 + ROWS, endCol: 1 },
			header: true,
			filtered: false
		})
	})

	it("reads the tiles of a wide header the grid does not hold", async () => {
		// The one column of numbers is past the first tile: only it tells the header from the data.
		const { model, sheet } = await open(list(0, 40))

		model.need(sheet, [0, 0])
		await settle()
		expect(model.tileHeld(sheet, 0, 39)).toBe(false)

		// A range starting at the held tile.
		model.select({
			...cellSelection({ row: 0, col: 0 }, []),
			ranges: [{ startRow: 0, startCol: 0, endRow: ROWS - 1, endCol: 39 }]
		})
		expect((await sortTarget(model))?.header).toBe(true)
	})

	it("tells a header by its look alone", async () => {
		const { model, sheet } = await open([["Name"], ...Array.from({ length: ROWS - 1 }, (_, row) => [name(row + 1)])])

		expect((await sortTarget(model))?.header).toBe(false)

		await model.command({
			type: "format.apply",
			sheet,
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
			patch: { bold: true }
		})
		await scrollDown(model, sheet)
		expect((await sortTarget(model))?.header).toBe(true)
	})

	it("asks the session for no tiles while the grid holds the header", async () => {
		const { model, sheet } = await open(list())

		model.need(sheet, [0, 0])
		await settle()

		const tiles = vi.spyOn(model.session, "tiles")

		expect((await sortTarget(model))?.header).toBe(true)
		expect(tiles).not.toHaveBeenCalled()
	})

	it("sorts by the column it was asked for, though the selection moves while the header is read", async () => {
		const { model, sheet } = await open(list())

		await scrollDown(model, sheet)

		const command = vi.spyOn(model, "command")
		const sorting = quickSort(model, true)

		model.select(cellSelection({ row: 2900, col: 1 }, []))
		await sorting
		expect(command).toHaveBeenCalledWith(expect.objectContaining({ sheet, header: true, keys: [{ index: 0, descending: true }] }))
	})

	it("sorts rows typed below a filter with it from a cell in the filter, not from a selection", async () => {
		const FILTER = { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }
		const filtered = async (): Promise<{ model: SheetGridModel; sheet: number }> => {
			const { model, sheet } = await open([
				["Name", "Amount"],
				["pear", 2],
				["fig", 3],
				["apple", 1]
			])

			await model.intent()
			await model.command({ type: "filter.toggle", sheet, range: FILTER, active: { row: 0, col: 0 } })
			model.select(cellSelection({ row: 1, col: 0 }, []))

			return { model, sheet }
		}
		const inside = await filtered()

		expect(await quickSort(inside.model, false)).toBe(true)
		await settle()
		expect(await column(inside.model, inside.sheet, 0, 3)).toEqual(["Name", "apple", "fig", "pear"])

		const selected = await filtered()

		selected.model.select({ ...cellSelection({ row: 0, col: 0 }, []), ranges: [FILTER] })
		expect(await quickSort(selected.model, false)).toBe(true)
		await settle()
		expect(await column(selected.model, selected.sheet, 0, 3)).toEqual(["Name", "fig", "pear", "apple"])
	})

	it("opens the Sort dialog knowing whether its range is a filter's, and sorts it as one", async () => {
		const { model, sheet } = await open([
			["Name", "Amount"],
			["pear", 2],
			["fig", 3],
			["apple", 1]
		])
		const { result } = renderHook(() => useSortFilterOpen(model))

		await act(async () => {
			await openCustomSort(model)
		})
		expect(result.current).not.toHaveProperty("filtered")

		await model.intent()
		await model.command({
			type: "filter.toggle",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
			active: { row: 0, col: 0 }
		})
		await act(async () => {
			await openCustomSort(model)
		})

		const opened = result.current

		if (opened?.type !== "sort") throw new Error("No Sort dialog")

		expect(opened).toMatchObject({ header: true, filtered: true })

		const run = vi.fn()

		render(
			<SortDialog
				model={model}
				open={opened}
				run={run}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetSortApply }))
		expect(run).toHaveBeenCalledWith(expect.objectContaining({ type: "sort.apply", range: opened.range, filtered: true }))
	})

	it("sorts nothing and opens no dialog when the header cannot be read", async () => {
		const { model, sheet } = await open(list())

		await scrollDown(model, sheet)

		const { result } = renderHook(() => useSortFilterOpen(model))
		const command = vi.spyOn(model, "command")

		vi.spyOn(model.session, "tiles").mockRejectedValue(new Error("worker gone"))
		// Not the answer for a selection of several ranges.
		expect(await quickSort(model, false)).toBe(true)
		expect(await openCustomSort(model)).toBe(true)
		expect(command).not.toHaveBeenCalled()
		expect(result.current).toBeNull()

		// A filter takes the range whatever its first row is.
		expect(await toggleFilter(model)).toBe(true)
		expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: "filter.toggle", sheet }))
	})

	it("names the Sort dialog's columns by a header the grid does not hold", async () => {
		const { model, sheet } = await open(list())

		await scrollDown(model, sheet)

		const range: SheetRange = { startRow: 0, startCol: 0, endRow: ROWS - 1, endCol: 1 }

		render(
			<SortDialog
				model={model}
				open={{ type: "sort", range, header: true, key: 0 }}
				run={vi.fn()}
			/>
		)
		await act(settle)
		expect(screen.getByRole("combobox", { name: preview.previewSheetSortKey }).textContent).toContain("Name")
	})
})
