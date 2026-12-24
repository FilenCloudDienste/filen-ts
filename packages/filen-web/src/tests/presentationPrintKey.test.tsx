// @vitest-environment jsdom

import { createElement, type ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react"
import type { SlideRef } from "@filen/office/core/presentation"
import type { OpenInfo, PresentationSessionApi } from "@filen/office/dom/presentation"

// Print over an open deck: Mod+P and File ▸ Print… open the print dialog where printing is offered (its layout, slides,
// hidden slides, grayscale and frame choices), the key taken anyway where it is not (the browser's own print never runs
// from the keyboard), with a notice where downloads are disallowed; while a deck is open, the print stylesheet hides
// the app from the browser's own print.

const mocks = vi.hoisted(() => ({
	toast: Object.assign(vi.fn(), { loading: vi.fn(), dismiss: vi.fn(), error: vi.fn(), info: vi.fn() }),
	printDeck: vi.fn((_job: { readonly signal: AbortSignal }) => Promise.resolve())
}))

vi.mock("sonner", () => ({ toast: mocks.toast }))
vi.mock("@/lib/keymap/registry", () => ({ isRecordingCombo: () => false, useComboFor: () => "mod+p" }))
vi.mock("@/features/presentation/print/printDeck", () => ({ printDeck: mocks.printDeck }))

const { usePresentationPrint, usePresentationPrintHost, usePresentationPrintSlide } =
	await import("@/features/presentation/print/usePresentationPrint")
const { DEFAULT_PRINT_FORM, printLayout, printSheets, printedSlides } =
	await import("@/features/presentation/print/presentationPrint.logic")
const { PresentationPrintDialog } = await import("@/features/presentation/print/presentationPrintDialog")
const { PreviewDownloadableProvider } = await import("@/features/preview/lib/accessMode")
await import("@/lib/i18n")

const SESSION = {} as PresentationSessionApi
const SLIDES = [
	{ ref: 1 as SlideRef, hidden: false },
	{ ref: 2 as SlideRef, hidden: true },
	{ ref: 3 as SlideRef, hidden: false }
]
const INFO = {
	slides: SLIDES,
	size: { cx: 9144000, cy: 5143500 },
	notesSize: { cx: 6858000, cy: 9144000 }
} as unknown as OpenInfo

function pressModP(target: HTMLElement = document.body): KeyboardEvent {
	const event = new KeyboardEvent("keydown", { key: "p", code: "KeyP", ctrlKey: true, metaKey: true, bubbles: true, cancelable: true })

	act(() => {
		target.dispatchEvent(event)
	})

	return event
}

function wrapper(downloadable: boolean) {
	return ({ children }: { children: ReactNode }) => createElement(PreviewDownloadableProvider, { downloadable, children })
}

// The deck's host, and a File menu's Print… naming slide 1 (absent where printing is not offered).
function Host({ current }: { current?: SlideRef }) {
	const dialog = usePresentationPrintHost(SESSION, INFO)
	const print = usePresentationPrint(SESSION, INFO)

	usePresentationPrintSlide(SESSION, current)

	return createElement(
		"div",
		null,
		print === undefined
			? null
			: createElement(
					"button",
					{
						type: "button",
						onClick: () => {
							print(1 as SlideRef)
						}
					},
					"File print"
				),
		dialog
	)
}

beforeEach(() => {
	vi.clearAllMocks()
})

afterEach(() => {
	cleanup()
	document.body.replaceChildren()
})

describe("the slides a print takes", () => {
	it("takes the shown slides, hidden ones on request, the current one even when hidden, typed numbers over every slide", () => {
		expect(printedSlides(DEFAULT_PRINT_FORM, SLIDES, 1 as SlideRef)).toEqual([1, 3])
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, hidden: true }, SLIDES, undefined)).toEqual([1, 2, 3])
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "current" }, SLIDES, 2 as SlideRef)).toEqual([2])
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "current" }, SLIDES, undefined)).toBeNull()
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "range", range: "2-3" }, SLIDES, undefined)).toEqual([3])
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "range", range: "3, 1" }, SLIDES, undefined)).toEqual([1, 3])
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "range", range: "2" }, SLIDES, undefined)).toBeNull()
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "range", range: "4" }, SLIDES, undefined)).toBeNull()
		expect(printedSlides({ ...DEFAULT_PRINT_FORM, scope: "range", range: "x" }, SLIDES, undefined)).toBeNull()
	})

	it("lays out slides, notes pages or handouts, a handout sheet holding its slides per page", () => {
		expect(printLayout(DEFAULT_PRINT_FORM)).toEqual({ kind: "slides" })
		expect(printLayout({ ...DEFAULT_PRINT_FORM, what: "notes" })).toEqual({ kind: "notes" })
		expect(printLayout({ ...DEFAULT_PRINT_FORM, what: "handouts", perPage: 3 })).toEqual({ kind: "handouts", perPage: 3 })
		expect(printSheets({ ...DEFAULT_PRINT_FORM, what: "handouts", perPage: 4 }, 9)).toBe(3)
		expect(printSheets({ ...DEFAULT_PRINT_FORM, what: "notes" }, 9)).toBe(9)
	})
})

