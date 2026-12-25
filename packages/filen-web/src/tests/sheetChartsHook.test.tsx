// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, useState, type RefObject } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import "@/lib/i18n"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import type { SheetOpened } from "@filen/office/core/sheet"
import { createSheetGrid, useSheetGrid, type SheetGridHandle, type SheetGridModel } from "@filen/office/react/sheet"
import { requestChart } from "@/features/spreadsheet/charts/chartRequests"
import { useSheetCharts } from "@/features/spreadsheet/charts/useSheetCharts"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { selectedObjectKey } from "@/features/spreadsheet/objects/objectSelection"

// The charts feature in the sheet view over a real session on this thread: the Insert menu's request inserts a chart of
// the selected cells, selects it and opens its editor, and an edit made there reaches the chart and comes back into
// the panel; undoing the insert closes the editor.

// A chartsheet's chart is drawn once its area has a size.
vi.mock("@/lib/useElementSize", () => ({ useElementSize: () => ({ width: 800, height: 600 }) }))

afterEach(() => {
	cleanup()
})

async function opened(): Promise<SheetOpened> {
	const bytes = await writeXlsx({
		sheets: [
			{
				name: "Data",
				rows: [
					["Fruit", "Sold", "Kept"],
					["Apple", 3, 1],
					["Pear", 5, 2],
					["Plum", 7, 4]
				]
			},
			{ name: "Notes", rows: [["Text"]] }
		]
	})
	const result = await inThreadSheetHost().open(bytes, { kind: "xlsx" }, () => undefined)

	if (result.kind !== "opened") throw new Error(result.kind)

	await result.session.intent()

	return result
}

// `chartsheet`: the sheets are shown as chartsheets.
function Harness({
	open,
	onModel,
	chartsheet = false
}: {
	open: SheetOpened
	onModel: (model: SheetGridModel) => void
	chartsheet?: boolean
}) {
	const [model] = useState(() => {
		const created = createSheetGrid(open)

		onModel(created)

		return created
	})
	const grid = useSheetGrid(model)
	// The grid's handle: focusing it focuses the stand-in grid below.
	const [gridRef] = useState<RefObject<SheetGridHandle | null>>(() => ({
		current: {
			focus: () => {
				document.getElementById("grid")?.focus()
			}
		} as unknown as SheetGridHandle
	}))

	const charts = useSheetCharts({
		grid: chartsheet ? { ...grid, sheets: grid.sheets.map(sheet => ({ ...sheet, kind: "chartsheet" as const })) } : grid,
		gridRef,
		handle: { ...open, events: undefined } as unknown as SheetHandle,
		canEdit: true,
		text: false
	})

	return (
		<div>
			<div
				id="grid"
				tabIndex={0}
			/>
			{charts.extension.overlay}
			{charts.panel}
		</div>
	)
}

