import type { DocxEditContext } from "../context"
import {
	MAX_TWIPS,
	boolArg,
	choiceArg,
	field,
	hasControl,
	hexArg,
	intArg,
	optional,
	stringArg,
	type DocxCommandInfo,
	type DocxCommandParser
} from "./base"
import { MAX_TAB_POSITION, TAB_LEADERS, TAB_LEADER_VALUES } from "../../props/index"
import { insertable } from "./insert"

// Character and paragraph formatting beyond the base toggles, and the format painter.

// ST_HighlightColor.
export const DOCX_HIGHLIGHT_COLORS = [
	"none",
	"yellow",
	"green",
	"cyan",
	"magenta",
	"blue",
	"white",
	"red",
	"darkBlue",
	"darkCyan",
	"darkGreen",
	"darkMagenta",
	"darkRed",
	"darkYellow",
	"darkGray",
	"lightGray",
	"black"
] as const

export type DocxHighlightColor = (typeof DOCX_HIGHLIGHT_COLORS)[number]

// ST_ThemeColor.
export const DOCX_THEME_COLORS = [
	"dark1",
	"light1",
	"dark2",
	"light2",
	"accent1",
	"accent2",
	"accent3",
	"accent4",
	"accent5",
	"accent6",
	"hyperlink",
	"followedHyperlink",
	"background1",
	"text1",
	"background2",
	"text2"
] as const

export type DocxThemeColor = (typeof DOCX_THEME_COLORS)[number]

// A text colour: automatic, an RGB value ("RRGGBB"), or a theme colour with an optional tint or shade (0–255).
export type DocxTextColor =
	| { readonly kind: "auto" }
	| { readonly kind: "rgb"; readonly value: string }
	| { readonly kind: "theme"; readonly theme: DocxThemeColor; readonly tint?: number; readonly shade?: number }

export type DocxLineSpacingRule = "auto" | "exact" | "atLeast"

// A tab stop as the Tabs dialog sets it: its position (twips from the paragraph's start margin, as w:tab
// measures it), its alignment (ST_TabJc) and leader (ST_TabTlc).
export const DOCX_TAB_ALIGNMENTS = ["left", "center", "right", "decimal", "bar"] as const
export const DOCX_TAB_LEADERS = TAB_LEADER_VALUES

export type DocxTabAlignment = (typeof DOCX_TAB_ALIGNMENTS)[number]
export type DocxTabLeader = (typeof DOCX_TAB_LEADERS)[number]

export interface DocxTabStop {
	readonly position: number
	readonly alignment: DocxTabAlignment
	readonly leader: DocxTabLeader
}

// Word keeps at most 64 tab stops on a paragraph.
export const MAX_TAB_STOPS = 64

// A fill: "RRGGBB", or null for none. A theme colour (with a tint or a shade, 0–255) is written as Word writes
// one: its reference with the colour it gives, which the editor computes from the document's theme (`fill`
// where the document has none).
export interface DocxShadingFill {
	readonly fill: string | null
	readonly theme?: DocxThemeColor
	readonly tint?: number
	readonly shade?: number
}

// The border styles Word's Borders and Shading dialog offers (ST_Border).
export const DOCX_BORDER_STYLES = [
	"single",
	"thick",
	"double",
	"dotted",
	"dashed",
	"dotDash",
	"dotDotDash",
	"triple",
	"thinThickSmallGap",
	"thickThinSmallGap",
	"thinThickThinSmallGap",
	"wave",
	"doubleWave",
	"dashDotStroked",
	"threeDEmboss",
	"threeDEngrave",
	"outset",
	"inset"
] as const

export type DocxBorderStyle = (typeof DOCX_BORDER_STYLES)[number]

// A paragraph border: its style, width in eighths of a point (Word's ¼ to 6 pt), colour ("auto" or "RRGGBB")
// and distance from the text in points.
export interface DocxParagraphBorder {
	readonly style: DocxBorderStyle
	readonly size: number
	readonly color: string
	readonly space: number
}

export const DOCX_PARAGRAPH_BORDER_SIDES = ["top", "start", "bottom", "end", "between"] as const

