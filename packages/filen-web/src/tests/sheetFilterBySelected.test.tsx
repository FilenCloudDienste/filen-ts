// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import {
	tileColOf,
	tileRowOf,
	type SheetCommand,
	type SheetFilterValues,
	type SheetId,
	type SheetRange,
	type SheetRefusal
} from "@filen/office/core/sheet"
import { SheetGridModel, cellSelection, type SheetGridState } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { useSheetSortFilter } from "@/features/spreadsheet/data/filterExtension"

// "Filter by selected cell" from the grid's menu over a real session: on a cell the sheet's filter does not hold, it
// filters by that cell and never leaves the sheet without its filter.

const toasts = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock("sonner", () => ({ toast: toasts }))

beforeEach(() => {
	toasts.error.mockClear()
})

afterEach(cleanup)

// A list on A1:B4 and, two rows and a column apart, another on D7:E9.
const ROWS = [
	["Fruit", "Colour", null, null, null],
	["pear", "green", null, null, null],
	["fig", "brown", null, null, null],
	["pear", "yellow", null, null, null],
	[null, null, null, null, null],
	[null, null, null, null, null],
	[null, null, null, "City", "Country"],
	[null, null, null, "Rome", "Italy"],
	[null, null, null, "Oslo", "Norway"]
]

const LIST: SheetRange = { startRow: 0, startCol: 0, endRow: 3, endCol: 1 }
const OTHER: SheetRange = { startRow: 6, startCol: 3, endRow: 8, endCol: 4 }

function criteria(...values: string[]) {
	return { kind: "values", values, blank: false, dates: [] } as const
}

