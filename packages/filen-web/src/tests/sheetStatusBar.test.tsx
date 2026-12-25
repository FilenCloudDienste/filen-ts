// @vitest-environment jsdom

import { webcrypto } from "node:crypto"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import type { SheetRange, SheetSelectionStats, SheetSessionApi } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { openGrid, workbook, sessionOf } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"
import {
	circularStatus,
	DEFAULT_STATUS_ITEMS,
	LatestQuery,
	selectionStats,
	singleCell,
	statusSummary
} from "@/features/spreadsheet/components/sheetStatusBar.logic"
import { keptStatusItems, useStatusItems } from "@/features/spreadsheet/components/statusBarItems"

// The stored status bar items: the read waits until a test answers it.
const kv = vi.hoisted(() => {
	let answer: (value: unknown) => void = () => undefined
	const read = new Promise<unknown>(resolve => {
		answer = resolve
	})

	return {
		answer: (value: unknown) => {
			answer(value)
		},
		kvGetJson: vi.fn(() => read),
		kvSetJson: vi.fn(() => Promise.resolve())
	}
})

vi.mock("@/lib/storage/adapter", () => ({ kvGetJson: kv.kvGetJson, kvSetJson: kv.kvSetJson }))

vi.mock("react-i18next", () => ({
	useTranslation: () => ({
		t: (key: string, options?: { value?: unknown; cell?: unknown }) => `${key}=${String(options?.value ?? options?.cell)}`
	})
}))

const { SheetStatusBar } = await import("@/features/spreadsheet/components/sheetStatusBar")

// Excel's status bar: Average, Count and Sum of a selection of more than one cell.

function stats(partial: Partial<SheetSelectionStats>): SheetSelectionStats {
	return { count: 0, numericCount: 0, sum: "", average: "", min: "", max: "", error: false, version: 0, ...partial }
}

function select(model: SheetGridModel, range: SheetRange): void {
	const active = { row: range.startRow, col: range.startCol }

	act(() => {
		model.select({ active, anchor: active, focus: { row: range.endRow, col: range.endCol }, ranges: [range] })
	})
}

describe("the status bar's summary", () => {
	it("shows nothing for fewer than two cells that hold something", () => {
		expect(statusSummary(null)).toBeNull()
		expect(statusSummary(stats({ count: 1, numericCount: 1, sum: "4", average: "4" }))).toBeNull()
	})

	it("shows Count alone without numbers or with an error, and Average and Sum with numbers", () => {
		expect(statusSummary(stats({ count: 2 }))).toEqual([{ item: "count", value: 2 }])
		expect(statusSummary(stats({ count: 3, numericCount: 2, error: true }))).toEqual([{ item: "count", value: 3 }])
		expect(statusSummary(stats({ count: 3, numericCount: 2, sum: "6", average: "3" }))).toEqual([
			{ item: "average", value: "3" },
			{ item: "count", value: 3 },
			{ item: "sum", value: "6" }
		])
	})

	it("shows the items chosen, in Excel's order: Numerical Count always, Minimum and Maximum with numbers", () => {
		const all = ["sum", "max", "min", "numericCount", "count", "average"] as const

		expect(statusSummary(stats({ count: 3, numericCount: 2, sum: "6", average: "3", min: "1", max: "5" }), all)).toEqual([
			{ item: "average", value: "3" },
			{ item: "count", value: 3 },
			{ item: "numericCount", value: 2 },
			{ item: "min", value: "1" },
			{ item: "max", value: "5" },
			{ item: "sum", value: "6" }
		])
		expect(statusSummary(stats({ count: 2 }), ["numericCount", "min", "max"])).toEqual([{ item: "numericCount", value: 0 }])
	})

	it("keeps only known items of a stored choice, in Excel's order", () => {
		expect(keptStatusItems(["max", "bogus", "average"])).toEqual(["average", "max"])
	})

	it("asks nothing for one cell", () => {
		expect(singleCell([{ startRow: 2, startCol: 2, endRow: 2, endCol: 2 }])).toBe(true)
		expect(singleCell([{ startRow: 2, startCol: 2, endRow: 3, endCol: 2 }])).toBe(false)
		expect(
			singleCell([
				{ startRow: 2, startCol: 2, endRow: 2, endCol: 2 },
				{ startRow: 4, startCol: 2, endRow: 4, endCol: 2 }
			])
		).toBe(false)
	})
})

