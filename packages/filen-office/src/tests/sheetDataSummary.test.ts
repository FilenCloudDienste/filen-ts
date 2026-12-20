import { describe, expect, it } from "vitest"
import { advancedCriteria, criterionCondition, passesCriteria } from "../core/sheet/data/advancedFilter"
import { consolidate, type ConsolidateSource } from "../core/sheet/data/consolidate"
import { callsSubtotal, subtotalPlan, subtotalRuns } from "../core/sheet/data/subtotal"
import type { FilterCell } from "../core/sheet/filter/criteria"
import { applyFlash, flashPattern, flashWrites } from "../core/sheet/fill/flash"
import { RenderStyleTable } from "../core/sheet/session"
import { bytesSource } from "../core/opc/index"
import { DEFAULT_FILL_LISTS, fillListsOf, fillSeries, type FillValue } from "../core/sheet/fill/series"
import type { SheetCommandResult, SheetOpened, SheetTile } from "../core/sheet/protocol"
import { SortType } from "../core/sheet/sort/order"
import { NUMFMT_EN_US, type NumFmtLocale } from "../core/sheet/numfmt/index"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { advancedRows, filterFeature, loadTables, trackFilteredRows } from "../core/xlsx/edit/filter"
import { openXlsx } from "../core/xlsx/read/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { inThreadTextHost } from "../dom/sheet/text"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE, openFixture, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"
import { budget, cpuMs } from "./timing"

// Fill lists in the regional format's names and the user's own, Flash Fill, Subtotal, Consolidate and Advanced
// Filter: the pure parts, then each over a workbook (what the grid shows, what the saved package holds, undo).

function ok(result: SheetCommandResult): void {
	if (!result.ok) throw new Error(`refused: ${result.refusal.reason} (${result.refusal.detail ?? ""})`)
}

async function texts(opened: SheetOpened, sheet = opened.info.sheets[0]?.id ?? 0): Promise<Map<string, string>> {
	const { tiles } = await opened.session.tiles(sheet, Uint32Array.of(0, 0))

	return tileTexts(tiles[0] as SheetTile)
}

function column(cells: Map<string, string>, col: number, from: number, to: number): string[] {
	const out: string[] = []

	for (let row = from; row <= to; row++) out.push(cells.get(`${row},${col}`) ?? "")

	return out
}

const STRINGS = (values: readonly string[]): string =>
	`<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${values.length}" uniqueCount="${values.length}">${values.map(value => `<si><t>${value}</t></si>`).join("")}</sst>`

const s = (ref: string, index: number): string => `<c r="${ref}" t="s"><v>${index}</v></c>`
const n = (ref: string, value: number): string => `<c r="${ref}"><v>${value}</v></c>`

function texted(value: FillValue): string {
	return value.kind === "text" ? value.text : value.kind
}

describe("fill lists", () => {
	const german = {
		months: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
		monthsShort: ["Jan.", "Feb.", "März", "Apr.", "Mai", "Juni", "Juli", "Aug.", "Sept.", "Okt.", "Nov.", "Dez."],
		days: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
		daysShort: ["So.", "Mo.", "Di.", "Mi.", "Do.", "Fr.", "Sa."]
	}

	it("steps through the regional format's day and month names, not only the English ones", () => {
		const lists = fillListsOf(german, undefined)
		const months = fillSeries([{ kind: "text", text: "Januar" }], "auto", false, undefined, lists)
		const days = fillSeries([{ kind: "text", text: "montag" }], "auto", false, undefined, lists)

		expect([0, 1, 2].map(k => texted(months(k)))).toEqual(["Februar", "März", "April"])
		expect(texted(days(0))).toBe("Dienstag")
		// English names keep stepping beside them.
		expect(texted(fillSeries([{ kind: "text", text: "Jan" }], "auto", false, undefined, lists)(0))).toBe("Feb")
		// Without the regional names a German month is copied.
		expect(fillSeries([{ kind: "text", text: "Januar" }], "auto", false, undefined, DEFAULT_FILL_LISTS)(0).kind).toBe("copy")
	})

	it("steps through the user's custom lists, wrapping, and builds the lists once for the same settings", () => {
		const custom = [["North", "East", "South", "West"], ["solo"]]
		const lists = fillListsOf(undefined, custom)
		const next = fillSeries(
			[
				{ kind: "text", text: "east" },
				{ kind: "text", text: "South" }
			],
			"auto",
			false,
			undefined,
			lists
		)

		expect([0, 1, 2].map(k => texted(next(k)))).toEqual(["West", "North", "East"])
		expect(fillListsOf(undefined, custom)).toBe(lists)
		// A one-item list is no list.
		expect(lists.item("solo")).toBeUndefined()
	})
})

