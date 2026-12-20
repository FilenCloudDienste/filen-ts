import { decodeBase64 as decodeBase64OrNull } from "../../core/xml"
import { corrupt } from "./errors"

export { encodeBase64 } from "../../core/xml"

// xsd:base64Binary: whitespace is skipped, anything else malformed is refused.
export function decodeBase64(text: string): Uint8Array {
	const bytes = decodeBase64OrNull(text)

	if (bytes === null) throw corrupt("Invalid base64")

	return bytes
}

export function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
	let length = 0

	for (const part of parts) length += part.length

	const out = new Uint8Array(length)
	let offset = 0

	for (const part of parts) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

export function uint32LE(value: number): Uint8Array {
	const out = new Uint8Array(4)

	new DataView(out.buffer).setUint32(0, value, true)

	return out
}

// The password as UTF-16LE code units, unnormalised ([MS-OFFCRYPTO] §2.3.4.7, §2.3.4.11).
export function utf16LE(text: string): Uint8Array {
	const out = new Uint8Array(text.length * 2)

	for (let k = 0; k < text.length; k++) {
		const unit = text.charCodeAt(k)

		out[2 * k] = unit & 255
		out[2 * k + 1] = unit >> 8
	}

	return out
}

// `bytes` cut or padded to `length` (§2.3.4.11 keys and §2.3.4.12 IVs pad with 0x36).
export function fitBytes(bytes: Uint8Array, length: number, pad: number = 0x36): Uint8Array {
	if (bytes.length >= length) return bytes.subarray(0, length)

	const out = new Uint8Array(length).fill(pad)

	out.set(bytes)

	return out
}

// `bytes` zero-padded to a multiple of `block` (a copy only when padding is needed).
export function padToBlock(bytes: Uint8Array, block: number): Uint8Array {
	const rest = bytes.length % block

	if (rest === 0) return bytes

	const out = new Uint8Array(bytes.length + block - rest)

	out.set(bytes)

	return out
}

// Compares without an early exit, so the time taken says nothing about where two values differ.
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
	if (a.length !== b.length) return false

	let difference = 0

	for (let k = 0; k < a.length; k++) difference |= (a[k] ?? 0) ^ (b[k] ?? 0)

	return difference === 0
}
