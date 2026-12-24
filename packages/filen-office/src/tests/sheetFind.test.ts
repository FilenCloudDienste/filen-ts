import { strFromU8, strToU8, unzipSync, zipSync } from "fflate"
import { describe, expect, it } from "vitest"
import { findMatcher, foldText } from "../core/sheet/find/match"
import { CellFlag, type SheetQueryResult, type SheetRange, type SheetSessionApi } from "../core/sheet/protocol"
import { ArrayResults } from "../core/xlsx/edit/legacyArrays"
import { FormulaTable } from "../core/xlsx/model/formulas"
import { SheetStore } from "../core/xlsx/model/store"
import { SheetStrings } from "../core/xlsx/model/strings"
import { CellKind, FormulaKind, type XlsxSheetModel } from "../core/xlsx/model/types"
import { rng } from "./mulberry32"
import { odsBytes, table } from "./odsFixtures"
import { buildFixture, cells, changeOf, firstTile, tileEntry, tileTexts } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"
import { openAnnotated } from "./sheetNotesFixtures"
import { budget } from "./timing"
import { STYLES } from "./xlsxWriteFixtures"

function triples(result: SheetQueryResult<"find">): number[][] {
	const out: number[][] = []

	for (let i = 0; i + 2 < result.cells.length; i += 3)
		out.push([result.cells[i] ?? 0, result.cells[i + 1] ?? 0, result.cells[i + 2] ?? 0])

	return out
}

const plain = { matchCase: false, wholeCell: false }

describe("find matching", () => {
	it("finds text anywhere in a cell, ignoring case unless asked", () => {
		const matcher = findMatcher("Apple", plain)

		expect(matcher?.test("green APPLES")).toBe(true)
		expect(matcher?.test("pear")).toBe(false)
		expect(findMatcher("Apple", { matchCase: true, wholeCell: false })?.test("green apples")).toBe(false)
	})

	it("matches the whole cell only when asked", () => {
		const matcher = findMatcher("apple", { matchCase: false, wholeCell: true })

		expect(matcher?.test("Apple")).toBe(true)
		expect(matcher?.test("apples")).toBe(false)
	})

	it("reads ? as one character, * as any run, and ~ as making the next literal", () => {
		expect(findMatcher("s?t", plain)?.test("a sat b")).toBe(true)
		expect(findMatcher("s?t", plain)?.test("st")).toBe(false)
		expect(findMatcher("s*d", { matchCase: false, wholeCell: true })?.test("sad")).toBe(true)
		expect(findMatcher("s*d", { matchCase: false, wholeCell: true })?.test("started")).toBe(true)
		expect(findMatcher("s*d", { matchCase: false, wholeCell: true })?.test("starts")).toBe(false)
		expect(findMatcher("fy91~?", plain)?.test("fy91?")).toBe(true)
		expect(findMatcher("fy91~?", plain)?.test("fy912")).toBe(false)
		expect(findMatcher("~*", plain)?.test("a*b")).toBe(true)
		expect(findMatcher("~*", plain)?.test("ab")).toBe(false)
		expect(findMatcher("a~~b", plain)?.test("a~b")).toBe(true)
	})

	it("finds nothing for an empty search", () => {
		expect(findMatcher("", plain)).toBeNull()
	})

	it("replaces every match, leftmost first and as long as it goes", () => {
		expect(findMatcher("an", plain)?.replace("Banana", "AN")).toBe("BANANa")
		expect(findMatcher("a*", plain)?.replace("xabcabc", "Z")).toBe("xZ")
		expect(findMatcher("?", plain)?.replace("abc", "x")).toBe("xxx")
		expect(findMatcher("*", plain)?.replace("abc", "x")).toBe("x")
		expect(findMatcher("b?d", plain)?.replace("bad bid bud", "-")).toBe("- - -")
		expect(findMatcher("q", plain)?.replace("abc", "x")).toBeNull()
		// The text outside a match keeps its case.
		expect(findMatcher("B", plain)?.replace("AbC", "x")).toBe("AxC")
	})

	it("replaces the whole cell when it must match whole", () => {
		const matcher = findMatcher("cat", { matchCase: false, wholeCell: true })

		expect(matcher?.replace("Cat", "dog")).toBe("dog")
		expect(matcher?.replace("cats", "dog")).toBeNull()
	})

	it("keeps offsets when lower case changes a character's length", () => {
		expect(foldText("İx").length).toBe(2)
		expect(findMatcher("x", plain)?.replace("İxİ", "y")).toBe("İyİ")
	})

	it("searches for the whole of a text longer than 255 characters", () => {
		const head = "a".repeat(255)
		const text = `${head}${"b".repeat(45)}`
		const matcher = findMatcher(text, plain)

		expect(matcher?.test(`x${text}y`)).toBe(true)
		expect(matcher?.test(`${head}${"c".repeat(45)}`)).toBe(false)
		expect(matcher?.replace(`x${text}y`, "Z")).toBe("xZy")
		expect(matcher?.replace(`${head}c`, "Z")).toBeNull()
	})

	it("keeps a ~ escape that straddles the 255th character", () => {
		const matcher = findMatcher(`${"a".repeat(254)}~*b`, plain)

		expect(matcher?.test(`${"a".repeat(254)}*b`)).toBe(true)
		expect(matcher?.test(`${"a".repeat(254)}xb`)).toBe(false)
		expect(matcher?.test(`${"a".repeat(254)}~`)).toBe(false)
	})

	it("agrees with a reference reading of the wildcards on random patterns and texts", () => {
		const letters = "ab*?~"
		const draw = rng(7)
		const random = (n: number): number => Math.floor(draw() * n)
		const pick = (length: number, from: string): string => Array.from({ length }, () => from.charAt(random(from.length))).join("")
		// The reference: the pattern as a regular expression (test-only; the matcher itself never builds one).
		const reference = (pattern: string, whole: boolean): RegExp => {
			let source = ""

			for (let i = 0; i < pattern.length; i++) {
				const char = pattern.charAt(i)

				if (char === "~" && i + 1 < pattern.length && "*?~".includes(pattern.charAt(i + 1))) source += `\\${pattern.charAt(++i)}`
				else if (char === "*") source += "[\\s\\S]*"
				else if (char === "?") source += "[\\s\\S]"
				else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
			}

			return new RegExp(whole ? `^(?:${source})$` : source, "s")
		}

		for (let n = 0; n < 3_000; n++) {
			const pattern = pick(1 + random(5), letters)
			const text = pick(random(9), "ab*?~")
			const whole = random(2) === 1

			expect(findMatcher(pattern, { matchCase: true, wholeCell: whole })?.test(text), `${pattern} ${text} ${String(whole)}`).toBe(
				reference(pattern, whole).test(text)
			)
		}
	})

	it("stays linear on a pattern that would make a backtracking matcher blow up", () => {
		const text = "a".repeat(32_767)
		const started = performance.now()

		expect(findMatcher("*a*a*a*a*a*a*a*a*b", plain)?.test(text)).toBe(false)
		expect(findMatcher("a*a*a*a*b", plain)?.replace(text, "x")).toBeNull()
		expect(performance.now() - started).toBeLessThan(budget(5_000))
	})
})

