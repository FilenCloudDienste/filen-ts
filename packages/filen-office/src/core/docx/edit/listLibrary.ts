// The list definitions commands create: Word's default nine-level bulleted and numbered lists, and the
// formats of its Bullet, Numbering and Multilevel list libraries. One table for the numbering part a save
// writes and for the markers the reflowed view shows before that.

import { formatNumber } from "../numbering/formats"

export type ListKind = "bullet" | "numbered"

// A first level AutoFormat took from a typed number ("3. ", "b) ").
export interface ListStart {
	readonly format: "decimal" | "lowerLetter" | "upperLetter" | "lowerRoman" | "upperRoman"
	readonly suffix: "." | ")"
	readonly start: number
}

// Bullet library glyphs (the bulleted list's level 0 by default, levels 1-2 after it).
export const DOCX_BULLET_LIBRARY = ["disc", "circle", "square", "diamond", "arrow", "check", "dash"] as const

export type DocxBulletLibrary = (typeof DOCX_BULLET_LIBRARY)[number]

// Numbering library formats of one level.
export const DOCX_NUMBER_LIBRARY = [
	"decimalPeriod",
	"decimalParen",
	"upperRomanPeriod",
	"upperLetterPeriod",
	"lowerLetterParen",
	"lowerLetterPeriod",
	"lowerRomanPeriod"
] as const

export type DocxNumberLibrary = (typeof DOCX_NUMBER_LIBRARY)[number]

// Multilevel list library definitions: every level defined ("1) a) i)", outline numbering "1. 1.1. 1.1.1.").
export const DOCX_MULTILEVEL_LIBRARY = ["outlineParen", "outlineDecimal"] as const

export type DocxMultilevelLibrary = (typeof DOCX_MULTILEVEL_LIBRARY)[number]

export type DocxListLibrary = DocxBulletLibrary | DocxNumberLibrary | DocxMultilevelLibrary

// Number formats a defined level takes (ST_NumberFormat), as Word's Define New Number Format offers them.
export const DOCX_LIST_NUMBER_FORMATS = [
	"decimal",
	"decimalZero",
	"upperRoman",
	"lowerRoman",
	"upperLetter",
	"lowerLetter",
	"ordinal",
	"cardinalText",
	"ordinalText",
	"none"
] as const

export type DocxListNumberFormat = (typeof DOCX_LIST_NUMBER_FORMATS)[number]

// w:lvlJc of a defined level.
export const DOCX_LIST_ALIGNMENTS = ["left", "center", "right"] as const

export type DocxListAlignment = (typeof DOCX_LIST_ALIGNMENTS)[number]

// A level of a list a user defines (Define New Bullet, Number Format, Multilevel List).
export interface DocxListLevelDefinition {
	// "bullet", or the number's format.
	readonly format: "bullet" | DocxListNumberFormat
	// A bullet's character, or the number's text (w:lvlText): %1..%9 stand for the levels' numbers. In a one-level
	// definition %1 stands for the number of the level it is applied at.
	readonly text: string
	readonly start: number
	readonly jc: DocxListAlignment
	// Twips; without them the level's default indents.
	readonly left?: number
	readonly hanging?: number
	// A picture bullet: the media handle of its picture (DocxMediaStore); `text` is then the character shown
	// where the picture is not.
	readonly picture?: number
}

// A library format applied to a list: the level a one-level format defines (the others are the default list's).
export interface ListLibraryChoice {
	readonly id: DocxListLibrary
	readonly level: number
}

// A one-level definition applied to a list at `level`.
export interface ListDefinedChoice {
	readonly id: "defined"
	readonly level: number
	readonly definition: DocxListLevelDefinition
}

export type ListLevelChoice = ListLibraryChoice | ListDefinedChoice

// What a list a command creates is defined as (NewList without what the numbering instance holds).
export interface ListDefinition {
	readonly kind: ListKind
	readonly first?: ListStart
	readonly library?: ListLevelChoice
	// A multilevel definition: every level's (LIST_LEVELS of them).
	readonly defined?: readonly DocxListLevelDefinition[]
}

// One level of a definition, as a w:lvl writes it.
export interface ListLevel {
	// ST_NumberFormat.
	readonly format: string
	// w:lvlText: %1..%9 stand for the levels' numbers; a bullet's glyph as its font encodes it.
	readonly text: string
	readonly start: number
	readonly jc: DocxListAlignment
	readonly left: number
	readonly hanging: number
	// The bullet's font (a symbol font's glyph codes are in its private-use range), and the glyph as Unicode.
	readonly font?: string
	readonly glyph?: string
	// A picture bullet's media handle.
	readonly picture?: number
}

