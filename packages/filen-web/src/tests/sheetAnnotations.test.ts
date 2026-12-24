import { describe, expect, it } from "vitest"
import type { SheetSummary } from "@filen/office/core/sheet"
import { linkTarget, placeName, type LinkForm } from "@/features/spreadsheet/comments/annotations.logic"

// A link to a place in the workbook names its sheet as the engine writes a sheet in a reference: quoted when the name
// reads as a cell, an R1C1 reference or a logical value.

const PLACE: LinkForm = { kind: "place", address: "", sheet: "", reference: "B3", text: "", tooltip: "" }

const sheets = (...names: string[]): SheetSummary[] =>
	names.map((name, index) => ({ id: index + 1, name, state: "visible", kind: "worksheet", ready: true }))

const range = (startRow: number, startCol: number, endRow = startRow, endCol = startCol) => ({ startRow, startCol, endRow, endCol })

describe("a link's place in the workbook", () => {
	it("names ordinary ranges as before", () => {
		const all = sheets("Data", "Bob's Data")

		expect(placeName(all, { sheet: 1, range: range(0, 0) })).toBe("Data!A1")
		expect(placeName(all, { sheet: 1, range: range(2, 1, 3, 2) })).toBe("Data!B3:C4")
		expect(placeName(all, { sheet: 1, range: range(0, 25, 9, 26) })).toBe("Data!Z1:AA10")
		expect(placeName(all, { sheet: 1, range: range(1_048_575, 16_383) })).toBe("Data!XFD1048576")
		expect(placeName(all, { sheet: 2, range: range(0, 0) })).toBe("'Bob''s Data'!A1")
		expect(placeName(all, { sheet: 9, range: range(0, 0) })).toBe("A1")
	})

	it("quotes a sheet named like an R1C1 reference or a logical value", () => {
		const all = sheets("RC", "R1C1", "TRUE", "false")

		for (const [index, name] of ["RC", "R1C1", "TRUE", "false"].entries()) {
			expect(placeName(all, { sheet: index + 1, range: range(0, 0) })).toBe(`'${name}'!A1`)
			expect(linkTarget({ ...PLACE, sheet: name })).toEqual({ ok: true, target: { location: `'${name}'!B3` } })
		}

		expect(linkTarget({ ...PLACE, sheet: "Data" })).toEqual({ ok: true, target: { location: "Data!B3" } })
	})

	it("names whole columns and rows as references write them, and takes them back", () => {
		const all = sheets("Data", "My Sheet")

		for (const [place, name] of [
			[{ sheet: 1, range: range(0, 1, 1_048_575, 1) }, "Data!B:B"],
			[{ sheet: 2, range: range(0, 0, 1_048_575, 2) }, "'My Sheet'!A:C"],
			[{ sheet: 1, range: range(2, 0, 2, 16_383) }, "Data!3:3"]
		] as const) {
			expect(placeName(all, place)).toBe(name)
			expect(
				linkTarget({ ...PLACE, sheet: all[place.sheet - 1]?.name ?? "", reference: name.slice(name.lastIndexOf("!") + 1) })
			).toEqual({ ok: true, target: { location: name } })
		}

		expect(linkTarget({ ...PLACE, sheet: "Data", reference: "$B:$C" })).toEqual({ ok: true, target: { location: "Data!$B:$C" } })
	})

	it("takes a name that reads as a cell past the grid, and a sheet's own name", () => {
		for (const reference of ["YTD2024", "A2000000", "One!Local", "'My Sheet'!Total"])
			expect(linkTarget({ ...PLACE, sheet: "Data", reference }), reference).toEqual({ ok: true, target: { location: reference } })

		expect(linkTarget({ ...PLACE, sheet: "Data", reference: "XFD1048576" })).toEqual({
			ok: true,
			target: { location: "Data!XFD1048576" }
		})

		for (const reference of ["B:3", "XFE:XFE", "One!B3", "!Local", "TRUE"])
			expect(linkTarget({ ...PLACE, sheet: "Data", reference }), reference).toEqual({ ok: false, field: "reference" })
	})
})
