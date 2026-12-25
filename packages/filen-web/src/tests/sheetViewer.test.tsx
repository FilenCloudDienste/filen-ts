// @vitest-environment jsdom

import "@/tests/support/officeKeys"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRef } from "react"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import { isSealedOfficeFile } from "@filen/office/dom/encryption"
import { isSealedOdfPackage } from "@filen/office/core/odf"
import type { SheetFileKind, SheetOpenResult } from "@filen/office/core/sheet"
import type { SpreadsheetSnapshot } from "@/features/spreadsheet/save/sheetSave.logic"
import { WORKBOOK_PASSWORD, encryptedOds, encryptedWorkbook } from "@/tests/encryptedWorkbookFixtures"
import { preview } from "@/locales/en/preview"
import { file, sheetBytes, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

// The spreadsheet viewer over real sessions, on this thread (the in-thread host stands in for the workers):
// what is typed in the formula bar reaches the session, and the overlay's save hands out what it holds.

// Sealing an OpenDocument package takes this realm's arrays: jsdom's TextEncoder answers in its own.
vi.hoisted(() => {
	globalThis.TextEncoder = class extends TextEncoder {
		override encode(text?: string): Uint8Array<ArrayBuffer> {
			return Uint8Array.from(super.encode(text))
		}
	}
})

const { hosts, autosave } = vi.hoisted(() => ({
	hosts: { current: null as ReturnType<typeof import("@filen/office/dom/sheet").inThreadSheetHost> | null },
	// What the view last gave its idle autosave.
	autosave: { input: null as import("@/features/spreadsheet/save/useSheetAutosave").SheetAutosaveInput | null }
}))

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)

vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())

// A host of its own per test (beforeEach): a test that times out leaves its sessions' work behind, which a shared host
// would make the next test's open wait behind.
vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/spreadsheet/lib/sheetHosts")>()),
	openSheet: (...args: Parameters<ReturnType<typeof inThreadSheetHost>["open"]>) => {
		if (hosts.current === null) throw new Error("no sheet host")

		return hosts.current.open(...args)
	}
}))

vi.mock("@/features/spreadsheet/save/useSheetAutosave", async importOriginal => {
	const actual = await importOriginal<typeof import("@/features/spreadsheet/save/useSheetAutosave")>()

	return {
		...actual,
		useSheetAutosave: (input: Parameters<typeof actual.useSheetAutosave>[0]) => {
			autosave.input = input
			actual.useSheetAutosave(input)
		}
	}
})

const { setFormulaBarShown } = await import("@/features/spreadsheet/components/formulaBarShown")
const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")

beforeEach(() => {
	hosts.current = inThreadSheetHost()
	stubSheetCanvas()
})

afterEach(() => {
	hosts.current?.dispose()
	hosts.current = null
})

async function budget(): Promise<Uint8Array> {
	return await writeXlsx({
		sheets: [
			{
				name: "Budget",
				rows: [
					["Item", "Cost"],
					["Rent", 1200],
					["Food", 300],
					["Total", 1500]
				],
				cells: new Map([["3,1", { value: 1500, type: "formula", formula: "SUM(B2:B3)", formulaResult: 1500 }]])
			}
		]
	})
}

// A cell of `saved` as a fresh session shows it: its text, and what editing it starts from.
async function cellOf(saved: Uint8Array, kind: SheetFileKind, row: number, col: number, password?: string) {
	const host = inThreadSheetHost()
	let opened: SheetOpenResult = await host.open(saved.slice(), { kind }, () => undefined)

	if (opened.kind === "needsPassword" && password !== undefined) {
		const unlocked = await opened.locked.unlock(password)

		if (!unlocked.ok) throw new Error(unlocked.reason)

		opened = { kind: "opened", session: unlocked.session, info: unlocked.info }
	}

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const sheet = opened.info.activeSheet
	const { tiles } = await opened.session.tiles(sheet, Uint32Array.of(0, 0))
	const tile = tiles[0]
	const position = tile?.positions.indexOf(row * 32 + col) ?? -1
	const at = (index: number | undefined) => (tile === undefined || index === undefined || index < 0 ? undefined : tile.strings[index])
	const text = position < 0 ? "" : (at(tile?.texts[position]) ?? "")
	const input = position < 0 ? "" : (at(tile?.inputs[position]) ?? text)

	host.dispose()

	return { text, input }
}

