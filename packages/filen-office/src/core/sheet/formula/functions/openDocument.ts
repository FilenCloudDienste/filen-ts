import { FunctionArgumentType, type ImplementedFunctions } from "hyperformula"
import { dateSerial, ISO_1900, MAX_SERIAL_1900, MAX_SERIAL_1904, serialDate, type DateBase, type DateParts } from "../../numfmt/date"
import {
	DAYS_IN_MONTH_FUNCTION,
	DAYS_IN_YEAR_FUNCTION,
	EASTER_SUNDAY_FUNCTION,
	IS_LEAP_YEAR_FUNCTION,
	MONTHS_FUNCTION,
	ROT13_FUNCTION,
	STYLE_FUNCTION,
	WEEKS_FUNCTION,
	WEEKS_IN_YEAR_FUNCTION,
	YEARS_FUNCTION
} from "../../functions/engineNames"
import { dateBaseOf, numError, SheetFunctionPlugin, valueError, type PluginCall, type PluginState } from "./plugin"

// LibreOffice functions an OpenDocument spreadsheet calls that have no SpreadsheetML counterpart, calculated as
// LibreOffice does (its date add-in and EASTERSUNDAY, ROT13, STYLE). Dates are whole days of the workbook's date
// system; a workbook with the 1899-12-30 null date takes dates before it too.

const NUMBER = { argumentType: FunctionArgumentType.NUMBER }
const ONE_DATE = { parameters: [NUMBER] }
const TWO_DATES = { parameters: [NUMBER, NUMBER, NUMBER] }
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
// The first day of year 1 in the 1899-12-30 system: the earliest date read.
const MIN_SERIAL_ISO = dateSerial(1, 1, 1, ISO_1900)
const A = 65
const LOWER_A = 97

function leapYear(year: number): boolean {
	return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
}

function daysInMonth(year: number, month: number): number {
	return month === 2 && leapYear(year) ? 29 : (MONTH_DAYS[month - 1] ?? 31)
}

// 0 Monday to 6 Sunday of the year's first day.
function januaryFirstWeekday(year: number): number {
	const serial = dateSerial(year, 1, 1, ISO_1900)

	// 1899-12-30 (serial 0) was a Saturday.
	return (((serial + 5) % 7) + 7) % 7
}

// Easter Sunday of a Gregorian year (the anonymous Gregorian computus), as month and day.
function easter(year: number): { month: number; day: number } {
	const n = year % 19
	const century = Math.floor(year / 100)
	const c = year % 100
	const d = Math.floor(century / 4)
	const e = century % 4
	const f = Math.floor((century + 8) / 25)
	const g = Math.floor((century - f + 1) / 3)
	const h = (19 * n + century - d - g + 15) % 30
	const i = Math.floor(c / 4)
	const k = c % 4
	const l = (32 + 2 * e + 2 * i - h - k) % 7
	const m = Math.floor((n + 11 * h + 22 * l) / 451)
	const o = h + l - 7 * m + 114

	return { month: Math.floor(o / 31), day: (o % 31) + 1 }
}

export class OpenDocumentFunctions extends SheetFunctionPlugin {
	static override implementedFunctions: ImplementedFunctions = {
		[EASTER_SUNDAY_FUNCTION]: { method: "easterSunday", parameters: [NUMBER] },
		[DAYS_IN_MONTH_FUNCTION]: { method: "daysInMonth", ...ONE_DATE },
		[DAYS_IN_YEAR_FUNCTION]: { method: "daysInYear", ...ONE_DATE },
		[WEEKS_IN_YEAR_FUNCTION]: { method: "weeksInYear", ...ONE_DATE },
		[IS_LEAP_YEAR_FUNCTION]: { method: "isLeapYear", ...ONE_DATE },
		[WEEKS_FUNCTION]: { method: "weeks", ...TWO_DATES },
		[MONTHS_FUNCTION]: { method: "months", ...TWO_DATES },
		[YEARS_FUNCTION]: { method: "years", ...TWO_DATES },
		[ROT13_FUNCTION]: { method: "rot13", parameters: [{ argumentType: FunctionArgumentType.STRING }] },
		[STYLE_FUNCTION]: {
			method: "style",
			parameters: [
				{ argumentType: FunctionArgumentType.STRING },
				{ argumentType: FunctionArgumentType.NUMBER, optionalArg: true },
				{ argumentType: FunctionArgumentType.STRING, optionalArg: true }
			]
		}
	}

