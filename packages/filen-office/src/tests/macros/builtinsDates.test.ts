import { describe, expect, it } from "vitest"
import { allBuiltins, errorOf, first, FIXED_MS, printed, run } from "./builtinsHarness"

function check(cases: readonly (readonly [string, string])[]): void {
	for (const [expression, expected] of cases) {
		expect(first(expression).trim(), expression).toBe(expected)
	}
}

describe("macro built-ins: clock", () => {
	it("reads the local clock at whole seconds, Timer at 10 ms", () => {
		check([
			["Now", "3/15/2020 1:45:30 PM"],
			["Date", "3/15/2020"],
			["Time", "1:45:30 PM"],
			["TypeName(Now)", "Date"],
			["CLng(Timer * 1000)", "49530120"],
			["TypeName(Timer)", "Single"]
		])

		const natives = allBuiltins({ clock: () => FIXED_MS, utcOffsetMinutes: () => 90 })

		expect(first("Now", { natives })).toBe("3/15/2020 3:15:30 PM")
	})

	it("refuses setting the system date or time", () => {
		const result = run("On Error Resume Next\nDate = #1/1/2020#\nDebug.Print Err.Number\nTime = #1:00:00 PM#\nDebug.Print Err.Number")

		expect(result.output).toBe(" 70 \n 70 \n")
		expect(result.refusals).toEqual([
			{ kind: "os", name: "Date", count: 1 },
			{ kind: "os", name: "Time", count: 1 }
		])
	})
})

