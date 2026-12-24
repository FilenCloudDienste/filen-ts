import { MACRO_RUN_LIMITS } from "../../limits"
import { dateSerial, ISO_1900, serialDate, type DateParts } from "../../../sheet/numfmt/date"
import { checkedNumber, convertTo } from "../coerce"
import { raise } from "../errors"
import { type MacroNativeContext, type MacroScalar, type MacroValue, NULL, numberValue } from "../variant"
import type { MacroNative } from "../vm"
import { longArg, native, numberArg, optionalBoolean, required, scalarOf, shortText, textArg } from "./convert"

// Date and time built-ins: Now, Date, Time, Timer, DateSerial, TimeSerial, DateAdd,
// DateDiff, DatePart, DateValue, TimeValue, Year … Second, Weekday, WeekdayName and MonthName, plus the date parts
// Format (strings.ts) shares.
//
// Date text is read through the coerce.ts date grammar: a month name ("March 15, 2020") is error 13 in DateValue and
// every date argument, a documented deviation (convert.ts).
//
// A Date is an OLE serial: days since 1899-12-30 with the time of day as the fraction. Before that day the
// fraction counts forward from the negative day (-1.25 is 1899-12-29 06:00), so date arithmetic goes through a
// linear day count (linearOf / oleOf). The calendar is the proleptic Gregorian one of core/sheet/numfmt/date.ts, with
// en-US names; the clock is the realm's, read at most at MACRO_RUN_LIMITS.timerResolutionMs resolution (a side
// channel otherwise).

// Where the date and time built-ins read the clock. Tests pass fixed ones.
export interface MacroClockOptions {
	// Milliseconds since the Unix epoch; Date.now by default.
	readonly clock?: () => number
	// Minutes to add to UTC for local time at an instant (the negated Date#getTimezoneOffset by default).
	readonly utcOffsetMinutes?: (ms: number) => number
}

const SECONDS_PER_DAY = 86_400
const MS_PER_DAY = 86_400_000
// 1899-12-30 as days since 1970-01-01, negated: the OLE serial of the Unix epoch.
const UNIX_EPOCH_SERIAL = 25_569
// OLE dates span 1 January 100 to 31 December 9999 (coerce.ts).
const DATE_MIN = -657_434
const DATE_END = 2_958_466
// 400 Gregorian years: the calendar repeats, weekdays included.
export const GREGORIAN_CYCLE_DAYS = 146_097

const MONTH_NAMES: readonly string[] = [
	"January",
	"February",
	"March",
	"April",
	"May",
	"June",
	"July",
	"August",
	"September",
	"October",
	"November",
	"December"
]

// Sunday first.
const WEEKDAY_NAMES: readonly string[] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"]

// ---------------------------------------------------------------------------------------------------------------
// Serials

// An OLE serial as a linear count of days (1899-12-29 06:00 is -0.75, where its serial is -1.25).
export function linearOf(serial: number): number {
	if (serial >= 0) {
		return serial
	}

	const day = Math.ceil(serial)

	return day + (day - serial)
}

// A linear day count as an OLE serial.
function oleOf(linear: number): number {
	if (linear >= 0) {
		return linear
	}

	const day = Math.floor(linear)
	const fraction = linear - day

	return fraction === 0 ? day : day - fraction
}

// A serial within the OLE date range.
export function isOleDate(serial: number): boolean {
	return Number.isFinite(serial) && serial >= DATE_MIN && serial < DATE_END
}

// A linear day count as a Date value, or error 5 outside the OLE range.
function dateResult(linear: number): MacroScalar {
	const serial = oleOf(linear)

	return isOleDate(serial) ? { type: "date", value: serial } : raise(5)
}

// Whole seconds of a serial on the linear scale (dates are shown and taken apart to the second).
function secondsOf(serial: number): number {
	return Math.round(linearOf(serial) * SECONDS_PER_DAY)
}

// 0 Sunday to 6 Saturday of a linear day number (0 is Saturday 1899-12-30).
function weekdayIndex(dayNumber: number): number {
	return (((dayNumber + 6) % 7) + 7) % 7
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) {
		return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28
	}

	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