async function find(
	session: SheetSessionApi,
	request: Partial<Parameters<SheetSessionApi["query"]>[1] & object> & { text: string }
): Promise<SheetQueryResult<"find">> {
	return session.query("find", {
		scope: "workbook",
		matchCase: false,
		wholeCell: false,
		lookIn: "values",
		limit: 100,
		...request
	} as never)
}

const BOOK = {
	sheets: [
		{
			name: "One",
			body: sheetBody([
				["apple", 2, { f: 'A1&"pie"', v: "applepie" }],
				["Pear", { f: "SUM(B1:B1)", v: 2 }, null],
				[null, "pineapple", 12_345.5]
			])
		},
		{ name: "Two", body: sheetBody([["APPLE tart"], [null, { f: "1+1", v: 2 }]]) },
		{ name: "Three", body: sheetBody([["apple"]]) }
	]
}

describe("the find query", () => {
	it("goes row by row from the cell after `from`, through the other sheets, and round to `from`", async () => {
		const { session } = await openKeys(BOOK)

		const all = await find(session, { text: "apple", from: { sheet: 0, row: 0, col: 0 } })

		// One!C1 shows "applepie"; One!B3 "pineapple"; Two!A1; Three!A1; then One!A1 last.
		expect(triples(all)).toEqual([
			[0, 0, 2],
			[0, 2, 1],
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0]
		])
		expect(all.more).toBe(false)
	})

	it("starts at `from` itself when asked, and goes round to the cell before it", async () => {
		const { session } = await openKeys(BOOK)

		expect(triples(await find(session, { text: "apple", from: { sheet: 0, row: 0, col: 2 }, start: "at" }))).toEqual([
			[0, 0, 2],
			[0, 2, 1],
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0]
		])
		// From the first cell of a sheet: that cell first, then on.
		expect(triples(await find(session, { text: "apple", from: { sheet: 1, row: 0, col: 0 }, start: "at" }))).toEqual([
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0],
			[0, 0, 2],
			[0, 2, 1]
		])
	})

	it("lists the matches before `from` when asked, the nearest last, keeping the last `limit` of them", async () => {
		const { session } = await openKeys(BOOK)
		const all = await find(session, { text: "apple", from: { sheet: 1, row: 0, col: 0 }, start: "before" })

		// `from` itself (Two!A1) comes first: the walk at it, round to the cell before it.
		expect(triples(all)).toEqual([
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0],
			[0, 0, 2],
			[0, 2, 1]
		])
		expect(all.more).toBe(false)

		const last = await find(session, { text: "apple", from: { sheet: 1, row: 0, col: 0 }, start: "before", limit: 2 })

		expect(triples(last)).toEqual([
			[0, 0, 2],
			[0, 2, 1]
		])
		expect(last.more).toBe(true)
		// Within a selection, the same.
		expect(
			triples(
				await find(session, {
					text: "e",
					scope: { sheet: 0 },
					within: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }],
					from: { sheet: 0, row: 1, col: 0 },
					start: "before"
				})
			)
		).toEqual([
			[0, 1, 0],
			[0, 2, 1],
			[0, 0, 0],
			[0, 0, 2]
		])
	})

	it("answers the session version the matches reflect", async () => {
		const { session } = await openKeys(BOOK)
		const before = await find(session, { text: "apple" })
		const edit = await session.command({
			type: "cells.set",
			sheet: 1,
			cells: { rows: Uint32Array.of(5), cols: Uint16Array.of(0), inputs: ["apple"] }
		})
		const after = await find(session, { text: "apple" })

		expect(edit.ok && edit.change.state.version).toBe(after.version)
		expect(after.version).toBeGreaterThan(before.version)
		expect(triples(after)).toContainEqual([1, 5, 0])
	})

	it("searches only the selection's ranges when given them", async () => {
		const { session } = await openKeys(BOOK)
		const within = [
			{ startRow: 1, startCol: 0, endRow: 3, endCol: 0 },
			{ startRow: 2, startCol: 1, endRow: 2, endCol: 1 }
		]

		// One!A2 ("Pear") and One!B3 ("pineapple") are in it; One!A1 and C1 are not, nor other sheets.
		expect(triples(await find(session, { text: "apple", scope: { sheet: 0 }, within }))).toEqual([[0, 2, 1]])
		expect(triples(await find(session, { text: "e", scope: { sheet: 0 }, within, from: { sheet: 0, row: 2, col: 1 } }))).toEqual([
			[0, 1, 0],
			[0, 2, 1]
		])
		// A workbook search ignores them.
		expect(triples(await find(session, { text: "apple", within })).length).toBe(5)
	})

	it("searches one sheet when scoped to it", async () => {
		const { session } = await openKeys(BOOK)

		expect(triples(await find(session, { text: "apple", scope: { sheet: 1 } }))).toEqual([[1, 0, 0]])
	})

	it("stops at the limit and says there is more", async () => {
		const { session } = await openKeys(BOOK)
		const first = await find(session, { text: "apple", limit: 2 })

		expect(triples(first)).toEqual([
			[0, 0, 0],
			[0, 0, 2]
		])
		expect(first.more).toBe(true)
	})

	it("matches values as shown and formulas as typed", async () => {
		const { session } = await openKeys(BOOK)

		expect(triples(await find(session, { text: "SUM", lookIn: "values" }))).toEqual([])
		expect(triples(await find(session, { text: "SUM", lookIn: "formulas" }))).toEqual([[0, 1, 1]])
		// 12,345.5 in General shows "12345.5"; a formula's result is found by its value.
		expect(triples(await find(session, { text: "345.5" }))).toEqual([[0, 2, 2]])
		expect(triples(await find(session, { text: "2", lookIn: "values", wholeCell: true }))).toEqual([
			[0, 0, 1],
			[0, 1, 1],
			[1, 1, 1]
		])
		expect(triples(await find(session, { text: "2", lookIn: "formulas", wholeCell: true }))).toEqual([[0, 0, 1]])
	})

	it("honours match case and whole cell", async () => {
		const { session } = await openKeys(BOOK)

		expect(triples(await find(session, { text: "APPLE", matchCase: true }))).toEqual([[1, 0, 0]])
		expect(triples(await find(session, { text: "apple", wholeCell: true }))).toEqual([
			[0, 0, 0],
			[2, 0, 0]
		])
	})

	it("passes over hidden sheets in a workbook search", async () => {
		const files = unzipSync(
			buildFixture({
				sheets: [
					{ name: "One", body: sheetBody([["apple"]]) },
					{ name: "Two", body: sheetBody([["apple"]]) }
				]
			})
		)

		files["xl/workbook.xml"] = strToU8(
			strFromU8(files["xl/workbook.xml"] as Uint8Array).replace('sheetId="2"', 'sheetId="2" state="hidden"')
		)

		const { session } = await openKeys(zipSync(files))

		expect(triples(await find(session, { text: "apple" }))).toEqual([[0, 0, 0]])
	})

	it("goes column by column when asked, from the cell below `from`, and round to it", async () => {
		const { session } = await openKeys(BOOK)

		// One!B3 "pineapple" comes before One!C1 "applepie" down the columns.
		expect(triples(await find(session, { text: "apple", from: { sheet: 0, row: 0, col: 0 }, byColumns: true }))).toEqual([
			[0, 2, 1],
			[0, 0, 2],
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0]
		])
		expect(
			triples(
				await find(session, {
					text: "apple",
					scope: { sheet: 0 },
					from: { sheet: 0, row: 2, col: 1 },
					byColumns: true,
					start: "before"
				})
			)
		).toEqual([
			[0, 2, 1],
			[0, 0, 2],
			[0, 0, 0]
		])
		// Within a selection, its cells column by column too.
		expect(
			triples(
				await find(session, {
					text: "p",
					scope: { sheet: 0 },
					within: [{ startRow: 0, startCol: 0, endRow: 2, endCol: 2 }],
					byColumns: true
				})
			)
		).toEqual([
			[0, 0, 0],
			[0, 1, 0],
			[0, 2, 1],
			[0, 0, 2]
		])
	})

	it("goes column by column from `from` itself, and holds only the matches a limit takes", async () => {
		const { session } = await openKeys(BOOK)

		// At One!C1: it first, then round through the other sheets and back to One!A1 and One!B3.
		expect(triples(await find(session, { text: "apple", from: { sheet: 0, row: 0, col: 2 }, byColumns: true, start: "at" }))).toEqual([
			[0, 0, 2],
			[1, 0, 0],
			[2, 0, 0],
			[0, 0, 0],
			[0, 2, 1]
		])

		// After One!A1 with a limit of one: B3 (down column B) before C1, and more.
		const first = await find(session, { text: "apple", from: { sheet: 0, row: 0, col: 0 }, byColumns: true, limit: 1 })

		expect(triples(first)).toEqual([[0, 2, 1]])
		expect(first.more).toBe(true)
	})

	it("lists the matches before `from` column by column across the workbook's sheets, the last `limit` of them", async () => {
		const { session } = await openKeys(BOOK)
		const from = { sheet: 2, row: 0, col: 0 }

		// Before Three!A1: One's matches down its columns, then Two's.
		expect(triples(await find(session, { text: "apple", from, byColumns: true, start: "before" }))).toEqual([
			[2, 0, 0],
			[0, 0, 0],
			[0, 2, 1],
			[0, 0, 2],
			[1, 0, 0]
		])

		const last = await find(session, { text: "apple", from, byColumns: true, start: "before", limit: 2 })

		expect(triples(last)).toEqual([
			[0, 0, 2],
			[1, 0, 0]
		])
		expect(last.more).toBe(true)
	})

	it("says there are more before `from` when one column holds more than the limit", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["x"], ["x"], ["x"], ["x"], ["x"]]) }] })

		// From a cell right of them, and from the first match itself.
		for (const from of [
			{ sheet: 0, row: 0, col: 4 },
			{ sheet: 0, row: 0, col: 0 }
		]) {
			const last = await find(session, { text: "x", from, byColumns: true, start: "before", limit: 3 })

			expect(triples(last)).toEqual([
				[0, 2, 0],
				[0, 3, 0],
				[0, 4, 0]
			])
			expect(last.more).toBe(true)

			const all = await find(session, { text: "x", from, byColumns: true, start: "before", limit: 5 })

			expect(triples(all)).toHaveLength(5)
			expect(all.more).toBe(false)
		}

		session.close()
	})

	it("looks in notes and in threaded comments, any comment of a thread", async () => {
		const { session, sheets } = await openAnnotated(BOOK)
		const sheet = sheets[0] ?? 0

		expect(await session.command({ type: "note.set", sheet, row: 2, col: 0, text: "check the apple count" })).toMatchObject({
			ok: true
		})
		expect(await session.command({ type: "thread.add", sheet, row: 1, col: 2, text: "first" })).toMatchObject({ ok: true })
		expect(await session.command({ type: "thread.add", sheet, row: 1, col: 2, text: "an apple reply" })).toMatchObject({ ok: true })

		expect(triples(await find(session, { text: "apple", lookIn: "notes" }))).toEqual([[sheet, 2, 0]])
		expect(triples(await find(session, { text: "apple", lookIn: "comments" }))).toEqual([[sheet, 1, 2]])
		expect(triples(await find(session, { text: "first", lookIn: "comments", wholeCell: true }))).toEqual([[sheet, 1, 2]])
		// A thread's placeholder note is the thread's, not a note.
		expect(triples(await find(session, { text: "first", lookIn: "notes" }))).toEqual([])
		session.close()
	})

	it("matches the format of a given cell, every cell of it with nothing to find", async () => {
		const { session } = await openKeys(BOOK)

		expect(
			await session.command({
				type: "format.apply",
				sheet: 0,
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					{ startRow: 2, startCol: 1, endRow: 2, endCol: 1 },
					{ startRow: 2, startCol: 0, endRow: 2, endCol: 0 }
				],
				patch: { bold: true }
			})
		).toMatchObject({ ok: true })

		const format = (await session.query("find.format", { sheet: 0, row: 0, col: 0 })) ?? ""

		expect(format).not.toBe("")
		expect(triples(await find(session, { text: "apple", format }))).toEqual([
			[0, 0, 0],
			[0, 2, 1]
		])
		// No text: every cell so formatted, the empty one kept for its format too.
		expect(triples(await find(session, { text: "", format, scope: { sheet: 0 } }))).toEqual([
			[0, 0, 0],
			[0, 2, 0],
			[0, 2, 1]
		])
		// Replace All leaves cells formatted otherwise alone.
		expect(
			await session.command({
				type: "find.replace",
				scope: { sheet: 0 },
				text: "apple",
				replacement: "plum",
				matchCase: false,
				wholeCell: false,
				format
			})
		).toMatchObject({ ok: true })
		expect(triples(await find(session, { text: "plum", lookIn: "formulas" }))).toEqual([
			[0, 0, 0],
			[0, 2, 1]
		])
		expect(triples(await find(session, { text: "apple", lookIn: "formulas", scope: { sheet: 0 } }))).toEqual([])
	})

	it("keeps the format taken from a cell when that cell changes, and takes none from a missing sheet", async () => {
		const { session } = await openKeys(BOOK)

		expect(
			await session.command({
				type: "format.apply",
				sheet: 0,
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					{ startRow: 2, startCol: 1, endRow: 2, endCol: 1 }
				],
				patch: { bold: true }
			})
		).toMatchObject({ ok: true })

		const format = (await session.query("find.format", { sheet: 0, row: 0, col: 0 })) ?? ""

		// A1 restyled after the format was taken: the bold cells are still what it matches.
		expect(
			await session.command({
				type: "format.apply",
				sheet: 0,
				ranges: [{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 }],
				patch: { bold: false }
			})
		).toMatchObject({ ok: true })
		expect(triples(await find(session, { text: "apple", format }))).toEqual([[0, 2, 1]])
		expect(await session.query("find.format", { sheet: 99, row: 0, col: 0 })).toBeNull()
	})

	it("matches notes by their text and their cell's format together", async () => {
		const { session, sheets } = await openAnnotated(BOOK)
		const sheet = sheets[0] ?? 0

		expect(await session.command({ type: "note.set", sheet, row: 0, col: 0, text: "apple note" })).toMatchObject({ ok: true })
		expect(await session.command({ type: "note.set", sheet, row: 1, col: 0, text: "apple too" })).toMatchObject({ ok: true })
		expect(await session.command({ type: "note.set", sheet, row: 2, col: 0, text: "pear" })).toMatchObject({ ok: true })
		expect(
			await session.command({
				type: "format.apply",
				sheet,
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					{ startRow: 2, startCol: 0, endRow: 2, endCol: 0 }
				],
				patch: { bold: true }
			})
		).toMatchObject({ ok: true })

		const format = (await session.query("find.format", { sheet, row: 0, col: 0 })) ?? ""

		expect(triples(await find(session, { text: "apple", lookIn: "notes", format }))).toEqual([[sheet, 0, 0]])
		// No text: every note of a cell so formatted.
		expect(triples(await find(session, { text: "", lookIn: "notes", format, scope: { sheet } }))).toEqual([
			[sheet, 0, 0],
			[sheet, 2, 0]
		])
		session.close()
	})

	it("searches a text file's cells as typed", async () => {
		const { session } = await openKeys("name,qty\napple,3\nPineapple,=1+2\n")

		expect(triples(await find(session, { text: "apple", from: { sheet: 0, row: 1, col: 0 } }))).toEqual([
			[0, 2, 0],
			[0, 1, 0]
		])
		expect(triples(await find(session, { text: "=1", lookIn: "values" }))).toEqual([[0, 2, 1]])
	})

	it("gives the in-thread host a turn while it walks, and stops when aborted", async () => {
		const rows = Array.from({ length: 5_000 }, (_, row) => [`cell ${String(row)}`])
		let pauses = 0
		let now = 0
		const slicing = {
			sliceMs: 1,
			now: () => (now += 1),
			pause: () => {
				pauses++

				return Promise.resolve()
			}
		}
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody(rows) }] }, { slicing })

		pauses = 0

		const found = await find(session, { text: "4999" })

		expect(triples(found)).toEqual([[0, 4_999, 0]])
		expect(pauses).toBeGreaterThan(0)

		await expect(
			session.query(
				"find",
				{ scope: "workbook", text: "x", matchCase: false, wholeCell: false, lookIn: "values", limit: 1 },
				{ signal: { aborted: true } }
			)
		).rejects.toThrow()
	})
})