export type DocxParagraphBorderSide = (typeof DOCX_PARAGRAPH_BORDER_SIDES)[number]

// Saved back as an OpenDocument text, paragraphs have no border between them (ODF has no property for it).
const ODT_PARAGRAPH_BORDER_SIDES: readonly DocxParagraphBorderSide[] = ["top", "start", "bottom", "end"]

// The sides of a paragraph that may have a border in the document `context` edits (paragraph.borders sets no other).
export function paragraphBorderSides(context: DocxEditContext): readonly DocxParagraphBorderSide[] {
	return context.format === "odt" ? ODT_PARAGRAPH_BORDER_SIDES : DOCX_PARAGRAPH_BORDER_SIDES
}

export const MIN_BORDER_SIZE = 2
export const MAX_BORDER_SIZE = 48
// ST_PointMeasure of a paragraph border's w:space: Word keeps 0 to 31 points.
export const MAX_BORDER_SPACE = 31

// The underline styles Word's Font dialog offers (ST_Underline), "none" for none.
export const DOCX_UNDERLINE_STYLES = [
	"none",
	"single",
	"words",
	"double",
	"thick",
	"dotted",
	"dottedHeavy",
	"dash",
	"dashedHeavy",
	"dashLong",
	"dashLongHeavy",
	"dotDash",
	"dashDotHeavy",
	"dotDotDash",
	"dashDotDotHeavy",
	"wave",
	"wavyHeavy",
	"wavyDouble"
] as const

export type DocxUnderlineStyle = (typeof DOCX_UNDERLINE_STYLES)[number]

// ST_TextScale: 1 to 600 percent.
export const MAX_FONT_SCALE = 600
// Raised or lowered by at most 1584 points (ST_SignedHpsMeasure as Word takes it), half-points.
export const MAX_FONT_POSITION = 3168

// What font.set sets (Word's Font dialog): each property given, the others as they are. Exclusive pairs (strike
// and double strike, small caps and all caps, emboss and engrave, and either of those with outline or shadow) are
// never both on; one turned on turns the other off.
export interface DocxFontProperties {
	readonly underline?: DocxUnderlineStyle
	// The underline's colour (kept when only the style is given).
	readonly underlineColor?: DocxTextColor
	readonly strike?: boolean
	readonly doubleStrike?: boolean
	readonly vertAlign?: "baseline" | "superscript" | "subscript"
	readonly smallCaps?: boolean
	readonly caps?: boolean
	readonly hidden?: boolean
	readonly outline?: boolean
	readonly shadow?: boolean
	readonly emboss?: boolean
	// Engraved (w:imprint).
	readonly imprint?: boolean
	// Percent.
	readonly scale?: number
	// Character spacing, twips.
	readonly spacing?: number
	// The size kerning starts at, half-points; 0 turns kerning off.
	readonly kern?: number
	// Baseline raised (positive) or lowered, half-points.
	readonly position?: number
}

export const DOCX_FONT_FLAGS = ["strike", "doubleStrike", "smallCaps", "caps", "hidden", "outline", "shadow", "emboss", "imprint"] as const

export type DocxFontFlag = (typeof DOCX_FONT_FLAGS)[number]

// The flags each flag turned on turns off.
export const DOCX_FONT_EXCLUSIVE: Readonly<Record<DocxFontFlag, readonly DocxFontFlag[]>> = {
	strike: ["doubleStrike"],
	doubleStrike: ["strike"],
	smallCaps: ["caps"],
	caps: ["smallCaps"],
	hidden: [],
	outline: ["emboss", "imprint"],
	shadow: ["emboss", "imprint"],
	emboss: ["imprint", "outline", "shadow"],
	imprint: ["emboss", "outline", "shadow"]
}

// Change Case's choices (Word's Aa menu): Sentence case., lowercase, UPPERCASE, Capitalize Each Word, tOGGLE cASE.
export const DOCX_CASE_MODES = ["sentence", "lower", "upper", "title", "toggle"] as const

export type DocxCaseMode = (typeof DOCX_CASE_MODES)[number]

// The sizes Word's font size list offers (half-points); font.grow and font.shrink step through them.
export const DOCX_FONT_SIZES: readonly number[] = [16, 18, 20, 21, 22, 24, 28, 32, 36, 40, 44, 48, 52, 56, 72, 96, 144]

