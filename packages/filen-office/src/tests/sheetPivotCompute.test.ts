import { describe, expect, it } from "vitest"
import {
	computePivot as computeOrRefuse,
	dataFieldName,
	pivotIndex,
	pivotItemOf,
	pivotTable,
	pivotTableBytes,
	pivotValue,
	PIVOT_TEXT_EN,
	type PivotCell,
	type PivotLayout,
	type PivotOutput,
	type PivotTable
} from "../core/sheet/pivot/compute"
import { budget, cpuMs } from "./timing"

// Pivot tables calculated from records: grouping, ordering, aggregates, subtotals and grand totals, and the layout
// Excel gives compact and tabular forms.

function cell(value: string | number | boolean | null): PivotCell {
	if (value === null) return { kind: "empty", number: Number.NaN, text: "", format: "General" }
	if (typeof value === "number") return { kind: "number", number: value, text: String(value), format: "General" }
	if (typeof value === "boolean") return { kind: "boolean", number: value ? 1 : 0, text: value ? "TRUE" : "FALSE", format: "General" }
	if (value.startsWith("#")) return { kind: "error", number: Number.NaN, text: value, format: "General" }

	return { kind: "text", number: Number.NaN, text: value, format: "General" }
}

function source(rows: readonly (readonly (string | number | boolean | null)[])[]): PivotTable {
	const [head = [], ...records] = rows

	return pivotTable(
		head.map(name => String(name)),
		records.length,
		(record, field) => cell(records[record]?.[field] ?? null)
	)
}

const SALES = source([
	["Region", "Product", "Sales"],
	["East", "A", 10],
	["West", "A", 20],
	["east", "B", 5],
	["West", "B", 7],
	["East", "A", 3]
])

function layout(patch: Partial<PivotLayout>): PivotLayout {
	return {
		rows: [],
		cols: [],
		values: [],
		filters: [],
		hidden: new Map(),
		compact: true,
		rowGrandTotals: true,
		colGrandTotals: true,
		noSubtotals: new Set(),
		...patch
	}
}

// The body as rows of text ("" where no cell is).
function grid(output: PivotOutput): string[][] {
	const rows = Array.from({ length: output.rows }, () => Array.from({ length: output.cols }, () => ""))

	for (const entry of output.cells) {
		const value = entry.value
		const row = rows[entry.row]

		if (row !== undefined) row[entry.col] = value.kind === "number" ? String(value.number) : value.text
	}

	return rows
}

const SUM_SALES = { field: 2, fn: "sum", name: "Sum of Sales" } as const

function computePivot(table: PivotTable, shape: PivotLayout): PivotOutput {
	const output = computeOrRefuse(table, shape)

	if (output === null) throw new Error("refused")

	return output
}

