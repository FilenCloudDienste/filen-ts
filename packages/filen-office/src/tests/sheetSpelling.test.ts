import { describe, expect, it } from "vitest"
import {
	SheetSpellingCheck,
	SheetSpellingIgnores,
	cellSpellingIssues,
	repeatedDeletionStart,
	type SheetSpellingIssue,
	type SheetSpellingSource,
	type SpellingCellBatch
} from "../core/sheet"
import { CellFlag, type SheetQueryResult, type SheetSessionApi } from "../core/sheet/protocol"
import type { SpellingChecker } from "../core/spelling/checker"
import { SML, cells, changeOf, firstTile, tileEntry } from "./sheetSessionFixtures"
import { openKeys, sheetBody } from "./sheetKeysFixtures"

const DICTIONARY = "en"
const WORDS = new Set(["the", "cat", "sat", "on", "mat", "a", "dog", "ran", "name", "total", "price", "red", "blue"])

// A checker over WORDS: a word has a verdict once checked; the checks it was asked are counted.
function fakeChecker(): SpellingChecker & { checks: number; added: string[] } {
	const verdicts = new Map<string, boolean>()
	const extra = new Set<string>()
	const listeners = new Set<() => void>()
	const checker = {
		checks: 0,
		added: [] as string[],
		dictionaryFor: (language: string) => (language.startsWith("en") ? DICTIONARY : undefined),
		known: (_dictionary: string, word: string) => verdicts.get(word),
		check: (_dictionary: string, words: Iterable<string>) => {
			checker.checks++

			for (const word of words) verdicts.set(word, WORDS.has(word.toLowerCase()) || extra.has(word))

			return Promise.resolve()
		},
		suggest: (_dictionary: string, word: string) => Promise.resolve(word === "teh" ? ["the", "ten"] : []),
		addToDictionary: (word: string) => {
			checker.added.push(word)
			extra.add(word)
			verdicts.set(word, true)

			return Promise.resolve()
		},
		subscribe: (listener: () => void) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		}
	}

	return checker
}

const RULES = { ignoreUppercase: true, ignoreWordsWithNumbers: true, ignoreAddresses: true, flagRepeated: true }

function pairs(result: SheetQueryResult<"spelling.cells">): number[][] {
	const out: number[][] = []

	for (let i = 0; i + 1 < result.cells.length; i += 2) out.push([result.cells[i] ?? 0, result.cells[i + 1] ?? 0])

	return out
}

function sessionSource(session: SheetSessionApi, sheet = 0, limit = 256): SheetSpellingSource {
	return {
		cells: async (from, start) => await session.query("spelling.cells", { sheet, from, start, limit }),
		change: async change => {
			await session.command({ type: "spelling.change", sheet, ...change })

			const after = await session.query("spelling.cells", { sheet, from: change, start: "at", limit: 1 })

			return after.cells[0] === change.row && after.cells[1] === change.col ? (after.texts[0] ?? null) : null
		}
	}
}

function check(session: SheetSessionApi, origin = { row: 0, col: 0 }, checker = fakeChecker(), ignored = new SheetSpellingIgnores()) {
	return new SheetSpellingCheck(checker, sessionSource(session), { ...RULES, dictionary: DICTIONARY, ignored, origin })
}

function where(issue: SheetSpellingIssue | null): string | null {
	return issue === null ? null : `${String(issue.row)},${String(issue.col)}:${issue.word}`
}

describe("cell spelling", () => {
	it("flags unknown and repeated words of a cell, leaving numbers, capitals and addresses alone", () => {
		const checker = fakeChecker()
		const unknown = new Map<string, Set<string>>()
		const text = "teh cat sat sat on www.example.com NASA b4"
		const first = cellSpellingIssues(text, DICTIONARY, RULES, checker, new SheetSpellingIgnores(), unknown)

		expect(first.complete).toBe(false)
		expect([...(unknown.get(DICTIONARY) ?? [])].sort()).toEqual(["cat", "on", "sat", "teh"])

		void checker.check(DICTIONARY, unknown.get(DICTIONARY) ?? [])

		const second = cellSpellingIssues(text, DICTIONARY, RULES, checker, new SheetSpellingIgnores(), new Map())

		expect(second.complete).toBe(true)
		expect(second.issues).toEqual([
			{ from: 0, to: 3, kind: "spelling", word: "teh" },
			{ from: 12, to: 15, kind: "repeated", word: "sat" }
		])
	})

	it("checks words without their soft hyphens and word joiners, and gives them as the cell holds them", () => {
		const checker = fakeChecker()
		const unknown = new Map<string, Set<string>>()
		const text = "to\u00adtal pri\u2060ce te\u00adh"

		cellSpellingIssues(text, DICTIONARY, RULES, checker, new SheetSpellingIgnores(), unknown)
		expect([...(unknown.get(DICTIONARY) ?? [])]).toEqual(["total", "price", "teh"])

		void checker.check(DICTIONARY, unknown.get(DICTIONARY) ?? [])

		expect(cellSpellingIssues(text, DICTIONARY, RULES, checker, new SheetSpellingIgnores(), new Map()).issues).toEqual([
			{ from: 14, to: 18, kind: "spelling", word: "te\u00adh" }
		])
	})

	it("takes the spaces before a repeated word with it", () => {
		expect(repeatedDeletionStart("sat  sat", 5)).toBe(3)
		expect(repeatedDeletionStart("sat", 0)).toBe(0)
	})
})

