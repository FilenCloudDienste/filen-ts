// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { toast } from "sonner"
import { registerAllActions } from "@/lib/keymap/actions"
import { setFormulaBarShown } from "@/features/spreadsheet/components/formulaBarShown"
import { preview } from "@/locales/en/preview"
import { bar, file, goTo, openViewer as openSheetViewer, sheetBytes, stubSheetCanvas, typeInBar } from "@/tests/support/sheetViewerHarness"

// Typing a formula in the viewer over a real session on this thread: function names offered as a word is typed (Tab
// takes one), the syntax of the call the caret is in, AutoSum, and entries read in the browser's locale.

const { nameLists } = vi.hoisted(() => ({ nameLists: { count: 0 } }))

// Counts how often the name box works out the names its list offers.
vi.mock("@/features/spreadsheet/lib/nameBox.logic", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/spreadsheet/lib/nameBox.logic")>()

	return {
		...actual,
		nameBoxNames: (...args: Parameters<typeof actual.nameBoxNames>) => {
			nameLists.count++

			return actual.nameBoxNames(...args)
		}
	}
})

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>())
)

const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")

// The find field is the document editor's, which binds Mod+F through the app's keymap.
registerAllActions()

beforeEach(stubSheetCanvas)

const NUMBERS = [["Amount"], [1], [2]]

type BookCell =
	| string
	| number
	| { readonly formula: string; readonly formulaResult: number; readonly formulaType?: "array"; readonly formulaRef?: string }

async function book(sheets: readonly { readonly name: string; readonly rows: readonly (readonly BookCell[])[] }[]): Promise<Uint8Array> {
	return await writeXlsx({ sheets: sheets.map(sheet => ({ name: sheet.name, rows: sheet.rows.map(row => [...row]) })) })
}

async function openViewer(
	sheets: readonly { readonly name: string; readonly rows: readonly (readonly BookCell[])[] }[] = [{ name: "Data", rows: NUMBERS }]
): Promise<HTMLElement> {
	return await openSheetViewer(await book(sheets), { name: "fruit.xlsx", documentKey: "formula" })
}

describe("typing a formula", () => {
	it("offers the functions a word could become, and Tab takes the one chosen", async () => {
		await openViewer()
		await goTo("B2")

		const input = await typeInBar("=sumi")
		const list = await screen.findByRole("listbox", { name: preview.previewSheetFormulaSuggestions })

		expect(
			within(list)
				.getAllByRole("option")
				.map(option => option.textContent)
		).toEqual(["SUMIF", "SUMIFS"])
		expect(within(list).getByRole("option", { selected: true }).textContent).toBe("SUMIF")

		fireEvent.keyDown(input, { key: "ArrowDown" })
		await waitFor(() => {
			expect(within(list).getByRole("option", { selected: true }).textContent).toBe("SUMIFS")
		})

		fireEvent.keyDown(input, { key: "Tab" })
		await waitFor(() => {
			expect(bar().value).toBe("=SUMIFS(")
		})
		expect(screen.queryByRole("listbox", { name: preview.previewSheetFormulaSuggestions })).toBeNull()
	})

	it("shows the syntax of the call the caret is in", async () => {
		await openViewer()
		await goTo("B2")
		await typeInBar("=ROUND(A2,")

		const hint = await screen.findByRole("status", { name: preview.previewSheetFormulaSignature })

		expect(hint.textContent).toBe("ROUND(number, digits)")
		expect(within(hint).getByText("digits").className).toContain("font-semibold")
	})

	it("closes the list with Escape and keeps the entry open", async () => {
		await openViewer()
		await goTo("B2")

		const input = await typeInBar("=co")

		await screen.findByRole("listbox", { name: preview.previewSheetFormulaSuggestions })
		fireEvent.keyDown(input, { key: "Escape" })
		await waitFor(() => {
			expect(screen.queryByRole("listbox", { name: preview.previewSheetFormulaSuggestions })).toBeNull()
		})
		expect(bar().value).toBe("=co")
	})
})