describe("Flash Fill patterns", () => {
	const example = (inputs: string[], output: string) => ({ inputs, output })

	it("reads an initial, fixed punctuation and the last word from one example", () => {
		const parts = flashPattern([example(["John Smith"], "J. Smith")])

		expect(parts).not.toBeNull()
		expect(applyFlash(parts ?? [], ["Mary Jones"])).toBe("M. Jones")
	})

	it("reorders and joins words of two columns", () => {
		const parts = flashPattern([example(["John", "Smith"], "Smith, John"), example(["Ann", "Lee"], "Lee, Ann")])

		expect(applyFlash(parts ?? [], ["Cy", "Twombly"])).toBe("Twombly, Cy")
	})

	it("extracts a part of an address and changes its case", () => {
		const parts = flashPattern([example(["john.smith@example.com"], "JOHN")])

		expect(applyFlash(parts ?? [], ["ann.lee@example.org"])).toBe("ANN")
	})

	it("fills only empty rows, skips a header the examples contradict, and leaves rows the pattern cannot read", () => {
		const grid = [
			["First", "Last", "Full"],
			["John", "Smith", "Smith, John"],
			["Ann", "Lee", ""],
			["", "", ""],
			["Bob", "Ray", ""]
		]
		const writes = flashWrites({ startRow: 0, endRow: 4, startCol: 0, endCol: 2 }, 2, (row, col) => grid[row]?.[col] ?? "")

		expect(writes).toEqual({ rows: [2, 4], texts: ["Lee, Ann", "Ray, Bob"] })
	})

	it("takes a whole astral character as a token's initial, never half a surrogate pair", () => {
		const grid = [
			["John Smith", "J.S."],
			["Mary Jones", "M.J."],
			["\u{20BB7}田 太郎", ""]
		]
		const writes = flashWrites({ startRow: 0, endRow: 2, startCol: 0, endCol: 1 }, 1, (row, col) => grid[row]?.[col] ?? "")

		expect(writes).toEqual({ rows: [2], texts: ["\u{20BB7}.太."] })
	})

	it("finds no pattern in examples that disagree", () => {
		expect(flashPattern([example(["abc"], "x"), example(["abc"], "y")])).toBeNull()
	})
})

describe("Subtotal plans", () => {
	it("groups runs of equal keys and places a total after each and a grand total after the last", () => {
		const keys = ["a", "a", "b", "c", "c"]
		const runs = subtotalRuns(1, 5, row => keys[row - 1] ?? "")

		expect(runs).toEqual([
			{ start: 1, end: 2 },
			{ start: 3, end: 3 },
			{ start: 4, end: 5 }
		])
		expect(subtotalPlan(runs)).toEqual({
			inserts: [
				{ at: 3, count: 1 },
				{ at: 4, count: 1 },
				{ at: 6, count: 2 }
			],
			groups: [
				{ start: 1, end: 2, total: 3 },
				{ start: 4, end: 4, total: 5 },
				{ start: 6, end: 7, total: 8 }
			],
			grand: 9,
			first: 1,
			last: 8
		})
	})

	it("recognises SUBTOTAL calls, not names that end in it", () => {
		expect(callsSubtotal("SUBTOTAL(9,B2:B4)")).toBe(true)
		expect(callsSubtotal("1+subtotal (1,A1:A2)")).toBe(true)
		expect(callsSubtotal("MYSUBTOTAL(1)")).toBe(false)
	})
})

describe("Consolidate", () => {
	const source = (grid: (number | string | null)[][]): ConsolidateSource => ({
		rows: grid.length,
		cols: Math.max(...grid.map(row => row.length)),
		value: (row, col) => grid[row]?.[col] ?? null,
		label: (row, col) => String(grid[row]?.[col] ?? "")
	})

	it("sums by position", () => {
		expect(
			consolidate(
				[
					source([
						[1, 2],
						[3, null]
					]),
					source([[10], [20], [30]])
				],
				"sum",
				false,
				false
			)
		).toEqual([
			[11, 2],
			[23, null],
			[30, null]
		])
	})

	it("matches labels in the top row and left column, case aside, in the order they first appear", () => {
		const north = source([
			[null, "Q1", "Q2"],
			["Apples", 5, 6],
			["Pears", 1, 2]
		])
		const south = source([
			[null, "q2", "Q3"],
			["pears", 10, 7],
			["Plums", 3, 4]
		])

		expect(consolidate([north, south], "sum", true, true)).toEqual([
			[null, "Q1", "Q2", "Q3"],
			["Apples", 5, 6, null],
			["Pears", 1, 12, 7],
			["Plums", null, 3, 4]
		])
		expect(consolidate([north, south], "average", true, true)[2]).toEqual(["Pears", 1, 6, 7])
		expect(consolidate([north, south], "count", true, true)[2]).toEqual(["Pears", 1, 2, 1])
	})

	it("gives the sample and population spreads", () => {
		const values = [2, 4, 4, 4, 5, 5, 7, 9].map(value => source([[value]]))

		expect(consolidate(values, "varP", false, false)).toEqual([[4]])
		expect(consolidate(values, "stdDevP", false, false)).toEqual([[2]])
		expect(consolidate(values, "var", false, false)).toEqual([[32 / 7]])
		expect(consolidate([source([[1]])], "stdDev", false, false)).toEqual([[null]])
	})
})

describe("Advanced Filter criteria", () => {
	const labels = new Map([
		["region", 0],
		["sales", 1]
	])
	const textCell = (text: string): FilterCell => ({ type: SortType.TEXT, number: 0, text, date: false })
	const numberCell = (value: number): FilterCell => ({ type: SortType.NUMBER, number: value, text: String(value), date: false })

	function criteria(grid: (string | number)[][]) {
		const read = advancedCriteria(labels, grid.length, grid[0]?.length ?? 0, (row, col) => {
			const value = grid[row]?.[col] ?? ""

			return typeof value === "number" ? { text: "", number: value, formula: false } : { text: value, number: null, formula: false }
		})

		if ("reason" in read) throw new Error(read.reason)

		return read
	}

	it("reads comparisons, begins-with text and exact text", () => {
		expect(criterionCondition(">=10", null)).toEqual({ operator: "greaterThanOrEqual", value: "10" })
		expect(criterionCondition("No", null)).toEqual({ operator: "equal", value: "No*" })
		expect(criterionCondition("=North", null)).toEqual({ operator: "equal", value: "North" })
		expect(criterionCondition("<>", null)).toEqual({ operator: "notEqual", value: " " })
	})

	it("ands a row's criteria and ors the rows", () => {
		const read = criteria([
			["Region", "Sales"],
			["north", ">100"],
			["=South", ""]
		])
		const row = (region: string, sales: number) => (col: number) => (col === 0 ? textCell(region) : numberCell(sales))

		expect(passesCriteria(read, row("North", 150))).toBe(true)
		expect(passesCriteria(read, row("Northeast", 150))).toBe(true)
		expect(passesCriteria(read, row("North", 50))).toBe(false)
		expect(passesCriteria(read, row("South", 1))).toBe(true)
		expect(passesCriteria(read, row("Southwest", 1))).toBe(false)
	})

	it("refuses a label the list does not have", () => {
		expect(advancedCriteria(labels, 2, 1, row => ({ text: row === 0 ? "Profit" : "1", number: null, formula: false }))).toEqual({
			reason: "criteriaRange",
			detail: "label"
		})
	})
})

