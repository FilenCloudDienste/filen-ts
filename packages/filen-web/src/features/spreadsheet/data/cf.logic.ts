import {
	CF_NO_FORMAT,
	type SheetCfCellOperator,
	type SheetCfFormat,
	type SheetCfIconSet,
	type SheetCfRuleEntry,
	type SheetCfRuleSpec,
	type SheetCfTextOperator,
	type SheetCfThreshold,
	type SheetCfThresholdKind,
	type SheetCfTimePeriod,
	type SheetFileKind,
	type SheetRange,
	type SheetRefusalReason,
	type SheetRgb
} from "@filen/office/core/sheet"
import type { PreviewKey } from "@/lib/i18n"

// What the conditional formatting menu, its quick rule dialogs, the rule editor and the rules manager offer and
// show, as Excel's: the highlight styles, the bar, scale and icon presets, the rules each quick item makes and a
// rule's description.

export const CF_STYLES: readonly { readonly key: PreviewKey; readonly format: SheetCfFormat }[] = [
	{ key: "previewSheetCfStyleLightRed", format: { ...CF_NO_FORMAT, color: 0x9c0006, fill: 0xffc7ce } },
	{ key: "previewSheetCfStyleYellow", format: { ...CF_NO_FORMAT, color: 0x9c5700, fill: 0xffeb9c } },
	{ key: "previewSheetCfStyleGreen", format: { ...CF_NO_FORMAT, color: 0x006100, fill: 0xc6efce } },
	{ key: "previewSheetCfStyleLightRedFill", format: { ...CF_NO_FORMAT, fill: 0xffc7ce } },
	{ key: "previewSheetCfStyleRedText", format: { ...CF_NO_FORMAT, color: 0x9c0006 } },
	{ key: "previewSheetCfStyleRedBorder", format: { ...CF_NO_FORMAT, border: 0xc00000 } }
]

export type CfQuick =
	| "greaterThan"
	| "lessThan"
	| "between"
	| "equal"
	| "text"
	| "date"
	| "duplicates"
	| "top"
	| "topPercent"
	| "bottom"
	| "bottomPercent"
	| "above"
	| "below"

export const CF_HIGHLIGHT_ITEMS: readonly { readonly quick: CfQuick; readonly key: PreviewKey }[] = [
	{ quick: "greaterThan", key: "previewSheetCfQuickGreater" },
	{ quick: "lessThan", key: "previewSheetCfQuickLess" },
	{ quick: "between", key: "previewSheetCfQuickBetween" },
	{ quick: "equal", key: "previewSheetCfQuickEqual" },
	{ quick: "text", key: "previewSheetCfQuickText" },
	{ quick: "date", key: "previewSheetCfQuickDate" },
	{ quick: "duplicates", key: "previewSheetCfQuickDuplicates" }
]

export const CF_TOP_ITEMS: readonly { readonly quick: CfQuick; readonly key: PreviewKey }[] = [
	{ quick: "top", key: "previewSheetCfQuickTop" },
	{ quick: "topPercent", key: "previewSheetCfQuickTopPercent" },
	{ quick: "bottom", key: "previewSheetCfQuickBottom" },
	{ quick: "bottomPercent", key: "previewSheetCfQuickBottomPercent" },
	{ quick: "above", key: "previewSheetCfQuickAbove" },
	{ quick: "below", key: "previewSheetCfQuickBelow" }
]

// The quick dialog's prompt for each item.
export const CF_QUICK_PROMPTS: Readonly<Record<CfQuick, PreviewKey>> = {
	greaterThan: "previewSheetCfPromptGreater",
	lessThan: "previewSheetCfPromptLess",
	between: "previewSheetCfPromptBetween",
	equal: "previewSheetCfPromptEqual",
	text: "previewSheetCfPromptText",
	date: "previewSheetCfPromptDate",
	duplicates: "previewSheetCfPromptDuplicates",
	top: "previewSheetCfPromptTop",
	topPercent: "previewSheetCfPromptTop",
	bottom: "previewSheetCfPromptBottom",
	bottomPercent: "previewSheetCfPromptBottom",
	above: "previewSheetCfPromptAbove",
	below: "previewSheetCfPromptBelow"
}

