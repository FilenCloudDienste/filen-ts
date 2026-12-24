// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { writeXlsx } from "hucre/xlsx"
import { inThreadSheetHost } from "@filen/office/dom/sheet"
import type { SpreadsheetSaveSource } from "@/features/spreadsheet/save/sheetSave.logic"
import { registerAllActions } from "@/lib/keymap/actions"
import { preview } from "@/locales/en/preview"
import { officeSettingsView } from "@/tests/support/officeSettingsView"
import { file, sheetBytes, stubSheetCanvas } from "@/tests/support/sheetViewerHarness"

// Text typed in a note or comment of the spreadsheet viewer counts as unsaved until it is in the workbook, and a save
// takes a changed note along.

const { hosts } = vi.hoisted(() => {
	// This realm's arrays, which the save tells from streamed parts: jsdom's TextEncoder answers in its own.
	globalThis.TextEncoder = class extends TextEncoder {
		override encode(text?: string): Uint8Array<ArrayBuffer> {
			return new Uint8Array(super.encode(text))
		}
	}

	return { hosts: { current: null as ReturnType<typeof import("@filen/office/dom/sheet").inThreadSheetHost> | null } }
})

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)
vi.mock("@/features/preview/hooks/usePreviewBytes", async () => (await import("@/tests/support/sheetViewerHarness")).previewBytesMock())
vi.mock("@/features/spreadsheet/lib/sheetHosts", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/spreadsheet/lib/sheetHosts")>()),
	openSheet: (...args: Parameters<ReturnType<typeof inThreadSheetHost>["open"]>) => {
		if (hosts.current === null) throw new Error("no sheet host")

		return hosts.current.open(...args)
	}
}))
vi.mock("@/features/office/lib/officeSettings", async importOriginal => ({
	...(await importOriginal<typeof import("@/features/office/lib/officeSettings")>()),
	useOfficeSettings: () => officeSettingsView({ authorName: "Jan", autosave: false }),
	ensureAuthorName: () => Promise.resolve("Jan")
}))

registerAllActions()

const { SheetViewer } = await import("@/features/spreadsheet/sheetViewer")

beforeEach(() => {
	hosts.current = inThreadSheetHost()
	stubSheetCanvas()
})

afterEach(() => {
	hosts.current?.dispose()
	hosts.current = null
})

async function noteOf(saved: Uint8Array): Promise<string | null> {
	const host = inThreadSheetHost()
	const opened = await host.open(saved.slice(), { kind: "xlsx" }, () => undefined)

	if (opened.kind !== "opened") throw new Error(opened.kind)

	const note = await opened.session.query("note.get", { sheet: opened.info.activeSheet, row: 0, col: 0 })

	host.dispose()

	return note?.text ?? null
}

