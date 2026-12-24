import { describe, expect, it, vi } from "vitest"
import { keptLists, listProblem, listText, mergeLists, parseListEntries } from "@/features/spreadsheet/fill/customLists.logic"

const rows = vi.hoisted(() => new Map<string, unknown>())

vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: async (key: string) => {
		await new Promise(resolve => setTimeout(resolve, 5))

		return rows.get(key) ?? null
	},
	kvSetJson: async (key: string, value: unknown) => {
		await new Promise(resolve => setTimeout(resolve, 5))
		rows.set(key, value)
	}
}))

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

	it("applies an edit by content to lists that changed meanwhile", () => {
		const [a, b, c, x] = [
			["a", "1"],
			["b", "1"],
			["c", "1"],
			["x", "1"]
		]

		// Added, removed and replaced (in place, or added when its list is gone).
		expect(mergeLists([a, x], [a], [a, b])).toEqual([a, x, b])
		expect(mergeLists([x, a, b], [a, b], [b])).toEqual([x, b])
		expect(mergeLists([x, a, b], [a, b], [c, b])).toEqual([x, c, b])
		expect(mergeLists([x, b], [a, b], [c, b])).toEqual([x, b, c])
		// Already there, already gone.
		expect(mergeLists([a, b], [a], [a, b])).toEqual([a, b])
		expect(mergeLists([b], [a, b], [b])).toEqual([b])
	})

	it("takes the edit as it is when nothing changed meanwhile, and what is stored without an edit", () => {
		const edited = [
			["b", "1"],
			["b", "1"]
		]

		expect(mergeLists([["a", "1"]], [["a", "1"]], edited)).toEqual(edited)
		expect(mergeLists([["x", "1"]], [["a", "1"]], [["a", "1"]])).toEqual([["x", "1"]])
	})
})

describe("the stored custom lists", () => {
	it("keeps the lists of two tabs that save at the same time", async () => {
		const tab = async () => {
			vi.resetModules()

			return await import("@/features/spreadsheet/fill/customLists")
		}
		const one = await tab()
		const two = await tab()

		one.saveCustomLists([], [["North", "South"]])
		two.saveCustomLists([], [["Red", "Green"]])

		// The edit shows at once.
		expect(two.useCustomLists.getState().lists).toEqual([["Red", "Green"]])

		await one.loadCustomLists()

		const both = [
			["North", "South"],
			["Red", "Green"]
		]

		expect(rows.get("spreadsheet.customLists.v1")).toEqual(both)
		expect(one.useCustomLists.getState().lists).toEqual(both)
		expect(two.useCustomLists.getState().lists).toEqual(both)
	})
})
