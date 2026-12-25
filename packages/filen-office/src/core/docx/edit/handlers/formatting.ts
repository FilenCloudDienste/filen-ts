import type { Mark, MarkType, Node, NodeRange } from "prosemirror-model"
import { closeHistory } from "prosemirror-history"
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state"
import {
	tabKind,
	writtenTabAlignment,
	type BorderProps,
	type ColorProps,
	type ParagraphBordersProps,
	type ShadingProps,
	type ResolvedRunProps,
	type ResolvedTabStop,
	type TabStop,
	type ThemeFontRef
} from "../../props/index"
import { DEFAULT_FONT, type ParagraphFormat } from "../../styles/index"
import {
	DOCX_FONT_EXCLUSIVE,
	DOCX_FONT_FLAGS,
	DOCX_FONT_SIZES,
	DOCX_THEME_BODY_FONT,
	DOCX_THEME_HEADINGS_FONT,
	MAX_HALF_POINTS,
	MAX_TAB_STOPS,
	DOCX_PARAGRAPH_BORDER_SIDES,
	PARAGRAPH_FLOW_FLAGS,
	paragraphBorderSides,
	type DocxFontFlag,
	type DocxHighlightColor,
	type DocxTextColor,
	type DocxUnderlineStyle,
	type FormattingCommand
} from "../commands/formatting"
import { MAX_TWIPS } from "../commands/base"
import { AttrChanges } from "../attrs"
import { changeCase } from "../changeCase"
import type { DocxEditContext } from "../context"
import { baseFits } from "../formatting"
import {
	CLEARED_TYPES,
	caretMarks,
	changeMarkSets,
	changeMarks,
	fillOf,
	normalStyleId,
	runPieces,
	shownValues,
	selectedParagraphs,
	withMark,
	wordAround,
	type FormatResolver,
	type ParagraphAt,
	type RunValues
} from "../formats"
import type {
	DocumentCommandContext,
	DocumentCommandHandler,
	FeatureHandlers,
	StoryCommandContext,
	StoryCommandHandler,
	StoryCommandResult
} from "../registry"
import { FORMATTING_MARKS, NO_SOURCE, docxSchema, type ColorAttrs, type IndentAttrs } from "../schema"
import { inCell } from "../tables/map"
import { holdsMove, ownMovedCopy, resolveChanges, storyReviewIndex } from "../../review/accept"
import { BLOCK_MOVE_META, PARAGRAPH_ATTRS, blockMoveRecordable, revisionStamp } from "../../review/track"
import type { DocxEditorSession } from "../session"

// Fonts, sizes, colours, character spacing, paragraph spacing and indents, Clear All Formatting and the format
// painter. Each command sets direct formatting only where the styles do not already give the result (as
// Word does), so choosing what a style gives removes the direct property instead.

const marks = docxSchema.marks
const nodes = docxSchema.nodes
// What the painter carries of content: every formatting mark, and the run's source w:rPr (its base).
const PROPERTY_TYPES: readonly MarkType[] = FORMATTING_MARKS.map(name => marks[name])
const PAINTED_TYPES: readonly MarkType[] = [...PROPERTY_TYPES, marks.run]
// Above Word's size list, font.grow and font.shrink step by 10 points; below it by 1.
const LARGE_STEP = 20
const SMALL_STEP = 2
const PLAIN = marks.plain.create()
const ONLY_PLAIN: readonly Mark[] = [PLAIN]

type Cmd<T extends FormattingCommand["type"]> = Extract<FormattingCommand, { readonly type: T }>

// Content a run command changes: a piece of the selection, or the caret (its stored marks).
interface RunAt {
	readonly format: ParagraphFormat
	readonly marks: readonly Mark[]
	// In a table: a table style may format it, which the resolver does not see, so no property is left to the
	// styles there. Never in an OpenDocument one, whose tables have no style for text.
	readonly cell: boolean
	readonly values: RunValues
	// What the paragraph and character styles alone give.
	readonly style: RunValues
	readonly styleRun: ResolvedRunProps
}

// A mark type set to what `next` gives each piece (undefined: none).
interface MarkChange {
	readonly type: MarkType
	next(at: RunAt): Mark | undefined
}

// Whether the selection touches a paragraph (cheap: the snapshot asks on every change).
export function touchesParagraph(state: EditorState): boolean {
	const { $from, $to, empty, from, to } = state.selection

	if ($from.parent.type === nodes.paragraph || $to.parent.type === nodes.paragraph) return true
	if (empty) return false

	let found = false

	state.doc.nodesBetween(from, to, node => {
		if (found) return false
		if (node.type === nodes.paragraph) found = true

		return !found && !node.isInline && node.type !== nodes.locked_block
	})

	return found
}

export function writable(context: { readonly session: DocxEditorSession; readonly state: EditorState }): boolean {
	return !context.session.readOnly && touchesParagraph(context.state)
}

function atOf(formats: FormatResolver, paragraph: Node, marksOf: readonly Mark[], cell: boolean): RunAt {
	const format = formats.paragraph(paragraph)

	return {
		format,
		marks: marksOf,
		cell,
		values: formats.values(format, marksOf),
		style: formats.styleValues(format, marksOf),
		styleRun: formats.styleRun(format, marksOf)
	}
}

// Applies the changes `plan` makes from the content's current formatting: to every piece of a selection, to
// the word a caret is inside of (as Word does), or to the caret's stored marks (what is typed next).
function runCommand(context: StoryCommandContext, plan: (ats: readonly RunAt[]) => readonly MarkChange[]): Transaction | null {
	const state = context.state
	const formats = context.session.formats
	const word = wordAround(state)
	const styledTables = context.context.format !== "odt"

	if (state.selection.empty && word === undefined) {
		const $from = state.selection.$from

		if ($from.parent.type !== nodes.paragraph) return null

		const current = caretMarks(state, formats)
		const at = atOf(formats, $from.parent, current, styledTables && inCell(state))
		let next = current

		for (const change of plan([at])) next = withMark(next, change.type, change.next(at))

		return state.tr.setStoredMarks(next)
	}

	const pieces = runPieces(state, word === undefined ? undefined : [word])

	if (pieces.length === 0) return null

	const ats = pieces.map(piece => atOf(formats, piece.paragraph, piece.node.marks, styledTables && piece.cell))
	const tr = state.tr

	for (const change of plan(shownValues(pieces, ats)))
		changeMarks(tr, pieces, change.type, (_piece, index) => change.next(ats[index] as RunAt))

	return tr.docChanged ? tr : null
}

// ---- character formatting ------------------------------------------------------------------------------

type BooleanValue = "strike" | "doubleStrike" | "caps" | "smallCaps" | "vanish" | "outline" | "shadow" | "emboss" | "imprint"

const BOOLEAN_TYPES: Readonly<Record<BooleanValue, MarkType>> = {
	strike: marks.strike,
	doubleStrike: marks.double_strike,
	caps: marks.caps,
	smallCaps: marks.small_caps,
	vanish: marks.vanish,
	outline: marks.outline,
	shadow: marks.shadow,
	emboss: marks.emboss,
	imprint: marks.imprint
}

// The run value each font.set flag sets.
const FLAG_VALUES: Readonly<Record<DocxFontFlag, BooleanValue>> = {
	strike: "strike",
	doubleStrike: "doubleStrike",
	smallCaps: "smallCaps",
	caps: "caps",
	hidden: "vanish",
	outline: "outline",
	shadow: "shadow",
	emboss: "emboss",
	imprint: "imprint"
}

// A direct boolean property set to `value`, or none where the styles give it (never in a table, see RunAt.cell).
function booleanChange(name: BooleanValue, value: boolean): MarkChange {
	const type = BOOLEAN_TYPES[name]
	const mark = type.create({ value })

	return { type, next: at => (!at.cell && at.style[name] === value ? undefined : mark) }
}

