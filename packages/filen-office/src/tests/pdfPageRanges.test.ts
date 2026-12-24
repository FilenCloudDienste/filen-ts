import { describe, expect, it } from "vitest"
import {
	formatPageRanges,
	normalizePageRanges,
	pageRangeIndices,
	pageRangesCount,
	pageRangesPages,
	parsePageRanges
} from "../core/pdfedit/pageRanges"

function ranges(text: string, count: number) {
	const result = parsePageRanges(text, count)

	return result.ok ? result.ranges : result.error
}

describe("page ranges", () => {
	it("reads pages, closed and open ranges", () => {
		expect(ranges("1-3, 7, 10-", 12)).toEqual([
			{ first: 1, last: 3 },
			{ first: 7, last: 7 },
			{ first: 10, last: 12 }
		])
		expect(ranges("-2", 5)).toEqual([{ first: 1, last: 2 }])
		expect(ranges(" 4 ", 5)).toEqual([{ first: 4, last: 4 }])
	})

	it("accepts semicolons, en dashes and spaces inside parts", () => {
		expect(ranges("1 – 2; 4 - 5", 5)).toEqual([
			{ first: 1, last: 2 },
			{ first: 4, last: 5 }
		])
	})

	it("reads full-width forms, other digits, dashes, the minus sign and other commas as their ASCII forms", () => {
		const expected = ranges("1-3,5", 9)

		for (const text of [
			"\uff11\uff0d\uff13\uff0c\uff15",
			"1\u20143,5",
			"1\u22123,5",
			"1\u30fc3\u30015",
			"1-3\u060c5",
			"1-3\u061b5",
			"\u0661-\u0663,\u0665",
			"\u06f1-\u06f3,\u06f5",
			"\u0967-\u0969,\u096b",
			"\u09e7-\u09e9,\u09eb",
			"\u0e51-\u0e53,\u0e55",
			"\u1041-\u1043,\u1045",
			"\u1c51-\u1c53,\u1c55",
			"\u{11137}-\u{11139},\u{1113b}",
			"\u{1d7cf}-\u{1d7db},\u{1d7d3}",
			"1\u3000-\u30003\uff0c 5"
		])
			expect(ranges(text, 9)).toEqual(expected)
	})

	it("reports a part as typed", () => {
		expect(ranges("\uff11\uff0d\uff12\uff0d\uff13", 5)).toEqual({ kind: "syntax", part: "\uff11\uff0d\uff12\uff0d\uff13" })
		expect(ranges("1, \uff18", 5)).toEqual({ kind: "outOfRange", part: "\uff18" })
		expect(ranges("\u0661\u0660\u0660\u0660\u0660\u0660\u0660\u0660\u0660\u0660", 5)).toMatchObject({ kind: "syntax" })
	})

	it("sorts and merges overlapping and adjacent ranges", () => {
		expect(ranges("7, 1-3, 2-5, 6", 9)).toEqual([{ first: 1, last: 7 }])
		expect(
			normalizePageRanges([
				{ first: 5, last: 6 },
				{ first: 1, last: 1 }
			])
		).toEqual([
			{ first: 1, last: 1 },
			{ first: 5, last: 6 }
		])
	})

	it("refuses empty, malformed, reversed and out-of-range input", () => {
		expect(ranges(" , ;", 5)).toEqual({ kind: "empty" })
		expect(ranges("1-2-3", 5)).toEqual({ kind: "syntax", part: "1-2-3" })
		expect(ranges("a", 5)).toEqual({ kind: "syntax", part: "a" })
		expect(ranges("-", 5)).toEqual({ kind: "syntax", part: "-" })
		expect(ranges("1.5", 5)).toEqual({ kind: "syntax", part: "1.5" })
		expect(ranges("9999999999", 5)).toEqual({ kind: "syntax", part: "9999999999" })
		expect(ranges("5-3", 5)).toEqual({ kind: "reversed", part: "5-3" })
		expect(ranges("0", 5)).toEqual({ kind: "outOfRange", part: "0" })
		expect(ranges("2-6", 5)).toEqual({ kind: "outOfRange", part: "2-6" })
		expect(ranges("6-", 5)).toEqual({ kind: "outOfRange", part: "6-" })
		expect(ranges("1", 0)).toEqual({ kind: "outOfRange", part: "1" })
	})

	it("counts, lists and formats", () => {
		const parsed = parsePageRanges("10-12, 1-3, 7", 12)

		expect(parsed.ok).toBe(true)

		if (!parsed.ok) return

		expect(pageRangesCount(parsed.ranges)).toBe(7)
		expect([...pageRangesPages(parsed.ranges)]).toEqual([1, 2, 3, 7, 10, 11, 12])
		expect(formatPageRanges(parsed.ranges)).toBe("1-3, 7, 10-12")
	})
})

describe("page range indices", () => {
	it("are 0-based, ascending and distinct, whatever order and overlap the ranges come in", () => {
		expect(
			pageRangeIndices(
				[
					{ first: 5, last: 6 },
					{ first: 1, last: 2 },
					{ first: 2, last: 3 }
				],
				10
			)
		).toEqual([0, 1, 2, 4, 5])
	})

	it("leave out pages past the last, and ranges that are not whole page numbers", () => {
		expect(
			pageRangeIndices(
				[
					{ first: 3, last: Number.MAX_SAFE_INTEGER },
					{ first: 0, last: 1 },
					{ first: 1.5, last: 2 },
					{ first: 2, last: 1 }
				],
				4
			)
		).toEqual([2, 3])
		expect(pageRangeIndices([{ first: 9, last: 12 }], 4)).toEqual([])
	})
})
