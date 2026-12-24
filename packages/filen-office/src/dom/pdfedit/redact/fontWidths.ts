import type * as Mupdf from "mupdf"
import type { MupdfModule } from "../protocol"

// How wide a font draws its codes, as far as the file tells without a doubt.
export interface FontWidths {
	// The bytes of a code.
	readonly unit: 1 | 2
	// In font sizes, NaN where the file does not tell.
	readonly of: (code: number) => number
}

// The fonts a file may name without their widths.
const STANDARD_FONTS: ReadonlySet<string> = new Set(
	["Courier", "Helvetica"]
		.flatMap(family => [family, `${family}-Bold`, `${family}-Oblique`, `${family}-BoldOblique`])
		.concat("Times-Roman", "Times-Bold", "Times-Italic", "Times-BoldItalic")
)

const numberOf = (value: Mupdf.PDFObject): number => (value.isNumber() ? value.asNumber() : NaN)

// The widths of a composite font whose codes are its glyphs' numbers.
function compositeWidths(font: Mupdf.PDFObject): FontWidths | null {
	const descendant = font.get("DescendantFonts", 0)

	if (font.get("Encoding").asName() !== "Identity-H" || !descendant.isDictionary()) return null

	const single = new Map<number, number>()
	const ranges: (readonly [first: number, last: number, width: number])[] = []
	const widths = descendant.get("W")
	const standard = descendant.get("DW")
	const other = standard.isNull() ? 1000 : numberOf(standard)

	for (let at = 0; at < widths.length;) {
		const first = numberOf(widths.get(at))
		const next = widths.get(at + 1)

		if (next.isArray()) {
			next.forEach((width, index) => {
				single.set(first + Number(index), numberOf(width) / 1000)
			})
			at += 2
		} else {
			ranges.push([first, numberOf(next), numberOf(widths.get(at + 2)) / 1000])
			at += 3
		}
	}

	return { unit: 2, of: code => single.get(code) ?? ranges.find(([first, last]) => first <= code && code <= last)?.[2] ?? other / 1000 }
}

// MuPDF's own widths of a standard font, for the characters every encoding of one has at the same code.
function standardWidths(mupdf: MupdfModule, font: Mupdf.PDFObject): FontWidths | null {
	const name = font.get("BaseFont").asName()

	if (!STANDARD_FONTS.has(name) || font.get("Encoding").isDictionary()) return null

	const drawn = new mupdf.Font(name)
	const widths = Array.from({ length: 0x7f }, (_, code) =>
		// A quote is a straight one or not.
		code < 0x20 || code === 0x27 || code === 0x60 ? NaN : drawn.advanceGlyph(drawn.encodeCharacter(code))
	)

	drawn.destroy()

	return { unit: 1, of: code => widths[code] ?? NaN }
}

export function fontWidths(mupdf: MupdfModule, font: Mupdf.PDFObject): FontWidths | null {
	if (!font.isDictionary()) return null

	const subtype = font.get("Subtype").asName()

	if (subtype === "Type0") return compositeWidths(font)

	const widths = font.get("Widths")

	if (!widths.isArray()) return standardWidths(mupdf, font)

	const first = numberOf(font.get("FirstChar"))
	const scale = subtype === "Type3" ? numberOf(font.get("FontMatrix", 0)) : 0.001

	return { unit: 1, of: code => (code < first || code >= first + widths.length ? NaN : numberOf(widths.get(code - first)) * scale) }
}
