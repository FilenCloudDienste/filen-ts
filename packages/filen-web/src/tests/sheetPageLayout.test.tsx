// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetCommand } from "@filen/office/core/sheet"
import { useSheetGrid, type SheetGridModel } from "@filen/office/react/sheet"
import { DEFAULT_PAGE_SETUP, NORMAL_MARGINS, type SheetPageSetup } from "@filen/office/core/sheet/print"
import "@/lib/i18n"
import { previewSheetPrint } from "@/locales/en/previewSheet/print"
import {
	MARGIN_PRESETS,
	addedPrintArea,
	headerFooterParts,
	headerFooterReadsBack,
	headerFooterText,
	insertBreakPatch,
	marginOf,
	marginPresetOf,
	pageSetupFormOf,
	pageSetupPatch,
	pageSetupProblems,
	printAreaOf,
	printAreaText,
	removeBreakPatch,
	resetBreaksPatch,
	titleColsOf,
	titleRowsOf,
	type HeaderFooterParts
} from "@/features/spreadsheet/print/pageLayout.logic"
import { pageBreakLines } from "@/features/spreadsheet/print/pageBreaks"
import { SheetPageSetupDialog } from "@/features/spreadsheet/print/pageSetupDialog"
import { formOf, patchOf } from "@/features/spreadsheet/print/print.logic"
import { useSheetPrint } from "@/features/spreadsheet/print/useSheetPrint"
import { openGrid, sessionOf, workbook } from "@/tests/sheetMenusFixtures"

// Page Layout: margin presets, the print area, manual page breaks, print titles and header and footer sections as
// page setup patches; the Page Setup dialog; the page edges Page Break Preview draws; the print dialog's margins.

afterEach(() => {
	cleanup()
})

const cell = { startRow: 4, startCol: 2, endRow: 4, endCol: 2 }
const active = { row: 4, col: 2 }

