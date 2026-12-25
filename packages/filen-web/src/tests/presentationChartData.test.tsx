// @vitest-environment happy-dom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { toast } from "sonner"
import { slideRef } from "@filen/office/core/presentation"
import type { SheetEvent, SheetRefusal } from "@filen/office/core/sheet"
import type { SheetGridModel } from "@filen/office/react/sheet"
import { ChartDataDialog } from "@/features/presentation/components/chartDataDialog"
import type { PresentationRibbonEditor } from "@/features/presentation/components/ribbon/tabs"
import "@/lib/i18n"

// Edit Data's dismissal: a press beside the dialog never closes it, Escape closes it at once while nothing was edited
// and asks first once a cell was, and Try again opens the chart's data again after it failed. The session's events reach
// the grid, and Apply closes only once the chart took every entry.

interface Entry {
	readonly text: string
	readonly invalid?: boolean
}

const grid = vi.hoisted(() => ({
	dirty: false,
	editing: null as Entry | null,
	emit: (_event: SheetEvent): void => undefined,
	refuse: null as ((refusal: SheetRefusal) => void) | null,
	handleEvent: vi.fn<(event: SheetEvent) => void>(),
	commitEditing: vi.fn<() => Promise<boolean>>(),
	entriesSent: () => Promise.resolve(true),
	save: vi.fn<() => Promise<{ ok: boolean; reason?: string; bytes?: Uint8Array }>>(),
	close: vi.fn<() => void>()
}))

vi.mock("@/providers/themeProvider", async importOriginal =>
	(await import("@/tests/support/sheetViewerHarness")).themeProviderMock(await importOriginal<object>())
)
vi.mock("@/features/spreadsheet/lib/sheetHosts", () => ({
	openSheet: (_bytes: Uint8Array, _options: object, onEvent: (event: SheetEvent) => void) => {
		grid.emit = onEvent
		onEvent({ type: "engine", state: "building" })

		return Promise.resolve({ kind: "opened", session: { close: grid.close, save: grid.save } })
	}
}))
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }))
vi.mock("@/features/spreadsheet/lib/sheetDigitWidth", () => ({ withWorkbookDigit: (result: unknown) => Promise.resolve(result) }))
// The grid as far as dismissal and Apply go: its document state, its open entry, and what it is told.
vi.mock("@filen/office/react/sheet", async importOriginal => {
	const snapshot = () => ({ state: { version: 0, dirty: grid.dirty, canUndo: false, canRedo: false }, editing: grid.editing })
	const model = {
		subscribe: () => () => undefined,
		getSnapshot: snapshot,
		handleEvent: grid.handleEvent,
		commitEditing: grid.commitEditing,
		entriesSent: grid.entriesSent,
		setRefusalHandler: (handler: typeof grid.refuse) => {
			grid.refuse = handler
		}
	} as unknown as SheetGridModel

	return {
		...(await importOriginal<Record<string, unknown>>()),
		createSheetGrid: () => model,
		useSheetGrid: () => snapshot(),
		SheetGrid: () => <div data-testid="grid" />
	}
})

const toastError = vi.mocked(toast.error)
const target = { slide: slideRef(256), id: 7 }

const command = vi.fn<() => Promise<{ ok: boolean; refusal?: string }>>()

function editorWith(chartData: () => Promise<unknown>): PresentationRibbonEditor {
	return { session: { chartData }, command } as unknown as PresentationRibbonEditor
}

const workbook = () => Promise.resolve({ workbook: { kind: "xlsx", bytes: new Uint8Array([1]) } })

function opened(chartData: () => Promise<unknown> = workbook): ReturnType<typeof vi.fn> {
	const onClose = vi.fn()

	render(
		<ChartDataDialog
			editor={editorWith(chartData)}
			target={target}
			onClose={onClose}
		/>
	)

	return onClose
}

function escape(): void {
	fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" })
}

// `detail` 0: from the keyboard; 1: the click that ends a press.
async function applied({ detail }: { detail: number } = { detail: 0 }): Promise<void> {
	await act(async () => {
		fireEvent.click(await screen.findByRole("button", { name: "Apply" }), { detail })
		await Promise.resolve()
	})
	await waitFor(() => {
		expect(screen.getByRole("button", { name: "Apply" })).toHaveProperty("disabled", false)
	})
}

beforeEach(() => {
	grid.commitEditing.mockResolvedValue(true)
	grid.save.mockResolvedValue({ ok: true, bytes: new Uint8Array([2]) })
	command.mockResolvedValue({ ok: true })
})

afterEach(() => {
	cleanup()
	vi.resetAllMocks()
	grid.dirty = false
	grid.editing = null
})

describe("ChartDataDialog dismissal", () => {
	it("stays open on a press outside it after a cell was edited", async () => {
		grid.dirty = true

		const onClose = opened()

		await screen.findByTestId("grid")
		await act(async () => {
			fireEvent.pointerDown(document.body)
			fireEvent.mouseDown(document.body)
			fireEvent.click(document.body)
			await Promise.resolve()
		})

		expect(onClose).not.toHaveBeenCalled()
	})

	it("closes at once on Escape when nothing was edited", async () => {
		const onClose = opened()

		await screen.findByTestId("grid")
		escape()

		expect(onClose).toHaveBeenCalledTimes(1)
		expect(screen.queryByRole("alertdialog")).toBeNull()
	})

	it("asks before Escape discards edited cells, and closes once discarded", async () => {
		grid.dirty = true

		const onClose = opened()

		await screen.findByTestId("grid")
		escape()

		const confirm = await screen.findByRole("alertdialog")

		expect(onClose).not.toHaveBeenCalled()

		fireEvent.click(confirm.querySelector("[data-slot=alert-dialog-action]") ?? confirm)

		await waitFor(() => {
			expect(onClose).toHaveBeenCalledTimes(1)
		})
	})

	it("opens the chart's data again from Try again after it failed", async () => {
		const chartData = vi.fn().mockRejectedValueOnce(new Error("gone")).mockImplementation(workbook)

		opened(chartData)
		fireEvent.click(await screen.findByRole("button", { name: "Try again" }))

		await screen.findByTestId("grid")
		expect(chartData).toHaveBeenCalledTimes(2)
	})
})

