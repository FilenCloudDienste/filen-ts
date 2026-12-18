import type { SheetLocale, SheetRange, SheetRgb } from "../protocol"
import { parseCellInput } from "../input/cellInput"
import { localizedInput, localizeFormula } from "../input/locale"
import { columnName } from "../refs/cellRef"
import { formulaTranslator } from "../refs/formulaRefs"
import { parseSqref } from "../../xlsx/refs/sqref"
import type { XlsxColor, XlsxDxf } from "../../xlsx/model/types"
import { ICON_SETS } from "./layers"
import { textNumber } from "./formula/values"
import type { CfRule, CfType, Cfvo } from "./rules"

// Conditional formatting rules as the formatting dialogs show and edit them (Excel's New Formatting Rule and
// Conditional Formatting Rules Manager): a rule's kind and what it tests, typed in the session's locale and for the
// active cell, and the look a highlighting rule gives.

// What a highlighting rule's cells show: the dxf a rule writes (its font, a solid fill, a thin outline).
export interface SheetCfFormat {
	readonly bold: boolean
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	// The font's colour, the fill and the outline's colour; null for none.
	readonly color: SheetRgb | null
	readonly fill: SheetRgb | null
	readonly border: SheetRgb | null
}

export const CF_CELL_OPERATORS = [
	"between",
	"notBetween",
	"equal",
	"notEqual",
	"greaterThan",
	"lessThan",
	"greaterThanOrEqual",
	"lessThanOrEqual"
] as const

export type SheetCfCellOperator = (typeof CF_CELL_OPERATORS)[number]

export const CF_TEXT_OPERATORS = ["containsText", "notContainsText", "beginsWith", "endsWith"] as const

export type SheetCfTextOperator = (typeof CF_TEXT_OPERATORS)[number]

// §18.18.82 ST_TimePeriod.
export const CF_TIME_PERIODS = [
	"yesterday",
	"today",
	"tomorrow",
	"last7Days",
	"lastWeek",
	"thisWeek",
	"nextWeek",
	"lastMonth",
	"thisMonth",
	"nextMonth"
] as const

export type SheetCfTimePeriod = (typeof CF_TIME_PERIODS)[number]

// The icon sets a 2007 rule names (§18.18.42 ST_IconSetType); the Excel 2010 ones are only read.
export const CF_ICON_SETS = ICON_SETS.slice(0, 17)

export type SheetCfIconSet = (typeof CF_ICON_SETS)[number]

// A threshold of a colour scale, a data bar or an icon set (§18.3.1.11 cfvo): "auto" is a data bar end Excel works
// out (Automatic); `value` is a number or "=" and a formula, typed.
export type SheetCfThresholdKind = "auto" | "min" | "max" | "num" | "percent" | "percentile" | "formula"

export interface SheetCfThreshold {
	readonly kind: SheetCfThresholdKind
	readonly value: string
	// Reached at the value itself (">="), else only above it; an icon set's alone.
	readonly gte: boolean
}

