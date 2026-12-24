// @vitest-environment jsdom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { registerAllActions } from "@/lib/keymap/actions"
import { preview } from "@/locales/en/preview"
import { goTo, openViewer, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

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

afterEach(() => {
	cleanup()
	Reflect.deleteProperty(Element.prototype, "getAnimations")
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

// An exit animation that never ends holds a closing dialog on screen.
function holdExitAnimation(): void {
	const never = new Promise<never>(() => undefined)

	Object.defineProperty(Element.prototype, "getAnimations", {
		configurable: true,
		value: () => [{ finished: never, pending: false, playState: "running" }]
	})
}

async function openNames(namedRanges: { name: string; range: string }[]): Promise<void> {
	await openViewer(await writeXlsx({ sheets: [{ name: "Data", rows: [["a", "b"]] }], namedRanges }), {
		name: "names.xlsx",
		documentKey: "names"
	})
	fireEvent.click(await screen.findByRole("tab", { name: preview.previewSheetRibbonTabFormulas }))
}

async function openManager(): Promise<void> {
	fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetNamesManager }))
	await screen.findByRole("listbox", { name: preview.previewSheetNamesManagerTitle })
}

function closeManager(): void {
	const [button] = screen.getAllByRole("button", { name: preview.previewSheetNamesClose })

	if (button === undefined) throw new Error("no close button")

	fireEvent.click(button)
}

function field(label: string): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("textbox", { name: label })
}

// The dialog of that title while it closes.
async function closing(title: string): Promise<HTMLElement> {
	return waitFor(() => {
		const popup = screen.getByText(title, { selector: "[data-slot=dialog-title]" }).closest<HTMLElement>("[data-slot=dialog-content]")

		if (popup?.hasAttribute("data-closed") !== true) throw new Error("not closing")

		return popup
	})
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
	it("reads what is typed from the active cell on the sheet shown, and lists it from there", async () => {
		const scope = preview.previewSheetNamesScopeWorkbook

		await openNames([{ name: "First", range: "Data!$A$1" }])
		await goTo("D1")
		await openManager()
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesNew }))
		await screen.findByRole("textbox", { name: preview.previewSheetNamesFieldName })
		fireEvent.change(field(preview.previewSheetNamesFieldName), { target: { value: "Third" } })
		fireEvent.change(field(preview.previewSheetNamesFieldRefersTo), { target: { value: "=A1" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesSave }))
		await waitFor(() => {
			expect(rows()).toEqual([`First=Data!$A$1${scope}`, `Third=Data!A1${scope}`])
		})

		closeManager()
		await goTo("E2")
		await openManager()
		await waitFor(() => {
			expect(rows()).toEqual([`First=Data!$A$1${scope}`, `Third=Data!B2${scope}`])
		})
	})

	it("renames a name without rewriting what it refers to", async () => {
		const scope = preview.previewSheetNamesScopeWorkbook

		await openNames([{ name: "Loose", range: "$A$1" }])
		await openManager()
		fireEvent.doubleClick(await screen.findByRole("option", { name: /Loose/u }))
		await screen.findByRole("textbox", { name: preview.previewSheetNamesFieldName })
		fireEvent.change(field(preview.previewSheetNamesFieldName), { target: { value: "Renamed" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesSave }))
		await waitFor(() => {
			expect(rows()).toEqual([`Renamed=$A$1${scope}`])
		})
	})

	it("keeps the New Name dialog as it was while it closes, not to be sent again", async () => {
		await openNames([{ name: "First", range: "Data!$A$1" }])
		await openManager()
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesNew }))
		await screen.findByRole("textbox", { name: preview.previewSheetNamesFieldName })
		fireEvent.change(field(preview.previewSheetNamesFieldName), { target: { value: "Second" } })
		holdExitAnimation()
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetNamesSave }))

		const popup = await closing(preview.previewSheetNamesNewTitle)

		expect(
			within(popup)
				.getAllByRole<HTMLInputElement>("textbox", { hidden: true })
				.map(input => input.value)
		).toContain("Second")
		expect(within(popup).getByDisplayValue("=Data!$A$1")).toBeTruthy()
		expect(within(popup).getByRole("combobox", { hidden: true }).hasAttribute("disabled")).toBe(false)
		expect(within(popup).getByText(preview.previewSheetNamesSave).closest("button")?.disabled).toBe(true)
		expect(screen.queryByText(preview.previewSheetNamesEditTitle)).toBeNull()
	})

	it("keeps the listed names while the manager closes", async () => {
		await openNames([{ name: "First", range: "Data!$A$1" }])
		await openManager()
		await screen.findByRole("option", { name: /First/u })
		holdExitAnimation()
		closeManager()

		const popup = await closing(preview.previewSheetNamesManagerTitle)

		expect(within(popup).getByRole("option", { hidden: true }).textContent).toContain("First")
	})

	it("keeps the switches of Create from Selection while it closes", async () => {
		await openNames([])
		await goTo("A1:B2")
		fireEvent.click(await screen.findByRole("button", { name: preview.previewSheetNamesFromSelection }))
		await screen.findByText(preview.previewSheetNamesFromSelectionTitle)
		holdExitAnimation()
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))

		const popup = await closing(preview.previewSheetNamesFromSelectionTitle)
		const switches = within(popup).getAllByRole("switch", { hidden: true })

		expect(switches.map(element => element.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"])
	})
})