// Turns `name` on, or off when all of the content has it; `exclusive` goes off with it (Word allows one of
// strikethrough and double strikethrough, of all caps and small caps).
function toggleValue(name: BooleanValue, exclusive?: BooleanValue): (ats: readonly RunAt[]) => readonly MarkChange[] {
	return ats =>
		ats.every(at => at.values[name])
			? [booleanChange(name, false)]
			: exclusive === undefined
				? [booleanChange(name, true)]
				: [booleanChange(name, true), booleanChange(exclusive, false)]
}

type NumberValue = "scale" | "spacing" | "kern" | "position"

const NUMBER_TYPES: Readonly<Record<NumberValue, MarkType>> = {
	scale: marks.scale,
	spacing: marks.spacing,
	kern: marks.kern,
	position: marks.position
}

// A direct numeric property set to `value`, or none where the styles give it (never in a table).
function numberChange(name: NumberValue, value: number): MarkChange {
	const type = NUMBER_TYPES[name]
	const mark = type.create({ value })

	return { type, next: at => (!at.cell && at.style[name] === value ? undefined : mark) }
}

// The colour attributes of a text colour as Word writes them: a theme colour with the colour it computes to.
function textColorAttrs(context: DocxEditContext, color: DocxTextColor): ColorAttrs {
	switch (color.kind) {
		case "auto":
			return { value: "auto", themeColor: null, themeTint: null, themeShade: null }
		case "rgb":
			return { value: color.value, themeColor: null, themeTint: null, themeShade: null }
		case "theme":
			return {
				value:
					context.resolver.color({
						themeColor: color.theme,
						...(color.tint !== undefined ? { themeTint: color.tint } : {}),
						...(color.shade !== undefined ? { themeShade: color.shade } : {})
					}) ?? "auto",
				themeColor: color.theme,
				themeTint: color.tint ?? null,
				themeShade: color.shade ?? null
			}
	}
}

const NO_COLOR: ColorAttrs = { value: null, themeColor: null, themeTint: null, themeShade: null }
const AUTO_COLOR: ColorAttrs = { ...NO_COLOR, value: "auto" }

// An underline style and colour: `style` (undefined: the content's own) with `color` (undefined: the own mark's;
// automatic: none written, or "auto" over a style's colour). No underline drops the colour.
function underlineChange(context: DocxEditContext, style: DocxUnderlineStyle | undefined, color: DocxTextColor | undefined): MarkChange {
	const given = color === undefined ? undefined : color.kind === "auto" ? NO_COLOR : textColorAttrs(context, color)
	// One mark for each distinct result (a few in any selection).
	const made = new Map<string, Mark>()

	return {
		type: marks.underline,
		next: at => {
			const own = marks.underline.isInSet(at.marks)
			const value = style ?? underlineOf(at)
			const attrs: ColorAttrs =
				value === "none"
					? NO_COLOR
					: given === NO_COLOR && at.styleRun.underline?.color !== undefined
						? // Automatic over a style's coloured underline is written, or the style's colour would show.
							AUTO_COLOR
						: (given ??
							(own === undefined
								? NO_COLOR
								: {
										value: own.attrs["value"] as string | null,
										themeColor: own.attrs["themeColor"] as string | null,
										themeTint: own.attrs["themeTint"] as number | null,
										themeShade: own.attrs["themeShade"] as number | null
									}))
			const colored = attrs.value !== null || attrs.themeColor !== null

			if (!at.cell && (at.styleRun.underline?.style ?? "none") === value && !colored) return undefined

			const key = `${value}|${String(attrs.value)}|${String(attrs.themeColor)}|${String(attrs.themeTint)}|${String(attrs.themeShade)}`
			let mark = made.get(key)

			if (mark === undefined) {
				mark = marks.underline.create({ style: value, ...attrs })
				made.set(key, mark)
			}

			return own?.eq(mark) === true ? own : mark
		}
	}
}

// Word's Font dialog: the changes of every property given, an exclusive flag turned on turning its partners off
// (where the command does not set them itself).
function fontSet(context: DocxEditContext, command: Cmd<"font.set">): readonly MarkChange[] {
	const changes = new Map<MarkType, MarkChange>()

	for (const flag of DOCX_FONT_FLAGS) {
		const value = command[flag]

		if (value === undefined) continue

		const change = booleanChange(FLAG_VALUES[flag], value)

		changes.set(change.type, change)

		if (!value) continue

		for (const other of DOCX_FONT_EXCLUSIVE[flag]) {
			if (command[other] !== undefined) continue

			const off = booleanChange(FLAG_VALUES[other], false)

			changes.set(off.type, off)
		}
	}

	for (const name of ["scale", "spacing", "kern", "position"] as const) {
		const value = command[name]

		if (value !== undefined) changes.set(NUMBER_TYPES[name], numberChange(name, value))
	}

	const vertAlign = command.vertAlign

	if (vertAlign !== undefined) {
		const change = vertAlignChange(vertAlign)

		changes.set(change.type, change)
	}

	if (command.underline !== undefined || command.underlineColor !== undefined)
		changes.set(marks.underline, underlineChange(context, command.underline, command.underlineColor))

	return [...changes.values()]
}

function vertAlignChange(value: RunValues["vertAlign"]): MarkChange {
	const mark = marks.vert_align.create({ value })

	return { type: marks.vert_align, next: at => (!at.cell && at.style.vertAlign === value ? undefined : mark) }
}

function vertAlign(target: "superscript" | "subscript"): (ats: readonly RunAt[]) => readonly MarkChange[] {
	return ats => [vertAlignChange(ats.every(at => at.values.vertAlign === target) ? "baseline" : target)]
}

// The w:u value content shows: its own, else what the styles give.
function underlineOf(at: RunAt): string {
	const own = marks.underline.isInSet(at.marks)

	return own === undefined ? (at.styleRun.underline?.style ?? "none") : (own.attrs["style"] as string)
}

// Double underline on, or underline off when all of the content has it; an underline colour stays.
function doubleUnderline(ats: readonly RunAt[]): readonly MarkChange[] {
	const value = ats.every(at => underlineOf(at) === "double") ? "none" : "double"
	// One mark for each distinct own underline (a few in any selection).
	const made = new Map<Mark | undefined, Mark>()

	return [
		{
			type: marks.underline,
			next: at => {
				const own = marks.underline.isInSet(at.marks)

				const colored = own !== undefined && (own.attrs["value"] !== null || own.attrs["themeColor"] !== null)

				if (!at.cell && (at.styleRun.underline?.style ?? "none") === value && !colored) return undefined

				let mark = made.get(own)

				if (mark === undefined) {
					mark = marks.underline.create({ ...own?.attrs, style: value })
					made.set(own, mark)
				}

				return mark
			}
		}
	]
}

// The w:rFonts slots a font choice sets (Word sets the Latin and complex script fonts; the East Asian one
// stays).
const FONT_SLOTS = [
	["ascii", "asciiTheme"],
	["hAnsi", "hAnsiTheme"],
	["cs", "csTheme"]
] as const

const NO_FONTS: Readonly<Record<string, unknown>> = {
	ascii: null,
	hAnsi: null,
	eastAsia: null,
	cs: null,
	asciiTheme: null,
	hAnsiTheme: null,
	eastAsiaTheme: null,
	csTheme: null,
	hint: null
}

// Whether the styles set a font slot from a theme font (rather than by name): the nearest level setting the
// slot decides, the character style's chain first, then what the paragraph gives runs.
function styleSlotThemed(
	context: DocxEditContext,
	at: RunAt,
	slot: "ascii" | "hAnsi" | "cs",
	themeSlot: "asciiTheme" | "hAnsiTheme" | "csTheme"
): boolean {
	const styles = context.styles
	const styleId = marks.char_style.isInSet(at.marks)?.attrs["styleId"] as string | undefined

	for (let style = styleId === undefined ? undefined : styles.byId(styleId); style !== undefined; style = styles.parent(style)) {
		const fonts = style.run.fonts

		if (fonts?.[themeSlot] !== undefined) return true
		if (fonts?.[slot] !== undefined) return false
	}

	return at.format.runBase.fonts?.[themeSlot] !== undefined
}