describe("LatestQuery", () => {
	it("asks once per answer, for the latest request only, and delivers only its answer", async () => {
		const resolvers: ((value: number) => void)[] = []
		const asked: number[] = []
		const delivered: number[] = []
		const query = new LatestQuery<number, number>(
			request => {
				asked.push(request)

				return new Promise<number>(resolve => {
					resolvers.push(resolve)
				})
			},
			result => {
				delivered.push(result)
			}
		)

		query.request(1)
		query.request(2)
		query.request(3)
		expect(asked).toEqual([1])

		resolvers[0]?.(10)
		await Promise.resolve()
		await Promise.resolve()
		// The first answer is stale: only the latest request is asked next.
		expect(delivered).toEqual([])
		expect(asked).toEqual([1, 3])

		resolvers[1]?.(30)
		await Promise.resolve()
		await Promise.resolve()
		expect(delivered).toEqual([30])

		query.request(4)
		query.cancel()
		resolvers[2]?.(40)
		await Promise.resolve()
		await Promise.resolve()
		expect(delivered).toEqual([30])
	})

	it("aborts the answer still out once a newer request or a cancel makes it unwanted", async () => {
		const signals: AbortSignal[] = []
		const query = new LatestQuery<number, number>(
			(_request, signal) => {
				signals.push(signal)

				return new Promise<number>((_resolve, reject) => {
					signal.addEventListener("abort", () => {
						reject(new Error("aborted"))
					})
				})
			},
			() => undefined
		)

		query.request(1)
		expect(signals.map(signal => signal.aborted)).toEqual([false])

		query.request(2)
		await vi.waitFor(() => {
			expect(signals.map(signal => signal.aborted)).toEqual([true, false])
		})

		query.cancel()
		expect(signals.map(signal => signal.aborted)).toEqual([true, true])
	})
})

describe("a summary stopped for another call", () => {
	const request = { sheet: 0, ranges: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 0 }] }
	const resume = (row: number): NonNullable<SheetSelectionStats["resume"]> => ({
		sheet: 0,
		version: 1,
		range: 0,
		row,
		count: row,
		numericCount: 0,
		sum: 0,
		min: Infinity,
		max: -Infinity,
		error: false,
		format: null
	})

	function sessionAnswering(answers: SheetSelectionStats[]): { session: Pick<SheetSessionApi, "query">; asked: unknown[] } {
		const asked: unknown[] = []

		return {
			asked,
			session: {
				query: (_name, sent) => {
					asked.push(sent)

					return Promise.resolve(answers[asked.length - 1] as never)
				}
			}
		}
	}

	it("is asked again from where it stopped, only the finished one answered", async () => {
		const { session, asked } = sessionAnswering([
			stats({ count: 3, resume: resume(3) }),
			stats({ count: 6, resume: resume(6) }),
			stats({ count: 10 })
		])

		expect(await selectionStats(session, request, { aborted: false })).toEqual(stats({ count: 10 }))
		expect(asked).toEqual([request, { ...request, resume: resume(3) }, { ...request, resume: resume(6) }])
	})

	it("is not asked again once aborted", async () => {
		const { session, asked } = sessionAnswering([stats({ count: 3, resume: resume(3) })])

		await selectionStats(session, request, { aborted: true })
		expect(asked).toEqual([request])
	})
})

describe("the status bar", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	it("shows the Average, Count and Sum of the selection, and nothing for one cell", async () => {
		const model = await openGrid(
			await workbook([
				{
					name: "One",
					rows: [
						[1, "text"],
						[2, null],
						[3, null]
					]
				}
			]),
			"xlsx"
		)

		const { container } = render(
			<GridHarness model={model}>
				{() => (
					<SheetStatusBar
						model={model}
						session={sessionOf(model)}
						cellless={false}
					/>
				)}
			</GridHarness>
		)

		select(model, { startRow: 0, startCol: 0, endRow: 2, endCol: 1 })
		await waitFor(() => {
			expect(screen.getByText("previewSheetStatusSum=6")).toBeTruthy()
		})
		expect(screen.getByText("previewSheetStatusAverage=2")).toBeTruthy()
		expect(screen.getByText("previewSheetStatusCount=4")).toBeTruthy()

		select(model, { startRow: 0, startCol: 0, endRow: 0, endCol: 0 })
		expect(container.textContent).toBe("")
	})
})