export interface MacroDateParts {
	readonly year: number
	readonly month: number
	readonly day: number
	// 0 Sunday to 6 Saturday.
	readonly weekday: number
	readonly hour: number
	readonly minute: number
	readonly second: number
	// The linear day number (whole days since 1899-12-30).
	readonly dayNumber: number
	readonly dayOfYear: number
}

const civil: DateParts = { year: 0, month: 0, day: 0, weekday: 0 }

// The calendar parts of a serial, rounded to the second.
export function datePartsOf(serial: number): MacroDateParts {
	const total = secondsOf(serial)
	const dayNumber = Math.floor(total / SECONDS_PER_DAY)
	const seconds = total - dayNumber * SECONDS_PER_DAY

	serialDate(dayNumber, ISO_1900, civil)

	return {
		year: civil.year,
		month: civil.month,
		day: civil.day,
		weekday: weekdayIndex(dayNumber),
		hour: Math.floor(seconds / 3600),
		minute: Math.floor((seconds % 3600) / 60),
		second: seconds % 60,
		dayNumber,
		dayOfYear: dayNumber - dateSerial(civil.year, 1, 1, ISO_1900) + 1
	}
}

// The weekday of a day (1-7) counted from firstDay (1 Sunday … 7 Saturday).
export function weekdayFrom(weekday: number, firstDay: number): number {
	return ((weekday - (firstDay - 1) + 7) % 7) + 1
}

// The first day of week 1 of year: vbFirstJan1 (1) the week of 1 January, vbFirstFourDays (2) the first week with at
// least four days of the year, vbFirstFullWeek (3) the first whole week.
function weekOneStart(year: number, firstDay: number, firstWeek: number): number {
	const jan1 = dateSerial(year, 1, 1, ISO_1900)
	const offset = (weekdayIndex(jan1) - (firstDay - 1) + 7) % 7
	const start = jan1 - offset

	if (firstWeek === 1) {
		return start
	}

	if (firstWeek === 2) {
		return 7 - offset >= 4 ? start : start + 7
	}

	return offset === 0 ? start : start + 7
}

// DatePart("ww"): days before week 1 belong to the previous year's last week. Late December belongs to week 1 of the
// next year with vbFirstFourDays only (also on the few Mondays Office counts as 53 by a known bug); with vbFirstJan1 it
// stays in its own year (53), as VBA counts it, and with vbFirstFullWeek no week 1 starts before January.
export function weekOfYear(parts: MacroDateParts, firstDay: number, firstWeek: number): number {
	if (firstWeek === 2 && parts.dayNumber >= weekOneStart(parts.year + 1, firstDay, firstWeek)) {
		return 1
	}

	let start = weekOneStart(parts.year, firstDay, firstWeek)

	if (parts.dayNumber < start) {
		start = weekOneStart(parts.year - 1, firstDay, firstWeek)
	}

	return Math.floor((parts.dayNumber - start) / 7) + 1
}

// "m/d/yyyy", the en-US short date.
export function shortDateText(parts: MacroDateParts): string {
	return `${parts.month}/${parts.day}/${parts.year}`
}

// "Wednesday, January 1, 2020", the en-US long date.
export function longDateText(parts: MacroDateParts): string {
	return `${WEEKDAY_NAMES[parts.weekday] ?? ""}, ${MONTH_NAMES[parts.month - 1] ?? ""} ${parts.day}, ${parts.year}`
}

// "3:04:05 PM", the en-US long time.
export function longTimeText(parts: MacroDateParts): string {
	const hour = parts.hour % 12 === 0 ? 12 : parts.hour % 12

	return `${hour}:${String(parts.minute).padStart(2, "0")}:${String(parts.second).padStart(2, "0")} ${parts.hour < 12 ? "AM" : "PM"}`
}

// ---------------------------------------------------------------------------------------------------------------
// Arguments

// A Date argument as a serial (text read with the module's date grammar, charged by its length; Null is error 94).
export function dateArg(ctx: MacroNativeContext, value: MacroValue): number {
	const scalar = scalarOf(value)

	if (scalar.type === "string") {
		ctx.chargeSteps(scalar.value.length)
	}

	const converted = convertTo(scalar, "date", ctx.scalar)

	return converted.type === "date" ? converted.value : raise(13)
}

