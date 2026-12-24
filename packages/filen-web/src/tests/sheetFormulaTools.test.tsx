// @vitest-environment jsdom

import { webcrypto } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { SheetSessionClosedError, type SheetKind } from "@filen/office/core/sheet"
import type { SheetGridHandle, SheetGridModel } from "@filen/office/react/sheet"
import type { SheetRibbonCommands } from "@/features/spreadsheet/components/sheetExtension"
import { previewSheetFormula } from "@/locales/en/previewSheet/formula"
import { openGrid, workbook } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// The Formulas tab's tools: Insert Function leaves the call in the active cell's entry, Trace Precedents and
// Dependents draw arrows a level at a time, Error Checking goes to the next error.

const { toasts } = vi.hoisted(() => ({ toasts: [] as string[] }))

vi.mock("sonner", () => ({ toast: { info: (message: string) => toasts.push(message), error: (message: string) => toasts.push(message) } }))

const { useSheetFormulaTools } = await import("@/features/spreadsheet/formulas/useSheetFormulaTools")
const { requestInsertFunction } = await import("@/features/spreadsheet/formulas/insertFunction.logic")

type FormulaKey = keyof typeof previewSheetFormula

function label(key: FormulaKey): RegExp {
	const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

	return new RegExp(`^(${escape(previewSheetFormula[key])}|${escape(key)})$`)
}

type Tools = NonNullable<SheetRibbonCommands["formulaTools"]>

function show(model: SheetGridModel, goTo: (cell: { row: number; col: number }) => void = () => undefined, kind: SheetKind = "worksheet") {
	const tools: { current: Tools | undefined; layers: number } = { current: undefined, layers: 0 }
	const gridRef = { current: { goTo } as unknown as SheetGridHandle }

	function Tools({ grid }: { grid: Parameters<typeof useSheetFormulaTools>[0]["grid"] }) {
		const extension = useSheetFormulaTools({ grid, gridRef, canEdit: true, text: false })

		tools.current = extension.ribbon?.formulaTools
		tools.layers = extension.grid?.layers?.length ?? 0

		return <>{extension.dialogs}</>
	}

	const { unmount } = render(
		<GridHarness model={model}>
			{grid => <Tools grid={{ ...grid, sheets: grid.sheets.map(sheet => ({ ...sheet, kind })) }} />}
		</GridHarness>
	)

	return Object.assign(tools, { unmount })
}

function selectCell(model: SheetGridModel, row: number, col: number): void {
	model.select({
		active: { row, col },
		anchor: { row, col },
		focus: { row, col },
		ranges: [{ startRow: row, startCol: col, endRow: row, endCol: col }]
	})
}

async function run(tool: (() => void) | undefined): Promise<void> {
	await act(async () => {
		tool?.()
		await new Promise(resolve => setTimeout(resolve, 50))
	})
}

async function set(model: SheetGridModel, cells: readonly (readonly [number, number, string])[]): Promise<void> {
	void model.intent()

	const result = await model.command({
		type: "cells.set",
		sheet: model.getSnapshot().sheet,
		cells: {
			rows: Uint32Array.from(cells, cell => cell[0]),
			cols: Uint16Array.from(cells, cell => cell[1]),
			inputs: cells.map(cell => cell[2])
		}
	})

	expect(result.ok).toBe(true)
}

