// Characters a URI holds as they are (RFC 3986 §2.2, §2.3), but "#" (one only) and "%" (an escape only).
export const URI_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~:/?@!$&'()*+,;="

const UTF8 = new TextEncoder()

// A character percent-encoded as UTF-8 (RFC 3986 §2.1).
export function percentEncoded(char: string): string {
	let out = ""

	for (const byte of UTF8.encode(char)) out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`

	return out
}

// Whether "%" at `at` of `text` begins an escape already (RFC 3986 §2.4).
export function uriEscapeAt(text: string, at: number): boolean {
	return text[at] === "%" && /^[0-9A-Fa-f]{2}$/u.test(text.slice(at + 1, at + 3))
}

// A bookmark or anchor name as a URI fragment (RFC 3986 §3.5): every character but pchar, "/" and "?" percent-encoded
// as UTF-8, "#" among them, and "%" but where it begins an escape already (§2.4).
export function uriFragment(name: string): string {
	let out = ""
	let at = 0

	for (const char of name) {
		out += URI_CHARACTERS.includes(char) || uriEscapeAt(name, at) ? char : percentEncoded(char)
		at += char.length
	}

	return out
}