export const CF_QUICK_TITLES: Readonly<Record<CfQuick, PreviewKey>> = Object.fromEntries(
	[...CF_HIGHLIGHT_ITEMS, ...CF_TOP_ITEMS].map(item => [item.quick, item.key])
) as Record<CfQuick, PreviewKey>

// What a quick dialog holds while open.
export interface CfQuickState {
	readonly value1: string
	readonly value2: string
	readonly period: SheetCfTimePeriod
	readonly unique: boolean
	readonly rank: string
	// An index into CF_STYLES.
	readonly style: number
}

export function quickStart(quick: CfQuick): CfQuickState {
	return {
		value1: "",
		value2: "",
		period: "yesterday",
		unique: false,
		rank: quick === "top" || quick === "bottom" || quick === "topPercent" || quick === "bottomPercent" ? "10" : "",
		style: 0
	}
}

// The fields a quick item shows.
export function quickFields(quick: CfQuick): "values" | "value" | "text" | "period" | "duplicates" | "rank" | "none" {
	switch (quick) {
		case "between":
			return "values"
		case "greaterThan":
		case "lessThan":
		case "equal":
			return "value"
		case "text":
			return "text"
		case "date":
			return "period"
		case "duplicates":
			return "duplicates"
		case "above":
		case "below":
			return "none"
		default:
			return "rank"
	}
}

// The rank as typed, null when it is no positive whole number.
function rankOf(state: CfQuickState): number | null {
	const rank = Number(state.rank)

	return Number.isInteger(rank) && rank > 0 ? rank : null
}

// The rule a quick dialog is making, with what is typed so far (rank 10 without one): what the rule editor starts from.
export function quickDraft(quick: CfQuick, state: CfQuickState, format: SheetCfFormat): SheetCfRuleSpec {
	switch (quick) {
		case "greaterThan":
		case "lessThan":
		case "equal":
			return { kind: "cellIs", operator: quick, value1: state.value1, value2: "", format }
		case "between":
			return { kind: "cellIs", operator: "between", value1: state.value1, value2: state.value2, format }
		case "text":
			return { kind: "text", operator: "containsText", text: state.value1, format }
		case "date":
			return { kind: "timePeriod", period: state.period, format }
		case "duplicates":
			return { kind: "duplicates", unique: state.unique, format }
		case "above":
		case "below":
			return { kind: "average", above: quick === "above", equal: false, stdDev: 0, format }
		default:
			return {
				kind: "top10",
				bottom: quick === "bottom" || quick === "bottomPercent",
				percent: quick === "topPercent" || quick === "bottomPercent",
				rank: rankOf(state) ?? 10,
				format
			}
	}
}

// The rule a quick dialog makes, null while something it needs is missing (the draft's own rank stands for none typed).
export function quickRule(quick: CfQuick, state: CfQuickState, format: SheetCfFormat): SheetCfRuleSpec | null {
	if (quickFields(quick) === "rank" && rankOf(state) === null) return null

	const draft = quickDraft(quick, state, format)

	return ruleComplete(draft) ? draft : null
}

export const CF_PERIODS: readonly { readonly value: SheetCfTimePeriod; readonly key: PreviewKey }[] = [
	{ value: "yesterday", key: "previewSheetCfPeriodYesterday" },
	{ value: "today", key: "previewSheetCfPeriodToday" },
	{ value: "tomorrow", key: "previewSheetCfPeriodTomorrow" },
	{ value: "last7Days", key: "previewSheetCfPeriodLast7Days" },
	{ value: "lastWeek", key: "previewSheetCfPeriodLastWeek" },
	{ value: "thisWeek", key: "previewSheetCfPeriodThisWeek" },
	{ value: "nextWeek", key: "previewSheetCfPeriodNextWeek" },
	{ value: "lastMonth", key: "previewSheetCfPeriodLastMonth" },
	{ value: "thisMonth", key: "previewSheetCfPeriodThisMonth" },
	{ value: "nextMonth", key: "previewSheetCfPeriodNextMonth" }
]