describe("the Formulas tab's tools", () => {
	beforeEach(() => {
		toasts.length = 0
		vi.stubGlobal("crypto", webcrypto)
	})

	it("finds a function, takes its arguments and leaves the call in the active cell's entry", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1, 2]] }]), "xlsx")

		show(model)
		act(() => {
			requestInsertFunction(model)
		})
		fireEvent.change(await screen.findByLabelText(label("previewSheetFunctionSearch")), { target: { value: "sum" } })
		expect(screen.getAllByRole("option")[0]?.textContent).toBe("SUM")
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetFunctionNext") }))

		const first = await screen.findByLabelText(/^(number|previewSheetArg_number)$/)

		fireEvent.change(first, { target: { value: "A1" } })
		fireEvent.change(screen.getAllByRole("textbox")[1] ?? first, { target: { value: "B1" } })
		await waitFor(() => {
			expect(document.querySelector("[data-function-call]")?.textContent).toBe("=SUM(A1,B1)")
		})
		fireEvent.click(screen.getByRole("button", { name: label("previewSheetInsertFunctionAction") }))
		expect(model.getSnapshot().editing?.text).toBe("=SUM(A1,B1)")
	})

	it("opens at a function's arguments when one is picked from a category menu", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		show(model)
		act(() => {
			requestInsertFunction(model, "ROUND")
		})
		fireEvent.change(await screen.findByLabelText(/^(number|previewSheetArg_number)$/), { target: { value: "A1" } })
		await waitFor(() => {
			expect(document.querySelector("[data-function-call]")?.textContent).toBe("=ROUND(A1)")
		})
	})

	it("traces precedents and dependents, and takes the arrows away", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		await set(model, [
			[0, 1, "=A1*2"],
			[0, 2, "=B1+1"]
		])

		const tools = show(model)

		// C1 reads B1, which reads A1.
		model.select({
			active: { row: 0, col: 2 },
			anchor: { row: 0, col: 2 },
			focus: { row: 0, col: 2 },
			ranges: [{ startRow: 0, startCol: 2, endRow: 0, endCol: 2 }]
		})
		await act(async () => {
			tools.current?.tracePrecedents?.()
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(tools.current?.arrowsShown).toBe(true)
		expect(tools.layers).toBe(1)

		act(() => {
			tools.current?.removeArrows?.()
		})
		expect(tools.current?.arrowsShown).toBe(false)
		expect(tools.current?.removeArrows).toBeUndefined()

		// A1 is read by nothing but B1's formula; A2 by nothing at all.
		model.select({
			active: { row: 1, col: 0 },
			anchor: { row: 1, col: 0 },
			focus: { row: 1, col: 0 },
			ranges: [{ startRow: 1, startCol: 0, endRow: 1, endCol: 0 }]
		})
		await act(async () => {
			tools.current?.traceDependents?.()
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(tools.current?.arrowsShown).toBe(false)
		expect(toasts).toContain("previewSheetTraceNoDependents")

		// An edit leaves arrows behind.
		model.select({
			active: { row: 0, col: 0 },
			anchor: { row: 0, col: 0 },
			focus: { row: 0, col: 0 },
			ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }]
		})
		await act(async () => {
			tools.current?.traceDependents?.()
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(tools.current?.arrowsShown).toBe(true)
		await act(async () => {
			await set(model, [[5, 5, "x"]])
		})
		expect(tools.current?.arrowsShown).toBe(false)
	})

	it("goes to the next cell holding an error", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		await set(model, [[3, 1, "=1/0"]])

		const goTo = vi.fn()
		const tools = show(model, goTo)

		await act(async () => {
			tools.current?.errorChecking?.()
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(goTo).toHaveBeenCalledWith({ row: 3, col: 1 })
	})

	it("says each time that a cell has nothing to trace, also beside another cell's arrows", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		await set(model, [[0, 1, "=A1*2"]])

		const tools = show(model)

		selectCell(model, 3, 3)
		await run(tools.current?.tracePrecedents)
		await run(tools.current?.tracePrecedents)
		expect(toasts).toEqual(["previewSheetTraceNoPrecedents", "previewSheetTraceNoPrecedents"])

		// B1's arrows show: tracing it past its last level stays silent.
		toasts.length = 0
		selectCell(model, 0, 1)
		await run(tools.current?.tracePrecedents)
		await run(tools.current?.tracePrecedents)
		await run(tools.current?.tracePrecedents)
		expect(tools.current?.arrowsShown).toBe(true)
		expect(toasts).toEqual([])

		selectCell(model, 3, 3)
		await run(tools.current?.tracePrecedents)
		expect(tools.current?.arrowsShown).toBe(true)
		expect(toasts).toEqual(["previewSheetTraceNoPrecedents"])
	})

	it("tells a trace that failed from one that found nothing, and asks again at the next click", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		await set(model, [[0, 1, "=A1*2"]])

		const tools = show(model)
		const query = vi.spyOn(model.session, "query")

		selectCell(model, 0, 1)
		query.mockResolvedValueOnce({ refused: "unavailable" })
		await run(tools.current?.tracePrecedents)
		query.mockRejectedValueOnce(new Error("failed"))
		await run(tools.current?.tracePrecedents)
		expect(toasts).toEqual(["previewSheetAuditFailed", "previewSheetAuditFailed"])
		expect(tools.current?.arrowsShown).toBe(false)

		await run(tools.current?.tracePrecedents)
		expect(tools.current?.arrowsShown).toBe(true)
		expect(toasts).toHaveLength(2)
	})

	it("draws what a level answered before it failed, and goes on from the cell that failed", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		// D1 reads A1, B1 and C1.
		await set(model, [[0, 3, "=SUM(A1:C1)"]])

		const tools = show(model)
		const asked: number[] = []
		const failing = { col: 1 }
		const query = vi.spyOn(model.session, "query").mockImplementation((_, request) => {
			const { sheet, row, col } = request as { sheet: number; row: number; col: number }

			asked.push(col)

			return Promise.resolve(
				(col === failing.col
					? { refused: "unavailable" }
					: {
							areas: col === 3 ? [{ sheet, startRow: row, startCol: 0, endRow: row, endCol: 2 }] : [],
							more: false
						}) as never
			)
		})

		selectCell(model, 0, 3)
		await run(tools.current?.tracePrecedents)
		expect(tools.current?.arrowsShown).toBe(true)
		expect(toasts).toEqual([])
		await run(tools.current?.tracePrecedents)
		expect(asked).toEqual([3, 0, 1])
		expect(toasts).toEqual(["previewSheetAuditFailed"])
		expect(tools.current?.arrowsShown).toBe(true)

		failing.col = -1
		await run(tools.current?.tracePrecedents)
		expect(asked).toEqual([3, 0, 1, 1, 2])
		expect(toasts).toHaveLength(1)
		query.mockRestore()
	})

	it("reports no error check that failed as a sheet without errors", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")
		const tools = show(model)
		const query = vi.spyOn(model.session, "query")

		query.mockRejectedValueOnce(new Error("failed"))
		await run(tools.current?.errorChecking)
		expect(toasts).toEqual(["previewSheetAuditFailed"])
		await run(tools.current?.errorChecking)
		expect(toasts).toEqual(["previewSheetAuditFailed", "previewSheetErrorCheckingNone"])
	})

	it("says nothing once the session closed or the spreadsheet is gone", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")
		const tools = show(model)
		const query = vi.spyOn(model.session, "query")

		query.mockRejectedValueOnce(new SheetSessionClosedError())
		await run(tools.current?.tracePrecedents)
		query.mockRejectedValueOnce(new SheetSessionClosedError())
		await run(tools.current?.errorChecking)
		expect(toasts).toEqual([])

		const { tracePrecedents, errorChecking } = tools.current ?? {}

		await act(async () => {
			query.mockRejectedValueOnce(new Error("failed"))
			tracePrecedents?.()
			errorChecking?.()
			tools.unmount()
			await new Promise(resolve => setTimeout(resolve, 50))
		})
		expect(toasts).toEqual([])
	})

	it("offers tracing and error checking on worksheets only", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		for (const kind of ["worksheet", "chartsheet", "dialogsheet", "macrosheet"] as const) {
			const tools = show(model, undefined, kind)
			const offered = kind === "worksheet"

			expect(tools.current?.tracePrecedents !== undefined, kind).toBe(offered)
			expect(tools.current?.traceDependents !== undefined, kind).toBe(offered)
			expect(tools.current?.errorChecking !== undefined, kind).toBe(offered)
			tools.unmount()
		}
	})

	it("moves through the function list with the arrow keys from one tab stop", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1]] }]), "xlsx")

		show(model)
		act(() => {
			requestInsertFunction(model)
		})

		const search = await screen.findByLabelText(label("previewSheetFunctionSearch"))
		const stops = (): (string | null)[] =>
			screen
				.getAllByRole("option")
				.filter(option => option.tabIndex === 0)
				.map(option => option.textContent)
		const press = (key: string): void => {
			// Handled: the list does not scroll by itself as well.
			expect(fireEvent.keyDown(document.activeElement ?? document.body, { key })).toBe(false)
		}

		fireEvent.change(search, { target: { value: "sum" } })

		const names = screen.getAllByRole("option").map(option => option.textContent)

		expect(names.slice(0, 3)).toEqual(["SUM", "SUMIF", "SUMIFS"])
		expect(stops()).toEqual(["SUM"])

		act(() => {
			search.focus()
		})
		press("ArrowDown")
		expect(document.activeElement?.textContent).toBe("SUM")

		const at = (name: string | null | undefined): void => {
			expect(document.activeElement?.textContent).toBe(name)
			expect(document.activeElement?.getAttribute("aria-selected")).toBe("true")
			expect(stops()).toEqual([name])
		}

		press("ArrowDown")
		at("SUMIF")
		press("End")
		at(names.at(-1))
		press("ArrowDown")
		at(names.at(-1))
		press("Home")
		at("SUM")
		press("ArrowUp")
		at("SUM")
		press("ArrowDown")
		press("ArrowDown")
		at("SUMIFS")
		press("Enter")
		await waitFor(() => {
			expect(document.querySelector("[data-function-call]")?.textContent).toBe("=SUMIFS()")
		})
	})
})