export type SheetCfRuleSpec =
	| {
			readonly kind: "cellIs"
			readonly operator: SheetCfCellOperator
			// Typed: a number, text, or "=" and a formula.
			readonly value1: string
			readonly value2: string
			readonly format: SheetCfFormat
	  }
	| { readonly kind: "text"; readonly operator: SheetCfTextOperator; readonly text: string; readonly format: SheetCfFormat }
	| { readonly kind: "timePeriod"; readonly period: SheetCfTimePeriod; readonly format: SheetCfFormat }
	// Blank cells, or with `not` those that are not.
	| { readonly kind: "blanks"; readonly not: boolean; readonly format: SheetCfFormat }
	| { readonly kind: "errors"; readonly not: boolean; readonly format: SheetCfFormat }
	| { readonly kind: "duplicates"; readonly unique: boolean; readonly format: SheetCfFormat }
	| {
			readonly kind: "top10"
			readonly bottom: boolean
			readonly percent: boolean
			readonly rank: number
			readonly format: SheetCfFormat
	  }
	// Above (or below) the average, `equal` taking it in; `stdDev` standard deviations from it (0: the average).
	| {
			readonly kind: "average"
			readonly above: boolean
			readonly equal: boolean
			readonly stdDev: number
			readonly format: SheetCfFormat
	  }
	| { readonly kind: "expression"; readonly formula: string; readonly format: SheetCfFormat }
	// Two or three points, the lowest first.
	| { readonly kind: "colorScale"; readonly points: readonly { readonly threshold: SheetCfThreshold; readonly color: SheetRgb }[] }
	| {
			readonly kind: "dataBar"
			readonly color: SheetRgb
			readonly gradient: boolean
			readonly min: SheetCfThreshold
			readonly max: SheetCfThreshold
			readonly showValue: boolean
	  }
	// `thresholds`: from the second icon's, one per icon after the first.
	| {
			readonly kind: "iconSet"
			readonly set: SheetCfIconSet
			readonly reverse: boolean
			readonly showValue: boolean
			readonly thresholds: readonly SheetCfThreshold[]
	  }

export type SheetCfRuleKind = SheetCfRuleSpec["kind"]

// A rule of a sheet as the Rules Manager lists it, by priority.
export interface SheetCfRuleEntry {
	// Names the rule to conditionalFormat.manage while the sheet's rules stay as read.
	readonly id: number
	readonly ranges: readonly SheetRange[]
	readonly stopIfTrue: boolean
	// The rule as the dialog edits it; null for one it lists but cannot edit (kept as written).
	readonly rule: SheetCfRuleSpec | null
	// The rule's type as written, null for one this does not read.
	readonly type: CfType | null
	// The look a highlighting rule gives, null for none.
	readonly format: SheetCfFormat | null
}

// A rule as the Rules Manager leaves it, in priority order: an existing one by id (its rule null when unchanged), or
// a new one (id null) with its rule.
export interface SheetCfRuleChange {
	readonly id: number | null
	readonly ranges: readonly SheetRange[]
	readonly stopIfTrue: boolean
	readonly rule: SheetCfRuleSpec | null
}

export const CF_NO_FORMAT: SheetCfFormat = {
	bold: false,
	italic: false,
	underline: false,
	strike: false,
	color: null,
	fill: null,
	border: null
}

type RgbOf = (color: XlsxColor | undefined) => number

function rgbOrNull(rgb: number): SheetRgb | null {
	return rgb < 0 ? null : rgb
}

// A dxf's look as a highlighting rule's format: what it shows of the font, the fill (a solid fill's colour is its
// bgColor in a dxf) and the borders (the first edge drawn).
export function cfFormatOf(dxf: XlsxDxf | null, rgbOf: RgbOf): SheetCfFormat {
	if (dxf === null) return CF_NO_FORMAT

	const font = dxf.font
	const fill = dxf.fill
	let fillRgb: SheetRgb | null = null

	// No pattern in a dxf's fill means solid, as the tiles draw it.
	if (fill?.kind === "gradient") fillRgb = rgbOrNull(rgbOf(fill.stops[0]?.color))
	else if (fill !== undefined)
		fillRgb = rgbOrNull(rgbOf(fill.pattern === "none" || fill.pattern === "solid" ? (fill.bg ?? fill.fg) : fill.fg))

	const edge = [dxf.border?.left, dxf.border?.top, dxf.border?.right, dxf.border?.bottom].find(line => line?.style !== undefined)

	return {
		bold: font?.bold === true,
		italic: font?.italic === true,
		underline: font?.underline !== undefined && font.underline !== "none",
		strike: font?.strike === true,
		color: font?.color === undefined || font.color.auto === true ? null : rgbOrNull(rgbOf(font.color)),
		fill: fillRgb,
		border: edge === undefined ? null : (rgbOrNull(rgbOf(edge.color)) ?? 0)
	}
}

