import { describe, expect, it } from "vitest"
import { keptLists, listProblem, listText, parseListEntries } from "@/features/spreadsheet/fill/customLists.logic"

describe("custom lists", () => {
	it("reads entries one per line or apart by commas, blank ones left out", () => {
		expect(parseListEntries("North\n East ,South\n\n,West")).toEqual(["North", "East", "South", "West"])
		expect(listText(["a", "b"])).toBe("a\nb")
	})

	it("needs two entries, none too long", () => {
		expect(listProblem(["solo"])).toBe("tooFew")
		expect(listProblem(["a", "x".repeat(81)])).toBe("tooLong")
		expect(listProblem(["a", "b"])).toBeNull()
	})

	it("keeps stored lists trimmed and drops those no longer lists", () => {
		expect(keptLists([[" a ", "b"], ["only"], ["", " "]])).toEqual([["a", "b"]])
	})
})
