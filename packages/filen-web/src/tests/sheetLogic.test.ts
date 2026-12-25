import { describe, expect, it, vi } from "vitest"
import {
	nameBoxNames,
	nameBoxSelection,
	nameBoxShown,
	parseNameBox,
	resolveNameBox,
	type NameBoxDefinedNames
} from "@/features/spreadsheet/lib/nameBox.logic"
import { definesName } from "@/features/spreadsheet/names/names.logic"
import { csvRefusalKey, readOnlyNoteKey, refusalKey, viewOnlyKey } from "@/features/spreadsheet/lib/sheetMessages.logic"
import { SheetEventRelay } from "@/features/spreadsheet/lib/sheetEvents"
import { SHEET_MAX_COLS, SHEET_MAX_ROWS, type SheetEvent, type SheetRange, type SheetSummary } from "@filen/office/core/sheet"
import { preview } from "@/locales/en/preview"

describe("name box", () => {
	const here = (range: SheetRange) => ({ kind: "range", sheet: null, range })

	it("reads a cell, absolute or not, in either case", () => {
		expect(parseNameBox("B4")).toEqual(here({ startRow: 3, startCol: 1, endRow: 3, endCol: 1 }))
		expect(parseNameBox(" $b$4 ")).toEqual(here({ startRow: 3, startCol: 1, endRow: 3, endCol: 1 }))
		expect(parseNameBox("XFD1048576")).toEqual(here({ startRow: 1_048_575, startCol: 16_383, endRow: 1_048_575, endCol: 16_383 }))
	})

	it("reads a range from either corner", () => {
		expect(parseNameBox("C3:A1")).toEqual(here({ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }))
	})

	it("reads whole columns and rows", () => {
		expect(parseNameBox("A:A")).toEqual(here({ startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 0 }))
		expect(parseNameBox("$C:b")).toEqual(here({ startRow: 0, startCol: 1, endRow: SHEET_MAX_ROWS - 1, endCol: 2 }))
		expect(parseNameBox("3:$1")).toEqual(here({ startRow: 0, startCol: 0, endRow: 2, endCol: SHEET_MAX_COLS - 1 }))
	})

	it("reads a sheet before the reference, quoted or bare", () => {
		expect(parseNameBox("Sheet2!A1")).toEqual({
			kind: "range",
			sheet: "Sheet2",
			range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 }
		})
		expect(parseNameBox("'Bob''s data'!B2:B3")).toEqual({
			kind: "range",
			sheet: "Bob's data",
			range: { startRow: 1, startCol: 1, endRow: 2, endCol: 1 }
		})
		expect(parseNameBox("Sheet2!Totals")).toEqual({ kind: "name", sheet: "Sheet2", name: "Totals" })
	})

	it("reads a defined name", () => {
		expect(parseNameBox("Sales_2024")).toEqual({ kind: "name", sheet: null, name: "Sales_2024" })
		expect(parseNameBox("ABCD1")).toEqual({ kind: "name", sheet: null, name: "ABCD1" })
		// The rules the Name Manager takes a name by.
		expect(parseNameBox("Total?")).toEqual({ kind: "name", sheet: null, name: "Total?" })
	})

	it("reads a defined name with combining marks, as Thai and Hindi words have", () => {
		for (const name of ["ค่าเช่า", "हिन्दी"]) {
			expect(parseNameBox(name)).toEqual({ kind: "name", sheet: null, name })
		}
	})

	it("reads a cell's shape past the grid as a name a workbook may hold, but defines no new one", () => {
		for (const name of ["YTD2024", "ZIP007", "XFE1", "A1048577"]) {
			expect(parseNameBox(name), name).toEqual({ kind: "name", sheet: null, name })
			expect(definesName(name, 1, []), name).toBe(false)
		}
	})

	it("refuses anything neither a reference nor a name", () => {
		for (const input of [
			"",
			"A0",
			"A00000001",
			"A1:XFE1",
			"$XFE$1",
			"A1:B2:C3",
			"A1:B",
			"1A",
			"=A1",
			"!A1",
			"My sheet!A1",
			"'x'y'!A1",
			"a b",
			"TRUE",
			"R1C1",
			"_xlnm.Print_Area"
		]) {
			expect(parseNameBox(input), input).toBeNull()
		}
	})

	const sheets: SheetSummary[] = [
		{ id: 1, name: "Data", state: "visible", kind: "worksheet", ready: true },
		{ id: 2, name: "Bob's data", state: "visible", kind: "worksheet", ready: true },
		{ id: 3, name: "Chart1", state: "visible", kind: "chartsheet", ready: true }
	]
	const names: NameBoxDefinedNames = [
		{ name: "Totals", sheet: null, formula: "Data!$B$2:$B$9" },
		{ name: "Totals", sheet: 2, formula: "'Bob''s data'!$C$1" },
		{ name: "Whole", sheet: null, formula: "=Data!$A:$A" },
		{ name: "Alias", sheet: null, formula: "Totals" },
		{ name: "Loop", sheet: null, formula: "Loop" },
		{ name: "Two", sheet: null, formula: "Data!$A$1,Data!$C$3" },
		{ name: "Rate", sheet: null, formula: "0.2" },
		{ name: "_xlnm.Print_Area", sheet: 1, formula: "Data!$A$1:$D$20" },
		{ name: "Other", sheet: 2, formula: "'Bob''s data'!$A$1" }
	]
	const go = (input: string, own: number) => {
		const target = parseNameBox(input)

		return target === null ? null : resolveNameBox(target, own, sheets, names)
	}

	it("finds another sheet whatever its case, never a chartsheet or a missing one", () => {
		expect(go("data!A1", 2)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } })
		expect(go("Chart1!A1", 1)).toBeNull()
		expect(go("Nowhere!A1", 1)).toBeNull()
		expect(go("B2", 2)).toEqual({ sheet: 2, range: { startRow: 1, startCol: 1, endRow: 1, endCol: 1 } })
	})

	it("follows a name: the sheet's own before the workbook's, through other names, to one area only", () => {
		expect(go("totals", 1)).toEqual({ sheet: 1, range: { startRow: 1, startCol: 1, endRow: 8, endCol: 1 } })
		expect(go("Totals", 2)).toEqual({ sheet: 2, range: { startRow: 0, startCol: 2, endRow: 0, endCol: 2 } })
		expect(go("Data!Totals", 2)).toBeNull()
		expect(go("'Bob''s data'!Totals", 1)).toEqual({ sheet: 2, range: { startRow: 0, startCol: 2, endRow: 0, endCol: 2 } })
		expect(go("Whole", 2)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: SHEET_MAX_ROWS - 1, endCol: 0 } })
		expect(go("Alias", 1)).toEqual(go("Totals", 1))
		expect(go("Print_Area", 1)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: 19, endCol: 3 } })
		for (const name of ["Loop", "Two", "Rate", "Missing", "Other"]) {
			expect(go(name, 1), name).toBeNull()
		}
	})

	it("goes to a held name shaped like a cell past the grid, and lists only names it goes to", () => {
		const past: NameBoxDefinedNames = [
			{ name: "YTD2024", sheet: null, formula: "Data!$A$1:$A$2" },
			{ name: "Alias", sheet: null, formula: "YTD2024" }
		]
		const listed = nameBoxNames(2, sheets, past)

		expect(listed).toEqual(["Alias", "YTD2024"])

		for (const input of [...listed, "ytd2024"]) {
			const target = parseNameBox(input)

			expect(target === null ? null : resolveNameBox(target, 2, sheets, past), input).toEqual({
				sheet: 1,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 0 }
			})
		}

		expect(go("XFE1", 1)).toBeNull()
	})

	it("reads a name's relative references from the active cell, as the Name Manager shows them", () => {
		// Data!A1:A10 and Data!$B1 as typed at D5, kept as read from A1.
		const relative: NameBoxDefinedNames = [
			{ name: "Total", sheet: null, formula: "Data!XFB1048573:XFB6" },
			{ name: "Mixed", sheet: null, formula: "=Data!$B1048573" },
			{ name: "Alias", sheet: null, formula: "Total" },
			{ name: "Fixed", sheet: null, formula: "Data!$B$2:$B$9" }
		]
		const at = (input: string, row: number, col: number) => {
			const target = parseNameBox(input)

			return target === null ? null : resolveNameBox(target, 2, sheets, relative, { row, col })
		}

		expect(at("Total", 4, 3)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: 9, endCol: 0 } })
		expect(at("Total", 5, 4)).toEqual({ sheet: 1, range: { startRow: 1, startCol: 1, endRow: 10, endCol: 1 } })
		expect(at("Mixed", 4, 3)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 1, endRow: 0, endCol: 1 } })
		expect(at("Alias", 4, 3)).toEqual(at("Total", 4, 3))
		expect(at("Fixed", 4, 3)).toEqual({ sheet: 1, range: { startRow: 1, startCol: 1, endRow: 8, endCol: 1 } })
		// A reference typed into the box is no name's: it stays where it says.
		expect(at("A1", 4, 3)).toEqual({ sheet: 2, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } })
	})

	it("reads a built-in name's references as written, as printing does", () => {
		const area: NameBoxDefinedNames = [{ name: "_xlnm.Print_Area", sheet: 1, formula: "Data!A1:C10" }]
		const target = parseNameBox("Print_Area")

		expect(target === null ? null : resolveNameBox(target, 1, sheets, area, { row: 4, col: 3 })).toEqual({
			sheet: 1,
			range: { startRow: 0, startCol: 0, endRow: 9, endCol: 2 }
		})
	})

	it("lists the names a sheet can go to, sorted, its own hiding the workbook's", () => {
		expect(nameBoxNames(1, sheets, names)).toEqual(["Alias", "Print_Area", "Totals", "Whole"])
		expect(nameBoxNames(2, sheets, names)).toEqual(["Alias", "Other", "Totals", "Whole"])
	})

	it("looks names up as a pass in order would: the first of a scope's names wins whatever its case", () => {
		const twice: NameBoxDefinedNames = [
			{ name: "Spot", sheet: null, formula: "Data!$A$1" },
			{ name: "SPOT", sheet: null, formula: "Data!$B$2" },
			{ name: "spot", sheet: 1, formula: "Data!$C$3" },
			{ name: "Spot", sheet: 1, formula: "Data!$D$4" }
		]
		const at = (input: string, own: number) => {
			const target = parseNameBox(input)

			return target === null ? null : resolveNameBox(target, own, sheets, twice)
		}

		expect(at("spot", 2)).toEqual({ sheet: 1, range: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 } })
		expect(at("SPOT", 1)).toEqual({ sheet: 1, range: { startRow: 2, startCol: 2, endRow: 2, endCol: 2 } })
		expect(nameBoxNames(1, sheets, twice)).toEqual(["Spot"])
		expect(nameBoxNames(2, sheets, twice)).toEqual(["Spot"])
	})

	it("lists thousands of names in one pass over them, not one pass per name", () => {
		const many: NameBoxDefinedNames = Array.from({ length: 2000 }, (_, k) => ({
			name: `Name${String(k)}`,
			sheet: k % 2 === 0 ? null : 1,
			formula: k % 3 === 0 ? `Name${String(k + 1)}` : `Data!$A$${String(k + 1)}`
		}))
		const upper = vi.spyOn(String.prototype, "toUpperCase")

		try {
			expect(nameBoxNames(1, sheets, many)).toHaveLength(2000)
			expect(nameBoxNames(2, sheets, many).length).toBeGreaterThan(0)
			// A few per name (its key, the lookups it follows); a pass per name would be millions.
			expect(upper.mock.calls.length).toBeLessThan(many.length * 12)
		} finally {
			upper.mockRestore()
		}
	})

	it("selects a place grown to the merges it cuts, from its top-left cell", () => {
		const merges = [{ startRow: 0, startCol: 0, endRow: 1, endCol: 1 }]
		const selection = nameBoxSelection({ startRow: 1, startCol: 1, endRow: 2, endCol: 2 }, merges)

		expect(selection.ranges).toEqual([{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }])
		expect(selection.active).toEqual({ row: 0, col: 0 })
	})

	it("shows the active cell, a merge by its top left", () => {
		const range = { startRow: 0, startCol: 0, endRow: 2, endCol: 2 }

		const merge = { startRow: 0, startCol: 0, endRow: 1, endCol: 1 }

		const active = { row: 1, col: 2 }

		expect(nameBoxShown({ active, anchor: { row: 0, col: 0 }, focus: { row: 2, col: 2 }, ranges: [range] }, [])).toBe("C2")
		expect(nameBoxShown(nameBoxSelection({ startRow: 1, startCol: 1, endRow: 1, endCol: 1 }, [merge]), [merge])).toBe("A1")
		// The merge made of cells selected backwards.
		expect(nameBoxShown({ active, anchor: active, focus: { row: 0, col: 0 }, ranges: [range] }, [range])).toBe("A1")
	})
})

