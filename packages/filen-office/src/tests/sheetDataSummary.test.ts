import { describe, expect, it } from "vitest"
import { advancedCriteria, criterionCondition, passesCriteria } from "../core/sheet/data/advancedFilter"
import { consolidate, type ConsolidateSource } from "../core/sheet/data/consolidate"
import { callsSubtotal, subtotalAt, subtotalPlan, subtotalRuns, subtotalSpans } from "../core/sheet/data/subtotal"
import type { FilterCell } from "../core/sheet/filter/criteria"
import { applyFlash, flashPattern, flashWrites } from "../core/sheet/fill/flash"
import { RenderStyleTable } from "../core/sheet/session"
import { bytesSource } from "../core/opc/index"
import { DEFAULT_FILL_LISTS, fillListsOf, fillSeries, type FillValue } from "../core/sheet/fill/series"
import { AxisFlag, CellFlag, type SheetCommandResult, type SheetOpened, type SheetTile } from "../core/sheet/protocol"
import { SortType } from "../core/sheet/sort/order"
import { NUMFMT_EN_US, type NumFmtLocale } from "../core/sheet/numfmt/index"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { advancedRows, filterFeature, loadTables, trackFilteredRows } from "../core/xlsx/edit/filter"
import { openXlsx } from "../core/xlsx/read/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { inThreadTextHost } from "../dom/sheet/text"
import { odsBytes, table } from "./odsFixtures"
import { IMMEDIATE, openFixture, savedBytes, tileEntry, tileTexts } from "./sheetSessionFixtures"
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

	// The rest of column A filled by the examples typed beside its first rows.
	const flashed = (rows: readonly (readonly string[])[]): string[] | null =>
		flashWrites(
			{ startRow: 0, endRow: rows.length - 1, startCol: 0, endCol: (rows[0]?.length ?? 1) - 1 },
			(rows[0]?.length ?? 1) - 1,
			(row, col) => rows[row]?.[col] ?? ""
		)?.texts ?? null

	it.each([
		["20240115", "2024-01-15", "19991231", "1999-12-31", "20230704", "2023-07-04"],
		["20240115", "15.01.2024", "19991231", "31.12.1999", "20230704", "04.07.2023"],
		["20240115", "15", "19991231", "31", "20230704", "04"],
		["5551234567", "(555) 123-4567", "2129876543", "(212) 987-6543", "4155550123", "(415) 555-0123"],
		["5555551234", "(555) 555-1234", "2129876543", "(212) 987-6543", "4155550123", "(415) 555-0123"],
		["4111222233334444", "4444", "5500111122223333", "3333", "4000000000001234", "1234"],
		["1000000000", "0000", "5550001111", "1111", "1234567890", "7890"],
		["4111111111111111", "**** 1111", "5500111122223333", "**** 3333", "4000000000001234", "**** 1234"],
		["Berlin", "Ber", "Munich", "Mun", "Paris", "Par"],
		["Berlin", "BER", "Munich", "MUN", "Paris", "PAR"],
		["Berlin 10115", "Ber 10115", "Munich 80331", "Mun 80331", "Paris 75001", "Par 75001"],
		["John Smith", "jsmi", "Mary Jones", "mjon", "Bob Hill", "bhil"],
		["London", "don", "Paris", "ris", "Vienna", "nna"],
		["123456785", "12345678-5", "987654323", "98765432-3", "555666777", "55566677-7"],
		["9783161484100", "978-3-16-148410-0", "9781402894626", "978-1-40-289462-6", "9780306406157", "978-0-30-640615-7"],
		["1234", "123-4", "5678", "567-8", "9012", "901-2"],
		["12", "1 2", "34", "3 4", "56", "5 6"],
		["ab", "a-b", "cd", "c-d", "ef", "e-f"],
		["\u{20BB7}田太郎", "\u{20BB7}田", "\u{20BB8}山花子", "\u{20BB8}山", "\u{20BB9}川次郎", "\u{20BB9}川"]
	])("reads a stretch of a word or number from two examples: %s as %s", (first, firstOut, second, secondOut, third, thirdOut) => {
		// One example may as well hold typed text: the rest would be made up.
		expect(
			flashed([
				[first, firstOut],
				[second, ""]
			])
		).toBeNull()
		expect(
			flashed([
				[first, firstOut],
				[second, secondOut],
				[third, ""]
			])
		).toEqual([thirdOut])
		expect(
			flashed([
				["Source", "Header"],
				[first, firstOut],
				[second, secondOut],
				[third, ""]
			])
		).toEqual([thirdOut])
	})

	it("leaves a row too short for the stretch empty", () => {
		expect(
			flashed([
				["20240115", "0115"],
				["19991231", "1231"],
				["199", ""],
				["20230704", ""]
			])
		).toEqual(["0704"])
	})

	it("leaves a row empty where two stretches the examples hold apart would share characters", () => {
		expect(
			flashed([
				["5551234567", "(555) 123-4567"],
				["2129876543", "(212) 987-6543"],
				["212987654", ""],
				["4155550123", ""]
			])
		).toEqual(["(415) 555-0123"])
		expect(
			flashed([
				["1200", "1,200"],
				["2500", "2,500"],
				["900", ""],
				["3100", ""]
			])
		).toEqual(["3,100"])
	})

	it("reads the letters of a code deep in a long text, not as many characters of it", () => {
		const row = (name: string, code: string, city: string, out: string): string[] => [
			`Order confirmed for customer ${name} with article ${code} shipped from ${city} by standard parcel service`,
			out
		]

		expect(
			flashed([
				["Message", "Article"],
				row("Smith", "AB12", "Berlin", "AB"),
				row("Jones", "CD34", "Munich", "CD"),
				row("Hill", "EFG56", "Hamburg", ""),
				row("Lee", "H7", "Paris", "")
			])
		).toEqual(["EFG", "H"])
	})

	it.each([
		["15.01.2024", "15.01.24", "31.12.1999", "31.12.99", "04.07.2023", "04.07.23"],
		["2024-01-15", "15/01/24", "1999-12-31", "31/12/99", "2023-07-04", "04/07/23"],
		["2023-2024", "2023/24", "1999-2000", "1999/00", "2010-2011", "2010/11"],
		["15 January 2024", "15-Jan-2024", "31 December 1999", "31-Dec-1999", "4 July 2023", "4-Jul-2023"],
		["London UK", "UK-Lon", "Paris FR", "FR-Par", "Madrid ES", "ES-Mad"]
	])("asks for a second example where a number or word is cut short: %s as %s", (first, firstOut, second, secondOut, third, thirdOut) => {
		expect(
			flashed([
				["Date", "Short"],
				[first, firstOut],
				[second, ""]
			])
		).toBeNull()
		expect(
			flashed([
				[first, firstOut],
				[second, secondOut],
				[third, ""]
			])
		).toEqual([thirdOut])
	})

	it("refuses a number typed without its leading zeros", () => {
		expect(
			flashed([
				["2024-01-05", "5.1.2024"],
				["1999-12-31", ""]
			])
		).toBeNull()
	})

	it("refuses a stretch the examples do not show to change", () => {
		const rows = [
			["20240115", "2024-01-15"],
			["20240120", "2024-01-20"]
		]

		expect(flashed([...rows, ["19991231", ""]])).toBeNull()
		expect(flashed([...rows, ["20230704", "2023-07-04"], ["19991231", ""]])).toEqual(["1999-12-31"])
		// Every row holds the same year in the same place.
		expect(flashed([rows[0] ?? [], ["20240220", "2024-02-20"], ["20241105", ""]])).toEqual(["2024-11-05"])
		expect(flashed([rows[0] ?? [], ["20240220", ""], ["20241105", ""]])).toBeNull()
		expect(
			flashed([
				["20240115", "15/01/2024"],
				["20240120", "20/01/2024"],
				["19991231", ""]
			])
		).toBeNull()
	})

	it.each([
		["100", "119"],
		["100", "110"],
		["50", "55"],
		["Berlin", "Bern"],
		["Spain", "ES"],
		["Berlin", "yes"],
		["John 5551234567", "John 4567"]
	])("refuses a pattern that makes up part of a word or number, or reads nothing: %s as %s", (input, output) => {
		expect(
			flashed([
				[input, output],
				["250", ""]
			])
		).toBeNull()
		expect(
			flashed([
				["Net", "Gross"],
				[input, output],
				["250", ""]
			])
		).toBeNull()
	})

	it("takes no header off examples that all show one text", () => {
		expect(
			flashed([
				["1", "A", "2"],
				["2", "B", "2"],
				["3", "C", ""]
			])
		).toBeNull()
		expect(
			flashed([
				["2023-05-01", "2024"],
				["2024-01-05", "2024"],
				["2022-02-02", ""]
			])
		).toBeNull()
	})

	it.each([
		[
			["John Smith", "001", "EMPJS001"],
			["Mary Jones", "002", "EMPMJ002"],
			["Ann Lee", "003", "EMPAL003"]
		],
		[
			["Berlin", "10115", "DEB10115"],
			["Munich", "80331", "DEM80331"],
			["Hamburg", "20095", "DEH20095"]
		],
		[
			["John Smith", "1234", "userjs1234"],
			["Mary Jones", "5678", "usermj5678"],
			["Ann Lee", "9012", "useral9012"]
		],
		[
			["John Smith", "xjsmith"],
			["Mary Jones", "xmjones"],
			["Bob Hill", "xbhill"]
		],
		[
			["John", "Smith", "admjsmith"],
			["Mary", "Jones", "admmjones"],
			["Bob", "Hill", "admbhill"]
		],
		[
			["Tim Schulz", "tschulz GmbH"],
			["Jesse Hill", "jhill GmbH"],
			["John Osborne", "josborne GmbH"]
		],
		[
			["John Smith", "userJS"],
			["Mary Jones", "userMJ"],
			["Bob Hill", "userBH"]
		],
		[
			["John Smith", "jsmith@example.com"],
			["Mary Jones", "mjones@example.com"],
			["Bob Hill", "bhill@example.com"]
		],
		[
			["10 20", "12"],
			["30 40", "34"],
			["50 60", "56"]
		],
		[
			["Berlin", "Berliner"],
			["Munich", "Municher"],
			["Paris", "Pariser"]
		],
		[
			["100", "100.00"],
			["200", "200.00"],
			["250", "250.00"]
		],
		[
			["Item 125", "Item 125 v2"],
			["Item 347", "Item 347 v2"],
			["Item 518", "Item 518 v2"]
		],
		[
			["Item", "1019", "Item 19% VAT"],
			["Chair", "2500", "Chair 19% VAT"],
			["Desk", "1900", "Desk 19% VAT"]
		],
		[
			["Widget", "1200.00", "Widget (20% off)"],
			["Gadget", "2500.00", "Gadget (20% off)"],
			["Desk", "10.00", "Desk (20% off)"]
		]
	])("reads initials beside fixed text and keeps what is typed, from one example or two: %s", (first, second, third) => {
		const blank = (row: readonly string[]): string[] => [...row.slice(0, -1), ""]

		expect(flashed([first, blank(second), blank(third)])).toEqual([second.at(-1), third.at(-1)])
		expect(flashed([first, second, blank(third)])).toEqual([third.at(-1)])
	})

	it.each([
		[
			["John Smith", "smithjx"],
			["Mary Jones", "jonesmx"],
			["Bob Hill", "hillbx"]
		],
		[
			["John Smith", "XJS"],
			["Mary Jones", "XMJ"],
			["Ann Lee", "XAL"]
		],
		[
			["Berlin", "DEB"],
			["Munich", "DEM"],
			["Hamburg", "DEH"]
		],
		[
			["Berlin", "10115", "DEB-10115"],
			["Munich", "80331", "DEM-80331"],
			["Hamburg", "20095", "DEH-20095"]
		],
		[
			["Mary Smith", "mary@x.com"],
			["Ann Lee", "ann@x.com"],
			["Bob Hill", "bob@x.com"]
		]
	])("reads initials run on with fixed letters once two examples show them: %s", (first, second, third) => {
		expect(flashed([first, second, [...third.slice(0, -1), ""]])).toEqual([third.at(-1)])
	})

	it.each([
		[
			["Kate Schmidt", "kschmidt@t-online.de"],
			["Martin Weber", "mweber@t-online.de"],
			["Anna Braun", "abraun@t-online.de"]
		],
		[
			["Steven Weber", "sweber@t-online.de"],
			["Stefan Klein", "sklein@t-online.de"],
			["Anna Braun", "abraun@t-online.de"]
		],
		[
			["John Smith", "jsmith@acme.it"],
			["Mary Smith", "msmith@acme.it"],
			["Bob Hill", "bhill@acme.it"]
		],
		[
			["Anna Schneider", "a.schneider@firma.de"],
			["Heide Klein", "h.klein@firma.de"],
			["Bob Jones", "b.jones@firma.de"]
		],
		[
			["Tom Smith", "T. Smith (m)"],
			["Emma Miller", "E. Miller (m)"],
			["Bob Hill", "B. Hill (m)"]
		],
		[
			["Martin Smith", "M. Smith in Berlin"],
			["Colin Jones", "C. Jones in Berlin"],
			["Bob Hill", "B. Hill in Berlin"]
		],
		[
			["1000", "1000 x 100"],
			["2100", "2100 x 100"],
			["2500", "2500 x 100"]
		],
		[
			["1000", "1000/100"],
			["3100", "3100/100"],
			["2500", "2500/100"]
		]
	])("keeps typed text the source happens to hold: %s", (first, second, third) => {
		const rest = [
			[second[0] ?? "", ""],
			[third[0] ?? "", ""]
		]

		expect(flashed([first, ...rest])).toEqual([second[1], third[1]])
		expect(flashed([["Source", "Target"], first, ...rest])).toEqual([second[1], third[1]])
		expect(flashed([first, second, [third[0] ?? "", ""]])).toEqual([third[1]])
	})

	it("keeps a typed digit two examples' numbers happen to hold", () => {
		expect(
			flashed([
				["Berlin 10115", "B-10115-1"],
				["Munich 80331", "M-80331-1"],
				["Kiel 24103", ""]
			])
		).toEqual(["K-24103-1"])
	})

	it.each([
		["123", "1-3"],
		["abc", "a-b"],
		["20240115", "20240115 (2024)"],
		["Berlin 20240115", "B 15"],
		["John Smith", "J.S."],
		["John Smith", "J.S. (it)"],
		["John Smith", "Smith, J."],
		["John Smith", "john.s@example.com"]
	])("refuses typed text that may be a further part of what is read: %s as %s", (input, output) => {
		expect(
			flashed([
				[input, output],
				["Munich 19991231", ""]
			])
		).toBeNull()
	})

	it.each([
		["Username", "User", "john.smith", "john", "mary.jones", "mary", "robert.q", "robert"],
		["Filename", "File", "Plan.docx", "Plan", "Text.pdf", "Text", "Budget.pdf", "Budget"],
		["Customer", "Cust", "Acme Corp", "Acme", "Bolt Inc", "Bolt", "Globex Inc", "Globex"],
		["Description", "Desc", "Blue shirt", "Blue", "Pink scarf", "Pink", "Yellow hat", "Yellow"],
		["Nachname", "Name", "Anna Beck", "Beck", "Otto Kern", "Kern", "Max Schneider", "Schneider"],
		["Lastname", "Name", "Smith, John", "John", "Hill, Mary", "Mary", "Jones, Robert", "Robert"],
		["Telefon", "Tel", "030 123456", "030", "040 654321", "040", "0211 99999", "0211"],
		["Datetime", "Time", "2024 1030", "1030", "2024 1145", "1145", "2024 930", "930"]
	])(
		"reads no stretch off a header that shortens its neighbour: %s as %s",
		(header, short, first, firstOut, second, secondOut, third, thirdOut) => {
			expect(
				flashed([
					[header, short],
					[first, firstOut],
					[third, ""]
				])
			).toEqual([thirdOut])
			expect(
				flashed([
					[header, short],
					[first, firstOut],
					[second, secondOut],
					[third, ""]
				])
			).toEqual([thirdOut])
		}
	)

	it.each([
		["Fullname", "Fu", "Michael Fischer", "MF", "Eva Kern", "EK"],
		["Department", "De", "Mary Lee", "ML", "John Hill", "JH"],
		["Telephone", "Te", "John Miller", "JM", "Eva Kern", "EK"]
	])("reads initials below a two-letter header: %s as %s", (header, short, first, firstOut, second, secondOut) => {
		expect(
			flashed([
				[header, short],
				[first, firstOut],
				[second, ""]
			])
		).toEqual([secondOut])
	})

	it("still reads both characters of a pair the second example repeats", () => {
		expect(
			flashed([
				["12", "1 2"],
				["33", "3 3"],
				["56", ""]
			])
		).toEqual(["5 6"])
	})

	it("still reads a stretch the second example fills whole", () => {
		expect(
			flashed([
				["London", "Lon"],
				["Rom", "Rom"],
				["Paris", ""]
			])
		).toEqual(["Par"])
	})

	it("still takes a long token out of a text", () => {
		const token = (seed: number): string => Array.from({ length: 192 }, (_, k) => ((k * k * seed + k) % 16).toString(16)).join("")

		expect(
			flashed([
				[`id ${token(7)}`, token(7)],
				[`id ${token(5)}`, token(5)],
				[`id ${token(3)}`, ""]
			])
		).toEqual([token(3)])
		expect(
			flashed([
				[`${token(7)} 20240115`, "2024-01-15"],
				[`${token(5)} 19991231`, "1999-12-31"],
				[`${token(3)} 20230704`, ""]
			])
		).toEqual(["2023-07-04"])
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

	it("ends a run at a skipped row and places the grand total after the rows that follow the last run", () => {
		const keys = ["a", "b", "", "b", "", ""]
		const runs = subtotalRuns(
			1,
			6,
			row => keys[row - 1] ?? "",
			row => [3, 5, 6].includes(row)
		)

		expect(runs).toEqual([
			{ start: 1, end: 1 },
			{ start: 2, end: 2 },
			{ start: 4, end: 4 }
		])
		expect(subtotalPlan(runs, 6)).toEqual({
			inserts: [
				{ at: 2, count: 1 },
				{ at: 3, count: 1 },
				{ at: 5, count: 1 },
				{ at: 7, count: 1 }
			],
			groups: [
				{ start: 1, end: 1, total: 2 },
				{ start: 3, end: 3, total: 4 },
				{ start: 6, end: 6, total: 7 }
			],
			grand: 10,
			first: 1,
			last: 9
		})
		expect(subtotalSpans([{ start: 1, end: 5 }], runs)).toEqual([{ start: 1, end: 8 }])
		expect(
			subtotalSpans(
				[
					{ start: 1, end: 2 },
					{ start: 4, end: 4 }
				],
				runs
			)
		).toEqual([
			{ start: 1, end: 4 },
			{ start: 6, end: 7 }
		])
	})

	it("recognises SUBTOTAL calls, not names that end in it", () => {
		expect(callsSubtotal("SUBTOTAL(9,B2:B4)")).toBe(true)
		expect(callsSubtotal("1+subtotal (1,A1:A2)")).toBe(true)
		expect(callsSubtotal("MYSUBTOTAL(1)")).toBe(false)
	})

	it("takes a SUBTOTAL over its own column's other rows for a subtotal, not one numbering or totalling a row", () => {
		// In C5 of the sheet Data.
		const at = (formula: string): boolean => subtotalAt(formula, 4, 2, "Data")

		for (const formula of [
			"SUBTOTAL(9,C2:C4)",
			"SUBTOTAL(9,C4)",
			"SUBTOTAL(9,C$6:C$8)",
			"ROUND(subtotal (109,$C$2:$C$4),2)",
			"SUBTOTAL(3,B2:B4)+SUBTOTAL(9,C2:C4)",
			"SUBTOTAL(9,Data!C2:C4)",
			"SUBTOTAL(9,'data'!C2:C4)",
			"SUBTOTAL(9,Jan!C2:C4)+SUBTOTAL(9,C2:C4)",
			"SUBTOTAL(9,E2:E4,C2:C4)",
			// Cells no plain reference names.
			"SUBTOTAL(109,Table1[Sales])",
			"SUBTOTAL(109,Table1[[#Data],[Sales]])",
			"SUBTOTAL(9,Sales)",
			"SUBTOTAL(9,#REF!)"
		])
			expect(at(formula), formula).toBe(true)

		for (const formula of [
			"SUBTOTAL(3,B$2:B5)",
			"SUBTOTAL(3,B$1:B4)+1",
			"SUBTOTAL(103,B5)",
			"SUBTOTAL(9,D5:F5)",
			"SUBTOTAL(9,E:E)",
			"SUBTOTAL(9,Jan!C2:C4)",
			"SUBTOTAL(9,'Q1 Sales'!C$6:C$8)",
			"SUBTOTAL(9,Jan:Mar!C2:C4)",
			"SUBTOTAL(9,[1]Data!C2:C4)",
			"SUBTOTAL(103,[@Region])",
			"SUBTOTAL(103,Table1[@[Sales Region]])",
			"SUBTOTAL(103,Table1[[#This Row],[Region]])",
			"SUBTOTAL(3,OFFSET(B$2,ROW()-2,0))",
			'SUBTOTAL(103,INDIRECT("B"&ROW()))',
			"SUM(C2:C4)"
		])
			expect(at(formula), formula).toBe(false)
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

describe("data.subtotal over a list with subtotals", () => {
	const LIST: readonly (readonly [string, string, number])[] = [
		["N", "A", 1],
		["N", "A", 2],
		["N", "B", 3],
		["S", "B", 4],
		["S", "C", 5]
	]
	const text = (ref: string, value: string): string => `<c r="${ref}" t="inlineStr"><is><t>${value}</t></is></c>`
	const range = { startRow: 0, startCol: 0, endRow: LIST.length, endCol: 2 }
	const labels = { group: "{value} Total", grand: "Grand Total" }

	// The list with Region | Product | Sales, subtotalled by region: rows 1-8 after its header.
	async function subtotalled() {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${text("A1", "Region")}${text("B1", "Product")}${text("C1", "Sales")}</row>` +
						LIST.map(([region, product, sales], k) => {
							const r = k + 2

							return `<row r="${r}">${text(`A${r}`, region)}${text(`B${r}`, product)}${n(`C${r}`, sales)}</row>`
						}).join("") +
						"</sheetData>"
				}
			]
		})
		const { session } = opened
		const sheet = opened.info.sheets[0]!.id
		const command = { type: "data.subtotal", sheet, range, groupBy: 0, fn: 9, columns: [2], replace: true, labels } as const
		// Each row's outline level, then "h" when hidden and "c" when marked collapsed.
		const outline = async (last: number): Promise<string[]> => {
			const { rows } = await session.layout(sheet)
			const out = new Array<string>(last).fill("0")

			rows.indices.forEach((first, k) => {
				const flags = rows.flags[k] ?? 0
				const level = (flags & AxisFlag.OUTLINE_MASK) >> AxisFlag.OUTLINE_SHIFT
				const marks = `${level}${flags & AxisFlag.HIDDEN ? "h" : ""}${flags & AxisFlag.COLLAPSED ? "c" : ""}`

				for (let row = first; row < first + (rows.counts?.[k] ?? 1); row++) if (row >= 1 && row <= last) out[row - 1] = marks
			})

			return out
		}
		const rows = async (last: number): Promise<string[]> => {
			const { tiles } = await session.tiles(sheet, Uint32Array.of(0, 0))
			const tile = tiles[0] as SheetTile
			const cells = tileTexts(tile)

			return Array.from({ length: last }, (_, k) => {
				const formula = tileEntry(tile, k + 1, 2)?.input ?? ""

				return `${[0, 1, 2].map(col => cells.get(`${k + 1},${col}`) ?? "").join("|")}${formula}`
			})
		}

		await session.intent()
		ok(await session.command(command))

		return { session, sheet, command, full: { ...range, endRow: 8 }, outline, rows }
	}

	const COLLAPSES = [
		["to its totals", { op: "level", level: 2 }, ["2h", "2h", "2h", "1c", "2h", "2h", "1c", "0"]],
		["to its grand total", { op: "level", level: 1 }, ["2h", "2h", "2h", "1hc", "2h", "2h", "1hc", "0c"]],
		["in one group", { op: "collapse", at: 1, level: 2 }, ["2h", "2h", "2h", "1c", "2", "2", "1", "0"]]
	] as const

	it.each(COLLAPSES)("shows the detail of a list collapsed %s as its subtotals are removed or replaced", async (_, edit, collapsed) => {
		const { session, sheet, command, full, outline, rows } = await subtotalled()
		const before = await rows(9)

		ok(await session.command({ type: "axis.outline", sheet, axis: "rows", edit }))
		expect(await outline(8)).toEqual(collapsed)

		ok(await session.command({ type: "data.removeSubtotals", sheet, range: full }))
		expect(await outline(8)).toEqual(new Array(8).fill("0"))
		expect(await rows(6)).toEqual([...LIST.map(row => row.join("|")), "||"])
		ok(await session.undo())
		expect(await outline(8)).toEqual(collapsed)

		ok(await session.command({ ...command, range: full }))
		expect(await outline(8)).toEqual(["2", "2", "2", "1", "2", "2", "1", "0"])
		expect(await rows(9)).toEqual(before)
		ok(await session.undo())
		expect(await outline(8)).toEqual(collapsed)

		// Subtotals added to these leave no detail hidden either.
		ok(await session.command({ ...command, range: full, groupBy: 1, replace: false }))
		expect(await outline(13)).toEqual(["4", "4", "3", "4", "3", "2", "4", "3", "4", "3", "2", "1", "0"])
		ok(await session.undo())
		expect(await outline(8)).toEqual(collapsed)
		expect(await rows(9)).toEqual(before)
		session.close()
	})

	it("nests subtotals by another column, none of the kept ones subtotalled", async () => {
		const { session, sheet, command, full, outline, rows } = await subtotalled()
		const before = await rows(9)

		ok(await session.command({ ...command, range: full, groupBy: 1, replace: false }))
		expect(await rows(14)).toEqual([
			"N|A|1",
			"N|A|2",
			"|A Total|3=SUBTOTAL(9,C2:C3)",
			"N|B|3",
			"|B Total|3=SUBTOTAL(9,C5:C5)",
			"N Total||6=SUBTOTAL(9,C2:C5)",
			"S|B|4",
			"|B Total|4=SUBTOTAL(9,C8:C8)",
			"S|C|5",
			"|C Total|5=SUBTOTAL(9,C10:C10)",
			"S Total||9=SUBTOTAL(9,C8:C10)",
			"Grand Total||15=SUBTOTAL(9,C2:C12)",
			"|Grand Total|15=SUBTOTAL(9,C2:C13)",
			"||"
		])
		expect(await outline(13)).toEqual(["4", "4", "3", "4", "3", "2", "4", "3", "4", "3", "2", "1", "0"])

		ok(await session.undo())
		expect(await rows(9)).toEqual(before)
		expect(await outline(8)).toEqual(["2", "2", "2", "1", "2", "2", "1", "0"])

		ok(await session.redo())
		ok(await session.command({ type: "axis.outline", sheet, axis: "rows", edit: { op: "level", level: 2 } }))
		ok(await session.command({ type: "data.removeSubtotals", sheet, range: { ...range, endRow: 13 } }))
		expect(await rows(6)).toEqual([...LIST.map(row => row.join("|")), "||"])
		expect(await outline(13)).toEqual(new Array(13).fill("0"))
		session.close()
	})

	it("adds a second function by the same column", async () => {
		const { session, command, full, rows } = await subtotalled()

		ok(await session.command({ ...command, range: full, fn: 4, replace: false }))
		expect(await rows(11)).toEqual([
			"N|A|1",
			"N|A|2",
			"N|B|3",
			"N Total||3=SUBTOTAL(4,C2:C4)",
			"N Total||6=SUBTOTAL(9,C2:C4)",
			"S|B|4",
			"S|C|5",
			"S Total||5=SUBTOTAL(4,C7:C8)",
			"S Total||9=SUBTOTAL(9,C7:C8)",
			"Grand Total||15=SUBTOTAL(9,C2:C10)",
			"Grand Total||5=SUBTOTAL(4,C2:C11)"
		])
		session.close()
	})

	it("subtotals a table whose rows say by SUBTOTAL whether they show", async () => {
		const DATA = ["N", "N", "S"]
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${text("A1", "Region")}${text("B1", "Sales")}${text("C1", "Shown")}</row>` +
						DATA.map((region, k) => {
							const r = k + 2

							return `<row r="${r}">${text(`A${r}`, region)}${n(`B${r}`, r)}<c r="C${r}"><f>SUBTOTAL(103,Items[[#This Row],[Region]])</f><v>1</v></c></row>`
						}).join("") +
						'</sheetData><tableParts count="1"><tablePart r:id="rId1"/></tableParts>',
					rels: relationship("rId1", "table", "../tables/table1.xml")
				}
			],
			parts: {
				"xl/tables/table1.xml": {
					type: TYPES.table,
					text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="Items" displayName="Items" ref="A1:C4"><tableColumns count="3"><tableColumn id="1" name="Region"/><tableColumn id="2" name="Sales"/><tableColumn id="3" name="Shown"/></tableColumns></table>'
				}
			}
		})
		const { session } = opened
		const sheet = opened.info.sheets[0]!.id

		await session.intent()
		ok(
			await session.command({
				type: "data.subtotal",
				sheet,
				range: { ...range, endRow: 3 },
				groupBy: 0,
				fn: 9,
				columns: [1],
				labels,
				replace: false
			})
		)
		expect(column(await texts(opened), 0, 0, 7)).toEqual(["Region", "N", "N", "N Total", "S", "S Total", "Grand Total", ""])
		session.close()
	})

	it("keeps the rows of a list numbered by SUBTOTAL as data", async () => {
		const DATA = ["N", "N", "S"]
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${text("A1", "No")}${text("B1", "Region")}${text("C1", "Sales")}</row>` +
						DATA.map((region, k) => {
							const r = k + 2

							return `<row r="${r}"><c r="A${r}"><f>SUBTOTAL(3,B$2:B${r})</f><v>${k + 1}</v></c>${text(`B${r}`, region)}${n(`C${r}`, r)}</row>`
						}).join("") +
						"</sheetData>"
				}
			]
		})
		const { session } = opened
		const sheet = opened.info.sheets[0]!.id
		const list = { ...range, endRow: 3 }
		const command = { type: "data.subtotal", sheet, range: list, groupBy: 1, fn: 9, columns: [2], labels } as const
		const regions = async (): Promise<string[]> => column(await texts(opened), 1, 0, 7)
		const plain = ["Region", ...DATA, "", "", "", ""]
		const totalled = ["Region", "N", "N", "N Total", "S", "S Total", "Grand Total", ""]

		await session.intent()

		for (const replace of [false, true]) {
			ok(await session.command({ ...command, replace }))
			expect(await regions()).toEqual(totalled)
			ok(await session.command({ ...command, range: { ...list, endRow: 6 }, replace: true }))
			expect(await regions()).toEqual(totalled)
			ok(await session.command({ type: "data.removeSubtotals", sheet, range: { ...list, endRow: 6 } }))
			expect(await regions()).toEqual(plain)
			expect(column(await texts(opened), 0, 1, 3)).toEqual(["1", "2", "3"])
		}

		session.close()
	})

	it("keeps the rows of a list reading another sheet's column by SUBTOTAL as data", async () => {
		const QUARTERS = ["Q1", "Q1", "Q2"]
		const opened = await openFixture({
			sheets: [
				{
					name: "Overview",
					body:
						"<sheetData>" +
						`<row r="1">${text("A1", "Quarter")}${text("B1", "Month")}${text("C1", "Sales")}</row>` +
						QUARTERS.map((quarter, k) => {
							const r = k + 2

							return `<row r="${r}">${text(`A${r}`, quarter)}${n(`B${r}`, k + 1)}<c r="C${r}"><f>SUBTOTAL(9,Months!C$${k + 5}:C$10)</f><v>${6 - k}</v></c></row>`
						}).join("") +
						"</sheetData>"
				},
				{
					name: "Months",
					body: `<sheetData>${[5, 6, 7, 8, 9, 10].map(r => `<row r="${r}">${n(`C${r}`, 1)}</row>`).join("")}</sheetData>`
				}
			]
		})
		const { session } = opened
		const sheet = opened.info.sheets[0]!.id
		const list = { ...range, endRow: 3 }
		const command = { type: "data.subtotal", sheet, range: list, groupBy: 0, fn: 9, columns: [2], labels } as const
		const quarters = async (): Promise<string[]> => column(await texts(opened), 0, 0, 7)
		const totalled = ["Quarter", "Q1", "Q1", "Q1 Total", "Q2", "Q2 Total", "Grand Total", ""]

		await session.intent()

		for (const replace of [false, true]) {
			ok(await session.command({ ...command, replace }))
			expect(await quarters()).toEqual(totalled)
			ok(await session.command({ ...command, range: { ...list, endRow: 6 }, replace: true }))
			expect(await quarters()).toEqual(totalled)
			ok(await session.command({ type: "data.removeSubtotals", sheet, range: { ...list, endRow: 6 } }))
			expect(await quarters()).toEqual(["Quarter", ...QUARTERS, "", "", "", ""])
			expect(column(await texts(opened), 2, 1, 3)).toEqual(["6", "5", "4"])
		}

		session.close()
	})

	it("refuses a range holding only subtotal rows", async () => {
		const { session, command, rows } = await subtotalled()
		const before = await rows(9)
		const result = await session.command({ ...command, range: { ...range, startRow: 6, endRow: 8 }, replace: false })

		expect(result).toMatchObject({ ok: false, refusal: { reason: "unsupported", detail: "subtotalRange" } })
		expect(await rows(9)).toEqual(before)
		session.close()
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

	it("copies errors as errors, and numbers and booleans from Text-format cells as they are", async () => {
		const opened = await openFixture({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						`<row r="1">${s("A1", 0)}${s("B1", 1)}</row>` +
						'<row r="2"><c r="A2" t="e"><v>#N/A</v></c><c r="B2"><v>5</v></c></row>' +
						`<row r="3">${s("A3", 2)}<c r="B3" t="b"><v>1</v></c></row>` +
						"</sheetData>"
				}
			],
			sharedStrings: STRINGS(["One", "Two", "#N/A"])
		})
		const sheet = opened.info.sheets[0]!.id
		const list = { ...range, endRow: 2 }

		await opened.session.intent()
		ok(await opened.session.command({ type: "format.apply", sheet, ranges: [list], patch: { numFmt: "@" } }))
		ok(
			await opened.session.command({
				type: "filter.advanced",
				sheet,
				range: list,
				criteria: null,
				unique: false,
				copyTo: { row: 6, col: 0 }
			})
		)

		const tile = (await opened.session.tiles(sheet, Uint32Array.of(0, 0))).tiles[0] as SheetTile
		const kind = (row: number, col: number): number =>
			(tileEntry(tile, row, col)?.flags ?? 0) & (CellFlag.ERROR | CellFlag.NUMBER | CellFlag.BOOLEAN)

		expect([kind(7, 0), kind(8, 0), kind(7, 1), kind(8, 1)]).toEqual([CellFlag.ERROR, 0, CellFlag.NUMBER, CellFlag.BOOLEAN])
		expect(tileEntry(tile, 8, 0)?.text).toBe("#N/A")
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
