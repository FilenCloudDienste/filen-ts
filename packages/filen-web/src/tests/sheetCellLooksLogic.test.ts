import { describe, expect, it } from "vitest"
import { anyOffered, hexColor, listLabel, lookValue, looksOfKind, offeredLooks } from "@/features/spreadsheet/data/cellLooks.logic"

// What the colour and icon menus offer from a column's looks, and how a custom list names its order.

describe("cell looks", () => {
	const looks = { fills: [null, 0xffff00], fonts: [null], icons: [], undecided: false }

	it("offers colours only where the cells show more than one, icons where any shows one", () => {
		expect(offeredLooks(looks)).toEqual({ fills: [null, 0xffff00], fonts: [], icons: [] })
		expect(anyOffered(offeredLooks({ ...looks, fills: [0xffff00] }))).toBe(false)
		expect(anyOffered(offeredLooks({ ...looks, fills: [null], icons: [{ iconSet: "3Arrows", iconId: 0 }] }))).toBe(true)
		expect(anyOffered(offeredLooks(null))).toBe(false)
	})

	it("lists every look of a kind for a sort level, each with a value of its own", () => {
		const fills = looksOfKind(looks, "cellColor")

		expect(fills).toEqual([
			{ kind: "cellColor", color: null },
			{ kind: "cellColor", color: 0xffff00 }
		])
		expect(new Set(fills.map(lookValue)).size).toBe(2)
		expect(lookValue({ kind: "icon", iconSet: "3Arrows", iconId: -1 })).toBe("icon:3Arrows:-1")
	})

	it("names colours and custom lists", () => {
		expect(hexColor(0x00ff)).toBe("#0000ff")
		expect(listLabel(["Low", "High"], false)).toBe("Low, High")
		expect(listLabel(["a", "b", "c", "d", "e"], true)).toBe("e, d, c, b, …")
	})
})