describe("AutoSum", () => {
	it("opens the sum of the numbers above the active cell to finish", async () => {
		await openViewer()
		await goTo("A4")
		// The formula bar's (the ribbon's Home tab has one too).
		const autoSum = screen
			.getAllByRole("button", { name: preview.previewSheetAutoSum })
			.find(button => button.closest("[data-office-ribbon]") === null)

		if (autoSum === undefined) throw new Error("no AutoSum in the formula bar")

		fireEvent.click(autoSum)
		await waitFor(() => {
			expect(bar().value).toBe("=SUM(A2:A3)")
		})
	})
})

describe("entries in the browser's locale", () => {
	it("reads a formula typed with ; and a decimal comma, and shows it back as typed", async () => {
		vi.spyOn(navigator, "languages", "get").mockReturnValue(["de-DE"])

		await openViewer()
		await goTo("B2")

		const input = await typeInBar("=ROUND(A2*1,25;1)")

		fireEvent.keyDown(input, { key: "Enter" })
		// Enter moves down once the session has kept the entry; going back before that move lands would be undone by it.
		await waitFor(
			() => {
				expect(screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetNameBox }).value).toBe("B3")
			},
			{ timeout: 5000 }
		)
		await goTo("B2")
		await waitFor(() => {
			expect(bar().value).toBe("=ROUND(A2*1,25;1)")
		})
		// Opening the viewer and the moves wait up to a second each, the entry's round trip up to five.
	}, 15_000)
})

describe("the saved-result marker", () => {
	// An entry builds the engine, which recalculates every formula it can.
	async function enterInA2(text: string): Promise<void> {
		await goTo("A2")
		fireEvent.keyDown(await typeInBar(text), { key: "Enter" })
		await waitFor(
			() => {
				expect(nameBox().value).toBe("A3")
			},
			{ timeout: 5000 }
		)
	}

	it("recalculates legacy array formulas over a cell and over a block, unmarked", async () => {
		await openViewer([
			{
				name: "Data",
				rows: [
					["Amount", "Single"],
					[1, { formula: "A2*7", formulaResult: 7, formulaType: "array", formulaRef: "B2" }],
					[{ formula: "A2:A2*7", formulaResult: 7, formulaType: "array", formulaRef: "A3:A4" }],
					[7]
				]
			}
		])
		await enterInA2("3")
		// A3 = 21, not the saved 7.
		await goTo("A2:A3")
		await screen.findByText("Sum: 24", {}, { timeout: 5000 })
		await goTo("A3")
		expect(screen.queryByRole("img", { name: preview.previewSheetCachedResult })).toBeNull()
		await goTo("B2")
		expect(screen.queryByRole("img", { name: preview.previewSheetCachedResult })).toBeNull()
	}, 15_000)

	// A function the engine lacks: its inputs are unknown, so the saved result is held.
	it("marks a cell whose result the engine cannot calculate", async () => {
		await openViewer([
			{
				name: "Data",
				rows: [["Amount"], [1, { formula: "NOSUCHFUNCTION(A2)", formulaResult: 5 }]]
			}
		])
		await enterInA2("3")
		expect(screen.queryByRole("img", { name: preview.previewSheetCachedResult })).toBeNull()
		await goTo("B2")
		await screen.findByRole("img", { name: preview.previewSheetCachedResult })
	}, 15_000)
})

async function openBook(sheet: Parameters<typeof writeXlsx>[0]["sheets"][number]): Promise<void> {
	await openSheetViewer(await writeXlsx({ sheets: [sheet] }), { name: "lines.xlsx", documentKey: "formula" })
}

function nameBox(): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetNameBox })
}