describe("ChartDataDialog session events", () => {
	it("hands the grid what the session told while opening and after, until it closes", async () => {
		opened()
		await screen.findByTestId("grid")

		expect(grid.handleEvent.mock.calls.map(([event]) => event)).toEqual([{ type: "engine", state: "building" }])

		act(() => {
			grid.emit({ type: "engine", state: "ready" })
		})

		expect(grid.handleEvent).toHaveBeenLastCalledWith({ type: "engine", state: "ready" })

		cleanup()
		grid.emit({ type: "engine", state: "failed" })

		expect(grid.handleEvent).toHaveBeenCalledTimes(2)
		expect(grid.close).toHaveBeenCalledTimes(1)
		expect(grid.refuse).toBeNull()
	})

	it("shows a session that died, with nothing to apply, and opens the data again from Try again", async () => {
		opened()
		await screen.findByTestId("grid")
		act(() => {
			grid.emit({ type: "failed", message: "the worker died" })
		})

		expect(screen.queryByTestId("grid")).toBeNull()
		expect(screen.getByRole("button", { name: "Apply" })).toHaveProperty("disabled", true)

		fireEvent.click(screen.getByRole("button", { name: "Try again" }))
		await screen.findByTestId("grid")

		expect(grid.close).toHaveBeenCalledTimes(1)
	})
})

describe("ChartDataDialog Apply", () => {
	it("hands the chart the saved workbook and closes", async () => {
		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(command).toHaveBeenCalledTimes(1)
		expect(onClose).toHaveBeenCalledTimes(1)
		expect(toastError).not.toHaveBeenCalled()
	})

	it("stays open on a formula the sheet cannot read, and says so", async () => {
		grid.commitEditing.mockImplementation(() => {
			grid.editing = { text: "=1+", invalid: true }

			return Promise.resolve(false)
		})

		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(grid.save).not.toHaveBeenCalled()
		expect(command).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
		expect(toastError.mock.calls).toEqual([[expect.stringContaining("formula can't be read"), { id: "sheet-entry-invalid" }]])
	})

	// The entry's own commit (the editor losing focus) answers only once the save was asked for.
	it("stays open when the entry reopens while the workbook saves", async () => {
		grid.save.mockImplementation(() => {
			grid.editing = { text: "=1+", invalid: true }

			return Promise.resolve({ ok: true, bytes: new Uint8Array([2]) })
		})

		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(command).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
		expect(toastError.mock.calls).toEqual([[expect.stringContaining("formula can't be read"), { id: "sheet-entry-invalid" }]])
	})

	it("stays open when an entry is refused while the workbook saves", async () => {
		grid.save.mockImplementationOnce(() => {
			grid.refuse?.({ reason: "arrayFormula" })

			return Promise.resolve({ ok: true, bytes: new Uint8Array([2]) })
		})

		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(command).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledTimes(1)
		expect(toastError).toHaveBeenCalledWith(expect.any(String), { id: "arrayFormula" })

		await applied()

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	// The press on Apply takes the focus from the entry, whose commit can be answered before the click.
	it("stays open when an entry is refused between the press and the click, and applies the rest at the next press", async () => {
		const onClose = opened()

		await screen.findByTestId("grid")
		await waitFor(() => {
			expect(grid.refuse).toBeTypeOf("function")
		})
		fireEvent.pointerDown(screen.getByRole("button", { name: "Apply" }))
		grid.refuse?.({ reason: "tableHeader" })
		await applied({ detail: 1 })

		expect(grid.save).not.toHaveBeenCalled()
		expect(command).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
		expect(toastError.mock.calls).toEqual([[expect.any(String), { id: "tableHeader" }]])

		fireEvent.pointerDown(screen.getByRole("button", { name: "Apply" }))
		await applied({ detail: 1 })

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	it("applies from the keyboard after a press that was let go beside the button", async () => {
		const onClose = opened()

		await screen.findByTestId("grid")
		await waitFor(() => {
			expect(grid.refuse).toBeTypeOf("function")
		})
		fireEvent.pointerDown(screen.getByRole("button", { name: "Apply" }))
		grid.refuse?.({ reason: "tableHeader" })
		await applied()

		expect(onClose).toHaveBeenCalledTimes(1)
	})

	// The shell tells every refusal but a deck that stopped being editable.
	it.each([
		["tooLarge", 0],
		["closed", 0],
		["viewOnly", 1]
	])("stays open when the deck refuses the data (%s), with %i messages of its own", async (refusal, told) => {
		command.mockResolvedValue({ ok: false, refusal })

		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(onClose).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledTimes(told)
	})

	it("says so when the workbook does not save", async () => {
		grid.save.mockResolvedValue({ ok: false, reason: "failed" })

		const onClose = opened()

		await screen.findByTestId("grid")
		await applied()

		expect(command).not.toHaveBeenCalled()
		expect(onClose).not.toHaveBeenCalled()
		expect(toastError).toHaveBeenCalledTimes(1)
	})
})