export const CF_CELL_OPERATOR_KEYS: readonly { readonly value: SheetCfCellOperator; readonly key: PreviewKey }[] = [
	{ value: "between", key: "previewSheetCfOpBetween" },
	{ value: "notBetween", key: "previewSheetCfOpNotBetween" },
	{ value: "equal", key: "previewSheetCfOpEqual" },
	{ value: "notEqual", key: "previewSheetCfOpNotEqual" },
	{ value: "greaterThan", key: "previewSheetCfOpGreater" },
	{ value: "lessThan", key: "previewSheetCfOpLess" },
	{ value: "greaterThanOrEqual", key: "previewSheetCfOpGreaterOrEqual" },
	{ value: "lessThanOrEqual", key: "previewSheetCfOpLessOrEqual" }
]

export const CF_TEXT_OPERATOR_KEYS: readonly { readonly value: SheetCfTextOperator; readonly key: PreviewKey }[] = [
	{ value: "containsText", key: "previewSheetCfOpContains" },
	{ value: "notContainsText", key: "previewSheetCfOpNotContains" },
	{ value: "beginsWith", key: "previewSheetCfOpBeginsWith" },
	{ value: "endsWith", key: "previewSheetCfOpEndsWith" }
]

// Excel's data bar colours.
export const CF_BAR_COLORS: readonly { readonly rgb: SheetRgb; readonly key: PreviewKey }[] = [
	{ rgb: 0x638ec6, key: "previewSheetCfColorBlue" },
	{ rgb: 0x63c384, key: "previewSheetCfColorGreen" },
	{ rgb: 0xff555a, key: "previewSheetCfColorRed" },
	{ rgb: 0xffb628, key: "previewSheetCfColorOrange" },
	{ rgb: 0x008aef, key: "previewSheetCfColorLightBlue" },
	{ rgb: 0xd6007b, key: "previewSheetCfColorPurple" }
]

const AUTO: SheetCfThreshold = { kind: "auto", value: "", gte: true }

export function dataBarPreset(rgb: SheetRgb, gradient: boolean): SheetCfRuleSpec {
	return { kind: "dataBar", color: rgb, gradient, min: AUTO, max: AUTO, showValue: true }
}

// Excel's colour scales, their colours from the highest value's (as their names read).
export const CF_SCALES: readonly { readonly key: PreviewKey; readonly colors: readonly SheetRgb[] }[] = [
	{ key: "previewSheetCfScaleGreenYellowRed", colors: [0x63be7b, 0xffeb84, 0xf8696b] },
	{ key: "previewSheetCfScaleRedYellowGreen", colors: [0xf8696b, 0xffeb84, 0x63be7b] },
	{ key: "previewSheetCfScaleGreenWhiteRed", colors: [0x63be7b, 0xfcfcff, 0xf8696b] },
	{ key: "previewSheetCfScaleRedWhiteGreen", colors: [0xf8696b, 0xfcfcff, 0x63be7b] },
	{ key: "previewSheetCfScaleBlueWhiteRed", colors: [0x5a8ac6, 0xfcfcff, 0xf8696b] },
	{ key: "previewSheetCfScaleRedWhiteBlue", colors: [0xf8696b, 0xfcfcff, 0x5a8ac6] },
	{ key: "previewSheetCfScaleWhiteRed", colors: [0xfcfcff, 0xf8696b] },
	{ key: "previewSheetCfScaleRedWhite", colors: [0xf8696b, 0xfcfcff] },
	{ key: "previewSheetCfScaleGreenWhite", colors: [0x63be7b, 0xfcfcff] },
	{ key: "previewSheetCfScaleWhiteGreen", colors: [0xfcfcff, 0x63be7b] },
	{ key: "previewSheetCfScaleGreenYellow", colors: [0x63be7b, 0xffef9c] },
	{ key: "previewSheetCfScaleYellowGreen", colors: [0xffef9c, 0x63be7b] }
]

