// @vitest-environment jsdom

import "@/tests/support/officeKeys"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useEffect } from "react"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { MAX_RESIZE_TARGETS, SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetRange } from "@filen/office/core/sheet"
import type { SheetGridModel, SheetGridProps, SheetGridSizes } from "@filen/office/react/sheet"
import type { DriveItem } from "@/features/drive/lib/item"
import type { SpreadsheetSaveSource } from "@/features/spreadsheet/save/sheetSave.logic"
import { preview } from "@/locales/en/preview"
import { openGrid } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"

// Sizes the spreadsheet viewer keeps beside a file whose session cannot hold them (a CSV): the grid's model
// routes a resize to the app's layer, which the key-value store keeps across a reopen, and a row or column
// structure edit moves them (an undone delete gets them back). The grid's menu resets them there too, and an entry
// open as the file stops being editable is committed, not dropped.

const { kv, seen } = vi.hoisted(() => {
	const held: { grid: SheetGridModel | null; sizes: SheetGridSizes | null } = { grid: null, sizes: null }

	return { kv: new Map<string, unknown>(), seen: held }
})

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(kv.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		kv.set(key, structuredClone(value))

		return Promise.resolve()
	},
	kvDelete: (key: string) => {
		kv.delete(key)

		return Promise.resolve()
	}
}))

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", () => ({
	usePreviewBytes: () => ({ status: "success", bytes: CSV, refetch: () => undefined })
}))

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>())
)

// The grid itself draws on a canvas jsdom does not have: a stand-in that keeps what the shell hands it and passes the
// size layer on to the model, as the grid does.
vi.mock("@filen/office/react/sheet", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/react/sheet")>()),
	SheetGrid: function StandIn(props: SheetGridProps) {
		const { grid, sizes } = props

		seen.grid = grid
		seen.sizes = sizes ?? null

		// As the grid does: the model takes the layer it is handed.
		useEffect(() => {
			grid.setSizes(sizes ?? null)
		}, [grid, sizes])

		return null
	}
}))

const CSV = Uint8Array.from(new TextEncoder().encode("a,b,c\r\n1,2,3\r\n"))

const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")
const { SheetGridMenu } = await import("@/features/spreadsheet/components/sheetGridMenu")

const item = {
	type: "file",
	data: { uuid: "u-sizes", stableUUID: "stable-sizes", decryptedMeta: { name: "s.csv" }, size: 1n }
} as unknown as DriveItem

function open(saveRef: { current: SpreadsheetSaveSource | null } = { current: null }) {
	return render(
		<SheetViewer
			item={item}
			documentKey="sizes"
			alt="s.csv"
			editable
			saveRef={saveRef}
		/>
	)
}

function grid(): SheetGridModel {
	if (seen.grid === null) {
		throw new Error("no grid yet")
	}

	return seen.grid
}

function columns(): ReadonlyMap<number, number> | undefined {
	return seen.sizes?.sizes(grid().getSnapshot().sheet)?.cols
}

function selectRanges(model: SheetGridModel, ranges: readonly SheetRange[]): void {
	const last = ranges[ranges.length - 1]

	if (last === undefined) {
		throw new Error("no range")
	}

	const corner = { row: last.startRow, col: last.startCol }

	act(() => {
		model.select({ active: corner, anchor: corner, focus: { row: last.endRow, col: last.endCol }, ranges })
	})
}

function openMenu(container: HTMLElement): void {
	const trigger = container.querySelector("[data-slot=context-menu-trigger]")

	if (trigger === null) {
		throw new Error("no menu trigger")
	}

	fireEvent.contextMenu(trigger)
}

