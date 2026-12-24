// @vitest-environment jsdom

import { describe, expect, it, vi } from "vitest"
import { fireEvent, render, screen } from "@testing-library/react"
import type { SheetSummary } from "@filen/office/core/sheet"
import "@/lib/i18n"
import { preview } from "@/locales/en/preview"
import type { SheetLink } from "@/features/spreadsheet/comments/annotations.logic"
import { LinkDialog, type LinkRequest } from "@/features/spreadsheet/comments/linkDialog"

// What the link dialog starts from on a linked cell, and what it sends when only something else was edited.

const SHEETS: SheetSummary[] = [
	{ id: 1, name: "One", state: "visible", kind: "worksheet", ready: true },
	{ id: 2, name: "Two", state: "visible", kind: "worksheet", ready: true }
]

const PLACE = { sheet: 2, range: { startRow: 4, startCol: 1, endRow: 5, endCol: 2 } }

// Opens the dialog, on sheet One, on a link to `location`.
function openLink(location: string, place: SheetLink["place"]) {
	const onApply = vi.fn<(request: LinkRequest) => void>()
	const link: SheetLink = { url: null, location, place, tooltip: null, display: null, range: null, formula: false }

	render(
		<LinkDialog
			open
			link={link}
			shown="jump"
			sheets={SHEETS}
			sheet={1}
			onClose={() => undefined}
			onApply={onApply}
		/>
	)

	return onApply
}

function referenceField(): HTMLInputElement {
	return screen.getByRole<HTMLInputElement>("textbox", { name: preview.previewSheetLinkReference })
}

function apply(): void {
	fireEvent.click(screen.getByRole("button", { name: preview.previewSheetLinkApply }))
}

async function chooseSheet(name: string): Promise<void> {
	fireEvent.click(screen.getByRole("combobox", { name: preview.previewSheetLinkSheet }))

	const option = await screen.findByRole("option", { name })

	fireEvent.pointerDown(option)
	fireEvent.click(option)
}

// Edits the ScreenTip of a link to `location` and applies: the reference the dialog opened with, and what it sent.
function editTooltip(
	location: string,
	place: SheetLink["place"] = PLACE
): { reference: string; sheet: string | undefined; request: unknown } {
	const onApply = openLink(location, place)
	const reference = referenceField().value
	const sheet = screen
		.getByRole("combobox", { name: preview.previewSheetLinkSheet })
		.querySelector("[data-slot=select-value]")?.textContent

	fireEvent.change(screen.getByRole("textbox", { name: preview.previewSheetLinkTooltip }), { target: { value: "My tip" } })
	apply()

	return { reference, sheet, request: onApply.mock.lastCall?.[0] }
}

describe("editing a link to a place in the workbook", () => {
	it.each([
		["Totals", "Totals"],
		[" #Totals", "Totals"],
		["Umsätze", "Umsätze"],
		["हिन्दी", "हिन्दी"],
		["_xlnm.Print_Area", "_xlnm.Print_Area"],
		["YTD2024", "YTD2024"],
		["Two!Local", "Two!Local"]
	])("keeps the defined name %s", (location, name) => {
		expect(editTooltip(location)).toEqual({
			reference: name,
			sheet: "Two",
			request: { target: { location: name }, text: undefined, tooltip: "My tip" }
		})
	})

	it.each(["Two!B5:C6", "$B$5:$C$6", "Two words"])("shows the cells %s goes to", location => {
		expect(editTooltip(location)).toEqual({
			reference: "B5:C6",
			sheet: "Two",
			request: { target: { location: "Two!B5:C6" }, text: undefined, tooltip: "My tip" }
		})
	})

	it("shows whole columns as a reference writes them", () => {
		expect(editTooltip("Two!$B:$B", { sheet: 2, range: { startRow: 0, startCol: 1, endRow: 1_048_575, endCol: 1 } })).toEqual({
			reference: "B:B",
			sheet: "Two",
			request: { target: { location: "Two!B:B" }, text: undefined, tooltip: "My tip" }
		})
	})

	it("shows a place that is gone as written", () => {
		expect(editTooltip("Gone!A1", null)).toEqual({ reference: "Gone!A1", sheet: "One", request: undefined })
	})

	it("goes to the name's cells on another sheet when only the sheet is changed", async () => {
		const onApply = openLink("Totals", PLACE)

		await chooseSheet("One")
		expect(referenceField().value).toBe("B5:C6")
		apply()

		expect(onApply.mock.lastCall?.[0].target).toEqual({ location: "One!B5:C6" })
	})

	it("keeps the name when the sheet it is on is chosen again", async () => {
		const onApply = openLink("Totals", PLACE)

		await chooseSheet("Two")
		apply()

		expect(onApply.mock.lastCall?.[0].target).toEqual({ location: "Totals" })
	})

	it("keeps a reference typed before the sheet is changed", async () => {
		const onApply = openLink("Totals", PLACE)

		fireEvent.change(referenceField(), { target: { value: "D9" } })
		await chooseSheet("One")
		apply()

		expect(onApply.mock.lastCall?.[0].target).toEqual({ location: "One!D9" })
	})
})
