// @vitest-environment jsdom

import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react"
import type { PdfDomDocument } from "@filen/office/react/pdf"

// Mod+P over a PDF: the print dialog where printing is offered, taken anyway where it is not (the browser's own print
// never runs from the keyboard), with a notice saying why.

const mocks = vi.hoisted(() => ({
	toast: Object.assign(vi.fn(), { loading: vi.fn(), dismiss: vi.fn(), error: vi.fn(), info: vi.fn() }),
	signals: [] as AbortSignal[]
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/keymap/registry", () => ({ isRecordingCombo: () => false, useComboFor: () => "mod+p" }))
// A print whose pages are never ready.
vi.mock("@/features/pdf/print/pdfPrint", () => ({
	printPdf: ({ signal }: { signal: AbortSignal }) => {
		mocks.signals.push(signal)

		return new Promise<void>(() => undefined)
	}
}))

const { usePdfPrint } = await import("@/features/pdf/print/usePdfPrint")
const { PreviewDownloadableProvider } = await import("@/features/preview/lib/accessMode")
await import("@/lib/i18n")

function documentWith(flags: ReadonlySet<number> | null): PdfDomDocument {
	return {
		numPages: 3,
		getPermissions: () => Promise.resolve(flags),
		getPage: () => Promise.resolve({ getViewport: () => ({ width: 595, height: 842 }) })
	} as unknown as PdfDomDocument
}

function pressModP(target: HTMLElement = document.body): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true })

	target.dispatchEvent(event)

	return event
}

function wrapper(downloadable: boolean) {
	return ({ children }: { children: ReactNode }) => createElement(PreviewDownloadableProvider, { downloadable, children })
}

const PDF = documentWith(null)

function Host() {
	return usePdfPrint({ document: PDF, current: 1, size: 1000 }).dialog
}

async function openDialog(): Promise<HTMLElement> {
	render(createElement(Host), { wrapper: wrapper(true) })
	await act(() => Promise.resolve())
	act(() => {
		pressModP()
	})

	return screen.findByRole("dialog")
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.signals.length = 0
})

afterEach(() => {
	cleanup()
	document.body.replaceChildren()
})

describe("Mod+P over a PDF", () => {
	it("opens the print dialog where printing is offered", async () => {
		const pdf = documentWith(null)
		const { result } = renderHook(() => usePdfPrint({ document: pdf, current: 1, size: 1000 }), { wrapper: wrapper(true) })

		await waitFor(() => {
			expect(result.current.open).toBeDefined()
		})
		act(() => {
			expect(pressModP().defaultPrevented).toBe(true)
		})
		expect(result.current.dialog).not.toBeNull()
		expect(mocks.toast.info).not.toHaveBeenCalled()
	})

	it("is taken and refused with a notice where downloads are disallowed", async () => {
		const pdf = documentWith(null)
		const { result } = renderHook(() => usePdfPrint({ document: pdf, current: 1, size: 1000 }), { wrapper: wrapper(false) })

		await act(() => Promise.resolve())
		expect(pressModP().defaultPrevented).toBe(true)
		expect(result.current.open).toBeUndefined()
		expect(mocks.toast.info).toHaveBeenCalledWith("The link's owner doesn't allow downloads, so this PDF can't be printed.")
	})

	it("is taken and refused with a notice where the author turned printing off", async () => {
		const pdf = documentWith(new Set([0x10]))
		const { result } = renderHook(() => usePdfPrint({ document: pdf, current: 1, size: 1000 }), {
			wrapper: wrapper(true)
		})

		await waitFor(() => {
			expect(pressModP().defaultPrevented).toBe(true)
			expect(mocks.toast.info).toHaveBeenCalledWith("The document's author doesn't allow printing it.")
		})
		expect(result.current.open).toBeUndefined()
	})
	it("leaves a print being prepared alone when pressed again", async () => {
		const dialog = await openDialog()

		fireEvent.click(screen.getByRole("button", { name: "Print…" }))
		expect(mocks.signals).toHaveLength(1)
		act(() => {
			expect(pressModP().defaultPrevented).toBe(true)
		})

		expect(mocks.signals.map(signal => signal.aborted)).toEqual([false])
		expect(screen.getByRole("dialog")).toBe(dialog)
	})

	it("keeps the choices of the open dialog when pressed again", async () => {
		const dialog = await openDialog()
		const range = screen.getByRole<HTMLInputElement>("textbox")

		fireEvent.change(range, { target: { value: "2-3" } })
		act(() => {
			expect(pressModP(range).defaultPrevented).toBe(true)
		})

		expect(screen.getByRole("dialog")).toBe(dialog)
		expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("2-3")
	})

	it("is taken from the dialog's radio buttons too", async () => {
		const dialog = await openDialog()

		act(() => {
			expect(pressModP(screen.getByRole("radio", { name: "All" })).defaultPrevented).toBe(true)
		})

		expect(screen.getByRole("dialog")).toBe(dialog)
	})

	it("opens a fresh dialog once the last one closed", async () => {
		await openDialog()
		fireEvent.change(screen.getByRole("textbox"), { target: { value: "2-3" } })
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})

		act(() => {
			pressModP()
		})
		await screen.findByRole("dialog")

		expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe("")
	})
})
