import { HyperFormula } from "hyperformula"
import { describe, expect, it, vi } from "vitest"
import { bytesSource } from "../core/opc/index"
import { FilterButton } from "../core/sheet/filter/types"
import type { SheetCommandResult, SheetOpened, SheetTile } from "../core/sheet/protocol"
import type { SheetChangeSink } from "../core/sheet/registry"
import { RenderStyleTable } from "../core/sheet/session"
import { SortType, compareSortValues, sortOrder, textOrder, textSortKey, type SortValue } from "../core/sheet/sort/order"
import { XlsxDocument } from "../core/xlsx/edit/document"
import { sortRange } from "../core/xlsx/edit/sort"
import { CellKind } from "../core/xlsx/model/types"
import { SheetStore, StoreBuilder, openXlsx } from "../core/xlsx/read/index"
import { inThreadSheetHost } from "../dom/sheet/host"
import { buildXlsx } from "./oracles/sheet/synthetic"
import { IMMEDIATE, savedBytes, tileTexts } from "./sheetSessionFixtures"
import { TYPES, relationship } from "./xlsxRefsFixtures"
import { buildFixture, parts, type Fixture } from "./xlsxWriteFixtures"

// Sorting: Excel's order of values (numbers, text, logical values, errors, then blanks in either direction; text
// character by character, apostrophes and hyphens ignored, case only when asked), and sort.apply over a workbook:
// the header row, several keys, formulas moved as copies, formats along, hidden rows left in place, the sort state of
// an autofilter, and the refusals.

const text = (value: string, caseSensitive = false): SortValue => ({
	type: SortType.TEXT,
	number: 0,
	key: textSortKey(value, caseSensitive)
})
const num = (value: number): SortValue => ({ type: SortType.NUMBER, number: value, key: "" })
const bool = (value: boolean): SortValue => ({ type: SortType.BOOLEAN, number: value ? 1 : 0, key: "" })
const error: SortValue = { type: SortType.ERROR, number: 0, key: "" }
const blank: SortValue = { type: SortType.BLANK, number: 0, key: "" }

function sorted(values: readonly SortValue[], descending = false): number[] {
	return [...sortOrder(values.length, [{ descending }], (_, item) => values[item] as SortValue)]
}

function textsSorted(values: readonly string[], caseSensitive = false): string[] {
	return [...sortOrder(values.length, [{ descending: false }], (_, item) => text(values[item] as string, caseSensitive))].map(
		index => values[index] as string
	)
}