describe("print over an open deck", () => {
	it("opens the print dialog on Mod+P, which prints the shown slides as full pages, the browser's print never running", async () => {
		render(createElement(Host, { current: 3 as SlideRef }), { wrapper: wrapper(true) })

		expect(pressModP().defaultPrevented).toBe(true)
		expect(mocks.printDeck).not.toHaveBeenCalled()
		expect(await screen.findByRole("dialog")).toBeTruthy()
		expect(screen.getByText("Current slide (3)")).toBeTruthy()
		expect(screen.getByText("Print hidden slides")).toBeTruthy()

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Print…" }))
			await Promise.resolve()
		})

		expect(mocks.printDeck).toHaveBeenCalledOnce()
		expect(mocks.printDeck).toHaveBeenCalledWith(
			expect.objectContaining({
				session: SESSION,
				slides: [1, 3],
				size: INFO.size,
				notesSize: INFO.notesSize,
				layout: { kind: "slides" },
				grayscale: false,
				frame: false
			})
		)
		expect(mocks.toast.info).not.toHaveBeenCalled()
	})

	it("turns off every choice, the layout and slides per page included, while the slides are prepared", async () => {
		mocks.printDeck.mockImplementationOnce(() => new Promise<void>(() => undefined))
		render(createElement(Host, { current: 3 as SlideRef }), { wrapper: wrapper(true) })
		pressModP()
		await screen.findByRole("dialog")

		const layout = screen.getByRole("combobox", { name: "Print layout" })

		expect(layout.matches(":disabled")).toBe(false)

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Print…" }))
			await Promise.resolve()
		})

		expect(screen.getByRole("combobox", { name: "Print layout" }).matches(":disabled")).toBe(true)
	})

	it("leaves a print being prepared alone when Mod+P is pressed again", async () => {
		mocks.printDeck.mockImplementationOnce(() => new Promise<void>(() => undefined))
		render(createElement(Host, { current: 3 as SlideRef }), { wrapper: wrapper(true) })
		pressModP()

		const dialog = await screen.findByRole("dialog")

		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Print…" }))
			await Promise.resolve()
		})
		expect(pressModP().defaultPrevented).toBe(true)

		expect(mocks.printDeck).toHaveBeenCalledOnce()
		expect(mocks.printDeck.mock.calls[0]?.[0].signal.aborted).toBe(false)
		expect(screen.getByRole("dialog")).toBe(dialog)
	})

	it("takes Mod+P from the open dialog's radio buttons, the dialog staying", async () => {
		render(createElement(Host), { wrapper: wrapper(true) })
		pressModP()

		const dialog = await screen.findByRole("dialog")

		expect(pressModP(screen.getByRole("radio", { name: "All slides" })).defaultPrevented).toBe(true)
		expect(screen.getByRole("dialog")).toBe(dialog)
	})

	it("opens the dialog from the File menu's Print… with the slide it names as the current one", async () => {
		render(createElement(Host), { wrapper: wrapper(true) })

		fireEvent.click(screen.getByRole("button", { name: "File print" }))
		expect(await screen.findByText("Current slide (1)")).toBeTruthy()
	})

	it("is taken and refused with a notice where downloads are disallowed, and offers no Print…", () => {
		render(createElement(Host), { wrapper: wrapper(false) })

		expect(pressModP().defaultPrevented).toBe(true)
		expect(screen.queryByRole("button", { name: "File print" })).toBeNull()
		expect(screen.queryByRole("dialog")).toBeNull()
		expect(mocks.toast.info).toHaveBeenCalledWith("The link's owner doesn't allow downloads, so the slides can't be printed.")
	})

	it("is taken while the deck is still opening", () => {
		renderHook(() => usePresentationPrintHost(undefined, undefined), { wrapper: wrapper(true) })

		expect(pressModP().defaultPrevented).toBe(true)
		expect(mocks.printDeck).not.toHaveBeenCalled()
	})

	it("marks the document while a deck is open, for the print stylesheet", () => {
		const hook = renderHook(() => usePresentationPrintHost(SESSION, INFO), { wrapper: wrapper(false) })

		expect(document.documentElement.hasAttribute("data-fo-pptx-open")).toBe(true)
		hook.unmount()
		expect(document.documentElement.hasAttribute("data-fo-pptx-open")).toBe(false)
	})
})

describe("the print dialog's Save as PDF", () => {
	afterEach(cleanup)

	it("exports the layout and the slides chosen, and waits while print-only choices are on", () => {
		const onSavePdf = vi.fn()
		const onClose = vi.fn()

		render(createElement(PresentationPrintDialog, { session: SESSION, info: INFO, current: undefined, onSavePdf, onClose }))

		const save = (): HTMLButtonElement => screen.getByRole("button", { name: "Save as PDF" })

		fireEvent.change(screen.getByRole("textbox", { name: "Slide numbers to print" }), { target: { value: "2-3" } })
		fireEvent.click(screen.getByRole("switch", { name: "Grayscale" }))
		expect(save().disabled).toBe(true)
		fireEvent.click(screen.getByRole("switch", { name: "Grayscale" }))
		fireEvent.click(save())

		// Hidden slide 2 is left out unless hidden slides are asked for.
		expect(onSavePdf).toHaveBeenCalledWith({ layout: "slides", includeHidden: false, slides: [3] })
		expect(onClose).toHaveBeenCalled()
	})
})
