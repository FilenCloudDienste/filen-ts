import { matchPdfFont } from "../../core/pdfedit/fontMatch"
import type { PreparedTextEdit, TextEditSource, TextEditStyle } from "./textEdit/prepare"

// A certificate signature's lines of text laid out ahead of sign.addField, when Helvetica may lack one of their
// characters: the fonts load asynchronously, a command runs synchronously. The box is known only to the command (an
// existing field's), so the lines are laid out unwrapped at a nominal size, and sign.ts scales them into it.

export const SIGNATURE_TEXT_SIZE = 10
// Of the size.
export const SIGNATURE_TEXT_LINE_HEIGHT = 1.2

export interface PdfSignatureTextLayout {
	// A one-page PDF. The first baseline is one size below the top edge, the last line ends at the bottom edge.
	readonly bytes: Uint8Array
	// Per line of signatureTextLines, where it starts and ends along the baseline, points at the nominal size.
	readonly extents: readonly (readonly [number, number])[]
}

// The lines as drawn: each on one line, empty ones left out.
export function signatureTextLines(lines: readonly string[]): string[] {
	return lines.map(line => line.replace(/[\p{Cc}\u2028\u2029]/gu, " ")).filter(line => line.length > 0)
}

// Characters MuPDF's Helvetica (Nimbus Sans) is known to have: text of only these needs no font fetched. The engine
// decides by the font itself which text it draws from the layout.
const HELVETICA =
	/^[ -~\u00a0-\u017f\u0218-\u021b\u0384-\u038a\u038c\u038e-\u03a1\u03a3-\u03ce\u0400-\u045f\u2013-\u2015\u2017-\u201e\u2020-\u2022\u2026\u20ac\u2116\u2122]*$/u

// Lays the lines out through `prepare` (the engine's textPrepare); null when Helvetica draws them all. `language`
// (BCP 47) picks the face of Chinese, Japanese and Korean text. Rejects when a font does not load.
export async function prepareSignatureText<T extends PreparedTextEdit>(
	lines: readonly string[],
	language: string | undefined,
	prepare: (args: { readonly source: TextEditSource; readonly text: string; readonly style: TextEditStyle }) => Promise<T | null>
): Promise<T | null> {
	const drawn = signatureTextLines(lines)

	if (drawn.every(line => HELVETICA.test(line))) return null

	const size = SIGNATURE_TEXT_SIZE
	const lineHeight = size * SIGNATURE_TEXT_LINE_HEIGHT

	return prepare({
		source: {
			frame: { origin: [0, size], direction: [1, 0], width: null, lineHeight },
			size,
			color: 0,
			font: matchPdfFont({ name: "Helvetica", bold: false, italic: false, serif: false, mono: false }),
			// Lines longer than the page are kept: sign.ts gives the form its box.
			pageWidth: 100 * size,
			pageHeight: drawn.length * lineHeight
		},
		text: drawn.join("\n"),
		style: language === undefined ? {} : { language }
	})
}
