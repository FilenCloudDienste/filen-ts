import {
	currencyLiteral,
	currencySymbolOf,
	numFmt,
	numFmtCategory,
	type NumFmtCategory,
	type SheetCellFill,
	type SheetColorInput,
	type SheetFormatPatch,
	type SheetHorizontalAlign,
	type SheetPatternType,
	type SheetRgb,
	type SheetUnderline,
	type SheetVerticalAlign
} from "@filen/office/core/sheet"
import type { PreviewKey } from "@/lib/i18n"
import { MAX_INDENT, type ActiveFormat } from "@/features/spreadsheet/toolbar/toolbar.logic"

// The Format Cells dialog. Its Number tab as codes: each category's options (decimal places, the thousands
// separator, a currency symbol, how negatives show, a type from a list) and the code they make, and the options a
// code already in a cell reads as.

export interface FormatOptions {
	readonly category: NumFmtCategory
	readonly decimals: number
	readonly thousands: boolean
	// NEGATIVE_STYLES index.
	readonly negative: number
	readonly symbol: string
	// The chosen entry of the category's TYPES list.
	readonly type: number
	// The custom code as typed.
	readonly code: string
}

export const MAX_DECIMALS = 30

// Excel's currency symbols offered first; "" is none.
export const SYMBOLS: readonly string[] = ["$", "€", "£", "¥", ""]

// How negatives show (Excel's four): "-1,234.10", red "1,234.10", "(1,234.10)", red "(1,234.10)".
export const NEGATIVE_STYLES = 4

// The date, time and fraction types Excel lists (en-US); "*" marks those that follow the system's settings.
export const TYPES: Readonly<Partial<Record<NumFmtCategory, readonly string[]>>> = {
	date: [
		"m/d/yyyy",
		"[$-F800]dddd, mmmm dd, yyyy",
		"m/d;@",
		"m/d/yy;@",
		"mm/dd/yy;@",
		"d-mmm;@",
		"d-mmm-yy;@",
		"dd-mmm-yy;@",
		"mmm-yy;@",
		"mmmm-yy;@",
		"mmmm d, yyyy;@",
		"m/d/yy h:mm AM/PM;@",
		"m/d/yy h:mm;@",
		"yyyy-mm-dd;@"
	],
	time: ["[$-F400]h:mm:ss AM/PM", "h:mm;@", "h:mm AM/PM;@", "h:mm:ss;@", "h:mm:ss AM/PM;@", "mm:ss.0;@", "[h]:mm:ss;@", "m/d/yy h:mm;@"],
	fraction: ["# ?/?", "# ??/??", "# ???/???", "# ?/2", "# ?/4", "# ?/8", "# ??/16", "# ?/10", "# ??/100"]
}

function places(decimals: number): string {
	const count = Math.max(0, Math.min(MAX_DECIMALS, Math.round(decimals)))

	return count > 0 ? `.${"0".repeat(count)}` : ""
}

// The negative sections Excel writes for a positive section `base`.
function withNegative(base: string, negative: number): string {
	switch (negative) {
		case 1:
			return `${base};[Red]${base}`
		case 2:
			return `${base}_);(${base})`
		case 3:
			return `${base}_);[Red](${base})`
		default:
			return base
	}
}

function quoted(symbol: string): string {
	return symbol === "" ? "" : currencyLiteral(symbol)
}

// The code the options make.
export function codeOf(options: FormatOptions): string {
	const decimals = places(options.decimals)

	switch (options.category) {
		case "general":
			return "General"
		case "number":
			return withNegative(`${options.thousands ? "#,##0" : "0"}${decimals}`, options.negative)
		case "currency":
			return withNegative(`${quoted(options.symbol)}#,##0${decimals}`, options.negative)
		case "accounting": {
			const symbol = quoted(options.symbol)
			const zero = decimals === "" ? "" : "?".repeat(decimals.length - 1)

			return `_(${symbol}* #,##0${decimals}_);_(${symbol}* \\(#,##0${decimals}\\);_(${symbol}* "-"${zero}_);_(@_)`
		}
		case "percentage":
			return `0${decimals}%`
		case "scientific":
			return `0${decimals}E+00`
		case "text":
			return "@"
		case "date":
		case "time":
		case "fraction":
			return TYPES[options.category]?.[options.type] ?? TYPES[options.category]?.[0] ?? "General"
		case "custom":
			return options.code
	}
}