// FirstDayOfWeek: vbUseSystemDayOfWeek (0) is Sunday in en-US; 1 Sunday … 7 Saturday.
export function firstDayArg(ctx: MacroNativeContext, value: MacroValue | undefined): number {
	const day = value === undefined ? 1 : longArg(ctx, value)

	if (day === 0) {
		return 1
	}

	return day >= 1 && day <= 7 ? day : raise(5)
}

// FirstWeekOfYear: vbUseSystem (0) is vbFirstJan1 in en-US; 1 … 3.
export function firstWeekArg(ctx: MacroNativeContext, value: MacroValue | undefined): number {
	const week = value === undefined ? 1 : longArg(ctx, value)

	if (week === 0) {
		return 1
	}

	return week >= 1 && week <= 3 ? week : raise(5)
}

const INTEGER_MIN = -32_768
const INTEGER_MAX = 32_767

// An Integer argument (DateSerial, TimeSerial): rounded half to even, Overflow outside the Integer range.
function integerArg(ctx: MacroNativeContext, value: MacroValue): number {
	const n = longArg(ctx, value)

	return n >= INTEGER_MIN && n <= INTEGER_MAX ? n : raise(6)
}

// The intervals of DateAdd, DateDiff and DatePart.
type Interval = "yyyy" | "q" | "m" | "y" | "d" | "w" | "ww" | "h" | "n" | "s"

const INTERVALS: ReadonlyMap<string, Interval> = new Map<string, Interval>(
	(["yyyy", "q", "m", "y", "d", "w", "ww", "h", "n", "s"] as const).map(interval => [interval, interval])
)

function intervalArg(ctx: MacroNativeContext, value: MacroValue): Interval {
	const text = textArg(ctx, value)

	// The longest interval has four characters: longer text is not lower-cased (it may be millions long).
	return (text.length <= 4 ? INTERVALS.get(text.toLowerCase()) : undefined) ?? raise(5)
}

// ---------------------------------------------------------------------------------------------------------------
// Clock

interface Clock {
	// The local time as a linear day count, at the clock resolution.
	now(): number
}

function makeClock(options: MacroClockOptions): Clock {
	const read = options.clock ?? Date.now
	const offset = options.utcOffsetMinutes ?? ((ms: number): number => -new Date(ms).getTimezoneOffset())
	const resolution = MACRO_RUN_LIMITS.timerResolutionMs

	return {
		now: () => {
			const ms = read()
			const local = Math.floor((ms + offset(ms) * 60_000) / resolution) * resolution

			return local / MS_PER_DAY + UNIX_EPOCH_SERIAL
		}
	}
}

// Timer: seconds since local midnight as a Single, at the clock resolution.
function timerValue(clock: Clock): number {
	const now = clock.now()
	const ms = Math.round((now - Math.floor(now)) * MS_PER_DAY)

	return ms / 1000
}

// ---------------------------------------------------------------------------------------------------------------
// DateAdd, DateDiff, DatePart

function addMonths(serial: number, months: number): MacroScalar {
	const parts = datePartsOf(serial)
	const total = parts.year * 12 + (parts.month - 1) + months
	const year = Math.floor(total / 12)
	const month = total - year * 12 + 1

	if (year < 100 || year > 9999) {
		return raise(5)
	}

	const day = Math.min(parts.day, daysInMonth(year, month))
	const time = secondsOf(serial) - parts.dayNumber * SECONDS_PER_DAY

	return dateResult(dateSerial(year, month, day, ISO_1900) + time / SECONDS_PER_DAY)
}

function dateAdd(ctx: MacroNativeContext, interval: Interval, amount: number, serial: number): MacroScalar {
	// The number of intervals is truncated to a whole number.
	const n = Math.trunc(amount)

	if (!Number.isFinite(n) || Math.abs(n) > 1e10) {
		return raise(5)
	}

	ctx.chargeSteps(1)

	switch (interval) {
		case "yyyy":
			return addMonths(serial, n * 12)
		case "q":
			return addMonths(serial, n * 3)
		case "m":
			return addMonths(serial, n)
		case "y":
		case "d":
		case "w":
			return dateResult((secondsOf(serial) + n * SECONDS_PER_DAY) / SECONDS_PER_DAY)
		case "ww":
			return dateResult((secondsOf(serial) + n * 7 * SECONDS_PER_DAY) / SECONDS_PER_DAY)
		case "h":
			return dateResult((secondsOf(serial) + n * 3600) / SECONDS_PER_DAY)
		case "n":
			return dateResult((secondsOf(serial) + n * 60) / SECONDS_PER_DAY)
		default:
			return dateResult((secondsOf(serial) + n) / SECONDS_PER_DAY)
	}
}