async function open() {
	const bytes = await writeXlsx({ sheets: [{ name: "Data", rows: ROWS.map(row => [...row]) }] })
	const result = await inThreadSheetHost().open(bytes, { kind: "xlsx" }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	const { session, info } = result
	const model = new SheetGridModel({ source: session, edit: session, info })
	const sheet = info.activeSheet
	const refused: SheetRefusal[] = []

	model.setRefusalHandler(refusal => refused.push(refusal))

	async function made(command: SheetCommand): Promise<void> {
		expect((await model.command(command)).ok).toBe(true)
	}

	return { session, model, sheet, refused, made }
}

type Opened = Awaited<ReturnType<typeof open>>

// The list filtered to its pears.
async function openFiltered(): Promise<Opened> {
	const opened = await open()
	const { made, sheet } = opened

	await made({ type: "filter.toggle", sheet, range: LIST, active: { row: 0, col: 0 } })
	await made({ type: "filter.column", sheet, row: 0, col: 0, criteria: criteria("pear") })

	return opened
}

function Menu({ model, sheet }: { model: SheetGridModel; sheet: SheetId }) {
	const { layout, selection, state } = model.getSnapshot()
	const extension = useSheetSortFilter({
		grid: { model, sheet, layout, selection, state } as unknown as SheetGridState,
		gridRef: { current: null },
		handle: {} as SheetHandle,
		canEdit: true,
		text: false,
		run: () => undefined
	})

	return (
		<ContextMenu>
			<ContextMenuTrigger>cell</ContextMenuTrigger>
			<ContextMenuContent>{extension.menuItems}</ContextMenuContent>
		</ContextMenu>
	)
}

// Picks "Filter by selected cell's value" on the active cell, and waits until the session has nothing left to do.
async function filterBySelected({ model, sheet, session }: Opened): Promise<void> {
	render(
		<Menu
			model={model}
			sheet={sheet}
		/>
	)
	fireEvent.contextMenu(screen.getByText("cell"))
	fireEvent.click(await screen.findByRole("menuitem", { name: preview.previewSheetFilterMenu }))

	const item = await screen.findByRole("menuitem", { name: preview.previewSheetFilterBySelected })

	await act(async () => {
		fireEvent.click(item)

		for (let k = 0; k < 10; k++) await session.layout(sheet)
	})
}

function select({ model }: Opened, row: number, col: number): void {
	model.select(cellSelection({ row, col }, []))
}

async function ranges({ session, sheet }: Opened): Promise<(readonly [string | null, SheetRange])[]> {
	const layout = await session.layout(sheet)

	return (layout.extensions?.filters?.ranges ?? []).map(found => [found.table, found.range])
}

async function stored({ session, sheet }: Opened, row: number, col: number): Promise<SheetFilterValues["criteria"] | undefined> {
	return (await session.query("filter.values", { sheet, row, col, limit: 100 }))?.criteria
}

// The cell's text is read off its tile.
async function loaded(opened: Opened, text: string): Promise<void> {
	const { row, col } = opened.model.getSnapshot().selection.active

	opened.model.need(opened.sheet, [tileRowOf(row), tileColOf(col)])
	await waitFor(() => {
		expect(opened.model.getSnapshot().active.text).toBe(text)
	})
}

describe("Filter by selected cell's value outside the sheet's filter", () => {
	it("keeps the filter and takes in a row typed directly below its list", async () => {
		const opened = await openFiltered()

		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: { rows: Uint32Array.of(4, 4), cols: Uint16Array.of(0, 1), inputs: ["kiwi", "green"] }
		})
		select(opened, 4, 1)
		await loaded(opened, "green")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, { ...LIST, endRow: 4 }]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
		expect(await stored(opened, 0, 1)).toEqual(criteria("green"))
	})

	const NO_FILTER = { reason: "unsupported", detail: "noFilter" }
	const kiwi = { rows: Uint32Array.of(4), cols: Uint16Array.of(0), inputs: ["kiwi"] }

	it.each([
		["an empty cell far from any data", 20, 7, null],
		["a lone cell", 20, 7, "alone"],
		["the empty row directly below the list", 4, 0, null],
		["the empty row directly below another list", 9, 3, null],
		["the empty column beside the list", 1, 2, null],
		["the header of another list", 6, 3, "City"]
	] as const)("keeps the filter and its criteria for %s", async (_, row, col, input) => {
		const opened = await openFiltered()

		if (input !== null) {
			await opened.made({
				type: "cells.set",
				sheet: opened.sheet,
				cells: { rows: Uint32Array.of(row), cols: Uint16Array.of(col), inputs: [input] }
			})
		}

		select(opened, row, col)
		await loaded(opened, input ?? "")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([NO_FILTER])
		expect(await ranges(opened)).toEqual([[null, LIST]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
	})

	it("takes in an empty cell of a row typed directly below the list", async () => {
		const opened = await openFiltered()

		await opened.made({ type: "cells.set", sheet: opened.sheet, cells: kiwi })
		select(opened, 4, 1)
		await loaded(opened, "")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, { ...LIST, endRow: 4 }]])
		expect(await stored(opened, 0, 1)).toEqual({ kind: "values", values: [], blank: true, dates: [] })
	})

	it.each([
		["a cell below a row", 5, "green", []],
		["a cell below a row, with notes beside the list", 5, "green", [{ row: 1, col: 2, input: "note" }]],
		["the cell", 4, "", []]
	] as const)("keeps the other column's criteria for %s holding only a formula that gives no text", async (_, row, text, notes) => {
		const opened = await openFiltered()
		const cells = [{ row: 4, col: 1, input: '=IF(1=1,"","x")' }, ...(row === 5 ? [{ row, col: 1, input: text }] : []), ...notes]

		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: {
				rows: Uint32Array.from(cells, cell => cell.row),
				cols: Uint16Array.from(cells, cell => cell.col),
				inputs: cells.map(cell => cell.input)
			}
		})
		select(opened, row, 1)
		await loaded(opened, text)
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, { ...LIST, endRow: row }]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
		expect((await stored(opened, 0, 1))?.kind).toBe("values")
	})

	it.each([
		["a cell below a row", 5, "green"],
		["the cell", 4, ""]
	] as const)("keeps the other column's criteria for %s holding only text that shows nothing", async (_, row, text) => {
		const opened = await openFiltered()
		const cells = [
			{ row: 4, col: 1, input: "'" },
			...(row === 5 ? [{ row, col: 1, input: text }] : []),
			{ row: 1, col: 2, input: "note" }
		]

		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: {
				rows: Uint32Array.from(cells, cell => cell.row),
				cols: Uint16Array.from(cells, cell => cell.col),
				inputs: cells.map(cell => cell.input)
			}
		})
		select(opened, row, 1)
		await loaded(opened, text)
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, { ...LIST, endRow: row }]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
	})

	it("reads only the cell's own row of a long list grown below the filter", async () => {
		const opened = await openFiltered()
		const added = Array.from({ length: 1000 }, (_, k) => k + 4)
		const last = 1003

		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: { rows: Uint32Array.from(added), cols: new Uint16Array(added.length), inputs: added.map(() => "kiwi") }
		})
		select(opened, last, 0)
		await loaded(opened, "kiwi")

		const loadRange = vi.spyOn(opened.model, "loadRange")

		await filterBySelected(opened)

		expect(loadRange.mock.calls.map(([, range]) => range)).toEqual([{ ...LIST, startRow: last, endRow: last }])
		expect(await ranges(opened)).toEqual([[null, { ...LIST, endRow: last }]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("kiwi"))
	})

	it("filters the whole data by a cell below a row with nothing in the filter's columns", async () => {
		const opened = await openFiltered()

		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: { rows: Uint32Array.of(4, 5), cols: Uint16Array.of(2, 1), inputs: ["note", "green"] }
		})
		select(opened, 5, 1)
		await loaded(opened, "green")
		await filterBySelected(opened)

		const [found] = await ranges(opened)

		expect(opened.refused).toEqual([])
		expect(found?.[1]).toMatchObject({ startRow: 0, startCol: 0 })
		expect(found?.[1].endRow).toBeGreaterThanOrEqual(5)
		expect(await stored(opened, 0, 1)).toEqual(criteria("green"))
	})

	it("moves the filter to another list by an empty cell in one of its rows", async () => {
		const opened = await openFiltered()

		await opened.made({ type: "cells.clear", sheet: opened.sheet, ranges: [{ ...OTHER, startRow: 8, startCol: 4 }], what: "contents" })
		select(opened, 8, 4)
		await loaded(opened, "")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, OTHER]])
		expect(await stored(opened, 6, 4)).toEqual({ kind: "values", values: [], blank: true, dates: [] })
	})

	it("moves the filter to another list, as one undo step", async () => {
		const opened = await openFiltered()

		select(opened, 8, 3)
		await loaded(opened, "Oslo")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, OTHER]])
		expect(await stored(opened, 6, 3)).toEqual(criteria("Oslo"))

		await opened.model.undo()
		expect(await ranges(opened)).toEqual([[null, LIST]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
	})

	it("keeps the filter when the new one is refused", async () => {
		const opened = await openFiltered()

		// A table in the way of the range picked.
		await opened.made({ type: "table.create", sheet: opened.sheet, range: OTHER, header: true })
		await opened.made({
			type: "cells.set",
			sheet: opened.sheet,
			cells: { rows: Uint32Array.of(5), cols: Uint16Array.of(3), inputs: ["Cities"] }
		})
		opened.model.select({
			active: { row: 5, col: 3 },
			anchor: { row: 4, col: 3 },
			focus: { row: 8, col: 4 },
			ranges: [{ startRow: 4, startCol: 3, endRow: 8, endCol: 4 }]
		})
		await filterBySelected(opened)

		expect(opened.refused).toEqual([{ reason: "structureLocked", detail: "tables" }])
		expect((await ranges(opened)).filter(([table]) => table === null)).toEqual([[null, LIST]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
		// Nothing is left open: the next undo takes the typed cell back.
		expect((await opened.model.undo()).ok).toBe(true)
	})

	it("keeps the filter and says why when several ranges are selected", async () => {
		const opened = await openFiltered()
		const cell = { row: 8, col: 3 }

		opened.model.select({
			active: cell,
			anchor: cell,
			focus: cell,
			ranges: [
				{ startRow: 7, startCol: 3, endRow: 7, endCol: 3 },
				{ startRow: 8, startCol: 3, endRow: 8, endCol: 3 }
			]
		})
		await filterBySelected(opened)

		expect(toasts.error).toHaveBeenCalledWith(preview.previewSheetSortOneRange)
		expect(await ranges(opened)).toEqual([[null, LIST]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
	})

	it("turns a table's buttons on beside the sheet's filter", async () => {
		const opened = await openFiltered()
		const { made, sheet } = opened

		await made({ type: "table.create", sheet, range: OTHER, header: true })
		await made({ type: "table.filter", sheet, row: 6, col: 3, show: false })
		select(opened, 8, 3)
		await loaded(opened, "Oslo")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([
			[null, LIST],
			[expect.any(String), OTHER]
		])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
		expect(await stored(opened, 6, 3)).toEqual(criteria("Oslo"))
	})

	it("filters a merge's own column with its other end active", async () => {
		const opened = await open()
		const { made, model, sheet } = opened
		const merge = { startRow: 2, startCol: 0, endRow: 2, endCol: 1 }

		await made({ type: "filter.toggle", sheet, range: LIST, active: { row: 0, col: 0 } })
		await made({ type: "cells.clear", sheet, ranges: [{ ...merge, startCol: 1 }], what: "contents" })
		// Selected backwards, then merged: the active cell is one the merge covers.
		model.select({ active: { row: 2, col: 1 }, anchor: { row: 2, col: 1 }, focus: { row: 2, col: 0 }, ranges: [merge] })
		await made({ type: "merge.cells", sheet, ranges: [merge], mode: "merge" })
		await loaded(opened, "fig")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await stored(opened, 0, 0)).toEqual(criteria("fig"))
		expect(await stored(opened, 0, 1)).toBeNull()
	})

	it("makes a filter on a sheet without one", async () => {
		const opened = await open()

		select(opened, 1, 0)
		await loaded(opened, "pear")
		await filterBySelected(opened)

		expect(opened.refused).toEqual([])
		expect(await ranges(opened)).toEqual([[null, LIST]])
		expect(await stored(opened, 0, 0)).toEqual(criteria("pear"))
	})
})