// font.family values standing for the theme's fonts (Word's "+Body" and "+Headings").
export const DOCX_THEME_BODY_FONT = "+body"
export const DOCX_THEME_HEADINGS_FONT = "+headings"

export type FormattingCommand =
	| { readonly type: "format.superscript" }
	| { readonly type: "format.subscript" }
	| { readonly type: "format.doubleStrike" }
	| { readonly type: "format.smallCaps" }
	| { readonly type: "format.allCaps" }
	// w:u w:val="double" on, or underline off when all of the content has it.
	| { readonly type: "format.doubleUnderline" }
	// Word's Change Case (Shift+F3): the text itself, of the selection or the caret's word, cycled from lower
	// case to title case to upper case and back to lower case; with `mode`, changed to that case.
	| { readonly type: "format.changeCase"; readonly mode?: DocxCaseMode }
	// Word's Hidden (Ctrl+Shift+H): w:vanish on, or off when all of the content has it.
	| { readonly type: "format.hidden" }
	// Word's Font dialog: the properties given set at once (one undo step).
	| ({ readonly type: "font.set" } & DocxFontProperties)
	// Character formatting cleared (as format.clear) and the paragraphs reset to Normal: Word's Clear All
	// Formatting.
	| { readonly type: "format.clearAll" }
	// A font name, or DOCX_THEME_BODY_FONT / DOCX_THEME_HEADINGS_FONT.
	| { readonly type: "font.family"; readonly family: string }
	// Half-points.
	| { readonly type: "font.size"; readonly halfPoints: number }
	| { readonly type: "font.grow" }
	| { readonly type: "font.shrink" }
	// One point larger (smaller).
	| { readonly type: "font.growPoint" }
	| { readonly type: "font.shrinkPoint" }
	// Character spacing in twips: positive expands, negative condenses, 0 is normal.
	| { readonly type: "font.spacing"; readonly twips: number }
	| { readonly type: "color.text"; readonly color: DocxTextColor }
	| { readonly type: "color.highlight"; readonly name: DocxHighlightColor }
	// "auto": `value` in 240ths of a line; "exact" and "atLeast": twips.
	| { readonly type: "paragraph.lineSpacing"; readonly rule: DocxLineSpacingRule; readonly value: number }
	// Twips.
	| { readonly type: "paragraph.spacing"; readonly before?: number; readonly after?: number }
	| {
			readonly type: "paragraph.indent"
			readonly start?: number
			readonly end?: number
			readonly firstLine?: number
			readonly hanging?: number
	  }
	// Word's Hanging Indent (1, Ctrl+T) and Unhang (-1, Ctrl+Shift+T): the lines after the first move to the next
	// (previous) default tab stop, the first line stays where it is.
	| { readonly type: "paragraph.hangingIndent"; readonly direction: 1 | -1 }
	// Word's Move Up and Move Down (Alt+Shift+Up and Down): the selected paragraphs (and tables) change places with
	// the block before (-1) or after (1) them, the selection with them.
	| { readonly type: "paragraph.move"; readonly direction: 1 | -1 }
	// Word's Tabs dialog: every stop (`clearAll`), then the stops at `clear` (twips) are taken away, then `set`
	// adds stops or changes those at their positions; a stop the styles give is cleared with a w:val="clear" entry.
	| {
			readonly type: "paragraph.tabs"
			readonly set?: readonly DocxTabStop[]
			readonly clear?: readonly number[]
			readonly clearAll?: boolean
	  }
	// Word's Line and Page Breaks (and the outline level and contextual spacing of Indents and Spacing): each
	// property given is set on the paragraphs, left to the styles where they give the same. `outlineLevel` is
	// w:outlineLvl, 0–8, 9 for body text.
	| {
			readonly type: "paragraph.flow"
			readonly keepNext?: boolean
			readonly keepLines?: boolean
			readonly pageBreakBefore?: boolean
			readonly widowControl?: boolean
			readonly contextualSpacing?: boolean
			readonly outlineLevel?: number
	  }
	// Word's Left-to-Right and Right-to-Left Text Direction buttons: the paragraphs' direction (w:bidi); alignment
	// stays logical, so a paragraph aligned to its start moves to the other edge.
	| { readonly type: "paragraph.leftToRight" }
	| { readonly type: "paragraph.rightToLeft" }
	// Word's Language dialog (Set Proofing Language): the text's language (w:lang, in the slot of the language's
	// script: w:bidi for complex scripts, w:eastAsia for East Asian ones, else w:val) and, when given, whether
	// spelling skips it (w:noProof); either alone, as Word applies its checkbox without a language.
	| { readonly type: "language.set"; readonly language: string; readonly noProof?: boolean }
	| { readonly type: "language.set"; readonly language?: undefined; readonly noProof: boolean }
	// Word's Borders button: each side given gets that border, or none (null); the other sides stay.
	| ({ readonly type: "paragraph.borders" } & { readonly [Side in DocxParagraphBorderSide]?: DocxParagraphBorder | null })
	// Word's Shading button: the paragraphs' background.
	| ({ readonly type: "paragraph.shading" } & DocxShadingFill)
	// `sticky`: the painter stays on after a paste (a double click on it) until cancelled.
	| { readonly type: "format.copy"; readonly sticky?: boolean }
	| { readonly type: "format.paste" }