describe("find.replace", () => {
	it("replaces in every match of the workbook as one step, which undo takes back whole", async () => {
		const { session } = await openKeys(BOOK)
		const result = await session.command({
			type: "find.replace",
			scope: "workbook",
			text: "apple",
			replacement: "plum",
			matchCase: false,
			wholeCell: false
		})

		// The cells changed, on both sheets.
		expect(result).toMatchObject({ ok: true, replaced: 4 })
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("plum")
		expect(tileEntry(await firstTile(session, 0), 2, 1)?.text).toBe("pineplum")
		expect(tileEntry(await firstTile(session, 1), 0, 0)?.text).toBe("plum tart")
		// A formula is replaced in its text, not its value: C1 is =A1&"pie" and now shows "plumpie".
		expect(tileEntry(await firstTile(session, 0), 0, 2)?.text).toBe("plumpie")

		await session.undo()

		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("apple")
		expect(tileEntry(await firstTile(session, 1), 0, 0)?.text).toBe("APPLE tart")

		const state = await session.markSaved(0)

		expect(state.canUndo).toBe(false)
	})

	it("replaces the whole of a search text longer than 255 characters", async () => {
		const head = "a".repeat(255)
		const text = `${head}${"b".repeat(45)}`
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([[`${text}!`], [`${head}${"c".repeat(45)}`]]) }] })

		await session.command({ type: "find.replace", scope: "workbook", text, replacement: "Z", matchCase: false, wholeCell: false })

		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("Z!")
		expect(tileEntry(await firstTile(session, 0), 1, 0)?.text).toBe(`${head}${"c".repeat(45)}`)
	})

	it("replaces in the given cell only (Replace on the current match)", async () => {
		const { session } = await openKeys(BOOK)

		await session.command({
			type: "find.replace",
			scope: "workbook",
			text: "apple",
			replacement: "plum",
			matchCase: false,
			wholeCell: false,
			cells: Uint32Array.of(1, 0, 0)
		})

		expect(tileEntry(await firstTile(session, 1), 0, 0)?.text).toBe("plum tart")
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("apple")
	})

	it("replaces only within the selection", async () => {
		const { session } = await openKeys(BOOK)

		await session.command({
			type: "find.replace",
			scope: { sheet: 0 },
			text: "apple",
			replacement: "plum",
			matchCase: false,
			wholeCell: false,
			within: [{ startRow: 1, startCol: 0, endRow: 3, endCol: 2 }]
		})

		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("apple")
		expect(tileEntry(await firstTile(session, 0), 2, 1)?.text).toBe("pineplum")
		expect(tileEntry(await firstTile(session, 1), 0, 0)?.text).toBe("APPLE tart")
	})

	it("writes each changed cell as if typed again, as Excel does", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["abc1"]]) }] })

		await session.command({ type: "find.replace", scope: "workbook", text: "abc", replacement: "", matchCase: false, wholeCell: false })

		const entry = tileEntry(await firstTile(session, 0), 0, 0)

		expect(entry?.text).toBe("1")
		expect((entry?.flags ?? 0) & CellFlag.NUMBER).not.toBe(0)
	})

	it("refuses over locked cells of a protected sheet", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "One", body: `${sheetBody([["apple"]])}<sheetProtection sheet="1"/>` }]
		})
		const result = await session.command({
			type: "find.replace",
			scope: "workbook",
			text: "apple",
			replacement: "plum",
			matchCase: false,
			wholeCell: false
		})

		expect(result.ok).toBe(false)
		expect(!result.ok && result.refusal.reason).toBe("protectedSheet")
	})

	it("changes nothing when nothing matches", async () => {
		const { session } = await openKeys(BOOK)
		const result = await session.command({
			type: "find.replace",
			scope: "workbook",
			text: "zzz",
			replacement: "plum",
			matchCase: false,
			wholeCell: false
		})

		expect(result.ok).toBe(true)
		expect(result.ok ? result.change.state.canUndo : null).toBe(false)
		expect(result).not.toHaveProperty("replaced")
	})

	it("types the replacement over every cell of a format when there is no text to find", async () => {
		const { session } = await openKeys(BOOK)

		expect(
			await session.command({
				type: "format.apply",
				sheet: 0,
				ranges: [
					{ startRow: 0, startCol: 0, endRow: 0, endCol: 0 },
					{ startRow: 2, startCol: 0, endRow: 2, endCol: 1 }
				],
				patch: { bold: true }
			})
		).toMatchObject({ ok: true })

		const format = (await session.query("find.format", { sheet: 0, row: 0, col: 0 })) ?? ""

		// Replace on one match: that cell alone.
		expect(
			await session.command({
				type: "find.replace",
				scope: { sheet: 0 },
				text: "",
				replacement: "fig",
				matchCase: false,
				wholeCell: false,
				cells: Uint32Array.of(0, 2, 1),
				format
			})
		).toMatchObject({ ok: true })
		expect(tileEntry(await firstTile(session, 0), 2, 1)?.text).toBe("fig")
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("apple")

		// Replace All: every cell of the format, the one kept only for its format too; others left alone.
		expect(
			await session.command({
				type: "find.replace",
				scope: { sheet: 0 },
				text: "",
				replacement: "kiwi",
				matchCase: false,
				wholeCell: false,
				format
			})
		).toMatchObject({ ok: true })

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 0, 0)?.text).toBe("kiwi")
		expect(tileEntry(tile, 2, 0)?.text).toBe("kiwi")
		expect(tileEntry(tile, 2, 1)?.text).toBe("kiwi")
		expect(tileEntry(tile, 1, 0)?.text).toBe("Pear")
		// No text and no format: nothing to replace.
		expect(
			await session.command({
				type: "find.replace",
				scope: "workbook",
				text: "",
				replacement: "x",
				matchCase: false,
				wholeCell: false
			})
		).toMatchObject({ ok: true })
		expect(tileEntry(await firstTile(session, 0), 1, 0)?.text).toBe("Pear")
	})

	it("replaces in a text file and undoes", async () => {
		const { session } = await openKeys("a,b\napple,apple pie\n")

		expect(
			await session.command({
				type: "find.replace",
				scope: "workbook",
				text: "apple",
				replacement: "fig",
				matchCase: false,
				wholeCell: false
			})
		).toMatchObject({ ok: true, replaced: 2 })

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 1, 0)?.text).toBe("fig")
		expect(tileEntry(tile, 1, 1)?.text).toBe("fig pie")

		await session.undo()

		expect(tileEntry(await firstTile(session, 0), 1, 1)?.text).toBe("apple pie")
	})

	const replaceAll = (session: SheetSessionApi, text: string, replacement: string, more: object = {}) =>
		session.command({ type: "find.replace", scope: "workbook", text, replacement, matchCase: false, wholeCell: false, ...more })
	const LIST = { sheets: [{ name: "One", body: sheetBody([["Paris"], ["Paris"], ["Rome"], ["Berlin"]]) }] }

	it("leaves what a dynamic array spills to the array, and replaces in its formula", async () => {
		const { session } = await openKeys(LIST)

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 2, '=UNIQUE(A1:A4&"")']]) }))

		const spilled = async (): Promise<(string | undefined)[]> => {
			const texts = tileTexts(await firstTile(session, 0))

			return ["0,2", "1,2", "2,2", "3,2"].map(key => texts.get(key))
		}

		expect(await spilled()).toEqual(["Paris", "Rome", "Berlin", undefined])
		// Found by its value, never typed over: alone or with every match.
		expect(triples(await find(session, { text: "Rome" }))).toEqual([
			[0, 1, 2],
			[0, 2, 0]
		])
		expect(await replaceAll(session, "Rome", "Oslo", { cells: Uint32Array.of(0, 1, 2) })).toMatchObject({
			ok: false,
			refusal: { reason: "arrayFormula" }
		})
		expect(await spilled()).toEqual(["Paris", "Rome", "Berlin", undefined])
		expect(await replaceAll(session, "Rome", "Oslo")).toMatchObject({ ok: true, replaced: 1 })
		expect(await spilled()).toEqual(["Paris", "Oslo", "Berlin", undefined])
		// The first cell's own formula is typed.
		expect(await replaceAll(session, "A1:A4", "A1:A3")).toMatchObject({ ok: true, replaced: 1 })
		expect(await spilled()).toEqual(["Paris", "Oslo", undefined, undefined])
		session.close()
	})

	it("types over what blocks a dynamic array's spill, and over no spilled cell of a format", async () => {
		const { session } = await openKeys(LIST)

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[1, 2, "wall"]]) }))
		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 2, "=UNIQUE(A1:A4)"]]) }))
		expect(tileEntry(await firstTile(session, 0), 0, 2)?.text).toBe("#SPILL!")
		expect(await replaceAll(session, "wall", "")).toMatchObject({ ok: true, replaced: 1 })
		expect(tileEntry(await firstTile(session, 0), 1, 2)?.text).toBe("Rome")

		const format = await session.query("find.format", { sheet: 0, row: 0, col: 0 })

		// Of the column, only the array's own cell is typed.
		expect(
			await replaceAll(session, "", "x", {
				scope: { sheet: 0 },
				format,
				within: [{ startRow: 0, startCol: 2, endRow: 3, endCol: 2 }]
			})
		).toMatchObject({ ok: true, replaced: 1 })

		const texts = tileTexts(await firstTile(session, 0))

		expect(["0,2", "1,2", "2,2"].map(key => texts.get(key))).toEqual(["x", undefined, undefined])
		session.close()
	})

	it("replaces beside a legacy array and a data table, leaving their cells", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>14</v></c><c r="B1"><f>A3*2</f><v>2</v></c>' +
						'<c r="D1"><f t="array" ref="D1:E2">A1:A2+14</f><v>28</v></c><c r="E1"><v>28</v></c></row>' +
						'<row r="2"><c r="A2"><v>0</v></c><c r="D2"><v>14</v></c><c r="E2"><v>14</v></c></row>' +
						'<row r="3"><c r="A3"><v>1</v></c></row>' +
						'<row r="4"><c r="A4"><v>7</v></c><c r="B4"><f t="dataTable" ref="B4:B5" dt2D="0" dtr="0" r1="A3"/><v>14</v></c></row>' +
						'<row r="5"><c r="A5"><v>7</v></c><c r="B5"><v>14</v></c></row>' +
						'<row r="6"><c r="A6"><v>14</v></c></row></sheetData>'
				}
			]
		})

		expect(await replaceAll(session, "14", "15")).toMatchObject({ ok: true, replaced: 2 })

		const texts = tileTexts(await firstTile(session, 0))

		expect(["0,0", "5,0"].map(key => texts.get(key))).toEqual(["15", "15"])
		expect(["0,3", "0,4", "1,3", "1,4"].map(key => texts.get(key))).toEqual(["29", "29", "14", "14"])
		expect(["3,1", "4,1"].map(key => texts.get(key))).toEqual(["14", "14"])

		// With no other cell to replace in, the replace is refused; with none it would change, it is not.
		const refused = { ok: false, refusal: { reason: "arrayFormula" } }

		expect(await replaceAll(session, "29", "30")).toMatchObject(refused)
		expect(await replaceAll(session, "14", "15")).toMatchObject(refused)
		expect(await replaceAll(session, "14", "15", { cells: Uint32Array.of(0, 4, 1) })).toMatchObject(refused)
		expect(await replaceAll(session, "29", "29")).toMatchObject({ ok: true })
		expect(await replaceAll(session, "99", "30")).toMatchObject({ ok: true })
		session.close()
	})

	it("finds the formula of a legacy array and the value of its cells, and types over neither", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "One",
					body:
						'<sheetData><row r="1"><c r="A1"><v>1</v></c><c r="B1"><f>SUM(A1:A2)</f><v>1234.5</v></c>' +
						'<c r="D1" s="1"><f t="array" ref="D1:D2">SUM(A1:A2)*A1:A2</f><v>1234.5</v></c></row>' +
						'<row r="2"><c r="A2"><v>1233.5</v></c><c r="D2" s="1"><v>1522755.75</v></c></row></sheetData>'
				}
			],
			// #,##0.00.
			styles: STYLES.replace('numFmtId="14"', 'numFmtId="4"')
		})
		const formulas = (text: string) => find(session, { text, lookIn: "formulas" })

		expect(tileEntry(await firstTile(session, 0), 1, 3)?.text).toBe("1,522,755.75")
		expect(triples(await formulas("SUM("))).toEqual([
			[0, 0, 1],
			[0, 0, 3]
		])
		// As the formula bar has it, without the format's separators.
		expect(triples(await formulas("1522755.75"))).toEqual([[0, 1, 3]])
		expect(await replaceAll(session, "SUM(", "MAX(")).toMatchObject({ ok: true, replaced: 1 })
		expect(triples(await formulas("SUM("))).toEqual([[0, 0, 3]])
		expect(triples(await formulas("MAX("))).toEqual([[0, 0, 1]])
		session.close()
	})

	it("leaves what a dynamic array spills in an OpenDocument spreadsheet", async () => {
		const row = (text: string): string =>
			`<table:table-row><table:table-cell office:value-type="string"><text:p>${text}</text:p></table:table-cell></table:table-row>`
		const { session } = await openKeys(odsBytes({ body: table("One", ["Paris", "Paris", "Rome"].map(row).join("")) }), { kind: "ods" })

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 2, "=UNIQUE(A1:A3)"]]) }))
		expect(await replaceAll(session, "Rome", "Oslo")).toMatchObject({ ok: true, replaced: 1 })

		const texts = tileTexts(await firstTile(session, 0))

		expect(["2,0", "0,2", "1,2"].map(key => texts.get(key))).toEqual(["Oslo", "Paris", "Oslo"])
		session.close()
	})
})

