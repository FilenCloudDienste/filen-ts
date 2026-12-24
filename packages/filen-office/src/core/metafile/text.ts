import { LINE_METRICS, symbolTable, symbolToUnicode, type SymbolTable } from "../fonts/index"
import { charsetCodepage, decodeCodepage } from "../text/codepage"
import { MT_EXTRA } from "./mtextra"

// Fonts and strings of metafile text: LOGFONT fields, the ANSI code pages of 8-bit text, and symbol fonts
// mapped to the Unicode characters they draw (so a Symbol-font α in an equation shows as α, not "a").

export const SYMBOL_CHARSET = 2

export interface MetafileFont {
	// LOGFONT height in logical units: negative is the em height, positive the cell height, 0 the default.
	readonly height: number
	readonly width: number
	// Tenths of a degree, counter-clockwise.
	readonly escapement: number
	readonly weight: number
	readonly italic: boolean
	readonly underline: boolean
	readonly strike: boolean
	readonly charset: number
	readonly face: string
	// The code table of a symbol font, which maps its codes to Unicode; undefined for text fonts.
	readonly symbols: SymbolTable | undefined
	// The face's ascent and descent as fractions of the em.
	readonly ascent: number
	readonly descent: number
}

// Advance widths (em fractions) of the bracket, brace and integral pieces in Symbol, from Adobe's Symbol font
// metrics (the Core 14 AFM files): a piece drawn without advances is centred in its Symbol cell, so the wider
// pieces of a substitute face do not run into the characters they enclose.
export function pieceAdvance(code: number): number {
	if ((code >= 0x239b && code <= 0x23a6) || code === 0x23a2) return 0.384
	if (code >= 0x23a7 && code <= 0x23ad) return 0.494
	if (code === 0x2320 || code === 0x2321 || code === 0x23ae) return 0.686
	if (code === 0x23d0) return 0.603
	if (code === 0x23af) return 1

	return 0
}

// The symbol table for a face: the shared symbol fonts, MT Extra, or undefined (a symbol-charset face the
// tables do not know keeps its codes).
export function faceSymbols(face: string): SymbolTable | undefined {
	return symbolTable(face) ?? (face.trim().toLowerCase() === "mt extra" ? MT_EXTRA : undefined)
}

function fraction(units: number, unitsPerEm: number, fallback: number): number {
	const value = units / unitsPerEm

	return Number.isFinite(value) && value > 0 && value < 3 ? value : fallback
}

export function faceMetrics(face: string): { ascent: number; descent: number } {
	const entry = LINE_METRICS.get(face.trim().toLowerCase())

	if (entry !== undefined && entry.basis !== "substitute") {
		const metrics = entry.metrics

		return {
			ascent: fraction(metrics.winAscent, metrics.unitsPerEm, 0.9),
			descent: fraction(metrics.winDescent, metrics.unitsPerEm, 0.22)
		}
	}

	return face.trim().toLowerCase() === "symbol" ? { ascent: 1.005, descent: 0.22 } : { ascent: 0.9, descent: 0.22 }
}

export function metafileFont(
	height: number,
	width: number,
	escapement: number,
	weight: number,
	italic: boolean,
	underline: boolean,
	strike: boolean,
	charset: number,
	face: string
): MetafileFont {
	const metrics = faceMetrics(face)

	return {
		height,
		width,
		escapement,
		weight,
		italic,
		underline,
		strike,
		charset,
		face,
		symbols: faceSymbols(face),
		ascent: metrics.ascent,
		descent: metrics.descent
	}
}

export const DEFAULT_FONT: MetafileFont = metafileFont(0, 0, 0, 400, false, false, false, 0, "")

// The em height in logical units: a positive (cell) height includes the internal leading.
export function emHeight(font: MetafileFont, fallback: number): number {
	const height = font.height

	if (height < 0) return -height
	if (height > 0) return height / (font.ascent + font.descent)

	return fallback
}

// 8-bit metafile text as UTF-16, in the code page its LOGFONT charset implies; ANSI, DEFAULT (the system's,
// taken as ANSI) and charsets without a decodable code page read as Windows-1252. Symbol-charset text keeps its
// codes (the symbol table maps them).
export function decodeAnsi(bytes: Uint8Array, charset: number): string {
	if (charset !== SYMBOL_CHARSET) {
		const codepage = charsetCodepage(charset)

		return decodeCodepage(bytes, 0, bytes.length, codepage === undefined || codepage === 0 ? 1252 : codepage)
	}

	let out = ""

	for (let start = 0; start < bytes.length; start += 4096) {
		out += String.fromCharCode(...bytes.subarray(start, Math.min(bytes.length, start + 4096)))
	}

	return out
}

// The character a font draws for a code point: symbol fonts through their table (0 where it draws nothing
// known; MT Extra's unmapped pieces and control codes are dropped), text fonts as is.
export function drawnCodePoint(font: MetafileFont, code: number): number {
	if (code < 0x20) return 0

	const table = font.symbols

	if (table === undefined) return code

	const mapped = symbolToUnicode(table, code)

	if (mapped !== 0) return mapped

	// Codes outside the symbol range (real Unicode text in a symbol-named font) are kept.
	return (code >= 0x20 && code <= 0xff) || (code >= 0xf020 && code <= 0xf0ff) ? 0 : code
}

// The face text is shown in: symbol fonts mapped to Unicode draw from a text face of the same style.
export function displayFace(font: MetafileFont): string {
	if (font.symbols === undefined) return font.face

	const name = font.face.trim().toLowerCase()

	return name === "symbol" || name === "mt extra" ? "Times New Roman" : font.face
}
