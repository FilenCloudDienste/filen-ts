// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { DocxPdfOptionsDialog } from "@/features/preview/components/docxPdfOptionsDialog"
import { PdfSplitDialog } from "@/features/pdf/pages/splitDialog"
import "@/lib/i18n"

// Arrow keys typed in a field inside a radio group stay the field's: the group neither moves focus nor changes its choice.

afterEach(cleanup)

// The position of the radio chosen.
function chosen(): number {
	return screen.getAllByRole("radio").findIndex(radio => radio.getAttribute("aria-checked") === "true")
}

// True when the browser still handles the key.
function press(target: HTMLElement, key: string): boolean {
	return fireEvent.keyDown(target, { key })
}

function focus(target: HTMLElement): void {
	act(() => {
		target.focus()
	})
}

describe("a text field inside a radio group", () => {
	it("keeps the typed page range chosen when ArrowRight is pressed at its end", async () => {
		const onExport = vi.fn()

		render(
			<DocxPdfOptionsDialog
				onExport={onExport}
				onClose={vi.fn()}
			/>
		)

		const [all, range] = await screen.findAllByRole("radio")
		const field = screen.getByRole<HTMLInputElement>("textbox")

		if (all === undefined || range === undefined) {
			throw new Error("no radios")
		}

		focus(all)
		press(all, "ArrowDown")
		await waitFor(() => {
			expect(chosen()).toBe(1)
		})
		focus(field)
		fireEvent.change(field, { target: { value: "2-5" } })
		field.setSelectionRange(3, 3)

		expect(press(field, "ArrowRight")).toBe(true)
		expect(document.activeElement).toBe(field)
		expect(chosen()).toBe(1)

		fireEvent.click(screen.getByRole("button", { name: "Download" }))
		expect(onExport).toHaveBeenCalledWith([{ first: 2, last: 5 }], false)
	})

	it("changes nothing when focus goes from the field back to the group's tab stop", async () => {
		render(
			<DocxPdfOptionsDialog
				onExport={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const field = await screen.findByRole<HTMLInputElement>("textbox")
		const stop = screen.getAllByRole("radio").find(radio => radio.tabIndex === 0)

		if (stop === undefined) {
			throw new Error("no tab stop")
		}

		focus(field)
		fireEvent.change(field, { target: { value: "2-5" } })
		field.setSelectionRange(3, 3)
		press(field, "ArrowLeft")
		focus(stop)
		expect(chosen()).toBe(1)
	})

	it("leaves ArrowUp in the page count to its stepper", async () => {
		render(
			<PdfSplitDialog
				name="report.pdf"
				taken={new Set()}
				pageCount={10}
				selected={[]}
				encrypted={false}
				ownerAccess
				passwordUnsupported={false}
				signed={false}
				progress={undefined}
				online
				bookmarks={[]}
				onSplit={vi.fn()}
				onClose={vi.fn()}
			/>
		)

		const count = await screen.findByRole("spinbutton")

		focus(count)
		expect(press(count, "ArrowUp")).toBe(true)
		expect(document.activeElement).toBe(count)
		expect(chosen()).toBe(0)
	})

	it("still moves the choice from the radios, and runs a caller's own key handlers", async () => {
		const onKeyDown = vi.fn()
		const onKeyDownCapture = vi.fn()

		function Group() {
			const [value, setValue] = useState("one")

			return (
				<RadioGroup
					value={value}
					onValueChange={(next: unknown) => {
						setValue(String(next))
					}}
					onKeyDown={onKeyDown}
					onKeyDownCapture={onKeyDownCapture}
				>
					<RadioGroupItem
						value="one"
						aria-label="one"
					/>
					<textarea />
					<RadioGroupItem
						value="two"
						aria-label="two"
					/>
				</RadioGroup>
			)
		}

		render(<Group />)

		const text = screen.getByRole("textbox")
		const one = screen.getByRole("radio", { name: "one" })

		focus(text)
		expect(press(text, "ArrowDown")).toBe(true)
		expect(chosen()).toBe(0)
		focus(one)
		expect(press(one, "ArrowDown")).toBe(false)
		await waitFor(() => {
			expect(chosen()).toBe(1)
		})
		expect(onKeyDown).toHaveBeenCalledTimes(2)
		expect(onKeyDownCapture).toHaveBeenCalledTimes(2)
	})
})
