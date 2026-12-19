// A test-only [MS-OVBA] §2.4.1.3 compressor, written from the spec's pseudocode (greedy longest match, nearest
// candidate on ties, a raw chunk when compression would not fit). It builds fixtures for the decompressor and the
// project readers; it is never shipped. Also exports the pieces hostile fixtures are made of.

const CHUNK_BYTES = 4096

// A chunk header ([MS-OVBA] §2.4.1.1.5): bits 0-11 the chunk size minus 3, bits 12-14 the signature, bit 15 the flag.
export function chunkHeader(chunkSize: number, compressed: boolean, signature = 0b011): [number, number] {
	const value = ((chunkSize - 3) & 0x0fff) | ((signature & 0b111) << 12) | (compressed ? 0x8000 : 0)

	return [value & 0xff, value >> 8]
}

// bitCount of a copy token at decompressed position d within its chunk ([MS-OVBA] §2.4.1.3.19.1).
export function copyTokenBitCount(d: number): number {
	let bits = 4

	while (1 << bits < d) {
		bits++
	}

	return bits
}

// Packs a copy token ([MS-OVBA] §2.4.1.3.19.3) without checking the result against the spec, so it can build invalid ones.
export function packCopyToken(d: number, offset: number, length: number): [number, number] {
	const bitCount = copyTokenBitCount(d)
	const value = (((offset - 1) << (16 - bitCount)) | ((length - 3) & (0xffff >> bitCount))) & 0xffff

	return [value & 0xff, value >> 8]
}

function compressChunk(data: Uint8Array, start: number, out: number[]): void {
	const end = Math.min(start + CHUNK_BYTES, data.length)
	const chunkStart = out.length

	out.push(0, 0)

	let current = start

	while (current < end) {
		const flagIndex = out.length
		let flags = 0

		out.push(0)

		for (let bit = 0; bit < 8 && current < end; bit++) {
			const d = current - start
			const maxLength = (0xffff >> copyTokenBitCount(d)) + 3
			const limit = Math.min(end - current, maxLength)
			let bestLength = 0
			let bestCandidate = 0

			// Matches are measured up to the longest token length only, and the search stops at the first candidate
			// that reaches it. Office picks among equal matches in its own way, so only some of the spec vectors come out
			// byte for byte; every output decompresses to its input.
			for (let candidate = current - 1; candidate >= start && bestLength < limit; candidate--) {
				let length = 0

				while (length < limit && data[current + length] === data[candidate + length]) {
					length++
				}

				if (length > bestLength) {
					bestLength = length
					bestCandidate = candidate
				}
			}

			if (bestLength >= 3) {
				const length = bestLength

				out.push(...packCopyToken(d, current - bestCandidate, length))
				flags |= 1 << bit
				current += length
			} else {
				out.push(data[current]!)
				current++
			}
		}

		out[flagIndex] = flags
	}

	const size = out.length - chunkStart

	if (size - 2 <= CHUNK_BYTES) {
		const [low, high] = chunkHeader(size, true)

		out[chunkStart] = low
		out[chunkStart + 1] = high

		return
	}

	// Compression did not fit: a raw chunk of 4096 bytes, padded with zeros ([MS-OVBA] §2.4.1.3.10).
	out.length = chunkStart
	out.push(...chunkHeader(CHUNK_BYTES + 2, false))

	for (let i = start; i < start + CHUNK_BYTES; i++) {
		out.push(i < end ? data[i]! : 0)
	}
}

export function ovbaCompress(data: Uint8Array): Uint8Array {
	const out: number[] = [0x01]

	for (let start = 0; start < data.length; start += CHUNK_BYTES) {
		compressChunk(data, start, out)
	}

	return Uint8Array.from(out)
}

// A container of raw (uncompressed) chunks; the length must be a multiple of 4096.
export function ovbaStore(data: Uint8Array): Uint8Array {
	const out = new Uint8Array(1 + (data.length / CHUNK_BYTES) * (CHUNK_BYTES + 2))
	let pos = 1

	out[0] = 0x01

	for (let start = 0; start < data.length; start += CHUNK_BYTES) {
		out.set(chunkHeader(CHUNK_BYTES + 2, false), pos)
		out.set(data.subarray(start, start + CHUNK_BYTES), pos + 2)
		pos += CHUNK_BYTES + 2
	}

	return out
}
