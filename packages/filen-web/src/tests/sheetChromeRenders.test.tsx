// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from "vitest"
import { Profiler } from "react"
import { act, fireEvent, screen, waitFor } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import type { SheetToolbarProps } from "@/features/spreadsheet/toolbar/sheetToolbar"
import type { SheetTabs as SheetTabsComponent } from "@/features/spreadsheet/tabs/sheetTabs"
import { registerAllActions } from "@/lib/keymap/actions"
import { preview } from "@/locales/en/preview"
import { bar, goTo, nameBox, openViewer, settleSheet, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

// The sheet view as the app builds it (the React Compiler compiles the spreadsheet feature here too): the ribbon and
// the sheet tabs are not rendered again while an entry is typed, and the tabs not while the selection moves. A
// Profiler around each counts every commit inside it, from its parent or from its own subscriptions.

const renders = vi.hoisted(() => ({ toolbar: 0, tabs: 0 }))

vi.mock("@/features/spreadsheet/toolbar/sheetToolbar", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/spreadsheet/toolbar/sheetToolbar")>()

	return {
		...actual,
		SheetToolbar: (props: SheetToolbarProps) => (
			<Profiler
				id="toolbar"
				onRender={() => {
					renders.toolbar++
				}}
			>
				<actual.SheetToolbar {...props} />
			</Profiler>
		)
	}
})

vi.mock("@/features/spreadsheet/tabs/sheetTabs", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/spreadsheet/tabs/sheetTabs")>()

	return {
		...actual,
		SheetTabs: (props: Parameters<typeof SheetTabsComponent>[0]) => (
			<Profiler
				id="tabs"
				onRender={() => {
					renders.tabs++
				}}
			>
				<actual.SheetTabs {...props} />
			</Profiler>
		)
	}
})

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).sheetHostsMock(await importOriginal<object>())
)

// The ribbon binds its commands through the app's keymap.
registerAllActions()

beforeEach(stubSheetCanvas)

async function open(): Promise<void> {
	const source = await writeXlsx({
		sheets: [
			{
				name: "One",
				rows: [
					["a", 1],
					["b", 2]
				]
			},
			{ name: "Two", rows: [["c"]] }
		]
	})

	await openViewer(source)
	await screen.findByRole("toolbar", { name: preview.previewOfficeRibbonCommands })
	await screen.findByRole("tab", { name: "Two" })
	// Whatever the opening still brings (the other sheets, the active cell's format) has landed.
	await settleSheet()
}

describe("the sheet view's chrome", () => {
	it("renders the ribbon and the tabs no more while an entry is typed", async () => {
		await open()

		const input = bar()

		await act(async () => {
			input.focus()
			await Promise.resolve()
		})
		fireEvent.input(input, { target: { value: "x" } })
		await waitFor(() => {
			expect(bar().value).toBe("x")
		})
		// The first keystroke said the user set out to edit: the proof it started has answered.
		await settleSheet()

		const before = { ...renders }

		for (const text of ["xy", "xyz", "xyz1", "xyz12"]) {
			fireEvent.input(input, { target: { value: text } })
			await waitFor(() => {
				expect(bar().value).toBe(text)
			})
		}

		// Counted once nothing is under way, so a late commit the typing caused is counted too.
		await settleSheet()
		expect(renders).toEqual(before)
	})

	it("renders the tabs no more while the selection moves", async () => {
		await open()

		const before = renders.tabs

		await goTo("B2")
		await goTo("A2")
		await goTo("C5")
		expect(nameBox()).toBe("C5")
		await settleSheet()
		expect(renders.tabs).toBe(before)
	})
})
