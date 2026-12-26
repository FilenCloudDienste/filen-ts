// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { useEffect } from "react"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import {
	EN_US_LOCALE,
	SHEET_MAX_COLS,
	SHEET_MAX_ROWS,
	type SheetCommand,
	type SheetFileKind,
	type SheetKind
} from "@filen/office/core/sheet"
import { useSheetGrid, type GridCanvas, type GridPaintScene, type SheetGridExtension, type SheetGridModel } from "@filen/office/react/sheet"
import { layOutPrint, printRanges } from "@filen/office/react/sheet/print"
import { DEFAULT_PAGE_SETUP, NORMAL_MARGINS, type SheetPageSetup } from "@filen/office/core/sheet/print"
import "@/lib/i18n"
import { previewSheetPrint } from "@/locales/en/previewSheet/print"
import {
	MARGIN_PRESETS,
	addedPrintArea,
	headerFooterFaults,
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
import { pageBreakLines, type PageBreakLines } from "@/features/spreadsheet/print/pageBreaks"
import { usePageBreaks } from "@/features/spreadsheet/print/usePageBreaks"
import { SheetPageSetupDialog } from "@/features/spreadsheet/print/pageSetupDialog"
import { formOf, patchOf, printRequests } from "@/features/spreadsheet/print/print.logic"
import { sheetSettings } from "@/features/spreadsheet/print/printSettings"
import { submittedFormula } from "@/features/spreadsheet/names/names.logic"
import { officeTemplateBytes } from "@/features/drive/lib/officeTemplates"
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

	it("prints the area and titles typed for the built-in names in the Name Manager, whatever cell is active", async () => {
		const model = await openGrid(await workbook([{ name: "Data", rows: [["a", "b"]] }]), "xlsx")
		const session = sessionOf(model)
		const sheet = model.getSnapshot().sheet
		const base = { sheet: "Data", row: 4, col: 3 }

		await session.command({ type: "print.setup", sheet, patch: { printArea: [cell], titleRows: { first: 4, last: 4 } } })

		for (const entry of await session.query("names.list", {})) {
			const { name, sheet: scope } = entry
			const formula = submittedFormula(name, name === "_xlnm.Print_Area" ? "=A1:C10" : "=1:2", entry, EN_US_LOCALE, base)
			const result = await session.command({ type: "names.define", name, scope, formula, replaces: { name, scope } })

			expect(result.ok).toBe(true)
		}

		expect(await session.query("print.pageSetup", { sheet })).toMatchObject({
			printArea: [{ startRow: 0, startCol: 0, endRow: 9, endCol: 2 }],
			titleRows: { first: 0, last: 1 },
			titleCols: null
		})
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

	it("singles out the section that does not read back, else every section", () => {
		const parts = { left: "", center: "", right: "" }

		expect([...headerFooterFaults({ ...parts, left: "Q", center: "x&Ry" })]).toEqual(["center"])
		// Only joined with the next section's code does a lone & spill.
		expect([...headerFooterFaults({ ...parts, left: "Q&", center: "Title" })]).toEqual(["left", "center", "right"])
		expect([...headerFooterFaults({ ...parts, left: "x".repeat(300), center: "a&Rb" })]).toEqual(["left", "center", "right"])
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

	// The labels of the fields marked invalid, for their input and their label's colour alike.
	const marked = (): string[] => {
		const fields = [...document.querySelectorAll("[data-slot=field]")]
		const invalid = fields.filter(field => field.querySelector("input")?.getAttribute("aria-invalid") === "true")

		expect(fields.filter(field => field.getAttribute("data-invalid") === "true")).toEqual(invalid)

		return invalid.map(field => field.querySelector("label")?.textContent ?? "")
	}

	it("marks only the margin that does not read", () => {
		render(
			<SheetPageSetupDialog
				setup={DEFAULT_PAGE_SETUP}
				sheetName="Data"
				tab="margins"
				onApply={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		expect(marked()).toEqual([])

		fireEvent.change(screen.getByLabelText(previewSheetPrint.previewSheetPageSetupLeft), { target: { value: "abc" } })

		expect(marked()).toEqual([previewSheetPrint.previewSheetPageSetupLeft])
		expect(screen.getByText(previewSheetPrint.previewSheetPageSetupMarginInvalid)).toBeTruthy()
	})

	it("marks the header section with a stray code, all of them when the header is too long, and never one left as stored", () => {
		const setup: SheetPageSetup = {
			...DEFAULT_PAGE_SETUP,
			headerFooter: { ...DEFAULT_PAGE_SETUP.headerFooter, odd: { header: "", footer: "&RX&LQ&" } }
		}

		render(
			<SheetPageSetupDialog
				setup={setup}
				sheetName="Data"
				tab="headerFooter"
				onApply={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const center = screen.getAllByLabelText(previewSheetPrint.previewSheetPageSetupCenterSection)[0]

		if (center === undefined) throw new Error("no center section")

		expect(marked()).toEqual([])

		fireEvent.change(center, { target: { value: "x&Ly" } })

		expect(marked()).toEqual([previewSheetPrint.previewSheetPageSetupCenterSection])

		fireEvent.change(center, { target: { value: "x".repeat(300) } })

		expect(marked()).toEqual([
			previewSheetPrint.previewSheetPageSetupLeftSection,
			previewSheetPrint.previewSheetPageSetupCenterSection,
			previewSheetPrint.previewSheetPageSetupRightSection
		])
	})
})

function PrintHarness({
	model,
	run,
	kind = "xlsx",
	sheetKind,
	onGrid
}: {
	model: SheetGridModel
	run: (command: SheetCommand) => void
	kind?: SheetFileKind
	// Every sheet shown as this kind.
	sheetKind?: SheetKind
	onGrid?: (extension: SheetGridExtension | undefined) => void
}) {
	const state = useSheetGrid(model)
	const grid = sheetKind === undefined ? state : { ...state, sheets: state.sheets.map(sheet => ({ ...sheet, kind: sheetKind })) }
	const print = useSheetPrint({ grid, model, kind, name: `Book.${kind}`, offered: true, canEdit: true, run, onSavePdf: undefined })
	const pageLayout = print.extension.ribbon?.pageLayout

	useEffect(() => {
		onGrid?.(print.extension.grid)
	}, [onGrid, print.extension.grid])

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
			<button
				type="button"
				onClick={print.open}
			>
				Print…
			</button>
			<button
				type="button"
				onClick={print.extension.ribbon?.pageBreakPreview?.toggle}
			>
				Page Break Preview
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

describe("the print dialog's choices on a sheet", () => {
	// Opens the print dialog, chooses landscape and "Fit sheet on one page" and prints.
	async function print(kind: SheetFileKind, bytes: Uint8Array, sheetKind?: SheetKind): Promise<{ run: SheetCommand[]; noted: boolean }> {
		const model = await openGrid(bytes, kind)
		const run = vi.fn<(command: SheetCommand) => void>()
		const printed = vi.fn(() => {
			window.dispatchEvent(new Event("afterprint"))
		})

		Object.defineProperty(window, "print", { value: printed, configurable: true, writable: true })
		await sessionOf(model).command({
			type: "cells.set",
			sheet: 0,
			cells: { rows: Uint32Array.of(0), cols: Uint16Array.of(0), inputs: ["1"] }
		})
		render(
			<PrintHarness
				model={model}
				run={run}
				kind={kind}
				{...(sheetKind !== undefined && { sheetKind })}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Print…" }))
		fireEvent.click(await screen.findByRole("radio", { name: previewSheetPrint.previewSheetPrintLandscape }))
		fireEvent.click(screen.getByRole("combobox", { name: previewSheetPrint.previewSheetPrintScaling }))

		const fit = await screen.findByRole("option", { name: previewSheetPrint.previewSheetPrintFitSheet })

		fireEvent.pointerDown(fit, { pointerType: "mouse", button: 0 })
		fireEvent.click(fit)

		const noted = screen.queryByText(previewSheetPrint.previewSheetPrintNotSaved) !== null
		const button = screen.getByRole("button", { name: previewSheetPrint.previewSheetPrintButton })

		await waitFor(() => {
			expect((button as HTMLButtonElement).disabled).toBe(false)
		})
		fireEvent.click(button)
		await waitFor(() => {
			expect(printed).toHaveBeenCalledTimes(1)
		})

		return { run: run.mock.calls.map(call => call[0]), noted }
	}

	it("writes them into a worksheet of an .xlsx", async () => {
		const { run, noted } = await print("xlsx", await workbook([{ name: "Data", rows: [[1]] }]))

		expect(run).toEqual([{ type: "print.setup", sheet: 0, patch: { orientation: "landscape", fit: { width: 1, height: 1 } } }])
		expect(noted).toBe(false)
	})

	it("keeps them for the print alone on an .ods and on a chartsheet, and says so", async () => {
		expect(await print("ods", await officeTemplateBytes("ods", { locale: "en-US", sheetName: "Data" }))).toEqual({
			run: [],
			noted: true
		})
		cleanup()
		expect(await print("xlsx", await workbook([{ name: "Data", rows: [[1]] }]), "chartsheet")).toEqual({ run: [], noted: true })
	})
})

describe("page break preview", () => {
	// A workbook of `count` rows by two columns at a default row height, with rows of its own after them.
	async function rowsBook(count: number, height: string, after = ""): Promise<Uint8Array> {
		const files = unzipSync(await workbook([{ name: "Data", rows: Array.from({ length: count }, (_, row) => [row, "x"]) }]))
		const name = Object.keys(files).find(entry => entry.endsWith("sheet1.xml"))
		const part = name === undefined ? undefined : files[name]

		if (name === undefined || part === undefined) throw new Error("no sheet part")

		files[name] = strToU8(
			strFromU8(part)
				.replace(/<sheetFormatPr[^>]*\/>/, "")
				.replace("<sheetData>", `<sheetFormatPr defaultRowHeight="${height}"/><sheetData>`)
				.replace("</sheetData>", `${after}</sheetData>`)
		)

		return zipSync(files)
	}

	// The preview's row edges as the grid's layer draws them, and what reads them.
	async function preview(model: SheetGridModel, sheetKind?: SheetKind): Promise<() => number[]> {
		let extension: SheetGridExtension | undefined

		render(
			<PrintHarness
				model={model}
				run={vi.fn()}
				{...(sheetKind !== undefined && { sheetKind })}
				onGrid={next => {
					extension = next
				}}
			/>
		)
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Page Break Preview" }))
			await Promise.resolve()
		})

		return () => {
			const edges = new Set<number>()
			const all = { first: 0, last: SHEET_MAX_ROWS - 1 }
			const nothing = (): void => undefined
			const canvas = { setLineDash: nothing, beginPath: nothing, stroke: nothing } as unknown as GridCanvas
			const scene = {
				sheet: 0,
				theme: { selectionLine: "#000" },
				panes: [{ rows: all, cols: all }],
				rangeRects: range => {
					if (range.startCol !== range.endCol) edges.add(range.startRow)

					return []
				}
			} as Pick<GridPaintScene, "sheet" | "rangeRects"> as GridPaintScene

			for (const layer of extension?.layers ?? []) layer.paint(canvas, scene)

			return [...edges].sort((a, b) => a - b)
		}
	}

	// The rows the print's pages start at, and the last one's end.
	async function printedRows(model: SheetGridModel): Promise<number[]> {
		const sheet = model.getSnapshot().sheets[0]
		const active = sheet === undefined ? null : await sheetSettings(model, "xlsx", sheet)
		const job = active === null ? null : await layOutPrint(model, printRequests(formOf(active.setup), active, [active], []) ?? [])
		const pages = job?.sheets[0]?.pagination.pages ?? []

		return [...new Set([...pages.map(page => page.rows.first), ...pages.slice(-1).map(page => page.rows.last)])]
	}

	it("breaks where the print does at row heights that are not whole pixels", async () => {
		const model = await openGrid(await rowsBook(500, "14.4"), "xlsx")
		const edges = await preview(model)
		const printed = await printedRows(model)

		expect(printed.slice(0, 3)).toEqual([0, 47, 94])
		await waitFor(() => {
			expect(edges()).toEqual(printed)
		})
	})

	it("ends at the last row that prints, not at a row holding only a height, until something is typed there", async () => {
		const model = await openGrid(await rowsBook(20, "15", '<row r="400" ht="20" customHeight="1"/>'), "xlsx")
		const edges = await preview(model)

		await waitFor(() => {
			expect(edges()).toEqual([0, 19])
		})
		await act(async () => {
			await model.command({
				type: "cells.set",
				sheet: 0,
				cells: { rows: Uint32Array.of(399), cols: Uint16Array.of(0), inputs: ["1"] }
			})
		})

		const printed = await printedRows(model)

		expect(printed.at(-1)).toBe(399)
		await waitFor(() => {
			expect(edges()).toEqual(printed)
		})
	})

	it("reaches over a shape past the cells", async () => {
		const model = await openGrid(await rowsBook(20, "15"), "xlsx")
		const edges = await preview(model)

		await act(async () => {
			await model.command({
				type: "drawing.insertShape",
				sheet: 0,
				placement: { from: { row: 100, col: 0, rowOff: 0, colOff: 0 } },
				preset: "rect",
				text: ""
			})
		})

		const printed = await printedRows(model)

		expect(printed.at(-1)).toBeGreaterThan(90)
		await waitFor(() => {
			expect(edges()).toEqual(printed)
		})
	})

	it("reads once for the edits made during a read, and keeps the lines an edit leaves as they were", async () => {
		const model = await openGrid(await rowsBook(120, "15"), "xlsx")
		const query = vi.spyOn(model.session, "query")
		const reads = (): number => query.mock.calls.filter(([name]) => name === "print.settings").length
		const shown = new Set<PageBreakLines | null>()
		// (The one it has now: the sheet's own may still change once, which is read anew.)
		const { layout } = model.getSnapshot()
		const view = renderHook(
			({ edits }) => {
				const lines = usePageBreaks(model, 0, layout, edits, true)

				useEffect(() => {
					shown.add(lines)
				}, [lines])

				return lines
			},
			{ initialProps: { edits: 0 } }
		)

		await waitFor(() => {
			expect(view.result.current).not.toBeNull()
		})

		const first = view.result.current

		for (let edits = 1; edits <= 5; edits++) view.rerender({ edits })

		expect(reads()).toBe(2)
		await waitFor(() => {
			expect(reads()).toBe(3)
		})
		await act(async () => {
			await Promise.all(query.mock.results.map(result => result.value as Promise<unknown>))
		})
		await act(async () => {
			await sessionOf(model).command({ type: "print.setup", sheet: 0, patch: { rowBreaks: [10] } })
		})
		view.rerender({ edits: 6 })
		await waitFor(() => {
			expect(view.result.current?.edges.some(edge => edge.manual)).toBe(true)
		})

		expect(reads()).toBe(4)
		expect([...shown]).toEqual([null, first, view.result.current])
	})

	it("draws the lines of the sheet shown when another one's pages fall alike", async () => {
		const rows = Array.from({ length: 120 }, (_, row) => [row, "x"])
		const model = await openGrid(
			await workbook([
				{ name: "One", rows },
				{ name: "Two", rows }
			]),
			"xlsx"
		)
		const layouts = [await sessionOf(model).layout(0), await sessionOf(model).layout(1)]
		const view = renderHook(({ sheet }) => usePageBreaks(model, sheet, layouts[sheet] ?? null, 0, true), {
			initialProps: { sheet: 0 }
		})

		await waitFor(() => {
			expect(view.result.current?.sheet).toBe(0)
		})

		const first = view.result.current

		view.rerender({ sheet: 1 })
		await waitFor(() => {
			expect(view.result.current).toEqual({ sheet: 1, edges: first?.edges })
		})
	})

	it("reaches over an object as far as the print does, by the rows' heights in the file", async () => {
		// 13.2 pt rows, shown as 18 px and printed at 17.6: 756 px of a picture end in a later row on paper.
		const model = await openGrid(await rowsBook(2, "13.2"), "xlsx")
		const session = sessionOf(model)
		const layout = await session.layout(0)
		const anchor = { mode: "oneCell", from: { row: 1, col: 1, rowOff: 0, colOff: 0 }, cx: 952_500, cy: 756 * 9525 }
		const object = { key: 1, kind: "shape", hidden: false, name: "", alt: "", stamp: "1", anchor }
		const held = { ...layout, extensions: { ...layout.extensions, drawings: { objects: [object] } } } as unknown as typeof layout
		const view = renderHook(() => usePageBreaks(model, 0, held, 0, true))

		await waitFor(() => {
			expect(view.result.current).not.toBeNull()
		})

		const last = view.result.current?.edges.filter(edge => edge.axis === "rows" && edge.after).at(-1)

		// 17.6 + 756 px over 17.6 px rows.
		expect(last?.index).toBe(43)
	})

	it("draws none on a chartsheet", async () => {
		const model = await openGrid(await rowsBook(120, "15"), "xlsx")
		const query = vi.spyOn(model.session, "query")
		const edges = await preview(model, "chartsheet")

		expect(edges()).toEqual([])
		expect(query).not.toHaveBeenCalled()
	})

	it("draws a manual break solid and the breaks the pages fall at dashed, within the print area", async () => {
		const rows = Array.from({ length: 120 }, (_, row) => [row, row * 2])
		const model = await openGrid(await workbook([{ name: "Data", rows }]), "xlsx")
		const session = sessionOf(model)

		await session.command({ type: "print.setup", sheet: 0, patch: { rowBreaks: [10] } })

		const settings = await session.query("print.settings", { sheet: 0 })
		const exact = await session.query("print.rows", { sheet: 0 })
		const layout = await session.layout(0)

		if (!settings?.used) throw new Error("nothing to print")

		const { setup, used } = settings
		const lines = pageBreakLines(0, layout, setup, printRanges([used], used, [], [], layout), exact)
		const rowEdges = lines.edges.filter(edge => edge.axis === "rows" && !edge.after)

		expect(rowEdges.find(edge => edge.index === 10)?.manual).toBe(true)
		// 110 rows past the break do not fit one page: a break the pagination placed follows.
		expect(rowEdges.some(edge => edge.index > 10 && !edge.manual)).toBe(true)
		expect(rowEdges.every(edge => edge.from === 0 && edge.to === 1)).toBe(true)
		expect(lines.edges.some(edge => edge.axis === "rows" && edge.after && edge.index === 119)).toBe(true)

		const printArea = [{ startRow: 2, startCol: 0, endRow: 5, endCol: 1 }]
		const area = pageBreakLines(0, layout, { ...setup, rowBreaks: [], printArea }, printRanges(printArea, used, [], [], layout), exact)

		expect(area.edges.map(edge => [edge.axis, edge.index, edge.after])).toEqual([
			["rows", 2, false],
			["cols", 0, false],
			["rows", 5, true],
			["cols", 1, true]
		])
	})
})
