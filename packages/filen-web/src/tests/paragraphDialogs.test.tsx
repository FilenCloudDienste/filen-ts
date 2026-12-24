// @vitest-environment happy-dom
import "@/tests/support/officeKeys"
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NO_VALUES } from "@filen/office/core/docx/edit"
import { DocxParagraphDialog } from "@/features/preview/components/docxFormatControls"
import { ParagraphDialog } from "@/features/presentation/components/ribbon/textDialogs"
import type { TextTarget } from "@/features/presentation/components/ribbon/homeText.logic"
import "@/lib/i18n"

// The Word and presentation editors' Paragraph dialogs: choosing a special indent fills an empty By, so the choice
// applies as it is; taking it back leaves nothing to apply.

afterEach(() => {
	cleanup()
})

async function choose(label: string): Promise<void> {
	fireEvent.click(screen.getByRole("combobox", { name: "Special indent" }))

	const option = await screen.findByRole("option", { name: label })

	fireEvent.pointerDown(option, { pointerType: "mouse" })
	fireEvent.click(option)
}

async function expectFilledAndTakenBack(): Promise<void> {
	const by = screen.getByLabelText<HTMLInputElement>(/^By/)
	const apply = screen.getByRole<HTMLButtonElement>("button", { name: "Apply", hidden: true })

	expect(by.value).toBe("")
	await choose("First line")
	expect(["0.5", "1.27"]).toContain(by.value)
	expect(screen.queryByRole("alert", { hidden: true })).toBeNull()
	expect(apply.disabled).toBe(false)
	await choose("None")
	expect(by.value).toBe("")
	expect(apply.disabled).toBe(true)
}

describe("a special indent chosen in the Paragraph dialog", () => {
	it("fills By in the Word editor", async () => {
		render(
			<DocxParagraphDialog
				values={{ ...NO_VALUES, indent: { start: 0, end: 0, firstLine: 0, hanging: 0 } }}
				execute={vi.fn()}
				tabs={false}
				inputRequest={{ type: "paragraph.indent", nonce: 1 }}
				requestInput={vi.fn()}
				onInputDone={vi.fn()}
			/>
		)
		await expectFilledAndTakenBack()
	})

	it("fills By in the presentation editor", async () => {
		const target = { readParagraphs: () => Promise.resolve([{}]) } as unknown as TextTarget

		await act(async () => {
			render(
				<ParagraphDialog
					target={target}
					onClose={vi.fn()}
				/>
			)
			await Promise.resolve()
		})
		await expectFilledAndTakenBack()
	})
})