// The symbols the dialog offers: the common ones, after the cell's and the region's when those are not among them.
export function symbolsOf(symbol: string, regionSymbol: string): readonly string[] {
	return [...new Set([symbol, regionSymbol].filter(entry => !SYMBOLS.includes(entry))), ...SYMBOLS]
}

// Whether two codes differ only in spelling that shows the same: General's case, a currency in a bracket without a
// language, an escaped parenthesis or currency sign, a quoted sign alone.
function sameCode(a: string, b: string): boolean {
	const plain = (code: string): string =>
		/^\s*general\s*$/iu.test(code)
			? "General"
			: code
					.replace(/\[\$([^\-\]"]+)\]/gu, (_, symbol: string) => currencyLiteral(symbol))
					.replace(/\\([()\p{Sc}])|"(\p{Sc})"/gu, "$1$2")

	return a === b || plain(a) === plain(b)
}

// The options a cell's code reads as: its category, and the decimals, separator, symbol and negative style its
// first section shows. A code those options do not make is a custom one, kept as it is. `regionSymbol` is the
// currency offered where the code names none.
export function optionsOf(code: string, regionSymbol = "$"): FormatOptions {
	const category = numFmtCategory(code)
	const format = numFmt(code)
	const first = format.sections[0]
	const negative = format.sections[1]
	const red = /\[red\]/iu.test(code)
	const parens = negative?.tokens.some(token => token.text === "(") === true
	const options: FormatOptions = {
		category,
		// Two, as Excel starts with, where the code's category has no decimal places to read.
		decimals: offers(category).decimals ? Math.min(MAX_DECIMALS, first?.fractionDigits ?? 2) : 2,
		thousands: first?.grouping ?? false,
		negative: (red ? 1 : 0) + (parens ? 2 : 0),
		symbol: currencySymbolOf(code, regionSymbol) ?? (category === "accounting" ? "" : regionSymbol),
		type: Math.max(0, TYPES[category]?.indexOf(code) ?? 0),
		code
	}

	return sameCode(codeOf(options), code) ? options : { ...options, category: "custom" }
}

// What a category offers: decimal places, the thousands separator, a symbol, negative styles, a type list.
export function offers(category: NumFmtCategory): {
	decimals: boolean
	thousands: boolean
	symbol: boolean
	negative: boolean
	types: boolean
} {
	return {
		decimals:
			category === "number" ||
			category === "currency" ||
			category === "accounting" ||
			category === "percentage" ||
			category === "scientific",
		thousands: category === "number",
		symbol: category === "currency" || category === "accounting",
		negative: category === "number" || category === "currency",
		types: category === "date" || category === "time" || category === "fraction"
	}
}

// --- Alignment, Font, Fill and Protection tabs ---

export type FormatCellsTab = "number" | "alignment" | "font" | "fill" | "protection"

// A colour as a picker chose it: what the patch sends (null: none) and what it shows.
export interface ColorChoice {
	readonly input: SheetColorInput | null
	readonly rgb: SheetRgb | undefined
}

// The other tabs' settings, starting from the active cell's. Apply sends only what changed from those, so the
// other cells of the selection keep their own settings, as Excel's dialog does.
export interface CellLook {
	readonly align: SheetHorizontalAlign | "general"
	readonly valign: SheetVerticalAlign
	// Levels, a part of one too (an OpenDocument margin).
	readonly indent: number
	// Counter-clockwise, -90 to 90.
	readonly degrees: number
	// Letters stacked top to bottom (textRotation 255).
	readonly stacked: boolean
	readonly wrap: boolean
	readonly shrink: boolean
	readonly underline: SheetUnderline | "none"
	readonly strike: boolean
	readonly script: "superscript" | "subscript" | "none"
	readonly background: ColorChoice
	readonly pattern: SheetPatternType | "none"
	readonly patternColor: ColorChoice
	// The cell's protection format; effective only while the sheet is protected.
	readonly locked: boolean
	readonly formulaHidden: boolean
}

export const MAX_DEGREES = 90

// textRotation 255 (ECMA-376 Part 1 §18.8.1): stacked text.
const STACKED = 255

export const UNDERLINES: readonly { readonly underline: SheetUnderline | "none"; readonly label: PreviewKey }[] = [
	{ underline: "none", label: "previewSheetUnderlineNone" },
	{ underline: "single", label: "previewSheetUnderlineSingle" },
	{ underline: "double", label: "previewSheetUnderlineDouble" },
	{ underline: "singleAccounting", label: "previewSheetUnderlineSingleAccounting" },
	{ underline: "doubleAccounting", label: "previewSheetUnderlineDoubleAccounting" }
]

// The patterns in Excel's Pattern Style list order (ECMA-376 Part 1 §18.18.55).
export const PATTERNS: readonly { readonly pattern: SheetPatternType | "none"; readonly label: PreviewKey }[] = [
	{ pattern: "none", label: "previewSheetPatternNone" },
	{ pattern: "darkGray", label: "previewSheetPatternDarkGray" },
	{ pattern: "mediumGray", label: "previewSheetPatternMediumGray" },
	{ pattern: "lightGray", label: "previewSheetPatternLightGray" },
	{ pattern: "gray125", label: "previewSheetPatternGray125" },
	{ pattern: "gray0625", label: "previewSheetPatternGray0625" },
	{ pattern: "darkHorizontal", label: "previewSheetPatternDarkHorizontal" },
	{ pattern: "darkVertical", label: "previewSheetPatternDarkVertical" },
	{ pattern: "darkDown", label: "previewSheetPatternDarkDown" },
	{ pattern: "darkUp", label: "previewSheetPatternDarkUp" },
	{ pattern: "darkGrid", label: "previewSheetPatternDarkGrid" },
	{ pattern: "darkTrellis", label: "previewSheetPatternDarkTrellis" },
	{ pattern: "lightHorizontal", label: "previewSheetPatternLightHorizontal" },
	{ pattern: "lightVertical", label: "previewSheetPatternLightVertical" },
	{ pattern: "lightDown", label: "previewSheetPatternLightDown" },
	{ pattern: "lightUp", label: "previewSheetPatternLightUp" },
	{ pattern: "lightGrid", label: "previewSheetPatternLightGrid" },
	{ pattern: "lightTrellis", label: "previewSheetPatternLightTrellis" }
]

// Automatic: No Color for a background, the system foreground for a pattern.
const AUTOMATIC: ColorChoice = { input: null, rgb: undefined }

// A colour the format names (null: automatic), shown as the cell draws it.
function choice(input: SheetColorInput | null, rgb: SheetRgb | undefined): ColorChoice {
	return input === null ? AUTOMATIC : { input, rgb }
}

// The Fill tab as Excel's shows a fill: a solid fill is its background colour, a pattern keeps its colours as the
// format names them (a theme colour stays one, the system background is No Color), a gradient shows no colour.
// Without the format's fill (a text file) the drawn colour stands for itself.
function fillLook(format: ActiveFormat, fill: SheetCellFill | undefined): Pick<CellLook, "background" | "pattern" | "patternColor"> {
	if (fill === undefined) {
		const pattern = format.pattern
		const background = pattern === undefined ? format.fill : pattern.background

		return {
			background: background === undefined ? AUTOMATIC : { input: background, rgb: background },
			pattern: pattern?.type ?? "none",
			patternColor: pattern === undefined ? AUTOMATIC : { input: pattern.color, rgb: pattern.color }
		}
	}

	switch (fill.pattern) {
		case "none":
		case "gradient":
			return { background: AUTOMATIC, pattern: "none", patternColor: AUTOMATIC }
		case "solid":
			return {
				background: format.fill === undefined ? AUTOMATIC : { input: fill.color ?? format.fill, rgb: format.fill },
				pattern: "none",
				patternColor: AUTOMATIC
			}
		default:
			return {
				background: choice(fill.background, format.pattern?.background),
				pattern: fill.pattern,
				patternColor: choice(fill.color, format.pattern?.color)
			}
	}
}

// The look of the active cell: its format as the ribbon reads it, its fill as the format names it, and its
// protection (absent: Excel's default, locked with the formula shown).
export function lookOf(
	format: ActiveFormat,
	cell: {
		readonly locked?: boolean | undefined
		readonly formulaHidden?: boolean | undefined
		readonly fill?: SheetCellFill | undefined
	}
): CellLook {
	return {
		align: format.align,
		valign: format.valign,
		indent: format.indent,
		// ActiveFormat.rotation is as the file writes it: 91-180 turn clockwise.
		degrees: format.rotation === STACKED ? 0 : format.rotation > MAX_DEGREES ? MAX_DEGREES - format.rotation : format.rotation,
		stacked: format.rotation === STACKED,
		wrap: format.wrap,
		shrink: format.shrink,
		underline: format.underlineType ?? "none",
		strike: format.strike,
		script: format.script ?? "none",
		...fillLook(format, cell.fill),
		locked: cell.locked ?? true,
		formulaHidden: cell.formulaHidden ?? false
	}
}

// textRotation (ECMA-376 Part 1 §18.8.1) of a look: 0-90 counter-clockwise, 91-180 clockwise, 255 stacked.
export function rotationOf(look: Pick<CellLook, "degrees" | "stacked">): number {
	if (look.stacked) {
		return STACKED
	}

	const degrees = Math.max(-MAX_DEGREES, Math.min(MAX_DEGREES, Math.round(look.degrees)))

	return degrees >= 0 ? degrees : MAX_DEGREES - degrees
}

function takesIndent(align: CellLook["align"]): boolean {
	return align === "left" || align === "right" || align === "distributed"
}

// A horizontal alignment that takes no indent drops it, as Excel's dialog does.
export function withAlign(look: CellLook, align: CellLook["align"]): CellLook {
	return { ...look, align, indent: takesIndent(align) ? look.indent : 0 }
}

// An indent needs an alignment that takes one: General and the centred ones become left, as in Excel.
export function withIndent(look: CellLook, indent: number): CellLook {
	const level = Number.isFinite(indent) ? Math.max(0, Math.min(MAX_INDENT, Math.round(indent))) : 0

	return { ...look, indent: level, align: level > 0 && !takesIndent(look.align) ? "left" : look.align }
}

// A colour counts as changed once picked, even the one shown: picking No Color over a gradient removes it.
function fillChanged(initial: CellLook, look: CellLook): boolean {
	return (
		initial.pattern !== look.pattern ||
		initial.background !== look.background ||
		(look.pattern !== "none" && initial.patternColor !== look.patternColor)
	)
}

// What Apply sends for the tabs: each setting changed from the active cell's.
export function lookPatch(initial: CellLook, look: CellLook): SheetFormatPatch {
	const patch: { -readonly [K in keyof SheetFormatPatch]: SheetFormatPatch[K] } = {}

	if (look.align !== initial.align) patch.align = look.align === "general" ? null : look.align
	if (look.valign !== initial.valign) patch.valign = look.valign === "bottom" ? null : look.valign
	if (look.indent !== initial.indent) patch.indent = look.indent
	if (rotationOf(look) !== rotationOf(initial)) patch.rotation = rotationOf(look)
	if (look.wrap !== initial.wrap) patch.wrap = look.wrap
	if (look.shrink !== initial.shrink) patch.shrink = look.shrink
	if (look.underline !== initial.underline) patch.underline = look.underline === "none" ? null : look.underline
	if (look.strike !== initial.strike) patch.strike = look.strike
	if (look.script !== initial.script) patch.script = look.script === "none" ? null : look.script

	if (fillChanged(initial, look)) {
		if (look.pattern === "none") {
			patch.fill = look.background.input
		} else {
			// Untouched colours go back as the format named them: a theme colour stays one, null stays automatic.
			patch.pattern = { type: look.pattern, color: look.patternColor.input, background: look.background.input }
		}
	}

	if (look.locked !== initial.locked) patch.locked = look.locked
	if (look.formulaHidden !== initial.formulaHidden) patch.formulaHidden = look.formulaHidden

	return patch
}
