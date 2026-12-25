// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import type { SheetCellDrag, SheetGridHandle } from "@filen/office/react/sheet"
import { registerAllActions } from "@/lib/keymap/actions"
import { useSheetFormula, type SheetFormulaExtension } from "@/features/spreadsheet/formulaBar/useSheetFormula"
import type { SheetHandle } from "@/features/spreadsheet/hooks/useSheetSession"
import { preview } from "@/locales/en/preview"
import { openGrid, sessionOf } from "@/tests/sheetMenusFixtures"
import { GridHarness } from "@/tests/sheetMenusHarness"
import { bar, goTo, openViewer as openSheetViewer, settleSheet, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

// Point mode from the keyboard, as in Excel: in a formula's entry where a reference may go, an arrow points at a cell
// and Shift+arrow widens the reference to a range; elsewhere an arrow commits the entry.

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>())
)

registerAllActions()

beforeEach(stubSheetCanvas)

// Opens the viewer, then the in-cell editor on A1, and types `text` into it.
async function typeInCell(text: string): Promise<HTMLTextAreaElement> {
	const sheets = [
		{ name: "Numbers", rows: [[null, 5], [1], [2]] },
		{ name: "Other", rows: [[1], [2]] }
	]

	await openSheetViewer(await writeXlsx({ sheets }), { name: "point.xlsx", documentKey: "point" })

	return await typeInActiveCell(text)
}

// Opens the in-cell editor on the active cell and types `text` into it, the caret at its end.
async function typeInActiveCell(text: string): Promise<HTMLTextAreaElement> {
	const grid = screen.getByRole("grid")

	await act(async () => {
		grid.focus()
		await Promise.resolve()
	})
	fireEvent.keyDown(grid, { key: "=" })

	const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSheetCellEditor })

	fireEvent.change(editor, { target: { value: text } })
	await waitFor(() => {
		expect(editor.value).toBe(text)
	})
	editor.setSelectionRange(text.length, text.length)

	return editor
}

function cellEditor(): HTMLTextAreaElement | null {
	return screen.queryByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSheetCellEditor })
}

