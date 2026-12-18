// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { useState } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetPasteSpecial } from "@filen/office/core/sheet"
import "@/lib/i18n"
import { common } from "@/locales/en/common"
import { preview } from "@/locales/en/preview"
import { PasteSpecialDialog } from "@/features/spreadsheet/clipboard/pasteSpecialDialog"

// The Paste Special dialog: what of the copy is pasted, an operation for contents only, skip blanks and transpose
// where they apply, Paste link, what only the session's own copy holds offered with one only, and Excel's defaults
// each time it opens.

afterEach(() => {
	cleanup()
})

type Pasted = ReturnType<typeof vi.fn<(special: SheetPasteSpecial) => void>>

// The dialog as a host keeps it: open until it asks to close, reopened by the test's button.
function Host({ onPaste, ownCopy }: { onPaste: (special: SheetPasteSpecial) => void; ownCopy: boolean }) {
	const [open, setOpen] = useState(true)

	return (
		<>
			<button
				type="button"
				onClick={() => {
					setOpen(true)
				}}
			>
				reopen
			</button>
			<PasteSpecialDialog
				open={open}
				ownCopy={ownCopy}
				onPaste={onPaste}
				onClose={() => {
					setOpen(false)
				}}
			/>
		</>
	)
}

function mount(ownCopy = true): Pasted {
	const onPaste = vi.fn<(special: SheetPasteSpecial) => void>()

	render(
		<Host
			onPaste={onPaste}
			ownCopy={ownCopy}
		/>
	)

	return onPaste
}

function pick(name: string): void {
	fireEvent.click(screen.getByRole("radio", { name }))
}

function tick(name: string): void {
	fireEvent.click(screen.getByLabelText(name))
}

function confirm(): void {
	fireEvent.click(screen.getByRole("button", { name: preview.previewSheetPasteSpecialConfirm }))
}

function reopen(): void {
	fireEvent.click(screen.getByRole("button", { name: "reopen", hidden: true }))
}

describe("the Paste Special dialog", () => {
	it("pastes all by default, with no operation, blanks pasted and nothing transposed", () => {
		const onPaste = mount()

		confirm()

		expect(onPaste).toHaveBeenCalledWith({ paste: "all", operation: "none", skipBlanks: false, transpose: false })
	})

	it("combines contents with an operation, skipping blanks and transposing", () => {
		const onPaste = mount()

		pick(preview.previewSheetPasteSpecialValues)
		pick(preview.previewSheetPasteSpecialMultiply)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		tick(preview.previewSheetPasteSpecialTranspose)
		confirm()

		expect(onPaste).toHaveBeenCalledWith({ paste: "values", operation: "multiply", skipBlanks: true, transpose: true })
	})

	it("takes no operation with formats, and neither blanks skipped nor a transpose with column widths", () => {
		const onPaste = mount()

		pick(preview.previewSheetPasteSpecialAdd)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		tick(preview.previewSheetPasteSpecialTranspose)
		pick(preview.previewSheetPasteSpecialFormats)
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "formats", operation: "none", skipBlanks: true, transpose: true })

		reopen()
		pick(preview.previewSheetPasteSpecialAdd)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		tick(preview.previewSheetPasteSpecialTranspose)
		pick(preview.previewSheetPasteSpecialColumnWidths)
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "columnWidths", operation: "none", skipBlanks: false, transpose: false })
	})

	it("pastes comments and validation with blanks skipped and a transpose, never an operation", () => {
		const onPaste = mount()

		pick(preview.previewSheetPasteSpecialAdd)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		tick(preview.previewSheetPasteSpecialTranspose)
		pick(preview.previewSheetPasteSpecialComments)
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "comments", operation: "none", skipBlanks: true, transpose: true })

		reopen()
		pick(preview.previewSheetPasteSpecialValidation)
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "validation", operation: "none", skipBlanks: false, transpose: false })
	})

	it("offers only entries without a copy of the session's own: formats, comments, validation, widths and links need one", () => {
		mount(false)

		for (const name of [
			preview.previewSheetPasteSpecialFormats,
			preview.previewSheetPasteSpecialComments,
			preview.previewSheetPasteSpecialValidation,
			preview.previewSheetPasteSpecialColumnWidths
		]) {
			expect(screen.getByRole("radio", { name }).hasAttribute("data-disabled"), name).toBe(true)
		}

		for (const name of [
			preview.previewSheetPasteSpecialAll,
			preview.previewSheetPasteSpecialFormulas,
			preview.previewSheetPasteSpecialValues
		]) {
			expect(screen.getByRole("radio", { name }).hasAttribute("data-disabled"), name).toBe(false)
		}

		expect(screen.getByRole("button", { name: preview.previewSheetPasteSpecialLink }).hasAttribute("disabled")).toBe(true)
	})

	it("pastes a link with the operation and transpose chosen, never skipping blanks", () => {
		const onPaste = mount()

		pick(preview.previewSheetPasteSpecialSubtract)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		tick(preview.previewSheetPasteSpecialTranspose)
		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetPasteSpecialLink }))

		expect(onPaste).toHaveBeenCalledWith({ paste: "link", operation: "none", skipBlanks: false, transpose: true })
	})

	it("opens on the defaults again after a paste or a cancel", () => {
		const onPaste = mount()

		pick(preview.previewSheetPasteSpecialFormulas)
		tick(preview.previewSheetPasteSpecialTranspose)
		confirm()
		reopen()
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "all", operation: "none", skipBlanks: false, transpose: false })

		pick(preview.previewSheetPasteSpecialValues)
		pick(preview.previewSheetPasteSpecialDivide)
		tick(preview.previewSheetPasteSpecialSkipBlanks)
		fireEvent.click(screen.getByRole("button", { name: common.cancel }))
		reopen()
		confirm()

		expect(onPaste).toHaveBeenLastCalledWith({ paste: "all", operation: "none", skipBlanks: false, transpose: false })
	})
})