export function sameCfFormat(a: SheetCfFormat, b: SheetCfFormat): boolean {
	return (
		a.bold === b.bold &&
		a.italic === b.italic &&
		a.underline === b.underline &&
		a.strike === b.strike &&
		a.color === b.color &&
		a.fill === b.fill &&
		a.border === b.border
	)
}

// Where a rule's formulas are typed: the active cell, with the cell they are written for (the top-left cell around
// the rule's ranges).
export interface CfTyping {
	readonly locale: SheetLocale | undefined
	readonly anchor: { readonly row: number; readonly col: number }
	readonly at: { readonly row: number; readonly col: number }
}

// A formula written for the anchor, as typed for the active cell ("=" first).
function typedFormula(formula: string, typing: CfTyping): string {
	const { anchor, at } = typing
	const moved =
		anchor.row === at.row && anchor.col === at.col ? formula : formulaTranslator(formula)(at.row - anchor.row, at.col - anchor.col)

	return `=${localizeFormula(moved, typing.locale)}`
}

// Whether `text`, typed as a value a rule compares with, reads back as that text (not trimmed, nor a formula, a
// number, a date, a truth value or apostrophe-prefixed text).
function readsAsText(text: string, locale: SheetLocale | undefined): boolean {
	if (text === "" || text !== text.trim() || text.startsWith("=") || text.startsWith("'")) return false

	const parsed = parseCellInput(text, locale)

	return parsed.type === "value" && typeof parsed.value === "string"
}

// A value a rule compares with, as typed: a number as typed in the locale, a text constant without its quotes
// where it reads back as text ("=" and the constant otherwise), else "=" and the formula.
export function typedCfValue(formula: string | undefined, typing: CfTyping): string {
	if (formula === undefined) return ""

	const text = formula.trim()

	if (textNumber(text) !== null && !/%/u.test(text)) return localizedInput(text, typing.locale)

	if (/^"(?:[^"]|"")*"$/u.test(text)) {
		const unquoted = text.slice(1, -1).replace(/""/gu, '"')

		if (readsAsText(unquoted, typing.locale)) return unquoted
	}

	return typedFormula(text, typing)
}

function thresholdOf(cfvo: Cfvo | undefined, typing: CfTyping): SheetCfThreshold | null {
	if (cfvo === undefined) return null

	const kind: SheetCfThresholdKind = cfvo.type === "autoMin" || cfvo.type === "autoMax" ? "auto" : cfvo.type
	const value =
		kind === "auto" || kind === "min" || kind === "max"
			? ""
			: kind === "formula"
				? typedFormula(cfvo.value ?? "", typing)
				: typedCfValue(cfvo.value ?? "", typing)

	return { kind, value, gte: cfvo.gte }
}

function isOneOf<T extends string>(list: readonly T[], value: string | null): value is T {
	return value !== null && (list as readonly string[]).includes(value)
}

