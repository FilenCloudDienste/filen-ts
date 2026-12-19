import { describe, expect, it } from "vitest"
import type { DocxTableContext } from "@filen/office/core/docx/edit"
import { tablePropertiesCommands, tablePropertiesForm } from "@/features/preview/components/docxTableProperties.logic"
import { TABLE } from "@/tests/docxRibbonHarness"

// The Table Properties dialog's form: lengths in the locale's unit, commands only for what changed.

const table: DocxTableContext = {
	...TABLE,
	rowHeight: 720,
	rowHeightRule: "exact",
	cellMargins: { top: 0, bottom: 0, left: 108, right: 108 }
}

describe("table properties form", () => {
	it("reads the table and sends nothing when nothing changed, keeping margins the field rounds", () => {
		const form = tablePropertiesForm(table, "in")

		expect(form).toEqual({
			rule: "exact",
			height: "0.5",
			rowBreaks: true,
			top: "0",
			bottom: "0",
			left: "0.08",
			right: "0.08",
			cellSame: true,
			cell: { top: "0", bottom: "0", left: "0.08", right: "0.08" }
		})
		expect(tablePropertiesCommands(table, form, "in")).toEqual([])
	})

	it("sends the row height, its removal and new margins, and refuses lengths out of range", () => {
		const form = tablePropertiesForm(table, "cm")

		expect(tablePropertiesCommands(table, { ...form, rule: "atLeast", height: "2" }, "cm")).toEqual([
			{ type: "table.row.height", twips: 1134, rule: "atLeast" }
		])
		expect(tablePropertiesCommands(table, { ...form, rule: "auto" }, "cm")).toEqual([
			{ type: "table.row.height", twips: 0, rule: "auto" }
		])
		expect(tablePropertiesCommands(table, { ...form, left: "0.5" }, "cm")).toEqual([
			{ type: "table.cellMargins", top: 0, bottom: 0, left: 283, right: 108 }
		])
		expect(tablePropertiesCommands(table, { ...form, height: "0" }, "cm")).toBeNull()
		expect(tablePropertiesCommands(table, { ...form, right: "100" }, "cm")).toBeNull()
	})

	it("keeps a row height the field rounds when only another setting changes", () => {
		const short = { ...table, rowHeight: 300 }
		const form = tablePropertiesForm(short, "cm")

		expect(form.height).toBe("0.53")
		expect(tablePropertiesCommands(short, { ...form, rowBreaks: false }, "cm")).toEqual([
			{ type: "table.row.allowBreak", allow: false }
		])
	})

	it("sends the selected cells' own margins and their removal", () => {
		const form = tablePropertiesForm(table, "in")

		expect(tablePropertiesCommands(table, { ...form, cellSame: false }, "in")).toEqual([
			{ type: "table.cell.margins", margins: { top: 0, bottom: 0, left: 108, right: 108 } }
		])
		expect(tablePropertiesCommands(table, { ...form, cellSame: false, cell: { ...form.cell, top: "0.1" } }, "in")).toEqual([
			{ type: "table.cell.margins", margins: { top: 144, bottom: 0, left: 108, right: 108 } }
		])

		const own = { ...table, ownMargins: { top: 20, bottom: 20, left: 200, right: 200 } }
		const ownForm = tablePropertiesForm(own, "in")

		expect(ownForm.cellSame).toBe(false)
		expect(tablePropertiesCommands(own, ownForm, "in")).toEqual([])
		expect(tablePropertiesCommands(own, { ...ownForm, cellSame: true }, "in")).toEqual([{ type: "table.cell.margins", margins: null }])
	})
})
