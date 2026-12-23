// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { ConfirmDialog, type ConfirmDialogProps } from "@/components/dialogs/confirmDialog"

const CLOSED: ConfirmDialogProps = {
	open: false,
	pending: false,
	title: "",
	body: "",
	confirmLabel: "",
	cancelLabel: "Cancel",
	onOpenChange: vi.fn(),
	onConfirm: vi.fn()
}

const OPEN: ConfirmDialogProps = {
	...CLOSED,
	open: true,
	title: "Delete playlist?",
	body: "“Road trip” is deleted.",
	confirmLabel: "Delete",
	destructive: true
}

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

describe("ConfirmDialog", () => {
	it("keeps its words through the exit animation once the caller's target is gone", () => {
		const { rerender } = render(<ConfirmDialog {...OPEN} />)
		const { className } = screen.getByRole("button", { name: "Delete" })

		rerender(<ConfirmDialog {...CLOSED} />)

		expect(screen.getByText("Delete playlist?")).toBeTruthy()
		expect(screen.getByText("“Road trip” is deleted.")).toBeTruthy()
		expect(screen.getByRole("button", { name: "Delete", hidden: true }).className).toBe(className)
	})

	it("keeps the words last shown, not the first ones", () => {
		const { rerender } = render(<ConfirmDialog {...OPEN} />)

		rerender(
			<ConfirmDialog
				{...OPEN}
				body="“Focus” is deleted."
			/>
		)
		expect(screen.getByText("“Focus” is deleted.")).toBeTruthy()

		rerender(<ConfirmDialog {...CLOSED} />)

		expect(screen.getByText("“Focus” is deleted.")).toBeTruthy()
	})

	it("shows the new words when it opens again", () => {
		const { rerender } = render(<ConfirmDialog {...OPEN} />)

		rerender(<ConfirmDialog {...CLOSED} />)
		rerender(
			<ConfirmDialog
				{...OPEN}
				body="“Focus” is deleted."
			/>
		)

		expect(screen.getByText("“Focus” is deleted.")).toBeTruthy()
		expect(screen.queryByText("“Road trip” is deleted.")).toBeNull()
	})

	it("calls the current onConfirm and follows pending while open", () => {
		const first = vi.fn()
		const second = vi.fn()
		const { rerender } = render(
			<ConfirmDialog
				{...OPEN}
				onConfirm={first}
			/>
		)

		rerender(
			<ConfirmDialog
				{...OPEN}
				onConfirm={second}
			/>
		)
		fireEvent.click(screen.getByRole("button", { name: "Delete" }))

		expect(first).not.toHaveBeenCalled()
		expect(second).toHaveBeenCalledOnce()

		rerender(
			<ConfirmDialog
				{...OPEN}
				pending
			/>
		)

		expect(screen.getByRole<HTMLButtonElement>("button", { name: /Delete/ }).disabled).toBe(true)
	})
})
