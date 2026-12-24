// @vitest-environment jsdom

import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"

import "@/lib/i18n"
import { FormDialog } from "@/components/dialogs/formDialog"

// The caller's side of the contract: `pending` disables its field, the attempt settles later.
function renderHost(): { settle: (closes: boolean) => void } {
	const settled: { current: (closes: boolean) => void } = { current: () => undefined }

	function Host() {
		const [open, setOpen] = useState(true)
		const [pending, setPending] = useState(false)

		settled.current = closes => {
			setPending(false)
			setOpen(!closes)
		}

		return (
			<FormDialog
				open={open}
				pending={pending}
				title="Title"
				submitLabel="Save"
				cancelLabel="Cancel"
				canSubmit
				onOpenChange={setOpen}
				onSubmit={e => {
					e.preventDefault()
					setPending(true)
				}}
			>
				<input
					aria-label="First"
					disabled={pending}
				/>
				<input
					aria-label="Second"
					disabled={pending}
				/>
			</FormDialog>
		)
	}

	render(<Host />)

	return {
		settle: closes => {
			act(() => {
				settled.current(closes)
			})
		}
	}
}

// Browsers drop the focus to the page when the focused control is disabled; jsdom keeps it.
function submitFrom(control: HTMLElement): void {
	control.focus()
	fireEvent.submit(control)
	expect(control.hasAttribute("disabled")).toBe(true)
	control.blur()
	expect(document.activeElement).toBe(document.body)
}

describe("FormDialog — focus after a refused submit", () => {
	it("returns to the field that submitted", async () => {
		const { settle } = renderHost()
		const field = await screen.findByLabelText("Second")

		submitFrom(field)
		settle(false)

		expect(document.activeElement).toBe(field)
	})

	it("returns to the submit button that was pressed", async () => {
		const { settle } = renderHost()
		const submit = await screen.findByRole("button", { name: "Save" })

		submitFrom(submit)
		settle(false)

		expect(document.activeElement).toBe(submit)
	})

	it("stays where it was moved meanwhile", async () => {
		const { settle } = renderHost()
		const field = await screen.findByLabelText("Second")

		submitFrom(field)
		const popup = screen.getByRole("dialog")
		popup.focus()
		settle(false)

		expect(document.activeElement).toBe(popup)
	})

	it("is left alone when the submit closed the dialog", async () => {
		const { settle } = renderHost()
		const field = await screen.findByLabelText("Second")
		const focus = vi.spyOn(field, "focus")

		submitFrom(field)
		focus.mockClear()
		settle(true)

		await waitFor(() => {
			expect(screen.queryByRole("dialog")).toBeNull()
		})
		expect(focus).not.toHaveBeenCalled()
	})
})

describe("FormDialog — a held Enter", () => {
	it("does not submit, and still breaks lines in a textarea", async () => {
		render(
			<FormDialog
				open
				pending={false}
				title="Title"
				submitLabel="Save"
				cancelLabel="Cancel"
				canSubmit
				onOpenChange={vi.fn()}
				onSubmit={vi.fn()}
			>
				<input aria-label="Field" />
				<textarea aria-label="Text" />
			</FormDialog>
		)

		const field = await screen.findByLabelText("Field")

		// False: the key's default action, the submit, is cancelled.
		expect(fireEvent.keyDown(field, { key: "Enter" })).toBe(true)
		expect(fireEvent.keyDown(field, { key: "Enter", repeat: true })).toBe(false)
		expect(fireEvent.keyDown(screen.getByLabelText("Text"), { key: "Enter", repeat: true })).toBe(true)
	})

	it("does not submit again while it closes", async () => {
		// An exit animation that never ends holds the closing dialog on screen.
		const never = new Promise<never>(() => undefined)

		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: never, pending: false, playState: "running" }]
		})

		try {
			const onSubmit = vi.fn()
			const dialog = (open: boolean) => (
				<FormDialog
					open={open}
					pending={false}
					title="Title"
					submitLabel="Save"
					cancelLabel="Cancel"
					canSubmit
					onOpenChange={vi.fn()}
					onSubmit={onSubmit}
				>
					<input aria-label="Field" />
				</FormDialog>
			)
			const { rerender } = render(dialog(true))
			const field = await screen.findByLabelText("Field")

			fireEvent.submit(field)
			rerender(dialog(false))
			expect(field.isConnected).toBe(true)
			fireEvent.submit(field)

			expect(onSubmit).toHaveBeenCalledTimes(1)
		} finally {
			cleanup()
			Reflect.deleteProperty(Element.prototype, "getAnimations")
		}
	})
})
