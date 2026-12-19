import { MACRO_PROJECT_LIMITS } from "../limits"

// [MS-OVBA] §2.4.1 decompression of a CompressedContainer. Every byte is
// attacker data, so the reader fails closed:
//
// - the container must start with the signature byte 0x01;
// - every chunk header must carry the signature bits 0b011 (bits 12-14);
// - an uncompressed chunk must declare and hold exactly 4096 bytes;
// - a copy token whose offset reaches before the start of its chunk is corrupt;
// - a chunk that decompresses past 4096 bytes is corrupt;
// - output is capped per stream (MACRO_PROJECT_LIMITS.decompressedPerStream) and per project (a shared
//   OvbaDecompressBudget, MACRO_PROJECT_LIMITS.decompressedPerProject);
// - the output buffer grows geometrically from a small size, clamped to the remaining cap: nothing is ever
//   allocated from a size the document declares.
//
// The last chunk may end before its declared size; as in [MS-OVBA] §2.4.1.3.1 the chunk then ends with the data, but a copy
// token cut in half is corrupt.

export type OvbaErrorKind =
	// The bytes break [MS-OVBA]: the project is unreadable.
	| "corrupt"
	// A size or count cap of MACRO_PROJECT_LIMITS was reached: the project is unreadable.
	| "limit"

export class OvbaError extends Error {
	readonly kind: OvbaErrorKind

	constructor(kind: OvbaErrorKind, message: string) {
		super(message)

		this.name = "OvbaError"
		this.kind = kind
	}
}

// A caller's cap clamped to [0, limit]. Fails closed: NaN (a bad computation such as `undefined - x`) and anything
// below 0 become 0, never "no cap" (every `x > NaN` is false, so a NaN cap would switch the checks off).
function clampCap(cap: number, limit: number): number {
	return cap >= 0 ? Math.floor(Math.min(cap, limit)) : 0
}

// Decompressed bytes left for one project, shared by every stream of it. A caller may pass a smaller cap, never a
// larger one.
export class OvbaDecompressBudget {
	#remaining: number

	constructor(cap: number = MACRO_PROJECT_LIMITS.decompressedPerProject) {
		this.#remaining = clampCap(cap, MACRO_PROJECT_LIMITS.decompressedPerProject)
	}

	get remaining(): number {
		return this.#remaining
	}

	charge(bytes: number): void {
		// Written so a NaN or negative count refuses too.
		if (!(bytes >= 0 && bytes <= this.#remaining)) {
			throw new OvbaError("limit", "The macro project decompresses to more than the limit")
		}

		this.#remaining -= bytes
	}
}

const SIGNATURE_BYTE = 0x01
const CHUNK_SIGNATURE = 0b011
const CHUNK_BYTES = MACRO_PROJECT_LIMITS.chunkBytes
// First output capacity; doubled on demand up to the cap.
const INITIAL_CAPACITY = 64 * 1024

// bitCount of a copy token ([MS-OVBA] §2.4.1.3.19.1): ceil(log2(d)), at least 4, where d (1..4096) is the decompressed
// position within the chunk.
function copyTokenBitCount(d: number): number {
	let bits = 4

	while (1 << bits < d) {
		bits++
	}

	return bits
}

export interface OvbaDecompressOptions {
	// A smaller per-stream cap (a module's source cap, for example); never raises MACRO_PROJECT_LIMITS.
	readonly streamCap?: number
}

// Decompresses one CompressedContainer. Throws OvbaError ("corrupt" or "limit") and charges the budget only on
// success; nothing is charged for a failed stream because the project is unreadable after any failure.
export function decompressContainer(data: Uint8Array, budget: OvbaDecompressBudget, options?: OvbaDecompressOptions): Uint8Array {
	const streamCap = clampCap(options?.streamCap ?? MACRO_PROJECT_LIMITS.decompressedPerStream, MACRO_PROJECT_LIMITS.decompressedPerStream)
	const cap = clampCap(streamCap, budget.remaining)
	const capIsProject = budget.remaining < streamCap

	if (data.length === 0 || data[0] !== SIGNATURE_BYTE) {
		throw new OvbaError("corrupt", "The compressed container has no signature byte")
	}

	let out = new Uint8Array(Math.min(INITIAL_CAPACITY, cap))
	let length = 0
	let pos = 1

	const ensure = (needed: number): void => {
		// Written so a NaN size refuses too.
		if (!(needed <= cap)) {
			throw new OvbaError(
				"limit",
				capIsProject
					? "The macro project decompresses to more than the limit"
					: "A macro stream decompresses to more than the limit"
			)
		}

		if (needed <= out.length) {
			return
		}

		let capacity = Math.max(out.length * 2, INITIAL_CAPACITY)

		while (capacity < needed) {
			capacity *= 2
		}

		const grown = new Uint8Array(Math.min(capacity, cap))

		grown.set(out.subarray(0, length))
		out = grown
	}

	while (pos < data.length) {
		if (pos + 2 > data.length) {
			throw new OvbaError("corrupt", "A compressed chunk header is cut short")
		}

		const header = data[pos]! | (data[pos + 1]! << 8)
		const size = (header & 0x0fff) + 3
		const compressed = (header & 0x8000) !== 0

		if (((header >> 12) & 0b111) !== CHUNK_SIGNATURE) {
			throw new OvbaError("corrupt", "A compressed chunk header has the wrong signature")
		}

		const chunkStart = pos
		const chunkEnd = Math.min(chunkStart + size, data.length)

		pos += 2

		const outStart = length

		if (!compressed) {
			if (size !== CHUNK_BYTES + 2 || chunkStart + size > data.length) {
				throw new OvbaError("corrupt", "An uncompressed chunk does not hold 4096 bytes")
			}

			ensure(length + CHUNK_BYTES)
			out.set(data.subarray(pos, pos + CHUNK_BYTES), length)
			length += CHUNK_BYTES
			pos += CHUNK_BYTES

			continue
		}

		while (pos < chunkEnd) {
			const flags = data[pos++]!

			for (let bit = 0; bit < 8 && pos < chunkEnd; bit++) {
				if ((flags & (1 << bit)) === 0) {
					if (length - outStart >= CHUNK_BYTES) {
						throw new OvbaError("corrupt", "A compressed chunk decompresses to more than 4096 bytes")
					}

					ensure(length + 1)
					out[length++] = data[pos++]!

					continue
				}

				if (pos + 2 > chunkEnd) {
					throw new OvbaError("corrupt", "A copy token is cut short")
				}

				const token = data[pos]! | (data[pos + 1]! << 8)

				pos += 2

				const d = length - outStart

				if (d === 0) {
					throw new OvbaError("corrupt", "A copy token reaches before the start of its chunk")
				}

				const bitCount = copyTokenBitCount(d)
				const copyLength = (token & (0xffff >> bitCount)) + 3
				const offset = (token >> (16 - bitCount)) + 1

				if (offset > d) {
					throw new OvbaError("corrupt", "A copy token reaches before the start of its chunk")
				}

				if (d + copyLength > CHUNK_BYTES) {
					throw new OvbaError("corrupt", "A compressed chunk decompresses to more than 4096 bytes")
				}

				ensure(length + copyLength)

				// Overlapping copy, byte by byte ([MS-OVBA] §2.4.1.3.19.4): the source may run into the bytes being written.
				let from = length - offset
				const end = length + copyLength

				while (length < end) {
					out[length++] = out[from++]!
				}
			}
		}
	}

	budget.charge(length)

	return length === out.length ? out : out.slice(0, length)
}
