// @vitest-environment jsdom

import { useState, type ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { PdfDomDocument } from "@filen/office/react/pdf"
import { ComparePanel } from "@/features/pdf/compare/comparePanel"
import { PdfCommentsPanel } from "@/features/pdf/comments/pdfCommentsPanel"
import { RedactFindPanel } from "@/features/pdf/redact/redactPanel"
import { previewPdfRedaction } from "@/locales/en/previewPdf/redaction"
import { fakeToolContext } from "@/tests/support/pdfToolContext"
import "@/lib/i18n"

// A PDF tool's side panel beside the pages in the preview overlay, opened by a ribbon button that leaves the focus where
// it was: one that starts with a field puts the cursor there, and a closed one gives the pages the focus.

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: () => Promise.resolve(null),
	kvSetJson: () => Promise.resolve(),
	kvDelete: () => Promise.resolve()
}))

const settled = () => new Promise(resolve => setTimeout(resolve, 20))

afterEach(cleanup)

// The overlay holding the focus, with the pages and a button that opens what `panel` makes (given its way to close).
function viewer(panel: (close: () => void) => ReactNode) {
	function Viewer() {
		const [open, setOpen] = useState(false)

		return (
			<div
				role="dialog"
				tabIndex={-1}
			>
				<input aria-label="page" />
				<button
					onClick={() => {
						setOpen(true)
					}}
				>
					open
				</button>
				<div data-preview-surface="">
					<div
						className="fo-pdf-scroller"
						tabIndex={-1}
					/>
					{open
						? panel(() => {
								setOpen(false)
							})
						: null}
				</div>
			</div>
		)
	}

	const view = render(<Viewer />)

	screen.getByRole("dialog").focus()
	fireEvent.click(screen.getByRole("button", { name: "open" }))

	return { pages: view.container.querySelector(".fo-pdf-scroller") }
}

const SWAP = { subscribe: () => () => undefined, getSnapshot: () => ({ kind: "view" }) } as never

function find(close: () => void): ReactNode {
	return (
		<RedactFindPanel
			context={fakeToolContext({ swap: SWAP, finish: close })}
			document={{} as PdfDomDocument}
			active
			phone={false}
		/>
	)
}

function compare(close: () => void): ReactNode {
	return (
		<ComparePanel
			context={fakeToolContext({ swap: SWAP, finish: close })}
			document={{} as PdfDomDocument}
			active
			phone={false}
		/>
	)
}

function comments(close: () => void): ReactNode {
	return (
		<PdfCommentsPanel
			threads={[]}
			loaded
			failed={false}
			editable
			phone={false}
			open
			onClose={close}
			onSelect={() => undefined}
			onReply={() => Promise.resolve(true)}
			onEdit={() => Promise.resolve(true)}
			onDelete={() => Promise.resolve(true)}
			onSetState={() => Promise.resolve(true)}
		/>
	)
}

describe("a PDF side panel", () => {
	it("Find & redact starts with the cursor in the word field", async () => {
		viewer(find)
		await act(settled)

		expect(document.activeElement).toBe(screen.getByRole("textbox", { name: previewPdfRedaction.previewPdfFindRedactTermLabel }))
	})

	it.each([
		["Find & redact", find],
		["Compare", compare],
		["Comments", comments]
	])("%s gives the pages the focus when it closes, from its Close button or with it on the overlay", async (_name, panel) => {
		for (const focused of [true, false]) {
			const { pages } = viewer(panel)

			await act(settled)

			const close = screen.getByRole("button", { name: /^Close/u })

			;(focused ? close : screen.getByRole("dialog")).focus()
			fireEvent.click(close)
			await act(settled)

			expect(screen.queryByRole("button", { name: /^Close/u })).toBeNull()
			expect(document.activeElement).toBe(pages)
			cleanup()
		}
	})

	it("leaves the focus in a field the user went to when it closes", async () => {
		viewer(find)
		await act(settled)

		const field = screen.getByRole("textbox", { name: "page" })

		field.focus()
		fireEvent.click(screen.getByRole("button", { name: /^Close/u }))
		await act(settled)

		expect(document.activeElement).toBe(field)
	})
})
