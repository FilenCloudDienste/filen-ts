import type { BundledFamily } from "../fonts/substitutes"
import type { PdfEmbeddedTextFont, PdfStandardTextFont, PdfTextFont } from "./annotations"
import { BUNDLED_FAMILY_LABELS } from "./fontMatch"

// The faces a text box (FreeText) offers. The three standard faces are named in /DA and drawn by every reader without
// a font in the file, as long as the text stays within their encoding (WinAnsiEncoding, ISO 32000-1 annex D). The
// bundled faces are embedded as subsets: the appearance draws them, and the AcroForm /DR holds one shared font per
// face that /DA names. Text a face lacks falls back per grapheme to a bundled Noto face (core/pdfwrite/fonts).

export const PDF_STANDARD_TEXT_FONTS: readonly PdfStandardTextFont[] = ["Helv", "TiRo", "Cour"]
export const PDF_EMBEDDED_TEXT_FONTS: readonly PdfEmbeddedTextFont[] = ["Arimo", "Tinos", "Cousine", "Carlito", "Caladea"]
export const PDF_TEXT_FONTS: readonly PdfTextFont[] = [...PDF_STANDARD_TEXT_FONTS, ...PDF_EMBEDDED_TEXT_FONTS]

// The bundled family that draws each face: the metric-compatible substitute for a standard face.
const FAMILY: Readonly<Record<PdfTextFont, BundledFamily>> = {
	Helv: "arimo",
	TiRo: "tinos",
	Cour: "cousine",
	Arimo: "arimo",
	Tinos: "tinos",
	Cousine: "cousine",
	Carlito: "carlito",
	Caladea: "caladea"
}

// Resource names an embedded face takes in /DA and /DR: a prefix of its own, so a form's fonts keep theirs.
const RESOURCE_PREFIX = "Fo"

export function isTextFont(value: unknown): value is PdfTextFont {
	return typeof value === "string" && (PDF_TEXT_FONTS as readonly string[]).includes(value)
}

export function isEmbeddedTextFont(font: PdfTextFont): font is PdfEmbeddedTextFont {
	return (PDF_EMBEDDED_TEXT_FONTS as readonly string[]).includes(font)
}

export function textFontFamily(font: PdfTextFont): BundledFamily {
	return FAMILY[font]
}

// The family's PostScript name prefix ("Arimo"), as an embedded subset's /BaseFont spells it after its tag.
export function textFontLabel(font: PdfTextFont): string {
	return BUNDLED_FAMILY_LABELS[FAMILY[font]]
}

// The font resource name /DA gives the face.
export function textFontResource(font: PdfTextFont): string {
	return isEmbeddedTextFont(font) ? `${RESOURCE_PREFIX}${font}` : font
}

// The face a /DA font resource name stands for, null for any other name.
export function textFontOfResource(name: string): PdfTextFont | null {
	if ((PDF_STANDARD_TEXT_FONTS as readonly string[]).includes(name)) return name as PdfStandardTextFont

	const embedded = name.startsWith(RESOURCE_PREFIX) ? name.slice(RESOURCE_PREFIX.length) : ""

	return (PDF_EMBEDDED_TEXT_FONTS as readonly string[]).includes(embedded) ? (embedded as PdfEmbeddedTextFont) : null
}

// The faces Fill & Sign text offers: the text box faces, the standard three by the names its command takes for them.
export type PdfFillFont = "sans" | "serif" | "mono" | PdfEmbeddedTextFont

export const PDF_FILL_FONTS: readonly PdfFillFont[] = ["sans", "serif", "mono", ...PDF_EMBEDDED_TEXT_FONTS]

const FILL_STANDARD_FONTS: Readonly<Record<"sans" | "serif" | "mono", PdfStandardTextFont>> = { sans: "Helv", serif: "TiRo", mono: "Cour" }

export function isFillFont(value: unknown): value is PdfFillFont {
	return typeof value === "string" && (PDF_FILL_FONTS as readonly string[]).includes(value)
}

// The text box face a Fill & Sign face is.
export function fillTextFont(font: PdfFillFont): PdfTextFont {
	return font === "sans" || font === "serif" || font === "mono" ? FILL_STANDARD_FONTS[font] : font
}

// WinAnsiEncoding's characters in 0x80-0x9F.
const WIN_ANSI_EXTRA = new Set([
	0x20ac, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, 0x017d, 0x2018, 0x2019, 0x201c, 0x201d,
	0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0x017e, 0x0178
])

// Whether a standard face shows every character of `text` (line breaks and tabs aside).
export function standardFontShows(text: string): boolean {
	for (let index = 0; index < text.length; index++) {
		const code = text.charCodeAt(index)

		if (code === 0x0a || code === 0x0d || code === 0x09) continue
		if ((code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(code)) continue

		return false
	}

	return true
}

// Whether a text box's text needs an appearance of its own with embedded fonts: a bundled face, or text a standard face
// cannot show. Empty text never does.
export function needsTextLayout(font: PdfTextFont, text: string): boolean {
	if (text.trim() === "") return false

	return isEmbeddedTextFont(font) || !standardFontShows(text)
}