// Region | Sales, sorted by region, with a criteria range in D1:E2.
const SALES: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				"<sheetData>" +
				`<row r="1">${s("A1", 0)}${s("B1", 1)}${s("D1", 0)}${s("E1", 1)}</row>` +
				`<row r="2">${s("A2", 2)}${n("B2", 10)}${s("D2", 2)}${s("E2", 4)}</row>` +
				`<row r="3">${s("A3", 2)}${n("B3", 20)}</row>` +
				`<row r="4">${s("A4", 3)}${n("B4", 5)}</row>` +
				`<row r="5">${s("A5", 2)}${n("B5", 20)}</row>` +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["Region", "Sales", "North", "South", ">15"])
}

describe("data.subtotal over a workbook", () => {
	it("inserts SUBTOTAL rows per run and a grand total, groups them as an outline, and undoes", async () => {
		const opened = await openFixture({
			...SALES,
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` +
						`<row r="2">${s("A2", 2)}${n("B2", 10)}</row>` +
						`<row r="3">${s("A3", 2)}${n("B3", 20)}</row>` +
						`<row r="4">${s("A4", 3)}${n("B4", 5)}</row>` +
						"</sheetData>"
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 1 }
		const command = {
			type: "data.subtotal",
			sheet,
			range,
			groupBy: 0,
			fn: 9,
			columns: [1],
			replace: true,
			labels: { group: "{value} Total", grand: "Grand Total" }
		} as const

		await opened.session.intent()
		ok(await opened.session.command(command))

		const cells = await texts(opened)

		expect(column(cells, 0, 0, 6)).toEqual(["Region", "North", "North", "North Total", "South", "South Total", "Grand Total"])
		expect(column(cells, 1, 0, 6)).toEqual(["Sales", "10", "20", "30", "5", "5", "35"])

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheetXml).toContain("<f>SUBTOTAL(9,B2:B3)</f>")
		expect(sheetXml).toContain("<f>SUBTOTAL(9,B2:B6)</f>")
		expect(sheetXml).toMatch(/<row r="2"[^>]*outlineLevel="2"/)
		expect(sheetXml).toMatch(/<row r="4"[^>]*outlineLevel="1"/)
		expect(sheetXml).not.toMatch(/<row r="7"[^>]*outlineLevel/)

		// Again with replace: the old totals go first, so the result is the same.
		ok(await opened.session.command({ ...command, range: { ...range, endRow: 6 } }))
		expect(column(await texts(opened), 0, 0, 7)).toEqual([
			"Region",
			"North",
			"North",
			"North Total",
			"South",
			"South Total",
			"Grand Total",
			""
		])

		ok(await opened.session.command({ type: "data.removeSubtotals", sheet, range: { ...range, endRow: 6 } }))
		expect(column(await texts(opened), 0, 0, 4)).toEqual(["Region", "North", "North", "South", ""])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).not.toContain("outlineLevel")

		ok(await opened.session.undo())
		ok(await opened.session.undo())
		ok(await opened.session.undo())
		expect(column(await texts(opened), 0, 0, 4)).toEqual(["Region", "North", "North", "South", ""])

		const sheetData = (xml: string | undefined): string => /<sheetData>.*<\/sheetData>/.exec(xml ?? "")?.[0] ?? ""

		expect(sheetData(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"])).toBe(
			sheetData(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		)
		opened.session.close()
	})
})

describe("filter.advanced and data.consolidate over a workbook", () => {
	it("hides the rows the criteria range lets through no row of, and shows them again on undo", async () => {
		const opened = await openFixture(SALES)
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 1 }
		const criteria = { sheet, range: { startRow: 0, startCol: 3, endRow: 1, endCol: 4 } }

		await opened.session.intent()
		ok(await opened.session.command({ type: "filter.advanced", sheet, range, criteria, unique: false }))

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheetXml).toMatch(/<row r="2"[^>]*hidden="1"/)
		expect(sheetXml).toMatch(/<row r="4"[^>]*hidden="1"/)
		expect(sheetXml).not.toMatch(/<row r="3"[^>]*hidden="1"/)
		expect(sheetXml).not.toMatch(/<row r="5"[^>]*hidden="1"/)

		ok(await opened.session.undo())
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		opened.session.close()
	})

	it("reads a long list's rows in slices, yielding as its clock runs out", async () => {
		// A label row, then 2,000 rows of two columns where every row repeats the one two above it.
		const rows = ['<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="B1" t="inlineStr"><is><t>Value</t></is></c></row>']

		for (let r = 2; r <= 2001; r++)
			rows.push(`<row r="${String(r)}"><c r="A${String(r)}"><v>${String(r % 2)}</v></c><c r="B${String(r)}"><v>1</v></c></row>`)

		const read = await openXlsx(
			bytesSource(buildFixture({ sheets: [{ name: "List", body: `<sheetData>${rows.join("")}</sheetData>` }] }))
		)

		if (!read.ok) throw new Error(read.reason)

		const document = new XlsxDocument(read.workbook, new RenderStyleTable(), { kind: "xlsx" })

		try {
			const model = await document.ready(0, IMMEDIATE)
			let pauses = 0
			// Always due: each check yields.
			const slicing = { sliceMs: 0, now: () => 0, pause: () => (pauses++, Promise.resolve()) }
			const pass = await advancedRows(
				document,
				model,
				{ startRow: 0, startCol: 0, endRow: 2000, endCol: 1 },
				2000,
				null,
				true,
				slicing
			)

			if ("reason" in pass) throw new Error(pass.reason)

			// Unique records only: the first two rows.
			expect(pass.length).toBe(2000)
			expect(pass.reduce((sum, value) => sum + value, 0)).toBe(2)
			expect([pass[0], pass[1]]).toEqual([1, 1])
			// 4,000 cells checked every 256.
			expect(pauses).toBeGreaterThanOrEqual(15)
		} finally {
			document.close()
		}
	})

	it("copies the unique passing rows with the labels, and refuses to write over data", async () => {
		const opened = await openFixture(SALES)
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 1 }
		const criteria = { sheet, range: { startRow: 0, startCol: 3, endRow: 1, endCol: 4 } }

		await opened.session.intent()
		ok(await opened.session.command({ type: "filter.advanced", sheet, range, criteria, unique: true, copyTo: { row: 6, col: 0 } }))

		const cells = await texts(opened)

		expect(column(cells, 0, 6, 8)).toEqual(["Region", "North", ""])
		expect(column(cells, 1, 6, 8)).toEqual(["Sales", "20", ""])

		const again = await opened.session.command({
			type: "filter.advanced",
			sheet,
			range,
			criteria: null,
			unique: false,
			copyTo: { row: 6, col: 0 }
		})

		expect(again.ok ? null : again.refusal.reason).toBe("occupied")
		opened.session.close()
	})

	it("consolidates by labels into values", async () => {
		const opened = await openFixture(SALES)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "data.consolidate",
				sheet,
				to: { row: 8, col: 0 },
				sources: [{ sheet, range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 } }],
				fn: "sum",
				topRow: true,
				leftColumn: true
			})
		)

		const cells = await texts(opened)

		expect(column(cells, 0, 8, 10)).toEqual(["", "North", "South"])
		expect(column(cells, 1, 8, 10)).toEqual(["Sales", "50", "5"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).not.toContain("<f>")
		opened.session.close()
	})
})

describe("fill.flash", () => {
	const NAMES: Fixture = {
		sheets: [
			{
				name: "Data",
				body:
					"<sheetData>" +
					`<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` +
					`<row r="2">${s("A2", 2)}${s("B2", 3)}</row>` +
					`<row r="3">${s("A3", 4)}</row>` +
					`<row r="4">${s("A4", 5)}</row>` +
					"</sheetData>"
			}
		],
		sharedStrings: STRINGS(["Email", "Name", "john.smith@example.com", "John", "ann.lee@example.org", "cy@example.net"])
	}

	it("fills a workbook column's empty cells from one example, as one undo step", async () => {
		const opened = await openFixture(NAMES)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(await opened.session.command({ type: "fill.flash", sheet, range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 }, col: 1 }))
		expect(column(await texts(opened), 1, 0, 3)).toEqual(["Name", "John", "Ann", "Cy"])

		ok(await opened.session.undo())
		expect(column(await texts(opened), 1, 0, 3)).toEqual(["Name", "John", "", ""])
		opened.session.close()
	})

	it("refuses when the examples make no pattern, and fills a text file", async () => {
		const opened = await openFixture(NAMES)
		const sheet = opened.info.sheets[0]!.id
		const refused = await opened.session.command({
			type: "fill.flash",
			sheet,
			range: { startRow: 0, startCol: 0, endRow: 3, endCol: 0 },
			col: 0
		})

		expect(refused.ok ? null : refused.refusal.reason).toBe("noPattern")
		opened.session.close()

		const text = await inThreadTextHost().open(
			new TextEncoder().encode("Full,First\nJohn Smith,John\nAnn Lee,\n"),
			{ kind: "csv", slicing: IMMEDIATE },
			() => undefined
		)

		if (text.kind !== "opened") throw new Error(text.kind)

		await text.session.intent()
		ok(
			await text.session.command({
				type: "fill.flash",
				sheet: text.info.sheets[0]!.id,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				col: 1
			})
		)

		const saved = await text.session.save()

		expect(saved.ok ? new TextDecoder().decode(saved.bytes) : "").toBe("Full,First\nJohn Smith,John\nAnn Lee,Ann\n")
		text.session.close()
	})

	it("leaves a cell whose formula shows nothing, and fills the blank ones", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` +
						`<row r="2">${s("A2", 2)}<c r="B2" t="str"><f>""</f><v></v></c></row>` +
						`<row r="3">${s("A3", 3)}</row>` +
						"</sheetData>"
				}
			],
			sharedStrings: STRINGS(["john.smith@example.com", "John", "ann.lee@example.org", "cy@example.net"])
		})
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(await opened.session.command({ type: "fill.flash", sheet, range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 }, col: 1 }))
		expect(column(await texts(opened), 1, 0, 2)).toEqual(["John", "", "Cy"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain('<f>""</f>')
		opened.session.close()
	})
})