// A scale's rule: lowest, the 50th percentile for a middle colour, highest.
export function scalePreset(colors: readonly SheetRgb[]): SheetCfRuleSpec {
	const low = [...colors].reverse()
	const middle: SheetCfThreshold = { kind: "percentile", value: "50", gte: true }

	return {
		kind: "colorScale",
		points: low.map((color, i) => ({
			threshold:
				i === 0 ? { kind: "min", value: "", gte: true } : i === low.length - 1 ? { kind: "max", value: "", gte: true } : middle,
			color
		}))
	}
}

export const CF_ICON_GROUPS: readonly {
	readonly key: PreviewKey
	readonly sets: readonly { readonly set: SheetCfIconSet; readonly key: PreviewKey }[]
}[] = [
	{
		key: "previewSheetCfIconsDirectional",
		sets: [
			{ set: "3Arrows", key: "previewSheetCfIcon3Arrows" },
			{ set: "3ArrowsGray", key: "previewSheetCfIcon3ArrowsGray" },
			{ set: "4Arrows", key: "previewSheetCfIcon4Arrows" },
			{ set: "4ArrowsGray", key: "previewSheetCfIcon4ArrowsGray" },
			{ set: "5Arrows", key: "previewSheetCfIcon5Arrows" },
			{ set: "5ArrowsGray", key: "previewSheetCfIcon5ArrowsGray" }
		]
	},
	{
		key: "previewSheetCfIconsShapes",
		sets: [
			{ set: "3TrafficLights1", key: "previewSheetCfIcon3TrafficLights1" },
			{ set: "3TrafficLights2", key: "previewSheetCfIcon3TrafficLights2" },
			{ set: "3Signs", key: "previewSheetCfIcon3Signs" },
			{ set: "4TrafficLights", key: "previewSheetCfIcon4TrafficLights" },
			{ set: "4RedToBlack", key: "previewSheetCfIcon4RedToBlack" }
		]
	},
	{
		key: "previewSheetCfIconsIndicators",
		sets: [
			{ set: "3Symbols", key: "previewSheetCfIcon3Symbols" },
			{ set: "3Symbols2", key: "previewSheetCfIcon3Symbols2" },
			{ set: "3Flags", key: "previewSheetCfIcon3Flags" }
		]
	},
	{
		key: "previewSheetCfIconsRatings",
		sets: [
			{ set: "4Rating", key: "previewSheetCfIcon4Rating" },
			{ set: "5Rating", key: "previewSheetCfIcon5Rating" },
			{ set: "5Quarters", key: "previewSheetCfIcon5Quarters" }
		]
	}
]

export const CF_ICON_SETS_LISTED = CF_ICON_GROUPS.flatMap(group => group.sets)

// An icon set as Excel sets one: the icons split evenly by percent.
export function iconPreset(set: SheetCfIconSet): SheetCfRuleSpec {
	const count = Number(set.charAt(0))

	return {
		kind: "iconSet",
		set,
		reverse: false,
		showValue: true,
		thresholds: Array.from({ length: count - 1 }, (_, i) => ({
			kind: "percent" as const,
			value: String(Math.round(((i + 1) * 100) / count)),
			gte: true
		}))
	}
}

// The rule editor's rule types, each with the rule it starts from.
export type CfEditorType =
	| "scale2"
	| "scale3"
	| "dataBar"
	| "iconSet"
	| "cellIs"
	| "text"
	| "timePeriod"
	| "blanks"
	| "errors"
	| "top10"
	| "average"
	| "duplicates"
	| "expression"

