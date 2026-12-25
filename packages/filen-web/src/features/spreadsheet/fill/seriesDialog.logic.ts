import {
	localizedNumber,
	parseCellInput,
	type SheetCommand,
	type SheetLocale,
	type SheetRange,
	type SeriesRequest
} from "@filen/office/core/sheet"

// The Series dialog's state (Home > Fill > Series in Excel) and the command it sends.

export interface SeriesForm {
	readonly orientation: "rows" | "cols"
	readonly type: SeriesRequest["type"]
	readonly dateUnit: SeriesRequest["dateUnit"]
	readonly step: string
	readonly stop: string
	readonly trend: boolean
}

// Excel's defaults: a series along the selection's longer side, linear, stepping 1, no stop value.
export function seriesDefaults(range: SheetRange): SeriesForm {
	const rows = range.endRow - range.startRow + 1
	const cols = range.endCol - range.startCol + 1

	return { orientation: cols > rows ? "rows" : "cols", type: "linear", dateUnit: "day", step: "1", stop: "", trend: false }
}

// A number as typed in the step field, in the session's locale as every entry is; null when it is not one.
export function seriesStep(text: string, locale: SheetLocale): number | null {
	const value = localizedNumber(text.trim(), locale)?.value

	return value !== undefined && Number.isFinite(value) ? value : null
}

// Whether the stop field holds what the session reads as a number, as an entry in a cell is: a number, a date (one
// without a year in the clock's) or a time; empty is none.
export function seriesStopValid(text: string, locale: SheetLocale): boolean {
	const trimmed = text.trim()

	if (trimmed === "") return true

	const parsed = parseCellInput(trimmed, locale, new Date().getFullYear())

	return parsed.type === "value" && (parsed.value instanceof Date || (typeof parsed.value === "number" && Number.isFinite(parsed.value)))
}

// The trend fits linear and growth series only, as Excel offers it.
export function seriesTrendOffered(form: SeriesForm): boolean {
	return form.type === "linear" || form.type === "growth"
}

// Whether the trend is on for a type that offers it.
export function seriesTrend(form: SeriesForm): boolean {
	return form.trend && seriesTrendOffered(form)
}

// Whether the step field counts: AutoFill and a trend take theirs from the cells.
export function seriesStepUsed(form: SeriesForm): boolean {
	return form.type !== "autoFill" && !seriesTrend(form)
}

// Whether the stop field counts: AutoFill fills the whole selection.
export function seriesStopUsed(form: SeriesForm): boolean {
	return form.type !== "autoFill"
}

export function seriesCommand(form: SeriesForm, sheet: number, range: SheetRange, locale: SheetLocale): SheetCommand | null {
	// A readable step is sent even when the field is off: a line too short for a trend steps by it.
	const step = seriesStep(form.step, locale) ?? (seriesStepUsed(form) ? null : 1)
	const stop = seriesStopUsed(form) ? form.stop.trim() : ""

	if (step === null || !seriesStopValid(stop, locale)) {
		return null
	}

	return {
		type: "fill.series",
		sheet,
		range,
		orientation: form.orientation,
		options: {
			type: form.type,
			dateUnit: form.dateUnit,
			step,
			stop: stop === "" ? null : stop,
			trend: seriesTrend(form)
		}
	}
}
