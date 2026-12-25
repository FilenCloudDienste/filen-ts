// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { SheetGridModel } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { common } from "@/locales/en/common"
import { preview } from "@/locales/en/preview"
import { useSheetWhatIf } from "@/features/spreadsheet/data/whatIfExtension"
import type { SheetBodyExtension } from "@/features/spreadsheet/components/sheetExtension"
import type { WhatIfAction } from "@/features/spreadsheet/data/whatIf.logic"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError, info: vi.fn(), success: vi.fn() } }))

// What-If Analysis over a real session: Goal Seek's answer and whatever the grid adds to it (a fitted row height) are
// one history group, taken back by Cancel and one undo step on OK; a refused scenario leaves its form as it was typed.

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

function View({ model, onExtension }: { model: SheetGridModel; onExtension: (extension: SheetBodyExtension) => void }) {
	return (
		<GridHarness model={model}>
			{grid => (
				<WhatIf
					grid={grid}
					onExtension={onExtension}
				/>
			)}
		</GridHarness>
	)
}

function WhatIf({
	grid,
	onExtension
}: {
	grid: Parameters<typeof useSheetWhatIf>[0]["grid"]
	onExtension: (extension: SheetBodyExtension) => void
}) {
	const extension = useSheetWhatIf({ grid, kind: "xlsx", canEdit: true, text: false })

	onExtension(extension)

	return extension.dialogs
}

// B1 = 5, B2 = B1*2.
async function open() {
	const model = await openGrid(await workbook([{ name: "One", rows: [["Rate", 5], ["Twice"]] }]), "xlsx")
	const sheet = model.getSnapshot().sheet
	let extension: SheetBodyExtension | null = null

	await model.command({ type: "cells.set", sheet, cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(1), inputs: ["=B1*2"] } }, false)

	const group = vi.spyOn(model, "group")
	const command = vi.spyOn(model, "command")
	const view = render(
		<View
			model={model}
			onExtension={next => {
				extension = next
			}}
		/>
	)

	return {
		model,
		sheet,
		group,
		command,
		view,
		start: (action: WhatIfAction) => {
			act(() => {
				extension?.ribbon?.whatIf?.run(action)
			})
		},
		input: async (row: number, col: number) => (await model.session.query("cell", { sheet, row, col })).input
	}
}

type Opened = Awaited<ReturnType<typeof open>>

function type(label: string, value: string): void {
	fireEvent.change(screen.getByLabelText(label), { target: { value } })
}

function press(name: string): void {
	fireEvent.click(screen.getByRole("button", { name }))
}

function submitGoalSeek({ start }: Opened): void {
	start("goalSeek")
	type(preview.previewSheetGoalSeekSetCell, "B2")
	type(preview.previewSheetGoalSeekToValue, "84")
	type(preview.previewSheetGoalSeekByChanging, "B1")
	press(preview.previewSheetGoalSeekApply)
}

async function sought(opened: Opened): Promise<void> {
	submitGoalSeek(opened)
	await screen.findByText(preview.previewSheetGoalSeekStatusTitle)
}

// As the grid's row fitter does after an edit beside wrapped text: a command, and an undo step, of its own.
async function fitRow({ model, sheet }: Opened): Promise<void> {
	await act(async () => {
		const fitted = await model.command(
			{ type: "axis.fit", sheet, rows: Uint32Array.of(0), heights: Float32Array.of(57), tiles: Uint32Array.of(0, 0) },
			false
		)

		expect(fitted.ok).toBe(true)
	})
}

function actions({ group }: Opened): string[] {
	return group.mock.calls.map(([action]) => action)
}

