// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import type { PdfToolContext } from "@/features/pdf/tools/registry"
import { preview } from "@/locales/en/preview"
import { fakeToolContext } from "@/tests/support/pdfToolContext"

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))
vi.mock("@/features/pdf/session/useToolSession", () => ({ useToolSession: () => ({ session: null }) }))
vi.mock("@filen/office/react/pdfedit", async importOriginal => ({
	...(await importOriginal<typeof import("@filen/office/react/pdfedit")>()),
	usePdfEditSession: () => ({ state: { form: { xfa: "none", fields: 0 }, pageCount: 1 } })
}))

const { PrepareFormBar } = await import("@/features/pdf/forms/prepareFormBar")
const { prepareFormStore } = await import("@/features/pdf/forms/prepareForm.logic")

// Prepare form's bar: a kind of field chosen from the keyboard moves the focus to the pages, where Enter places it; a
// click with the pointer, or switching the kind off, leaves the focus on the bar.

afterEach(cleanup)

function mount(): { context: PdfToolContext; pages: HTMLElement; text: HTMLElement } {
	const context = fakeToolContext({ activeTool: "forms.prepare" })

	render(
		<div data-preview-surface="">
			<PrepareFormBar
				context={context}
				document={{} as never}
				active
				phone={false}
			/>
			<div
				data-testid="pages"
				className="fo-pdf-scroller"
				tabIndex={-1}
			/>
		</div>
	)

	const text = screen.getByRole("button", { name: preview.previewPdfFormDesignText })

	text.focus()

	return { context, pages: screen.getByTestId("pages"), text }
}

describe("choosing a kind of field", () => {
	it("from the keyboard gives the pages the focus, where Enter places it, and keeps the selection", () => {
		const { context, pages, text } = mount()
		const store = prepareFormStore(context.swap)

		act(() => {
			store.set({ kind: null, selected: { page: 0, id: 7 } })
		})
		fireEvent.click(text, { detail: 0 })

		expect(store.get()).toEqual({ kind: "text", selected: { page: 0, id: 7 } })
		expect(document.activeElement).toBe(pages)
	})

	it("with the pointer leaves the focus and the selection", () => {
		const { context, text } = mount()
		const store = prepareFormStore(context.swap)

		act(() => {
			store.set({ kind: null, selected: { page: 0, id: 7 } })
		})
		fireEvent.click(text, { detail: 1 })

		expect(store.get()).toEqual({ kind: "text", selected: { page: 0, id: 7 } })
		expect(document.activeElement).toBe(text)
	})

	it("off again from the keyboard leaves the focus on the bar", () => {
		const { context, text } = mount()
		const store = prepareFormStore(context.swap)

		act(() => {
			store.set({ kind: "text", selected: null })
		})
		text.focus()
		fireEvent.click(text, { detail: 0 })

		expect(store.get().kind).toBeNull()
		expect(document.activeElement).toBe(text)
	})
})