	private readonly parts: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }
	private readonly other: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

	// A date's whole day, null outside the date system.
	private static day(serial: number, base: DateBase): number | null {
		const day = Math.floor(serial)

		if (day > (base === true ? MAX_SERIAL_1904 : MAX_SERIAL_1900)) return null
		if (day < (base === ISO_1900 ? MIN_SERIAL_ISO : 0)) return null

		return day
	}

	// A function of one date's parts.
	private ofDate(ast: PluginCall, state: PluginState, name: string, pick: (parts: DateParts) => number): unknown {
		const base = dateBaseOf(this.config)

		return this.runFunction(ast.args, state, this.metadata(name), (serial: number) => {
			const day = OpenDocumentFunctions.day(serial, base)

			return day === null ? numError() : pick(serialDate(day, base, this.parts))
		})
	}

	// A function of two dates' parts, their whole days and the mode (1, or any other for 0).
	private ofDates(
		ast: PluginCall,
		state: PluginState,
		name: string,
		count: (from: DateParts, to: DateParts, start: number, end: number, mode: number) => number
	): unknown {
		const base = dateBaseOf(this.config)

		return this.runFunction(ast.args, state, this.metadata(name), (first: number, second: number, mode: number) => {
			const start = OpenDocumentFunctions.day(first, base)
			const end = OpenDocumentFunctions.day(second, base)

			if (start === null || end === null) return numError()

			// Days on one count across date systems: the 1904 system's serial 0 is 1462 days after 1899-12-31's.
			const offset = base === true ? 1462 : 0

			return count(
				serialDate(start, base, this.parts),
				serialDate(end, base, this.other),
				start + offset,
				end + offset,
				Math.trunc(mode) === 1 ? 1 : 0
			)
		})
	}

	// EASTERSUNDAY(year): a year below 100 read as 1930-2029, one outside 1583-9956 an error.
	easterSunday(ast: PluginCall, state: PluginState): unknown {
		const base = dateBaseOf(this.config)

		return this.runFunction(ast.args, state, this.metadata(EASTER_SUNDAY_FUNCTION), (value: number) => {
			let year = Math.trunc(value)

			if (year >= 0 && year < 100) year += year < 30 ? 2000 : 1900
			if (year < 1583 || year > 9956) return valueError()

			const { month, day } = easter(year)
			const serial = dateSerial(year, month, day, base)

			return serial < 0 && base !== ISO_1900 ? numError() : serial
		})
	}

	daysInMonth(ast: PluginCall, state: PluginState): unknown {
		return this.ofDate(ast, state, DAYS_IN_MONTH_FUNCTION, parts => daysInMonth(parts.year, parts.month))
	}

	daysInYear(ast: PluginCall, state: PluginState): unknown {
		return this.ofDate(ast, state, DAYS_IN_YEAR_FUNCTION, parts => (leapYear(parts.year) ? 366 : 365))
	}

	// ISO 8601 weeks: 53 in a year starting on a Thursday, or on a Wednesday in a leap year.
	weeksInYear(ast: PluginCall, state: PluginState): unknown {
		return this.ofDate(ast, state, WEEKS_IN_YEAR_FUNCTION, parts => {
			const weekday = januaryFirstWeekday(parts.year)

			return weekday === 3 || (weekday === 2 && leapYear(parts.year)) ? 53 : 52
		})
	}

	isLeapYear(ast: PluginCall, state: PluginState): unknown {
		return this.ofDate(ast, state, IS_LEAP_YEAR_FUNCTION, parts => (leapYear(parts.year) ? 1 : 0))
	}

	// WEEKS(start, end, mode): mode 1 counts the Mondays crossed, any other the whole weeks between (toward zero).
	weeks(ast: PluginCall, state: PluginState): unknown {
		return this.ofDates(ast, state, WEEKS_FUNCTION, (_from, _to, start, end, mode) =>
			// Day 0 of the count (1899-12-30) is a Saturday: day + 5 counts from a Monday.
			mode === 1 ? Math.floor((end + 5) / 7) - Math.floor((start + 5) / 7) : Math.trunc((end - start) / 7)
		)
	}

	// MONTHS(start, end, mode): mode 1 counts the months crossed, any other the whole months between.
	months(ast: PluginCall, state: PluginState): unknown {
		return this.ofDates(ast, state, MONTHS_FUNCTION, (from, to, start, end, mode) => {
			const crossed = (to.year - from.year) * 12 + to.month - from.month

			if (mode === 1 || start === end) return crossed
			if (start < end) return to.day < from.day ? crossed - 1 : crossed

			return to.day > from.day ? crossed + 1 : crossed
		})
	}

	// YEARS(start, end, mode): mode 1 counts the years crossed, any other the whole years between.
	years(ast: PluginCall, state: PluginState): unknown {
		return this.ofDates(ast, state, YEARS_FUNCTION, (from, to, start, end, mode) => {
			const crossed = to.year - from.year

			if (mode === 1 || start === end) return crossed

			const earlier = to.month < from.month || (to.month === from.month && to.day < from.day)
			const later = to.month > from.month || (to.month === from.month && to.day > from.day)

			if (start < end) return earlier ? crossed - 1 : crossed

			return later ? crossed + 1 : crossed
		})
	}

	// ROT13(text): each ASCII letter moved 13 places, everything else kept.
	rot13(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata(ROT13_FUNCTION), (text: string) =>
			text.replace(/[A-Za-z]/g, letter => {
				const code = letter.charCodeAt(0)
				const first = code >= LOWER_A ? LOWER_A : A

				return String.fromCharCode(((code - first + 13) % 26) + first)
			})
		)
	}

	// STYLE(style, [time], [style2]): applies a cell style in LibreOffice, which is no value; it gives 0.
	style(ast: PluginCall, state: PluginState): unknown {
		return this.runFunction(ast.args, state, this.metadata(STYLE_FUNCTION), () => 0)
	}
}