const story = { write: true, scope: "story" } as const

// Word's shortcuts, in @filen/shared/keymap's physical key tokens: shifted punctuation is named by its key
// ("mod+shift+period" is Ctrl+Shift+>).
export const FORMATTING_COMMANDS: readonly DocxCommandInfo<FormattingCommand["type"]>[] = [
	{
		type: "format.superscript",
		labelKey: "docx.format.superscript",
		icon: "superscript",
		shortcut: "mod+shift+equal",
		group: "format",
		...story
	},
	{
		type: "format.subscript",
		labelKey: "docx.format.subscript",
		icon: "subscript",
		shortcut: "mod+shift+minus",
		group: "format",
		...story
	},
	{ type: "format.doubleStrike", labelKey: "docx.format.doubleStrike", icon: "double-strikethrough", group: "format", ...story },
	{ type: "format.smallCaps", labelKey: "docx.format.smallCaps", icon: "small-caps", shortcut: "mod+shift+k", group: "format", ...story },
	{ type: "format.allCaps", labelKey: "docx.format.allCaps", icon: "all-caps", shortcut: "mod+shift+a", group: "format", ...story },
	{
		type: "format.doubleUnderline",
		labelKey: "docx.format.doubleUnderline",
		icon: "double-underline",
		shortcut: "mod+shift+d",
		group: "format",
		...story
	},
	{ type: "format.changeCase", labelKey: "docx.format.changeCase", icon: "change-case", shortcut: "shift+F3", group: "format", ...story },
	// Word for Mac's Cmd+Shift+H is the app's Replace there: unbound until a user binds it.
	{
		type: "format.hidden",
		labelKey: "docx.format.hidden",
		icon: "hidden-text",
		shortcut: "mod+shift+h",
		appleShortcut: "",
		group: "format",
		...story
	},
	{ type: "font.set", labelKey: "docx.font.set", icon: "font", group: "font", ...story },
	{ type: "format.clearAll", labelKey: "docx.format.clearAll", icon: "clear-all-formatting", group: "format", ...story },
	{ type: "font.family", labelKey: "docx.font.family", icon: "font-family", group: "font", input: "font", ...story },
	{ type: "font.size", labelKey: "docx.font.size", icon: "font-size", group: "font", input: "size", ...story },
	{ type: "font.grow", labelKey: "docx.font.grow", icon: "font-grow", shortcut: "mod+shift+period", group: "font", ...story },
	{ type: "font.shrink", labelKey: "docx.font.shrink", icon: "font-shrink", shortcut: "mod+shift+comma", group: "font", ...story },
	{ type: "font.growPoint", labelKey: "docx.font.growPoint", icon: "font-grow", shortcut: "mod+bracketright", group: "font", ...story },
	{
		type: "font.shrinkPoint",
		labelKey: "docx.font.shrinkPoint",
		icon: "font-shrink",
		shortcut: "mod+bracketleft",
		group: "font",
		...story
	},
	{ type: "font.spacing", labelKey: "docx.font.spacing", icon: "character-spacing", group: "font", ...story },
	{ type: "color.text", labelKey: "docx.color.text", icon: "text-color", group: "color", input: "color", ...story },
	{ type: "color.highlight", labelKey: "docx.color.highlight", icon: "highlight", group: "color", input: "highlight", ...story },
	{ type: "paragraph.lineSpacing", labelKey: "docx.paragraph.lineSpacing", icon: "line-spacing", group: "paragraph", ...story },
	{ type: "paragraph.spacing", labelKey: "docx.paragraph.spacing", icon: "paragraph-spacing", group: "paragraph", ...story },
	{ type: "paragraph.indent", labelKey: "docx.paragraph.indent", icon: "indent", group: "paragraph", ...story },
	{ type: "paragraph.hangingIndent", labelKey: "docx.paragraph.hangingIndent", icon: "indent", group: "paragraph", ...story },
	{ type: "paragraph.move", labelKey: "docx.paragraph.move", icon: "move-paragraph", group: "paragraph", ...story },
	{ type: "paragraph.tabs", labelKey: "docx.paragraph.tabs", icon: "tab-stops", group: "paragraph", ...story },
	{ type: "paragraph.flow", labelKey: "docx.paragraph.flow", icon: "paragraph-flow", group: "paragraph", ...story },
	{ type: "paragraph.leftToRight", labelKey: "docx.paragraph.leftToRight", icon: "left-to-right", group: "paragraph", ...story },
	{ type: "paragraph.rightToLeft", labelKey: "docx.paragraph.rightToLeft", icon: "right-to-left", group: "paragraph", ...story },
	{ type: "language.set", labelKey: "docx.language.set", icon: "language", group: "format", ...story },
	{ type: "paragraph.borders", labelKey: "docx.paragraph.borders", icon: "borders", group: "paragraph", ...story },
	{
		type: "paragraph.shading",
		labelKey: "docx.paragraph.shading",
		icon: "shading",
		group: "paragraph",
		input: "color",
		...story
	},
	// The painter's formatting is the editor's (it outlives story switches): document commands. Copying it
	// changes nothing; applying it does. Word's Copy and Paste Formatting keys.
	{
		type: "format.copy",
		labelKey: "docx.format.copy",
		icon: "format-painter",
		shortcut: "mod+shift+c",
		group: "painter",
		write: false,
		scope: "document"
	},
	{
		type: "format.paste",
		labelKey: "docx.format.paste",
		icon: "format-painter",
		shortcut: "mod+shift+v",
		group: "painter",
		write: true,
		scope: "document"
	}
]