describe("the spelling.cells query", () => {
	it("lists text constants from the active cell on and round the sheet, never numbers or formulas", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						["teh cat", 12, '=A1&"x"'],
						["dog", { f: "A2", v: "dog" }, "red"],
						["456", "blue"]
					])
				}
			]
		})
		const result = await session.query("spelling.cells", { sheet: 0, from: { row: 1, col: 0 }, start: "at", limit: 10 })

		expect(pairs(result)).toEqual([
			[1, 0],
			[1, 2],
			[2, 1],
			[0, 0]
		])
		expect(result.texts).toEqual(["dog", "red", "blue", "teh cat"])
		expect(result.more).toBe(false)
	})

	it("stops at the limit and says there is more, and keeps to the selection", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "One",
					body: sheetBody([
						["a", "b", "c"],
						["d", "e", "f"]
					])
				}
			]
		})
		const limited = await session.query("spelling.cells", { sheet: 0, from: { row: 0, col: 0 }, start: "after", limit: 2 })

		expect(pairs(limited)).toEqual([
			[0, 1],
			[0, 2]
		])
		expect(limited.more).toBe(true)

		const within = await session.query("spelling.cells", {
			sheet: 0,
			within: [{ startRow: 1, startCol: 1, endRow: 1, endCol: 2 }],
			from: { row: 1, col: 1 },
			start: "at",
			limit: 10
		})

		expect(within.texts).toEqual(["e", "f"])
	})
})

