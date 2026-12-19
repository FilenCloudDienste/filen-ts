import { MACRO_DISPLAY_CAPS, type MacroDisplayField } from "./limits"

// The one sanitizer for attacker strings shown in the UI: certificate names,
// module and procedure names, the file name, MsgBox and InputBox text and titles, and StatusBar text. The UI still
// renders each result inside <bdi>.
//
// - Bidi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F, U+061C) are removed.
// - C0 and C1 controls and DEL are removed, except line breaks (CR, LF, CRLF, NEL, U+2028, U+2029), which become
//   "\n" in a dialog body and a space elsewhere, and tab, which becomes a space.
// - A lone surrogate becomes U+FFFD.
// - The result is capped at the field's length in UTF-16 code units; a cut never splits a surrogate pair and ends
//   with "…", which counts toward the cap.
//
// Removed characters do not count toward the cap. The input is read once, left to right, and reading stops as soon
// as the cap is passed, so a huge string costs no more than its sanitized prefix plus the characters removed.

const ELLIPSIS = "\u2026"
const REPLACEMENT = "\ufffd"

function isBidiControl(code: number): boolean {
	return (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069) || code === 0x200e || code === 0x200f || code === 0x061c
}

function isControl(code: number): boolean {
	return code < 0x20 || (code >= 0x7f && code <= 0x9f)
}

function isHighSurrogate(code: number): boolean {
	return code >= 0xd800 && code <= 0xdbff
}

function isLowSurrogate(code: number): boolean {
	return code >= 0xdc00 && code <= 0xdfff
}

export function sanitizeDisplay(text: string, field: MacroDisplayField): string {
	const cap = MACRO_DISPLAY_CAPS[field]
	const lineBreak = field === "dialogBody" ? "\n" : " "
	let out = ""

	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		let piece: string

		if (isHighSurrogate(code)) {
			if (i + 1 < text.length && isLowSurrogate(text.charCodeAt(i + 1))) {
				piece = text.slice(i, i + 2)
				i++
			} else {
				piece = REPLACEMENT
			}
		} else if (isLowSurrogate(code)) {
			piece = REPLACEMENT
		} else if (code === 0x0d) {
			if (i + 1 < text.length && text.charCodeAt(i + 1) === 0x0a) i++

			piece = lineBreak
		} else if (code === 0x0a || code === 0x85 || code === 0x2028 || code === 0x2029) {
			piece = lineBreak
		} else if (code === 0x09) {
			piece = " "
		} else if (isControl(code) || isBidiControl(code)) {
			continue
		} else {
			piece = text.charAt(i)
		}

		if (out.length + piece.length > cap) return truncate(out, cap)

		out += piece
	}

	return out
}

// `out` is clean and at most `cap` units; drop whole code points until the ellipsis fits.
function truncate(out: string, cap: number): string {
	let end = Math.min(out.length, cap - ELLIPSIS.length)

	if (end <= 0) return ELLIPSIS.slice(0, cap)

	if (end < out.length && isLowSurrogate(out.charCodeAt(end)) && isHighSurrogate(out.charCodeAt(end - 1))) end--

	return out.slice(0, end) + ELLIPSIS
}
