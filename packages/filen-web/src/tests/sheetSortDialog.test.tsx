// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetCommand } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { SortDialog } from "@/features/spreadsheet/data/sortDialog"

// The custom sort dialog: each level's order shown by its text, levels added, copied, removed and moved with the chosen
// one following, the keys sent in order, and sorting left to right (no header row, the columns reordered by rows).

afterEach(() => {
	cleanup()
})

const RANGE = { startRow: 0, startCol: 0, endRow: 5, endCol: 2 }

function renderSort(query: (...args: unknown[]) => Promise<unknown> = () => Promise.reject(new Error("no session"))) {
	const run = vi.fn<(command: SheetCommand) => void>()
	// No header texts: every column goes by its letter.
	const model = {
		getSnapshot: () => ({ sheet: 3 }),
		entry: () => null,
		loadRange: () => Promise.resolve(() => null),
		session: { query }
	} as unknown as SheetGridModel

	render(
		<SortDialog
			model={model}
			open={{ type: "sort", range: RANGE, header: true, key: 1 }}
			run={run}
		/>
	)

	return run
}

// Picks a select's option as a mouse does.
function choose(option: HTMLElement): void {
	fireEvent.pointerDown(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseDown(option, { button: 0 })
	fireEvent.pointerUp(option, { pointerType: "mouse", button: 0 })
	fireEvent.mouseUp(option, { button: 0 })
	fireEvent.click(option)
}

// Each level's key and order, as the closed selects show them (without the trigger's icon).
function levels(): string[] {
	return screen
		.getAllByRole("listitem")
		.map(row => [...row.querySelectorAll("[data-slot='select-value']")].map(value => value.textContent).join(" / "))
}

function chosen(): number {
	return screen.getAllByRole("listitem").findIndex(row => row.getAttribute("aria-current") === "true")
}

function button(name: string): HTMLButtonElement {
	return screen.getByRole<HTMLButtonElement>("button", { name })
}

const ASC = preview.previewSheetSortOrderAscending
const DESC = preview.previewSheetSortOrderDescending
const ON = preview.previewSheetSortOnValues

describe("the Sort dialog", () => {
	it("shows each level's order by its text", async () => {
		renderSort()

		expect(levels()).toEqual([`Column B / ${ON} / ${ASC}`])

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOrder }))
		choose(await screen.findByRole("option", { name: DESC }))
		expect(levels()).toEqual([`Column B / ${ON} / ${DESC}`])
	})

	it("adds, moves, copies and deletes levels with the chosen one following, and sends the keys in order", async () => {
		const run = renderSort()

		// Each new level takes the first column not yet used.
		fireEvent.click(button(preview.previewSheetSortAddLevel))
		fireEvent.click(button(preview.previewSheetSortAddLevel))
		expect(levels()).toEqual([`Column B / ${ON} / ${ASC}`, `Column A / ${ON} / ${ASC}`, `Column C / ${ON} / ${ASC}`])
		expect(chosen()).toBe(2)

		const order = screen.getAllByRole("combobox", { name: preview.previewSheetSortOrder })[2]

		if (order === undefined) throw new Error("No third level")

		fireEvent.click(order)
		choose(await screen.findByRole("option", { name: DESC }))

		fireEvent.click(button(preview.previewSheetSortMoveUp))
		expect(levels()).toEqual([`Column B / ${ON} / ${ASC}`, `Column C / ${ON} / ${DESC}`, `Column A / ${ON} / ${ASC}`])
		expect(chosen()).toBe(1)

		fireEvent.click(button(preview.previewSheetSortCopyLevel))
		expect(levels()).toEqual([
			`Column B / ${ON} / ${ASC}`,
			`Column C / ${ON} / ${DESC}`,
			`Column C / ${ON} / ${DESC}`,
			`Column A / ${ON} / ${ASC}`
		])
		expect(chosen()).toBe(2)

		fireEvent.click(button(preview.previewSheetSortDeleteLevel))
		expect(levels()).toEqual([`Column B / ${ON} / ${ASC}`, `Column C / ${ON} / ${DESC}`, `Column A / ${ON} / ${ASC}`])
		expect(chosen()).toBe(1)

		fireEvent.click(button(preview.previewSheetSortMoveDown))
		expect(levels()).toEqual([`Column B / ${ON} / ${ASC}`, `Column A / ${ON} / ${ASC}`, `Column C / ${ON} / ${DESC}`])
		expect(chosen()).toBe(2)

		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith({
			type: "sort.apply",
			sheet: 3,
			range: RANGE,
			orientation: "rows",
			header: true,
			caseSensitive: false,
			keys: [
				{ index: 1, descending: false },
				{ index: 0, descending: false },
				{ index: 2, descending: true }
			]
		})
	})

	it("sorts left to right by rows, without a header row, starting over from the first row", () => {
		const run = renderSort()

		fireEvent.click(button(preview.previewSheetSortAddLevel))
		fireEvent.click(screen.getByRole("radio", { name: preview.previewSheetSortLeftToRight }))

		const header = screen.getByRole<HTMLInputElement>("checkbox", { name: preview.previewSheetSortHeaders })

		expect(header.checked).toBe(false)
		expect(header.disabled).toBe(true)
		expect(levels()).toEqual([`Row 1 / ${ON} / ${ASC}`])

		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({ orientation: "cols", header: false, keys: [{ index: 0, descending: false }] })
		)
	})

	it("orders a level by a custom list, either way", async () => {
		const run = renderSort()

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOrder }))
		choose(await screen.findByRole("option", { name: "Sat, Fri, Thu, Wed, …" }))
		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				keys: [{ index: 1, descending: true, by: { kind: "list", items: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] } }]
			})
		)
	})

	it("puts a colour the key's cells show on top or on bottom", async () => {
		const query = vi.fn().mockResolvedValue({ fills: [null, 0xff0000], fonts: [null], icons: [], undecided: false })
		const run = renderSort(query)

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOn }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnCellColor }))

		await act(async () => {
			await Promise.resolve()
		})

		expect(query).toHaveBeenCalledWith("sort.looks", { sheet: 3, range: RANGE, orientation: "rows", header: true, key: 1 })

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortLook }))
		choose(await screen.findByRole("option", { name: "#FF0000" }))
		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortPlace }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnBottom }))
		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({ keys: [{ index: 1, descending: true, by: { kind: "cellColor", color: 0xff0000 } }] })
		)
	})

	it("takes the first look the key's cells show once they are read, without the look list opened", async () => {
		const query = vi.fn().mockResolvedValue({
			fills: [0x00ff00, null],
			fonts: [null],
			icons: [{ iconSet: "3TrafficLights1", iconId: 2 }],
			undecided: false
		})
		const run = renderSort(query)

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOn }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnIcon }))

		await act(async () => {
			await Promise.resolve()
		})

		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				keys: [{ index: 1, descending: false, by: { kind: "icon", iconSet: "3TrafficLights1", iconId: 2 } }]
			})
		)

		// Cell Color likewise takes the first colour its cells show, not "no fill".
		cleanup()

		const again = renderSort(query)

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOn }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnCellColor }))

		await act(async () => {
			await Promise.resolve()
		})

		fireEvent.click(button(preview.previewSheetSortApply))
		expect(again).toHaveBeenCalledWith(
			expect.objectContaining({ keys: [{ index: 1, descending: false, by: { kind: "cellColor", color: 0x00ff00 } }] })
		)
	})

	it("holds sorting while a level's looks are still being read, then sends the first look", async () => {
		let answer: (looks: unknown) => void = () => undefined
		const query = vi.fn(
			() =>
				new Promise(resolve => {
					answer = resolve
				})
		)
		const run = renderSort(query)

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOn }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnIcon }))

		await act(async () => {
			await Promise.resolve()
		})

		expect(query).toHaveBeenCalledTimes(1)
		expect(button(preview.previewSheetSortApply).disabled).toBe(true)

		// Enter submits the form itself: nothing is sent with the fallback icon either.
		const form = button(preview.previewSheetSortApply).closest("form")

		if (form === null) throw new Error("No form")

		fireEvent.submit(form)
		expect(run).not.toHaveBeenCalled()

		await act(async () => {
			answer({ fills: [null], fonts: [null], icons: [{ iconSet: "3TrafficLights1", iconId: 0 }], undecided: false })
			await Promise.resolve()
		})

		expect(button(preview.previewSheetSortApply).disabled).toBe(false)
		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({
				keys: [{ index: 1, descending: false, by: { kind: "icon", iconSet: "3TrafficLights1", iconId: 0 } }]
			})
		)
	})

	it("does not lock the dialog when a level's looks cannot be read", async () => {
		const query = vi.fn().mockRejectedValue(new Error("worker gone"))
		const run = renderSort(query)

		fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetSortOn }))
		choose(await screen.findByRole("option", { name: preview.previewSheetSortOnCellColor }))

		await act(async () => {
			await Promise.resolve()
		})

		expect(button(preview.previewSheetSortApply).disabled).toBe(false)
		fireEvent.click(button(preview.previewSheetSortApply))
		expect(run).toHaveBeenCalledWith(
			expect.objectContaining({ keys: [{ index: 1, descending: false, by: { kind: "cellColor", color: null } }] })
		)
	})
})
