// Matroska elements written byte by byte, for the probe tests.

function concat(...parts: (Uint8Array | number[])[]): Uint8Array {
	const arrays = parts.map(part => (part instanceof Uint8Array ? part : Uint8Array.from(part)))
	const out = new Uint8Array(arrays.reduce((sum, part) => sum + part.length, 0))
	let offset = 0

	for (const part of arrays) {
		out.set(part, offset)
		offset += part.length
	}

	return out
}

function ebmlId(id: number): number[] {
	const bytes: number[] = []

	for (let value = id; value > 0; value = Math.floor(value / 256)) {
		bytes.unshift(value & 0xff)
	}

	return bytes
}

// A 4-byte size: marker bit 0x10 in the first byte.
export function element(id: number, ...payload: (Uint8Array | number[])[]): Uint8Array {
	const body = concat(...payload)

	return concat(
		ebmlId(id),
		[0x10 | ((body.length >>> 24) & 0x0f), (body.length >>> 16) & 0xff, (body.length >>> 8) & 0xff, body.length & 0xff],
		body
	)
}

export function uintElement(id: number, value: number): Uint8Array {
	const bytes: number[] = []

	for (let rest = value; bytes.length === 0 || rest > 0; rest = Math.floor(rest / 256)) {
		bytes.unshift(rest % 256)
	}

	return element(id, bytes)
}

export function stringElement(id: number, value: string): Uint8Array {
	return element(id, [...new TextEncoder().encode(value)])
}

// A Matroska file of one minute holding `entries` as its TrackEntry elements' payloads, in a Segment of unknown size.
export function mkvOf(...entries: Uint8Array[][]): Uint8Array {
	const duration = new Uint8Array(8)

	new DataView(duration.buffer).setFloat64(0, 60_000)

	return concat(
		element(0x1a45dfa3, stringElement(0x4282, "matroska")),
		[0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
		element(0x1549a966, uintElement(0x2ad7b1, 1_000_000), element(0x4489, duration)),
		element(0x1654ae6b, ...entries.map(fields => element(0xae, ...fields)))
	)
}