describe("macro built-ins: dates", () => {
	it("builds dates and times, rolling over like VBA", () => {
		check([
			["DateSerial(2020, 14, 1)", "2/1/2021"],
			["DateSerial(2020, 3, 0)", "2/29/2020"],
			["DateSerial(20, 1, 1)", "1/1/2020"],
			["DateSerial(99, 1, 1)", "1/1/1999"],
			["DateSerial(2020, -1, 1)", "11/1/2019"],
			["TimeSerial(13, 5, 9)", "1:05:09 PM"],
			["TimeSerial(25, 0, 0)", "12/31/1899 1:00:00 AM"],
			["TimeSerial(0, -1, 0)", "12/29/1899 11:59:00 PM"],
			['DateValue("3/15/2020 1:00 PM")', "3/15/2020"],
			['TimeValue("1:30:00 PM")', "1:30:00 PM"],
			["DateValue(#12/29/1899 6:00:00 AM#)", "12/29/1899"],
			["TimeValue(#12/29/1899 6:00:00 AM#)", "6:00:00 AM"]
		])
		expect(errorOf("x = DateSerial(10000, 1, 1)")).toBe(5)
		expect(errorOf("x = DateSerial(40000, 1, 1)")).toBe(6)
		expect(errorOf('x = DateValue("not a date")')).toBe(13)
	})

	it("adds and differences intervals", () => {
		check([
			['DateAdd("m", 1, #1/31/2020#)', "2/29/2020"],
			['DateAdd("yyyy", 1, #2/29/2020#)', "2/28/2021"],
			['DateAdd("q", -1, #5/31/2020#)', "2/29/2020"],
			['DateAdd("d", -1, #1/1/2020#)', "12/31/2019"],
			['DateAdd("ww", 2, #1/1/2020#)', "1/15/2020"],
			['DateAdd("h", 25, #1/1/2020#)', "1/2/2020 1:00:00 AM"],
			['DateAdd("n", 90, #1/1/2020#)', "1/1/2020 1:30:00 AM"],
			['DateAdd("s", -1, #1/1/2020#)', "12/31/2019 11:59:59 PM"],
			['DateAdd("d", 1.9, #1/1/2020#)', "1/2/2020"],
			['DateAdd("d", 1, #12/29/1899 6:00:00 AM#)', "6:00:00 AM"],
			['DateAdd("d", 1, Null)', "Null"],
			['DateDiff("d", #1/1/2020#, #3/1/2020#)', "60"],
			['DateDiff("d", #1/1/2020 11:00:00 PM#, #1/2/2020 1:00:00 AM#)', "1"],
			['DateDiff("m", #1/31/2020#, #2/1/2020#)', "1"],
			['DateDiff("yyyy", #12/31/2019#, #1/1/2020#)', "1"],
			['DateDiff("q", #3/31/2020#, #4/1/2020#)', "1"],
			['DateDiff("w", #1/1/2020#, #1/15/2020#)', "2"],
			['DateDiff("ww", #3/14/2020#, #3/15/2020#)', "1"],
			['DateDiff("ww", #3/15/2020#, #3/21/2020#)', "0"],
			['DateDiff("ww", #3/14/2020#, #3/15/2020#, 2)', "0"],
			['DateDiff("h", #1/1/2020 10:59:00 AM#, #1/1/2020 11:00:00 AM#)', "1"],
			['DateDiff("n", #1/1/2020#, #1/2/2020#)', "1440"],
			['DateDiff("s", #1/2/2020#, #1/1/2020#)', "-86400"],
			['DateDiff("d", #12/29/1899 6:00:00 AM#, #12/30/1899#)', "1"]
		])
		expect(errorOf('x = DateAdd("x", 1, Now)')).toBe(5)
		expect(errorOf('x = DateAdd("yyyy", 9000, Now)')).toBe(5)
		expect(errorOf('x = DateDiff("d", Now, Now, 8)')).toBe(5)
		expect(errorOf('x = DateDiff("d", Now, Now, 1, 4)')).toBe(5)
		expect(errorOf('x = DateAdd(String(1000000, "d"), 1, Now)')).toBe(5)
	})

	it("counts late December in week 1 of the next year with vbFirstFourDays", () => {
		for (const [date, week] of [
			["12/28/2003", "52"],
			["12/29/2003", "1"],
			["12/30/2003", "1"],
			["12/31/2003", "1"],
			["12/29/2024", "52"],
			["12/30/2024", "1"],
			["12/31/2020", "53"]
		] as const) {
			check([
				[`DatePart("ww", #${date}#, 2, 2)`, week],
				[`Format(#${date}#, "ww", 2, 2)`, week]
			])
		}
	})

	it("takes dates apart", () => {
		check([
			['DatePart("q", #8/1/2020#)', "3"],
			['DatePart("y", #12/31/2020#)', "366"],
			['DatePart("w", #3/15/2020#)', "1"],
			['DatePart("w", #3/15/2020#, 2)', "7"],
			['DatePart("ww", #3/15/2020#)', "12"],
			['DatePart("ww", #1/1/2021#, 2, 2)', "53"],
			['DatePart("ww", #1/4/2021#, 2, 2)', "1"],
			['DatePart("ww", #1/1/2021#, 1, 3)', "52"],
			['DatePart("ww", #12/31/2020#)', "53"],
			['DatePart("ww", #12/31/2020#, 2, 1)', "53"],
			['DatePart("h", #3/15/2020 1:05:09 PM#)', "13"],
			['TypeName(DatePart("d", Now))', "Integer"],
			["Year(#3/15/2020 1:05:09 PM#)", "2020"],
			["Month(#3/15/2020 1:05:09 PM#)", "3"],
			["Day(#3/15/2020 1:05:09 PM#)", "15"],
			["Hour(#3/15/2020 1:05:09 PM#)", "13"],
			["Minute(#3/15/2020 1:05:09 PM#)", "5"],
			["Second(#3/15/2020 1:05:09 PM#)", "9"],
			['Year("2020-03-15")', "2020"],
			["Year(#1/1/1800#)", "1800"],
			["Day(#12/29/1899 6:00:00 AM#)", "29"],
			["Hour(#12/29/1899 6:00:00 AM#)", "6"],
			["Year(Null)", "Null"],
			["Weekday(#3/15/2020#)", "1"],
			["Weekday(#3/15/2020#, 2)", "7"],
			["Weekday(#1/1/1800#)", "4"],
			["WeekdayName(1)", "Sunday"],
			["WeekdayName(1, True, 2)", "Mon"],
			["MonthName(12)", "December"],
			["MonthName(12, True)", "Dec"]
		])
		expect(errorOf("x = WeekdayName(8)")).toBe(5)
		expect(errorOf("x = MonthName(0)")).toBe(5)
		expect(errorOf('x = Year("abc")')).toBe(13)
		expect(printed("Debug.Print Year(DateSerial(2020, 1, 1) - 1)")).toEqual([" 2019 "])
	})
})
