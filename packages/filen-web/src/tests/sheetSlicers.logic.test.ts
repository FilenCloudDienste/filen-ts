import { describe, expect, it } from "vitest"
import { periodRange, periodSelected, selectionLabel, timelinePeriods, type SheetSlicerItem } from "@filen/office/core/sheet"
import { slicerSelection } from "@/features/spreadsheet/slicers/slicers.logic"

const ITEMS: SheetSlicerItem[] = ["a", "b", "c", "d"].map(key => ({ key, label: key.toUpperCase(), selected: true, data: true }))

function selecting(selected: readonly string[]): SheetSlicerItem[] {
	return ITEMS.map(item => ({ ...item, selected: selected.includes(item.key) }))
}

const TEXT = {
	month: (month: number) => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month] ?? "",
	quarter: (q: number) => `Q${String(q + 1)}`
}

describe("slicer selection", () => {
	it("selects a clicked item alone, adds or takes one away with a toggle, and spans from the anchor with Shift", () => {
		expect(slicerSelection(ITEMS, "b", { toggle: false, range: false }, null)).toEqual(["b"])
		expect(slicerSelection(ITEMS, "b", { toggle: true, range: false }, null)).toEqual(["a", "c", "d"])
		expect(slicerSelection(selecting(["b"]), "d", { toggle: true, range: false }, "b")).toEqual(["b", "d"])
		expect(slicerSelection(selecting(["b"]), "d", { toggle: false, range: true }, "b")).toEqual(["b", "c", "d"])
		// The last selected item stays; every item selected clears the filter.
		expect(slicerSelection(selecting(["b"]), "b", { toggle: true, range: false }, null)).toEqual(["b"])
		expect(slicerSelection(selecting(["a", "b", "c"]), "d", { toggle: true, range: false }, null)).toBeNull()
	})

	it("names the items clicked when they are all it lists: it may hide others", () => {
		const only = ITEMS.slice(0, 1)

		expect(slicerSelection(only, "a", { toggle: false, range: false }, null)).toEqual(["a"])
		expect(slicerSelection(ITEMS, "d", { toggle: false, range: true }, "a")).toEqual(["a", "b", "c", "d"])
	})

	it("keeps the state of the items it does not list when one is toggled", () => {
		const toggle = { toggle: true, range: false }
		const [a, b, c, d] = selecting(["a", "b", "c"])

		if (a === undefined || b === undefined || c === undefined || d === undefined) throw new Error("no items")

		// Selected ones stay, also when every item was selected.
		expect(slicerSelection([a, b], "b", toggle, null, [c, d])).toEqual(["a", "c"])
		expect(slicerSelection([a, b], "b", toggle, null, [c])).toEqual(["a", "c"])
		// One not selected is not turned on by selecting every item listed.
		expect(slicerSelection([a, { ...b, selected: false }], "b", toggle, null, [d])).toEqual(["a", "b"])
		expect(slicerSelection([a, { ...b, selected: false }], "b", toggle, null, [c])).toBeNull()
		// A click and a span take the listed items alone.
		expect(slicerSelection([a, b], "b", { toggle: false, range: false }, null, [c, d])).toEqual(["b"])
		expect(slicerSelection([a, b], "b", { toggle: false, range: true }, "a", [c, d])).toEqual(["a", "b"])
	})
})

describe("timeline periods", () => {
	// 2020-01-15 to 2020-04-20 (1900 system).
	const bounds = { start: 43845, end: 43941 }

	it("lays out months, quarters and days from the bounds, and labels a selection", () => {
		const months = timelinePeriods(bounds, 2, false)

		expect(months.map(period => [period.start, period.end, period.month])).toEqual([
			[43831, 43861, 0],
			[43862, 43890, 1],
			[43891, 43921, 2],
			[43922, 43951, 3]
		])
		expect(timelinePeriods(bounds, 1, false).map(period => period.quarter)).toEqual([0, 1])
		expect(timelinePeriods({ start: 43845, end: 43847 }, 3, false).map(period => period.day)).toEqual([15, 16, 17])

		const [, february, march] = months

		if (february === undefined || march === undefined) throw new Error("no months")

		const range = periodRange(march, february)

		expect(range).toEqual({ start: 43862, end: 43921 })
		expect(months.map(period => periodSelected(period, range))).toEqual([false, true, true, false])
		expect(selectionLabel(range, 2, false, TEXT)).toBe("Feb - Mar 2020")
		expect(selectionLabel({ start: 43831, end: 44255 }, 1, false, TEXT)).toBe("Q1 2020 - Q1 2021")
	})

	it("counts 1904-system serials from 1904-01-01", () => {
		expect(timelinePeriods({ start: 0, end: 0 }, 3, true)[0]).toMatchObject({ year: 1904, month: 0, day: 1, start: 0 })
	})
})