function fontChange(context: DocxEditContext, family: string): MarkChange {
	const theme = family === DOCX_THEME_BODY_FONT ? "minor" : family === DOCX_THEME_HEADINGS_FONT ? "major" : undefined
	const refs: Readonly<Record<string, ThemeFontRef>> | undefined =
		theme === undefined ? undefined : { ascii: `${theme}HAnsi`, hAnsi: `${theme}HAnsi`, cs: `${theme}Bidi` }
	const languages = context.resolver.settings.themeFontLanguage
	const names = new Map<string, string>()

	for (const [slot] of FONT_SLOTS) {
		const ref = refs?.[slot]

		// As the resolver reads a slot: a theme font the theme lacks is Word's default.
		names.set(slot, ref === undefined ? family : (context.resolver.theme?.font(ref, languages) ?? DEFAULT_FONT))
	}

	// One mark for each distinct result, worked out once for each distinct input: a selection over a long
	// document has a few, over a hundred thousand runs.
	const made = new Map<string, Mark>()
	const results = new TupleMemo<Mark | undefined>()

	return {
		type: marks.font,
		next: at =>
			results.get(
				[
					marks.font.isInSet(at.marks),
					at.cell,
					at.styleRun,
					marks.char_style.isInSet(at.marks)?.attrs["styleId"],
					at.format.runBase
				],
				() => fontMark(at)
			)
	}

	function fontMark(at: RunAt): Mark | undefined {
		const attrs: Record<string, unknown> = { ...NO_FONTS, ...marks.font.isInSet(at.marks)?.attrs }

		for (const [slot, themeSlot] of FONT_SLOTS) {
			// A named font the styles give from the theme is still set by name: it must not follow the theme.
			if (
				!at.cell &&
				at.styleRun.fonts[slot] === names.get(slot) &&
				styleSlotThemed(context, at, slot, themeSlot) === (refs !== undefined)
			) {
				attrs[slot] = null
				attrs[themeSlot] = null
			} else {
				attrs[slot] = refs === undefined ? family : null
				attrs[themeSlot] = refs?.[slot] ?? null
			}
		}

		if (Object.values(attrs).every(value => value === null)) return undefined

		const key = JSON.stringify(attrs)
		let mark = made.get(key)

		if (mark === undefined) {
			mark = marks.font.create(attrs)
			made.set(key, mark)
		}

		return mark
	}
}

// Results by a tuple of inputs, each compared by identity.
class TupleMemo<T> {
	private readonly root = new Map<unknown, unknown>()

	get(keys: readonly unknown[], make: () => T): T {
		let level = this.root

		for (let k = 0; k < keys.length - 1; k++) {
			let next = level.get(keys[k]) as Map<unknown, unknown> | undefined

			if (next === undefined) {
				next = new Map()
				level.set(keys[k], next)
			}

			level = next
		}

		const last = keys[keys.length - 1]

		if (level.has(last)) return level.get(last) as T

		const value = make()

		level.set(last, value)

		return value
	}
}

// Size marks by value and complex script value (a few distinct ones).
const SIZE_MARKS = new Map<string, Mark>()

function sizeMark(at: RunAt, halfPoints: number): Mark | undefined {
	const value = !at.cell && at.styleRun.size === halfPoints ? null : halfPoints
	const cs = !at.cell && at.styleRun.sizeCs === halfPoints ? null : halfPoints

	if (value === null && cs === null) return undefined

	const key = `${String(value)}:${String(cs)}`
	let mark = SIZE_MARKS.get(key)

	if (mark === undefined) {
		mark = marks.size.create({ value, cs })
		SIZE_MARKS.set(key, mark)
	}

	return mark
}

// The next size of Word's list up or down from `size` (half-points).
export function steppedSize(size: number, up: boolean): number {
	const smallest = DOCX_FONT_SIZES[0] ?? SMALL_STEP
	const largest = DOCX_FONT_SIZES[DOCX_FONT_SIZES.length - 1] ?? LARGE_STEP

	if (up) {
		if (size < smallest) return Math.min(smallest, size + SMALL_STEP)

		return Math.min(
			MAX_HALF_POINTS,
			DOCX_FONT_SIZES.find(candidate => candidate > size) ?? (Math.floor(size / LARGE_STEP) + 1) * LARGE_STEP
		)
	}

	if (size > largest) return Math.max(largest, (Math.ceil(size / LARGE_STEP) - 1) * LARGE_STEP)

	return DOCX_FONT_SIZES.findLast(candidate => candidate < size) ?? Math.max(SMALL_STEP, size - SMALL_STEP)
}

function colorChange(context: DocxEditContext, color: DocxTextColor): MarkChange {
	const mark = marks.color.create(textColorAttrs(context, color))

	return { type: marks.color, next: at => (!at.cell && sameColor(styleColor(context, at), color) ? undefined : mark) }
}

// The colour the styles give: the nearest level setting one, the character style's chain first, then what the
// paragraph gives runs.
function styleColor(context: DocxEditContext, at: RunAt): ColorProps | undefined {
	const styles = context.styles
	const styleId = marks.char_style.isInSet(at.marks)?.attrs["styleId"] as string | undefined

	for (let style = styleId === undefined ? undefined : styles.byId(styleId); style !== undefined; style = styles.parent(style)) {
		if (style.run.color !== undefined) return style.run.color
	}

	return at.format.runBase.color
}

// Whether the styles' colour is the choice, as chosen: a theme colour follows the theme and an RGB one does
// not, so the same shade given the other way is no match (as fontChange compares theme fonts).
function sameColor(props: ColorProps | undefined, color: DocxTextColor): boolean {
	switch (color.kind) {
		case "auto":
			return props === undefined || (props.themeColor === undefined && (props.val ?? "auto").toLowerCase() === "auto")
		case "rgb":
			return props?.themeColor === undefined && props?.val?.toUpperCase() === color.value.toUpperCase()
		case "theme":
			return props?.themeColor === color.theme && props.themeTint === color.tint && props.themeShade === color.shade
	}
}

// No shading over one the styles give a run.
const NO_SHADING = marks.shading.create({ pattern: "clear", color: AUTO_COLOR, fill: AUTO_COLOR })

function highlightChanges(context: DocxEditContext, name: DocxHighlightColor): readonly MarkChange[] {
	const mark = marks.highlight.create({ value: name })
	const change: MarkChange = {
		type: marks.highlight,
		next: at => (!at.cell && at.style.highlight === name ? undefined : mark)
	}

	if (context.format !== "odt") return [change]

	// ODF has one background for text, read as shading: a highlight takes its place, none turns it off.
	return [change, { type: marks.shading, next: at => (name === "none" && at.styleRun.shading !== undefined ? NO_SHADING : undefined) }]
}

type LanguageSlot = "latin" | "eastAsia" | "bidi"

// Languages written in complex scripts (right to left, Indic, South-East Asian, Tibetan: the scripts Word formats
// with the complex script properties) and in East Asian ones, by primary subtag.
const COMPLEX_LANGUAGES: ReadonlySet<string> = new Set([
	"ar",
	"arc",
	"as",
	"bn",
	"bo",
	"ckb",
	"dv",
	"dz",
	"fa",
	"gu",
	"he",
	"hi",
	"iw",
	"km",
	"kn",
	"ks",
	"lo",
	"ml",
	"mr",
	"my",
	"ne",
	"or",
	"pa",
	"ps",
	"sa",
	"sd",
	"si",
	"syr",
	"ta",
	"te",
	"th",
	"ug",
	"ur",
	"yi"
])
const EAST_ASIAN_LANGUAGES: ReadonlySet<string> = new Set(["ja", "ko", "zh", "yue", "ii"])

