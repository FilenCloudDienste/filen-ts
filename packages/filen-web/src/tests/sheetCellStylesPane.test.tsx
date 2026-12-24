// @vitest-environment jsdom

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { SheetCellStyleEntry } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { CellStylesPane } from "@/features/spreadsheet/toolbar/cellStyles"
import { stubElementSize } from "@/tests/stubElementSize"
import "@/lib/i18n"

// The Styles pane, compiled as in the app, over a model answering as the worker does: a window of a long list's rows,
// drawn again only when the styles or the active cell's own change.

const swatches = vi.hoisted(() => ({ drawn: 0 }))

vi.mock("@/features/spreadsheet/toolbar/cellStyles.logic", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/spreadsheet/toolbar/cellStyles.logic")>()

	return {
		...actual,
		styleSwatchCss: (look: Parameters<typeof actual.styleSwatchCss>[0]) => {
			swatches.drawn++

			return actual.styleSwatchCss(look)
		}
	}
})

let restore: () => void

beforeAll(() => {
	restore = stubElementSize({ clientHeight: 400, clientWidth: 300 })
})

afterAll(() => {
	restore()
})

const style = (name: string): SheetCellStyleEntry => ({ name, group: "custom", look: {}, numFmt: "General", defined: true })

// `current` by row; every answer a copy, as structured clone makes it, without the styles when they are held.
function fakeModel(names: readonly string[], current: (row: number) => string | null = () => null, unlisted: readonly string[] = []) {
	const styles = names.map(style)
	const listeners = new Set<() => void>()
	let snapshot = { sheet: 0, selection: { active: { row: 0, col: 0 }, ranges: [] }, state: { version: 0 } }
	const query = vi.fn((_type: string, request: { row: number; revision?: number }) => {
		const held = request.revision === 7

		return Promise.resolve({
			styles: held ? [] : structuredClone(styles),
			unlisted: held ? [] : [...unlisted],
			current: current(request.row),
			revision: 7
		})
	})
	const command = vi.fn(() => Promise.resolve(null))
	const model = {
		getSnapshot: () => snapshot,
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => listeners.delete(listener)
		},
		session: { query },
		intent: () => Promise.resolve(),
		command
	}

	return {
		model: model as unknown as SheetGridModel,
		query,
		command,
		move: async (row: number) => {
			await act(async () => {
				snapshot = { ...snapshot, selection: { active: { row, col: 0 }, ranges: [] } }

				for (const listener of listeners) listener()

				await Promise.resolve()
			})
		}
	}
}

const LONG = Array.from({ length: 2000 }, (_, k) => `Style ${String(k + 1)}`)

function pane(model: SheetGridModel): void {
	render(
		<CellStylesPane
			model={model}
			canEdit
			onClose={() => undefined}
		/>
	)
}

function scroller(): HTMLElement {
	const element = screen.getByRole("list").parentElement

	if (element === null) throw new Error("no scroller")

	return element
}

function scrollTo(top: number): void {
	scroller().scrollTop = top
	fireEvent.scroll(scroller())
}

describe("the Styles pane", () => {
	it("draws only the rows in view of a workbook with thousands of styles", async () => {
		const { model } = fakeModel(LONG)

		pane(model)

		const rows = await screen.findAllByRole("listitem")

		expect(rows.length).toBeLessThan(40)
		expect(rows[0]?.getAttribute("aria-setsize")).toBe("2000")
		expect(rows[0]?.getAttribute("aria-posinset")).toBe("1")

		scrollTo(20_000)
		expect(screen.queryByRole("button", { name: "Style 1" })).toBeNull()
		expect(screen.getAllByRole("listitem").length).toBeLessThan(40)
	})

	it("starts a new filter's matches at the top", async () => {
		const { model } = fakeModel(LONG)

		pane(model)
		await screen.findAllByRole("listitem")
		scrollTo(20_000)
		fireEvent.change(screen.getByRole("searchbox"), { target: { value: "style 1" } })

		expect(scroller().scrollTop).toBe(0)
	})

	it("keeps the row with the focus, and its open menu, as the list scrolls", async () => {
		const { model, command } = fakeModel(LONG)

		pane(model)

		const button = await screen.findByRole("button", { name: "Style 2 actions" })

		act(() => {
			button.focus()
		})
		fireEvent.click(button)
		await screen.findByRole("menu")
		scrollTo(20_000)
		expect(button.isConnected).toBe(true)
		fireEvent.click(within(screen.getByRole("menu")).getByRole("menuitem"))
		await waitFor(() => {
			expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: "cellStyle.define", name: "Style 2" }))
		})
	})

	it("takes the styles once, and marks the active cell's as it moves", async () => {
		const { model, query, move } = fakeModel(["One", "Two"], row => (row === 2 ? "Two" : "One"))

		pane(model)
		expect((await screen.findByRole("button", { name: "One" })).getAttribute("aria-current")).toBe("true")

		const row = screen.getByRole("button", { name: "Two" })

		swatches.drawn = 0
		await move(1)
		await move(2)
		expect(row.getAttribute("aria-current")).toBe("true")
		expect(screen.getByRole("button", { name: "One" }).getAttribute("aria-current")).toBeNull()
		expect(query.mock.calls.map(([, request]) => request.revision)).toEqual([undefined, 7, 7])
		expect(swatches.drawn).toBe(0)
	})

	it("refuses a new style the name of one the list leaves out", async () => {
		const { model, command } = fakeModel(["One"], () => null, ["Hyperlink"])

		pane(model)
		await screen.findByRole("button", { name: "One" })
		fireEvent.click(screen.getByRole("button", { name: "New cell style…" }))

		const input = await screen.findByRole("textbox")

		fireEvent.change(input, { target: { value: "Hyperlink" } })
		expect(input.closest("[data-invalid]")).not.toBeNull()

		const form = input.closest("form")

		if (form === null) throw new Error("no form")

		fireEvent.submit(form)
		expect(command).not.toHaveBeenCalled()
	})
})