describe("sizes kept beside a text file", () => {
	beforeEach(() => {
		kv.clear()
		seen.grid = null
		seen.sizes = null
	})

	it("keeps a resized column across a reopen", async () => {
		const first = open()

		await waitFor(
			() => {
				expect(seen.sizes).not.toBeNull()
			},
			{ timeout: 5000 }
		)
		await act(() => grid().resize(grid().getSnapshot().sheet, "cols", Uint32Array.of(1), Float32Array.of(140)))
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBe(140)
			},
			{ timeout: 5000 }
		)
		await waitFor(
			() => {
				expect([...kv.keys()].some(key => key.includes("stable-sizes"))).toBe(true)
			},
			{ timeout: 5000 }
		)
		first.unmount()
		seen.grid = null

		open()
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBe(140)
			},
			{ timeout: 5000 }
		)
	})

	it("moves the sizes with a deleted column and gives them back when the delete is undone", async () => {
		open()
		await waitFor(
			() => {
				expect(seen.sizes).not.toBeNull()
			},
			{ timeout: 5000 }
		)

		const sheet = grid().getSnapshot().sheet

		await act(() => grid().resize(sheet, "cols", Uint32Array.of(2), Float32Array.of(150)))
		await waitFor(
			() => {
				expect(columns()?.get(2)).toBe(150)
			},
			{ timeout: 5000 }
		)

		await act(async () => {
			const deleted = await grid().command({ type: "axis.delete", sheet, axis: "cols", at: 0, count: 1 })

			expect(deleted.ok).toBe(true)
		})
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBe(150)
			},
			{ timeout: 5000 }
		)
		expect(columns()?.has(2)).toBe(false)

		await act(async () => {
			expect((await grid().undo()).ok).toBe(true)
		})
		await waitFor(
			() => {
				expect(columns()?.get(2)).toBe(150)
			},
			{ timeout: 5000 }
		)
		expect(columns()?.has(1)).toBe(false)
	})

	it("moves the kept sizes with a deleted column only once that is saved", async () => {
		const saveRef: { current: SpreadsheetSaveSource | null } = { current: null }
		const kept = (): unknown => kv.get("spreadsheet.sizes.v1.stable-sizes")
		const cols = (entries: [number, number][]): unknown => ({ sheets: { "0": { cols: entries, rows: [] } } })

		kv.set("spreadsheet.sizes.v1.stable-sizes", cols([[2, 150]]))

		const view = open(saveRef)

		await waitFor(
			() => {
				expect(columns()?.get(2)).toBe(150)
				expect(saveRef.current).not.toBeNull()
			},
			{ timeout: 5000 }
		)
		await act(async () => {
			await grid().command({ type: "axis.delete", sheet: grid().getSnapshot().sheet, axis: "cols", at: 0, count: 1 })
		})
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBe(150)
			},
			{ timeout: 5000 }
		)

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(kept()).toEqual(cols([[2, 150]]))

		// Closed as the upload ended.
		view.unmount()
		await act(() => snapshot.commit())
		expect(kept()).toEqual(cols([[1, 150]]))
	})

	it("resets a kept column width from the grid's menu", async () => {
		const view = open()

		await waitFor(
			() => {
				expect(seen.sizes).not.toBeNull()
			},
			{ timeout: 5000 }
		)

		const sheet = grid().getSnapshot().sheet

		await act(() => grid().resize(sheet, "cols", Uint32Array.of(1), Float32Array.of(140)))
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBe(140)
			},
			{ timeout: 5000 }
		)
		act(() => {
			grid().select({
				active: { row: 0, col: 1 },
				anchor: { row: 0, col: 1 },
				focus: { row: 0, col: 1 },
				ranges: [{ startRow: 0, startCol: 1, endRow: 0, endCol: 1 }]
			})
		})

		const refusals: string[] = []

		grid().setRefusalHandler(refusal => refusals.push(refusal.reason))

		const trigger = view.container.querySelector("[data-slot=context-menu-trigger]")

		if (trigger === null) {
			throw new Error("no menu trigger")
		}

		fireEvent.contextMenu(trigger)
		fireEvent.click(await screen.findByText(preview.previewSpreadsheetResetColumnWidthSingle))
		await waitFor(
			() => {
				expect(columns()?.get(1)).toBeUndefined()
			},
			{ timeout: 5000 }
		)
		expect(refusals).toEqual([])
	})

	it("resets the kept widths of every selected column range", async () => {
		const view = open()

		await waitFor(
			() => {
				expect(seen.sizes).not.toBeNull()
			},
			{ timeout: 5000 }
		)

		const column = (at: number): SheetRange => ({ startRow: 0, startCol: at, endRow: SHEET_MAX_ROWS - 1, endCol: at })

		await act(() => grid().resize(grid().getSnapshot().sheet, "cols", Uint32Array.of(0, 2), Float32Array.of(140, 150)))
		await waitFor(
			() => {
				expect([...(columns() ?? [])]).toEqual([
					[0, 140],
					[2, 150]
				])
			},
			{ timeout: 5000 }
		)
		selectRanges(grid(), [column(0), column(2)])
		openMenu(view.container)
		fireEvent.click(await screen.findByText("Reset 2 column widths"))
		await waitFor(
			() => {
				expect([...(columns() ?? [])]).toEqual([])
			},
			{ timeout: 5000 }
		)
	})

	it("resets at most as many rows as one command takes, over all the selected ranges", async () => {
		const half = MAX_RESIZE_TARGETS / 2
		const bytes = Uint8Array.from(new TextEncoder().encode("a\r\n".repeat(MAX_RESIZE_TARGETS + 10)))
		const model = await openGrid(bytes, "csv")
		const resize = vi.spyOn(model, "resize").mockResolvedValue(undefined)

		vi.spyOn(model, "canResize").mockReturnValue(true)

		const view = render(
			<GridHarness model={model}>
				{state => (
					<SheetGridMenu
						grid={state}
						canEdit
						run={() => undefined}
						text
					>
						<div />
					</SheetGridMenu>
				)}
			</GridHarness>
		)
		const rows = (startRow: number, endRow: number): SheetRange => ({ startRow, startCol: 0, endRow, endCol: SHEET_MAX_COLS - 1 })

		selectRanges(model, [rows(0, half - 1), rows(half + 1, MAX_RESIZE_TARGETS + 9)])
		openMenu(view.container)
		fireEvent.click(await screen.findByText(/^Reset [\d.,]+ row heights$/))

		const indices = resize.mock.calls[0]?.[2]

		expect(indices).toHaveLength(MAX_RESIZE_TARGETS)
		expect(indices?.[0]).toBe(0)
		expect(indices?.at(-1)).toBe(MAX_RESIZE_TARGETS)
	})

	it("commits an open entry when the file stops being editable", async () => {
		const dirty: boolean[] = []
		const shown = (editable: boolean) => (
			<SheetViewer
				item={item}
				documentKey="sizes"
				alt="s.csv"
				editable={editable}
				onDirtyChange={value => dirty.push(value)}
			/>
		)
		const view = render(shown(true))

		await waitFor(
			() => {
				expect(seen.grid).not.toBeNull()
			},
			{ timeout: 5000 }
		)
		act(() => {
			expect(grid().startEditing("typed", "enter")).toBe(true)
		})
		await waitFor(
			() => {
				expect(dirty.at(-1)).toBe(true)
			},
			{ timeout: 5000 }
		)

		// A rename to another format, or a failed save locking the buffer: the overlay passes editable={false}.
		view.rerender(shown(false))

		const sheet = grid().getSnapshot().sheet

		await waitFor(async () => {
			expect((await grid().session.query("cell", { sheet, row: 0, col: 0 })).input).toBe("typed")
		})
		expect(grid().getSnapshot().editing).toBeNull()
		expect(dirty.at(-1)).toBe(true)
	})
})