// Which w:lang slot a language goes in: w:bidi for complex scripts, w:eastAsia for East Asian ones, else w:val.
export function languageSlot(language: string): LanguageSlot {
	const primary = language.split("-", 1)[0]?.toLowerCase() ?? ""

	return COMPLEX_LANGUAGES.has(primary) ? "bidi" : EAST_ASIAN_LANGUAGES.has(primary) ? "eastAsia" : "latin"
}

// language.set's language: the slot of its script, and the slot the run's own text takes its language from (w:bidi
// for complex script runs, else w:val) where that differs, so the text is proofed in it and reported as it; the
// other slots kept; left out where the styles give it.
function languageChange(language: string): MarkChange {
	const slot = languageSlot(language)

	return {
		type: marks.lang,
		next: at => {
			const current = marks.lang.isInSet(at.marks)?.attrs as Readonly<Record<LanguageSlot, string | null>> | undefined
			const own = { latin: current?.latin ?? null, eastAsia: current?.eastAsia ?? null, bidi: current?.bidi ?? null }
			const base: LanguageSlot = at.values.complex ? "bidi" : "latin"

			own[slot] = !at.cell && at.styleRun.lang[slot] === language ? null : language

			if (base !== slot) own[base] = !at.cell && at.styleRun.lang[base] === language ? null : language

			if (own.latin === null && own.eastAsia === null && own.bidi === null) return undefined
			if (current !== undefined && current.latin === own.latin && current.eastAsia === own.eastAsia && current.bidi === own.bidi)
				return marks.lang.isInSet(at.marks)

			return marks.lang.create(own)
		}
	}
}

function noProofChange(noProof: boolean): MarkChange {
	const mark = marks.no_proof.create({ value: noProof })

	return { type: marks.no_proof, next: at => (!at.cell && at.styleRun.noProof === noProof ? undefined : mark) }
}

// ---- paragraphs ----------------------------------------------------------------------------------------

function sameValues(a: object, b: object): boolean {
	const left = Object.entries(a).filter(([, value]) => value !== undefined)
	const right = Object.entries(b).filter(([, value]) => value !== undefined)

	return left.length === right.length && left.every(([key, value]) => (b as Record<string, unknown>)[key] === value)
}

function without<T extends object>(value: T, keys: readonly string[]): T {
	const out = { ...value } as Record<string, unknown>

	for (const key of keys) delete out[key]

	return out as T
}

function isEmpty(value: object): boolean {
	return Object.values(value).every(entry => entry === undefined)
}

interface PropertyField {
	// The fields of the attribute this command field sets (left out together when the styles give it).
	readonly drop: readonly string[]
	// Whether the resolved paragraph has the command's value.
	holds(format: ParagraphFormat): boolean
}

// Sets an attribute holding properties (w:ind, w:spacing) on each selected paragraph: `next` merges the
// command's fields into the paragraph's direct ones; a field the styles already give the same value is left
// out, and an attribute equal to the source's is the source's own object (so the writer keeps its bytes).
function paragraphProperty<T extends object>(
	context: StoryCommandContext,
	name: "indent" | "spacing",
	next: (current: T, at: ParagraphAt) => T,
	fields: readonly PropertyField[]
): Transaction | null {
	const formats = context.session.formats
	const paragraphs = selectedParagraphs(context.state)

	if (paragraphs.length === 0) return null

	const changes = new AttrChanges()

	for (const at of paragraphs) {
		const source = (formats.sourceProps(at.node)[name] as object | undefined) ?? null
		let value = next((at.node.attrs[name] as T | null) ?? ({} as T), at)

		// In a table its style's paragraph properties count, which the resolver does not see.
		if (!at.cell) {
			for (const field of fields) {
				const candidate = without(value, field.drop)

				if (field.holds(formats.paragraphWith(at.node, { [name]: isEmpty(candidate) ? null : candidate }))) value = candidate
			}
		}

		changes.set(at.node, at.pos, { [name]: source !== null && sameValues(source, value) ? source : isEmpty(value) ? null : value })
	}

	if (changes.empty) return null

	const tr = context.state.tr

	changes.step(tr)

	return tr
}

function indent(context: StoryCommandContext, command: Cmd<"paragraph.indent">): Transaction | null {
	const fields: PropertyField[] = []
	const { start, end, firstLine, hanging } = command
	const first = firstLine ?? (hanging === undefined ? undefined : -hanging)

	if (start !== undefined)
		fields.push({
			drop: ["start", "startChars"],
			holds: f => f.props.indent.start === start && f.props.indent.startChars === undefined
		})
	if (end !== undefined)
		fields.push({ drop: ["end", "endChars"], holds: f => f.props.indent.end === end && f.props.indent.endChars === undefined })

	if (first !== undefined) {
		fields.push({
			drop: ["firstLine", "hanging", "firstLineChars", "hangingChars"],
			holds: f => f.props.indent.firstLine === first && f.props.indent.firstLineChars === undefined
		})
	}

	const formats = context.session.formats

	return paragraphProperty<IndentAttrs>(
		context,
		"indent",
		(current, at) => {
			let out = current
			// Character-unit forms win over twips: a value set in twips replaces the paragraph's own, and one the
			// styles or the list level give is switched off (0).
			const styled = formats.paragraphWith(at.node, { indent: null }).props.indent
			const chars = (key: "startChars" | "endChars" | "firstLineChars" | "hangingChars", inherited: number | undefined) =>
				inherited === undefined ? {} : { [key]: 0 }

			if (start !== undefined) out = { ...without(out, ["startChars"]), start, ...chars("startChars", styled.startChars) }
			if (end !== undefined) out = { ...without(out, ["endChars"]), end, ...chars("endChars", styled.endChars) }

			if (firstLine !== undefined) {
				out = {
					...without(out, ["hanging", "hangingChars", "firstLineChars"]),
					firstLine,
					...chars("firstLineChars", styled.firstLineChars)
				}
			}

			if (hanging !== undefined) {
				out = {
					...without(out, ["firstLine", "firstLineChars", "hangingChars"]),
					hanging,
					...chars("hangingChars", styled.firstLineChars)
				}
			}

			return out
		},
		fields
	)
}

// The blocks of their container the selection is in, and the block paragraph.move swaps them with: undefined where
// there is none (the first or last block), or where it would move a section break, an undeletable locked block, or
// leave a container that ended with a paragraph ending with something else (a cell ends with one).
function moveTarget(state: EditorState, direction: 1 | -1): { readonly range: NodeRange; readonly neighbour: Node } | undefined {
	const { $from, $to } = state.selection
	const range = $from.blockRange($to)

	if (range === null || !MOVE_CONTAINERS.has(range.parent.type)) return undefined

	const parent = range.parent
	const index = direction < 0 ? range.startIndex - 1 : range.endIndex

	if (index < 0 || index >= parent.childCount) return undefined

	const neighbour = parent.child(index)

	if (neighbour.type === nodes.locked_block && neighbour.attrs["deletable"] === false) return undefined

	// The last block after the move: the range's when moving down past the last, the neighbour's when moving up from the end.
	const last = parent.lastChild
	const lastAfter =
		direction > 0 && index === parent.childCount - 1
			? parent.child(range.endIndex - 1)
			: direction < 0 && range.endIndex === parent.childCount
				? neighbour
				: last

	if (last?.type === nodes.paragraph && lastAfter?.type !== nodes.paragraph) return undefined
	if (holdsSectionBreak(neighbour)) return undefined

	for (let k = range.startIndex; k < range.endIndex; k++) if (holdsSectionBreak(parent.child(k))) return undefined

	return { range, neighbour }
}

