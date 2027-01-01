import { SYMBOL_TABLES } from "./symbolFonts.gen"

export type SymbolTable = readonly number[]

// The pieces tall brackets, braces and integrals are built from, which Adobe's Symbol mapping leaves in the
// private use area: factual mappings from Apple's Mac OS Symbol table, version c02 (© Apple Computer, Inc.;
// filen-office/THIRD_PARTY_NOTICES.md).
const SYMBOL_PIECES: readonly (readonly [number, number])[] = [
	[0xbd, 0x23d0],
	[0xbe, 0x23af],
	[0xe6, 0x239b],
	[0xe7, 0x239c],
	[0xe8, 0x239d],
	[0xe9, 0x23a1],
	[0xea, 0x23a2],
	[0xeb, 0x23a3],
	[0xec, 0x23a7],
	[0xed, 0x23a8],
	[0xee, 0x23a9],
	[0xef, 0x23aa],
	[0xf4, 0x23ae],
	[0xf6, 0x239e],
	[0xf7, 0x239f],
	[0xf8, 0x23a0],
	[0xf9, 0x23a4],
	[0xfa, 0x23a5],
	[0xfb, 0x23a6],
	[0xfc, 0x23ab],
	[0xfd, 0x23ac],
	[0xfe, 0x23ad]
]

function withPieces(base: SymbolTable): SymbolTable {
	const table = base.slice()

	for (const [code, unicode] of SYMBOL_PIECES) if (table[code - 0x20] === 0) table[code - 0x20] = unicode

	return table
}

const TABLES: ReadonlyMap<string, SymbolTable> = new Map<string, SymbolTable>([
	["symbol", withPieces(SYMBOL_TABLES.symbol)],
	["wingdings", SYMBOL_TABLES.wingdings],
	["wingdings 2", SYMBOL_TABLES.wingdings2],
	["wingdings 3", SYMBOL_TABLES.wingdings3],
	["webdings", SYMBOL_TABLES.webdings]
])

// The code table of a symbol font (Symbol, Wingdings, Wingdings 2, Wingdings 3, Webdings), by name.
export function symbolTable(family: string): SymbolTable | undefined {
	return TABLES.get(family.trim().toLowerCase())
}

// The Unicode character a symbol font draws for `code`: its code 0x20..0xFF, or that code in the private
// use area (U+F020..U+F0FF), where Word writes symbol-font characters. 0 when the font draws none there.
export function symbolToUnicode(table: SymbolTable, code: number): number {
	const index = (code >= 0xf020 && code <= 0xf0ff ? code - 0xf000 : code) - 0x20

	return index >= 0 && index < 0xe0 ? (table[index] ?? 0) : 0
}

// `text` with each character a symbol font draws replaced by its Unicode character; others are kept.
export function symbolText(table: SymbolTable, text: string): string {
	let out: string | undefined

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		const mapped = symbolToUnicode(table, code)

		if (mapped === 0 || mapped === code) {
			if (out !== undefined) out += text[i] ?? ""
		} else {
			out = (out ?? text.slice(0, i)) + String.fromCodePoint(mapped)
		}
	}

	return out ?? text
}
