// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import "@/lib/i18n"
import { previewPdfForms } from "@/locales/en/previewPdf/forms"
import { PdfFormNotices } from "@/features/pdf/forms/formNotices"

// The form banner's Fill in button: the first field to fill, on whatever page it is, its controls mounting only once
// that page is shown.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

afterEach(() => {
	cleanup()
	document.body.replaceChildren()
})

// A field as pdf.js's getFieldObjects gives it (`page`: 0-based).
function field(page: number, extra: Record<string, unknown> = {}) {
	return { id: `${String(page + 20)}R`, type: "text", page, editable: true, hidden: false, password: false, ...extra }
}

function pdf(fields: readonly object[]) {
	const getFieldObjects = vi.fn(() => Promise.resolve(new Map(fields.map((object, index) => [`f${String(index)}`, [object]]))))
	const pdfDocument = {
		numPages: 5,
		getMetadata: () => Promise.resolve({ info: { IsAcroFormPresent: true } }),
		getFieldObjects
	} as unknown as PdfDomDocument

	return { pdfDocument, getFieldObjects }
}

function control(page: number, attributes: Record<string, string> = {}): HTMLInputElement {
	const input = document.createElement("input")

	input.setAttribute("data-pdf-field", "")

	for (const [name, value] of Object.entries(attributes)) input.setAttribute(name, value)

	document.querySelector(`[data-page="${String(page)}"]`)?.append(input)

	return input
}

async function mount(fields: readonly object[]) {
	const scroller = document.createElement("div")

	for (let page = 1; page <= 5; page++) {
		const slot = document.createElement("div")

		slot.dataset["page"] = String(page)
		scroller.append(slot)
	}

	document.body.append(scroller)

	const scrollTo = vi.spyOn(scroller, "scrollTo")
	const onGoToPage = vi.fn()
	const { pdfDocument, getFieldObjects } = pdf(fields)
	const notices = (shown: PdfDomDocument) => (
		<PdfFormNotices
			document={shown}
			snapshot={null}
			scrollerRef={{ current: scroller }}
			onGoToPage={onGoToPage}
		/>
	)
	const view = render(notices(pdfDocument))
	const button = await screen.findByRole("button", { name: previewPdfForms.previewPdfFormBannerFocus })

	return {
		button,
		getFieldObjects,
		onGoToPage,
		scrollTo,
		scroller,
		unmount: view.unmount,
		show: (shown: PdfDomDocument) => {
			view.rerender(notices(shown))
		}
	}
}

// Lets the lookup, the jump and the page's mutations through.
async function settle(): Promise<void> {
	await act(() => new Promise(resolve => setTimeout(resolve, 5)))
}

describe("the form banner's Fill in", () => {
	it("goes to the first page with a field and focuses its control once it is there", async () => {
		const { button, onGoToPage, scrollTo } = await mount([field(4), field(3, { type: "checkbox" })])

		fireEvent.click(button)
		await settle()

		expect(onGoToPage.mock.calls).toEqual([[4]])
		expect(scrollTo).not.toHaveBeenCalled()

		// Another page's control, still mounted or mounting, is not the one.
		control(2)

		const readOnly = control(4, { readonly: "" })
		const wanted = control(4)

		await settle()
		expect(document.activeElement).not.toBe(readOnly)
		expect(document.activeElement).toBe(wanted)
	})

	it("focuses a control already shown without looking further", async () => {
		const { button, getFieldObjects, onGoToPage } = await mount([field(0)])
		const shown = control(2)

		fireEvent.click(button)

		expect(document.activeElement).toBe(shown)
		await settle()
		expect(getFieldObjects).not.toHaveBeenCalled()
		expect(onGoToPage).not.toHaveBeenCalled()
	})

	it("stays where it is when the form has nothing to fill", async () => {
		const { button, onGoToPage, scrollTo } = await mount([
			field(0, { type: "button" }),
			field(1, { type: "signature", editable: undefined }),
			field(1, { hidden: true }),
			field(2, { editable: false }),
			field(2, { password: true }),
			field(3, { type: "" }),
			field(-1)
		])

		fireEvent.click(button)
		await settle()

		expect(onGoToPage).not.toHaveBeenCalled()
		expect(scrollTo).not.toHaveBeenCalled()
	})

	it("leaves the focus alone once the user scrolls or moves it", async () => {
		const { button, scroller } = await mount([field(4)])
		const elsewhere = document.createElement("input")

		document.body.append(elsewhere)

		for (const interrupt of [
			() => {
				fireEvent.wheel(scroller)
			},
			() => {
				elsewhere.focus()
			}
		]) {
			fireEvent.click(button)
			await settle()
			interrupt()

			const late = control(5)

			await settle()
			expect(document.activeElement).not.toBe(late)
			late.remove()
		}
	})

	it("is dropped when the banner goes or shows another document", async () => {
		const first = await mount([field(4)])

		fireEvent.click(first.button)
		first.show(pdf([]).pdfDocument)
		await settle()
		expect(first.onGoToPage).not.toHaveBeenCalled()

		first.show(pdf([field(4)]).pdfDocument)
		await settle()
		fireEvent.click(screen.getByRole("button", { name: previewPdfForms.previewPdfFormBannerFocus }))
		await settle()
		expect(first.onGoToPage.mock.calls).toEqual([[5]])
		first.unmount()

		const late = control(5)

		await settle()
		expect(document.activeElement).not.toBe(late)
	})
})
