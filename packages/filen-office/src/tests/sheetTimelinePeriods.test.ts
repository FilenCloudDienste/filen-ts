import { describe, expect, it } from "vitest"
import { selectionLabel, timelinePeriods, type TimelineText } from "../core/xlsx/slicers/periods"

// A timeline's periods over the 1900 date system's first days, which count a 1900-02-29 that never was.

const TEXT: TimelineText = {
	month: month => ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month] ?? "",
	quarter: quarter => `Q${String(quarter + 1)}`
}

describe("timeline periods in early 1900", () => {
	it("starts serial 1 on 1900-01-01 and ends February on the day the system counts as its 29th", () => {
		expect(
			timelinePeriods({ start: 1, end: 70 }, 2, false).map(period => [period.year, period.month, period.start, period.end])
		).toEqual([
			[1900, 0, 1, 31],
			[1900, 1, 32, 60],
			[1900, 2, 61, 91]
		])
		expect(timelinePeriods({ start: 59, end: 59 }, 3, false).map(period => [period.month, period.day])).toEqual([[1, 28]])
		expect(timelinePeriods({ start: 1, end: 1 }, 3, false).map(period => [period.year, period.month, period.day])).toEqual([
			[1900, 0, 1]
		])
		expect(selectionLabel({ start: 1, end: 59 }, 2, false, TEXT)).toBe("Jan - Feb 1900")
	})

	it("counts the 1904 system from 1904-01-01", () => {
		expect(timelinePeriods({ start: 0, end: 0 }, 3, true).map(period => [period.year, period.month, period.day])).toEqual([
			[1904, 0, 1]
		])
	})
})
