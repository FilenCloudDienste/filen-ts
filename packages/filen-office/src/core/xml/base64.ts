// xsd:base64Binary (RFC 4648) between bytes and text, for binary data carried in XML.

import { decodeUtf8 } from "./utf8"

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
const VALUES = new Int16Array(128).fill(-1)

for (let index = 0; index < ALPHABET.length; index++) VALUES[ALPHABET.charCodeAt(index)] = index

const CODES = Uint8Array.from(ALPHABET, char => char.charCodeAt(0))

// The text's ASCII codes, for writers that emit bytes: no string is built.
export function encodeBase64Bytes(bytes: Uint8Array): Uint8Array {
	const length = bytes.length
	const whole = length - (length % 3)
	const out = new Uint8Array(Math.ceil(length / 3) * 4)
	let at = 0

	for (let index = 0; index < whole; index += 3) {
		const word = ((bytes[index] ?? 0) << 16) | ((bytes[index + 1] ?? 0) << 8) | (bytes[index + 2] ?? 0)

		out[at++] = CODES[word >> 18] ?? 0
		out[at++] = CODES[(word >> 12) & 63] ?? 0
		out[at++] = CODES[(word >> 6) & 63] ?? 0
		out[at++] = CODES[word & 63] ?? 0
	}

	if (whole < length) {
		const a = bytes[whole] ?? 0
		const b = bytes[whole + 1] ?? 0
		const two = whole + 1 < length

		out[at++] = CODES[a >> 2] ?? 0
		out[at++] = CODES[((a & 3) << 4) | (b >> 4)] ?? 0
		out[at++] = two ? (CODES[(b & 15) << 2] ?? 0) : 0x3d
		out[at] = 0x3d
	}

	return out
}

// One native decode of the ASCII codes: far faster than building the string a character at a time.
export function encodeBase64(bytes: Uint8Array): string {
	return decodeUtf8(encodeBase64Bytes(bytes))
}

// The bytes of xsd:base64Binary `text`: whitespace is skipped; padding may be left off, but padding there is must be
// complete and last. Null for anything else.
export function decodeBase64(text: string): Uint8Array | null {
	return decode(text, 0, text.length)
}

// decodeBase64 over the ASCII codes in bytes[start, end), read in place.
export function decodeBase64Bytes(bytes: Uint8Array, start: number = 0, end: number = bytes.length): Uint8Array | null {
	return decode(bytes, Math.max(0, start), Math.min(end, bytes.length))
}

function decode(source: string | Uint8Array, start: number, end: number): Uint8Array | null {
	const text = typeof source === "string" ? source : ""
	const bytes = typeof source === "string" ? undefined : source
	const out = new Uint8Array(Math.floor((Math.max(0, end - start) * 3) / 4) + 3)
	let value = 0
	let bits = 0
	let at = 0
	let count = 0
	let padding = 0

	for (let index = start; index < end; index++) {
		const code = bytes === undefined ? text.charCodeAt(index) : (bytes[index] ?? 0)

		if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue

		if (code === 0x3d) {
			padding++

			continue
		}

		const digit = code < 128 ? (VALUES[code] ?? -1) : -1

		if (digit < 0 || padding > 0) return null

		count++
		value = ((value << 6) | digit) & 0xffffff
		bits += 6

		if (bits >= 8) {
			bits -= 8
			out[at++] = (value >> bits) & 0xff
		}
	}

	if (count % 4 === 1 || padding > 2 || (padding > 0 && (count % 4 === 0 || (count + padding) % 4 !== 0))) return null

	// The few bytes of slack (whitespace, padding) stay with the view: no second copy.
	return out.subarray(0, at)
}