describe("Excel's sort order", () => {
	it("puts numbers, text, logical values and errors in that order, and blanks last either way", () => {
		const values = [blank, error, bool(true), text("b"), num(2), bool(false), text("a"), num(-1), error]

		expect(sorted(values)).toEqual([7, 4, 6, 3, 5, 2, 1, 8, 0])
		// Descending reverses all but the blanks; equal errors keep their order.
		expect(sorted(values, true)).toEqual([1, 8, 2, 5, 3, 6, 4, 7, 0])
	})

	it("orders text character by character in the documented order, case-insensitively", () => {
		expect(textsSorted(["A11", "A100", "A1"])).toEqual(["A1", "A100", "A11"])
		expect(textsSorted(["b", "!", "1", " ", "~", "+", "A", ">"])).toEqual(["1", " ", "!", "~", "+", ">", "A", "b"])
		expect(textsSorted(["B", "a", "A", "b"])).toEqual(["a", "A", "B", "b"])
	})

	it("ignores apostrophes and hyphens, but sorts the hyphenated of two otherwise equal texts last", () => {
		expect(textsSorted(["co-op", "coop", "cop"])).toEqual(["coop", "co-op", "cop"])
		expect(textsSorted(["it's", "its", "itself"])).toEqual(["its", "it's", "itself"])
	})

	it("sorts lowercase before uppercase only when case counts", () => {
		expect(textsSorted(["B", "a", "A", "b"], true)).toEqual(["a", "A", "b", "B"])
		expect(compareSortValues(text("a", true), text("A", true), false)).toBe(-1)
		expect(compareSortValues(text("a"), text("A"), false)).toBe(0)
	})

	it("sorts accented letters with their base letter, after it", () => {
		expect(textsSorted(["eb", "éa", "ea", "f"])).toEqual(["ea", "éa", "eb", "f"])
	})

	it("keeps other scripts' letters in code point order after Z, Hangul and the compatibility blocks included", () => {
		const hangul = ["\uac00", "\uce74", "\ucfe0", "\ud0c0", "\ud30c", "\ud558"]

		expect(textsSorted([...hangul].reverse())).toEqual(hangul)
		// A CJK ideograph, a compatibility ideograph and an astral one after Z, in that order.
		expect(textsSorted(["\u{20000}", "\uf900", "\u4e00", "Z"])).toEqual(["Z", "\u4e00", "\uf900", "\u{20000}"])
		// The iteration mark, the closing mark and the ideographic zero, among the symbols of their block, are letters.
		expect(textsSorted(["\u3042", "\u3007", "\u3006", "\u3005", "Z", "\u3001", "a"])).toEqual([
			"\u3001",
			"a",
			"Z",
			"\u3005",
			"\u3006",
			"\u3007",
			"\u3042"
		])
		// Fullwidth Latin letters keep their order, either case.
		expect(textsSorted(["\uff5a", "\uff22", "\uff41"])).toEqual(["\uff41", "\uff22", "\uff5a"])
	})

	it("weighs the other scripts' letters from U+0180 to U+D7FF and up to U+FFFF in code point order, below the surrogates", () => {
		const weight = (code: number): number => textSortKey(String.fromCharCode(code), false).charCodeAt(0)
		let previous = 0
		let decreases = 0

		for (const [from, to] of [
			[0x180, 0xd7ff],
			[0xf900, 0xffff]
		] as const)
			for (let code = from; code <= to; code++) {
				const char = String.fromCharCode(code)

				// Upper case letters weigh as their lower case; symbols have weights of their own.
				if (char.toLowerCase() !== char.toUpperCase() && char.toLowerCase() !== char) continue
				if ((code >= 0x2000 && code <= 0x2bff) || (code >= 0x3000 && code <= 0x303f)) continue
				if ((code >= 0xfe30 && code <= 0xfe4f) || (code >= 0xff00 && code <= 0xff0f)) continue
				// Accented Latin letters weigh as their base letter.
				if (/^[A-Za-z\u00c0-\u017f]/.test(char.normalize("NFD"))) continue

				const at = weight(code)

				if (at < previous) decreases++

				expect(at).toBeLessThan(0xd800)
				previous = at
			}

		expect(decreases).toBe(0)
		expect(textSortKey("\u{1f600}\u{20000}", false).charCodeAt(0)).toBeLessThan(0xd800)
	})

	it("ranks an accent alike in either case, and every accent apart", () => {
		expect(textsSorted(["\u00e9cole", "\u00c9cole"])).toEqual(["\u00e9cole", "\u00c9cole"])
		expect(textsSorted(["\u00c9cole", "\u00e9cole"])).toEqual(["\u00c9cole", "\u00e9cole"])
		expect(sorted([text("\u00c9cole"), text("\u00e9cole")], true)).toEqual([0, 1])
		expect(sorted([text("\u00e9cole"), text("\u00c9cole")], true)).toEqual([0, 1])
		// Lowercase first when case counts.
		expect(textsSorted(["\u00c9cole", "\u00e9cole"], true)).toEqual(["\u00e9cole", "\u00c9cole"])
		expect(textSortKey("\u00e9", false)).not.toBe(textSortKey("\u00ea", false))
		expect(textSortKey("\u00e9", false)).not.toBe(textSortKey("\u00ca", false))
		expect(textSortKey("\u0139", false)).toBe(textSortKey("\u013a", false))
		expect(textSortKey("\u0179", false)).toBe(textSortKey("\u017a", false))
		expect(textSortKey("\u0178", false)).toBe(textSortKey("\u00ff", false))
		// İ and Ÿ sort with their base letters.
		expect(textsSorted(["j", "\u0130", "h"])).toEqual(["h", "\u0130", "j"])
		expect(textsSorted(["z", "\u0178", "x"])).toEqual(["x", "\u0178", "z"])
	})

	it("compares two texts as their keys, texts the same but for case as equal", () => {
		const texts = [
			...[
				"",
				"a",
				"A",
				"ab",
				"a-b",
				"a b",
				"a'",
				"coop",
				"co-op",
				"co--op",
				"co-opz",
				"Smith-Jones",
				"smithers",
				"Smith Jones",
				"10",
				"2",
				"_"
			],
			...[
				"é",
				"É",
				"ê",
				"éa",
				"eb",
				"Öl",
				"öL",
				"Zebra",
				"ß",
				"\u1e9e",
				"ss",
				"Straße",
				"stra\u1e9ee",
				"×",
				"a\u2010b",
				"a\u2019b",
				"a\u00a0b"
			],
			...[
				"\u0130",
				"i\u0307",
				"i\u0307a",
				"ia",
				"ı",
				"\u212a",
				"k",
				"\u212aa",
				"kb",
				"\u212b",
				"å",
				"ΑΣ",
				"ας",
				"ασ",
				"Иван",
				"иван",
				"Ивана",
				"漢字",
				"漢"
			],
			...[
				"\u0218tefan",
				"S\u0326tefan",
				"\u0219TEFAN",
				"Stz",
				"e\u0301a",
				"ea",
				"ez",
				"\u01fd",
				"b",
				"ε\u0301",
				"δ",
				"έ",
				"S\u0326",
				"q\u0301"
			],
			...["\u{1f600}", "a\u{1f600}", "\u{20000}", "\u{20001}", "\u{10400}", "\u{10428}", "\ud83d", "a\ud83d", "\ude00b"]
		]
		const expected = (a: string, b: string): number => {
			const lower = [a.toLowerCase(), b.toLowerCase()] as const
			const keys = [textSortKey(a, false), textSortKey(b, false)] as const

			if (lower[0] === lower[1]) return 0
			if (keys[0] !== keys[1]) return keys[0] < keys[1] ? -1 : 1

			return lower[0] < lower[1] ? -1 : 1
		}
		const wrong = texts.flatMap(b => {
			const order = textOrder(b)

			return texts.filter(a => order(a) !== expected(a, b)).map(a => [a, b])
		})

		expect(wrong).toEqual([])
	})

	it("sorts accented Latin letters past U+017F with their base letter, a letter without one after Z", () => {
		// Romanian, the comma below beside the older cedilla.
		expect(textsSorted(["\u021aara", "Zal\u0103u", "\u0218tefan", "Tudor", "Timi\u0219oara", "\u015eerban", "Sibiu"])).toEqual([
			"\u015eerban",
			"Sibiu",
			"\u0218tefan",
			"\u021aara",
			"Timi\u0219oara",
			"Tudor",
			"Zal\u0103u"
		])
		// Vietnamese.
		expect(textsSorted(["Zung", "\u01afng", "Uy", "\u01a0n", "O", "H\u00f9ng", "H\u1ea1nh", "B\u00ecnh", "\u1ea4n", "An"])).toEqual([
			"An",
			"\u1ea4n",
			"B\u00ecnh",
			"H\u1ea1nh",
			"H\u00f9ng",
			"O",
			"\u01a0n",
			"\u01afng",
			"Uy",
			"Zung"
		])
		// Letters accented twice over, on \u00e6, \u00f8 and \u017f.
		expect(textsSorted(["b", "\u01fd", "\u01e3", "a"])).toEqual(["a", "\u01e3", "\u01fd", "b"])
		expect(textsSorted(["p", "\u01ff", "o", "t", "\u1e9b", "s"])).toEqual(["o", "\u01ff", "p", "s", "\u1e9b", "t"])
		// No base letter: after Z.
		expect(textsSorted(["\u0192", "\u0253", "z"])).toEqual(["z", "\u0192", "\u0253"])
	})

	it("ranks accents past U+017F alike in either case, and apart from each other's", () => {
		for (const [from, to] of [
			[0x180, 0x24f],
			[0x1e00, 0x1eff]
		] as const) {
			for (let code = from; code <= to; code++) {
				const char = String.fromCharCode(code)

				expect(textSortKey(char, false)).toBe(textSortKey(char.toLowerCase(), false))
			}
		}

		const lower = new Set(
			["\u0103", "\u00e2", "\u1ea5", "\u1ea1", "\u01ce", "\u0201", "\u00e6", "\u01fd"].map(char => textSortKey(char, false))
		)

		expect(lower.size).toBe(8)
		// The capital sharp s is the sharp s's upper case.
		expect(textSortKey("STRA\u1e9eE", false)).toBe(textSortKey("stra\u00dfe", false))
		// Lowercase first when case counts.
		expect(textsSorted(["\u0218", "\u0219"], true)).toEqual(["\u0219", "\u0218"])
	})

	it("reads decomposed text as its composed form", () => {
		for (const value of ["\u0218tefan", "\u1ea4n", "Nguy\u1ec5n", "\u00c9cole", "\u01fd"])
			expect(textSortKey(value.normalize("NFD"), true)).toBe(textSortKey(value, true))

		expect(textsSorted(["Stz", "S\u0326tefan", "Sa"])).toEqual(["Sa", "S\u0326tefan", "Stz"])
		expect(textsSorted(["ez", "e\u0301a", "ea"])).toEqual(["ea", "e\u0301a", "ez"])
		// A mark with no composed form still ends.
		expect(textSortKey("q\u0301q\u0301", false)).not.toBe(textSortKey("qq", false))
	})

	it("is stable over equal keys", () => {
		expect(sorted([num(1), num(0), num(1), num(0)])).toEqual([1, 3, 0, 2])
	})

	it("spells a key's every part out whatever the text's length, none written over another", () => {
		// No character ignored: each part as long as the text, the separators right after it.
		const key = textSortKey("Éa", true)
		const units = [...key].map(char => char.charCodeAt(0))

		// Primary weights, separator, accents (É's, a's none), separator, cases (upper, lower), separator, none ignored.
		expect(units.length).toBe(10)
		expect([units[2], units[5], units[8], units[9]]).toEqual([1, 1, 1, 1])
		expect(units[3]).toBeGreaterThan(1)
		expect([units[4], units[6], units[7]]).toEqual([1, 2, 1])

		// Past the shared scratch, and past one String.fromCharCode call.
		const long = "Ab-é".repeat(9000)
		const longKey = textSortKey(long, true)

		expect(longKey.length).toBe(27_000 * 3 + 4)
		expect(longKey.charCodeAt(longKey.length - 1)).toBe(1 + 9000)
		expect(textSortKey("éa", true)).not.toBe(textSortKey("Éa", true))
		expect(textSortKey("Éa", true)).toBe(key)
	})

	it("sorts by several keys from one object the reader refills, ranking equal texts alike", () => {
		const rows: SortValue[][] = [
			[text("b"), num(2)],
			[text("a"), num(5)],
			[text("B"), num(1)],
			[blank, num(0)],
			[text("a"), num(3)],
			[num(7), text("x")],
			[error, bool(true)]
		]
		const scratch = { type: SortType.BLANK as SortType, number: 0, key: "" }
		const order = sortOrder(rows.length, [{ descending: false }, { descending: true }], (key, item) => {
			const read = rows[item]?.[key] ?? blank

			scratch.type = read.type
			scratch.number = read.number
			scratch.key = read.key

			return scratch
		})

		// Number, then "a" twice by the second key descending, "b" and "B" equal on the first key, then the error and
		// the blank.
		expect([...order]).toEqual([5, 1, 4, 0, 2, 6, 3])
		expect(order).toBeInstanceOf(Int32Array)
	})
})

