// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetCommand, SheetLayout, SheetTableLayout } from "@filen/office/core/sheet"
import type { SheetGridModel, SheetGridState } from "@filen/office/react/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu"
import { useSheetDataTools } from "@/features/spreadsheet/data/dataToolsExtension"
import { ResizeTableDialog } from "@/features/spreadsheet/data/dataToolsDialogs"

const { toastError, toastInfo } = vi.hoisted(() => ({ toastError: vi.fn(), toastInfo: vi.fn() }))

vi.mock("sonner", () => ({ toast: { error: toastError, info: toastInfo, success: vi.fn() } }))

// The grid menu's Table submenu for the table holding the active cell: its style options sent as Table Design
// commands for that cell, Resize table's dialog sending the range typed, and a refusal's toast.

afterEach(() => {
	cleanup()
	vi.clearAllMocks()
})

const TABLE: SheetTableLayout = {
	name: "Rates",
	range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
	headerRows: 1,
	totalsRows: 0,
	style: "TableStyleMedium2",
	firstColumn: false,
	lastColumn: false,
	rowStripes: true,
	columnStripes: false,
	filter: true
}

function Menu({ grid }: { grid: SheetGridState }) {
	const tools = useSheetDataTools({ grid, kind: "xlsx", canEdit: true, text: false })

	return (
		<>
			<ContextMenu>
				<ContextMenuTrigger>cells</ContextMenuTrigger>
				<ContextMenuContent>{tools.menuItems}</ContextMenuContent>
			</ContextMenu>
			{tools.dialogs}
		</>
	)
}

function setup(answer: unknown = { ok: true }) {
	const command = vi.fn<(command: SheetCommand, report?: boolean) => Promise<unknown>>().mockResolvedValue(answer)
	const layout = { extensions: { tables: { tables: [TABLE] } } } as unknown as SheetLayout
	const active = { row: 2, col: 1 }
	const selection = { active, anchor: active, focus: active, ranges: [{ startRow: 2, startCol: 1, endRow: 2, endCol: 1 }] }
	const model = {
		kind: "xlsx",
		getSnapshot: () => ({ sheet: 1, selection, layout }),
		entry: () => null,
		intent: vi.fn().mockResolvedValue({ state: "writable" }),
		command
	} as unknown as SheetGridModel
	const grid = { model, layout, selection, sheet: 1 } as unknown as SheetGridState

	render(<Menu grid={grid} />)

	return { command }
}

async function settle(): Promise<void> {
	await act(async () => {
		for (let k = 0; k < 4; k++) await Promise.resolve()
	})
}

async function openTableMenu(): Promise<void> {
	fireEvent.contextMenu(screen.getByText("cells"))
	fireEvent.click(await screen.findByRole("menuitem", { name: preview.previewSheetTableMenu }))
}

describe("the Table submenu", () => {
	it("shows the table's options and sends a change for the active cell", async () => {
		const { command } = setup()

		await openTableMenu()

		const banded = await screen.findByRole("menuitemcheckbox", { name: preview.previewSheetTableBandedRows })

		expect(banded.getAttribute("aria-checked")).toBe("true")
		expect(screen.getByRole("menuitemcheckbox", { name: preview.previewSheetTableTotalRow }).getAttribute("aria-checked")).toBe("false")

		fireEvent.click(banded)
		await settle()
		expect(command).toHaveBeenCalledWith({ type: "table.style", sheet: 1, row: 2, col: 1, rowStripes: false }, false)
	})

	it("resizes the table to the range typed, and shows why the session refused it", async () => {
		const { command } = setup({ ok: false, refusal: { reason: "structureLocked", detail: "tableResize" } })

		await openTableMenu()
		fireEvent.click(await screen.findByRole("menuitem", { name: preview.previewSheetTableResize }))

		const field = await screen.findByRole<HTMLInputElement>("textbox")

		expect(field.value).toBe("A1:B4")
		fireEvent.change(field, { target: { value: "A1:C6" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetTableResizeApply }))
		await settle()

		expect(command).toHaveBeenCalledWith(
			{ type: "table.resize", sheet: 1, row: 2, col: 1, range: { startRow: 0, startCol: 0, endRow: 5, endCol: 2 } },
			false
		)
		expect(toastError).toHaveBeenCalledWith(preview.previewSheetTableResizeInvalid, { id: "structureLocked" })
	})
})

describe("the Resize table dialog", () => {
	it("sends only a range on this sheet", () => {
		const onApply = vi.fn()

		render(
			<ResizeTableDialog
				range={TABLE.range}
				onClose={vi.fn()}
				onApply={onApply}
			/>
		)

		const field = screen.getByRole("textbox")

		fireEvent.change(field, { target: { value: "Other!A1:B2" } })
		expect(screen.getByText(preview.previewSheetCreateTableRangeInvalid)).toBeTruthy()
		expect(screen.getByRole<HTMLButtonElement>("button", { name: preview.previewSheetTableResizeApply }).disabled).toBe(true)

		fireEvent.change(field, { target: { value: "a1:b9" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetTableResizeApply }))
		expect(onApply).toHaveBeenCalledWith({ startRow: 0, startCol: 0, endRow: 8, endCol: 1 })
	})
})
