import { describe, expect, it, vi } from "vitest"
import { PIVOT_FUNCTIONS, type SheetOpenOptions } from "@filen/office/core/sheet"

const { opens } = vi.hoisted(() => ({ opens: [] as unknown[] }))

vi.mock("@filen/office/dom/sheet", () => ({
	sheetWorkerHost: () => ({
		open: (_bytes: Uint8Array, options: unknown) => {
			opens.push(options)

			return Promise.resolve({ kind: "aborted" })
		},
		dispose: () => undefined
	})
}))
vi.mock("@/features/spreadsheet/workers/sheetWorkbook.worker.ts?worker", () => ({
	default: class {
		addEventListener = vi.fn()
	}
}))
vi.mock("@/features/spreadsheet/workers/sheetText.worker.ts?worker", () => ({ default: vi.fn() }))

const { openSheet } = await import("@/features/spreadsheet/lib/sheetHosts")
const { sheetText } = await import("@/features/spreadsheet/lib/sheetText")

async function settingsOf(settings?: SheetOpenOptions["settings"]): Promise<SheetOpenOptions["settings"]> {
	await openSheet(new Uint8Array(0), { kind: "xlsx", ...(settings !== undefined && { settings }) }, () => undefined)

	return (opens.at(-1) as SheetOpenOptions).settings
}

describe("sheet text", () => {
	it("hands the session the catalog's labels, the data field's a template with its own placeholders", () => {
		const { pivot, tableTotal } = sheetText()

		expect(pivot).toMatchObject({
			rowLabels: "Row Labels",
			columnLabels: "Column Labels",
			grandTotal: "Grand Total",
			values: "Values",
			dataField: "{function} of {field}"
		})
		expect(PIVOT_FUNCTIONS.map(fn => pivot.functions[fn])).toEqual([
			"Sum",
			"Count",
			"Average",
			"Max",
			"Min",
			"Product",
			"Count",
			"StdDev",
			"StdDevp",
			"Var",
			"Varp"
		])
		expect(tableTotal).toBe("Total")
	})

	it("goes with every workbook opened, beside what the caller sets", async () => {
		const own = { series: "S{n}", chartTitle: "C", axisTitle: "A" }

		expect(await settingsOf()).toMatchObject({ sheetText: sheetText(), chartText: { series: "Series{n}" } })
		expect(await settingsOf({ chartText: own, fileName: "a.xlsx" })).toEqual({
			chartText: own,
			fileName: "a.xlsx",
			sheetText: sheetText()
		})
	})
})