const MOVE_CONTAINERS: ReadonlySet<unknown> = new Set([nodes.doc, nodes.table_cell, nodes.sdt])

// A paragraph whose mark holds a section break (from the file, or one a command made), or a control holding one.
export function holdsSectionBreak(node: Node): boolean {
	if (node.type === nodes.paragraph)
		return (node.attrs["sectPr"] as number) !== NO_SOURCE || marks.section_change.isInSet(node.marks) !== undefined
	if (node.type !== nodes.sdt) return false

	let found = false

	node.forEach(child => {
		if (!found && holdsSectionBreak(child)) found = true
	})

	return found
}

// Word's Move Up and Move Down: the neighbouring block moves to the other side of the selected blocks, which keep
// their content (and source) and the selection.
function moveParagraphs(context: StoryCommandContext, command: Cmd<"paragraph.move">): StoryCommandResult {
	const target = moveTarget(context.state, command.direction)

	if (target === undefined) return null

	const { range, neighbour } = target

	if (context.context.review.tracking) return trackedMove(context, range, neighbour, command.direction)

	const tr = context.state.tr

	if (command.direction < 0) {
		tr.delete(range.start - neighbour.nodeSize, range.start)
		tr.insert(tr.mapping.map(range.end), neighbour)
	} else {
		tr.delete(range.end, range.end + neighbour.nodeSize)
		tr.insert(range.start, neighbour)
	}

	return tr.scrollIntoView()
}

// While tracking, the selected blocks themselves move, as Word records it (a move of them, not of their
// neighbour): a copy goes to the other side of the neighbour and they are deleted. The selection follows the copy.
function trackedMove(context: StoryCommandContext, range: NodeRange, neighbour: Node, direction: 1 | -1): StoryCommandResult {
	const { session, state } = context
	const depth = range.depth
	// A selection end as its block (from the first moved) and offset in it.
	const locate = (pos: number): BlockOffset => {
		const $pos = state.doc.resolve(pos)
		const index = Math.min(Math.max($pos.index(depth), range.startIndex), range.endIndex - 1)

		return { index: index - range.startIndex, offset: pos - $pos.posAtIndex(index, depth) }
	}
	const anchor = locate(state.selection.anchor)
	const head = locate(state.selection.head)
	const containerStart = range.$from.start(depth)
	const author = revisionStamp(context.context.identity)?.author
	const copy = author === undefined ? undefined : ownMovedCopy(session, state.doc, range.start, range.end, author)

	if (copy !== undefined) return moveCopyAgain(session, range, neighbour, direction, copy, { anchor, head })

	// A move would be recorded deleted inside the new one: only the author's own copy moves, and only whole.
	if (holdsMove(state.doc, range.start, range.end)) return null

	const at = direction < 0 ? range.start - neighbour.nodeSize : range.end + neighbour.nodeSize

	return dispatchMove(session, containerStart, [range.start, range.end], at, { anchor, head }, undefined)
}

interface BlockOffset {
	readonly index: number
	readonly offset: number
}

interface BlockSelection {
	readonly anchor: BlockOffset
	readonly head: BlockOffset
}

// The author's own move copy moved again: the move is taken back (rejected) and the source moved to the copy's new
// place instead, in the same undo step; moved back to the source, no move stays.
function moveCopyAgain(
	session: DocxEditorSession,
	range: NodeRange,
	neighbour: Node,
	direction: 1 | -1,
	copy: { readonly id: string; readonly source: readonly [number, number] },
	selection: BlockSelection
): StoryCommandResult {
	const before = session.state.doc
	const reject = resolveChanges(session, storyReviewIndex(session), { id: copy.id }, false).tr

	if (reject === null || !session.dispatch(closeHistory(reject))) return null

	// The rejection is applied as it was built (nothing appended to it): its mapping holds.
	if (session.state.doc !== reject.doc) {
		session.execute({ type: "history.undo" })

		return null
	}

	const map = reject.mapping
	const source: [number, number] = [map.map(copy.source[0], 1), map.map(copy.source[1], -1)]
	const at = direction < 0 ? map.map(range.start - neighbour.nodeSize, 1) : map.map(range.end + neighbour.nodeSize, -1)
	const containerStart = map.map(before.resolve(copy.source[0]).start(), -1)
	// The copy's first block started with its range start: the source's has none.
	const marker = range.parent.child(range.startIndex).firstChild
	const shift = marker?.type === nodes.marker && marker.attrs["kind"] === "moveToRangeStart" ? 1 : 0
	const unshift = ({ index, offset }: BlockOffset): BlockOffset => ({
		index,
		offset: index === 0 && offset >= 1 ? offset - shift : offset
	})
	const offsets = { anchor: unshift(selection.anchor), head: unshift(selection.head) }

	if (at >= source[0] && at <= source[1]) {
		selectBlocks(session, containerStart, session.state.doc.resolve(source[0]).index(), range.endIndex - range.startIndex, offsets)

		return true
	}

	const moved = dispatchMove(session, containerStart, source, at, offsets, session.state.tr)

	if (moved === null) session.execute({ type: "history.undo" })

	return moved
}

// Records the move of the blocks [from, to) of the container starting at `containerStart` to `at`, its undo step the
// one `joined` began (if given), and selects in the copy what `selection` selected in them.
function dispatchMove(
	session: DocxEditorSession,
	containerStart: number,
	[from, to]: readonly [number, number],
	at: number,
	selection: BlockSelection,
	joined: Transaction | undefined
): StoryCommandResult {
	const state = session.state
	const $container = state.doc.resolve(containerStart)
	const depth = $container.depth
	const count = state.doc.resolve(to).index(depth) - state.doc.resolve(from).index(depth)
	const atIndex = state.doc.resolve(at).index(depth)
	const childCount = $container.parent.childCount

	if (!blockMoveRecordable(state.doc, from, to, at)) return null

	const tr = state.tr.insert(at, state.doc.slice(from, to).content)

	tr.delete(tr.mapping.map(from), tr.mapping.map(to))
	tr.setMeta(BLOCK_MOVE_META, true).scrollIntoView()

	if (joined !== undefined) tr.setMeta("appendedTransaction", joined)
	if (!session.dispatch(tr)) return null

	// What is before the copy moving up, after it moving down, is as it was (the originals may stay, deleted).
	const container = session.state.doc.resolve(containerStart).parent
	const first = at < from ? atIndex : container.childCount - (childCount - atIndex) - count

	selectBlocks(session, containerStart, first, count, selection)

	return true
}

// Selects in the `count` blocks from `first` of the container starting at `containerStart` what `selection` names.
function selectBlocks(session: DocxEditorSession, containerStart: number, first: number, count: number, selection: BlockSelection): void {
	const doc = session.state.doc
	const $container = doc.resolve(containerStart)
	const container = $container.parent

	if (first < 0 || first + count > container.childCount) return

	const place = ({ index, offset }: BlockOffset): number => {
		const block = container.child(first + index)
		const start = $container.posAtIndex(first + index)
		// The move's range start went in at the start of the first block.
		const marker = block.firstChild
		const shift = index === 0 && offset >= 1 && marker?.type === nodes.marker && marker.attrs["kind"] === "moveToRangeStart" ? 1 : 0

		return Math.min(start + offset + shift, start + block.nodeSize - 1)
	}

	session.dispatch(
		session.state.tr
			.setSelection(TextSelection.between(doc.resolve(place(selection.anchor)), doc.resolve(place(selection.head))))
			.setMeta("addToHistory", false)
	)
}

