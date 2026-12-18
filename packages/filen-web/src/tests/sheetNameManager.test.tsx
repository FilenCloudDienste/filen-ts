// @vitest-environment jsdom

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { fireEvent, screen, waitFor, within } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { registerAllActions } from "@/lib/keymap/actions"
import { preview } from "@/locales/en/preview"
import { openViewer, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

// The Formulas ribbon's Defined Names group over a real session: the Name Manager lists a workbook's names, a new one
// is defined from the selection, and one is deleted.

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>())
)

registerAllActions()

beforeEach(stubSheetCanvas)

// The Name Manager's list draws the rows in view, and jsdom measures every box as empty: its list reports a height.
const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight")

beforeAll(() => {
	Object.defineProperty(HTMLElement.prototype, "clientHeight", {
		configurable: true,
		get(this: HTMLElement): number {
			return this.getAttribute("role") === "listbox" ? 288 : ((clientHeight?.get?.call(this) as number | undefined) ?? 0)
		}
	})
})

afterAll(() => {
	if (clientHeight !== undefined) Object.defineProperty(HTMLElement.prototype, "clientHeight", clientHeight)
})

function rows(): string[] {
	const list = screen.getByRole("listbox", { name: preview.previewSheetNamesManagerTitle })

	return within(list)
		.queryAllByRole("option")
		.map(option => option.textContent)
}

describe("the Name Manager", () => {
	it("lists, defines and deletes names", async () => {
		await openViewer(
			await writeXlsx({
				sheets: [{ name: "Data", rows: [["a", "b"]] }],
				namedRanges: [{ name: "First", range: "Data!$A$1" }]
			}),
			{ name: "names.xlsx", documentKey: "names" }
		)

		fireEvent.click(await screen.findByRole("tab", { name: preview.previewSheetRibbonTabFormulas }))
		fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetNamesManager }))
		await waitFor(() => {
			expect(rows()).toEqual([`First=Data!$A$1${preview.previewSheetNamesScopeWorkbook}`])
		})

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesNew }))
		fireEvent.change(await screen.findByRole("textbox", { name: preview.previewSheetNamesFieldName }), { target: { value: "Second" } })
		fireEvent.change(screen.getByRole("textbox", { name: preview.previewSheetNamesFieldRefersTo }), { target: { value: "=Data!$B$1" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesSave }))
		await waitFor(() => {
			expect(rows()).toEqual([
				`First=Data!$A$1${preview.previewSheetNamesScopeWorkbook}`,
				`Second=Data!$B$1${preview.previewSheetNamesScopeWorkbook}`
			])
		})

		fireEvent.click(screen.getByRole("option", { name: /First/u }))
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesDelete }))

		const confirm = await screen.findByRole("alertdialog")

		fireEvent.click(within(confirm).getByRole("button", { name: preview.previewSheetNamesDelete }))
		await waitFor(() => {
			expect(rows()).toEqual([`Second=Data!$B$1${preview.previewSheetNamesScopeWorkbook}`])
		})
	})
})
