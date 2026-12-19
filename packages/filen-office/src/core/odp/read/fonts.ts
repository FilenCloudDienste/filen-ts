import type { OdfFontFace } from "../../odf/styles"
import type { EmbeddedFontRef } from "../../presentation/model"
import { packagePart } from "./fills"

// The fonts an ODF package embeds (style:font-face with svg:font-face-src/svg:font-face-uri, ODF 1.3 §16.23): plain
// TrueType or OpenType parts, declared per family and style as a presentation's embedded fonts are, each read only when
// text first needs it.
//
// A part's style is the one its font face states (svg:font-weight, svg:font-style) when the face names that part
// alone, else the one its file name says (Bold, Italic, Oblique, BoldItalic), else the next style the family has no
// part for, in the order LibreOffice embeds them (regular, bold, italic, bold italic).

type Style = "regular" | "bold" | "italic" | "boldItalic"

const ORDER: readonly Style[] = ["regular", "bold", "italic", "boldItalic"]

function styleOf(bold: boolean, italic: boolean): Style {
	return bold ? (italic ? "boldItalic" : "bold") : italic ? "italic" : "regular"
}

// svg:font-weight (CSS: normal, bold, 100–900): bold from 600.
function boldWeight(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined

	const trimmed = value.trim().toLowerCase()

	if (trimmed === "bold") return true
	if (trimmed === "normal") return false

	const number = Number(trimmed)

	return Number.isFinite(number) ? number >= 600 : undefined
}

// svg:font-style (CSS: normal, italic, oblique).
function italicStyle(value: string | undefined): boolean | undefined {
	if (value === undefined) return undefined

	const trimmed = value.trim().toLowerCase()

	return trimmed === "italic" || trimmed === "oblique" ? true : trimmed === "normal" ? false : undefined
}

// The style a font file's name says (LiberationSans-BoldItalic.ttf), undefined when it says none.
function namedStyle(part: string): Style | undefined {
	const file = (
		part
			.slice(part.lastIndexOf("/") + 1)
			.replace(/\.[^.]*$/u, "")
			.split(/[-_ ]/u)
			.at(-1) ?? ""
	).toLowerCase()
	const bold = /bold|black|heavy/u.test(file)
	const italic = /italic|oblique/u.test(file)

	if (!bold && !italic) return /^(regular|normal|book|roman)$/u.test(file) ? "regular" : undefined

	return styleOf(bold, italic)
}

// The embedded fonts of `faces` whose parts the package holds (`has`), one entry per family.
export function odfEmbeddedFonts(faces: Iterable<OdfFontFace>, has: (part: string) => boolean): EmbeddedFontRef[] {
	const families = new Map<string, { readonly typeface: string; readonly slots: Map<Style, string>; readonly open: string[] }>()

	for (const face of faces) {
		if (face.sources.length === 0) continue

		const key = face.family.toLowerCase()
		let family = families.get(key)

		if (family === undefined) {
			family = { typeface: face.family, slots: new Map(), open: [] }
			families.set(key, family)
		}

		const bold = boldWeight(face.attributes.get("svg:font-weight"))
		const italic = italicStyle(face.attributes.get("svg:font-style"))
		const stated =
			face.sources.length !== 1 || (bold === undefined && italic === undefined) ? undefined : styleOf(bold === true, italic === true)

		for (const source of face.sources) {
			const part = packagePart(source)

			if (part === undefined || !has(part)) continue
			if ([...family.slots.values()].includes(part) || family.open.includes(part)) continue

			const style = stated ?? namedStyle(part)

			if (style === undefined) family.open.push(part)
			else if (!family.slots.has(style)) family.slots.set(style, part)
		}
	}

	const fonts: EmbeddedFontRef[] = []

	for (const { typeface, slots, open } of families.values()) {
		for (const part of open) {
			const free = ORDER.find(style => !slots.has(style))

			if (free === undefined) break

			slots.set(free, part)
		}

		if (slots.size === 0) continue

		const font: { -readonly [K in keyof EmbeddedFontRef]: EmbeddedFontRef[K] } = { typeface }

		for (const style of ORDER) {
			const part = slots.get(style)

			if (part !== undefined) font[style] = part
		}

		fonts.push(font)
	}

	return fonts
}
