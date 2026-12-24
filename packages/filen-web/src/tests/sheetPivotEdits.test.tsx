// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { SheetCommand, SheetCommandResult, SheetPivotLayout, SheetSessionApi } from "@filen/office/core/sheet"
import { cellSelection, type SheetGridModel, type SheetGridState } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { useSheetPivots } from "@/features/spreadsheet/pivot/useSheetPivots"
import { preview } from "@/locales/en/preview"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// Edits made in the PivotTable Fields pane while earlier ones are still on their way to the session: each builds on the
// one before, and the pane shows what was asked for until the table is read again.

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

const EMPTY: SheetPivotLayout = { rows: [], cols: [], filters: [], values: [], hidden: [] }

function View({ grid }: { grid: SheetGridState }) {
	const { panel } = useSheetPivots({
		grid,
		handle: { session: sessionOf(grid.model) } as Parameters<typeof useSheetPivots>[0]["handle"],
		canEdit: true,
		text: false,
		ods: false
	})

	return panel
}

interface Held {
	readonly command: SheetCommand
	// Lets the command through to the session, or answers it otherwise.
	readonly release: (answer?: "refuse" | "reject") => Promise<void>
}

interface Pane {
	readonly model: SheetGridModel
	readonly session: SheetSessionApi
	readonly held: Held[]
	readonly layout: () => Promise<SheetPivotLayout | undefined>
}

// The pane of an empty table on "Data", its commands held until released.
async function openPane(): Promise<Pane> {
	const model = await openGrid(
		await workbook([
			{
				name: "Data",
				rows: [
					["Region", "Year", "Product", "Sales"],
					["East", 2024, "Tea", 5],
					["West", 2025, "Milk", 7]
				]
			}
		]),
		"xlsx"
	)
	const session = sessionOf(model)
	const sheet = model.getSnapshot().sheet

	await model.command({
		type: "pivot.create",
		sheet,
		range: { startRow: 0, startCol: 0, endRow: 2, endCol: 3 },
		target: { sheet, row: 0, col: 6 },
		layout: EMPTY
	})

	const run = model.command.bind(model)
	const held: Held[] = []

	vi.spyOn(model, "command").mockImplementation(
		command =>
			new Promise<SheetCommandResult>((resolve, reject) => {
				held.push({
					command,
					release: async answer => {
						await act(async () => {
							if (answer === "reject") reject(new Error("closed"))
							else if (answer === "refuse")
								resolve({ ok: false, refusal: { reason: "pivotOverlap" }, state: model.getSnapshot().state })
							else resolve(await run(command))

							await new Promise(done => setTimeout(done, 0))
						})
					}
				})
			})
	)

	act(() => {
		model.select(cellSelection({ row: 0, col: 6 }, []))
	})
	render(<GridHarness model={model}>{grid => <View grid={grid} />}</GridHarness>)
	await screen.findByRole("checkbox", { name: "Region" })

	return {
		model,
		session,
		held,
		layout: async () => {
			const part = model.getSnapshot().layout?.extensions?.pivots?.[0]?.part ?? ""

			return (await session.query("pivot.get", { sheet, part }))?.layout
		}
	}
}

function box(name: string): HTMLInputElement {
	return screen.getByRole("checkbox", { name })
}

function sentLayout(held: Held | undefined): SheetPivotLayout {
	if (held?.command.type !== "pivot.update") throw new Error("no layout sent")

	return held.command.layout
}