export const CF_EDITOR_TYPES: readonly { readonly value: CfEditorType; readonly key: PreviewKey }[] = [
	{ value: "scale2", key: "previewSheetCfTypeScale2" },
	{ value: "scale3", key: "previewSheetCfTypeScale3" },
	{ value: "dataBar", key: "previewSheetCfTypeDataBar" },
	{ value: "iconSet", key: "previewSheetCfTypeIconSet" },
	{ value: "cellIs", key: "previewSheetCfTypeCellIs" },
	{ value: "text", key: "previewSheetCfTypeText" },
	{ value: "timePeriod", key: "previewSheetCfTypeDate" },
	{ value: "blanks", key: "previewSheetCfTypeBlanks" },
	{ value: "errors", key: "previewSheetCfTypeErrors" },
	{ value: "top10", key: "previewSheetCfTypeTop" },
	{ value: "average", key: "previewSheetCfTypeAverage" },
	{ value: "duplicates", key: "previewSheetCfTypeDuplicates" },
	{ value: "expression", key: "previewSheetCfTypeFormula" }
]

// An OpenDocument spreadsheet's conditional formats: LibreOffice has no form for Stop If True, standard-deviation
// averages, blanks rules, a reversed icon order or an icon threshold met only above its value, so they are not offered.
export function cfOpenDocument(kind: SheetFileKind): boolean {
	return kind === "ods" || kind === "ots"
}

export function cfEditorTypes(kind: SheetFileKind): readonly { readonly value: CfEditorType; readonly key: PreviewKey }[] {
	return cfOpenDocument(kind) ? CF_EDITOR_TYPES.filter(entry => entry.value !== "blanks") : CF_EDITOR_TYPES
}

export function editorTypeOf(rule: SheetCfRuleSpec): CfEditorType {
	if (rule.kind === "colorScale") return rule.points.length === 2 ? "scale2" : "scale3"

	return rule.kind === "average" ? "average" : rule.kind
}

// The rule a type starts from, keeping the format the editor holds.
export function editorStart(type: CfEditorType, format: SheetCfFormat): SheetCfRuleSpec {
	switch (type) {
		case "scale2":
			return scalePreset([0x63be7b, 0xf8696b])
		case "scale3":
			return scalePreset([0x63be7b, 0xffeb84, 0xf8696b])
		case "dataBar":
			return dataBarPreset(0x638ec6, true)
		case "iconSet":
			return iconPreset("3TrafficLights1")
		case "cellIs":
			return { kind: "cellIs", operator: "between", value1: "", value2: "", format }
		case "text":
			return { kind: "text", operator: "containsText", text: "", format }
		case "timePeriod":
			return { kind: "timePeriod", period: "yesterday", format }
		case "blanks":
			return { kind: "blanks", not: false, format }
		case "errors":
			return { kind: "errors", not: false, format }
		case "top10":
			return { kind: "top10", bottom: false, percent: false, rank: 10, format }
		case "average":
			return { kind: "average", above: true, equal: false, stdDev: 0, format }
		case "duplicates":
			return { kind: "duplicates", unique: false, format }
		case "expression":
			return { kind: "expression", formula: "", format }
	}
}