// --- Sessions ---

async function open(fixture: Fixture): Promise<SheetOpened & { readonly bytes: Uint8Array }> {
	const bytes = buildFixture(fixture)
	const host = inThreadSheetHost()
	const result = await host.open(bytes.slice(), { kind: "xlsx", slicing: IMMEDIATE }, () => undefined)

	if (result.kind !== "opened") throw new Error(`expected an open, got ${result.kind}`)

	await result.session.intent()

	return { session: result.session, info: result.info, bytes }
}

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

// Name | Score | Double, with a formula per row reading its own row.
const TABLE: Fixture = {
	sheets: [
		{
			name: "Data",
			body:
				'<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c></row>' +
				'<row r="2"><c r="A2" t="s"><v>3</v></c><c r="B2" s="1"><v>30</v></c><c r="C2"><f>B2*2</f><v>60</v></c></row>' +
				'<row r="3"><c r="A3" t="s"><v>4</v></c><c r="B3"><v>10</v></c><c r="C3"><f>B3*2</f><v>20</v></c></row>' +
				'<row r="4"><c r="A4" t="s"><v>5</v></c><c r="B4"><v>20</v></c><c r="C4"><f>B4*2</f><v>40</v></c></row>' +
				'<row r="5"><c r="A5" t="s"><v>6</v></c><c r="C5"><f>$B$2+1</f><v>31</v></c></row>' +
				"</sheetData>"
		}
	],
	sharedStrings: STRINGS(["Name", "Score", "Double", "carol", "alice", "bob", "dave"])
}

