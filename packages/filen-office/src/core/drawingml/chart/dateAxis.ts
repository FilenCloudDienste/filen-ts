import { MAX_SERIAL_1900, MAX_SERIAL_1904, dateSerial, serialDate, type DateParts } from "../../sheet/numfmt/date"
import { estimateHeight, estimateWidth } from "./builder"
import { formatNumber } from "./format"
import type { Axis, TimeUnit } from "./model"

// Date axes (c:dateAx, §21.2.2.39): points sit by their date, one slot per base time unit (c:baseTimeUnit) from the
// earliest date (or c:min) to the latest (or c:max), so dates the data skips leave gaps. Labels and ticks step by
// c:majorUnit in c:majorTimeUnit from the first slot.

export interface DateScale {
	readonly base: TimeUnit
	// The base unit's index (days: serial day; months: year * 12 + month - 1; years: year) of slot 0.
	readonly origin: number
	readonly date1904: boolean
}

export interface DateAxisLayout {
	readonly scale: DateScale
	// Slots along the axis.
	readonly count: number
	// Slot of each label (and major tick), and the labels.
	readonly ticks: number[]
	readonly labels: string[]
}

// Labels (and major ticks) one date axis draws at most, whatever c:majorUnit says.
const MAX_DATE_LABELS = 1000

const parts: DateParts = { year: 0, month: 1, day: 1, weekday: 0 }

function maxSerial(date1904: boolean): number {
	return date1904 ? MAX_SERIAL_1904 : MAX_SERIAL_1900
}

// Whether `serial` is a date the axis can place (Excel's date range, §18.17.4.1).
function validSerial(serial: number, date1904: boolean): boolean {
	return Number.isFinite(serial) && serial >= 0 && serial < maxSerial(date1904) + 1
}

function unitIndex(serial: number, unit: TimeUnit, date1904: boolean): number {
	const day = Math.floor(serial)

	if (unit === "days") return day

	serialDate(day, date1904, parts)

	return unit === "months" ? parts.year * 12 + parts.month - 1 : parts.year
}

function daysInMonth(year: number, month: number): number {
	if (month === 2) return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0 ? 29 : 28

	return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31
}

const UNIT_RANK: Readonly<Record<TimeUnit, number>> = { days: 0, months: 1, years: 2 }

// The base unit Office picks when c:baseTimeUnit is absent: days when the dates fall on different days of the month
// (month ends counting as one day), else months, else years when they also share the month.
function automaticBase(dates: readonly number[], date1904: boolean): TimeUnit {
	let first = -1
	let day = 0
	let month = 0
	let sameDay = true
	let monthEnds = true
	let sameMonth = true

	for (const serial of dates) {
		const whole = Math.floor(serial)

		serialDate(whole, date1904, parts)

		if (first < 0) {
			first = whole
			day = parts.day
			month = parts.month
		}

		sameDay &&= parts.day === day
		monthEnds &&= parts.day === daysInMonth(parts.year, parts.month)
		sameMonth &&= parts.month === month
	}

	if (dates.every(serial => Math.floor(serial) === first) || (!sameDay && !monthEnds)) return "days"

	return sameMonth ? "years" : "months"
}

// The serial of the date `steps` units of `unit` after `start` (the day kept, clamped to the month's length).
function advance(start: number, steps: number, unit: TimeUnit, date1904: boolean): number {
	if (unit === "days") return start + steps

	serialDate(start, date1904, parts)

	const day = Math.max(1, parts.day)
	const months = parts.year * 12 + parts.month - 1 + (unit === "months" ? steps : steps * 12)
	const year = Math.floor(months / 12)
	const month = (months % 12) + 1

	return dateSerial(year, month, Math.min(day, daysInMonth(year, month)), date1904)
}

