// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import type { SheetSlicerSource } from "@filen/office/core/sheet"
import { InsertSlicerDialog } from "@/features/spreadsheet/slicers/insertSlicerDialog"

// Insert ▸ Slicer picks any of the fields (one slicer each), Insert ▸ Timeline one date field.

afterEach(cleanup)

const SOURCE: SheetSlicerSource = {
	kind: "pivot",
	name: "P",
	range: { startRow: 0, startCol: 4, endRow: 3, endCol: 5 },
	fields: ["Region", "Kind"],
	dateFields: ["Date", "Shipped"]
}

describe("insert slicer dialog", () => {
	it("inserts the fields checked, in the source's order", () => {
		const onInsert = vi.fn()

		render(
			<InsertSlicerDialog
				kind="slicer"
				source={SOURCE}
				onClose={() => undefined}
				onInsert={onInsert}
			/>
		)

		const submit = screen.getByRole("button", { name: "previewSheetSlicerInsertAction" })

		expect(submit).toHaveProperty("disabled", true)
		fireEvent.click(screen.getByRole("checkbox", { name: "Kind" }))
		fireEvent.click(screen.getByRole("checkbox", { name: "Region" }))
		fireEvent.click(submit)
		expect(onInsert).toHaveBeenCalledWith(["Region", "Kind"])
	})

	it("offers a timeline's date fields one at a time, the first picked", () => {
		const onInsert = vi.fn()

		render(
			<InsertSlicerDialog
				kind="timeline"
				source={SOURCE}
				onClose={() => undefined}
				onInsert={onInsert}
			/>
		)

		expect(screen.queryByRole("radio", { name: "Region" })).toBeNull()
		fireEvent.click(screen.getByRole("radio", { name: "Shipped" }))
		fireEvent.click(screen.getByRole("button", { name: "previewSheetSlicerInsertAction" }))
		expect(onInsert).toHaveBeenCalledWith(["Shipped"])
	})
})