describe("fill lists in a regional format that declines month names", () => {
	it("steps through the names standing alone as well as those a date writes", () => {
		const polish = {
			months: [
				"stycznia",
				"lutego",
				"marca",
				"kwietnia",
				"maja",
				"czerwca",
				"lipca",
				"sierpnia",
				"września",
				"października",
				"listopada",
				"grudnia"
			],
			monthsShort: ["sty", "lut", "mar", "kwi", "maj", "cze", "lip", "sie", "wrz", "paź", "lis", "gru"],
			monthsAlone: [
				"styczeń",
				"luty",
				"marzec",
				"kwiecień",
				"maj",
				"czerwiec",
				"lipiec",
				"sierpień",
				"wrzesień",
				"październik",
				"listopad",
				"grudzień"
			],
			days: ["niedziela", "poniedziałek", "wtorek", "środa", "czwartek", "piątek", "sobota"],
			daysShort: ["niedz.", "pon.", "wt.", "śr.", "czw.", "pt.", "sob."]
		}
		const lists = fillListsOf(polish, undefined)

		expect(texted(fillSeries([{ kind: "text", text: "Styczeń" }], "auto", false, undefined, lists)(0))).toBe("luty")
		expect(texted(fillSeries([{ kind: "text", text: "stycznia" }], "auto", false, undefined, lists)(0))).toBe("lutego")
	})
})

