import {
	DOCX_LIST_ALIGNMENTS,
	DOCX_LIST_NUMBER_FORMATS,
	LIST_LEVELS,
	listLibraryOf,
	type DocxListAlignment,
	type DocxListLevelDefinition,
	type DocxListLibrary
} from "../listLibrary"
import { MAX_TWIPS, choiceArg, field, hasControl, intArg, optional, stringArg, type DocxCommandInfo, type DocxCommandParser } from "./base"

// List formats and numbering beyond the base list toggles: a Bullets, Numbering or Multilevel list library
// format (`list.library`), Restart at 1 and Set Numbering Value (`list.restart`, a w:num restarting at the item:
// ECMA-376 §17.9.27 w:startOverride) and Continue Numbering (`list.continue`, the item and the rest of its list
// joining the list before it), and a list format of the user's own (`list.define`: Define New Bullet or Number
// Format, one level, applied as a one-level library format is; Define New Multilevel List, every level). A
// defined bullet may be a picture (w:numPicBullet, ECMA-376 §17.9.20): a media handle, its character shown where
// the picture is not.

export {
	DOCX_BULLET_LIBRARY,
	DOCX_MULTILEVEL_LIBRARY,
	DOCX_NUMBER_LIBRARY,
	DOCX_LIST_ALIGNMENTS,
	DOCX_LIST_NUMBER_FORMATS,
	docxListMarkerSample,
	LIST_LEVELS as DOCX_LIST_LEVELS,
	type DocxBulletLibrary,
	type DocxListAlignment,
	type DocxListLevelDefinition,
	type DocxListNumberFormat,
	type DocxListLibrary,
	type DocxMultilevelLibrary,
	type DocxNumberLibrary
} from "../listLibrary"

// Word's Set Numbering Value takes 0 to 32767.
export const MAX_LIST_VALUE = 32767

// A number's text (w:lvlText) as Word's dialogs take it; a bullet is one character (a surrogate pair, or one with
// a variation selector, counts as one).
export const MAX_LIST_TEXT = 32
const MAX_BULLET_TEXT = 4

// Whether `text` can be part of a level's text: no control character or lone surrogate (XML cannot hold them), no
// % (it stands for a level's number).
export function docxListTextAllowed(text: string): boolean {
	return !hasControl(text) && !text.includes("%")
}

// Whether `text` is a bullet: one code point, optionally followed by one variation selector (U+FE00-FE0F,
// U+E0100-E01EF).
export function docxBulletText(text: string): boolean {
	if (text === "" || text.length > MAX_BULLET_TEXT || !docxListTextAllowed(text)) return false

	const first = text.codePointAt(0) ?? 0
	const rest = text.slice(first > 0xffff ? 2 : 1)

	if (rest === "") return true

	const selector = rest.codePointAt(0) ?? 0

	return (
		rest.length === (selector > 0xffff ? 2 : 1) &&
		((selector >= 0xfe00 && selector <= 0xfe0f) || (selector >= 0xe0100 && selector <= 0xe01ef))
	)
}

// A defined level's indents, twips.
export const MAX_LIST_INDENT = MAX_TWIPS

export type ListCommand =
	| { readonly type: "list.library"; readonly format: DocxListLibrary }
	// One level (applied at the selection's level, %1 standing for its number), or LIST_LEVELS of them.
	| { readonly type: "list.define"; readonly levels: readonly DocxListLevelDefinition[] }
	// `value`: the item's number (Set Numbering Value); without it the level's start (Restart at 1).
	| { readonly type: "list.restart"; readonly value?: number }
	| { readonly type: "list.continue" }

const story = { write: true, scope: "story", group: "list" } as const