const HIGHLIGHTS = new Set<string>(DOCX_HIGHLIGHT_COLORS)
const THEMES = new Set<string>(DOCX_THEME_COLORS)
const RULES = new Set<string>(["auto", "exact", "atLeast"])
const TAB_ALIGNMENTS = new Set<string>(DOCX_TAB_ALIGNMENTS)
// Font sizes Word accepts: 1 to 1638 points.
export const MAX_HALF_POINTS = 3276

// A name to write as an attribute: no controls, noncharacters or lone surrogates.
export function nameArg(value: object, key: string, max: number): string | undefined {
	const name = stringArg(value, key, max, 1)

	return name === undefined || hasControl(name) || name.trim() === "" || !insertable(name) ? undefined : name
}

function textColor(value: object): DocxTextColor | undefined {
	const color = field(value, "color")

	if (typeof color !== "object" || color === null) return undefined

	const kind = field(color, "kind")

	if (kind === "auto") return { kind }

	if (kind === "rgb") {
		const rgb = hexArg(color, "value")

		return rgb === undefined ? undefined : { kind, value: rgb }
	}

	if (kind !== "theme") return undefined

	const theme = choiceArg<DocxThemeColor>(color, "theme", THEMES)
	const tint = optional(color, "tint", (holder, key) => intArg(holder, key, 0, 255))
	const shade = optional(color, "shade", (holder, key) => intArg(holder, key, 0, 255))

	if (theme === undefined || !tint.ok || !shade.ok) return undefined

	return {
		kind,
		theme,
		...(tint.value === undefined ? {} : { tint: tint.value }),
		...(shade.value === undefined ? {} : { shade: shade.value })
	}
}

