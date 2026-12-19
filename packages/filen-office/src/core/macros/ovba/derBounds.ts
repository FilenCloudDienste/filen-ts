import { MACRO_SIGNATURE_LIMITS } from "../limits"

// A bounds pre-scan of a signature's DER, run before asn1js and pkijs see the
// bytes: an iterative walk of the TLV structure that refuses nesting deeper than MACRO_SIGNATURE_LIMITS.derNesting
// and any length that overruns its container, so the recursive parsers behind it meet only bounded input.
//
// asn1js also tries to read the content of a primitive OCTET STRING or BIT STRING as an encapsulated element, so
// the walk descends into those too, one level deeper. Their content is opaque data, not structure, so a malformed
// element inside one ends only that string's scan; the nesting it reached still counts. Any other malformed element
// fails the whole scan. Inside opaque content, headers are read as leniently as asn1js reads them (any tag size, up
// to 8 length bytes, leading zeros allowed), and an element may run past its parent's end up to the end of the
// string's content: asn1js parses that content in BER mode, which bounds an element only by the buffer it reads, then
// resumes every enclosing element at the offset where the overrunning one ended. So every element asn1js would
// descend into is counted too. The walk only moves forward, keeps at most one frame per level, and never recurses.

export interface DerHeader {
	readonly constructed: boolean
	// 0 universal, 1 application, 2 context-specific, 3 private.
	readonly tagClass: number
	readonly tagNumber: number
	readonly headerLength: number
	// The content length; undefined for the indefinite form (constructed only).
	readonly length: number | undefined
}

// Tags beyond this many continuation bytes, and lengths beyond this many bytes, are refused in structure: nothing a
// signature holds needs either.
const MAX_TAG_BYTES = 4
const MAX_LENGTH_BYTES = 4
// asn1js 4.1.0's own limit on length bytes (LocalLengthBlock); its tags take any number of continuation bytes.
const LENIENT_MAX_LENGTH_BYTES = 8

const OCTET_STRING = 4
const BIT_STRING = 3

// The header of the element at `at`, whose content must end by `limit`; undefined when it is malformed or overruns.
// `lenient` accepts every header asn1js accepts (used inside opaque string content, where asn1js still descends).
export function readDerHeader(der: Uint8Array, at: number, limit: number, lenient: boolean = false): DerHeader | undefined {
	if (at >= limit) {
		return undefined
	}

	const first = der[at] ?? 0
	let p = at + 1
	let tagNumber = first & 0x1f

	if (tagNumber === 0x1f) {
		tagNumber = 0

		for (let count = 0; ; count++) {
			if ((!lenient && count === MAX_TAG_BYTES) || p >= limit) {
				return undefined
			}

			const byte = der[p++] ?? 0

			tagNumber = tagNumber * 128 + (byte & 0x7f)

			if ((byte & 0x80) === 0) {
				break
			}
		}
	}

	if (p >= limit) {
		return undefined
	}

	const constructed = (first & 0x20) !== 0
	const lengthByte = der[p++] ?? 0
	let length: number | undefined

	if (lengthByte < 0x80) {
		length = lengthByte
	} else if (lengthByte === 0x80) {
		if (!constructed) {
			return undefined
		}

		length = undefined
	} else {
		const count = lengthByte & 0x7f

		// 0xFF (127 length bytes) is reserved and over both caps.
		if (count > (lenient ? LENIENT_MAX_LENGTH_BYTES : MAX_LENGTH_BYTES)) {
			return undefined
		}

		length = 0

		for (let i = 0; i < count; i++) {
			if (p >= limit) {
				return undefined
			}

			// Past 2^53 this loses precision, but any such length overruns `limit` regardless.
			length = length * 256 + (der[p++] ?? 0)
		}
	}

	if (length !== undefined && p + length > limit) {
		return undefined
	}

	return { constructed, tagClass: first >> 6, tagNumber, headerLength: p - at, length }
}

interface Frame {
	// Where the content ends; for the indefinite form, the end of the enclosing content (the end-of-contents
	// octets close it earlier).
	readonly end: number
	readonly indefinite: boolean
	// The depth of the elements inside (the outermost element is at depth 1).
	readonly depth: number
	// The content of a primitive OCTET STRING or BIT STRING: a malformed element ends this frame only.
	readonly opaque: boolean
	// Inside opaque content (this frame or an enclosing one): headers are read leniently.
	readonly lenient: boolean
	// Where an element inside may end: `end` in structure, the end of the nearest opaque content inside it.
	readonly bound: number
}

// The byte length of the first element of `der` when the whole element is well formed and nests no deeper than
// `maxDepth`; undefined otherwise. Bytes after the element are not read.
export function derElementLength(der: Uint8Array, maxDepth: number = MACRO_SIGNATURE_LIMITS.derNesting): number | undefined {
	const stack: Frame[] = [{ end: der.length, indefinite: false, depth: 1, opaque: false, lenient: false, bound: der.length }]
	let at = 0
	let rootEnd: number | undefined

	while (stack.length > 0) {
		const top = stack[stack.length - 1]!

		if (stack.length === 1 && rootEnd !== undefined) {
			// The one root element has been read.
			return rootEnd
		}

		if (top.indefinite && at + 2 <= top.end && der[at] === 0 && der[at + 1] === 0) {
			at += 2
			stack.pop()

			if (stack.length === 1) {
				rootEnd = at
			}

			continue
		}

		// Inside opaque content an element may have ended past its parent's end, which then ends the parent too.
		if (stack.length > 1 && (top.lenient ? at >= top.end : !top.indefinite && at === top.end)) {
			stack.pop()

			if (stack.length === 1) {
				rootEnd = at
			}

			continue
		}

		const header = readDerHeader(der, at, top.lenient ? top.bound : top.end, top.lenient)

		if (header === undefined) {
			// Malformed: allowed only inside opaque string content, whose scan then ends.
			let opaque = -1

			for (let i = stack.length - 1; i > 0; i--) {
				if (stack[i]!.opaque) {
					opaque = i

					break
				}
			}

			if (opaque === -1) {
				return undefined
			}

			at = stack[opaque]!.end
			stack.length = opaque

			if (stack.length === 1) {
				rootEnd = at
			}

			continue
		}

		// Too deep is refused even inside opaque content: asn1js would still recurse that far.
		if (top.depth > maxDepth) {
			return undefined
		}

		const content = at + header.headerLength

		if (header.constructed) {
			stack.push({
				end: header.length === undefined ? top.end : content + header.length,
				indefinite: header.length === undefined,
				depth: top.depth + 1,
				opaque: false,
				lenient: top.lenient,
				bound: top.bound
			})
			at = content

			continue
		}

		// Primitive: always definite.
		at = content + (header.length ?? 0)

		if (header.tagClass === 0 && (header.tagNumber === OCTET_STRING || header.tagNumber === BIT_STRING)) {
			// A BIT STRING's first content byte is its unused-bit count.
			const start = header.tagNumber === BIT_STRING ? content + 1 : content

			if (start < at) {
				stack.push({ end: at, indefinite: false, depth: top.depth + 1, opaque: true, lenient: true, bound: at })
				at = start

				continue
			}
		}

		if (stack.length === 1) {
			rootEnd = at
		}
	}

	return rootEnd
}