describe("page layout choices", () => {
	it("knows Excel's margin presets and reads margins as typed", () => {
		expect(marginPresetOf(NORMAL_MARGINS)).toBe("normal")
		expect(marginPresetOf(MARGIN_PRESETS.wide)).toBe("wide")
		expect(marginPresetOf(MARGIN_PRESETS.narrow)).toBe("narrow")
		expect(marginPresetOf({ ...NORMAL_MARGINS, top: 2 })).toBe("custom")
		expect(marginOf("0,5")).toBe(0.5)
		expect(marginOf("50")).toBeNull()
		expect(marginOf("-1")).toBeNull()
	})

	it("inserts a break above and left of the active cell, one axis for a whole row or column, none at A1", () => {
		expect(insertBreakPatch(DEFAULT_PAGE_SETUP, active, cell)).toEqual({ rowBreaks: [4], colBreaks: [2] })
		expect(
			insertBreakPatch({ ...DEFAULT_PAGE_SETUP, rowBreaks: [10] }, active, {
				startRow: 4,
				endRow: 5,
				startCol: 0,
				endCol: SHEET_MAX_COLS - 1
			})
		).toEqual({ rowBreaks: [4, 10] })
		expect(insertBreakPatch(DEFAULT_PAGE_SETUP, active, { startRow: 0, endRow: SHEET_MAX_ROWS - 1, startCol: 2, endCol: 2 })).toEqual({
			colBreaks: [2]
		})
		expect(insertBreakPatch(DEFAULT_PAGE_SETUP, { row: 0, col: 0 }, { startRow: 0, startCol: 0, endRow: 0, endCol: 0 })).toBeNull()
	})

	it("removes the breaks at the active cell and resets them all", () => {
		const setup = { ...DEFAULT_PAGE_SETUP, rowBreaks: [4, 9], colBreaks: [2] }

		expect(removeBreakPatch(setup, active, cell)).toEqual({ rowBreaks: [9], colBreaks: [] })
		expect(removeBreakPatch(setup, { row: 5, col: 3 }, cell)).toBeNull()
		expect(resetBreaksPatch(setup)).toEqual({ rowBreaks: [], colBreaks: [] })
		expect(resetBreaksPatch(DEFAULT_PAGE_SETUP)).toBeNull()
	})

	it("writes and reads the print area and the titles as references", () => {
		const area = [cell, { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 1 }]

		expect(printAreaText(area)).toBe("$C$5,$A:$B")
		expect(printAreaOf("$C$5,$A:$B", "Data")).toEqual(area)
		expect(printAreaOf("'My sheet'!A1:B2", "My sheet")).toEqual([{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }])
		expect(printAreaOf("", "Data")).toBeNull()
		expect(printAreaOf("nonsense", "Data")).toBe("invalid")
		expect(addedPrintArea({ ...DEFAULT_PAGE_SETUP, printArea: [cell] }, [cell])).toEqual([cell, cell])
		expect(titleRowsOf("$1:$2", "Data")).toEqual({ first: 0, last: 1 })
		expect(titleRowsOf("A:B", "Data")).toBe("invalid")
		expect(titleColsOf("$A:$B", "Data")).toEqual({ first: 0, last: 1 })
		expect(titleColsOf("1:2", "Data")).toBe("invalid")
	})

	it("takes references on the sheet itself and refuses another sheet's", () => {
		expect(printAreaOf("data!$A$1:$B$5", "Data")).toEqual([{ startRow: 0, startCol: 0, endRow: 4, endCol: 1 }])
		expect(printAreaOf("'Q1, ''24'!A1,$C$5", "Q1, '24")).toEqual([{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }, cell])
		expect(printAreaOf("Other!$A$1:$B$5", "Data")).toBe("invalid")
		expect(printAreaOf("$A$1,Other!$C$5", "Data")).toBe("invalid")
		expect(titleRowsOf("Other!$1:$2", "Data")).toBe("invalid")
		expect(titleColsOf("Other!$A:$B", "Data")).toBe("invalid")
		expect(titleColsOf("=Data!$A:$B", "Data")).toEqual({ first: 0, last: 1 })
	})

	it("refuses references whose apostrophes do not balance", () => {
		expect(printAreaOf("'Other!$A$1", "Data")).toBe("invalid")
		expect(printAreaOf("O'ther!A1", "Data")).toBe("invalid")
		expect(printAreaOf("Other'!A1", "Data")).toBe("invalid")
		expect(printAreaOf("'Data'!A1,'Other!B2", "Data")).toBe("invalid")
		expect(printAreaOf("Da''ta!A1", "Da'ta")).toBe("invalid")
		expect(titleRowsOf("'Other!$1:$2", "Data")).toBe("invalid")
		expect(titleRowsOf("O'ther!$1:$2", "Data")).toBe("invalid")
		expect(titleRowsOf("'Data'!$1:$2", "Data")).toEqual({ first: 0, last: 1 })
	})

	it("splits a header into its sections and joins them back", () => {
		expect(headerFooterParts('&L&"Arial,Bold"Q&&A&CPage &P&R&D')).toEqual({ left: '&"Arial,Bold"Q&&A', center: "Page &P", right: "&D" })
		expect(headerFooterParts("Plain")).toEqual({ left: "", center: "Plain", right: "" })
		expect(headerFooterText({ left: "", center: "Page &P", right: "&D" })).toBe("&CPage &P&R&D")
	})

	it("patches only what the Page Setup dialog changed, and refuses what does not read", () => {
		const setup: SheetPageSetup = {
			...DEFAULT_PAGE_SETUP,
			headerFooter: { ...DEFAULT_PAGE_SETUP.headerFooter, odd: { header: "&C&A", footer: "Page &P" } }
		}
		const form = pageSetupFormOf(setup)

		expect(pageSetupPatch(setup, form, "Data")).toBeNull()
		expect(
			pageSetupPatch(
				setup,
				{
					...form,
					margins: { ...form.margins, top: "1" },
					verticalCentered: true,
					footer: { ...form.footer, right: "&N" },
					titleRows: "$1:$1"
				},
				"Data"
			)
		).toEqual({
			margins: { ...NORMAL_MARGINS, top: 1 },
			verticalCentered: true,
			headerFooter: { ...setup.headerFooter, odd: { header: "&C&A", footer: "&CPage &P&R&N" } },
			titleRows: { first: 0, last: 0 }
		})
		expect([...pageSetupProblems({ ...form, titleCols: "1:2", printArea: "?" }, form, "Data")]).toEqual(["printArea", "titleCols"])
		expect(pageSetupPatch(setup, { ...form, header: { ...form.header, left: "x".repeat(300) } }, "Data")).toBeNull()
	})

	it("refuses header and footer sections that would spill into another section once saved", () => {
		const form = pageSetupFormOf(DEFAULT_PAGE_SETUP)
		const spilling: readonly HeaderFooterParts[] = [
			{ left: "Q&", center: "Title", right: "" },
			{ left: "a&Cb", center: "", right: "" },
			{ left: "", center: "x&Ry", right: "" },
			{ left: "", center: "&Lz", right: "" },
			{ left: '&"Arial', center: "Title", right: "" }
		]

		for (const parts of spilling) {
			expect(headerFooterReadsBack(parts)).toBe(false)
			expect([...pageSetupProblems({ ...form, header: parts, footer: parts }, form, "Data")]).toEqual(["header", "footer"])
		}

		const kept: readonly HeaderFooterParts[] = [
			{ left: "Q&&", center: "Title", right: "" },
			{ left: '&"Arial,Bold"Q&&A', center: "Page &P", right: "&D" },
			{ left: "", center: "", right: "Total&" }
		]

		for (const parts of kept) {
			expect(headerFooterParts(headerFooterText(parts))).toEqual(parts)
			expect(pageSetupProblems({ ...form, header: parts }, form, "Data").size).toBe(0)
		}
	})

	it("keeps a stored header or footer that is not in L, C, R order and lets the rest be changed", () => {
		const setup: SheetPageSetup = {
			...DEFAULT_PAGE_SETUP,
			headerFooter: { ...DEFAULT_PAGE_SETUP.headerFooter, odd: { header: "&RX&LQ&", footer: '&CA&L&"Arial' } }
		}
		const form = pageSetupFormOf(setup)

		expect(form.header).toEqual({ left: "Q&", center: "", right: "X" })
		expect(headerFooterReadsBack(form.header)).toBe(false)
		expect(headerFooterReadsBack(form.footer)).toBe(false)
		expect(pageSetupProblems(form, form, "Data").size).toBe(0)
		expect(pageSetupPatch(setup, { ...form, margins: { ...form.margins, top: "1" } }, "Data")).toEqual({
			margins: { ...NORMAL_MARGINS, top: 1 }
		})
		expect([...pageSetupProblems({ ...form, header: { ...form.header, center: "T" } }, form, "Data")]).toEqual(["header"])
	})

	it("writes the print dialog's margins and centring", () => {
		const form = formOf(DEFAULT_PAGE_SETUP)

		expect(form.margins).toBe("normal")
		expect(patchOf(DEFAULT_PAGE_SETUP, { ...form, margins: "wide", horizontalCentered: true })).toEqual({
			margins: MARGIN_PRESETS.wide,
			horizontalCentered: true
		})
		expect(formOf({ ...DEFAULT_PAGE_SETUP, margins: { ...NORMAL_MARGINS, left: 2 } }).margins).toBe("custom")
		expect(
			patchOf(
				{ ...DEFAULT_PAGE_SETUP, margins: { ...NORMAL_MARGINS, left: 2 } },
				formOf({ ...DEFAULT_PAGE_SETUP, margins: { ...NORMAL_MARGINS, left: 2 } })
			)
		).toBeNull()
	})
})