// A rule as the dialog edits it, or null for one it cannot (an unknown operator, an Excel 2010 icon set or custom
// icons, a colour scale of other than two or three points).
export function cfSpecOf(rule: CfRule, rgbOf: RgbOf, typing: CfTyping): SheetCfRuleSpec | null {
	const format = cfFormatOf(rule.dxf, rgbOf)

	switch (rule.type) {
		case "cellIs": {
			const operator = rule.operator ?? ""

			if (!isOneOf(CF_CELL_OPERATORS, operator) || rule.formulas.length === 0) return null

			return {
				kind: "cellIs",
				operator,
				value1: typedCfValue(rule.formulas[0], typing),
				value2: typedCfValue(rule.formulas[1], typing),
				format
			}
		}
		case "containsText":
		case "notContainsText":
		case "beginsWith":
		case "endsWith":
			return rule.text === null ? null : { kind: "text", operator: rule.type, text: rule.text, format }
		case "timePeriod":
			return isOneOf(CF_TIME_PERIODS, rule.timePeriod) ? { kind: "timePeriod", period: rule.timePeriod, format } : null
		case "containsBlanks":
		case "notContainsBlanks":
			return { kind: "blanks", not: rule.type === "notContainsBlanks", format }
		case "containsErrors":
		case "notContainsErrors":
			return { kind: "errors", not: rule.type === "notContainsErrors", format }
		case "uniqueValues":
		case "duplicateValues":
			return { kind: "duplicates", unique: rule.type === "uniqueValues", format }
		case "top10":
			return { kind: "top10", bottom: rule.bottom, percent: rule.percent, rank: rule.rank, format }
		case "aboveAverage":
			return { kind: "average", above: rule.aboveAverage, equal: rule.equalAverage, stdDev: rule.stdDev, format }
		case "expression":
			return rule.formulas[0] === undefined ? null : { kind: "expression", formula: typedFormula(rule.formulas[0], typing), format }
		case "colorScale": {
			const scale = rule.colorScale

			if (scale === null || (scale.cfvos.length !== 2 && scale.cfvos.length !== 3) || scale.colors.length !== scale.cfvos.length)
				return null

			const points: { threshold: SheetCfThreshold; color: SheetRgb }[] = []

			for (let i = 0; i < scale.cfvos.length; i++) {
				const threshold = thresholdOf(scale.cfvos[i], typing)

				if (threshold === null || threshold.kind === "auto") return null

				points.push({ threshold, color: Math.max(0, rgbOf(scale.colors[i])) })
			}

			return { kind: "colorScale", points }
		}
		case "dataBar": {
			const bar = rule.dataBar
			const min = thresholdOf(bar?.min, typing)
			const max = thresholdOf(bar?.max, typing)

			if (bar === null || min === null || max === null) return null

			return { kind: "dataBar", color: Math.max(0, rgbOf(bar.color)), gradient: bar.gradient, min, max, showValue: bar.showValue }
		}
		case "iconSet": {
			const icons = rule.iconSet

			if (icons === null || icons.custom !== null || !isOneOf(CF_ICON_SETS, icons.set)) return null

			const count = Number(icons.set.charAt(0))
			const thresholds: SheetCfThreshold[] = []

			for (let i = 1; i < count; i++) {
				const threshold = thresholdOf(icons.cfvos[i], typing)

				if (threshold === null || threshold.kind === "auto" || threshold.kind === "min" || threshold.kind === "max") return null

				thresholds.push(threshold)
			}

			return { kind: "iconSet", set: icons.set, reverse: icons.reverse, showValue: icons.showValue, thresholds }
		}
	}
}

function absoluteRef(row: number, col: number): string {
	return `$${columnName(col)}$${String(row + 1)}`
}

// A rule's ranges as Excel's Rules Manager shows them: "=$A$1:$B$5,$D$2".
export function cfAppliesTo(ranges: readonly SheetRange[]): string {
	return `=${ranges
		.map(range =>
			range.startRow === range.endRow && range.startCol === range.endCol
				? absoluteRef(range.startRow, range.startCol)
				: `${absoluteRef(range.startRow, range.startCol)}:${absoluteRef(range.endRow, range.endCol)}`
		)
		.join(",")}`
}

// Ranges as typed into Applies to ("=" and "$" optional, separated by commas, semicolons or spaces); null when a part
// does not read or none is given.
export function parseCfAppliesTo(text: string): SheetRange[] | null {
	const plain = text
		.trim()
		.replace(/^=/u, "")
		.replace(/\$/gu, "")
		.split(/[\s,;]+/u)
		.filter(part => part !== "")
		.join(" ")
	const ranges = plain === "" ? null : parseSqref(plain.toUpperCase())

	return ranges === null || ranges.length === 0 ? null : ranges
}