describe("pivot field list edits on their way", () => {
	it("builds an edit on the one before it and shows both at once", async () => {
		const { held, layout } = await openPane()

		fireEvent.click(box("Region"))

		expect(box("Region").checked).toBe(true)

		fireEvent.click(box("Product"))

		expect(box("Product").checked).toBe(true)
		expect(held.map(entry => sentLayout(entry).rows)).toEqual([[0], [0, 2]])

		await held[0]?.release()

		// The table read after the first edit holds only that one.
		expect(box("Product").checked).toBe(true)

		fireEvent.click(box("Sales"))

		expect(sentLayout(held[2])).toMatchObject({ rows: [0, 2], values: [{ field: 3, fn: "sum" }] })

		await held[1]?.release()
		await held[2]?.release()
		await waitFor(() => {
			// The read's caption: the pane shows the table again, not what was sent.
			expect(
				within(screen.getByRole("region", { name: preview.previewSheetPivotAreaValues })).getByText("Sum of Sales")
			).toBeDefined()
		})
		expect(await layout()).toMatchObject({ rows: [0, 2], values: [{ field: 3 }] })
	})

	it("builds on an edit in the same batch", async () => {
		const { held } = await openPane()

		act(() => {
			box("Region").click()
			box("Product").click()
		})

		expect(held.map(entry => sentLayout(entry).rows)).toEqual([[0], [0, 2]])
	})

	it("keeps focus on the control used", async () => {
		await openPane()
		box("Region").focus()
		fireEvent.click(box("Region"))

		expect(document.activeElement).toBe(box("Region"))
	})

	it("shows the table as it is after a refusal or a failure", async () => {
		const { held, session } = await openPane()

		fireEvent.click(box("Region"))
		await held[0]?.release("refuse")

		expect(box("Region").checked).toBe(false)

		// Taken, then one refused: what was taken stays, before the table is read again too.
		const query = vi.spyOn(session, "query").mockImplementation(() => new Promise(() => undefined))

		fireEvent.click(box("Year"))
		fireEvent.click(box("Product"))
		await held[1]?.release()
		await held[2]?.release("refuse")

		expect(query).toHaveBeenCalled()
		expect([box("Year").checked, box("Product").checked]).toEqual([true, false])
	})

	it("drops the edit when the command fails", async () => {
		const { held } = await openPane()
		const unhandled = vi.fn()

		process.on("unhandledRejection", unhandled)

		try {
			fireEvent.click(box("Region"))
			await held[0]?.release("reject")
			expect(box("Region").checked).toBe(false)
		} finally {
			process.off("unhandledRejection", unhandled)
		}
	})

	it("drops an undone edit before the table is read again", async () => {
		const { model, session, held } = await openPane()

		vi.spyOn(session, "query").mockImplementation(() => new Promise(() => undefined))
		fireEvent.click(box("Region"))
		await held[0]?.release()

		expect(box("Region").checked).toBe(true)

		await act(async () => {
			await model.undo()
		})

		expect(box("Region").checked).toBe(false)

		fireEvent.click(box("Product"))

		expect(sentLayout(held[1]).rows).toEqual([2])
	})

	it("sends a new source with the edits before it and takes no edit until the fields are read again", async () => {
		const { held, layout } = await openPane()
		const source = screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetPivotSource })

		fireEvent.click(box("Product"))
		source.focus()
		fireEvent.change(source, { target: { value: "Data!$C$1:$D$3" } })
		fireEvent.keyDown(source, { key: "Enter" })

		expect(held[1]?.command).toMatchObject({ type: "pivot.update", layout: { rows: [2] }, source: "Data!$C$1:$D$3" })
		expect([box("Region").disabled, source.disabled, document.activeElement === source]).toEqual([true, false, true])

		// Neither the same source again nor another one meanwhile.
		fireEvent.keyDown(source, { key: "Enter" })
		expect(held).toHaveLength(2)

		await held[0]?.release()
		expect(box("Region").disabled).toBe(true)

		await held[1]?.release()
		await waitFor(() => {
			expect(screen.queryByRole("checkbox", { name: "Region" })).toBeNull()
		})
		expect([box("Product").checked, box("Product").disabled]).toEqual([true, false])

		fireEvent.click(box("Sales"))

		expect(sentLayout(held[2])).toMatchObject({ rows: [0], values: [{ field: 1, fn: "sum" }] })
		expect(await layout()).toMatchObject({ rows: [0] })
	})

	it("takes edits again after a refused source", async () => {
		const { held } = await openPane()
		const source = screen.getByRole("textbox", { name: preview.previewSheetPivotSource })

		fireEvent.change(source, { target: { value: "Nope!A1:B2" } })
		fireEvent.keyDown(source, { key: "Enter" })
		await held[0]?.release("refuse")

		expect(box("Region").disabled).toBe(false)
	})
})