describe("the Page Setup dialog", () => {
	it("applies the rows to repeat typed on its Sheet tab, and holds OK while a reference does not read", () => {
		const onApply = vi.fn()
		const onClose = vi.fn()

		render(
			<SheetPageSetupDialog
				setup={DEFAULT_PAGE_SETUP}
				sheetName="Data"
				tab="sheet"
				onApply={onApply}
				onClose={onClose}
			/>
		)

		const rows = screen.getByLabelText(previewSheetPrint.previewSheetPageSetupTitleRows)
		const ok = screen.getByRole("button", { name: previewSheetPrint.previewSheetPageSetupOk })

		fireEvent.change(rows, { target: { value: "A1" } })

		expect(screen.getByText(previewSheetPrint.previewSheetPageSetupInvalidReference)).toBeTruthy()
		expect((ok as HTMLButtonElement).disabled).toBe(true)

		fireEvent.change(rows, { target: { value: "Other!$1:$2" } })

		expect((ok as HTMLButtonElement).disabled).toBe(true)

		fireEvent.change(rows, { target: { value: "$1:$2" } })
		fireEvent.click(ok)

		expect(onApply).toHaveBeenCalledWith({ titleRows: { first: 0, last: 1 } })
		expect(onClose).toHaveBeenCalled()
	})
})