// Steps tried in order for an automatic major unit, finest first.
const AUTO_STEPS: readonly (readonly [TimeUnit, number])[] = [
	["days", 1],
	["days", 2],
	["days", 7],
	["days", 14],
	["months", 1],
	["months", 2],
	["months", 3],
	["months", 6],
	["years", 1],
	["years", 2],
	["years", 5],
	["years", 10],
	["years", 20],
	["years", 50],
	["years", 100],
	["years", 200],
	["years", 500],
	["years", 1000]
]

// Units of `unit` between two serials, at least.
function span(from: number, to: number, unit: TimeUnit, date1904: boolean): number {
	return unitIndex(to, unit, date1904) - unitIndex(from, unit, date1904)
}

// The slot of a date on the axis (a whole slot: a date sits in its unit's); NaN when it is no date.
export function dateSlot(scale: DateScale, serial: number): number {
	return validSerial(serial, scale.date1904) ? unitIndex(serial, scale.base, scale.date1904) - scale.origin : Number.NaN
}

// Lays out a date axis over `dates` (the serials of every point it places), `length` px long (estimated), its labels
// formatted with `format` at `size` pt. Undefined when no point holds a date.
export function dateAxisLayout(
	axis: Axis,
	dates: readonly number[],
	date1904: boolean,
	format: string,
	length: number,
	size: number,
	horizontal: boolean
): DateAxisLayout | undefined {
	let low = Infinity
	let high = -Infinity
	const valid: number[] = []

	for (const serial of dates) {
		if (!validSerial(serial, date1904)) continue

		valid.push(serial)
		low = Math.min(low, serial)
		high = Math.max(high, serial)
	}

	if (valid.length === 0) return undefined

	if (axis.min !== undefined && validSerial(axis.min, date1904)) low = axis.min
	if (axis.max !== undefined && validSerial(axis.max, date1904)) high = axis.max
	if (high < low) high = low

	low = Math.floor(low)

	const base = axis.baseTimeUnit ?? automaticBase(valid, date1904)
	const scale: DateScale = { base, origin: unitIndex(low, base, date1904), date1904 }
	const last = unitIndex(high, base, date1904) - scale.origin
	let unit: TimeUnit
	let step: number

	if (axis.major !== undefined && axis.major >= 1) {
		unit = axis.majorTimeUnit ?? base
		step = Math.round(axis.major)

		if (UNIT_RANK[unit] < UNIT_RANK[base]) unit = base
	} else {
		const sample = formatNumber(low, format, date1904)
		const room = horizontal ? estimateWidth(sample, size) + 8 : estimateHeight(size) * 1.5
		const fit = Math.max(1, Math.floor(length / Math.max(1, room)))
		const candidates = AUTO_STEPS.filter(([candidate]) => UNIT_RANK[candidate] >= UNIT_RANK[base])
		const chosen = candidates.find(([candidate, units]) => span(low, high, candidate, date1904) / units + 1 <= fit) ?? candidates.at(-1)

		unit = chosen?.[0] ?? base
		step = chosen?.[1] ?? 1
	}

	// Bounded however fine the major unit: the step widens until the labels are few enough.
	step *= Math.max(1, Math.ceil((span(low, high, unit, date1904) / step + 1) / MAX_DATE_LABELS))

	const ticks: number[] = []
	const labels: string[] = []
	const limit = maxSerial(date1904)

	for (let index = 0; ticks.length < MAX_DATE_LABELS; index++) {
		const serial = advance(low, index * step, unit, date1904)

		if (!(serial <= limit)) break

		const slot = unitIndex(serial, base, date1904) - scale.origin

		if (slot > last) break

		ticks.push(slot)
		labels.push(formatNumber(serial, format, date1904))
	}

	return { scale, count: last + 1, ticks, labels }
}

// The slot of each point of `dates` (NaN where it is no date or falls outside the axis's `count` slots).
export function dateSlots(scale: DateScale, dates: Float64Array, count: number): Float64Array {
	const out = new Float64Array(dates.length)

	for (let k = 0; k < dates.length; k++) {
		const slot = dateSlot(scale, dates[k] ?? Number.NaN)

		out[k] = slot >= 0 && slot < count ? slot : Number.NaN
	}

	return out
}
