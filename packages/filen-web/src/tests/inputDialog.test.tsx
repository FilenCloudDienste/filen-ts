// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { InputDialog, type InputDialogProps } from "@/components/dialogs/inputDialog"
import { TypedConfirmDialog, type TypedConfirmDialogProps } from "@/components/dialogs/typedConfirmDialog"

function inputDialogProps(overrides: Partial<InputDialogProps> = {}): InputDialogProps {
	return {
		open: true,
		pending: false,
		title: "Rename",
		body: "Enter a new name",
		label: "Name",
		initialValue: "a.txt",
		selectBaseName: true,
		submitLabel: "Rename",
		validate: value => value.length > 0,
		onOpenChange: vi.fn(),
		onSubmit: vi.fn(),
		...overrides
	}
}

function typedConfirmProps(overrides: Partial<TypedConfirmDialogProps> = {}): TypedConfirmDialogProps {
	return {
		open: true,
		pending: false,
		title: "Empty trash",
		body: "This cannot be undone",
		matchLabel: "Type EMPTY",
		matchValue: "EMPTY",
		confirmLabel: "Empty",
		cancelLabel: "Cancel",
		onOpenChange: vi.fn(),
		onConfirm: vi.fn(),
		...overrides
	}
}

function field(id: string): HTMLInputElement {
	const element = document.getElementById(id)

	if (!(element instanceof HTMLInputElement)) {
		throw new Error(`#${id} is not an input`)
	}

	return element
}

function selection(input: HTMLInputElement): [number | null, number | null] {
	return [input.selectionStart, input.selectionEnd]
}

describe("InputDialog selection", () => {
	it("selects the base name once per open, not on every focus", async () => {
		const props = inputDialogProps()
		const { rerender } = render(<InputDialog {...props} />)

		await screen.findByRole("dialog")

		const first = field("input-dialog-value")

		fireEvent.focus(first)
		expect(selection(first)).toEqual([0, 1])

		// The caret moved by the user, then the window regains focus: the edit position stays.
		first.setSelectionRange(3, 3)
		fireEvent.focus(first)
		expect(selection(first)).toEqual([3, 3])

		rerender(
			<InputDialog
				{...props}
				open={false}
			/>
		)
		rerender(<InputDialog {...props} />)
		await screen.findByRole("dialog")

		// The dialog's initial focus on the new open selects the base name again.
		const reopened = field("input-dialog-value")

		expect(document.activeElement).toBe(reopened)
		expect(selection(reopened)).toEqual([0, 1])
	})
})

describe("InputDialog pending", () => {
	it("keeps the pressed submit button focusable while pending, and submits once", async () => {
		const props = inputDialogProps()
		const { rerender } = render(<InputDialog {...props} />)

		await screen.findByRole("dialog")

		const button = screen.getByRole("button", { name: "Rename" })

		button.focus()
		rerender(
			<InputDialog
				{...props}
				pending={true}
			/>
		)

		expect(button).toHaveProperty("disabled", false)
		expect(button.getAttribute("aria-disabled")).toBe("true")
		expect(document.activeElement).toBe(button)

		fireEvent.click(button)

		expect(props.onSubmit).not.toHaveBeenCalled()
	})

	it("keeps the field focused and read-only while pending, editable after", async () => {
		const props = inputDialogProps({ selectBaseName: false })
		const { rerender } = render(<InputDialog {...props} />)

		await screen.findByRole("dialog")

		const input = field("input-dialog-value")

		input.focus()
		fireEvent.submit(input.form ?? input)
		expect(props.onSubmit).toHaveBeenCalledWith("a.txt")

		rerender(
			<InputDialog
				{...props}
				pending
			/>
		)
		expect(input.readOnly).toBe(true)
		expect(input.disabled).toBe(false)
		expect(input.form?.getAttribute("aria-busy")).toBe("true")
		expect(document.activeElement).toBe(input)

		rerender(<InputDialog {...props} />)
		expect(input.readOnly).toBe(false)
		expect(input.form?.getAttribute("aria-busy")).toBe("false")
		expect(document.activeElement).toBe(input)
	})
})