export const LIST_LEVELS = 9

interface Bullet {
	readonly text: string
	readonly font: string
	readonly glyph: string
}

const BULLETS: Readonly<Record<DocxBulletLibrary, Bullet>> = {
	disc: { text: "", font: "Symbol", glyph: "•" },
	circle: { text: "o", font: "Courier New", glyph: "o" },
	square: { text: "", font: "Wingdings", glyph: "▪" },
	diamond: { text: "", font: "Wingdings", glyph: "❖" },
	arrow: { text: "", font: "Wingdings", glyph: "➢" },
	check: { text: "", font: "Wingdings", glyph: "✓" },
	dash: { text: "–", font: "Calibri", glyph: "–" }
}

// Word's default bulleted list: disc, circle, square, repeated.
const DEFAULT_BULLETS: readonly DocxBulletLibrary[] = ["disc", "circle", "square"]
const DEFAULT_NUMBERS = ["decimal", "lowerLetter", "lowerRoman"] as const

const NUMBERS: Readonly<Record<DocxNumberLibrary, { readonly format: string; readonly suffix: string }>> = {
	decimalPeriod: { format: "decimal", suffix: "." },
	decimalParen: { format: "decimal", suffix: ")" },
	upperRomanPeriod: { format: "upperRoman", suffix: "." },
	upperLetterPeriod: { format: "upperLetter", suffix: "." },
	lowerLetterParen: { format: "lowerLetter", suffix: ")" },
	lowerLetterPeriod: { format: "lowerLetter", suffix: "." },
	lowerRomanPeriod: { format: "lowerRoman", suffix: "." }
}

// Word's "1) a) i)" multilevel list: the levels' formats and texts, half-inch steps.
const PAREN_LEVELS: readonly (readonly [string, string])[] = [
	["decimal", "%1)"],
	["lowerLetter", "%2)"],
	["lowerRoman", "%3)"],
	["decimal", "(%4)"],
	["lowerLetter", "(%5)"],
	["lowerRoman", "(%6)"],
	["decimal", "%7."],
	["lowerLetter", "%8."],
	["lowerRoman", "%9."]
]

// Word's "1. 1.1. 1.1.1." multilevel list: each level's hanging indent fits its longer number.
const OUTLINE_INDENTS: readonly (readonly [number, number])[] = [
	[360, 360],
	[792, 432],
	[1224, 504],
	[1728, 648],
	[2232, 792],
	[2736, 936],
	[3240, 1080],
	[3744, 1224],
	[4320, 1440]
]

const BULLET_IDS: ReadonlySet<string> = new Set(DOCX_BULLET_LIBRARY)
const NUMBER_IDS: ReadonlySet<string> = new Set(DOCX_NUMBER_LIBRARY)
const MULTILEVEL_IDS: ReadonlySet<string> = new Set(DOCX_MULTILEVEL_LIBRARY)

// The list kind a library format makes.
export function libraryKind(id: DocxListLibrary): ListKind {
	return BULLET_IDS.has(id) ? "bullet" : "numbered"
}

// The list kind a defined level makes.
export function definedKind(definition: DocxListLevelDefinition): ListKind {
	return definition.format === "bullet" ? "bullet" : "numbered"
}

// The list kind a level format makes.
export function choiceKind(choice: ListLevelChoice): ListKind {
	return choice.id === "defined" ? definedKind(choice.definition) : libraryKind(choice.id)
}

// A level format as a key (what the numbering planned depends on).
export function choiceKey(choice: ListLevelChoice): string {
	return choice.id === "defined" ? `${definitionKey(choice.definition)}@${choice.level}` : `${choice.id}@${choice.level}`
}

export function definitionKey(definition: DocxListLevelDefinition): string {
	return JSON.stringify([
		definition.format,
		definition.text,
		definition.start,
		definition.jc,
		definition.left ?? null,
		definition.hanging ?? null,
		definition.picture ?? null
	])
}

// A defined level as level `level` writes it: a one-level definition's %1 as that level's number.
function definedLevel(definition: DocxListLevelDefinition, level: number, oneLevel: boolean): ListLevel {
	const bullet = definition.format === "bullet"

	return {
		format: definition.format,
		text: oneLevel && !bullet ? definition.text.replaceAll("%1", `%${level + 1}`) : definition.text,
		start: definition.start,
		jc: definition.jc,
		left: definition.left ?? 720 * (level + 1),
		hanging: definition.hanging ?? 360,
		...(bullet ? { glyph: definition.text } : {}),
		...(bullet && definition.picture !== undefined ? { picture: definition.picture } : {})
	}
}