describe("Goal Seek's status", () => {
	it.each(["cancel", "escape"])("takes the value back on %s, though the row was fitted after it", async how => {
		const opened = await open()

		await sought(opened)
		expect(Number(await opened.input(0, 1))).toBeCloseTo(42, 3)
		await fitRow(opened)

		if (how === "cancel") {
			press(common.cancel)
		} else {
			fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" })
		}

		await waitFor(async () => {
			expect(await opened.input(0, 1)).toBe("5")
		})
		expect(actions(opened)).toEqual(["begin", "rollback"])
	})

	it("keeps the value on OK as one undo step", async () => {
		const opened = await open()

		await sought(opened)
		await fitRow(opened)
		press(preview.previewSheetGoalSeekKeep)
		await waitFor(() => {
			expect(opened.model.getSnapshot().state.canUndo).toBe(true)
		})
		expect(Number(await opened.input(0, 1))).toBeCloseTo(42, 3)
		expect(actions(opened)).toEqual(["begin", "commit"])
		await act(async () => {
			await opened.model.undo()
		})
		expect(await opened.input(0, 1)).toBe("5")
	})

	it("takes the value back when the workbook goes away under it", async () => {
		const opened = await open()

		await sought(opened)
		opened.view.unmount()
		await waitFor(async () => {
			expect(await opened.input(0, 1)).toBe("5")
		})
		expect(actions(opened)).toEqual(["begin", "rollback"])
	})

	it("writes nothing once the workbook went away during the search", async () => {
		const opened = await open()

		submitGoalSeek(opened)
		opened.view.unmount()
		await new Promise(resolve => setTimeout(resolve, 20))
		expect(opened.group).not.toHaveBeenCalled()
		expect(await opened.input(0, 1)).toBe("5")
	})

	it("closes the group at once when the write is refused or fails", async () => {
		for (const outcome of ["refused", "failed"] as const) {
			const opened = await open()

			opened.command.mockImplementationOnce(() =>
				outcome === "failed"
					? Promise.reject(new Error("worker gone"))
					: Promise.resolve({ ok: false, refusal: { reason: "protectedSheet" }, state: opened.model.getSnapshot().state })
			)
			submitGoalSeek(opened)
			await waitFor(() => {
				expect(actions(opened)).toEqual(["begin", "rollback"])
			})

			if (outcome === "refused") {
				await screen.findByText(preview.previewSheetGoalSeekStatusTitle)
				press(common.cancel)
			}

			await waitFor(() => {
				expect(screen.queryByRole("dialog")).toBeNull()
			})
			expect(actions(opened)).toEqual(["begin", "rollback"])
			cleanup()
		}
	})

	it("writes nothing inside a group it did not open, and leaves that one open", async () => {
		const opened = await open()

		await opened.model.group("begin")
		opened.group.mockClear()
		await sought(opened)
		press(common.cancel)
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(opened.command).not.toHaveBeenCalled()
		expect(actions(opened)).toEqual(["begin"])
		expect(toastError).toHaveBeenCalledTimes(1)
		expect((await opened.model.group("commit")).ok).toBe(true)
	})

	it("writes nothing in a view that may not be edited", async () => {
		const opened = await open()

		act(() => {
			opened.model.setReadOnly(true)
		})
		await sought(opened)
		expect(opened.group).not.toHaveBeenCalled()
		expect(opened.command).not.toHaveBeenCalled()
		expect(await opened.input(0, 1)).toBe("5")
	})
})