// Word's Hanging Indent and Unhang: the start indent steps to the next default tab stop past both the text and
// the first line (to the previous one, not before the first line), the first line staying put. In twips, the
// character-unit forms switched off as in indent().
function hangingIndent(context: StoryCommandContext, command: Cmd<"paragraph.hangingIndent">): Transaction | null {
	const formats = context.session.formats
	const tab = context.context.model.settings.defaultTabStop
	const step = tab !== undefined && tab > 0 ? tab : 720

	return paragraphProperty<IndentAttrs>(
		context,
		"indent",
		(current, at) => {
			const resolved = formats.paragraph(at.node).props.indent
			const first = resolved.start + resolved.firstLine
			let start: number

			if (command.direction > 0) {
				start = (Math.floor(Math.max(resolved.start, first) / step) + 1) * step
			} else {
				if (resolved.firstLine >= 0) return current

				start = Math.max(first, (Math.ceil(resolved.start / step) - 1) * step)
			}

			if (start > MAX_TWIPS || start < -MAX_TWIPS || start - first > MAX_TWIPS) return current

			const styled = formats.paragraphWith(at.node, { indent: null }).props.indent

			return {
				...without(current, ["startChars", "firstLine", "firstLineChars", "hangingChars"]),
				start,
				hanging: start - first,
				...(styled.startChars === undefined ? {} : { startChars: 0 }),
				...(styled.firstLineChars === undefined ? {} : { hangingChars: 0 })
			}
		},
		[]
	)
}

interface SpacingValue {
	readonly before?: number
	readonly beforeLines?: number
	readonly beforeAutospacing?: boolean
	readonly after?: number
	readonly afterLines?: number
	readonly afterAutospacing?: boolean
	readonly line?: number
	readonly lineRule?: "auto" | "exact" | "atLeast"
}

const EDGES = {
	before: { lines: "beforeLines", auto: "beforeAutospacing" },
	after: { lines: "afterLines", auto: "afterAutospacing" }
} as const

function spacing(context: StoryCommandContext, command: Cmd<"paragraph.spacing"> | Cmd<"paragraph.lineSpacing">): Transaction | null {
	if (command.type === "paragraph.lineSpacing") {
		const { rule, value } = command

		return paragraphProperty<SpacingValue>(context, "spacing", current => ({ ...current, line: value, lineRule: rule }), [
			{ drop: ["line", "lineRule"], holds: f => f.props.spacing.line === value && f.props.spacing.lineRule === rule }
		])
	}

	const formats = context.session.formats
	const styles = context.context.styles
	const amounts = (["before", "after"] as const).flatMap(edge => {
		const amount = command[edge]

		return amount === undefined ? [] : [{ edge, amount, ...EDGES[edge] }]
	})

	return paragraphProperty<SpacingValue>(
		context,
		"spacing",
		(current, at) => {
			let out: Record<string, unknown> = { ...current }
			const { styleId, numId, ilvl } = at.node.attrs
			// Automatic spacing and lines the styles or the list level give would still win over the amount, in a table
			// also those of its style, which the resolver does not see.
			const styled = (
				numId === null && ilvl === null
					? formats.styleParagraph(styleId as string | null)
					: formats.paragraphWith(at.node, { spacing: null })
			).props.spacing

			for (const { edge, amount, lines, auto } of amounts) {
				out = without(out, [lines, auto])
				out[edge] = amount

				if (styled[auto] || (at.cell && styles.tableStylesSpace(auto))) out[auto] = false
				if ((styled[lines] ?? 0) !== 0 || (at.cell && styles.tableStylesSpace(lines))) out[lines] = 0
			}

			return out as SpacingValue
		},
		amounts.map(({ edge, amount, lines, auto }) => ({
			drop: [edge, lines, auto],
			holds: f => f.props.spacing[edge] === amount && (f.props.spacing[lines] ?? 0) === 0 && !f.props.spacing[auto]
		}))
	)
}

// ---- tab stops -----------------------------------------------------------------------------------------

function sameStop(a: TabStop | ResolvedTabStop, b: TabStop): boolean {
	return a.position === b.position && tabKind(a.alignment) === tabKind(b.alignment) && (a.leader ?? "none") === (b.leader ?? "none")
}

function sameTabs(a: readonly TabStop[], b: readonly TabStop[]): boolean {
	return (
		a.length === b.length &&
		a.every((stop, index) => {
			const other = b[index]

			return other !== undefined && stop.alignment === other.alignment && sameStop(stop, other)
		})
	)
}

// A stop the paragraph shows, as w:tab writes it.
function writtenStop(stop: ResolvedTabStop): TabStop {
	return {
		alignment: writtenTabAlignment(stop.alignment),
		position: stop.position,
		leader: stop.leader
	}
}

// paragraph.tabs: per paragraph, the stops it shows (its styles', its list level's and its own) with the
// command's clears and sets applied, written as the paragraph's own w:tabs against what the styles give: a
// stop they give that is gone becomes a "clear" entry, one they give unchanged is left to them. List tabs
// ("num") are not the dialog's stops and survive Clear and Clear All, as they place a list number's text.
// More stops than Word keeps changes nothing.
function tabs(context: StoryCommandContext, command: Cmd<"paragraph.tabs">): Transaction | null {
	const formats = context.session.formats
	const paragraphs = selectedParagraphs(context.state)
	const cleared = new Set(command.clear ?? [])
	const changes = new AttrChanges()

	for (const at of paragraphs) {
		const wanted = new Map<number, TabStop>()

		for (const stop of formats.paragraph(at.node).props.tabs)
			if (stop.alignment === "num" || (command.clearAll !== true && !cleared.has(stop.position)))
				wanted.set(stop.position, writtenStop(stop))

		for (const stop of command.set ?? [])
			wanted.set(stop.position, { alignment: stop.alignment, position: stop.position, leader: stop.leader })

		if (wanted.size > MAX_TAB_STOPS) return null

		const inherited = formats.paragraphWith(at.node, { tabs: null }).props.tabs
		const direct: TabStop[] = []

		for (const stop of inherited) if (!wanted.has(stop.position)) direct.push({ alignment: "clear", position: stop.position })

		for (const stop of wanted.values()) {
			const given = inherited.find(other => other.position === stop.position)

			if (given === undefined || !sameStop(given, stop)) direct.push(stop)
		}

		if (direct.length > MAX_TAB_STOPS) return null

		direct.sort((a, b) => a.position - b.position)

		const own = at.node.attrs["tabs"] as readonly TabStop[] | null
		const source = formats.sourceProps(at.node).tabs
		const value =
			direct.length === 0
				? null
				: own !== null && sameTabs(own, direct)
					? own
					: source !== undefined && sameTabs(source, direct)
						? source
						: Object.freeze(direct)

		changes.set(at.node, at.pos, { tabs: value })
	}

	if (changes.empty) return null

	const tr = context.state.tr

	changes.step(tr)

	return tr
}

// ---- flow, borders and shading -------------------------------------------------------------------------

// What a paragraph's own property becomes for the command's `wanted`: the source's while it says the same (the
// writer keeps its bytes), none where the styles give it (outside tables, whose style the resolver does not
// see), else `wanted`.
function ownValue<T>(wanted: T, source: T | undefined, inherited: T, cell: boolean): T | null {
	if (source === wanted) return wanted

	return !cell && inherited === wanted ? null : wanted
}

function stepped(context: StoryCommandContext, changes: AttrChanges): Transaction | null {
	if (changes.empty) return null

	const tr = context.state.tr

	changes.step(tr)

	return tr
}

// paragraph.flow: the properties given, on each selected paragraph.
function flow(context: StoryCommandContext, command: Cmd<"paragraph.flow">): Transaction | null {
	const formats = context.session.formats
	const flags = PARAGRAPH_FLOW_FLAGS.filter(flag => command[flag] !== undefined)
	const level = command.outlineLevel
	const cleared: Record<string, null> = {}

	for (const flag of flags) cleared[flag] = null

	if (level !== undefined) cleared["outlineLevel"] = null

	const changes = new AttrChanges()

	for (const at of selectedParagraphs(context.state)) {
		const source = formats.sourceProps(at.node)
		const inherited = formats.paragraphWith(at.node, cleared).props
		const attrs: Record<string, unknown> = {}
		// An OpenDocument table has no style giving its paragraphs properties.
		const styled = at.cell && context.context.format !== "odt"

		for (const flag of flags) attrs[flag] = ownValue(command[flag] === true, source[flag], inherited[flag], styled)

		// The resolver gives body text (9) as no level.
		if (level !== undefined) attrs["outlineLevel"] = ownValue(level, source.outlineLevel, inherited.outlineLevel ?? 9, styled)

		changes.set(at.node, at.pos, attrs)
	}

	return stepped(context, changes)
}