// DateDiff counts the interval boundaries between the two dates.
function dateDiff(interval: Interval, first: number, second: number, firstDay: number): number {
	const a = datePartsOf(first)
	const b = datePartsOf(second)

	switch (interval) {
		case "yyyy":
			return b.year - a.year
		case "q":
			return b.year * 4 + Math.ceil(b.month / 3) - (a.year * 4 + Math.ceil(a.month / 3))
		case "m":
			return b.year * 12 + b.month - (a.year * 12 + a.month)
		case "y":
		case "d":
			return b.dayNumber - a.dayNumber
		case "w":
			return Math.trunc((b.dayNumber - a.dayNumber) / 7)
		case "ww": {
			const startA = a.dayNumber - (weekdayFrom(a.weekday, firstDay) - 1)
			const startB = b.dayNumber - (weekdayFrom(b.weekday, firstDay) - 1)

			return (startB - startA) / 7
		}
		case "h":
			return Math.floor(secondsOf(second) / 3600) - Math.floor(secondsOf(first) / 3600)
		case "n":
			return Math.floor(secondsOf(second) / 60) - Math.floor(secondsOf(first) / 60)
		default:
			return secondsOf(second) - secondsOf(first)
	}
}

function datePart(interval: Interval, serial: number, firstDay: number, firstWeek: number): number {
	const parts = datePartsOf(serial)

	switch (interval) {
		case "yyyy":
			return parts.year
		case "q":
			return Math.ceil(parts.month / 3)
		case "m":
			return parts.month
		case "y":
			return parts.dayOfYear
		case "d":
			return parts.day
		case "w":
			return weekdayFrom(parts.weekday, firstDay)
		case "ww":
			return weekOfYear(parts, firstDay, firstWeek)
		case "h":
			return parts.hour
		case "n":
			return parts.minute
		default:
			return parts.second
	}
}

// ---------------------------------------------------------------------------------------------------------------
// Built-ins

// A part of a date (Year … Second, Weekday): Null gives Null.
function part(read: (parts: MacroDateParts) => number): MacroNative {
	return native(["date"], (ctx, args) => {
		const value = required(args, 0)

		return value.type === "null" ? NULL : numberValue(read(datePartsOf(dateArg(ctx, value))), "integer")
	})
}

// Setting the system date or time (`Date = …`) is an OS operation: refused.
function clockReader(name: string, read: () => MacroScalar): MacroNative {
	return {
		call: (_ctx, args) => (args.length > 0 ? raise(450) : read()),
		assign: ctx => ctx.refuse("os", name)
	}
}

