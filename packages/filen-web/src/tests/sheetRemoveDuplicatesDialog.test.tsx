// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import { RemoveDuplicatesDialog } from "@/features/spreadsheet/data/dataToolsDialogs"

// Remove duplicates over a range wider than the dialog lists: Select all and Unselect all reach the columns it does
// not show.

afterEach(() => {
	cleanup()
})

// 300 columns from B: the first 256 listed.
const RANGE = { startRow: 0, startCol: 1, endRow: 9, endCol: 300 }

function open(): ReturnType<typeof vi.fn<(header: boolean, columns: number[]) => void>> {
	const apply = vi.fn<(header: boolean, columns: number[]) => void>()

	render(
		<RemoveDuplicatesDialog
			range={RANGE}
			header={false}
			names={new Map()}
			onClose={() => undefined}
			onApply={apply}
		/>
	)

	return apply
}

function submit(): HTMLButtonElement {
	return screen.getByRole("button", { name: preview.previewSheetRemoveDuplicatesApply })
}

describe("the Remove duplicates dialog", () => {
	it("compares every column of the range by default, the unlisted ones too", () => {
		const apply = open()

		fireEvent.click(submit())

		expect(apply).toHaveBeenCalledTimes(1)
		expect(apply.mock.calls[0]?.[1]).toHaveLength(300)
	})

	it("unchecks the unlisted columns with Unselect all, and checks them again with Select all", () => {
		const apply = open()

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetRemoveDuplicatesUnselectAll }))
		expect(submit().disabled).toBe(true)

		fireEvent.click(screen.getByRole("checkbox", { name: "Column C" }))
		fireEvent.click(submit())
		expect(apply.mock.calls[0]?.[1]).toEqual([2])

		fireEvent.click(screen.getByRole("button", { name: preview.previewSheetRemoveDuplicatesSelectAll }))
		fireEvent.click(submit())
		expect(apply.mock.calls[1]?.[1]).toHaveLength(300)
	})
})