// paragraph.leftToRight and paragraph.rightToLeft: the selected paragraphs' w:bidi.
function direction(context: StoryCommandContext, rtl: boolean): Transaction | null {
	const formats = context.session.formats
	const changes = new AttrChanges()

	for (const at of selectedParagraphs(context.state)) {
		const inherited = formats.paragraphWith(at.node, { bidi: null }).props.bidi

		changes.set(at.node, at.pos, { bidi: ownValue(rtl, formats.sourceProps(at.node).bidi, inherited, at.cell) })
	}

	return stepped(context, changes)
}

const BORDER_SIDES = ["top", "start", "bottom", "end", "between", "bar"] as const
// A side the styles give taken away (§17.3.4: nil, no border).
const NIL_BORDER: BorderProps = Object.freeze({ style: "nil" })

function sameBorder(a: BorderProps | undefined, b: BorderProps | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.style === b.style &&
			a.size === b.size &&
			a.space === b.space &&
			a.val === b.val &&
			a.themeColor === b.themeColor &&
			a.themeTint === b.themeTint &&
			a.themeShade === b.themeShade &&
			a.shadow === b.shadow &&
			a.frame === b.frame)
	)
}

function sameBorders(a: ParagraphBordersProps, b: ParagraphBordersProps): boolean {
	return BORDER_SIDES.every(side => sameBorder(a[side], b[side]))
}

// paragraph.borders: each side given gets its border, or none (a side the styles give is switched off). One the
// document's format does not hold gets no border, nor a nil one: it is only taken away.
function borders(context: StoryCommandContext, command: Cmd<"paragraph.borders">): Transaction | null {
	const formats = context.session.formats
	const held = paragraphBorderSides(context.context)
	const changes = new AttrChanges()

	for (const at of selectedParagraphs(context.state)) {
		const current = at.node.attrs["borders"] as ParagraphBordersProps | null
		const inherited = formats.paragraphWith(at.node, { borders: null }).props.borders
		const own: { -readonly [Side in keyof ParagraphBordersProps]: BorderProps } = { ...current }

		for (const side of DOCX_PARAGRAPH_BORDER_SIDES) {
			const wanted = command[side]

			if (wanted === undefined || (wanted !== null && !held.includes(side))) continue

			if (wanted !== null) {
				own[side] = Object.freeze({ style: wanted.style, size: wanted.size, space: wanted.space, val: wanted.color })
			} else if (held.includes(side) && (at.cell || inherited?.[side] !== undefined)) {
				own[side] = NIL_BORDER
			} else {
				delete own[side]
			}
		}

		const source = formats.sourceProps(at.node).borders
		const value = BORDER_SIDES.every(side => own[side] === undefined)
			? null
			: current !== null && sameBorders(current, own)
				? current
				: source !== undefined && sameBorders(source, own)
					? source
					: Object.freeze(own)

		changes.set(at.node, at.pos, { borders: value })
	}

	return stepped(context, changes)
}

const AUTO: ColorProps = Object.freeze({ val: "auto" })
// No fill over one the styles give: Word's No Color.
const NO_FILL: ShadingProps = Object.freeze({ pattern: "clear", color: AUTO, fill: AUTO })

function sameColorProps(a: ColorProps | undefined, b: ColorProps | undefined): boolean {
	return (
		a === b ||
		(a !== undefined &&
			b !== undefined &&
			a.val === b.val &&
			a.themeColor === b.themeColor &&
			a.themeTint === b.themeTint &&
			a.themeShade === b.themeShade)
	)
}

function sameShading(a: ShadingProps, b: ShadingProps): boolean {
	return a.pattern === b.pattern && sameColorProps(a.color, b.color) && sameColorProps(a.fill, b.fill)
}

// paragraph.shading: the selected paragraphs' background (a clear pattern over the fill).
function shading(context: StoryCommandContext, command: Cmd<"paragraph.shading">): Transaction | null {
	const formats = context.session.formats
	const fill = fillOf(context.context, command)
	const wanted: ShadingProps | null = fill === null ? null : Object.freeze({ pattern: "clear", color: AUTO, fill: Object.freeze(fill) })
	const changes = new AttrChanges()

	for (const at of selectedParagraphs(context.state)) {
		const current = at.node.attrs["shading"] as ShadingProps | null
		const source = formats.sourceProps(at.node).shading
		const value = wanted ?? (!at.cell && formats.paragraphWith(at.node, { shading: null }).props.shading === undefined ? null : NO_FILL)

		changes.set(at.node, at.pos, {
			shading:
				value === null
					? null
					: current !== null && sameShading(current, value)
						? current
						: source !== undefined && sameShading(source, value)
							? source
							: value
		})
	}

	return stepped(context, changes)
}

function paragraphReset(context: DocxEditContext, tr: Transaction, paragraphs: readonly ParagraphAt[]): void {
	const reset: Record<string, unknown> = {}

	for (const name of PARAGRAPH_ATTRS) reset[name] = null

	// Clear All Formatting gives paragraphs Normal.
	reset["styleId"] = normalStyleId(context)

	setAttrs(tr, paragraphs, () => reset)
}

// Sets on each paragraph what `attrs` gives it, as one step.
function setAttrs(
	tr: Transaction,
	paragraphs: readonly ParagraphAt[],
	attrs: (at: ParagraphAt) => Readonly<Record<string, unknown>>
): void {
	const changes = new AttrChanges()

	for (const at of paragraphs) changes.set(at.node, at.pos, attrs(at))

	changes.step(tr)
}

// Word's Clear All Formatting: direct character formatting goes (the language stays) and the paragraphs
// become Normal paragraphs without direct properties or list.
function clearAll(context: StoryCommandContext): Transaction | null {
	const state = context.state

	if (state.selection.empty) {
		const $from = state.selection.$from

		if ($from.parent.type !== nodes.paragraph) return null

		const current = caretMarks(state, context.session.formats)
		const tr = state.tr

		paragraphReset(context.context, tr, [{ node: $from.parent, pos: $from.before(), cell: false }])

		// Last: a step clears the stored marks.
		return tr.setStoredMarks(PLAIN.addToSet(current.filter(mark => !CLEARED_TYPES.includes(mark.type))))
	}

	const tr = state.tr

	changeMarkSets(tr, runPieces(state), CLEARED_TYPES, () => ONLY_PLAIN, PLAIN)
	paragraphReset(context.context, tr, selectedParagraphs(state))

	return tr.docChanged ? tr : null
}

// ---- format painter ------------------------------------------------------------------------------------

// The id (RunBases) of the source w:rPr content is formatted with, -1 for none.
function baseOf(marksOf: readonly Mark[]): number {
	return (marks.run.isInSet(marksOf)?.attrs["base"] as number | undefined) ?? -1
}

