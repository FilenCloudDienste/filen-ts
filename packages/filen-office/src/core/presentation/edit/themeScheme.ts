import { readDrawingColor } from "../../docx/theme/index"
import { partKey } from "../../opc/index"
import { XmlEditor, decodeUtf8, escapeAttribute, parseXml, type XmlDocument } from "../../xml/index"
import { refused, type Deck, type Refused } from "../model"
import { THEME_SCHEME_SLOTS, type ThemeColorScheme, type ThemeFontScheme } from "./ops"

// A theme part's colour and font schemes as the user customised them (Design > Variants > Colors and Fonts): the part
// as it was before (the file's, or the gallery theme's), the schemes in force and the part's bytes with them. The
// renderer reads the bytes the session holds under the part's name; the save writes them (pptx emit/design.ts). An
// entry stays once made (back on the part's own schemes it holds those bytes), so a save after an undo writes the
// part back.

export interface CustomTheme {
	// The model part name ("/ppt/theme/theme1.xml").
	readonly part: string
	readonly base: Uint8Array
	readonly colors: ThemeColorScheme | undefined
	readonly fonts: ThemeFontScheme | undefined
	readonly bytes: Uint8Array
}

const CUSTOM = new WeakMap<Deck, Map<string, CustomTheme>>()
const NONE: ReadonlyMap<string, CustomTheme> = new Map()

export function customThemes(deck: Deck): ReadonlyMap<string, CustomTheme> {
	return CUSTOM.get(deck) ?? NONE
}

export function customTheme(deck: Deck, part: string): CustomTheme | undefined {
	return CUSTOM.get(deck)?.get(partKey(part))
}

export function setCustomTheme(deck: Deck, entry: CustomTheme): void {
	let map = CUSTOM.get(deck)

	if (map === undefined) {
		map = new Map()
		CUSTOM.set(deck, map)
	}

	map.set(partKey(entry.part), entry)
}

// The fingerprint value of the deck's customised themes (presentation touch "themes").
export function customThemesValue(deck: Deck): unknown {
	const map = CUSTOM.get(deck)

	if (map === undefined) return []

	return [...map.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, entry]) => [key, entry.colors, entry.fonts])
}

const HEX = /^[0-9A-F]{6}$/u
// ST_TextTypeface carries no length limit; a family name past this is no font anyone has.
const MAX_TYPEFACE = 256
const MAX_NAME = 256

export function validColorScheme(scheme: ThemeColorScheme): boolean {
	return (
		typeof scheme.name === "string" &&
		scheme.name.length <= MAX_NAME &&
		THEME_SCHEME_SLOTS.every(slot => typeof scheme.colors[slot] === "string" && HEX.test(scheme.colors[slot].toUpperCase()))
	)
}

export function validFontScheme(scheme: ThemeFontScheme): boolean {
	const face = (value: unknown): boolean => typeof value === "string" && value.trim() !== "" && value.length <= MAX_TYPEFACE

	return typeof scheme.name === "string" && scheme.name.length <= MAX_NAME && face(scheme.major) && face(scheme.minor)
}

function child(document: XmlDocument, parent: number, local: string): number {
	if (parent < 0) return -1

	for (let node = document.firstChildElement(parent); node >= 0; node = document.nextSiblingElement(node))
		if (document.localName(node) === local) return node

	return -1
}

// `base` with its a:clrScheme and a:fontScheme set to the schemes (an undefined one kept as it is). A slot already
// showing its new colour keeps its markup (a sysClr stays one); a changed slot is written as a:srgbClr. Of the font
// scheme, only the Latin typefaces and its name change.
export function customisedTheme(
	base: Uint8Array,
	colors: ThemeColorScheme | undefined,
	fonts: ThemeFontScheme | undefined
): Uint8Array | Refused {
	if (colors === undefined && fonts === undefined) return base

	let document: XmlDocument

	try {
		document = parseXml(base)
	} catch {
		return refused("malformed", "the theme part")
	}

	const root = document.documentElement()
	const elements = root >= 0 && document.localName(root) === "theme" ? child(document, root, "themeElements") : -1

	if (elements < 0) return refused("malformed", "a theme without a:themeElements")

	const prefix = document.prefix(elements)
	const q = (local: string): string => (prefix === "" ? local : `${prefix}:${local}`)
	const editor = new XmlEditor(document)

	if (colors !== undefined) {
		const scheme = child(document, elements, "clrScheme")

		if (scheme < 0) return refused("malformed", "a theme without a:clrScheme")

		editor.setAttribute(scheme, "name", colors.name)

		const missing = THEME_SCHEME_SLOTS.some(slot => child(document, scheme, slot) < 0)

		if (missing) {
			const slots = THEME_SCHEME_SLOTS.map(
				slot => `<${q(slot)}><${q("srgbClr")} val="${colors.colors[slot].toUpperCase()}"/></${q(slot)}>`
			).join("")
			const extensions = child(document, scheme, "extLst")
			const kept = extensions < 0 ? "" : decodeUtf8(document.raw(extensions))

			editor.setContent(scheme, slots + kept)
		} else {
			for (const slot of THEME_SCHEME_SLOTS) {
				const node = child(document, scheme, slot)
				const value = colors.colors[slot].toUpperCase()
				const color = document.firstChildElement(node)
				const current = color < 0 ? undefined : readDrawingColor(document, color)

				if (current !== value) editor.setContent(node, `<${q("srgbClr")} val="${value}"/>`)
			}
		}
	}

	if (fonts !== undefined) {
		const scheme = child(document, elements, "fontScheme")

		if (scheme < 0) return refused("malformed", "a theme without a:fontScheme")

		editor.setAttribute(scheme, "name", fonts.name)

		for (const [local, typeface] of [
			["majorFont", fonts.major],
			["minorFont", fonts.minor]
		] as const) {
			const set = child(document, scheme, local)
			const latin = child(document, set, "latin")

			if (latin >= 0) editor.setAttribute(latin, "typeface", typeface)
			else if (set >= 0) editor.prepend(set, `<${q("latin")} typeface="${escapeAttribute(typeface)}"/>`)
			else return refused("malformed", `a font scheme without a:${local}`)
		}
	}

	return editor.serialize()
}