// The date and time built-ins by lower-case name, over one clock.
export function createMacroDateBuiltins(options: MacroClockOptions = {}): ReadonlyMap<string, MacroNative> {
	const clock = makeClock(options)
	// Now and Time show whole seconds.
	const nowSeconds = (): number => Math.floor(clock.now() * SECONDS_PER_DAY) / SECONDS_PER_DAY

	return new Map<string, MacroNative>([
		["now", clockReader("Now", () => ({ type: "date", value: oleOf(nowSeconds()) }))],
		["date", clockReader("Date", () => ({ type: "date", value: Math.floor(clock.now()) }))],
		["time", clockReader("Time", () => ({ type: "date", value: nowSeconds() - Math.floor(nowSeconds()) }))],
		["timer", clockReader("Timer", () => numberValue(Math.fround(timerValue(clock)), "single"))],
		[
			"dateserial",
			native(["year", "month", "day"], (ctx, args) => {
				let year = integerArg(ctx, required(args, 0))
				const month = integerArg(ctx, required(args, 1))
				const day = integerArg(ctx, required(args, 2))

				// Two-digit years: 0-29 are 2000-2029, 30-99 are 1930-1999.
				if (year >= 0 && year <= 99) {
					year += year < 30 ? 2000 : 1900
				}

				const total = year * 12 + (month - 1)
				const y = Math.floor(total / 12)

				if (y < 100 || y > 9999) {
					return raise(5)
				}

				return dateResult(dateSerial(y, total - y * 12 + 1, 1, ISO_1900) + day - 1)
			})
		],
		[
			"timeserial",
			native(["hour", "minute", "second"], (ctx, args) => {
				const seconds =
					integerArg(ctx, required(args, 0)) * 3600 + integerArg(ctx, required(args, 1)) * 60 + integerArg(ctx, required(args, 2))

				return dateResult(seconds / SECONDS_PER_DAY)
			})
		],
		[
			"dateadd",
			native(["interval", "number", "date"], (ctx, args) => {
				const interval = intervalArg(ctx, required(args, 0))
				const amount = required(args, 1)
				const date = required(args, 2)

				if (amount.type === "null" || date.type === "null") {
					return NULL
				}

				return dateAdd(ctx, interval, numberArg(ctx, amount), dateArg(ctx, date))
			})
		],
		[
			"datediff",
			native(["interval", "date1", "date2", "firstdayofweek", "firstweekofyear"], (ctx, args) => {
				const interval = intervalArg(ctx, required(args, 0))
				const first = required(args, 1)
				const second = required(args, 2)
				const firstDay = firstDayArg(ctx, args[3])

				firstWeekArg(ctx, args[4])

				if (first.type === "null" || second.type === "null") {
					return NULL
				}

				return checkedNumber(dateDiff(interval, dateArg(ctx, first), dateArg(ctx, second), firstDay), "long")
			})
		],
		[
			"datepart",
			native(["interval", "date", "firstdayofweek", "firstweekofyear"], (ctx, args) => {
				const interval = intervalArg(ctx, required(args, 0))
				const date = required(args, 1)
				const firstDay = firstDayArg(ctx, args[2])
				const firstWeek = firstWeekArg(ctx, args[3])

				if (date.type === "null") {
					return NULL
				}

				return numberValue(datePart(interval, dateArg(ctx, date), firstDay, firstWeek), "integer")
			})
		],
		[
			"datevalue",
			native(["date"], (ctx, args) => {
				const value = required(args, 0)

				return value.type === "null" ? NULL : dateResult(Math.floor(linearOf(dateArg(ctx, value))))
			})
		],
		[
			"timevalue",
			native(["time"], (ctx, args) => {
				const value = required(args, 0)

				if (value.type === "null") {
					return NULL
				}

				const linear = linearOf(dateArg(ctx, value))

				return { type: "date", value: linear - Math.floor(linear) }
			})
		],
		["year", part(parts => parts.year)],
		["month", part(parts => parts.month)],
		["day", part(parts => parts.day)],
		["hour", part(parts => parts.hour)],
		["minute", part(parts => parts.minute)],
		["second", part(parts => parts.second)],
		[
			"weekday",
			native(["date", "firstdayofweek"], (ctx, args) => {
				const value = required(args, 0)
				const firstDay = firstDayArg(ctx, args[1])

				return value.type === "null"
					? NULL
					: numberValue(weekdayFrom(datePartsOf(dateArg(ctx, value)).weekday, firstDay), "integer")
			})
		],
		[
			"weekdayname",
			native(["weekday", "abbreviate", "firstdayofweek"], (ctx, args) => {
				const weekday = longArg(ctx, required(args, 0))
				const abbreviate = optionalBoolean(ctx, args[1], false)
				const firstDay = firstDayArg(ctx, args[2])

				if (weekday < 1 || weekday > 7) {
					return raise(5)
				}

				const name = WEEKDAY_NAMES[(weekday - 1 + firstDay - 1) % 7] ?? ""

				return shortText(ctx, abbreviate ? name.slice(0, 3) : name)
			})
		],
		[
			"monthname",
			native(["month", "abbreviate"], (ctx, args) => {
				const month = longArg(ctx, required(args, 0))
				const abbreviate = optionalBoolean(ctx, args[1], false)

				if (month < 1 || month > 12) {
					return raise(5)
				}

				const name = MONTH_NAMES[month - 1] ?? ""

				return shortText(ctx, abbreviate ? name.slice(0, 3) : name)
			})
		]
	])
}

// Timer for Randomize (math.ts): the same clock and resolution.
export function createMacroTimer(options: MacroClockOptions = {}): () => number {
	const clock = makeClock(options)

	return () => timerValue(clock)
}