describe("the cells an array's results fill", () => {
	it("are told from the cells around them, whatever order they are asked in", () => {
		const draw = rng(11)
		const random = (n: number): number => Math.floor(draw() * n)

		for (let round = 0; round < 40; round++) {
			const store = new SheetStore([], new SheetStrings(), new FormulaTable())
			const refs: SheetRange[] = []

			// Overlapping ones too: a file may hold them.
			for (let n = 0; n < 12; n++) {
				const startRow = random(20)
				const startCol = random(12)
				const ref = { startRow, startCol, endRow: startRow + random(6), endCol: startCol + random(4) }
				const kind = n % 4 === 0 ? FormulaKind.DATA_TABLE : FormulaKind.ARRAY
				const id = store.formulas.add({ kind, text: "A1", sharedIndex: -1, ref, flags: 0, cellMetadata: n % 4 === 1 ? 1 : -1 })

				// Every third one no longer stands in its first cell.
				if (n % 3 !== 0) store.setCell(startRow, startCol, CellKind.EMPTY, 0, 0, id)

				refs.push(ref)
			}

			const live = refs.filter(
				(ref, id) =>
					store.formula(store.locate(ref.startRow, ref.startCol)) === id &&
					(ref.endRow > ref.startRow || ref.endCol > ref.startCol)
			)
			const results = new ArrayResults({ store } as unknown as XlsxSheetModel)

			for (let n = 0; n < 400; n++) {
				const row = n < 200 ? Math.floor(n / 8) : random(30)
				const col = random(18)

				expect(results.holds(row, col, -1)).toBe(
					live.some(ref => row >= ref.startRow && row <= ref.endRow && col >= ref.startCol && col <= ref.endCol)
				)
			}
		}
	})
})