describe("the name box", () => {
	function enter(text: string): void {
		const box = nameBox()

		fireEvent.focus(box)
		fireEvent.change(box, { target: { value: text } })
		fireEvent.keyDown(box, { key: "Enter" })
	}

	it("shows the active cell of a range, and selects whole columns", async () => {
		await openBook({ name: "Data", rows: [["one", "two"]] })
		await goTo("B1:C3")
		expect(nameBox().value).toBe("B1")
		enter("$B:$B")
		await waitFor(() => {
			expect(bar().value).toBe("two")
		})
	})

	it("goes to another sheet's cell and to a defined name", async () => {
		await openSheetViewer(
			await writeXlsx({
				sheets: [
					{ name: "Data", rows: [["here"]] },
					{ name: "Other sheet", rows: [["a"], ["b", "far"]] }
				],
				namedRanges: [{ name: "Far", range: "'Other sheet'!$B$2" }]
			}),
			{ name: "names.xlsx", documentKey: "names" }
		)
		enter("'other SHEET'!A2")
		await waitFor(() => {
			expect(bar().value).toBe("b")
		})
		enter("Data!A1")
		await waitFor(() => {
			expect(bar().value).toBe("here")
		})
		enter("far")
		await waitFor(() => {
			expect(nameBox().value).toBe("B2")
			expect(bar().value).toBe("far")
		})
	})

	it("goes to a relative name as read from the active cell", async () => {
		await openSheetViewer(
			await writeXlsx({
				sheets: [
					{
						name: "Data",
						rows: [
							["one", "two"],
							["three", "four"]
						]
					}
				],
				// The cell above and to the left.
				namedRanges: [{ name: "Corner", range: "Data!XFD1048576" }]
			}),
			{ name: "relative.xlsx", documentKey: "relative" }
		)
		await goTo("C3")
		enter("Corner")
		await waitFor(() => {
			expect(nameBox().value).toBe("B2")
			expect(bar().value).toBe("four")
		})
	})

	it("works out the names it offers once as it takes focus, not again per key typed nor while blurred", async () => {
		await openSheetViewer(
			await writeXlsx({
				sheets: [
					{ name: "Data", rows: [["here"], ["there"]] },
					{ name: "Other", rows: [["far"]] }
				],
				namedRanges: [
					{ name: "Here", range: "Data!$A$1" },
					{ name: "There", range: "Data!$A$2" }
				]
			}),
			{ name: "listed.xlsx", documentKey: "listed" }
		)

		const box = nameBox()

		fireEvent.focus(box)
		await waitFor(() => {
			const list = box.getAttribute("list")

			expect([...(document.getElementById(list ?? "")?.querySelectorAll("option") ?? [])].map(option => option.value)).toEqual([
				"Here",
				"There"
			])
		})

		const counted = nameLists.count

		for (const text of ["T", "Th", "The", "Ther"]) {
			fireEvent.change(box, { target: { value: text } })
		}

		expect(box.value).toBe("Ther")
		expect(nameLists.count).toBe(counted)

		// Blurred, the box holds no list: showing another sheet does not work the names out again.
		fireEvent.blur(box)
		expect(box.hasAttribute("list")).toBe(false)
		fireEvent.click(screen.getByRole("tab", { name: /Other/u }))
		await waitFor(() => {
			expect(bar().value).toBe("far")
		})
		expect(nameLists.count).toBe(counted)
	})

	it("defines a name typed over a selection, which it then goes to", async () => {
		await openBook({
			name: "Data",
			rows: [
				["one", "two"],
				["three", "four"]
			]
		})
		await goTo("B2")
		enter("Total")
		// Defined, the grid takes focus back.
		await waitFor(() => {
			expect(document.activeElement).not.toBe(nameBox())
		})
		await goTo("A1")
		enter("Total")
		await waitFor(() => {
			expect(nameBox().value).toBe("B2")
			expect(bar().value).toBe("four")
		})
	})

	it("defines a name for cells a protected sheet locks", async () => {
		await openBook({ name: "Data", rows: [["one"], ["two"]], protection: { sheet: true } })
		await goTo("A2")
		enter("Total")
		await waitFor(() => {
			expect(document.activeElement).not.toBe(nameBox())
		})
		await goTo("A1")
		enter("Total")
		await waitFor(() => {
			expect(nameBox().value).toBe("A2")
			expect(bar().value).toBe("two")
		})
	})

	it("defines no name in a text file: an unknown name is refused as one", async () => {
		const error = vi.spyOn(toast, "error").mockImplementation(() => "")

		try {
			await openSheetViewer(Uint8Array.from(new TextEncoder().encode("a,b\r\n1,2\r\n")), { name: "rows.csv", documentKey: "rows" })
			enter("Total")
			await waitFor(() => {
				expect(error).toHaveBeenCalledWith(preview.previewSheetNameBoxInvalid)
			})
			expect(error).not.toHaveBeenCalledWith(preview.previewSheetUnsupported)
		} finally {
			error.mockRestore()
		}
	})

	it("refuses a range on a protected sheet whose cells may not be selected", async () => {
		await openSheetViewer(
			await writeXlsx({
				sheets: [
					{ name: "Locked", rows: [["a"]], protection: { sheet: true, selectLockedCells: false, selectUnlockedCells: true } }
				]
			}),
			{ name: "locked.xlsx", documentKey: "locked" }
		)

		enter("C3:D4")
		await act(async () => {
			await Promise.resolve()
		})
		expect(nameBox().value).toBe("A1")
	})
})