describe("sort.apply", () => {
	it("sorts rows under the header by a column, formulas moving as copies and formats along", async () => {
		const opened = await open(TABLE)
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 2 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 1, descending: false }]
			})
		)

		const cells = await texts(opened)

		expect(column(cells, 0, 0, 4)).toEqual(["Name", "alice", "bob", "carol", "dave"])
		// B2 holds a date format (s="1"), which travels with its value.
		expect(column(cells, 1, 0, 4)).toEqual(["Score", "10", "20", "1/30/1900", ""])

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheetXml).toContain('<c r="C2"><f>B2*2</f>')
		expect(sheetXml).toContain('<c r="C4"><f>B4*2</f>')
		// The absolute reference stays; the blank score sorts last.
		expect(sheetXml).toContain('<c r="C5"><f>$B$2+1</f>')
		// B2's format (s="1") went with its value to row 4.
		expect(sheetXml).toContain('<c r="B4" s="1"><v>30</v></c>')
		expect(column(cells, 2, 1, 4)).toEqual(["20", "40", "60", "11"])

		ok(await opened.session.undo())
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])

		ok(await opened.session.redo())
		expect(column(await texts(opened), 0, 1, 4)).toEqual(["alice", "bob", "carol", "dave"])
		opened.session.close()
	})

	it("sorts by several keys, descending, and leaves hidden rows where they are", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						"<sheetData>" +
						'<row r="1"><c r="A1"><v>1</v></c><c r="B1"><v>1</v></c></row>' +
						'<row r="2"><c r="A2"><v>2</v></c><c r="B2"><v>5</v></c></row>' +
						'<row r="3" hidden="1"><c r="A3"><v>9</v></c><c r="B3"><v>9</v></c></row>' +
						'<row r="4"><c r="A4"><v>1</v></c><c r="B4"><v>3</v></c></row>' +
						'<row r="5"><c r="A5"><v>2</v></c><c r="B5"><v>4</v></c></row>' +
						"</sheetData>"
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 1 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [
					{ index: 0, descending: true },
					{ index: 1, descending: false }
				]
			})
		)

		const cells = await texts(opened)

		expect(column(cells, 0, 0, 4)).toEqual(["2", "2", "9", "1", "1"])
		expect(column(cells, 1, 0, 4)).toEqual(["4", "5", "9", "1", "3"])
		opened.session.close()
	})

	it("sorts columns left to right by a row", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body: '<sheetData><row r="1"><c r="A1"><v>3</v></c><c r="B1"><v>1</v></c><c r="C1"><v>2</v></c></row><row r="2"><c r="A2" t="s"><v>0</v></c><c r="B2" t="s"><v>1</v></c><c r="C2" t="s"><v>2</v></c></row></sheetData>'
				}
			],
			sharedStrings: STRINGS(["three", "one", "two"])
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 1, endCol: 2 },
				orientation: "cols",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			})
		)

		const cells = await texts(opened)

		expect([cells.get("1,0"), cells.get("1,1"), cells.get("1,2")]).toEqual(["one", "two", "three"])
		opened.session.close()
	})

	it("writes the sort state of the autofilter it sorts", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body: TABLE.sheets[0]!.body!.replace("</sheetData>", "</sheetData>") + '<autoFilter ref="A1:C5"/>'
				}
			],
			sharedStrings: TABLE.sharedStrings!
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 2 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: true }]
			})
		)

		const sheetXml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"] ?? ""

		expect(sheetXml).toContain(
			'<autoFilter ref="A1:C5"><sortState ref="A2:C5"><sortCondition descending="1" ref="A2:A5"/></sortState></autoFilter>'
		)

		const layout = await opened.session.layout(sheet)

		expect([...(layout.extensions?.filters?.ranges[0]?.buttons ?? [])]).toEqual([1 | 8, 1, 1])
		opened.session.close()
	})

	// Name | Amount in A1:B3 under the sheet's filter; rows 4 and 5 were typed below it, row 7 is apart.
	const listed = (tail = ""): Fixture => {
		const row = (r: number, name: string, amount: number): string =>
			`<row r="${String(r)}"><c r="A${String(r)}" t="inlineStr"><is><t>${name}</t></is></c><c r="B${String(r)}"><v>${String(amount)}</v></c></row>`

		return {
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Name</t></is></c><c r="B1" t="inlineStr"><is><t>Amount</t></is></c></row>' +
						`${row(2, "pear", 2)}${row(3, "fig", 3)}${row(4, "apple", 4)}${row(5, "kiwi", 5)}${row(7, "apart", 7)}</sheetData><autoFilter ref="A1:B3"/>${tail}`
				}
			],
			workbookTail:
				'<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$3</definedName></definedNames>'
		}
	}
	const byName = {
		type: "sort.apply",
		range: { startRow: 0, startCol: 0, endRow: 2, endCol: 1 },
		orientation: "rows",
		header: true,
		caseSensitive: false,
		keys: [{ index: 0, descending: false }]
	} as const

	it("sorts the rows typed directly below the sheet's filter with it when sent from the filter", async () => {
		const opened = await open(listed())
		const sheet = opened.info.sheets[0]!.id
		const names = async (): Promise<string[]> => column(await texts(opened), 0, 1, 6)
		const saved = async (): Promise<string> => {
			const held = parts(await savedBytes(opened.session))

			return `${held["xl/worksheets/sheet1.xml"] ?? ""}${held["xl/workbook.xml"] ?? ""}`
		}
		const grown = async (): Promise<void> => {
			expect(await names()).toEqual(["apple", "fig", "kiwi", "pear", "", "apart"])

			const layout = await opened.session.layout(sheet)

			expect(layout.extensions?.filters?.ranges[0]?.range.endRow).toBe(4)
			expect([...(layout.extensions?.filters?.ranges[0]?.buttons ?? [])]).toEqual([FilterButton.SHOWN | FilterButton.ASCENDING, 1])
			expect(await saved()).toContain(
				'<autoFilter ref="A1:B5"><sortState ref="A2:B5"><sortCondition ref="A2:A5"/></sortState></autoFilter>'
			)
			expect(await saved()).toContain("Data!$A$1:$B$5<")
		}

		ok(await opened.session.command({ ...byName, sheet, filtered: true }))
		await grown()

		ok(await opened.session.undo())
		expect(await names()).toEqual(["pear", "fig", "apple", "kiwi", "", "apart"])
		expect(await saved()).toContain('<autoFilter ref="A1:B3"/>')
		expect(await saved()).toContain("Data!$A$1:$B$3<")

		ok(await opened.session.redo())
		await grown()
		opened.session.close()
	})

	// Item | Count in A1:B4 under the sheet's filter, row 5 below it (A5, B5) and further rows after that.
	const totalled = (row5: string, more = "", names = ""): Fixture => {
		const row = (r: number, name: string, count: number): string =>
			`<row r="${String(r)}"><c r="A${String(r)}" t="inlineStr"><is><t>${name}</t></is></c><c r="B${String(r)}"><v>${String(count)}</v></c></row>`

		return {
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Count</t></is></c></row>' +
						`${row(2, "apple", 2)}${row(3, "zebra", 3)}${row(4, "pear", 7)}${row5}${more}</sheetData><autoFilter ref="A1:B4"/>`
				}
			],
			workbookTail: `<definedNames><definedName name="_xlnm._FilterDatabase" localSheetId="0" hidden="1">Data!$A$1:$B$4</definedName>${names}</definedNames>`
		}
	}
	const formulaRow = (r: number, name: string, formula: string, value: number): string =>
		`<row r="${String(r)}"><c r="A${String(r)}" t="inlineStr"><is><t>${name}</t></is></c><c r="B${String(r)}"><f>${formula}</f><v>${String(value)}</v></c></row>`
	const byItem = { ...byName, range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 }, filtered: true } as const

	it.each(
		(
			[
				["SUM(B2:B4)", ""],
				["SUBTOTAL(9,B2:B4)", ""],
				["B2+B3+B4", ""],
				["SUM(OFFSET(B5,-3,0,3,1))", ""],
				["SUM(Counts)", '<definedName name="Counts">Data!$B$2:$B$4</definedName>']
			] as const
		).flatMap(
			([formula, name]) =>
				[
					[formula, false, name],
					[formula, true, name]
				] as const
		)
	)("leaves a total directly below the filter where it is: %s, descending %s", async (formula, descending, name) => {
		const opened = await open(totalled(formulaRow(5, "Total", formula, 12), "", name))
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ ...byItem, sheet, keys: [{ index: 0, descending }] }))

		const shown = await texts(opened)

		expect(column(shown, 0, 1, 4)).toEqual([...(descending ? ["zebra", "pear", "apple"] : ["apple", "pear", "zebra"]), "Total"])
		expect(shown.get("4,1")).toBe("12")

		const held = parts(await savedBytes(opened.session))

		expect(held["xl/worksheets/sheet1.xml"]).toContain(`<f>${formula}</f>`)
		expect(held["xl/worksheets/sheet1.xml"]).toContain('<autoFilter ref="A1:B4">')
		expect(held["xl/workbook.xml"]).toContain("Data!$A$1:$B$4<")
		opened.session.close()
	})

	it("takes a row whose formula reads itself or cells beside the list along, up to the total", async () => {
		const opened = await open(
			totalled(formulaRow(5, "fig", "LEN(A5)*2+$E$2", 6), formulaRow(6, "Total", "SUM(B2:B5)", 18) + formulaRow(7, "Half", "B6/2", 9))
		)
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ ...byItem, sheet }))

		const shown = await texts(opened)

		expect(column(shown, 0, 1, 6)).toEqual(["apple", "fig", "pear", "zebra", "Total", "Half"])
		expect(column(shown, 1, 1, 6)).toEqual(["2", "6", "7", "3", "18", "9"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain('<autoFilter ref="A1:B5">')
		opened.session.close()
	})

	it.each([
		["COUNTIF(A:A,A2)", (r: number) => `COUNTIF(A:A,A${String(r)})`],
		['COUNTIF($A$2:$A$6,"<"&A2)', (r: number) => `COUNTIF($A$2:$A$6,"&lt;"&amp;A${String(r)})`],
		["LEN(A2)/SUMPRODUCT(LEN(A$2:A$6))", (r: number) => `LEN(A${String(r)})/SUMPRODUCT(LEN(A$2:A$6))`],
		["N(B1)+1", (r: number) => `N(B${String(r - 1)})+1`]
	] as const)("takes the rows a calculated column reading the list is filled down through along, up to the total: %s", async (_, at) => {
		const names = ["pear", "fig", "zebra", "apple", "kiwi"]
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Item</t></is></c><c r="B1" t="inlineStr"><is><t>Share</t></is></c></row>' +
						`${names.map((name, k) => formulaRow(k + 2, name, at(k + 2), 1)).join("")}${formulaRow(7, "Total", "SUM(B2:B6)", 5)}</sheetData><autoFilter ref="A1:B4"/>`
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ ...byItem, sheet }))
		expect(column(await texts(opened), 0, 1, 6)).toEqual(["apple", "fig", "kiwi", "pear", "zebra", "Total"])

		const xml = parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]

		expect(xml).toContain('<autoFilter ref="A1:B6">')
		expect(xml).toContain("<f>SUM(B2:B6)</f>")
		opened.session.close()
	})

	it("sorts a range named as such, a macro's or a selection's, and no row below it", async () => {
		const opened = await open(listed())
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ ...byName, sheet }))
		expect(column(await texts(opened), 0, 1, 4)).toEqual(["fig", "pear", "apple", "kiwi"])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toContain(
			'<autoFilter ref="A1:B3"><sortState ref="A2:B3">'
		)
		opened.session.close()
	})

	it("sorts a filter's own range where the rows typed below cannot move with it", async () => {
		const opened = await open(
			listed(
				'<dataValidations count="1"><dataValidation type="whole" sqref="B2:B3"><formula1>1</formula1></dataValidation></dataValidations>'
			)
		)
		const sheet = opened.info.sheets[0]!.id

		ok(await opened.session.command({ ...byName, sheet, filtered: true }))
		expect(column(await texts(opened), 0, 1, 4)).toEqual(["fig", "pear", "apple", "kiwi"])
		opened.session.close()
	})

	it.each(["sheet", "table"] as const)("leaves the %s filter's sort state as it is when some of its rows are sorted", async owner => {
		const rows = [5, 4, 3, 2, 1].map(
			(value, k) => `<row r="${String(k + 2)}"><c r="A${String(k + 2)}"><v>${String(value)}</v></c></row>`
		)
		// Two blank rows end the list.
		const body = `<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>N</t></is></c></row>${rows.join("")}</sheetData>`
		const opened = await open(
			owner === "sheet"
				? { sheets: [{ name: "Data", body: `${body}<autoFilter ref="A1:A8"/>` }] }
				: {
						sheets: [
							{
								name: "Data",
								body: `${body}<tableParts count="1"><tablePart r:id="rId1"/></tableParts>`,
								rels: relationship("rId1", "table", "../tables/table1.xml")
							}
						],
						parts: {
							"xl/tables/table1.xml": {
								type: TYPES.table,
								text: '<table xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" id="1" name="T" displayName="T" ref="A1:A8"><autoFilter ref="A1:A8"/><tableColumns count="1"><tableColumn id="1" name="N"/></tableColumns></table>'
							}
						}
					}
		)
		const sheet = opened.info.sheets[0]!.id
		const sort = async (startRow: number, endRow: number, descending = false): Promise<void> =>
			ok(
				await opened.session.command({
					...byName,
					sheet,
					range: { startRow, startCol: 0, endRow, endCol: 0 },
					header: false,
					keys: [{ index: 0, descending }]
				})
			)
		const state = async (): Promise<string[]> =>
			Object.values(parts(await savedBytes(opened.session))).flatMap(text => /<sortState.*?<\/sortState>/.exec(text)?.[0] ?? [])
		const values = async (): Promise<string[]> => column(await texts(opened), 0, 1, 5)

		await opened.session.query("filter.values", { sheet, row: 0, col: 0, limit: 1 })
		// The last rows, then the first ones.
		await sort(3, 5)
		expect(await values()).toEqual(["5", "4", "1", "2", "3"])
		await sort(1, 3)
		expect(await values()).toEqual(["1", "4", "5", "2", "3"])
		expect(await state()).toEqual([])
		expect((await opened.session.layout(sheet)).extensions?.filters?.ranges[0]?.buttons[0]).toBe(FilterButton.SHOWN)

		ok(await opened.session.command({ type: "filter.reapply", sheet, row: 0, col: 0 }))
		expect(await values()).toEqual(["1", "4", "5", "2", "3"])

		// All of them, the blank rows at the end included.
		await sort(1, 7, true)

		const whole = '<sortState ref="A2:A8"><sortCondition descending="1" ref="A2:A8"/></sortState>'

		expect(await state()).toEqual([whole])
		await sort(1, 3)
		expect(await state()).toEqual([whole])
		opened.session.close()
	})

	it("undoes to the source a shared formula reaching from outside the sorted rows into them", async () => {
		// B1:B5 one shared formula reading the first sorted value; A3:B5 sorted, B1 and B2 left where they are.
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f t="shared" ref="B1:B5" si="0">A1+A$3</f><v>4</v></c></row>' +
						'<row r="2"><c r="A2"><v>2</v></c><c r="B2"><f t="shared" si="0"/><v>5</v></c></row>' +
						'<row r="3"><c r="A3"><v>3</v></c><c r="B3"><f t="shared" si="0"/><v>6</v></c></row>' +
						'<row r="4"><c r="A4"><v>5</v></c><c r="B4"><f t="shared" si="0"/><v>8</v></c></row>' +
						'<row r="5"><c r="A5"><v>4</v></c><c r="B5"><f t="shared" si="0"/><v>7</v></c></row></sheetData>'
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 2, startCol: 0, endRow: 4, endCol: 1 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 0, descending: true }]
			})
		)
		expect(column(await texts(opened), 1, 0, 1)).toEqual(["6", "7"])

		ok(await opened.session.undo())
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		expect(column(await texts(opened), 1, 0, 4)).toEqual(["4", "5", "6", "8", "7"])

		ok(await opened.session.redo())
		expect(column(await texts(opened), 1, 0, 1)).toEqual(["6", "7"])
		ok(await opened.session.undo())
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		opened.session.close()
	})

	it("undoes to the source after columns are inserted and cells edited past it", async () => {
		const opened = await open(TABLE)
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 2 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			})
		)
		// Columns inserted inside the sorted rows shift their blocks' cells in place.
		ok(await opened.session.command({ type: "axis.insert", sheet, axis: "cols", at: 0, count: 3 }))
		ok(
			await opened.session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(2, 6), cols: Uint16Array.of(4, 1), inputs: ["edited", "7"] }
			})
		)

		for (let k = 0; k < 3; k++) ok(await opened.session.undo())

		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		expect(column(await texts(opened), 0, 0, 4)).toEqual(["Name", "carol", "alice", "bob", "dave"])
		opened.session.close()
	})

	it("undoes to the source when a column insert and a cell edit came after it", async () => {
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body: '<sheetData><row r="4"><c r="F4"><v>2</v></c></row><row r="5"><c r="F5"><v>1</v></c></row></sheetData>'
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id

		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 3, startCol: 5, endRow: 4, endCol: 5 },
				orientation: "rows",
				header: false,
				caseSensitive: false,
				keys: [{ index: 5, descending: false }]
			})
		)
		// The insert shifts the blocks the sort's undo holds in place; the edit then copies one of them.
		ok(await opened.session.command({ type: "axis.insert", sheet, axis: "cols", at: 1, count: 3 }))
		ok(
			await opened.session.command({
				type: "cells.set",
				sheet,
				cells: { rows: Uint32Array.of(3), cols: Uint16Array.of(4), inputs: ["x"] }
			})
		)

		for (let k = 0; k < 3; k++) ok(await opened.session.undo())

		const cells = await texts(opened)

		expect([cells.get("3,5"), cells.get("4,5"), cells.get("3,8")]).toEqual(["2", "1", undefined])
		expect(parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]).toBe(parts(opened.bytes)["xl/worksheets/sheet1.xml"])
		opened.session.close()
	})

	it("sorts, undoes and redoes rows of formulas in slices, recalculating once per step, giving the same workbook as at once", async () => {
		const count = 3_000
		const rowsXml: string[] = [
			'<row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="E1"><f>SUM(C2:C3001)</f><v>0</v></c></row>'
		]

		for (let r = 2; r <= count + 1; r++)
			rowsXml.push(
				`<row r="${r}"><c r="A${r}"><v>${(r * 7919) % 3001}</v></c><c r="B${r}"><v>${r}</v></c><c r="C${r}"><f>B${r}*2+D${r}</f><v>${r * 2 + r}</v></c><c r="D${r}"><v>${r}</v></c></row>`
			)

		const fixture: Fixture = { sheets: [{ name: "Data", body: `<sheetData>${rowsXml.join("")}</sheetData>` }] }
		const sort = (sheet: number) =>
			({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: count, endCol: 2 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			}) as const
		const sheetXml = async (opened: SheetOpened): Promise<string | undefined> =>
			parts(await savedBytes(opened.session))["xl/worksheets/sheet1.xml"]

		const atOnce = await open(fixture)

		ok(await atOnce.session.command(sort(atOnce.info.sheets[0]!.id)))

		const expected = await sheetXml(atOnce)

		atOnce.session.close()

		let pauses = 0
		const bytes = buildFixture(fixture)
		const result = await inThreadSheetHost().open(
			bytes.slice(),
			{ kind: "xlsx", slicing: { sliceMs: 0, now: () => 0, pause: () => (pauses++, Promise.resolve()) } },
			() => undefined
		)

		if (result.kind !== "opened") throw new Error(result.kind)

		await result.session.intent()

		const sheet = result.info.sheets[0]!.id
		const resumes = vi.spyOn(HyperFormula.prototype, "resumeEvaluation")
		// Pauses and recalculations a step makes: the totals over the moved rows are worked out once per step.
		const counted = async (work: () => Promise<SheetCommandResult>): Promise<{ pauses: number; recalculations: number }> => {
			const from = pauses

			resumes.mockClear()
			ok(await work())

			return { pauses: pauses - from, recalculations: resumes.mock.calls.length }
		}

		const sorted = await counted(() => result.session.command(sort(sheet)))

		expect(sorted.pauses).toBeGreaterThan(4)
		expect(sorted.recalculations).toBe(1)
		expect(await sheetXml(result)).toBe(expected)
		const undone = await counted(() => result.session.undo())

		expect(undone.pauses).toBeGreaterThan(1)
		expect(undone.recalculations).toBe(1)
		expect(await sheetXml(result)).toBe(parts(bytes)["xl/worksheets/sheet1.xml"])
		const redone = await counted(() => result.session.redo())

		expect(redone.pauses).toBeGreaterThan(1)
		expect(redone.recalculations).toBe(1)
		expect(await sheetXml(result)).toBe(expected)
		resumes.mockRestore()
		result.session.close()
	})

	it("gives the engine the moved cells, blank ones included, and marks results held alone over them stale", async () => {
		// A2:B4 sorted by A; D reads the sorted area (D1 a cell that turns blank), E1 is held alone over it.
		const opened = await open({
			sheets: [
				{
					name: "Data",
					body:
						'<sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Key</t></is></c><c r="D1"><f>B2</f><v>30</v></c>' +
						'<c r="E1"><f>_xlfn.FORECAST.ETS.SEASONALITY(A2:A4,B2:B4)</f><v>5</v></c></row>' +
						'<row r="2"><c r="A2"><v>3</v></c><c r="B2"><v>30</v></c><c r="D2"><f>SUM(B2:B4)</f><v>50</v></c></row>' +
						'<row r="3"><c r="A3"><v>1</v></c><c r="D3"><f>A2*10</f><v>30</v></c></row>' +
						'<row r="4"><c r="A4"><v>2</v></c><c r="B4"><v>20</v></c></row></sheetData>'
				}
			]
		})
		const sheet = opened.info.sheets[0]!.id
		const fullCalc = async (): Promise<boolean> =>
			/<calcPr[^>]*\sfullCalcOnLoad="(?:1|true)"/.test(parts(await savedBytes(opened.session))["xl/workbook.xml"] ?? "")

		expect(await fullCalc()).toBe(false)
		ok(
			await opened.session.command({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 3, endCol: 1 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 0, descending: false }]
			})
		)

		const sortedCells = await texts(opened)

		expect(column(sortedCells, 1, 1, 3)).toEqual(["", "20", "30"])
		expect(column(sortedCells, 3, 0, 2)).toEqual(["0", "50", "10"])
		expect(await fullCalc()).toBe(true)

		ok(await opened.session.undo())
		expect(column(await texts(opened), 3, 0, 2)).toEqual(["30", "50", "30"])

		ok(await opened.session.redo())
		expect(column(await texts(opened), 3, 0, 2)).toEqual(["0", "50", "10"])
		expect(await fullCalc()).toBe(true)
		opened.session.close()
	})

	it("refuses merged cells, array formulas, a hyperlink over moved rows and locked cells on a protected sheet", async () => {
		const base = TABLE.sheets[0]!.body!
		const command = (sheet: number) =>
			({
				type: "sort.apply",
				sheet,
				range: { startRow: 0, startCol: 0, endRow: 4, endCol: 2 },
				orientation: "rows",
				header: true,
				caseSensitive: false,
				keys: [{ index: 1, descending: false }]
			}) as const
		const refused = async (body: string) => {
			const opened = await open({ sheets: [{ name: "Data", body }], sharedStrings: TABLE.sharedStrings! })
			const result = await opened.session.command(command(opened.info.sheets[0]!.id))

			opened.session.close()

			return result.ok ? undefined : result.refusal
		}
		const refusal = async (body: string): Promise<string | undefined> => (await refused(body))?.reason

		expect(await refusal(`${base}<mergeCells count="1"><mergeCell ref="A2:A3"/></mergeCells>`)).toBe("merged")
		expect(await refusal(base.replace("<f>B3*2</f>", '<f t="array" ref="C3:C4">B3:B4*2</f>'))).toBe("arrayFormula")
		expect(await refusal(`${base}<sheetProtection sheet="1" sort="0"/>`)).toBe("protectedSheet")
		// A hyperlink over two moved rows cannot go anywhere whole.
		expect(await refusal(`${base}<hyperlinks><hyperlink ref="A3:A4" display="x" location="Data!A1"/></hyperlinks>`)).toBe(
			"structureLocked"
		)
		// A conditional format over the whole column moves nothing it covers unevenly.
		expect(
			await refusal(
				`${base}<conditionalFormatting sqref="B1:B9"><cfRule type="cellIs" priority="1" operator="greaterThan" dxfId="0"><formula>1</formula></cfRule></conditionalFormatting>`
			)
		).toBeUndefined()
		expect(
			await refusal(
				`${base}<conditionalFormatting sqref="B3"><cfRule type="cellIs" priority="1" operator="greaterThan" dxfId="0"><formula>1</formula></cfRule></conditionalFormatting>`
			)
		).toBe("structureLocked")
		// Whole rows (rows 3-6, past the sorted rows 2-5 on one side) cover them unevenly, as does a list that does not read.
		const cf = (sqref: string): string =>
			`<conditionalFormatting sqref="${sqref}"><cfRule type="cellIs" priority="1" operator="greaterThan" dxfId="0"><formula>1</formula></cfRule></conditionalFormatting>`
		const dv = (sqref: string): string =>
			`<dataValidations count="1"><dataValidation type="whole" operator="greaterThan" sqref="${sqref}"><formula1>0</formula1></dataValidation></dataValidations>`

		expect(await refusal(`${base}${cf("3:6")}`)).toBe("structureLocked")
		expect(await refused(`${base}${dv("3:6")}`)).toMatchObject({ reason: "structureLocked", detail: "dataValidations" })
		expect(await refusal(`${base}${cf("E1 B:")}`)).toBe("structureLocked")
		expect(await refusal(`${base}${dv("E1 B:")}`)).toBe("structureLocked")
		// A whole column, or whole rows over all of them, cover them evenly.
		expect(await refusal(`${base}${cf("B:B")}`)).toBeUndefined()
		expect(await refusal(`${base}${dv("1:9")}`)).toBeUndefined()
	})
})