describe("Flash Fill at scale", () => {
	it("reads a pattern from thousands of long examples, each cell read once", () => {
		const rows = 4_000
		const filler = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu"
		const source = (row: number): string => `Name${String(row)} Surname${String(row)} ${filler}`
		const grid = (row: number, col: number): string =>
			col === 0 ? source(row) : row % 2 === 0 ? `SURNAME${String(row)}, Name${String(row)}` : ""
		let reads = 0
		const writes = flashWrites({ startRow: 0, endRow: rows - 1, startCol: 0, endCol: 1 }, 1, (row, col) => {
			reads++

			return grid(row, col)
		})

		// The search works on the texts read once, however many examples there are.
		expect(reads).toBe(rows * 2)
		expect(writes?.rows.length).toBe(rows / 2)
		expect(writes?.texts[0]).toBe("SURNAME1, Name1")
		expect(writes?.texts.at(-1)).toBe(`SURNAME${String(rows - 1)}, Name${String(rows - 1)}`)
	})

	it("takes another example into the search when the first ones' pattern gets one wrong", () => {
		// "a b" → "a" reads as the first word or the whole first token; "c-d e" → "c-d" settles it on the non-space one.
		const grid = [
			["ab cd", "ab"],
			["ef gh", "ef"],
			["x-y z", "x-y"],
			["p-q r", ""]
		]
		const writes = flashWrites({ startRow: 0, endRow: 3, startCol: 0, endCol: 1 }, 1, (row, col) => grid[row]?.[col] ?? "")

		expect(writes).toEqual({ rows: [3], texts: ["p-q"] })
	})

	it("bounds the search on many repeated short tokens and long outputs", () => {
		for (const word of [(_: number) => "a", (index: number) => String.fromCharCode(97 + index)]) {
			const source = Array.from({ length: 24 }, (_, index) => word(index)).join(" ")
			const output = `${source} ${source} ${source} ${source} ${source}`.slice(0, 240)
			const started = cpuMs()
			const writes = flashWrites({ startRow: 0, endRow: 6, startCol: 0, endCol: 1 }, 1, (row, col) =>
				col === 0 ? source : row < 5 ? output : ""
			)

			// Tens of milliseconds as written; seconds when every placement of every token run was enumerated.
			expect(cpuMs() - started).toBeLessThan(budget(500))
			expect(writes?.texts).toEqual([output, output])
		}
	})

	it("bounds the whole fill, not each search, when every round adds an example", () => {
		// Runs of "a" whose lengths shift each row: every search's pattern gets the next row wrong, so the fill runs
		// its rounds over more examples and then the retry without a header, all on one budget.
		for (const period of [5, 7])
			for (const length of [100, 250]) {
				const source = (row: number): string =>
					Array.from({ length: 24 }, (_, index) => "a".repeat(1 + ((index + row) % period))).join(" ")
				const started = cpuMs()
				const writes = flashWrites({ startRow: 0, endRow: 19, startCol: 0, endCol: 1 }, 1, (row, col) =>
					col === 0 ? source(row) : row < 15 ? source(row).replaceAll(" ", "").slice(0, length) : ""
				)

				// A few hundred milliseconds as written; seconds when each search had its own budget.
				expect(cpuMs() - started).toBeLessThan(budget(1_000))
				expect(writes).toBeNull()
			}
	})

	it("fills only blank cells: one whose formula shows nothing is left", () => {
		const grid = [
			["John Smith", "Smith"],
			["Ann Lee", ""],
			["Bob Ray", ""]
		]
		const writes = flashWrites(
			{ startRow: 0, endRow: 2, startCol: 0, endCol: 1 },
			1,
			(row, col) => grid[row]?.[col] ?? "",
			undefined,
			row => row !== 1
		)

		expect(writes).toEqual({ rows: [2], texts: ["Ray"] })
	})

	it("handles ten thousand short examples", () => {
		const writes = flashWrites({ startRow: 0, endRow: 19_999, startCol: 0, endCol: 1 }, 1, (row, col) =>
			col === 0 ? `id ${String(row)}` : row < 10_000 ? String(row) : ""
		)

		expect(writes?.rows.length).toBe(10_000)
		expect(writes?.texts[0]).toBe("10000")
	})
})