describe("text typed in the spreadsheet viewer's notes", () => {
	it("counts as unsaved, and a save writes a changed note", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "One", rows: [["a"]] }] })

		const saveRef = { current: null as SpreadsheetSaveSource | null }
		const dirty = vi.fn()

		render(
			<SheetViewer
				item={file("n.xlsx")}
				documentKey="k"
				alt="n.xlsx"
				editable
				saveRef={saveRef}
				onDirtyChange={dirty}
			/>
		)

		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		fireEvent.keyDown(screen.getByRole("grid"), { key: "F2", code: "F2", shiftKey: true })

		// By label: without layout the card has no place beside its cell and stays hidden.
		const field = await screen.findByLabelText(preview.previewSheetNoteText, {}, { timeout: 20_000 })

		expect(dirty).not.toHaveBeenCalledWith(true)
		fireEvent.change(field, { target: { value: "to keep" } })
		expect(dirty).toHaveBeenLastCalledWith(true)

		const saved = await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))

		expect(await noteOf(saved.bytes)).toBe("to keep")
		await act(() => saved.commit())
		await waitFor(() => {
			expect(dirty).toHaveBeenLastCalledWith(false)
		})
		// Still typed in: what comes next belongs in the note, not in the cell under it.
		expect(field.isConnected).toBe(true)
		fireEvent.change(field, { target: { value: "to keep, and more" } })
		expect(dirty).toHaveBeenLastCalledWith(true)
		expect(await noteOf((await act(() => saveRef.current?.() ?? Promise.reject(new Error("no save")))).bytes)).toBe("to keep, and more")
	}, 60_000)

	it("refuses a save of a workbook with nothing changed but a comment not posted yet, and keeps the text", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "One", rows: [["a"]] }] })

		const saveRef = { current: null as SpreadsheetSaveSource | null }
		const dirty = vi.fn()

		render(
			<SheetViewer
				item={file("c.xlsx")}
				documentKey="k"
				alt="c.xlsx"
				editable
				saveRef={saveRef}
				onDirtyChange={dirty}
			/>
		)

		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		fireEvent.contextMenu(screen.getByRole("grid"))
		fireEvent.click(await screen.findByRole("menuitem", { name: preview.previewSheetCommentNew }))

		const field = await screen.findByLabelText<HTMLTextAreaElement>(preview.previewSheetCommentPlaceholder, {}, { timeout: 20_000 })

		fireEvent.change(field, { target: { value: "hello" } })
		expect(dirty).toHaveBeenLastCalledWith(true)

		const refusal = (auto: boolean, leaving = false): Promise<unknown> =>
			act(() =>
				(saveRef.current?.({ auto, leaving }) ?? Promise.resolve(null)).then(
					() => null,
					(error: unknown) => error
				)
			)

		expect(await refusal(false)).toMatchObject({ messageKey: "previewSheetTextUnsent", silent: false })
		expect(await refusal(true)).toMatchObject({ messageKey: "previewSheetTextUnsent", silent: true })

		// Its cell is off screen here (no layout): a save the user asked for gives the field the keyboard, an autosave leaves
		// it where it is.
		const frame = async (): Promise<void> => {
			await act(async () => {
				await new Promise(resolve => {
					requestAnimationFrame(resolve)
				})
			})
		}

		await frame()
		field.blur()
		await refusal(true)
		await frame()
		expect(document.activeElement).not.toBe(field)
		await refusal(false)
		await frame()
		expect(document.activeElement).toBe(field)
		expect(field.isConnected).toBe(true)
		expect(field.value).toBe("hello")
		expect(dirty).toHaveBeenLastCalledWith(true)

		// With a cell changed too, a save leaves the text in its card; one the view is replaced after would drop it.
		const bar = screen.getByRole("textbox", { name: preview.previewSpreadsheetCellContents })

		fireEvent.focus(bar)
		fireEvent.change(bar, { target: { value: "changed" } })

		expect(await refusal(false, true)).toMatchObject({ messageKey: "previewSheetTextUnsent", silent: false })
		expect(await refusal(false)).toBeNull()
		expect(field.value).toBe("hello")
	}, 60_000)

	it("writes a changed note into a copy the view is replaced after", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "One", rows: [["a"]] }] })

		const saveRef = { current: null as SpreadsheetSaveSource | null }

		render(
			<SheetViewer
				item={file("r.xlsx")}
				documentKey="k"
				alt="r.xlsx"
				editable
				saveRef={saveRef}
			/>
		)
		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		fireEvent.keyDown(screen.getByRole("grid"), { key: "F2", code: "F2", shiftKey: true })
		fireEvent.change(await screen.findByLabelText(preview.previewSheetNoteText, {}, { timeout: 20_000 }), {
			target: { value: "to keep" }
		})

		const saved = await act(() => saveRef.current?.({ auto: false, leaving: true }) ?? Promise.reject(new Error("no save")))

		expect(await noteOf(saved.bytes)).toBe("to keep")
	}, 60_000)

	it("saves with the save keys pressed in a card, and keeps the browser's own save away", async () => {
		sheetBytes.current = await writeXlsx({ sheets: [{ name: "One", rows: [["a"]] }] })

		const saveRef = { current: null as SpreadsheetSaveSource | null }
		const requestSave = vi.fn(() => Promise.resolve(true))

		render(
			<SheetViewer
				item={file("s.xlsx")}
				documentKey="k"
				alt="s.xlsx"
				editable
				saveRef={saveRef}
				requestSave={requestSave}
			/>
		)
		await screen.findByRole("textbox", { name: preview.previewSpreadsheetCellContents })
		await waitFor(() => {
			expect(saveRef.current).not.toBeNull()
		})
		fireEvent.keyDown(screen.getByRole("grid"), { key: "F2", code: "F2", shiftKey: true })

		const field = await screen.findByLabelText(preview.previewSheetNoteText, {}, { timeout: 20_000 })

		expect(fireEvent.keyDown(field, { key: "s", code: "KeyS" })).toBe(true)
		expect(requestSave).not.toHaveBeenCalled()
		expect(fireEvent.keyDown(field, { key: "s", code: "KeyS", ctrlKey: true })).toBe(false)
		expect(requestSave).toHaveBeenCalledOnce()
		// Held down, they ask once.
		expect(fireEvent.keyDown(field, { key: "s", code: "KeyS", ctrlKey: true, repeat: true })).toBe(false)
		expect(requestSave).toHaveBeenCalledOnce()
	}, 60_000)
})