const twips = (min: number) => (holder: object, key: string) => intArg(holder, key, min, MAX_TWIPS)

// A list of at most MAX_TAB_STOPS entries `entry` parses, none at the same position as another.
function tabList<T>(value: object, key: string, entry: (item: unknown) => T | undefined, position: (item: T) => number): T[] | undefined {
	const list = field(value, key)

	if (!Array.isArray(list) || list.length > MAX_TAB_STOPS) return undefined

	const out: T[] = []
	const seen = new Set<number>()

	for (const item of list as unknown[]) {
		const parsed = entry(item)

		if (parsed === undefined || seen.has(position(parsed))) return undefined

		seen.add(position(parsed))
		out.push(parsed)
	}

	return out
}

function tabStop(item: unknown): DocxTabStop | undefined {
	if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined

	const position = intArg(item, "position", -MAX_TAB_POSITION, MAX_TAB_POSITION)
	const alignment = choiceArg<DocxTabAlignment>(item, "alignment", TAB_ALIGNMENTS)
	const leader = choiceArg<DocxTabLeader>(item, "leader", TAB_LEADERS)

	return position === undefined || alignment === undefined || leader === undefined ? undefined : { position, alignment, leader }
}

// A fill as DocxShadingFill: an RGB colour, or a theme colour with at most one tone, or null.
export function shadingFillArgs(value: object): DocxShadingFill | undefined {
	if (field(value, "fill") === null)
		return field(value, "theme") === undefined && field(value, "tint") === undefined && field(value, "shade") === undefined
			? { fill: null }
			: undefined

	const fill = hexArg(value, "fill")
	const theme = optional(value, "theme", (holder, key) => choiceArg<DocxThemeColor>(holder, key, THEMES))
	const tint = optional(value, "tint", (holder, key) => intArg(holder, key, 0, 255))
	const shade = optional(value, "shade", (holder, key) => intArg(holder, key, 0, 255))

	if (fill === undefined || !theme.ok || !tint.ok || !shade.ok) return undefined
	// A tone belongs to a theme colour, and is a tint or a shade.
	if (
		(theme.value === undefined && (tint.value !== undefined || shade.value !== undefined)) ||
		(tint.value !== undefined && shade.value !== undefined)
	)
		return undefined

	return {
		fill,
		...(theme.value === undefined ? {} : { theme: theme.value }),
		...(tint.value === undefined ? {} : { tint: tint.value }),
		...(shade.value === undefined ? {} : { shade: shade.value })
	}
}

const BORDER_STYLES = new Set<string>(DOCX_BORDER_STYLES)
const UNDERLINE_STYLES = new Set<string>(DOCX_UNDERLINE_STYLES)
const VERT_ALIGNS = new Set<string>(["baseline", "superscript", "subscript"])
const CASE_MODES = new Set<string>(DOCX_CASE_MODES)

// font.set's properties: at least one, each valid, no exclusive pair both on.
function fontProperties(value: object): DocxFontProperties | undefined {
	const out: Record<string, unknown> = {}

	for (const flag of DOCX_FONT_FLAGS) {
		const parsed = optional(value, flag, boolArg)

		if (!parsed.ok) return undefined
		if (parsed.value !== undefined) out[flag] = parsed.value
	}

	for (const flag of DOCX_FONT_FLAGS)
		if (out[flag] === true && DOCX_FONT_EXCLUSIVE[flag].some(other => out[other] === true)) return undefined

	const numbers = [
		["scale", 1, MAX_FONT_SCALE],
		["spacing", -MAX_TWIPS, MAX_TWIPS],
		["kern", 0, MAX_HALF_POINTS],
		["position", -MAX_FONT_POSITION, MAX_FONT_POSITION]
	] as const

	for (const [key, min, max] of numbers) {
		const parsed = optional(value, key, (holder, name) => intArg(holder, name, min, max))

		if (!parsed.ok) return undefined
		if (parsed.value !== undefined) out[key] = parsed.value
	}

	const underline = optional(value, "underline", (holder, key) => choiceArg<DocxUnderlineStyle>(holder, key, UNDERLINE_STYLES))
	const vertAlign = optional(value, "vertAlign", (holder, key) => choiceArg(holder, key, VERT_ALIGNS))

	if (!underline.ok || !vertAlign.ok) return undefined
	if (underline.value !== undefined) out["underline"] = underline.value
	if (vertAlign.value !== undefined) out["vertAlign"] = vertAlign.value

	if (field(value, "underlineColor") !== undefined) {
		const color = textColor({ color: field(value, "underlineColor") })

		if (color === undefined) return undefined

		out["underlineColor"] = color
	}

	return Object.keys(out).length === 0 ? undefined : (out as DocxFontProperties)
}
// The flags paragraph.flow sets.
export const PARAGRAPH_FLOW_FLAGS = ["keepNext", "keepLines", "pageBreakBefore", "widowControl", "contextualSpacing"] as const

