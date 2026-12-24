import {
	MAX_TWIPS,
	boolArg,
	choiceArg,
	field,
	hexArg,
	intArg,
	stringArg,
	type DocxAlignment,
	type DocxCommandInfo,
	type DocxCommandParser
} from "./base"
import { MAX_HALF_POINTS, nameArg, type DocxLineSpacingRule } from "./formatting"

// The document's own styles (ECMA-376 Part 1 §17.7): applying any paragraph or character style it defines, and
// creating or changing a style's definition (Word's New Style and Modify Style, LibreOffice's New Style from
// Selection and Edit Style). Definitions change for the whole document and undo as one edit.

export type DocxStyleKind = "paragraph" | "character"

export interface DocxStyleLineSpacing {
	readonly rule: DocxLineSpacingRule
	// "auto": 240ths of a line; else twips.
	readonly value: number
}

// What a style defines of its own. For every property, undefined leaves the style's definition as it is and null
// takes it out (the style then has it from the style it is based on).
export interface DocxStyleFormat {
	readonly font?: string | null
	// Half-points.
	readonly size?: number | null
	readonly bold?: boolean | null
	readonly italic?: boolean | null
	readonly underline?: boolean | null
	readonly strike?: boolean | null
	// "RRGGBB", or "auto" for the automatic colour, also over a base that has one.
	readonly color?: string | null
	// Paragraph styles only.
	readonly align?: DocxAlignment | null
	// Twips.
	readonly spaceBefore?: number | null
	readonly spaceAfter?: number | null
	readonly lineSpacing?: DocxStyleLineSpacing | null
}

export interface DocxStyleDefinition extends DocxStyleFormat {
	readonly name?: string
	// Style ids; null: none (based on no style; the next paragraph keeps the style).
	readonly basedOn?: string | null
	// Paragraph styles only.
	readonly next?: string | null
}

export type StyleCommand =
	// Any paragraph or character style the document defines, by id.
	| { readonly type: "style.apply"; readonly styleId: string }
	// A new style with `definition`, applied to the selection.
	| {
			readonly type: "style.create"
			readonly kind: DocxStyleKind
			readonly name: string
			readonly definition: DocxStyleDefinition
	  }
	| { readonly type: "style.modify"; readonly styleId: string; readonly definition: DocxStyleDefinition }

export const STYLE_COMMANDS: readonly DocxCommandInfo<StyleCommand["type"]>[] = [
	{ type: "style.apply", labelKey: "docx.style.apply", icon: "paragraph-style", group: "style", write: true, scope: "story" },
	{ type: "style.create", labelKey: "docx.style.create", icon: "style-new", group: "style", write: true, scope: "document" },
	{ type: "style.modify", labelKey: "docx.style.modify", icon: "style-modify", group: "style", write: true, scope: "document" }
]

// Word keeps style names to 253 characters; style ids are made from them.
export const MAX_STYLE_NAME = 253
const MAX_STYLE_ID = 253
const KINDS = new Set<string>(["paragraph", "character"])
const ALIGNMENTS = new Set<string>(["start", "center", "end", "justify"])
const RULES = new Set<string>(["auto", "exact", "atLeast"])

// A style name: what a name may hold, and no comma (w:aliases separates names with commas, §17.7.4.1).
export function styleNameArg(value: object, key: string): string | undefined {
	const name = nameArg(value, key, MAX_STYLE_NAME)

	return name === undefined || name.includes(",") ? undefined : name.trim()
}

function idArgOf(value: object, key: string): string | undefined {
	const id = stringArg(value, key, MAX_STYLE_ID, 1)

	return id === undefined || nameArg(value, key, MAX_STYLE_ID) === undefined ? undefined : id
}

// An optional property: absent (undefined), null, or a value `parse` accepts; `ok` false for anything else.
function nullable<T>(value: object, key: string, parse: (holder: object, key: string) => T | undefined): { ok: boolean; value?: T | null } {
	const raw = field(value, key)

	if (raw === undefined) return { ok: true }
	if (raw === null) return { ok: true, value: null }

	const parsed = parse(value, key)

	return parsed === undefined ? { ok: false } : { ok: true, value: parsed }
}

function lineSpacingArg(value: object, key: string): DocxStyleLineSpacing | undefined {
	const spacing = field(value, key)

	if (typeof spacing !== "object" || spacing === null) return undefined

	const rule = choiceArg<DocxLineSpacingRule>(spacing, "rule", RULES)
	const amount = rule === undefined ? undefined : intArg(spacing, "value", rule === "auto" ? 1 : 0, rule === "auto" ? 31680 : MAX_TWIPS)

	return rule === undefined || amount === undefined ? undefined : { rule, value: amount }
}

const twips = (holder: object, key: string): number | undefined => intArg(holder, key, 0, MAX_TWIPS)

const PROPERTIES: readonly (readonly [keyof DocxStyleDefinition, (holder: object, key: string) => unknown])[] = [
	["font", (holder, key) => nameArg(holder, key, 31)],
	["size", (holder, key) => intArg(holder, key, 2, MAX_HALF_POINTS)],
	["bold", boolArg],
	["italic", boolArg],
	["underline", boolArg],
	["strike", boolArg],
	["color", (holder, key) => (field(holder, key) === "auto" ? "auto" : hexArg(holder, key))],
	["align", (holder, key) => choiceArg<DocxAlignment>(holder, key, ALIGNMENTS)],
	["spaceBefore", twips],
	["spaceAfter", twips],
	["lineSpacing", lineSpacingArg],
	["basedOn", idArgOf],
	["next", idArgOf]
]

export function parseStyleDefinition(value: unknown): DocxStyleDefinition | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined

	const out: Record<string, unknown> = {}

	for (const [key, parse] of PROPERTIES) {
		const parsed = nullable(value, key, parse)

		if (!parsed.ok) return undefined
		if (parsed.value !== undefined) out[key] = parsed.value
	}

	if (field(value, "name") !== undefined) {
		const name = styleNameArg(value, "name")

		if (name === undefined || name === "") return undefined

		out["name"] = name
	}

	return out as DocxStyleDefinition
}

export const parseStyleCommand: DocxCommandParser<StyleCommand> = (type, value) => {
	switch (type) {
		case "style.apply": {
			const styleId = idArgOf(value, "styleId")

			return styleId === undefined ? undefined : { type, styleId }
		}
		case "style.create": {
			const kind = choiceArg<DocxStyleKind>(value, "kind", KINDS)
			const name = styleNameArg(value, "name")
			const definition = parseStyleDefinition(field(value, "definition") ?? {})

			return kind === undefined || name === undefined || name === "" || definition === undefined
				? undefined
				: { type, kind, name, definition }
		}
		case "style.modify": {
			const styleId = idArgOf(value, "styleId")
			const definition = parseStyleDefinition(field(value, "definition"))

			return styleId === undefined || definition === undefined ? undefined : { type, styleId, definition }
		}
	}
}