describe("pivot calculation", () => {
	it("groups rows in compact form with a grand total, text items without case", () => {
		const output = computePivot(SALES, layout({ rows: [0], values: [SUM_SALES] }))

		expect(grid(output)).toEqual([
			["Row Labels", "Sum of Sales"],
			["East", "18"],
			["West", "27"],
			["Grand Total", "45"]
		])
		expect([output.firstHeaderRow, output.firstDataRow, output.firstDataCol]).toEqual([1, 1, 1])
	})

	it("crosses rows with columns, with totals both ways", () => {
		const output = computePivot(SALES, layout({ rows: [0], cols: [1], values: [SUM_SALES] }))

		expect(grid(output)).toEqual([
			["Sum of Sales", "Column Labels", "", ""],
			["Row Labels", "A", "B", "Grand Total"],
			["East", "13", "5", "18"],
			["West", "20", "7", "27"],
			["Grand Total", "33", "12", "45"]
		])
		expect([output.firstHeaderRow, output.firstDataRow, output.firstDataCol]).toEqual([1, 2, 1])
	})

	it("nests row fields: compact form puts subtotals on the group's row, tabular form below it", () => {
		const compact = computePivot(SALES, layout({ rows: [0, 1], values: [SUM_SALES] }))

		expect(grid(compact)).toEqual([
			["Row Labels", "Sum of Sales"],
			["East", "18"],
			["A", "13"],
			["B", "5"],
			["West", "27"],
			["A", "20"],
			["B", "7"],
			["Grand Total", "45"]
		])
		expect(compact.cells.find(entry => entry.row === 2 && entry.col === 0)?.indent).toBe(1)

		const tabular = computePivot(SALES, layout({ rows: [0, 1], values: [SUM_SALES], compact: false }))

		expect(grid(tabular)).toEqual([
			["Region", "Product", "Sum of Sales"],
			["East", "A", "13"],
			["", "B", "5"],
			["East Total", "", "18"],
			["West", "A", "20"],
			["", "B", "7"],
			["West Total", "", "27"],
			["Grand Total", "", "45"]
		])

		const noSubtotals = computePivot(SALES, layout({ rows: [0, 1], values: [SUM_SALES], compact: false, noSubtotals: new Set([0]) }))

		expect(grid(noSubtotals).map(row => row[0])).toEqual(["Region", "East", "", "West", "", "Grand Total"])
	})

	it("shows several data fields side by side, each aggregated its own way", () => {
		const output = computePivot(
			SALES,
			layout({
				rows: [1],
				values: [
					SUM_SALES,
					{ field: 2, fn: "count", name: "Count of Sales" },
					{ field: 2, fn: "average", name: "Average of Sales" }
				]
			})
		)

		expect(grid(output)).toEqual([
			["Row Labels", "Sum of Sales", "Count of Sales", "Average of Sales"],
			["A", "33", "3", "11"],
			["B", "12", "2", "6"],
			["Grand Total", "45", "5", "9"]
		])
		expect(output.firstHeaderRow).toBe(0)

		const crossed = computePivot(
			SALES,
			layout({ rows: [0], cols: [1], values: [SUM_SALES, { field: 2, fn: "max", name: "Max of Sales" }] })
		)

		expect(grid(crossed)).toEqual([
			["", "Column Labels", "", "", "", "", ""],
			["", "A", "", "B", "", "Total Sum of Sales", "Total Max of Sales"],
			["Row Labels", "Sum of Sales", "Max of Sales", "Sum of Sales", "Max of Sales", "", ""],
			["East", "13", "10", "5", "5", "18", "10"],
			["West", "20", "20", "7", "7", "27", "20"],
			["Grand Total", "33", "20", "12", "7", "45", "20"]
		])
	})

	it("leaves out the records of hidden items, in a filter or an area, and says what a filter shows", () => {
		const filtered = computePivot(
			SALES,
			layout({ rows: [1], filters: [0], values: [SUM_SALES], hidden: new Map([[0, new Set(["swest"])]]) })
		)

		expect(grid(filtered)).toEqual([
			["Row Labels", "Sum of Sales"],
			["A", "13"],
			["B", "5"],
			["Grand Total", "18"]
		])
		expect(filtered.pages).toEqual([{ name: "Region", value: "East" }])
		expect(computePivot(SALES, layout({ rows: [1], filters: [0], values: [SUM_SALES] })).pages).toEqual([
			{ name: "Region", value: "(All)" }
		])

		const area = computePivot(SALES, layout({ rows: [1], values: [SUM_SALES], hidden: new Map([[1, new Set(["sb"])]]) }))

		expect(grid(area)).toEqual([
			["Row Labels", "Sum of Sales"],
			["A", "33"],
			["Grand Total", "33"]
		])
	})

	it("orders items as Excel does: numbers, text, logical values, errors, then the blank item", () => {
		const mixed = source([
			["Key", "N"],
			["b", 1],
			[2, 1],
			[null, 1],
			[true, 1],
			["A", 1],
			[1, 1],
			["#N/A", 1]
		])
		const output = computePivot(mixed, layout({ rows: [0], values: [{ field: 1, fn: "count", name: "Count of N" }] }))

		expect(grid(output).map(row => row[0])).toEqual(["Row Labels", "1", "2", "A", "b", "TRUE", "#N/A", "(blank)", "Grand Total"])
		// Numeric items stay numbers.
		expect(output.cells.find(entry => entry.row === 1 && entry.col === 0)?.value).toEqual({
			kind: "number",
			number: 1,
			format: "General"
		})
	})

	it("aggregates as Excel's functions do, errors and empty groups included", () => {
		const data = source([
			["K", "V"],
			["x", 2],
			["x", 4],
			["x", "text"],
			["y", null],
			["z", "#DIV/0!"],
			["z", 1]
		])
		const value = (fn: "stdDev" | "varp" | "countNums" | "count" | "sum" | "product" | "min"): string[] =>
			grid(computePivot(data, layout({ rows: [0], values: [{ field: 1, fn, name: fn }] }))).map(row => row[1] ?? "")

		expect(value("sum")).toEqual(["sum", "6", "0", "#DIV/0!", "#DIV/0!"])
		expect(value("count")).toEqual(["count", "3", "0", "2", "5"])
		expect(value("countNums")).toEqual(["countNums", "2", "0", "1", "3"])
		expect(value("product")).toEqual(["product", "8", "0", "#DIV/0!", "#DIV/0!"])
		expect(value("min")).toEqual(["min", "2", "0", "#DIV/0!", "#DIV/0!"])
		expect(value("varp")).toEqual(["varp", "1", "#DIV/0!", "#DIV/0!", "#DIV/0!"])
		expect(Number(value("stdDev")[1])).toBeCloseTo(Math.SQRT2, 12)
	})

	it("is Excel's empty placeholder without fields, and names data fields uniquely", () => {
		const empty = computePivot(SALES, layout({}))

		expect(empty).toMatchObject({ empty: true, rows: 18, cols: 3, cells: [] })
		expect(dataFieldName("sum", "Sales", new Set())).toBe("Sum of Sales")
		expect(dataFieldName("sum", "Sales", new Set(["sum of sales"]))).toBe("Sum of Sales2")
		expect(dataFieldName("countNums", "Sales", new Set())).toBe("Count of Sales")
	})

	it("names data fields as the app's text says, the names filled in as they are", () => {
		const text = { ...PIVOT_TEXT_EN, dataField: "{function} von {field}", functions: { ...PIVOT_TEXT_EN.functions, sum: "Summe" } }

		expect(dataFieldName("sum", "Umsatz", new Set(), text)).toBe("Summe von Umsatz")
		expect(dataFieldName("sum", "Umsatz", new Set(["summe von umsatz"]), text)).toBe("Summe von Umsatz2")
		expect(dataFieldName("sum", "$& {function}", new Set(), text)).toBe("Summe von $& {function}")
	})

	it("counts the captions over the columns in its size when they are more than the columns", () => {
		const table = source([
			["Region", "Year", "Quarter", "Sales"],
			["East", 2024, "Q1", 1],
			["West", 2025, "Q2", 2]
		])
		const sum = { field: 3, fn: "sum" as const, name: "Sum" }
		const count = { field: 3, fn: "count" as const, name: "Count" }
		const bare = { rowGrandTotals: false, colGrandTotals: false, noSubtotals: new Set([0, 1, 2]) }
		const oneItem = new Map([[1, new Set(["n2025"])]])
		const none = new Map([
			[0, new Set(["seast"])],
			[1, new Set(["n2025"])]
		])
		const tabular = { rows: [0], cols: [1, 2], values: [sum], compact: false }
		const cases: readonly (readonly [string, Partial<PivotLayout>, number])[] = [
			["one item, no totals", { ...tabular, ...bare, hidden: oneItem }, 3],
			["no record", { ...tabular, hidden: none }, 3],
			["no record, several values", { ...tabular, values: [sum, count], hidden: none }, 4],
			["no record, no row field", { ...tabular, rows: [], filters: [0], hidden: none }, 3],
			["compact, no record or grand total", { ...tabular, ...bare, compact: true, hidden: none }, 2],
			["compact, no record", { ...tabular, compact: true, hidden: none }, 2],
			["as wide as its columns", tabular, 6],
			["no column field", { rows: [0], values: [sum], compact: false }, 2],
			["no column field or value", { rows: [0], compact: true }, 1]
		]

		for (const [name, shape, cols] of cases) {
			const output = computePivot(table, layout(shape))
			const outside = output.cells.filter(entry => entry.row >= output.rows || entry.col >= output.cols)

			expect([name, output.cols, outside]).toEqual([name, cols, []])
		}
	})

	it("handles many records in one pass", () => {
		const records = 200_000
		const table = pivotTable(["G", "V"], records, (record, field) => (field === 0 ? cell(`g${String(record % 50)}`) : cell(record % 7)))
		const output = computePivot(table, layout({ rows: [0], values: [{ field: 1, fn: "sum", name: "S" }] }))
		const total = output.cells.find(entry => entry.row === output.rows - 1 && entry.col === 1)?.value

		expect(output.rows).toBe(52)
		expect(total).toEqual({
			kind: "number",
			number: Array.from({ length: records }, (_, n) => n % 7).reduce((a, b) => a + b, 0),
			format: "General"
		})
	})
	it("refuses a table larger than a sheet or one edit, before aggregating", () => {
		// Every record its own row item and column item: 10,000 by 10,000 entries.
		const records = 10_000
		const table = pivotTable(["R", "C", "V"], records, (record, field) => cell(field === 2 ? 1 : record))
		const started = cpuMs()

		expect(computeOrRefuse(table, layout({ rows: [0], cols: [1], values: [{ field: 2, fn: "sum", name: "S" }] }))).toBeNull()
		// More column items than a sheet has columns.
		const wide = pivotTable(["C", "V"], 20_000, (record, field) => cell(field === 1 ? 1 : record))

		expect(computeOrRefuse(wide, layout({ cols: [0], values: [{ field: 1, fn: "sum", name: "S" }] }))).toBeNull()
		expect(cpuMs() - started).toBeLessThan(budget(2000))
		// Within the bounds it is laid out.
		expect(computeOrRefuse(table, layout({ rows: [0], values: [{ field: 2, fn: "sum", name: "S" }] }))?.rows).toBe(records + 2)
	})

	it("shows the table's own captions and field names", () => {
		const output = computePivot(
			SALES,
			layout({
				rows: [0],
				cols: [1],
				values: [SUM_SALES],
				captions: { grandTotal: "All", rowHeader: "Regions", colHeader: "Products", missing: "-" },
				fieldCaptions: new Map([[0, "Area"]])
			})
		)

		expect(grid(output)).toEqual([
			["Sum of Sales", "Products", "", ""],
			["Regions", "A", "B", "All"],
			["East", "13", "5", "18"],
			["West", "20", "7", "27"],
			["All", "33", "12", "45"]
		])

		const tabular = computePivot(
			SALES,
			layout({ rows: [0], values: [SUM_SALES], compact: false, fieldCaptions: new Map([[0, "Area"]]) })
		)

		expect(grid(tabular)[0]).toEqual(["Area", "Sum of Sales"])

		const sparse = computePivot(
			source([
				["R", "C", "V"],
				["a", "x", 1],
				["b", "y", "#N/A"]
			]),
			layout({ rows: [0], cols: [1], values: [{ field: 2, fn: "sum", name: "S" }], captions: { missing: "-", error: "err" } })
		)

		expect(grid(sparse).slice(2, 4)).toEqual([
			["a", "1", "-", "1"],
			["b", "-", "err", "err"]
		])
	})

	it("reads what GETPIVOTDATA names: a cell, a subtotal, a grand total, or #REF! where the table shows none", () => {
		const region = SALES.fields[0]
		const product = SALES.fields[1]

		if (region === undefined || product === undefined) throw new Error("fields")

		const east = pivotItemOf(region, "EAST")
		const west = pivotItemOf(region, "West")
		const a = pivotItemOf(product, "a")
		const b = pivotItemOf(product, "B")
		const sum = { field: 2, fn: "sum" as const, name: "Sum of Sales" }
		const nested = layout({ rows: [0, 1], values: [sum] })
		const number = (n: number): unknown => ({ kind: "number", number: n, format: "General" })

		expect([east, west, a, b].every(item => item >= 0)).toBe(true)
		expect(pivotItemOf(region, "North")).toBe(-1)
		expect(pivotValue(SALES, nested, 0, [])).toEqual(number(45))
		expect(pivotValue(SALES, nested, 0, [{ field: 0, item: east }])).toEqual(number(18))
		expect(
			pivotValue(SALES, nested, 0, [
				{ field: 0, item: east },
				{ field: 1, item: a }
			])
		).toEqual(number(13))
		// An inner field without its outer one: no cell shows that total.
		expect(pivotValue(SALES, nested, 0, [{ field: 1, item: a }])).toBe("ref")
		// A field not in the table, a data field it lacks.
		expect(pivotValue(SALES, layout({ rows: [0], values: [sum] }), 0, [{ field: 1, item: a }])).toBe("ref")
		expect(pivotValue(SALES, nested, 1, [])).toBe("ref")
		// No subtotals for the outer field, no grand total row.
		expect(pivotValue(SALES, layout({ rows: [0, 1], values: [sum], noSubtotals: new Set([0]) }), 0, [{ field: 0, item: east }])).toBe(
			"ref"
		)
		expect(pivotValue(SALES, layout({ rows: [0], values: [sum], colGrandTotals: false }), 0, [])).toBe("ref")

		// Across columns: the cell where both meet, an empty one, and a hidden item.
		const crossed = layout({ rows: [0], cols: [1], values: [sum] })
		const lone = source([
			["Region", "Product", "Sales"],
			["East", "A", 1],
			["West", "B", 2]
		])
		const loneRegion = lone.fields[0]
		const loneProduct = lone.fields[1]

		if (loneRegion === undefined || loneProduct === undefined) throw new Error("fields")

		expect(
			pivotValue(SALES, crossed, 0, [
				{ field: 1, item: b },
				{ field: 0, item: west }
			])
		).toEqual(number(7))
		expect(
			pivotValue(lone, crossed, 0, [
				{ field: 0, item: pivotItemOf(loneRegion, "East") },
				{ field: 1, item: pivotItemOf(loneProduct, "B") }
			])
		).toBe("empty")
		expect(
			pivotValue(SALES, layout({ rows: [0], values: [sum], hidden: new Map([[0, new Set(["swest"])]]) }), 0, [
				{ field: 0, item: west }
			])
		).toBe("ref")

		// A report filter named with the one item it shows; the totals leave out what it hides.
		const filtered = layout({ rows: [1], filters: [0], values: [sum], hidden: new Map([[0, new Set(["swest"])]]) })

		expect(pivotValue(SALES, filtered, 0, [{ field: 0, item: east }])).toEqual(number(18))
		expect(pivotValue(SALES, filtered, 0, [{ field: 1, item: b }])).toEqual(number(5))
		expect(pivotValue(SALES, layout({ rows: [1], filters: [0], values: [sum] }), 0, [{ field: 0, item: east }])).toBe("ref")

		// Other functions, numbers named by value.
		const sales = SALES.fields[2]

		if (sales === undefined) throw new Error("fields")

		expect(
			pivotValue(SALES, layout({ rows: [2], values: [{ field: 0, fn: "count", name: "Count" }] }), 0, [
				{ field: 2, item: pivotItemOf(sales, 20) }
			])
		).toEqual(number(1))
		expect(
			pivotValue(SALES, layout({ rows: [0], values: [{ field: 2, fn: "average", name: "Average" }] }), 0, [{ field: 0, item: east }])
		).toEqual(number(6))
	})

	it("names an item with outer spaces by its own text first, then by its text without them", () => {
		const table = source([["Region"], ["East "], ["West"], ["West "], [" "]])
		const region = table.fields[0]

		if (region === undefined) throw new Error("fields")

		const item = (text: string): string | undefined => region.items[pivotItemOf(region, text)]?.label

		expect(["East ", "EAST ", "East", " east"].map(item)).toEqual(["East ", "East ", "East ", "East "])
		expect(["West", "West ", "west ", " West "].map(item)).toEqual(["West", "West ", "West ", "West"])
		expect([" ", "", "  ", "North "].map(item)).toEqual([" ", undefined, undefined, undefined])
	})

	it("answers every GETPIVOTDATA of a layout from one aggregation, each data field apart", () => {
		const region = SALES.fields[0]

		if (region === undefined) throw new Error("fields")

		const east = pivotItemOf(region, "East")
		const values = [
			{ field: 2, fn: "sum" as const, name: "Sum of Sales" },
			{ field: 2, fn: "max" as const, name: "Max of Sales" },
			{ field: 7, fn: "sum" as const, name: "Gone" }
		]
		const crossed = layout({ rows: [0], cols: [1], values })
		const index = pivotIndex(SALES, crossed)
		const asked: [number, { field: number; item: number }[]][] = [
			[0, []],
			[1, []],
			[0, [{ field: 0, item: east }]],
			[1, [{ field: 0, item: east }]],
			[2, []]
		]

		for (const [value, pairs] of asked)
			expect(pivotValue(SALES, crossed, value, pairs, index)).toEqual(pivotValue(SALES, crossed, value, pairs))

		expect(pivotValue(SALES, crossed, 1, [{ field: 0, item: east }], index)).toEqual({ kind: "number", number: 10, format: "General" })
	})

	it("makes the aggregates of a layout that could outgrow an edit as they are asked for, answering alike", () => {
		const lone = source([
			["Region", "Product", "Sales"],
			["East", "A", 0.1],
			["West", "B", 2],
			["North", "A", "#N/A"],
			["West", "A", null],
			["East", "B", "#DIV/0!"],
			["East", "A", 0.2],
			["North", "B", 0.7]
		])
		const values = [
			{ field: 2, fn: "sum" as const, name: "Sum of Sales" },
			{ field: 2, fn: "count" as const, name: "Count of Sales" },
			{ field: 2, fn: "average" as const, name: "Average of Sales" }
		]
		const layouts = [
			layout({ rows: [0], cols: [1], values }),
			layout({ rows: [0, 1], values, noSubtotals: new Set([0]) }),
			layout({ rows: [1], filters: [0], values, hidden: new Map([[0, new Set(["swest", "snorth"])]]) }),
			layout({ rows: [0], cols: [1], values, hidden: new Map([[1, new Set(["sb"])]]), rowGrandTotals: false }),
			// Every record hidden: the grand total is there, empty.
			layout({ rows: [0], cols: [1], values, hidden: new Map([[0, new Set(["seast", "swest", "snorth"])]]) }),
			layout({ cols: [1, 0], values })
		]
		const [region, product] = lone.fields

		if (region === undefined || product === undefined) throw new Error("fields")

		// Every value, with no item, one, or one of each field named (and a field named twice).
		const asked: { field: number; item: number }[][] = [[]]

		for (let r = 0; r < region.items.length; r++) {
			asked.push([{ field: 0, item: r }])

			for (let p = 0; p < product.items.length; p++)
				asked.push(
					[{ field: 1, item: p }],
					[
						{ field: 0, item: r },
						{ field: 1, item: p }
					]
				)
		}

		asked.push([
			{ field: 0, item: 0 },
			{ field: 0, item: 1 }
		])

		for (const shown of layouts) {
			const held = pivotIndex(lone, shown)
			const scanned = pivotIndex(lone, shown, 0)

			expect(held.ranges).toBeNull()
			expect(scanned.ranges).not.toBeNull()

			for (let value = 0; value < values.length; value++)
				for (const pairs of asked)
					expect([value, pairs, pivotValue(lone, shown, value, pairs, scanned)]).toEqual([
						value,
						pairs,
						pivotValue(lone, shown, value, pairs, held)
					])
		}

		const none = layouts[4] ?? layout({})
		const scanned = pivotIndex(lone, none, 0)

		expect(pivotValue(lone, none, 0, [], scanned)).toBe("empty")

		// Each cell's aggregates are made once, for every data field, and held.
		const crossed = layouts[0] ?? layout({})
		const lazy = pivotIndex(lone, crossed, 0)

		pivotValue(lone, crossed, 0, [{ field: 0, item: 0 }], lazy)
		pivotValue(lone, crossed, 2, [{ field: 0, item: 0 }], lazy)
		expect(lazy.accs.size).toBe(1)
		expect(pivotValue(lone, crossed, 0, [], lazy)).toEqual({ kind: "error", text: "#N/A" })
		expect(lazy.accs.size).toBe(2)
	})

	it("counts the bytes a table's records hold", () => {
		const arrays = SALES.fields.reduce(
			(sum, field) => sum + field.rank.byteLength + field.records.byteLength + field.numbers.byteLength + field.kinds.byteLength,
			0
		)

		expect(pivotTableBytes(SALES)).toBeGreaterThan(arrays)
	})
})