describe("arrows in a formula's entry", () => {
	it("point at the cells next to the edited one, Shift widening the reference to a range", async () => {
		const editor = await typeInCell("=SUM(")

		fireEvent.keyDown(editor, { key: "ArrowDown" })
		expect(editor.value).toBe("=SUM(A2")

		fireEvent.keyDown(editor, { key: "ArrowDown" })
		expect(editor.value).toBe("=SUM(A3")

		fireEvent.keyDown(editor, { key: "ArrowUp", shiftKey: true })
		expect(editor.value).toBe("=SUM(A2:A3")

		fireEvent.keyDown(editor, { key: "ArrowRight", shiftKey: true })
		expect(editor.value).toBe("=SUM(A2:B3")
		expect(cellEditor()).toBe(editor)

		// Typed on after it, the reference stays; a new one goes after the separator.
		fireEvent.change(editor, { target: { value: "=SUM(A2:B3," } })
		editor.setSelectionRange(editor.value.length, editor.value.length)
		fireEvent.keyDown(editor, { key: "ArrowRight" })
		expect(editor.value).toBe("=SUM(A2:B3,B1")
	})

	it("widen the reference to the merges it cuts, a merge alone staying its first cell", async () => {
		await openSheetViewer(
			await writeXlsx({
				sheets: [
					{
						name: "Merged",
						rows: [[null], [1], ["Total"], [2]],
						merges: [{ startRow: 2, startCol: 0, endRow: 2, endCol: 2 }]
					}
				]
			}),
			{ name: "merged.xlsx", documentKey: "merged" }
		)

		const editor = await typeInActiveCell("=SUM(")

		fireEvent.keyDown(editor, { key: "ArrowDown" })
		fireEvent.keyDown(editor, { key: "ArrowDown", shiftKey: true })
		expect(editor.value).toBe("=SUM(A2:C3")
		fireEvent.keyDown(editor, { key: "ArrowUp", shiftKey: true })
		fireEvent.keyDown(editor, { key: "ArrowDown" })
		expect(editor.value).toBe("=SUM(A3")
	})

	it("go on from the pointer's own cell of the merge a reference was dragged onto", async () => {
		const model = await openGrid(
			await writeXlsx({
				sheets: [
					{
						name: "Merged",
						rows: [[1], [2], [3], [4], ["Total"]],
						merges: [{ startRow: 4, startCol: 0, endRow: 4, endCol: 2 }]
					}
				]
			}),
			"xlsx"
		)
		const handle = { session: sessionOf(model) } as unknown as SheetHandle
		const gridRef = { current: { reveal: () => undefined } as unknown as SheetGridHandle }
		const shown: { formula?: SheetFormulaExtension } = {}

		function Editor({ grid }: { grid: Parameters<typeof useSheetFormula>[0]["grid"] }) {
			const formula = useSheetFormula({ grid, gridRef, handle, canEdit: true, run: () => undefined })

			shown.formula = formula

			return <textarea onKeyDown={formula.editorKey} />
		}

		render(<GridHarness model={model}>{grid => <Editor grid={grid} />}</GridHarness>)
		act(() => {
			model.startEditing("=SUM(", "enter")
		})

		let drag: boolean | SheetCellDrag | undefined

		act(() => {
			drag = shown.formula?.grid?.pointer?.({
				kind: "down",
				row: 0,
				col: 3,
				clientX: 0,
				clientY: 0,
				pointerType: "mouse",
				ctrlKey: false,
				metaKey: false,
				shiftKey: false,
				altKey: false,
				editing: true
			})
		})

		if (typeof drag !== "object") throw new Error("the press was not taken")

		const taken = drag

		// The merge's last column, as the grid tells it.
		act(() => {
			taken.move({ row: 4, col: 2 })
			taken.end(true)
		})
		expect(model.getSnapshot().editing?.text).toBe("=SUM(A1:D5")

		const editor = screen.getByRole<HTMLTextAreaElement>("textbox")

		editor.value = "=SUM(A1:D5"
		editor.setSelectionRange(editor.value.length, editor.value.length)
		fireEvent.keyDown(editor, { key: "ArrowUp", shiftKey: true })
		expect(model.getSnapshot().editing?.text).toBe("=SUM(C1:D4")
	})

	it("commit the entry where no reference may go", async () => {
		const editor = await typeInCell("=12")

		fireEvent.keyDown(editor, { key: "ArrowDown" })

		await waitFor(() => {
			expect(cellEditor()).toBeNull()
		})
	})

	it("commit a reference typed by hand, though the last entry pointed at the same one", async () => {
		const pointing = await typeInCell("=")

		fireEvent.keyDown(pointing, { key: "ArrowDown" })
		expect(pointing.value).toBe("=A2")
		fireEvent.keyDown(pointing, { key: "Enter" })
		await waitFor(() => {
			expect(cellEditor()).toBeNull()
		})
		await settleSheet()
		await goTo("C3")

		const typed = await typeInActiveCell("=A2")

		fireEvent.keyDown(typed, { key: "ArrowDown" })
		await waitFor(() => {
			expect(cellEditor()).toBeNull()
		})
		await settleSheet()
		await goTo("C3")
		await waitFor(() => {
			expect(bar().value).toBe("=A2")
		})
	})

	it("move the reference pointed at on another sheet, the entry staying open", async () => {
		const editor = await typeInCell("=")

		fireEvent.click(screen.getByRole("tab", { name: /Other/u }))
		await settleSheet()
		await waitFor(() => {
			expect(screen.getByRole("tab", { name: /Other/u }).getAttribute("aria-selected")).toBe("true")
		})

		fireEvent.keyDown(editor, { key: "ArrowDown" })
		expect(editor.value).toBe("=Other!A2")
		fireEvent.click(screen.getByRole("tab", { name: /Numbers/u }))
		await waitFor(() => {
			expect(screen.getByRole("tab", { name: /Numbers/u }).getAttribute("aria-selected")).toBe("true")
		})
		fireEvent.keyDown(editor, { key: "ArrowDown" })
		expect(editor.value).toBe("=A3")
		expect(cellEditor()).toBe(editor)
	})
})