// Types `text` into the cell the name box goes to, through the formula bar, and commits it.
async function enter(cell: string, text: string): Promise<void> {
	const box = screen.getByRole("textbox", { name: preview.previewSheetNameBox })

	act(() => {
		box.focus()
	})
	fireEvent.change(box, { target: { value: cell } })
	fireEvent.keyDown(box, { key: "Enter" })
	// The box gives the focus back once the cell is selected, which waits for the sheet's layout.
	await waitFor(() => {
		expect(document.activeElement).not.toBe(box)
	})

	const bar = await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })

	await act(async () => {
		bar.focus()
		await Promise.resolve()
	})
	fireEvent.change(bar, { target: { value: text } })
	fireEvent.keyDown(bar, { key: "Enter" })
}

describe("the spreadsheet viewer", () => {
	// The real workbook engine on this thread, a whole viewer re-rendering in jsdom for every event, a save and three
	// reopenings: 0.6–1.6 s alone (3.5 s with its transforms cold), several times that on a saturated CPU (5.1–5.7 s
	// measured with every core busy), past the default 5 s. Its own budget, as the password test has.
	it("edits a workbook through the formula bar and saves it for the overlay", async () => {
		sheetBytes.current = await budget()

		const saveRef = createRef<(() => Promise<SpreadsheetSnapshot>) | null>() as { current: (() => Promise<SpreadsheetSnapshot>) | null }
		const dirty = vi.fn()

		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k1"
				alt="b.xlsx"
				editable
				saveRef={saveRef}
				onDirtyChange={dirty}
			/>
		)

		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await enter("B2", "500")
		await waitFor(() => {
			expect(dirty).toHaveBeenLastCalledWith(true)
		})
		await enter("B5", "=B4*2")
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(await cellOf(snapshot.bytes, "xlsx", 1, 1)).toMatchObject({ text: "500" })
		expect(await cellOf(snapshot.bytes, "xlsx", 3, 1)).toMatchObject({ text: "800" })
		expect(await cellOf(snapshot.bytes, "xlsx", 4, 1)).toEqual({ text: "1600", input: "=B4*2" })

		// Clean once commit resolved: the overlay ends its save then.
		await act(() => snapshot.commit())
		expect(dirty).toHaveBeenLastCalledWith(false)
	}, 30_000)

	it("sorts what was just typed in a cell, its entry committed as another ribbon tab is pressed", async () => {
		sheetBytes.current = await writeXlsx({
			sheets: [
				{
					name: "S",
					rows: [
						["Item", "Cost"],
						["C", 3],
						["B", 2],
						["A", 1]
					]
				}
			]
		})

		const saveRef = createRef<(() => Promise<SpreadsheetSnapshot>) | null>() as { current: (() => Promise<SpreadsheetSnapshot>) | null }

		render(
			<SheetViewer
				item={file("s.xlsx")}
				documentKey="k9"
				alt="s.xlsx"
				editable
				saveRef={saveRef}
			/>
		)

		const bar = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSpreadsheetCellContents })
		const box = screen.getByRole("textbox", { name: preview.previewSheetNameBox })

		fireEvent.focus(box)
		fireEvent.change(box, { target: { value: "A2" } })
		fireEvent.keyDown(box, { key: "Enter" })
		await waitFor(() => {
			expect(bar.value).toBe("C")
		})
		await act(async () => {
			bar.focus()
			await Promise.resolve()
		})
		fireEvent.change(bar, { target: { value: "Zed" } })

		// A press moves the focus unless it is prevented, as a browser's does.
		const press = async (control: HTMLElement): Promise<void> => {
			await act(async () => {
				if (fireEvent.mouseDown(control)) control.focus()

				fireEvent.click(control, { detail: 1 })
				await Promise.resolve()
			})
		}

		await press(screen.getByRole("tab", { name: preview.previewSheetRibbonTabData }))
		await press(await screen.findByRole("button", { name: preview.previewSheetSortAscending }))
		await waitFor(() => {
			expect(bar.value).toBe("A")
		})

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))
		const rows = []

		for (let row = 1; row < 4; row++)
			rows.push([(await cellOf(snapshot.bytes, "xlsx", row, 0)).text, (await cellOf(snapshot.bytes, "xlsx", row, 1)).text])

		expect(rows).toEqual([
			["A", "1"],
			["B", "2"],
			["Zed", "3"]
		])
	}, 30_000)

	it("opens a password-protected workbook with its password and saves it sealed", async () => {
		sheetBytes.current = await encryptedWorkbook("agile")

		const saveRef = { current: null as (() => Promise<SpreadsheetSnapshot>) | null }

		render(
			<SheetViewer
				item={file("locked.xlsx")}
				documentKey="k2"
				alt="locked.xlsx"
				editable
				saveRef={saveRef}
			/>
		)

		const field = await screen.findByLabelText(preview.previewDocxPasswordLabel, {}, { timeout: 20_000 })

		fireEvent.change(field, { target: { value: "wrong" } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewDocxPasswordSubmit }))
		await screen.findByText(preview.previewDocxPasswordWrong, {}, { timeout: 20_000 })

		fireEvent.change(field, { target: { value: WORKBOOK_PASSWORD } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewDocxPasswordSubmit }))
		await screen.findByRole("button", { name: preview.previewDocxPasswordProtected }, { timeout: 20_000 })

		await enter("A2", "Sealed edit")
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(isSealedOfficeFile(snapshot.bytes)).toBe(true)
		expect(await cellOf(snapshot.bytes, "xlsx", 1, 0, WORKBOOK_PASSWORD)).toMatchObject({ text: "Sealed edit" })
	}, 60_000)

	it("opens a password-protected OpenDocument workbook with its password and saves it sealed", async () => {
		sheetBytes.current = await encryptedOds()

		const saveRef = { current: null as (() => Promise<SpreadsheetSnapshot>) | null }

		render(
			<SheetViewer
				item={file("locked.ods")}
				documentKey="k10"
				alt="locked.ods"
				editable
				saveRef={saveRef}
			/>
		)

		const field = await screen.findByLabelText(preview.previewDocxPasswordLabel, {}, { timeout: 20_000 })

		fireEvent.change(field, { target: { value: WORKBOOK_PASSWORD } })
		fireEvent.click(screen.getByRole("button", { name: preview.previewDocxPasswordSubmit }))
		await screen.findByRole("button", { name: preview.previewDocxPasswordProtected }, { timeout: 20_000 })

		await enter("A2", "Sealed edit")
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(await isSealedOdfPackage(snapshot.bytes)).toBe(true)
		expect(await cellOf(snapshot.bytes, "ods", 1, 0, WORKBOOK_PASSWORD)).toMatchObject({ text: "Sealed edit" })
	}, 60_000)

	it("keeps a file whose name is not a spreadsheet's read-only, saying why", async () => {
		// This realm's array: jsdom's TextEncoder answers in its own.
		sheetBytes.current = Uint8Array.from(new TextEncoder().encode("a,b\r\n1,2\r\n"))

		const saveRef = { current: null as (() => Promise<SpreadsheetSnapshot>) | null }

		render(
			<SheetViewer
				item={file("data.bin")}
				documentKey="k3"
				alt="data.bin"
				editable
				saveRef={saveRef}
			/>
		)

		await screen.findByText(preview.previewSpreadsheetReadOnlyUnnamed)
		expect(screen.queryByRole("textbox", { name: preview.previewSpreadsheetCellContents })).toBeNull()
		expect(saveRef.current).toBeNull()
	})

	it("offers the whole read-only note from its shortened label, with the formula bar shown or off", async () => {
		sheetBytes.current = Uint8Array.from(new TextEncoder().encode("a,b\r\n1,2\r\n"))

		render(
			<SheetViewer
				item={file("data.bin")}
				documentKey="k4"
				alt="data.bin"
				editable
				saveRef={{ current: null }}
			/>
		)

		const text = preview.previewSpreadsheetReadOnlyUnnamed

		try {
			for (const shown of [true, false]) {
				act(() => {
					setFormulaBarShown(shown)
				})

				const label = await screen.findByRole("button", { name: text })

				expect(label.closest('[role="status"]')).not.toBeNull()
				// As tall as the strip's other controls, for a finger.
				expect(label.className.split(" ")).toContain("h-7")
				fireEvent.click(label)
				expect((await screen.findByRole("dialog")).textContent).toBe(text)
				fireEvent.click(label)
				await waitFor(() => {
					expect(screen.queryByRole("dialog")).toBeNull()
				})
			}
		} finally {
			act(() => {
				setFormulaBarShown(true)
			})
		}
	})

	it("says a formula cannot be read on a line of its own, which takes no focus from the entry", async () => {
		sheetBytes.current = await budget()
		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k5"
				alt="b.xlsx"
				editable
				saveRef={{ current: null }}
			/>
		)
		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await enter("C2", "=SUM(A1")

		const alert = await screen.findByText(preview.previewSpreadsheetFormulaInvalid)

		expect(alert.getAttribute("role")).toBe("alert")
		expect(alert.className).not.toContain("truncate")
		// After the bar's strip, not in it.
		expect(alert.closest('[data-sheet-pane="formula"]')).not.toBeNull()
		expect(document.querySelector("[data-sheet-name-box]")?.parentElement?.contains(alert)).toBe(false)
		expect(alert.closest("button, [tabindex]")).toBeNull()
		expect(alert.querySelector("button, [tabindex]")).toBeNull()
		expect(alert.className).toContain("top-0")

		// With the bar off only the cell shows the entry: the line keeps off the cells.
		try {
			act(() => {
				setFormulaBarShown(false)
			})

			const line = await screen.findByText(preview.previewSpreadsheetFormulaInvalid)

			expect(line.className).toContain("bottom-0")
			expect(line.className).not.toContain("top-0")
		} finally {
			act(() => {
				setFormulaBarShown(true)
			})
		}
	}, 30_000)

	it("keeps F6 in the File menu on a page of its own, with no dialog around the viewer", async () => {
		sheetBytes.current = await budget()
		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k8"
				alt="b.xlsx"
				editable
				saveRef={{ current: null }}
			/>
		)
		await screen.findByRole("grid", {}, { timeout: 5000 })
		fireEvent.click(await screen.findByRole("button", { name: "File" }))

		const item = (await screen.findAllByRole("menuitem"))[0]

		if (item === undefined) throw new Error("no menu item")

		act(() => {
			item.focus()
		})

		for (const shiftKey of [false, true]) {
			expect(fireEvent.keyDown(item, { key: "F6", shiftKey })).toBe(true)
			expect(document.activeElement).toBe(item)
		}
	}, 30_000)

	it("keeps an open entry from a save nobody asked for, and commits it for one the user asked for", async () => {
		sheetBytes.current = await budget()

		const saveRef = { current: null as ((options?: { readonly auto: boolean }) => Promise<SpreadsheetSnapshot>) | null }
		const onAutosave = vi.fn(() => true)

		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k6"
				alt="b.xlsx"
				editable
				saveRef={saveRef}
				onAutosave={onAutosave}
			/>
		)
		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await enter("B2", "500")
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		expect(autosave.input?.onAutosave?.()).toBe(true)

		const bar = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: preview.previewSpreadsheetCellContents })

		await act(async () => {
			bar.focus()
			await Promise.resolve()
		})
		fireEvent.change(bar, { target: { value: "12" } })
		onAutosave.mockClear()

		await expect(act(() => saveRef.current?.({ auto: true }) ?? Promise.resolve(null))).rejects.toMatchObject({
			name: "SaveRefusedError",
			silent: true
		})
		expect(bar.value).toBe("12")
		expect(document.activeElement).toBe(bar)
		// A timer that fires as the entry opens saves nothing and is asked for again.
		expect(autosave.input?.onAutosave?.()).toBe(false)
		expect(onAutosave).not.toHaveBeenCalled()

		const snapshot = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(await cellOf(snapshot.bytes, "xlsx", 2, 1)).toMatchObject({ text: "12" })
	}, 30_000)

	it("counts an entry still being checked as unsaved, and holds it in a save asked for meanwhile", async () => {
		sheetBytes.current = await budget()

		const host = hosts.current

		if (host === null) throw new Error("no sheet host")

		const open = host.open.bind(host)
		let answer = (): void => undefined
		const checked = new Promise<void>(resolve => {
			answer = resolve
		})

		// The check of an entry waits, as one behind a long recalculation does.
		vi.spyOn(host, "open").mockImplementation(async (...args) => {
			const result = await open(...args)

			if (result.kind === "opened") {
				const { session } = result
				const query = session.query.bind(session)

				vi.spyOn(session, "query").mockImplementation(async (...asked) => {
					if (asked[0] === "validation.check") await checked

					return await query(...asked)
				})
			}

			return result
		})

		const saveRef = { current: null as ((options?: { readonly auto: boolean }) => Promise<SpreadsheetSnapshot>) | null }
		const dirty = vi.fn()
		const onAutosave = vi.fn(() => true)

		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k-pending"
				alt="b.xlsx"
				editable
				saveRef={saveRef}
				onAutosave={onAutosave}
				onDirtyChange={dirty}
			/>
		)
		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		dirty.mockClear()
		await enter("B2", "500")
		await act(() => new Promise(resolve => setTimeout(resolve, 50)))
		// Unsaved from the first keystroke on, not clean between the entry's end and its answer.
		expect(dirty.mock.calls).toEqual([[true]])
		expect(autosave.input?.dirty).toBe(false)
		expect(autosave.input?.onAutosave?.()).toBe(false)
		expect(onAutosave).not.toHaveBeenCalled()
		await expect(act(() => saveRef.current?.({ auto: true }) ?? Promise.resolve(null))).rejects.toMatchObject({
			name: "SaveRefusedError",
			silent: true
		})

		const snapshot = await act(async () => {
			const saving = saveRef.current?.() ?? Promise.reject(new Error("no save"))

			answer()

			return await saving
		})

		expect(await cellOf(snapshot.bytes, "xlsx", 1, 1)).toMatchObject({ text: "500" })
		expect(dirty.mock.calls).toEqual([[true]])
	}, 30_000)

	it("keeps F6 in a dialog of the view, whose keys bubble to it through React", async () => {
		sheetBytes.current = await budget()
		render(
			<SheetViewer
				item={file("b.xlsx")}
				documentKey="k7"
				alt="b.xlsx"
				editable
				saveRef={{ current: null }}
			/>
		)

		const grid = await screen.findByRole("grid", {}, { timeout: 5000 })

		await enter("B2", "500")
		act(() => {
			grid.focus()
		})
		fireEvent.keyDown(grid, { key: "-", code: "Minus", ctrlKey: true })

		const dialog = await screen.findByRole("dialog", { name: preview.previewSheetDeleteDialogTitle })
		const option = within(dialog).getAllByRole("radio")[0]

		if (option === undefined) throw new Error("no option")

		act(() => {
			option.focus()
		})

		for (const shiftKey of [false, true]) {
			expect(fireEvent.keyDown(option, { key: "F6", shiftKey })).toBe(true)
			expect(dialog.contains(document.activeElement)).toBe(true)
		}
	}, 30_000)
})
