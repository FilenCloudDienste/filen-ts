// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { ListFilterInput } from "@/components/listFilterInput"

afterEach(() => {
	cleanup()
})

describe("ListFilterInput", () => {
	it("names the clear button for what it does, not after the field", () => {
		const onChange = vi.fn()

		render(
			<ListFilterInput
				value="ali"
				onChange={onChange}
				placeholder="Search contacts"
				ariaLabel="Search contacts"
			/>
		)

		expect(screen.getAllByLabelText("Search contacts")).toHaveLength(1)

		fireEvent.click(screen.getByRole("button", { name: "Clear filter" }))

		expect(onChange).toHaveBeenCalledWith("")
	})

	it.each([{ isComposing: true }, { keyCode: 229 }])("leaves the keys of an input method alone (%o)", init => {
		const onChange = vi.fn()
		const onKeyDown = vi.fn()

		render(
			<ListFilterInput
				value="ali"
				onChange={onChange}
				placeholder="Search contacts"
				ariaLabel="Search contacts"
				onKeyDown={onKeyDown}
			/>
		)

		const box = screen.getByLabelText("Search contacts")

		for (const key of ["Enter", "ArrowDown", "Escape"]) {
			// fireEvent answers false once a handler prevents the default.
			expect(fireEvent.keyDown(box, { key, ...init })).toBe(true)
		}

		expect(onKeyDown).not.toHaveBeenCalled()
		expect(onChange).not.toHaveBeenCalled()

		fireEvent.keyDown(box, { key: "Escape" })

		expect(onKeyDown).toHaveBeenCalledTimes(1)
		expect(onChange).toHaveBeenCalledWith("")
	})
})