describe("Advanced Filter criteria, more", () => {
	const labels = new Map([["when", 0]])
	const cellOf = (text: string): FilterCell =>
		text === "" ? { type: SortType.BLANK, number: 0, text: "", date: false } : { type: SortType.TEXT, number: 0, text, date: false }
	const dateCell = (serial: number): FilterCell => ({ type: SortType.NUMBER, number: serial, text: "", date: true })
	const typed = (value: string): number | null => (value === "1/1/2020" || value === "2020-01-01" ? 43831 : null)

	function one(criterion: string) {
		const read = advancedCriteria(labels, 2, 1, row => ({ text: row === 0 ? "When" : criterion, number: null, formula: false }), typed)

		if ("reason" in read) throw new Error(read.reason)

		return (cell: FilterCell) => passesCriteria(read, () => cell)
	}

	it("lets blank cells through for = alone and filled ones for <> alone", () => {
		expect(one("=")(cellOf(""))).toBe(true)
		expect(one("=")(cellOf("x"))).toBe(false)
		expect(one("<>")(cellOf("x"))).toBe(true)
		expect(one("<>")(cellOf(""))).toBe(false)
	})

	it("matches * and ? wildcards", () => {
		expect(one("=N*h")(cellOf("North"))).toBe(true)
		expect(one("=N*h")(cellOf("Northeast"))).toBe(false)
		expect(one("?orth")(cellOf("North"))).toBe(true)
		expect(one("?orth")(cellOf("Forthwith"))).toBe(true)
		expect(one("?orth")(cellOf("Orth"))).toBe(false)
	})

	it("compares dates typed after a comparison by their serials", () => {
		for (const criterion of [">=1/1/2020", ">=2020-01-01"]) {
			expect(one(criterion)(dateCell(43832))).toBe(true)
			expect(one(criterion)(dateCell(43830))).toBe(false)
		}

		expect(criterionCondition("<1/1/2020", null, typed)).toEqual({ operator: "lessThan", value: "43831" })
		// Text after a comparison stays text.
		expect(criterionCondition(">M", null, typed)).toEqual({ operator: "greaterThan", value: "M" })
	})
})

const DATE_STYLES =
	'<numFmts count="0"/>' +
	'<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
	'<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills>' +
	'<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
	'<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
	'<cellXfs count="3"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
	'<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
	'<xf numFmtId="9" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/></cellXfs>' +
	'<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>'

const styled = (ref: string, value: number, style: number): string => `<c r="${ref}" s="${String(style)}"><v>${value}</v></c>`

// When | Share: 2020-01-02, 2019-01-01, 2021-01-01; a criteria range in D1:D2.
const DATED: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				"<sheetData>" +
				`<row r="1">${s("A1", 0)}${s("B1", 1)}${s("D1", 0)}</row>` +
				`<row r="2">${styled("A2", 43832, 1)}${styled("B2", 0.5, 2)}${s("D2", 2)}</row>` +
				`<row r="3">${styled("A3", 43466, 1)}${styled("B3", 0.25, 2)}</row>` +
				`<row r="4">${styled("A4", 44197, 1)}${styled("B4", 0.75, 2)}</row>` +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["When", "Share", ">=2020-01-01", ">=2021-01-01"]),
	styles: DATE_STYLES
}

describe("filter.advanced with dates, its filter state and its copy's formats", () => {
	const range = { startRow: 0, startCol: 0, endRow: 3, endCol: 1 }

	it("filters by a typed date, keeps the filter as Excel saves one, and clears and reapplies it", async () => {
		const opened = await openFixture(DATED)
		const sheet = opened.info.sheets[0]!.id
		const criteria = { sheet, range: { startRow: 0, startCol: 3, endRow: 1, endCol: 3 } }
		const sheetXml = async (): Promise<string> => parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""
		const workbookXml = async (): Promise<string> => parts(await savedBytes(opened.session))["xl/workbook.xml"] ?? ""

		await opened.session.intent()
		ok(await opened.session.command({ type: "filter.advanced", sheet, range, criteria, unique: false }))

		let xml = await sheetXml()

		expect(xml).toMatch(/<sheetPr[^>]*filterMode="1"/)
		expect(xml).toMatch(/<row r="3"[^>]*hidden="1"/)
		expect(xml).not.toMatch(/<row r="[24]"[^>]*hidden="1"/)
		expect(await workbookXml()).toMatch(/name="_xlnm._FilterDatabase"[^>]*>Data!\$A\$1:\$B\$4</)
		expect(await workbookXml()).toMatch(/name="_xlnm.Criteria"[^>]*>Data!\$D\$1:\$D\$2</)

		// The filter's hidden rows are passed over as an autofilter's are.
		ok(await opened.session.command({ type: "cells.clear", sheet, ranges: [{ ...range, startRow: 1 }], what: "contents" }))
		expect(column(await texts(opened), 1, 1, 3)).toEqual(["", "25%", ""])
		ok(await opened.session.undo())

		// Reapply reads the criteria range again.
		ok(
			await opened.session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(1), cols: Uint16Array.of(3), inputs: ["'>=2021-01-01"] }
			})
		)
		ok(await opened.session.command({ type: "filter.reapply", sheet, row: 0, col: 0 }))
		xml = await sheetXml()
		expect(xml).toMatch(/<row r="2"[^>]*hidden="1"/)
		expect(xml).toMatch(/<row r="3"[^>]*hidden="1"/)

		const layout = await opened.session.layout(sheet)

		expect(layout.extensions?.filters?.advanced).toEqual(range)

		ok(await opened.session.command({ type: "filter.clear", sheet, row: 0, col: 0 }))
		xml = await sheetXml()
		expect(xml).not.toMatch(/hidden="1"/)
		expect(xml).not.toMatch(/filterMode="1"/)
		opened.session.close()
	})

	it("copies dates and percentages with their formats", async () => {
		const opened = await openFixture(DATED)
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "filter.advanced",
				sheet,
				range,
				criteria: null,
				unique: false,
				copyTo: { row: 6, col: 0 }
			})
		)

		const cells = await texts(opened)

		expect(column(cells, 0, 7, 7)).toEqual([column(cells, 0, 1, 1)[0]])
		expect(column(cells, 1, 6, 9)).toEqual(["Share", "50%", "25%", "75%"])
		opened.session.close()
	})
})