describe("TypedConfirmDialog pending", () => {
	it("keeps the field focused and read-only while pending, editable after", async () => {
		const props = typedConfirmProps()
		const { rerender } = render(<TypedConfirmDialog {...props} />)

		await screen.findByRole("alertdialog")

		const input = field("typed-confirm-value")

		input.focus()
		fireEvent.change(input, { target: { value: "EMPTY" } })
		fireEvent.submit(input.form ?? input)
		expect(props.onConfirm).toHaveBeenCalledTimes(1)

		rerender(
			<TypedConfirmDialog
				{...props}
				pending
			/>
		)
		expect(input.readOnly).toBe(true)
		expect(input.disabled).toBe(false)
		expect(input.form?.getAttribute("aria-busy")).toBe("true")
		expect(document.activeElement).toBe(input)

		rerender(<TypedConfirmDialog {...props} />)
		expect(input.readOnly).toBe(false)
		expect(document.activeElement).toBe(input)
	})

	it("keeps the pressed confirm button focusable while pending, and confirms once", async () => {
		const props = typedConfirmProps()
		const { rerender } = render(<TypedConfirmDialog {...props} />)

		await screen.findByRole("alertdialog")

		const confirm = screen.getByRole("button", { name: "Empty" })

		expect(confirm.hasAttribute("disabled")).toBe(true)

		fireEvent.change(field("typed-confirm-value"), { target: { value: "EMPTY" } })
		confirm.focus()
		fireEvent.click(confirm)
		expect(props.onConfirm).toHaveBeenCalledTimes(1)

		rerender(
			<TypedConfirmDialog
				{...props}
				pending
			/>
		)
		expect(confirm.getAttribute("aria-disabled")).toBe("true")
		expect(confirm.hasAttribute("disabled")).toBe(false)

		fireEvent.click(confirm)
		expect(props.onConfirm).toHaveBeenCalledTimes(1)

		rerender(<TypedConfirmDialog {...props} />)
		expect(confirm.getAttribute("aria-disabled")).not.toBe("true")
		expect(document.activeElement).toBe(confirm)
	})
})

describe("InputDialog and TypedConfirmDialog submits", () => {
	beforeEach(() => {
		// An exit animation that never ends holds the closing dialog on screen.
		const never = new Promise<never>(() => undefined)

		Object.defineProperty(Element.prototype, "getAnimations", {
			configurable: true,
			value: () => [{ finished: never, pending: false, playState: "running" }]
		})
	})

	afterEach(() => {
		cleanup()
		Reflect.deleteProperty(Element.prototype, "getAnimations")
	})

	it("submits an InputDialog once, not again while it closes", async () => {
		const props = inputDialogProps()
		const { rerender } = render(<InputDialog {...props} />)

		await screen.findByRole("dialog")

		const input = field("input-dialog-value")

		fireEvent.submit(input)
		rerender(
			<InputDialog
				{...props}
				open={false}
			/>
		)
		expect(input.isConnected).toBe(true)
		fireEvent.submit(input)

		expect(props.onSubmit).toHaveBeenCalledTimes(1)
	})

	it("submits a TypedConfirmDialog once, not again while it closes", async () => {
		const props = typedConfirmProps()
		const { rerender } = render(<TypedConfirmDialog {...props} />)

		await screen.findByRole("alertdialog")

		const input = field("typed-confirm-value")

		fireEvent.change(input, { target: { value: "EMPTY" } })
		fireEvent.submit(input)
		rerender(
			<TypedConfirmDialog
				{...props}
				open={false}
			/>
		)
		expect(input.isConnected).toBe(true)
		fireEvent.submit(input)

		expect(props.onConfirm).toHaveBeenCalledTimes(1)
	})

	it("takes a new Enter press in the field, not a held one", async () => {
		render(<InputDialog {...inputDialogProps()} />)
		await screen.findByRole("dialog")

		// False: the key's default action, the submit, is cancelled.
		expect(fireEvent.keyDown(field("input-dialog-value"), { key: "Enter" })).toBe(true)
		expect(fireEvent.keyDown(field("input-dialog-value"), { key: "Enter", repeat: true })).toBe(false)
		cleanup()

		render(<TypedConfirmDialog {...typedConfirmProps()} />)
		await screen.findByRole("alertdialog")

		expect(fireEvent.keyDown(field("typed-confirm-value"), { key: "Enter" })).toBe(true)
		expect(fireEvent.keyDown(field("typed-confirm-value"), { key: "Enter", repeat: true })).toBe(false)
	})
})