function PrintHarness({ model, run }: { model: SheetGridModel; run: (command: SheetCommand) => void }) {
	const grid = useSheetGrid(model)
	const print = useSheetPrint({ grid, model, kind: "xlsx", name: "Book.xlsx", offered: true, canEdit: true, run, onSavePdf: undefined })
	const pageLayout = print.extension.ribbon?.pageLayout

	return (
		<>
			<button
				type="button"
				onClick={() => {
					pageLayout?.pageSetup("sheet")
				}}
			>
				Page Setup
			</button>
			{print.extension.dialogs}
		</>
	)
}

describe("the Page Setup dialog on a sheet", () => {
	it("writes its changes to the sheet it was opened on after another sheet is shown", async () => {
		const model = await openGrid(
			await workbook([
				{ name: "Data", rows: [[1]] },
				{ name: "Other", rows: [[2]] }
			]),
			"xlsx"
		)
		const run = vi.fn()

		render(
			<PrintHarness
				model={model}
				run={run}
			/>
		)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Page Setup" }))
			await model.showSheet(1)
		})

		const rows = await screen.findByLabelText(previewSheetPrint.previewSheetPageSetupTitleRows)

		// The dialog checks references against the sheet it is for.
		fireEvent.change(rows, { target: { value: "Other!$1:$1" } })

		const ok = screen.getByRole("button", { name: previewSheetPrint.previewSheetPageSetupOk })

		expect((ok as HTMLButtonElement).disabled).toBe(true)

		fireEvent.change(rows, { target: { value: "Data!$1:$1" } })
		fireEvent.click(ok)

		expect(run).toHaveBeenCalledWith({ type: "print.setup", sheet: 0, patch: { titleRows: { first: 0, last: 0 } } })
	})
})

describe("page break preview", () => {
	it("draws a manual break solid and the breaks the pages fall at dashed, within the print area", async () => {
		const rows = Array.from({ length: 120 }, (_, row) => [row, row * 2])
		const model = await openGrid(await workbook([{ name: "Data", rows }]), "xlsx")
		const session = sessionOf(model)

		await session.command({ type: "print.setup", sheet: 0, patch: { rowBreaks: [10] } })

		const setup = await session.query("print.pageSetup", { sheet: 0 })
		const layout = await session.layout(0)

		if (setup === null) throw new Error("no page setup")

		const lines = pageBreakLines(0, layout, setup)
		const rowEdges = lines.edges.filter(edge => edge.axis === "rows" && !edge.after)

		expect(rowEdges.find(edge => edge.index === 10)?.manual).toBe(true)
		// 110 rows past the break do not fit one page: a break the pagination placed follows.
		expect(rowEdges.some(edge => edge.index > 10 && !edge.manual)).toBe(true)
		expect(rowEdges.every(edge => edge.from === 0 && edge.to === 1)).toBe(true)
		expect(lines.edges.some(edge => edge.axis === "rows" && edge.after && edge.index === 119)).toBe(true)

		const area = pageBreakLines(0, layout, { ...setup, rowBreaks: [], printArea: [{ startRow: 2, startCol: 0, endRow: 5, endCol: 1 }] })

		expect(area.edges.map(edge => [edge.axis, edge.index, edge.after])).toEqual([
			["rows", 2, false],
			["cols", 0, false],
			["rows", 5, true],
			["cols", 1, true]
		])
	})
})
