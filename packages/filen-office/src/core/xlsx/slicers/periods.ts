import type { DateRange, TimelineLevel } from "./parts"

// A timeline's periods (years, quarters, months or days) between its bounds, their labels, and the range a selection
// of them covers. Dates are serials in the workbook's date system; labels take the month and quarter names given.

export interface TimelinePeriod {
	// Serials of its first and last day.
	readonly start: number
	readonly end: number
	// Its year, quarter (0-3), month (0-11) and day.
	readonly year: number
	readonly quarter: number
	readonly month: number
	readonly day: number
}

// The serial of 1970-01-01 in the 1900 and 1904 systems. The 1900 system counts a day 60 (1900-02-29) that never
// was: its serials below 61 are a day earlier than counting back from 1970 gives.
const EPOCH_1900 = 25_569
const EPOCH_1904 = 24_107

function utcOf(serial: number, date1904: boolean): Date {
	const day = Math.floor(serial)
	const days = date1904 ? day - EPOCH_1904 : day < 61 ? day - EPOCH_1900 + 1 : day - EPOCH_1900

	return new Date(days * 86_400_000)
}

function serialOf(date: Date, date1904: boolean): number {
	const days = Math.floor(date.getTime() / 86_400_000)
	const serial = date1904 ? days + EPOCH_1904 : days + EPOCH_1900

	return !date1904 && serial < 61 ? serial - 1 : serial
}

// A period cell's width (px at 100 %) at each level: years, quarters, months, days.
export const TIMELINE_PERIOD_WIDTH: Readonly<Record<TimelineLevel, number>> = { 0: 56, 1: 44, 2: 44, 3: 26 }

// The most periods a timeline lays out: a scale of days over decades is cut there.
export const MAX_TIMELINE_PERIODS = 20_000

// The periods of `level` from the one holding `bounds.start` to the one holding `bounds.end`.
export function timelinePeriods(bounds: DateRange, level: TimelineLevel, date1904: boolean): TimelinePeriod[] {
	const first = utcOf(bounds.start, date1904)
	const last = utcOf(bounds.end, date1904)
	const periods: TimelinePeriod[] = []
	let year = first.getUTCFullYear()
	let month = level === 0 ? 0 : level === 1 ? first.getUTCMonth() - (first.getUTCMonth() % 3) : first.getUTCMonth()
	let day = level === 3 ? first.getUTCDate() : 1

	while (periods.length < MAX_TIMELINE_PERIODS) {
		const from = new Date(Date.UTC(year, month, day))

		if (from.getTime() > last.getTime()) break

		const next =
			level === 0
				? new Date(Date.UTC(year + 1, 0, 1))
				: level === 1
					? new Date(Date.UTC(year, month + 3, 1))
					: level === 2
						? new Date(Date.UTC(year, month + 1, 1))
						: new Date(Date.UTC(year, month, day + 1))
		const start = serialOf(from, date1904)

		periods.push({
			start,
			end: serialOf(next, date1904) - 1,
			year: from.getUTCFullYear(),
			quarter: Math.floor(from.getUTCMonth() / 3),
			month: from.getUTCMonth(),
			day: from.getUTCDate()
		})
		year = next.getUTCFullYear()
		month = next.getUTCMonth()
		day = next.getUTCDate()
	}

	return periods
}

// Whether a period lies within the selected range (wholly or in part).
export function periodSelected(period: TimelinePeriod, selection: DateRange | null): boolean {
	return selection !== null && period.end >= Math.floor(selection.start) && period.start <= Math.floor(selection.end)
}

// The range from one period to another, in either order.
export function periodRange(a: TimelinePeriod, b: TimelinePeriod): DateRange {
	return { start: Math.min(a.start, b.start), end: Math.max(a.end, b.end) }
}

export interface TimelineText {
	readonly month: (month: number) => string
	readonly quarter: (quarter: number) => string
}

// What a period's cell shows: its year, quarter, month or day.
export function periodLabel(period: TimelinePeriod, level: TimelineLevel, text: TimelineText): string {
	switch (level) {
		case 0:
			return String(period.year)
		case 1:
			return text.quarter(period.quarter)
		case 2:
			return text.month(period.month)
		case 3:
			return String(period.day)
	}
}

// The label above a run of periods: the year (months, quarters) or the month and year (days); "" for years.
export function periodGroup(period: TimelinePeriod, level: TimelineLevel, text: TimelineText): string {
	if (level === 0) return ""

	return level === 3 ? `${text.month(period.month)} ${String(period.year)}` : String(period.year)
}

// The selection's label ("Feb - Mar 2020"): its first and last period at the timeline's level.
export function selectionLabel(selection: DateRange, level: TimelineLevel, date1904: boolean, text: TimelineText): string {
	const [first, last] = [selection.start, selection.end].map(
		serial => timelinePeriods({ start: serial, end: serial }, level, date1904)[0]
	)

	if (first === undefined || last === undefined) return ""

	const label = (period: TimelinePeriod): string => {
		switch (level) {
			case 0:
				return String(period.year)
			case 1:
				return `${text.quarter(period.quarter)} ${String(period.year)}`
			case 2:
				return `${text.month(period.month)} ${String(period.year)}`
			case 3:
				return `${String(period.day)} ${text.month(period.month)} ${String(period.year)}`
		}
	}

	if (first.start === last.start) return label(first)

	// One year: it is named once, at the end ("Feb - Mar 2020").
	if (level !== 0 && first.year === last.year) return `${label(first).replace(` ${String(first.year)}`, "")} - ${label(last)}`

	return `${label(first)} - ${label(last)}`
}