describe("charts in the sheet view", () => {
	it("inserts a chart of the selection, opens its editor, edits it and closes when the insert is undone", async () => {
		const open = await opened()
		let model: SheetGridModel | null = null

		render(
			<Harness
				open={open}
				onModel={created => {
					model = created
				}}
			/>
		)

		const grid = model as unknown as SheetGridModel
		const sheet = open.info.activeSheet

		act(() => {
			grid.select({
				active: { row: 0, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: 3, col: 2 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 2 }]
			})
			requestChart(grid, "line")
		})

		const panel = await screen.findByRole("complementary", { name: "Chart" })

		await waitFor(() => {
			expect(screen.getAllByLabelText<HTMLInputElement>("Values").map(field => field.value)).toEqual([
				"Data!$B$2:$B$4",
				"Data!$C$2:$C$4"
			])
		})
		expect(selectedObjectKey(grid)).toEqual({ sheet, key: 0 })
		expect(panel.textContent).toContain("Line")

		const legend = grid.layout(sheet)?.extensions?.drawings?.objects[0]?.chartPart

		expect(legend).toBe("xl/charts/chart1.xml")

		const title = await screen.findByRole("switch", { name: "Show chart title" })

		fireEvent.click(title)
		await waitFor(() => {
			expect(screen.getByLabelText("Chart title")).toBeTruthy()
		})

		const field = screen.getByLabelText("Chart title")

		fireEvent.change(field, { target: { value: "Fruit" } })
		fireEvent.keyDown(field, { key: "Enter" })
		await waitFor(async () => {
			const got = await open.session.query("chart.get", { sheet, part: "xl/charts/chart1.xml" })

			expect(got?.info.title).toBe("Fruit")
		})

		// Three steps: the insert, the title shown, its text. Undone, the chart and its editor are gone.
		await act(async () => {
			await grid.undo()
			await grid.undo()
			await grid.undo()
		})
		await waitFor(() => {
			expect(screen.queryByRole("complementary", { name: "Chart" })).toBeNull()
		})
		open.session.close()
	})

	it("charts whole columns, rows and the whole sheet beside the sheet's cells", async () => {
		const last = { row: 1_048_575, col: 16_383 }

		for (const [focus, col] of [
			[{ row: last.row, col: 2 }, 4],
			[{ row: 3, col: last.col }, 4],
			[last, 4]
		] as const) {
			const open = await opened()
			let model: SheetGridModel | null = null

			render(
				<Harness
					open={open}
					onModel={created => {
						model = created
					}}
				/>
			)

			const grid = model as unknown as SheetGridModel

			act(() => {
				grid.select({
					active: { row: 0, col: 0 },
					anchor: { row: 0, col: 0 },
					focus,
					ranges: [{ startRow: 0, startCol: 0, endRow: focus.row, endCol: focus.col }]
				})
				requestChart(grid, "column")
			})
			await waitFor(() => {
				expect(screen.getAllByLabelText<HTMLInputElement>("Values").map(field => field.value)).toEqual([
					"Data!$B$2:$B$4",
					"Data!$C$2:$C$4"
				])
			})
			expect(grid.layout(open.info.activeSheet)?.extensions?.drawings?.objects[0]?.anchor).toMatchObject({ from: { row: 0, col } })
			cleanup()
			open.session.close()
		}
	})

	it("returns focus to the grid when the editor closes", async () => {
		const open = await opened()
		let model: SheetGridModel | null = null

		render(
			<Harness
				open={open}
				onModel={created => {
					model = created
				}}
			/>
		)

		const grid = model as unknown as SheetGridModel

		act(() => {
			grid.select({
				active: { row: 0, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: 3, col: 2 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 2 }]
			})
			requestChart(grid, "column")
		})

		const heading = await screen.findByRole("heading", { name: "Chart" })

		expect(document.activeElement).toBe(heading)
		fireEvent.click(screen.getByRole("button", { name: "Close chart editor" }))
		await waitFor(() => {
			expect(document.activeElement?.id).toBe("grid")
		})
		open.session.close()
	})

	// The harness with a chart of the first sheet inserted, its editor open and the focus back in the grid.
	async function editing(): Promise<{ open: SheetOpened; grid: SheetGridModel; sheet: number }> {
		const open = await opened()
		let model: SheetGridModel | null = null

		render(
			<Harness
				open={open}
				onModel={created => {
					model = created
				}}
			/>
		)

		const grid = model as unknown as SheetGridModel

		act(() => {
			grid.select({
				active: { row: 0, col: 0 },
				anchor: { row: 0, col: 0 },
				focus: { row: 3, col: 2 },
				ranges: [{ startRow: 0, startCol: 0, endRow: 3, endCol: 2 }]
			})
			requestChart(grid, "column")
		})
		await screen.findByLabelText("Colors")
		act(() => {
			document.getElementById("grid")?.focus()
		})

		return { open, grid, sheet: open.info.activeSheet }
	}

	function editor(): HTMLElement | null {
		return screen.queryByRole("complementary", { name: "Chart" })
	}

	it("stays closed when the sheet's only chart comes back", async () => {
		const { open, grid, sheet } = await editing()

		await act(async () => {
			await grid.undo()
		})
		expect(grid.layout(sheet)?.extensions?.drawings).toBeUndefined()
		expect(editor()).toBeNull()
		await act(async () => {
			await grid.redo()
		})
		expect(grid.layout(sheet)?.extensions?.drawings?.objects.length).toBe(1)
		expect(editor()).toBeNull()
		expect(document.activeElement?.id).toBe("grid")
		open.session.close()
	})

	it("closes for a sheet without drawings, reads its chart no more, and stays closed on the way back", async () => {
		const { open, grid, sheet } = await editing()
		const other = open.info.sheets[1]?.id ?? -1
		const query = vi.spyOn(open.session, "query")

		await act(async () => {
			await grid.showSheet(other)
		})
		await waitFor(() => {
			expect(editor()).toBeNull()
		})
		await act(async () => {
			await grid.command({
				type: "cells.set",
				sheet: other,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["x"] }
			})
		})
		expect(query.mock.calls.filter(([name]) => name === "chart.get")).toEqual([])
		await act(async () => {
			await grid.showSheet(sheet)
		})
		expect(grid.getSnapshot().sheet).toBe(sheet)
		expect(editor()).toBeNull()
		expect(document.activeElement?.id).toBe("grid")
		open.session.close()
	})

	it("shows a refused bound's old value, and applies the same text once it can", async () => {
		const { open, grid } = await editing()
		const field = (name: string): HTMLInputElement => screen.getByLabelText<HTMLInputElement>(name)
		const enter = (name: string, text: string): void => {
			fireEvent.change(field(name), { target: { value: text } })
			fireEvent.keyDown(field(name), { key: "Enter" })
		}
		const refusals: string[] = []

		grid.setRefusalHandler(refusal => {
			refusals.push(refusal.reason)
		})
		enter("Maximum", "100")
		await waitFor(async () => {
			const got = await open.session.query("chart.get", { sheet: open.info.activeSheet, part: "xl/charts/chart1.xml" })

			expect(got?.info.axes.some(axis => axis.max === 100)).toBe(true)
		})
		enter("Minimum", "200")
		await waitFor(() => {
			expect(field("Minimum").value).toBe("")
		})
		expect(refusals).toEqual(["chartValue"])
		enter("Maximum", "300")
		enter("Minimum", "200")
		await waitFor(async () => {
			const got = await open.session.query("chart.get", { sheet: open.info.activeSheet, part: "xl/charts/chart1.xml" })

			expect(got?.info.axes.some(axis => axis.min === 200 && axis.max === 300)).toBe(true)
		})
		open.session.close()
	})

	it("restores a field whose edit failed", async () => {
		const { open, grid } = await editing()
		const maximum = screen.getByLabelText<HTMLInputElement>("Maximum")

		vi.spyOn(grid, "command").mockRejectedValueOnce(new Error("worker gone"))
		fireEvent.change(maximum, { target: { value: "100" } })
		fireEvent.keyDown(maximum, { key: "Enter" })
		await waitFor(() => {
			expect(maximum.value).toBe("")
		})
		open.session.close()
	})

	it("edits a chartsheet's chart, with no selection to add a series from", async () => {
		const open = await opened()
		const sheet = open.info.activeSheet
		const inserted = await open.session.command({
			type: "chart.insert",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 3, endCol: 2 },
			chart: "column",
			placement: { from: { row: 0, col: 4, rowOff: 0, colOff: 0 } }
		})

		expect(inserted.ok).toBe(true)

		const query = open.session.query.bind(open.session)

		vi.spyOn(open.session, "query").mockImplementation(((name: "chart.get", request: never) =>
			(name as string) === "chart.sheet"
				? Promise.resolve({ part: "xl/charts/chart1.xml", width: 5_486_400, height: 3_657_600 })
				: query(name, request)) as typeof open.session.query)
		render(
			<Harness
				open={open}
				onModel={() => undefined}
				chartsheet
			/>
		)
		fireEvent.doubleClick(await screen.findByRole("button", { name: "Edit chart…" }))
		await screen.findByLabelText("Colors")
		expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add series from selection" }).disabled).toBe(true)
		open.session.close()
	})
})