// Adds the pictures the levels of `lists` show (picture bullets' media handles) to `out`.
export function listPictures(lists: Iterable<ListDefinition & { readonly levels?: readonly ListLevelChoice[] }>, out: Set<number>): void {
	const add = (definition: DocxListLevelDefinition): void => {
		if (definition.picture !== undefined) out.add(definition.picture)
	}

	for (const list of lists) {
		if (list.library?.id === "defined") add(list.library.definition)

		for (const level of list.levels ?? []) if (level.id === "defined") add(level.definition)
		for (const definition of list.defined ?? []) add(definition)
	}
}

export function multilevelLibrary(id: DocxListLibrary): id is DocxMultilevelLibrary {
	return MULTILEVEL_IDS.has(id)
}

function bulletLevel(bullet: Bullet, level: number): ListLevel {
	return {
		format: "bullet",
		text: bullet.text,
		start: 1,
		jc: "left",
		left: 720 * (level + 1),
		hanging: 360,
		font: bullet.font,
		glyph: bullet.glyph
	}
}

function numberLevel(format: string, suffix: string, start: number, level: number): ListLevel {
	const roman = format === "lowerRoman" || format === "upperRoman"

	// Word right-aligns its roman levels, hanging 180 so the numeral ends 180 before the text.
	return {
		format,
		text: `%${level + 1}${suffix}`,
		start,
		jc: roman ? "right" : "left",
		left: 720 * (level + 1),
		hanging: roman ? 180 : 360
	}
}

// Level `level` (0-8) of a list definition.
export function listLevel(list: ListDefinition, level: number): ListLevel {
	const library = list.library
	const defined = list.defined?.[level]

	if (defined !== undefined) return definedLevel(defined, level, false)
	if (library?.id === "defined") {
		if (library.level === level) return definedLevel(library.definition, level, true)
	} else if (library !== undefined && multilevelLibrary(library.id)) {
		if (library.id === "outlineDecimal") {
			const [left, hanging] = OUTLINE_INDENTS[level] ?? [360, 360]
			let text = ""

			for (let k = 1; k <= level + 1; k++) text += `%${k}.`

			return { format: "decimal", text, start: 1, jc: "left", left, hanging }
		}

		const [format, text] = PAREN_LEVELS[level] ?? ["decimal", "%1)"]

		return { format, text, start: 1, jc: "left", left: 360 * (level + 1), hanging: 360 }
	}

	const own = library !== undefined && library.id !== "defined" && library.level === level ? library.id : undefined

	if (list.kind === "bullet") {
		const id = own !== undefined && BULLET_IDS.has(own) ? (own as DocxBulletLibrary) : (DEFAULT_BULLETS[level % 3] ?? "disc")

		return bulletLevel(BULLETS[id], level)
	}

	if (own !== undefined && NUMBER_IDS.has(own)) {
		const number = NUMBERS[own as DocxNumberLibrary]

		return numberLevel(number.format, number.suffix, 1, level)
	}

	const first = level === 0 ? list.first : undefined

	return numberLevel(first?.format ?? DEFAULT_NUMBERS[level % 3] ?? "decimal", first?.suffix ?? ".", first?.start ?? 1, level)
}

// A list library id from untrusted input.
export function listLibraryOf(value: unknown): DocxListLibrary | undefined {
	return typeof value === "string" && (BULLET_IDS.has(value) || NUMBER_IDS.has(value) || MULTILEVEL_IDS.has(value))
		? (value as DocxListLibrary)
		: undefined
}

const LEVEL_NUMBER = /%([1-9])/gu

// What level `level` of a definition shows on its `count`-th item (0: its first), the levels above it at their
// first numbers: a dialog's preview. In a one-level definition %1 is its own number.
export function docxListMarkerSample(levels: readonly DocxListLevelDefinition[], level: number, count: number): string {
	const own = levels[level]

	if (own === undefined || own.format === "bullet") return own?.text ?? ""

	return own.text.replace(LEVEL_NUMBER, (_match, digit: string) => {
		const at = Number(digit) - 1
		const definition = levels[at]

		if (definition === undefined || definition.format === "bullet") return ""

		return formatNumber(at === level ? definition.start + count : definition.start, definition.format)
	})
}
