// The characters of a plain VBA/StarBasic identifier, by UTF-16 code unit. One definition for the lexer and for the
// attribute-line split of module sources, so both read the same member name.
const CH_UNDERSCORE = 0x5f
const UNICODE_LETTER = /\p{L}/u
const UNICODE_IDENT_PART = /[\p{L}\p{N}\p{Mn}\p{Mc}\p{Pc}]/u

export function isDigit(c: number): boolean {
	return c >= 0x30 && c <= 0x39
}

export function isAsciiLetter(c: number): boolean {
	return (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
}

export function isIdentStart(c: number): boolean {
	if (isAsciiLetter(c)) {
		return true
	}

	return c >= 0x80 && c <= 0xffff && !(c >= 0xd800 && c <= 0xdfff) && UNICODE_LETTER.test(String.fromCharCode(c))
}

export function isIdentPart(c: number): boolean {
	if (isAsciiLetter(c) || isDigit(c) || c === CH_UNDERSCORE) {
		return true
	}

	return c >= 0x80 && c <= 0xffff && !(c >= 0xd800 && c <= 0xdfff) && UNICODE_IDENT_PART.test(String.fromCharCode(c))
}