describe("view-only and refusal messages", () => {
	const base = { editable: true, readOnlyReason: undefined, unnamed: false, renamed: false, kind: "xlsx" } as const

	it("names every view-only reason with a string the catalog has", () => {
		for (const reason of [
			"legacyFormat",
			"lossy",
			"tooLarge",
			"unsafe",
			"signed",
			"readOnlyRecommended",
			"modifyPassword",
			"incomplete"
		] as const) {
			expect(preview).toHaveProperty(viewOnlyKey(reason, "xlsx"))
		}

		expect(viewOnlyKey("incomplete", "csv")).toBe("previewSheetReadOnlyIncomplete")

		expect(viewOnlyKey("unsafe", "csv")).toBe("previewSpreadsheetReadOnlyUnsafe")
		expect(viewOnlyKey("unsafe", "xlsx")).toBe("previewSpreadsheetReadOnlyLossy")
	})

	it("says why a CSV download was refused: too large, a text file read in part, or that it failed", () => {
		expect(csvRefusalKey({ reason: "tooLarge", detail: "csv" })).toBe("previewSheetDownloadCsvTooLarge")
		expect(csvRefusalKey({ reason: "tooLarge", detail: "incomplete" })).toBe("previewSheetReadOnlyIncomplete")
		expect(csvRefusalKey({ reason: "unsupported", detail: "unreadable" })).toBe("previewSheetDownloadCsvFailed")

		for (const key of ["previewSheetDownloadCsvTooLarge", "previewSheetReadOnlyIncomplete", "previewSheetDownloadCsvFailed"]) {
			expect(preview).toHaveProperty(key)
		}
	})

	it("puts the app's own reasons before the session's verdict, and says a legacy workbook whoever looks", () => {
		const lossy = { state: "viewOnly", reason: "lossy" } as const

		expect(readOnlyNoteKey({ ...base, unnamed: true, writability: lossy })).toBe("previewSpreadsheetReadOnlyUnnamed")
		expect(readOnlyNoteKey({ ...base, renamed: true, writability: lossy })).toBe("previewSpreadsheetReadOnlyRenamed")
		expect(readOnlyNoteKey({ ...base, writability: lossy })).toBe("previewSpreadsheetReadOnlyLossy")
		expect(readOnlyNoteKey({ ...base, writability: { state: "checking" } })).toBe("previewSpreadsheetCheckingWritable")
		expect(readOnlyNoteKey({ ...base, writability: { state: "unproven" } })).toBeNull()
		expect(readOnlyNoteKey({ ...base, editable: false, writability: lossy })).toBeNull()
		expect(readOnlyNoteKey({ ...base, editable: false, readOnlyReason: "renamed", writability: lossy })).toBe(
			"previewSpreadsheetReadOnlyRenamed"
		)
		expect(readOnlyNoteKey({ ...base, editable: false, writability: { state: "viewOnly", reason: "legacyFormat" } })).toBe(
			"previewSpreadsheetReadOnlyXls"
		)
	})

	it("gives every refusal a string the catalog has, a view-only one by its verdict", () => {
		const reasons = [
			"readOnly",
			"tooLarge",
			"sheetName",
			"lastSheet",
			"formula",
			"arrayFormula",
			"tableHeader",
			"structureLocked",
			"pivot",
			"merged",
			"protectedSheet",
			"protectedWorkbook",
			"encoding",
			"styleLimit",
			"unsupported"
		] as const

		for (const reason of reasons) {
			expect(preview).toHaveProperty(refusalKey({ reason }, "xlsx"))
		}

		expect(refusalKey({ reason: "readOnly", detail: "signed" }, "xlsx")).toBe("previewSheetReadOnlySigned")
		expect(refusalKey({ reason: "readOnly", detail: "something else" }, "xlsx")).toBe("previewSpreadsheetReadOnlyLossy")
		// A sort over merged cells of different sizes says so, as Excel does.
		expect(refusalKey({ reason: "merged", detail: "mergeSize" }, "xlsx")).toBe("previewSheetSortMergeSize")
		expect(preview).toHaveProperty("previewSheetSortMergeSize")
		// Excel's two refusals of a selection of several ranges.
		expect(refusalKey({ reason: "multipleSelection", detail: "overlapping" }, "xlsx")).toBe("previewSheetOverlappingSelections")
		expect(refusalKey({ reason: "multipleSelection", detail: "mixed" }, "xlsx")).toBe("previewSheetMultipleSelections")
		expect(refusalKey({ reason: "multipleSelection" }, "xlsx")).toBe("previewSheetMultipleSelections")
		expect(preview).toHaveProperty("previewSheetOverlappingSelections")
		expect(preview).toHaveProperty("previewSheetMultipleSelections")
		// A new table's and a text file's split's own refusals.
		expect(refusalKey({ reason: "structureLocked", detail: "tableOverlap" }, "xlsx")).toBe("previewSheetTableOverlap")
		expect(refusalKey({ reason: "structureLocked", detail: "tables" }, "xlsx")).toBe("previewSpreadsheetStructureLocked")
		expect(refusalKey({ reason: "arrayFormula", detail: "table" }, "xlsx")).toBe("previewSheetTableArrayFormula")
		expect(refusalKey({ reason: "tooLarge", detail: "pastEnd" }, "csv")).toBe("previewSheetTextToColumnsPastEnd")

		// A table's resize refusals.
		expect(refusalKey({ reason: "structureLocked", detail: "tableResize" }, "xlsx")).toBe("previewSheetTableResizeInvalid")
		expect(refusalKey({ reason: "structureLocked", detail: "tableTotals" }, "xlsx")).toBe("previewSheetTableResizeTotals")
		expect(refusalKey({ reason: "structureLocked", detail: "tableColumn" }, "xlsx")).toBe("previewSheetTableColumnNamed")
		expect(refusalKey({ reason: "structureLocked", detail: "tableRows" }, "xlsx")).toBe("previewSheetTableRows")
		expect(refusalKey({ reason: "structureLocked", detail: "queryTable" }, "xlsx")).toBe("previewSheetTableBound")
		expect(refusalKey({ reason: "unsupported", detail: "tableStyle" }, "xlsx")).toBe("previewSheetTableStyleUnknown")
		expect(refusalKey({ reason: "unsupported", detail: "noTable" }, "xlsx")).toBe("previewSheetUnsupported")

		for (const key of [
			"previewSheetTableOverlap",
			"previewSheetTableArrayFormula",
			"previewSheetTextToColumnsPastEnd",
			"previewSheetTableResizeInvalid",
			"previewSheetTableResizeTotals",
			"previewSheetTableColumnNamed",
			"previewSheetTableRows",
			"previewSheetTableBound",
			"previewSheetTableStyleUnknown"
		])
			expect(preview).toHaveProperty(key)
	})
})

describe("event relay", () => {
	it("holds events until a target attaches, then passes them on in order", () => {
		const relay = new SheetEventRelay()
		const seen: SheetEvent["type"][] = []
		const engine = (state: "building" | "ready"): SheetEvent => ({ type: "engine", state })

		relay.emit(engine("building"))
		relay.emit({ type: "progress", task: "open", done: 1, total: 2 })

		const detach = relay.attach(event => seen.push(event.type))

		relay.emit(engine("ready"))
		expect(seen).toEqual(["engine", "progress", "engine"])

		detach()
		relay.emit(engine("ready"))
		expect(seen).toHaveLength(3)

		relay.attach(event => seen.push(event.type))
		expect(seen).toHaveLength(4)
	})
})