// Whether two rules as the dialogs edit them say the same (plain data: values, arrays and records).
export function sameCfRule(a: unknown, b: unknown): boolean {
	if (a === b) return true
	if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false

	const keysA = Object.keys(a)
	const keysB = Object.keys(b)

	return (
		keysA.length === keysB.length &&
		keysA.every(key => Object.hasOwn(b, key) && sameCfRule((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
	)
}

// The format a rule gives, null for a scale, a bar or icons.
export function formatOf(rule: SheetCfRuleSpec): SheetCfFormat | null {
	return rule.kind === "colorScale" || rule.kind === "dataBar" || rule.kind === "iconSet" ? null : rule.format
}

export function withFormat(rule: SheetCfRuleSpec, format: SheetCfFormat): SheetCfRuleSpec {
	return rule.kind === "colorScale" || rule.kind === "dataBar" || rule.kind === "iconSet" ? rule : { ...rule, format }
}

export const CF_THRESHOLD_KINDS: readonly { readonly value: SheetCfThresholdKind; readonly key: PreviewKey }[] = [
	{ value: "auto", key: "previewSheetCfKindAuto" },
	{ value: "min", key: "previewSheetCfKindMin" },
	{ value: "max", key: "previewSheetCfKindMax" },
	{ value: "num", key: "previewSheetCfKindNumber" },
	{ value: "percent", key: "previewSheetCfKindPercent" },
	{ value: "percentile", key: "previewSheetCfKindPercentile" },
	{ value: "formula", key: "previewSheetCfKindFormula" }
]

// The threshold kinds a point offers: a bar's ends Automatic too, a scale's lowest and highest their own extreme,
// an icon's threshold only values.
export function thresholdKinds(place: "barMin" | "barMax" | "min" | "mid" | "max" | "icon"): readonly SheetCfThresholdKind[] {
	const values: SheetCfThresholdKind[] = ["num", "percent", "percentile", "formula"]

	switch (place) {
		case "barMin":
			return ["auto", "min", ...values]
		case "barMax":
			return ["auto", "max", ...values]
		case "min":
			return ["min", ...values]
		case "max":
			return ["max", ...values]
		default:
			return values
	}
}

export function thresholdTakesValue(kind: SheetCfThresholdKind): boolean {
	return kind !== "auto" && kind !== "min" && kind !== "max"
}

// Whether the rule has what it needs before it is applied.
export function ruleComplete(rule: SheetCfRuleSpec): boolean {
	const filled = (value: string): boolean => value.trim() !== ""
	const point = (threshold: SheetCfThreshold): boolean => !thresholdTakesValue(threshold.kind) || filled(threshold.value)

	switch (rule.kind) {
		case "cellIs":
			return filled(rule.value1) && (!(rule.operator === "between" || rule.operator === "notBetween") || filled(rule.value2))
		case "text":
			return rule.text !== ""
		case "expression":
			return filled(rule.formula)
		case "top10":
			return Number.isInteger(rule.rank) && rule.rank > 0
		case "colorScale":
			return rule.points.every(entry => point(entry.threshold))
		case "dataBar":
			return point(rule.min) && point(rule.max)
		case "iconSet":
			return rule.thresholds.every(point)
		default:
			return true
	}
}

// What a refused rule tells the user in its dialog; null for the app's own message.
export function cfRefusalKey(reason: SheetRefusalReason): PreviewKey | null {
	switch (reason) {
		case "formula":
			return "previewSheetCfInvalidValue"
		case "tooLarge":
			return "previewSheetCfTooLong"
		default:
			return null
	}
}

function keyOf<T extends string>(list: readonly { readonly value: T; readonly key: PreviewKey }[], value: T): PreviewKey {
	return list.find(entry => entry.value === value)?.key ?? "previewSheetCfDescOther"
}

// A rule as the rules manager describes it: a key and its values (keys of values marked `translate`).
export function describeRule(entry: Pick<SheetCfRuleEntry, "rule" | "type">): {
	readonly key: PreviewKey
	readonly values: Readonly<Record<string, string | number>>
	readonly translate: Readonly<Record<string, PreviewKey>>
} {
	const rule = entry.rule
	const plain = (key: PreviewKey) => ({ key, values: {}, translate: {} })

	if (rule === null) {
		switch (entry.type) {
			case "colorScale":
				return plain("previewSheetCfDescScale")
			case "dataBar":
				return plain("previewSheetCfTypeDataBar")
			case "iconSet":
				return plain("previewSheetCfTypeIconSet")
			default:
				return plain("previewSheetCfDescOther")
		}
	}

	switch (rule.kind) {
		case "cellIs":
			return rule.operator === "between" || rule.operator === "notBetween"
				? {
						key: "previewSheetCfDescCellBetween",
						values: { first: rule.value1, second: rule.value2 },
						translate: { operator: keyOf(CF_CELL_OPERATOR_KEYS, rule.operator) }
					}
				: {
						key: "previewSheetCfDescCellIs",
						values: { value: rule.value1 },
						translate: { operator: keyOf(CF_CELL_OPERATOR_KEYS, rule.operator) }
					}
		case "text":
			return {
				key: "previewSheetCfDescText",
				values: { text: rule.text },
				translate: { operator: keyOf(CF_TEXT_OPERATOR_KEYS, rule.operator) }
			}
		case "timePeriod":
			return { key: "previewSheetCfDescDate", values: {}, translate: { period: keyOf(CF_PERIODS, rule.period) } }
		case "blanks":
			return plain(rule.not ? "previewSheetCfNoBlanks" : "previewSheetCfBlanks")
		case "errors":
			return plain(rule.not ? "previewSheetCfNoErrors" : "previewSheetCfErrors")
		case "duplicates":
			return plain(rule.unique ? "previewSheetCfDescUnique" : "previewSheetCfDescDuplicate")
		case "top10":
			return {
				key: rule.bottom
					? rule.percent
						? "previewSheetCfDescBottomPercent"
						: "previewSheetCfDescBottom"
					: rule.percent
						? "previewSheetCfDescTopPercent"
						: "previewSheetCfDescTop",
				values: { rank: rule.rank },
				translate: {}
			}
		case "average":
			if (rule.stdDev === 0)
				return plain(
					rule.equal
						? rule.above
							? "previewSheetCfDescEqualOrAbove"
							: "previewSheetCfDescEqualOrBelow"
						: rule.above
							? "previewSheetCfDescAbove"
							: "previewSheetCfDescBelow"
				)

			return {
				key: rule.equal
					? rule.above
						? "previewSheetCfDescEqualOrAboveDeviations"
						: "previewSheetCfDescEqualOrBelowDeviations"
					: rule.above
						? "previewSheetCfDescAboveDeviations"
						: "previewSheetCfDescBelowDeviations",
				values: { deviations: rule.stdDev },
				translate: {}
			}
		case "expression":
			return { key: "previewSheetCfDescFormula", values: { formula: rule.formula }, translate: {} }
		case "colorScale":
			return plain("previewSheetCfDescScale")
		case "dataBar":
			return plain("previewSheetCfTypeDataBar")
		case "iconSet":
			return plain("previewSheetCfTypeIconSet")
	}
}

export function cssRgb(rgb: SheetRgb): string {
	return `#${rgb.toString(16).padStart(6, "0")}`
}

// The menu actions the ribbon sends the view.
export type CfMenuAction =
	| { readonly kind: "quick"; readonly quick: CfQuick }
	| { readonly kind: "apply"; readonly rule: SheetCfRuleSpec }
	| { readonly kind: "newRule" }
	| { readonly kind: "clear"; readonly sheet: boolean }
	| { readonly kind: "manage" }

// A rules manager row while the dialog is open: the rule as listed or edited, its ranges as typed.
export interface CfManagedRule {
	// Stable within the dialog (new rules count down from -1).
	readonly key: number
	readonly id: number | null
	readonly rule: SheetCfRuleSpec | null
	readonly type: SheetCfRuleEntry["type"]
	readonly format: SheetCfFormat | null
	readonly appliesTo: string
	// The ranges "Current selection" lists it by: as they were when the scope was chosen, never as they are being
	// typed. Empty: always listed.
	readonly listed: readonly SheetRange[]
	readonly stopIfTrue: boolean
	// The rule was edited here (it is written again).
	readonly edited: boolean
}

// A row moved up (-1) or down (+1) past the next row `visible` passes (swapped with it; hidden rows between keep
// their places).
export function moveRow<T>(rows: readonly T[], index: number, step: -1 | 1, visible: (row: T) => boolean = () => true): T[] {
	const row = rows[index]

	if (row === undefined) return [...rows]

	let target = index + step

	while (target >= 0 && target < rows.length && !visible(rows[target] ?? row)) target += step

	const other = rows[target]

	if (other === undefined) return [...rows]

	const out = [...rows]

	out[index] = other
	out[target] = row

	return out
}