describe("a read-only formula bar", () => {
	it("names the active cell's contents", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "Data", rows: [["here"]] }] })
		render(
			<SheetViewer
				item={file("view.xlsx")}
				documentKey="view"
				alt="view.xlsx"
				saveRef={{ current: null }}
			/>
		)
		await screen.findByRole("grid")

		await waitFor(() => {
			expect(screen.getByRole("status", { name: preview.previewSpreadsheetCellContents }).textContent).toBe("here")
		})
		expect(screen.queryByRole("textbox", { name: preview.previewSpreadsheetCellContents })).toBeNull()
	})
})

describe("line breaks in the formula bar", () => {
	it("shows a cell's line break and keeps it through an edit there", async () => {
		await openBook({ name: "Data", rows: [["a\nb"], ["below"]] })
		await goTo("A1")
		await waitFor(() => {
			expect(bar().value).toBe("a\nb")
		})

		const input = await typeInBar("a\nbX")

		fireEvent.keyDown(input, { key: "Enter" })
		await waitFor(
			() => {
				expect(bar().value).toBe("below")
			},
			{ timeout: 5000 }
		)
		await goTo("A1")
		await waitFor(() => {
			expect(bar().value).toBe("a\nbX")
		})
	}, 15_000)

	it("breaks the line at the caret on Alt+Enter, and a plain Enter does not", async () => {
		await openBook({ name: "Data", rows: [["x"]] })
		await goTo("B2")

		const input = await typeInBar("ab")

		input.setSelectionRange(1, 1)
		fireEvent.keyDown(input, { key: "Enter", altKey: true })
		await waitFor(() => {
			expect(bar().value).toBe("a\nb")
		})
		expect(input.selectionStart).toBe(2)
	})
})