const NO_CHANGES: SheetChangeSink = {
	content: () => undefined,
	look: () => undefined,
	moved: () => undefined,
	layout: () => undefined,
	sheets: () => undefined,
	select: () => undefined
}

describe("sort.apply over a large store", () => {
	it("moves every cell of a sheet past 256 blocks to its place", async () => {
		const opened = await openXlsx(bytesSource(buildXlsx({ sheets: [{ name: "Data", body: "<sheetData/>" }] })))

		if (!opened.ok) throw new Error(opened.reason)

		const document = new XlsxDocument(opened.workbook, new RenderStyleTable(), { kind: "xlsx" })

		try {
			const sheet = document.worksheets()[0]?.id ?? 0
			const model = await document.ready(sheet)
			// 300,000 one-cell rows (293 blocks of 1,024): slots of blocks 128 and up reach past 2^31.
			const count = 300_000
			const builder = new StoreBuilder()

			for (let row = 0; row < count; row++) {
				builder.beginRow()
				builder.cell(0, CellKind.NUMBER, row, 0, -1)
				builder.endRow(row, 0, 1, 0, Number.NaN, -1)
			}

			const before = model.store as SheetStore
			const store = new SheetStore(builder.finish(), before.strings, before.formulas)

			expect(store.blocks.length).toBeGreaterThan(256)
			Object.assign(model, { store })

			const result = await sortRange(
				document,
				{
					type: "sort.apply",
					sheet,
					range: { startRow: 0, startCol: 0, endRow: count - 1, endCol: 0 },
					orientation: "rows",
					header: false,
					caseSensitive: false,
					keys: [{ index: 0, descending: true }]
				},
				NO_CHANGES
			)

			expect(result !== null && "refused" in result).toBe(false)

			const sorted = model.store as SheetStore
			const valueAt = (row: number): number | null => {
				const slot = sorted.locate(row, 0)

				return slot < 0 ? null : sorted.value(slot)
			}

			// Rows from blocks 0-127, 128-255 (slots that wrapped negative) and 256 up (slots that aliased block b - 256).
			for (const row of [0, 1_000, 140_000, 200_000, 262_144, 270_000, 299_999]) expect(valueAt(row)).toBe(count - 1 - row)

			let wrong = 0

			for (let row = 0; row < count; row++) if (valueAt(row) !== count - 1 - row) wrong++

			expect(wrong).toBe(0)
		} finally {
			document.close()
		}
	}, 60_000)
})