describe("data.subtotal labels and fill.flash output", () => {
	it("writes a group's value into its label as it is, $ patterns too", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` +
						`<row r="2">${s("A2", 2)}${n("B2", 10)}</row>` +
						`<row r="3">${s("A3", 3)}${n("B3", 5)}</row>` +
						"</sheetData>"
				}
			],
			sharedStrings: STRINGS(["Region", "Sales", "$&amp;x", "$$"])
		})
		const sheet = opened.info.sheets[0]!.id

		await opened.session.intent()
		ok(
			await opened.session.command({
				type: "data.subtotal",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
				groupBy: 0,
				fn: 9,
				columns: [1],
				replace: false,
				labels: { group: "{value} Total", grand: "Grand Total" }
			})
		)
		expect(column(await texts(opened), 0, 2, 4)).toEqual(["$&x Total", "$$", "$$ Total"])
		opened.session.close()
	})

	it("writes Flash Fill's texts as text, never read as numbers, and names a column outside the range", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body: "<sheetData>" + `<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` + `<row r="2">${s("A2", 2)}</row>` + "</sheetData>"
				}
			],
			sharedStrings: STRINGS(["id-007", "007", "id-012"])
		})
		const sheet = opened.info.sheets[0]!.id
		const range = { startRow: 0, startCol: 0, endRow: 1, endCol: 1 }

		await opened.session.intent()
		ok(await opened.session.command({ type: "fill.flash", sheet, range, col: 1 }))
		expect(column(await texts(opened), 1, 0, 1)).toEqual(["007", "012"])

		const outside = await opened.session.command({ type: "fill.flash", sheet, range, col: 4 })

		expect(outside.ok ? null : outside.refusal).toEqual({ reason: "unsupported", detail: "flashColumn" })
		opened.session.close()
	})
})

describe("fill lists from the regional format", () => {
	const russianMonths = {
		months: ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"],
		monthsShort: ["янв.", "февр.", "мар.", "апр.", "мая", "июн.", "июл.", "авг.", "сент.", "окт.", "нояб.", "дек."],
		monthsAlone: ["январь", "февраль", "март", "апрель", "май", "июнь", "июль", "август", "сентябрь", "октябрь", "ноябрь", "декабрь"],
		monthsShortAlone: ["янв.", "февр.", "март", "апр.", "май", "июнь", "июль", "авг.", "сент.", "окт.", "нояб.", "дек."],
		days: ["воскресенье", "понедельник", "вторник", "среда", "четверг", "пятница", "суббота"],
		daysShort: ["вс", "пн", "вт", "ср", "чт", "пт", "сб"]
	}

	it("steps through the list that holds every source word, not the first one holding each", () => {
		const lists = fillListsOf(russianMonths, undefined)
		const next = fillSeries(
			[
				{ kind: "text", text: "март" },
				{ kind: "text", text: "апр." }
			],
			"auto",
			false,
			undefined,
			lists
		)

		expect([0, 1].map(k => texted(next(k)))).toEqual(["май", "июнь"])
		expect(texted(fillSeries([{ kind: "text", text: "мар." }], "auto", false, undefined, lists)(0))).toBe("апр.")
		expect(lists.common(["март", "мар."])).toBeUndefined()
	})

	it("fills an OpenDocument workbook with the locale's month names", async () => {
		const german: NumFmtLocale = {
			...NUMFMT_EN_US,
			decimal: ",",
			group: ".",
			months: ["Januar", "Februar", "März", "April", "Mai", "Juni", "Juli", "August", "September", "Oktober", "November", "Dezember"],
			monthsShort: ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"],
			days: ["Sonntag", "Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag"],
			daysShort: ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"]
		}
		const rows =
			'<table:table-row><table:table-cell office:value-type="string"><text:p>Januar</text:p></table:table-cell></table:table-row>'
		const result = await inThreadSheetHost().open(
			odsBytes({ body: table("S", rows) }),
			{
				kind: "ods",
				slicing: IMMEDIATE,
				settings: { locale: { decimal: ",", group: ".", argument: ";", dateOrder: "dmy", numFmt: german } }
			},
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		const sheet = result.info.sheets[0]?.id ?? 0

		ok(
			await result.session.command({
				type: "fill.auto",
				sheet,
				source: { startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
				target: { startRow: 0, startCol: 0, endRow: 2, endCol: 0 },
				mode: "auto"
			})
		)
		expect(column(await texts(result, sheet), 0, 0, 2)).toEqual(["Januar", "Februar", "März"])
		result.session.close()
	})
})

describe("an advanced filter saved by Excel", () => {
	// Region | Sales in A1:B5 (rows 2 and 4 hidden by the criteria in D1:E2), as Excel saves an in-place filter.
	const names =
		'<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$5</definedName>' +
		'<definedName name="_xlnm.Criteria" localSheetId="0">Data!$D$1:$E$2</definedName></definedNames>'
	const rows =
		`<row r="1">${s("A1", 0)}${s("B1", 1)}${s("D1", 0)}${s("E1", 1)}</row>` +
		`<row r="2" hidden="1">${s("A2", 2)}${n("B2", 10)}${s("D2", 2)}${s("E2", 4)}</row>` +
		`<row r="3">${s("A3", 2)}${n("B3", 20)}</row>` +
		`<row r="4" hidden="1">${s("A4", 3)}${n("B4", 5)}</row>` +
		`<row r="5">${s("A5", 2)}${n("B5", 20)}</row>`
	const strings = STRINGS(["Region", "Sales", "North", "South", ">15", "Item", "x", "y"])
	const range = { startRow: 0, startCol: 0, endRow: 4, endCol: 1 }

	it("reads as filtered over its list, and Clear shows the rows again", async () => {
		const opened = await openFixture({
			sheets: [{ name: "Data", body: `<sheetPr filterMode="1"/><sheetData>${rows}</sheetData>` }],
			sharedStrings: strings,
			workbookTail: names
		})
		const sheet = opened.info.sheets[0]!.id

		expect((await opened.session.layout(sheet)).extensions?.filters?.advanced).toEqual(range)

		await opened.session.intent()
		ok(await opened.session.command({ type: "filter.clear", sheet, row: 2, col: 1 }))

		const xml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).not.toMatch(/hidden="1"/)
		expect(xml).not.toMatch(/filterMode="1"/)
		expect((await opened.session.layout(sheet)).extensions?.filters?.advanced).toBeUndefined()
		opened.session.close()
	})

	// Rows 2 and 4 hidden by hand; the table in G1:G3 hides row 3 (its "y"); the _FilterDatabase name left over.
	const leftover: Fixture = {
		sheets: [
			{
				name: "Data",
				body:
					'<sheetPr filterMode="1"/><sheetData>' +
					`<row r="1">${s("A1", 0)}${s("B1", 1)}${s("G1", 5)}</row>` +
					`<row r="2" hidden="1">${s("A2", 2)}${n("B2", 10)}${s("G2", 6)}</row>` +
					`<row r="3" hidden="1">${s("A3", 2)}${n("B3", 20)}${s("G3", 7)}</row>` +
					`<row r="4" hidden="1">${s("A4", 3)}${n("B4", 5)}</row>` +
					`<row r="5">${s("A5", 2)}${n("B5", 20)}</row>` +
					'</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
				rels: relationship("rId1", "table", "../tables/table1.xml")
			}
		],
		sharedStrings: strings,
		workbookTail:
			'<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$5</definedName></definedNames>',
		parts: {
			"xl/tables/table1.xml": {
				type: TYPES.table,
				text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Items" displayName="Items" ref="G1:G3"><autoFilter ref="G1:G3"><filterColumn colId="0"><filters><filter val="x"/></filters></filterColumn></autoFilter><tableColumns count="1"><tableColumn id="1" name="Item"/></tableColumns></table>'
			}
		}
	}

	it("is no filter where the name is left over and a table's filter makes the sheet filtered", async () => {
		const opened = await openFixture(leftover)
		const sheet = opened.info.sheets[0]!.id
		expect((await opened.session.layout(sheet)).extensions?.filters?.advanced).toBeUndefined()

		await opened.session.intent()

		const cleared = await opened.session.command({ type: "filter.clear", sheet, row: 4, col: 0 })

		expect(cleared.ok ? null : cleared.refusal).toEqual({ reason: "unsupported", detail: "noFilter" })

		// With the tables read.
		const layout = await opened.session.layout(sheet)

		expect(layout.extensions?.filters?.advanced).toBeUndefined()
		expect(layout.extensions?.filters?.ranges[0]?.table).toBe("Items")

		const xml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(xml).toMatch(/<row r="2"[^>]*hidden="1"/)
		expect(xml).toMatch(/<row r="4"[^>]*hidden="1"/)
		expect(xml).toMatch(/filterMode="1"/)
		opened.session.close()
	})
	it("counts no row hidden by hand in a left-over list as filtered, before or after the tables are read", async () => {
		const read = await openXlsx(bytesSource(buildFixture(leftover)))

		if (!read.ok) throw new Error(read.reason)

		const document = new XlsxDocument(read.workbook, new RenderStyleTable(), { kind: "xlsx" })

		try {
			const model = await document.ready(0, IMMEDIATE)

			trackFilteredRows(document)
			expect(document.filteredRow?.(model.id, 1)).toBe(false)
			expect(document.filteredRow?.(model.id, 3)).toBe(false)

			await loadTables(document, model)
			await Promise.resolve()
			expect(document.filteredRow?.(model.id, 3)).toBe(false)
			// The table's body (rows 2 and 3) is filtered.
			expect(document.filteredRow?.(model.id, 2)).toBe(true)
		} finally {
			document.close()
		}
	})

	it("asks for the layout again once the tables are read only where the sheet has tables", async () => {
		const readyLayout = async (fixture: Fixture): Promise<boolean | undefined> => {
			const read = await openXlsx(bytesSource(buildFixture(fixture)))

			if (!read.ok) throw new Error(read.reason)

			const document = new XlsxDocument(read.workbook, new RenderStyleTable(), { kind: "xlsx" })

			try {
				const result = await filterFeature.ready?.(
					{ doc: document, settings: {}, slicing: IMMEDIATE, signal: undefined, version: 0, edited: 0 },
					0
				)

				return result?.layout
			} finally {
				document.close()
			}
		}
		// The same list without the table: its layout never waits for tables, so nothing is sent again.
		const plain: Fixture = {
			sheets: [{ name: "Data", body: `<sheetPr filterMode="1"/><sheetData>${rows}</sheetData>` }],
			sharedStrings: strings,
			workbookTail: names
		}

		expect(await readyLayout(leftover)).toBe(true)
		expect(await readyLayout(plain)).toBe(false)
	})
})