describe("keys in the formula bar are the in-cell editor's", () => {
	it("steps Enter past a hidden row", async () => {
		await openBook({
			name: "Data",
			rows: [["one"], ["hidden"], ["three"]],
			rowDefs: new Map([[1, { hidden: true }]])
		})
		await goTo("A1")
		await waitFor(() => {
			expect(bar().value).toBe("one")
		})

		fireEvent.keyDown(await typeInBar("one"), { key: "Enter" })
		await waitFor(
			() => {
				expect(nameBox().value).toBe("A3")
			},
			{ timeout: 5000 }
		)
		expect(bar().value).toBe("three")
	}, 15_000)

	it("cycles Enter within a selection, keeping the selection", async () => {
		await openBook({
			name: "Data",
			rows: [
				["one", "x"],
				["two", "y"]
			]
		})
		await goTo("A1:B2")
		await waitFor(() => {
			expect(bar().value).toBe("one")
		})

		fireEvent.keyDown(await typeInBar("one"), { key: "Enter" })
		await waitFor(
			() => {
				expect(bar().value).toBe("two")
			},
			{ timeout: 5000 }
		)
		// The name box shows the active cell, as Excel's does; the selection kept, the next Enter steps to B1.
		expect(nameBox().value).toBe("A2")
		fireEvent.keyDown(screen.getByRole("grid"), { key: "Enter" })
		await waitFor(() => {
			expect(nameBox().value).toBe("B1")
		})
	}, 15_000)

	it("fills the selection with the entry on Ctrl+Enter", async () => {
		await openBook({ name: "Data", rows: [["x"]] })
		await goTo("B1:B3")

		fireEvent.keyDown(await typeInBar("7"), { key: "Enter", ctrlKey: true })
		await waitFor(
			() => {
				expect(bar().value).toBe("7")
				expect(document.activeElement).not.toBe(bar())
			},
			{ timeout: 5000 }
		)
		await goTo("B3")
		await waitFor(() => {
			expect(bar().value).toBe("7")
		})
	}, 15_000)

	it("hides the bar while the Formula bar setting is off, and shows it again", async () => {
		await openViewer()
		expect(bar()).toBeTruthy()
		act(() => {
			setFormulaBarShown(false)
		})

		try {
			expect(screen.queryByRole("textbox", { name: preview.previewSpreadsheetCellContents })).toBeNull()
			expect(screen.queryByRole("textbox", { name: preview.previewSheetNameBox })).toBeNull()
		} finally {
			act(() => {
				setFormulaBarShown(true)
			})
		}

		expect(bar()).toBeTruthy()
	})

	it("draws a formula's colours where its text is after the bar was scrolled, hidden and shown again", async () => {
		await openViewer()
		await goTo("B2")

		const scrolled = bar()

		// jsdom lays nothing out: the scroll a long entry leaves behind.
		scrolled.scrollLeft = 200
		fireEvent.scroll(scrolled)
		act(() => {
			setFormulaBarShown(false)
		})
		act(() => {
			setFormulaBarShown(true)
		})

		const field = await typeInBar("=A2+A3")

		expect(field).not.toBe(scrolled)
		expect(field.scrollLeft).toBe(0)
		await waitFor(() => {
			expect(field.className).toContain("text-transparent")
		})

		const colours = field.parentElement?.querySelector<HTMLElement>('[aria-hidden="true"] > div')

		expect(colours?.textContent).toBe("=A2+A3")
		expect(colours?.style.transform).not.toContain("200")
	})

	it("shows the name box alone for Go To (F5) while the bar is off, and goes there", async () => {
		const grid = await openViewer()

		act(() => {
			setFormulaBarShown(false)
		})

		try {
			fireEvent.keyDown(grid, { key: "F5", code: "F5" })

			const box = await screen.findByRole<HTMLInputElement>("textbox", { name: preview.previewSheetNameBox })

			await waitFor(() => {
				expect(document.activeElement).toBe(box)
			})
			fireEvent.change(box, { target: { value: "A3" } })
			fireEvent.keyDown(box, { key: "Enter" })
			// Focus back on the grid: the box goes, the bar stays off.
			await waitFor(() => {
				expect(screen.queryByRole("textbox", { name: preview.previewSheetNameBox })).toBeNull()
			})
			expect(screen.queryByRole("textbox", { name: preview.previewSpreadsheetCellContents })).toBeNull()
		} finally {
			act(() => {
				setFormulaBarShown(true)
			})
		}

		expect(bar().value).toBe("2")
	})
})