describe("the status bar's circular references", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	it("names the sheet's own circular cell, says only that there are some on another sheet, and nothing without", () => {
		expect(circularStatus([], 1)).toBeNull()
		expect(circularStatus([{ sheet: 2, row: 0, col: 0 }], 1)).toBe("")
		expect(
			circularStatus(
				[
					{ sheet: 2, row: 0, col: 0 },
					{ sheet: 1, row: 3, col: 27 }
				],
				1
			)
		).toBe("AB4")
	})

	it("shows Circular References with the cell an edit made circular, until the circle is gone", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1, null]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet

		render(
			<GridHarness model={model}>
				{() => (
					<SheetStatusBar
						model={model}
						session={sessionOf(model)}
						cellless={false}
					/>
				)}
			</GridHarness>
		)

		await act(async () => {
			await sessionOf(model).command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["=B1+A1"] }
			})
		})
		await waitFor(() => {
			expect(screen.getByText("previewSheetCircularStatus=B1")).toBeTruthy()
		})

		act(() => {
			model.handleEvent({ type: "circularReferences", cells: [{ sheet: sheet + 1, row: 0, col: 0 }], introduced: false })
		})
		expect(screen.getByText("previewSheetCircularStatusElsewhere=undefined")).toBeTruthy()

		await act(async () => {
			await sessionOf(model).command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(1), inputs: ["=A1"] }
			})
		})
		await waitFor(() => {
			expect(screen.queryByText(/previewSheetCircular/)).toBeNull()
		})
	})
})

describe("the status bar's Calculate", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
	})

	it("shows Calculate while manual calculation holds results back, until Calculate Now", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1, null]] }]), "xlsx")
		const sheet = model.getSnapshot().sheet
		const set = (col: number, input: string) =>
			model.command({ type: "cells.set", sheet, cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(col), inputs: [input] } })

		render(
			<GridHarness model={model}>
				{() => (
					<SheetStatusBar
						model={model}
						session={sessionOf(model)}
						cellless={false}
					/>
				)}
			</GridHarness>
		)

		await act(async () => {
			await set(1, "=A1*2")
			await model.command({ type: "calc.mode", mode: "manual" })
		})
		expect(screen.queryByText(/previewSheetCalculateStatus/)).toBeNull()

		await act(async () => {
			await set(0, "5")
		})
		await waitFor(() => {
			expect(screen.getByText(/previewSheetCalculateStatus/)).toBeTruthy()
		})

		await act(async () => {
			await model.command({ type: "calc.now" })
		})
		await waitFor(() => {
			expect(screen.queryByText(/previewSheetCalculateStatus/)).toBeNull()
		})
	})
})

describe("the status bar's Customize Status Bar menu", () => {
	beforeEach(() => {
		vi.stubGlobal("crypto", webcrypto)
		useStatusItems.setState({ items: DEFAULT_STATUS_ITEMS, changed: false })
	})

	it("shows and hides items from its right-click menu, stores the choice, and keeps it over a late stored read", async () => {
		const model = await openGrid(await workbook([{ name: "One", rows: [[1], [2], [5]] }]), "xlsx")

		const { container } = render(
			<GridHarness model={model}>
				{() => (
					<SheetStatusBar
						model={model}
						session={sessionOf(model)}
						cellless={false}
					/>
				)}
			</GridHarness>
		)

		select(model, { startRow: 0, startCol: 0, endRow: 2, endCol: 0 })
		await waitFor(() => {
			expect(screen.getByText("previewSheetStatusSum=8")).toBeTruthy()
		})

		const bar = container.firstElementChild ?? container

		fireEvent.contextMenu(bar)
		fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "previewSheetStatusMaxItem=undefined" }))
		await waitFor(() => {
			expect(screen.getByText("previewSheetStatusMax=5")).toBeTruthy()
		})
		expect(kv.kvSetJson).toHaveBeenLastCalledWith("spreadsheet.statusBarItems.v1", ["average", "count", "max", "sum"])

		// The stored choice read only now does not undo the one just made.
		await act(async () => {
			kv.answer(["min"])
			await Promise.resolve()
		})
		expect(useStatusItems.getState().items).toEqual(["average", "count", "max", "sum"])
		expect(screen.queryByText("previewSheetStatusMin=1")).toBeNull()

		fireEvent.contextMenu(bar)
		fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "previewSheetStatusSumItem=undefined" }))
		await waitFor(() => {
			expect(screen.queryByText("previewSheetStatusSum=8")).toBeNull()
		})
		expect(screen.getByText("previewSheetStatusMax=5")).toBeTruthy()
		expect(kv.kvSetJson).toHaveBeenLastCalledWith("spreadsheet.statusBarItems.v1", ["average", "count", "max"])
	})
})