// format.copy: the formatting of the selection's first content (or the caret's), and its paragraph's when the
// paragraph mark is in the selection (nothing selected, a selection past the paragraph's end, or all of it).
// The run's source w:rPr goes with it (the base of its run mark), so properties without marks go too.
function copyFormat(context: DocumentCommandContext, sticky: boolean): boolean {
	const state = context.session.state
	const { $from, $to, empty } = state.selection
	const first = empty ? undefined : runPieces(state)[0]
	const source = first?.node.marks ?? caretMarks(state, context.session.formats)
	const paragraph = first?.paragraph ?? ($from.parent.type === nodes.paragraph ? $from.parent : undefined)

	if (paragraph === undefined) return false

	const whole = $from.parent === $to.parent && $from.parentOffset === 0 && $to.parentOffset === $to.parent.content.size
	const attrs: Record<string, unknown> = {}

	for (const name of PARAGRAPH_ATTRS) attrs[name] = paragraph.attrs[name]

	context.editor.setPainter({
		marks: source.filter(mark => PAINTED_TYPES.includes(mark.type)),
		paragraph: empty || $from.parent !== $to.parent || whole ? attrs : null,
		sticky
	})

	return true
}

// format.paste: the painted content becomes formatted exactly as the painter's: written from the painter's
// source w:rPr with its marks (as pasted text is: a run without a source of its own, keeping the base), so
// every property goes, with and without a mark. A base holding a tracked formatting change is not copied (its
// revision belongs to the source text), nor one whose bytes would not read the same in this story's part:
// then the marks alone. Content with a tracked formatting change keeps it and its own base (the w:rPrChange
// lives there): only its properties are painted. Its paragraph formatting (when it carries any) goes to the
// paragraphs. The painter turns off after one paste unless sticky.
function pasteFormat(context: DocumentCommandContext): boolean {
	const painter = context.editor.painter
	const session = context.session

	if (painter === undefined) return false

	const state = session.state
	const id = baseOf(painter.marks)
	const painted = id < 0 ? undefined : session.context.bases.get(id)
	const base = painted === undefined || painted.props.change !== undefined || !baseFits(painted, session.story.part.document) ? -1 : id
	let properties: readonly Mark[] = []

	for (const mark of painter.marks) if (PROPERTY_TYPES.includes(mark.type)) properties = mark.addToSet(properties)

	const withRun = marks.run.create({ src: NO_SOURCE, base }).addToSet(properties)
	const word = state.selection.empty ? wordAround(state) : undefined
	const tr = state.tr
	// What is typed next takes, at a caret outside a word.
	let next: readonly Mark[] | undefined

	if (state.selection.empty && word === undefined) {
		if (state.selection.$from.parent.type !== nodes.paragraph) return false

		const current = caretMarks(state, context.session.formats)
		// What is typed next is new text: no part of another formatting revision.
		next = current.filter(mark => !PAINTED_TYPES.includes(mark.type) && mark.type !== marks.format_change)

		for (const mark of withRun) next = mark.addToSet(next)
	} else {
		changeMarkSets(
			tr,
			runPieces(state, word === undefined ? undefined : [word]),
			PAINTED_TYPES,
			piece => {
				if (marks.format_change.isInSet(piece.node.marks) === undefined) return withRun

				const own = marks.run.isInSet(piece.node.marks)

				return own === undefined ? properties : own.addToSet(properties)
			},
			PLAIN
		)
	}

	const paragraph = painter.paragraph

	if (paragraph !== null) setAttrs(tr, selectedParagraphs(state), () => paragraph)

	// Last: a step clears the stored marks.
	if (next !== undefined) tr.setStoredMarks(next)

	const done = session.dispatch(tr)

	if (done && !painter.sticky) context.editor.setPainter(undefined)

	return done
}

function painterEnabled(context: DocumentCommandContext): boolean {
	return !context.session.readOnly && touchesParagraph(context.session.state)
}

const COPY: DocumentCommandHandler<"format.copy"> = {
	enabled: painterEnabled,
	run: (context, command) => copyFormat(context, command.sticky === true)
}

const PASTE: DocumentCommandHandler<"format.paste"> = {
	enabled: context => context.editor.painter !== undefined && painterEnabled(context),
	run: pasteFormat
}

// ---- handlers ------------------------------------------------------------------------------------------

function runHandler<T extends FormattingCommand["type"]>(
	plan: (context: StoryCommandContext, command: Cmd<T>) => readonly MarkChange[] | ((ats: readonly RunAt[]) => readonly MarkChange[])
): StoryCommandHandler<T> {
	return {
		enabled: writable,
		run(context, command) {
			const changes = plan(context, command as Cmd<T>)

			return runCommand(context, typeof changes === "function" ? changes : () => changes)
		}
	}
}

function storyHandler<T extends FormattingCommand["type"]>(
	run: (context: StoryCommandContext, command: Cmd<T>) => StoryCommandResult,
	enabled: (context: StoryCommandContext) => boolean = writable
): StoryCommandHandler<T> {
	return { enabled, run: (context, command) => run(context, command as Cmd<T>) }
}

const step = (up: boolean): MarkChange => ({ type: marks.size, next: at => sizeMark(at, steppedSize(at.values.size, up)) })
// font.growPoint and font.shrinkPoint: one point, within the sizes Word accepts.
const pointStep = (up: boolean): MarkChange => ({
	type: marks.size,
	next: at => sizeMark(at, Math.min(MAX_HALF_POINTS, Math.max(SMALL_STEP, at.values.size + (up ? SMALL_STEP : -SMALL_STEP))))
})

export const FORMATTING_HANDLERS: FeatureHandlers = {
	story: {
		"format.superscript": runHandler(() => vertAlign("superscript")),
		"format.subscript": runHandler(() => vertAlign("subscript")),
		"format.doubleStrike": runHandler(() => toggleValue("doubleStrike", "strike")),
		"format.smallCaps": runHandler(() => toggleValue("smallCaps", "caps")),
		"format.allCaps": runHandler(() => toggleValue("caps", "smallCaps")),
		"format.doubleUnderline": runHandler(() => doubleUnderline),
		"format.changeCase": storyHandler<"format.changeCase">((context, command) => changeCase(context, command.mode)),
		"format.hidden": runHandler(() => toggleValue("vanish")),
		"format.clearAll": storyHandler(clearAll),
		"font.family": runHandler<"font.family">((context, command) => [fontChange(context.context, command.family)]),
		"font.size": runHandler<"font.size">((_context, command) => [{ type: marks.size, next: at => sizeMark(at, command.halfPoints) }]),
		"font.grow": runHandler(() => [step(true)]),
		"font.shrink": runHandler(() => [step(false)]),
		"font.growPoint": runHandler(() => [pointStep(true)]),
		"font.shrinkPoint": runHandler(() => [pointStep(false)]),
		"font.spacing": runHandler<"font.spacing">((_context, command) => [numberChange("spacing", command.twips)]),
		"font.set": runHandler<"font.set">((context, command) => fontSet(context.context, command)),
		"color.text": runHandler<"color.text">((context, command) => [colorChange(context.context, command.color)]),
		"color.highlight": runHandler<"color.highlight">((context, command) => highlightChanges(context.context, command.name)),
		"paragraph.indent": storyHandler(indent),
		"paragraph.hangingIndent": storyHandler(hangingIndent),
		"paragraph.move": storyHandler(moveParagraphs),
		"paragraph.tabs": storyHandler<"paragraph.tabs">(tabs, writable),
		"paragraph.spacing": storyHandler<"paragraph.spacing">(spacing, writable),
		"paragraph.lineSpacing": storyHandler<"paragraph.lineSpacing">(spacing, writable),
		"paragraph.flow": storyHandler(flow),
		"paragraph.leftToRight": storyHandler(context => direction(context, false)),
		"paragraph.rightToLeft": storyHandler(context => direction(context, true)),
		"language.set": runHandler<"language.set">((_context, command) =>
			command.language === undefined
				? [noProofChange(command.noProof)]
				: command.noProof === undefined
					? [languageChange(command.language)]
					: [languageChange(command.language), noProofChange(command.noProof)]
		),
		"paragraph.borders": storyHandler(borders),
		"paragraph.shading": storyHandler(shading)
	},
	document: {
		"format.copy": COPY,
		"format.paste": PASTE
	}
}