describe("a scenario's form", () => {
	async function add(name: string, cells: string): Promise<void> {
		fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetScenarioAdd }))
		type(preview.previewSheetScenarioName, name)
		type(preview.previewSheetScenarioChangingCells, cells)
	}

	async function next(): Promise<void> {
		press(preview.previewSheetScenarioNext)
		await screen.findByText(preview.previewSheetScenarioValuesTitle)
	}

	const value = (label: string): string => screen.getByLabelText<HTMLInputElement>(label).value

	it("goes back to its first step on a refused cell, and keeps what was typed", async () => {
		const opened = await open()

		opened.start("scenarios")
		await add("Best case", "B1,B2")
		type(preview.previewSheetScenarioComment, "Why")
		await next()
		type("B1", "7")
		press(preview.previewSheetScenarioSave)
		await screen.findByText(preview.previewSheetScenarioAddTitle)
		expect(toastError).toHaveBeenCalledWith(preview.previewSheetScenarioFormula, expect.anything())
		expect(value(preview.previewSheetScenarioName)).toBe("Best case")
		expect(value(preview.previewSheetScenarioComment)).toBe("Why")
		expect(value(preview.previewSheetScenarioChangingCells)).toBe("B1,B2")

		// The values typed are kept for the cells that stay; a cell added starts from what it holds.
		type(preview.previewSheetScenarioChangingCells, "A1,B1")
		await next()
		expect(value("A1")).toBe("Rate")
		expect(value("B1")).toBe("7")
		press(preview.previewSheetScenarioSave)
		await screen.findByRole("option", { name: "Best case" })

		const state = await opened.model.session.query("scenario.list", { sheet: opened.sheet })

		expect("refused" in state ? null : state.scenarios[0]?.cells.map(cell => cell.value)).toEqual(["Rate", "7"])
	})

	it("shows and keeps the line breaks of a comment", async () => {
		const opened = await open()

		await opened.model.command({
			type: "scenario.set",
			sheet: opened.sheet,
			index: null,
			scenario: {
				name: "Best case",
				comment: "Created by Ann\nModified by Ann",
				locked: false,
				hidden: false,
				cells: [{ row: 0, col: 1 }],
				values: ["7"]
			}
		})
		opened.start("scenarios")
		fireEvent.click(await screen.findByRole("option", { name: "Best case" }))
		press(preview.previewSheetScenarioEdit)
		await screen.findByText(preview.previewSheetScenarioEditTitle)
		expect(value(preview.previewSheetScenarioComment)).toBe("Created by Ann\nModified by Ann")
		type(preview.previewSheetScenarioComment, "Created by Ann\nModified by Bob")
		await next()
		press(preview.previewSheetScenarioSave)
		await screen.findByRole("option", { name: "Best case" })

		const state = await opened.model.session.query("scenario.list", { sheet: opened.sheet })

		expect("refused" in state ? null : state.scenarios[0]?.comment).toBe("Created by Ann\nModified by Bob")
	})

	it("shows and keeps the line breaks of a value", async () => {
		const opened = await open()

		await opened.model.command({
			type: "scenario.set",
			sheet: opened.sheet,
			index: null,
			scenario: {
				name: "Best case",
				comment: "",
				locked: false,
				hidden: false,
				cells: [
					{ row: 0, col: 0 },
					{ row: 0, col: 1 }
				],
				values: ["Rate\nper year", "7"]
			}
		})
		opened.start("scenarios")
		fireEvent.click(await screen.findByRole("option", { name: "Best case" }))
		press(preview.previewSheetScenarioEdit)
		await screen.findByText(preview.previewSheetScenarioEditTitle)
		await next()
		expect(value("A1")).toBe("Rate\nper year")
		expect(screen.getByLabelText("B1").tagName).toBe("INPUT")

		// The field stays the same one while its text has no line break.
		const field = screen.getByLabelText("A1")

		type("A1", "Rate")
		expect(screen.getByLabelText("A1")).toBe(field)
		type("A1", "Rate\nper month")
		press(preview.previewSheetScenarioSave)
		await screen.findByRole("option", { name: "Best case" })

		const state = await opened.model.session.query("scenario.list", { sheet: opened.sheet })

		expect("refused" in state ? null : state.scenarios[0]?.cells.map(cell => cell.value)).toEqual(["Rate\nper month", "7"])
	})

	it("stays on the values step on a refused value", async () => {
		const opened = await open()

		opened.start("scenarios")
		await add("Best case", "B1")
		await next()
		type("B1", "=1+1")
		press(preview.previewSheetScenarioSave)
		await waitFor(() => {
			expect(toastError).toHaveBeenCalledWith(preview.previewSheetScenarioValuesInvalid, expect.anything())
		})
		await waitFor(() => {
			expect(screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetScenarioSave }).disabled).toBe(false)
		})
		expect(value("B1")).toBe("=1+1")
	})

	it("returns to the list when the scenario edited is gone", async () => {
		const opened = await open()

		opened.start("scenarios")
		await add("Best case", "B1")
		await next()
		press(preview.previewSheetScenarioSave)
		await screen.findByRole("option", { name: "Best case" })
		press(preview.previewSheetScenarioEdit)
		await act(async () => {
			await opened.model.command({ type: "scenario.delete", sheet: opened.sheet, index: 0 }, false)
		})
		await next()
		press(preview.previewSheetScenarioSave)
		await screen.findByText(preview.previewSheetScenarioNone)
		expect(toastError).toHaveBeenCalledWith(preview.previewSheetScenarioMissing, expect.anything())
	})

	it("holds Next while another scenario has the name, in any case, but not its own", async () => {
		const opened = await open()
		const held = (): boolean => screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetScenarioNext }).disabled

		opened.start("scenarios")
		await add("Best case", "B1")
		await next()
		press(preview.previewSheetScenarioSave)
		await screen.findByRole("option", { name: "Best case" })
		await add(" BEST case ", "B1")
		expect(held()).toBe(true)
		expect(screen.getByText(preview.previewSheetScenarioNameInvalid)).toBeTruthy()
		type(preview.previewSheetScenarioName, "Worst case")
		expect(held()).toBe(false)
		expect(screen.queryByText(preview.previewSheetScenarioNameInvalid)).toBeNull()
		press(common.cancel)
		fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetScenarioEdit }))
		expect(value(preview.previewSheetScenarioName)).toBe("Best case")
		expect(held()).toBe(false)
	})
})