describe("spelling.change", () => {
	it("types the word's replacement into the cell as one undoable step", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh cat"]]) }] })
		const result = await session.command({
			type: "spelling.change",
			sheet: 0,
			row: 0,
			col: 0,
			from: 0,
			to: 3,
			word: "teh",
			replacement: "the"
		})

		expect(result.ok).toBe(true)
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("the cat")

		await session.undo()

		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("teh cat")
	})

	it("changes nothing when the cell no longer holds the word there", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["the cat"]]) }] })
		const result = await session.command({
			type: "spelling.change",
			sheet: 0,
			row: 0,
			col: 0,
			from: 0,
			to: 3,
			word: "teh",
			replacement: "the"
		})

		expect(result.ok && result.change.state.canUndo).toBe(false)
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("the cat")
	})

	it("lists no cell an array fills, and changes none", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["the cat"], ["teh dog"]]) }] })

		changeOf(await session.command({ type: "cells.set", sheet: 0, cells: cells([[0, 2, '=SORT(A1:A2&"")']]) }))
		expect(tileEntry(await firstTile(session, 0), 0, 2)?.text).toBe("teh dog")
		expect(tileEntry(await firstTile(session, 0), 1, 2)?.text).toBe("the cat")

		const listed = await session.query("spelling.cells", { sheet: 0, from: { row: 0, col: 0 }, start: "at", limit: 10 })

		expect(pairs(listed)).toEqual([
			[0, 0],
			[1, 0]
		])

		await session.command({ type: "spelling.change", sheet: 0, row: 1, col: 2, from: 0, to: 3, word: "the", replacement: "a" })
		expect(tileEntry(await firstTile(session, 0), 0, 2)?.text).toBe("teh dog")
		expect(tileEntry(await firstTile(session, 0), 1, 2)?.text).toBe("the cat")
		session.close()
	})

	it("keeps the cell text when the new text would read as a value typed", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["Ture"], ["May May 2024"], ["Teh"]]) }] })

		await session.command({ type: "spelling.change", sheet: 0, row: 0, col: 0, from: 0, to: 4, word: "Ture", replacement: "True" })
		await session.command({ type: "spelling.change", sheet: 0, row: 1, col: 0, from: 3, to: 7, word: " May", replacement: "" })
		await session.command({ type: "spelling.change", sheet: 0, row: 2, col: 0, from: 0, to: 3, word: "Teh", replacement: "=1+1" })

		const tile = await firstTile(session, 0)
		const values = CellFlag.BOOLEAN | CellFlag.NUMBER | CellFlag.FORMULA

		expect(tileEntry(tile, 0, 0)?.text).toBe("True")
		expect((tileEntry(tile, 0, 0)?.flags ?? 0) & values).toBe(0)
		expect(tileEntry(tile, 1, 0)?.text).toBe("May 2024")
		expect((tileEntry(tile, 1, 0)?.flags ?? 0) & values).toBe(0)
		expect(tileEntry(tile, 2, 0)?.text).toBe("=1+1")
		expect((tileEntry(tile, 2, 0)?.flags ?? 0) & values).toBe(0)
	})

	it("keeps a rich text's runs, the replacement taking the run it starts in", async () => {
		const { session } = await openKeys({
			sheets: [{ name: "One", body: '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData>' }],
			sharedStrings: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<sst xmlns="${SML}" count="1" uniqueCount="1"><si><r><rPr><b/></rPr><t>Teh</t></r><r><t xml:space="preserve"> cat sta</t></r></si></sst>`
		})
		const before = await firstTile(session, 0)
		const bold = before.layers?.runs?.runStyles[0]

		await session.command({ type: "spelling.change", sheet: 0, row: 0, col: 0, from: 0, to: 3, word: "Teh", replacement: "The" })
		await session.command({ type: "spelling.change", sheet: 0, row: 0, col: 0, from: 8, to: 11, word: "sta", replacement: "sat" })

		const tile = await firstTile(session, 0)
		const entry = tileEntry(tile, 0, 0)

		expect(entry?.text).toBe("The cat sat")
		expect((entry?.flags ?? 0) & CellFlag.RICH).toBe(CellFlag.RICH)
		expect(Array.from(tile.layers?.runs?.runStarts ?? [])).toEqual([0, 3])
		expect(tile.layers?.runs?.runStyles[0]).toBe(bold)
	})
})

describe("a spelling check", () => {
	it("goes from the active cell to the end, comes round, and ends where it started", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh"], ["cat"], ["dgo"], ["sat"]]) }] })
		const spelling = check(session, { row: 1, col: 0 })

		expect(where(await spelling.next())).toBe("2,0:dgo")
		expect(where(await spelling.ignore())).toBe("0,0:teh")
		expect(await spelling.ignore()).toBeNull()
		expect(await spelling.next()).toBeNull()
	})

	it("checks each batch's unknown words at once", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["cat"], ["sat"], ["mat"], ["dog"]]) }] })
		const checker = fakeChecker()

		expect(await check(session, { row: 0, col: 0 }, checker).next()).toBeNull()
		expect(checker.checks).toBe(1)
	})

	it("ends past the origin when the walk comes round across batches", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["xa"], ["xb"], ["xc"], ["xd"], ["xe"]]) }] })
		const checker = fakeChecker()
		const spelling = new SheetSpellingCheck(checker, sessionSource(session, 0, 2), {
			...RULES,
			dictionary: DICTIONARY,
			ignored: new SheetSpellingIgnores(),
			origin: { row: 2, col: 0 }
		})
		const seen: (string | null)[] = [where(await spelling.next())]

		for (let issue = await spelling.ignore(); issue !== null; issue = await spelling.ignore()) seen.push(where(issue))

		expect(seen).toEqual(["2,0:xc", "3,0:xd", "4,0:xe", "0,0:xa", "1,0:xb"])
	})

	it("changes a word, and with Change All every later one", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh cat teh"], ["dgo"], ["teh mat"]]) }] })
		const spelling = check(session)
		const issue = await spelling.next()

		expect(where(issue)).toBe("0,0:teh")
		expect(issue === null ? [] : await spelling.suggest(issue)).toEqual(["the", "ten"])
		expect(where(await spelling.change("the", true))).toBe("1,0:dgo")
		expect(await spelling.change("dog")).toBeNull()

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 0, 0)?.text).toBe("the cat the")
		expect(tileEntry(tile, 1, 0)?.text).toBe("dog")
		expect(tileEntry(tile, 2, 0)?.text).toBe("the mat")
	})

	it("deletes a repeated word with the space before it", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["the cat sat sat on the mat"]]) }] })
		const spelling = check(session)
		const issue = await spelling.next()

		expect(issue?.kind).toBe("repeated")
		expect(await spelling.change("")).toBeNull()
		expect(tileEntry(await firstTile(session, 0), 0, 0)?.text).toBe("the cat sat on the mat")
	})

	it("leaves a word ignored all, or added to the dictionary, for the rest of the check and the next", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh"], ["Filen"], ["teh"], ["Filen"]]) }] })
		const checker = fakeChecker()
		const ignored = new SheetSpellingIgnores()
		const spelling = check(session, { row: 0, col: 0 }, checker, ignored)

		expect(where(await spelling.next())).toBe("0,0:teh")
		expect(where(await spelling.ignoreAll())).toBe("1,0:Filen")
		expect(await spelling.add()).toBeNull()
		expect(checker.added).toEqual(["Filen"])
		expect(await check(session, { row: 0, col: 0 }, checker, ignored).next()).toBeNull()
	})

	it("changes, ignores and adds words with soft hyphens as their plain forms", async () => {
		const { session } = await openKeys({
			sheets: [
				{
					name: "One",
					body: sheetBody([["te\u00adh cat"], ["sat sa\u00adt"], ["Fi\u00adlen"], ["s\u00adat sat"], ["Filen"], ["teh"]])
				}
			]
		})
		const checker = fakeChecker()
		const ignored = new SheetSpellingIgnores()
		const spelling = check(session, { row: 0, col: 0 }, checker, ignored)
		const issue = await spelling.next()

		expect(where(issue)).toBe("0,0:te\u00adh")
		expect(issue === null ? [] : await spelling.suggest(issue)).toEqual(["the", "ten"])

		const repeated = await spelling.change("the", true)

		expect(where(repeated)).toBe("1,0:sa\u00adt")
		expect(repeated?.kind).toBe("repeated")
		expect(where(await spelling.ignoreAll())).toBe("2,0:Fi\u00adlen")
		expect(await spelling.add()).toBeNull()
		expect(checker.added).toEqual(["Filen"])
		expect(await check(session, { row: 0, col: 0 }, checker, ignored).next()).toBeNull()

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 0, 0)?.text).toBe("the cat")
		expect(tileEntry(tile, 5, 0)?.text).toBe("the")
	})

	it("fails when a dictionary does not load, flagging nothing as checked", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh"]]) }] })
		const checker = { ...fakeChecker(), check: () => Promise.reject(new Error("offline")) }

		await expect(check(session, { row: 0, col: 0 }, checker).next()).rejects.toThrow("offline")
	})

	it("stops a step under way without writing more", async () => {
		const { session } = await openKeys({ sheets: [{ name: "One", body: sheetBody([["teh"], ["dgo"], ["teh"]]) }] })
		const spelling = check(session)

		expect(where(await spelling.next())).toBe("0,0:teh")

		const pending = spelling.change("the", true)

		spelling.stop()

		expect(await pending).toBeNull()
		expect(spelling.issue).toBeNull()

		const tile = await firstTile(session, 0)

		expect(tileEntry(tile, 0, 0)?.text).toBe("the")
		expect(tileEntry(tile, 2, 0)?.text).toBe("teh")
	})

	it("checks no words once stopped while the cells were read", async () => {
		const checker = fakeChecker()
		const read = Promise.withResolvers<SpellingCellBatch>()
		const source: SheetSpellingSource = { cells: () => read.promise, change: () => Promise.resolve(null) }
		const spelling = new SheetSpellingCheck(checker, source, {
			...RULES,
			dictionary: DICTIONARY,
			ignored: new SheetSpellingIgnores(),
			origin: { row: 0, col: 0 }
		})
		const pending = spelling.next()

		spelling.stop()
		read.resolve({ cells: Uint32Array.of(0, 0), texts: ["teh"], more: false })

		expect(await pending).toBeNull()
		expect(checker.checks).toBe(0)
	})

	it("checks a text file's cells as typed", async () => {
		const { session } = await openKeys("name,price\nteh,12\n")
		const spelling = check(session)

		expect(where(await spelling.next())).toBe("1,0:teh")
		expect(await spelling.change("the")).toBeNull()
		expect(tileEntry(await firstTile(session, 0), 1, 0)?.text).toBe("the")
	})
})