export const LIST_COMMANDS: readonly DocxCommandInfo<ListCommand["type"]>[] = [
	{ type: "list.library", labelKey: "docx.list.library", icon: "list-library", input: "choice", ...story },
	{ type: "list.define", labelKey: "docx.list.define", icon: "list-define", ...story },
	{ type: "list.restart", labelKey: "docx.list.restart", icon: "list-restart", ...story },
	{ type: "list.continue", labelKey: "docx.list.continue", icon: "list-continue", ...story }
]

const NUMBER_FORMATS: ReadonlySet<string> = new Set(DOCX_LIST_NUMBER_FORMATS)
const ALIGNMENTS: ReadonlySet<string> = new Set(DOCX_LIST_ALIGNMENTS)
const PLACEHOLDER = /%(.?)/gu

// The highest level number a number's text refers to (%1..%9), 0 for none; undefined when a % stands for none.
function highestPlaceholder(text: string): number | undefined {
	let highest = 0

	for (const match of text.matchAll(PLACEHOLDER)) {
		const digit = match[1] ?? ""

		if (digit < "1" || digit > "9" || digit.length !== 1) return undefined

		highest = Math.max(highest, Number(digit))
	}

	return highest
}

// Level `level` of a definition (`oneLevel`: its %1 is the number of the level it is applied at).
function levelDefinition(value: unknown, level: number, oneLevel: boolean): DocxListLevelDefinition | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined

	const bullet = field(value, "format") === "bullet"
	const format = bullet ? "bullet" : choiceArg<DocxListLevelDefinition["format"]>(value, "format", NUMBER_FORMATS)
	const text = stringArg(value, "text", bullet ? MAX_BULLET_TEXT : MAX_LIST_TEXT, bullet ? 1 : 0)
	const start = intArg(value, "start", 0, MAX_LIST_VALUE)
	const jc = choiceArg<DocxListAlignment>(value, "jc", ALIGNMENTS)
	const left = optional(value, "left", (v, key) => intArg(v, key, 0, MAX_LIST_INDENT))
	const hanging = optional(value, "hanging", (v, key) => intArg(v, key, 0, MAX_LIST_INDENT))
	// A picture bullet's picture: a media handle the host registered.
	const picture = optional(value, "picture", (v, key) => intArg(v, key, 1, Number.MAX_SAFE_INTEGER))

	if (format === undefined || text === undefined || start === undefined || jc === undefined || !left.ok || !hanging.ok || !picture.ok)
		return undefined
	if (bullet ? !docxBulletText(text) : hasControl(text) || picture.value !== undefined) return undefined

	if (!bullet) {
		const highest = highestPlaceholder(text)
		const own = oneLevel ? 1 : level + 1

		// A number refers to its own level and those above it; a numbered level shows its own number.
		if (highest === undefined || highest > own || (format !== "none" && !text.includes(`%${own}`))) return undefined
	}

	return {
		format,
		text,
		start,
		jc,
		...(left.value === undefined ? {} : { left: left.value }),
		...(hanging.value === undefined ? {} : { hanging: hanging.value }),
		...(picture.value === undefined ? {} : { picture: picture.value })
	}
}

export const parseListCommand: DocxCommandParser<ListCommand> = (type, value) => {
	switch (type) {
		case "list.define": {
			const levels = field(value, "levels")

			if (!Array.isArray(levels) || (levels.length !== 1 && levels.length !== LIST_LEVELS)) return undefined

			const out: DocxListLevelDefinition[] = []

			for (const [level, entry] of levels.entries()) {
				const definition = levelDefinition(entry, level, levels.length === 1)

				if (definition === undefined) return undefined

				out.push(definition)
			}

			return { type, levels: out }
		}
		case "list.library": {
			const format = listLibraryOf(field(value, "format"))

			return format === undefined ? undefined : { type, format }
		}
		case "list.restart": {
			const start = optional(value, "value", (v, key) => intArg(v, key, 0, MAX_LIST_VALUE))

			if (!start.ok) return undefined

			return start.value === undefined ? { type } : { type, value: start.value }
		}
		case "list.continue":
			return { type }
	}
}