// A BCP 47 language tag as w:lang holds one (ST_Lang): Word keeps at most 84 characters.
const LANGUAGE_TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*$/
const MAX_LANGUAGE_TAG = 84

function borderArg(value: object, key: string): { readonly ok: boolean; readonly value?: DocxParagraphBorder | null } {
	const border = field(value, key)

	if (border === undefined) return { ok: true }
	if (border === null) return { ok: true, value: null }
	if (typeof border !== "object" || Array.isArray(border)) return { ok: false }

	const style = choiceArg<DocxBorderStyle>(border, "style", BORDER_STYLES)
	const size = intArg(border, "size", MIN_BORDER_SIZE, MAX_BORDER_SIZE)
	const color = field(border, "color") === "auto" ? "auto" : hexArg(border, "color")
	const space = intArg(border, "space", 0, MAX_BORDER_SPACE)

	return style === undefined || size === undefined || color === undefined || space === undefined
		? { ok: false }
		: { ok: true, value: { style, size, color, space } }
}

function tabPosition(item: unknown): number | undefined {
	return typeof item === "number" && Number.isInteger(item) && item >= -MAX_TAB_POSITION && item <= MAX_TAB_POSITION ? item : undefined
}

export const parseFormattingCommand: DocxCommandParser<FormattingCommand> = (type, value) => {
	switch (type) {
		case "font.family": {
			// w:rFonts names: Word keeps at most 31 characters.
			const family = nameArg(value, "family", 31)

			return family === undefined ? undefined : { type, family }
		}
		case "font.size": {
			const halfPoints = intArg(value, "halfPoints", 2, MAX_HALF_POINTS)

			return halfPoints === undefined ? undefined : { type, halfPoints }
		}
		case "font.spacing": {
			const amount = intArg(value, "twips", -MAX_TWIPS, MAX_TWIPS)

			return amount === undefined ? undefined : { type, twips: amount }
		}
		case "format.copy": {
			const sticky = optional(value, "sticky", boolArg)

			if (!sticky.ok) return undefined

			return sticky.value === undefined ? { type } : { type, sticky: sticky.value }
		}
		case "color.text": {
			const color = textColor(value)

			return color === undefined ? undefined : { type, color }
		}
		case "color.highlight": {
			const name = choiceArg<DocxHighlightColor>(value, "name", HIGHLIGHTS)

			return name === undefined ? undefined : { type, name }
		}
		case "paragraph.lineSpacing": {
			const rule = choiceArg<DocxLineSpacingRule>(value, "rule", RULES)
			const amount =
				rule === undefined ? undefined : intArg(value, "value", rule === "auto" ? 1 : 0, rule === "auto" ? 31680 : MAX_TWIPS)

			return rule === undefined || amount === undefined ? undefined : { type, rule, value: amount }
		}
		case "paragraph.spacing": {
			const before = optional(value, "before", twips(0))
			const after = optional(value, "after", twips(0))

			if (!before.ok || !after.ok || (before.value === undefined && after.value === undefined)) return undefined

			return {
				type,
				...(before.value === undefined ? {} : { before: before.value }),
				...(after.value === undefined ? {} : { after: after.value })
			}
		}
		case "paragraph.indent": {
			const start = optional(value, "start", twips(-MAX_TWIPS))
			const end = optional(value, "end", twips(-MAX_TWIPS))
			const firstLine = optional(value, "firstLine", twips(0))
			const hanging = optional(value, "hanging", twips(0))

			if (!start.ok || !end.ok || !firstLine.ok || !hanging.ok) return undefined
			if (start.value === undefined && end.value === undefined && firstLine.value === undefined && hanging.value === undefined)
				return undefined
			// w:ind takes one of the two.
			if (firstLine.value !== undefined && hanging.value !== undefined) return undefined

			return {
				type,
				...(start.value === undefined ? {} : { start: start.value }),
				...(end.value === undefined ? {} : { end: end.value }),
				...(firstLine.value === undefined ? {} : { firstLine: firstLine.value }),
				...(hanging.value === undefined ? {} : { hanging: hanging.value })
			}
		}
		case "paragraph.hangingIndent":
		case "paragraph.move": {
			const direction = field(value, "direction")

			return direction === 1 || direction === -1 ? { type, direction } : undefined
		}
		case "paragraph.tabs": {
			const set = optional(value, "set", (holder, key) => tabList(holder, key, tabStop, stop => stop.position))
			const clear = optional(value, "clear", (holder, key) => tabList(holder, key, tabPosition, position => position))
			const clearAll = optional(value, "clearAll", boolArg)

			if (!set.ok || !clear.ok || !clearAll.ok) return undefined
			if ((set.value?.length ?? 0) === 0 && (clear.value?.length ?? 0) === 0 && clearAll.value !== true) return undefined

			return {
				type,
				...(set.value === undefined || set.value.length === 0 ? {} : { set: set.value }),
				...(clear.value === undefined || clear.value.length === 0 ? {} : { clear: clear.value }),
				...(clearAll.value === true ? { clearAll: true } : {})
			}
		}
		case "paragraph.flow": {
			const out: Record<string, boolean | number> = {}

			for (const flag of PARAGRAPH_FLOW_FLAGS) {
				const parsed = optional(value, flag, boolArg)

				if (!parsed.ok) return undefined
				if (parsed.value !== undefined) out[flag] = parsed.value
			}

			const level = optional(value, "outlineLevel", (holder, key) => intArg(holder, key, 0, 9))

			if (!level.ok) return undefined
			if (level.value !== undefined) out["outlineLevel"] = level.value

			return Object.keys(out).length === 0 ? undefined : ({ type, ...out } as FormattingCommand)
		}
		case "paragraph.borders": {
			const out: Partial<Record<DocxParagraphBorderSide, DocxParagraphBorder | null>> = {}

			for (const side of DOCX_PARAGRAPH_BORDER_SIDES) {
				const parsed = borderArg(value, side)

				if (!parsed.ok) return undefined
				if (parsed.value !== undefined) out[side] = parsed.value
			}

			return Object.keys(out).length === 0 ? undefined : { type, ...out }
		}
		case "language.set": {
			const language = optional(value, "language", (input, key) => {
				const tag = stringArg(input, key, MAX_LANGUAGE_TAG, 2)

				return tag !== undefined && LANGUAGE_TAG.test(tag) ? tag : undefined
			})
			const noProof = optional(value, "noProof", boolArg)

			if (!language.ok || !noProof.ok) return undefined
			if (language.value === undefined) return noProof.value === undefined ? undefined : { type, noProof: noProof.value }

			return noProof.value === undefined
				? { type, language: language.value }
				: { type, language: language.value, noProof: noProof.value }
		}
		case "paragraph.shading": {
			const fill = shadingFillArgs(value)

			return fill === undefined ? undefined : { type, ...fill }
		}
		case "format.changeCase": {
			const mode = optional(value, "mode", (holder, key) => choiceArg<DocxCaseMode>(holder, key, CASE_MODES))

			if (!mode.ok) return undefined

			return mode.value === undefined ? { type } : { type, mode: mode.value }
		}
		case "font.set": {
			const properties = fontProperties(value)

			return properties === undefined ? undefined : { type, ...properties }
		}
		default:
			return { type } as FormattingCommand
	}
}
