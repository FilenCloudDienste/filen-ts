import { describe, expect, it } from "vitest"
import { MACRO_PROJECT_LIMITS } from "../../core/macros/limits"
import { OvbaDecompressBudget, OvbaError, decompressContainer, type OvbaErrorKind } from "../../core/macros/ovba/decompress"
import { chunkHeader, ovbaCompress, ovbaStore, packCopyToken } from "./fixtures/ovbaCompress"

const MB = 1024 * 1024

function hex(text: string): Uint8Array {
	return Uint8Array.from(text.trim().split(/\s+/), byte => Number.parseInt(byte, 16))
}

function ascii(text: string): Uint8Array {
	return Uint8Array.from(text, char => char.charCodeAt(0))
}

function decompress(data: Uint8Array, budget = new OvbaDecompressBudget()): Uint8Array {
	return decompressContainer(data, budget)
}

function failure(run: () => unknown): OvbaErrorKind | undefined {
	try {
		run()
	} catch (error) {
		if (error instanceof OvbaError) {
			return error.kind
		}

		throw error
	}

	return undefined
}

// A container with one compressed chunk holding the given body (flag bytes and tokens), its header computed.
function compressedChunk(body: readonly number[], signature = 0b011): Uint8Array {
	return Uint8Array.from([0x01, ...chunkHeader(body.length + 2, true, signature), ...body])
}

// Deterministic pseudo-random bytes (xorshift32), so failures reproduce.
function noise(length: number, seed: number): Uint8Array {
	const out = new Uint8Array(length)
	let state = seed

	for (let i = 0; i < length; i++) {
		state ^= state << 13
		state ^= state >>> 17
		state ^= state << 5
		out[i] = state & 0xff
	}

	return out
}

// [MS-OVBA] §3.2 examples.
const VECTORS = [
	{
		name: "3.2.1 no compression",
		compressed: "01 19 B0 00 61 62 63 64 65 66 67 68 00 69 6A 6B 6C 6D 6E 6F 70 00 71 72 73 74 75 76 2E",
		text: "abcdefghijklmnopqrstuv.",
		// The test compressor reproduces the spec bytes exactly.
		exact: true
	},
	{
		name: "3.2.2 normal compression",
		compressed:
			"01 2F B0 00 23 61 61 61 62 63 64 65 82 66 00 70 61 67 68 69 6A 01 38 08 61 6B 6C 00 30 6D 6E 6F 70 06 71 02 70 04 10 72 73 74 75 76 10 77 78 79 7A 00 3C",
		text: "#aaabcdefaaaaghijaaaaaklaaamnopqaaaaaaaaaaaarstuvwxyzaaa",
		// Office chose other (equally long) matches than the spec's greedy pseudocode.
		exact: false
	},
	{
		name: "3.2.3 maximum compression",
		compressed: "01 03 B0 02 61 45 00",
		text: "a".repeat(73),
		exact: true
	}
]

describe("OVBA decompression", () => {
	for (const vector of VECTORS) {
		it(`decompresses the [MS-OVBA] ${vector.name} example`, () => {
			expect(decompress(hex(vector.compressed))).toEqual(ascii(vector.text))
		})

		it(`round trips the [MS-OVBA] ${vector.name} example through the test compressor`, () => {
			const compressed = ovbaCompress(ascii(vector.text))

			expect(decompress(compressed)).toEqual(ascii(vector.text))

			if (vector.exact) {
				expect(compressed).toEqual(hex(vector.compressed))
			}
		})
	}

	it("round trips text, runs, noise and every chunk boundary", () => {
		const source = 'Attribute VB_Name = "Module1"\r\nSub Hello()\r\n    MsgBox "Hello, world"\r\nEnd Sub\r\n'
		const samples = [
			new Uint8Array(0),
			ascii("x"),
			ascii(source.repeat(200)),
			new Uint8Array(4095).fill(0x61),
			new Uint8Array(4096).fill(0x61),
			new Uint8Array(4097).fill(0x61),
			noise(3 * 4096 + 17, 0x9e3779b9),
			Uint8Array.from({ length: 20_000 }, (_, i) => (i % 7 === 0 ? 0x20 : 0x41 + ((i * 31) % 26)))
		]

		for (const sample of samples) {
			expect(decompress(ovbaCompress(sample))).toEqual(sample)
		}
	})

	it("reads raw chunks, including the zero padding of a short incompressible tail", () => {
		const data = noise(4096 + 4000, 12345)
		const compressed = ovbaCompress(data)
		const decompressed = decompress(compressed)

		// Noise does not compress: both chunks are raw, the second padded to 4096 bytes.
		expect(compressed.length).toBe(1 + 2 * 4098)
		expect(decompressed.subarray(0, data.length)).toEqual(data)
		expect(decompressed.subarray(data.length)).toEqual(new Uint8Array(96))
		expect(decompress(ovbaStore(new Uint8Array(8192).fill(7)))).toEqual(new Uint8Array(8192).fill(7))
	})

	it("refuses a container without the signature byte", () => {
		expect(failure(() => decompress(new Uint8Array(0)))).toBe("corrupt")
		expect(failure(() => decompress(Uint8Array.from([0x00, ...hex("19 B0 00 61")])))).toBe("corrupt")
		expect(decompress(Uint8Array.from([0x01]))).toEqual(new Uint8Array(0))
	})

	it("refuses a chunk header with the wrong signature bits", () => {
		for (let signature = 0; signature < 8; signature++) {
			const result = failure(() => decompress(compressedChunk([0x00, 0x61], signature)))

			expect(result).toBe(signature === 0b011 ? undefined : "corrupt")
		}

		const raw = ovbaStore(new Uint8Array(4096))

		raw[2] = (raw[2]! & 0x8f) | 0x20

		expect(failure(() => decompress(raw))).toBe("corrupt")
	})

	it("refuses a copy token whose offset reaches before the chunk", () => {
		// "ab", then offset 3 at d = 2.
		expect(failure(() => decompress(compressedChunk([0b100, 0x61, 0x62, ...packCopyToken(2, 3, 3)])))).toBe("corrupt")
		// A copy token as the chunk's first token (d = 0).
		expect(failure(() => decompress(compressedChunk([0b1, ...packCopyToken(1, 1, 3)])))).toBe("corrupt")
		// Offsets are per chunk: a second chunk cannot copy from the first.
		const first = ovbaCompress(new Uint8Array(4096).fill(0x61)).subarray(1)
		const second = compressedChunk([0b10, 0x62, ...packCopyToken(1, 2, 3)]).subarray(1)

		expect(failure(() => decompress(Uint8Array.from([0x01, ...first, ...second])))).toBe("corrupt")
		// The same token with an offset inside the chunk is fine.
		expect(decompress(compressedChunk([0b100, 0x61, 0x62, ...packCopyToken(2, 2, 3)]))).toEqual(ascii("ababa"))
	})

	it("refuses a chunk that decompresses past 4096 bytes", () => {
		// At d = 1 a token can say length 4098: 4099 bytes in the chunk.
		expect(failure(() => decompress(compressedChunk([0b10, 0x61, ...packCopyToken(1, 1, 4098)])))).toBe("corrupt")
		// Exactly 4096 is fine; one more copy or literal is not.
		const full = [0b10, 0x61, ...packCopyToken(1, 1, 4095)]

		expect(decompress(compressedChunk(full))).toEqual(new Uint8Array(4096).fill(0x61))
		expect(failure(() => decompress(compressedChunk([0b10, 0x61, ...packCopyToken(1, 1, 4095), 0x00, 0x62])))).toBe("corrupt")
		expect(failure(() => decompress(compressedChunk([0b110, 0x61, ...packCopyToken(1, 1, 4095), ...packCopyToken(4096, 1, 3)])))).toBe(
			"corrupt"
		)
	})

	it("refuses raw chunks that do not hold exactly 4096 bytes", () => {
		const short = Uint8Array.from([0x01, ...chunkHeader(100, false), ...new Uint8Array(98)])

		expect(failure(() => decompress(short))).toBe("corrupt")
		expect(failure(() => decompress(ovbaStore(new Uint8Array(4096)).subarray(0, 4000)))).toBe("corrupt")
	})

	it("refuses cut-short headers and copy tokens", () => {
		expect(failure(() => decompress(Uint8Array.from([0x01, 0x19])))).toBe("corrupt")
		expect(failure(() => decompress(Uint8Array.from([0x01, ...chunkHeader(5, true), 0b10, 0x61, 0x00])))).toBe("corrupt")
	})

	it("ends a truncated last chunk with the data, as the spec does", () => {
		const whole = compressedChunk([0x00, 0x61, 0x62, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68])

		expect(decompress(whole.subarray(0, 7))).toEqual(ascii("abc"))
	})

	it("caps one stream at 8 MB", () => {
		const cap = MACRO_PROJECT_LIMITS.decompressedPerStream
		const chunk = ovbaCompress(new Uint8Array(4096).fill(0x61)).subarray(1)
		const chunks = cap / 4096
		const atCap = new Uint8Array(1 + chunks * chunk.length)

		atCap[0] = 0x01

		for (let i = 0; i < chunks; i++) {
			atCap.set(chunk, 1 + i * chunk.length)
		}

		expect(cap).toBe(8 * MB)
		expect(decompress(atCap).length).toBe(cap)

		const overCap = Uint8Array.from([...atCap, ...compressedChunk([0x00, 0x61]).subarray(1)])
		const budget = new OvbaDecompressBudget()

		expect(failure(() => decompress(overCap, budget))).toBe("limit")
		// A failed stream charges nothing.
		expect(budget.remaining).toBe(MACRO_PROJECT_LIMITS.decompressedPerProject)
	})

	it("takes a smaller stream cap but never a larger one", () => {
		const data = ovbaCompress(new Uint8Array(5000).fill(1))

		expect(failure(() => decompressContainer(data, new OvbaDecompressBudget(), { streamCap: 4999 }))).toBe("limit")
		expect(decompressContainer(data, new OvbaDecompressBudget(), { streamCap: 5000 }).length).toBe(5000)
		expect(
			failure(() => decompressContainer(ovbaCompress(new Uint8Array(8 * MB + 1)), new OvbaDecompressBudget(), { streamCap: 1e12 }))
		).toBe("limit")
	})

	it("caps one project at 64 MB across its streams", () => {
		const cap = MACRO_PROJECT_LIMITS.decompressedPerProject
		const chunk = ovbaCompress(new Uint8Array(4096).fill(0x61)).subarray(1)
		const stream = new Uint8Array(1 + 2048 * chunk.length)

		stream[0] = 0x01

		for (let i = 0; i < 2048; i++) {
			stream.set(chunk, 1 + i * chunk.length)
		}

		const budget = new OvbaDecompressBudget()

		expect(cap).toBe(64 * MB)

		for (let i = 0; i < cap / (8 * MB); i++) {
			expect(decompress(stream, budget).length).toBe(8 * MB)
		}

		expect(budget.remaining).toBe(0)
		expect(failure(() => decompress(compressedChunk([0x00, 0x61]), budget))).toBe("limit")
		// An empty stream still fits.
		expect(decompress(Uint8Array.from([0x01]), budget).length).toBe(0)
	})

	it("never raises the project cap", () => {
		expect(new OvbaDecompressBudget(1e12).remaining).toBe(MACRO_PROJECT_LIMITS.decompressedPerProject)
		expect(new OvbaDecompressBudget(-5).remaining).toBe(0)
		expect(new OvbaDecompressBudget(Number.NEGATIVE_INFINITY).remaining).toBe(0)
		expect(new OvbaDecompressBudget(Number.POSITIVE_INFINITY).remaining).toBe(MACRO_PROJECT_LIMITS.decompressedPerProject)

		const budget = new OvbaDecompressBudget(10)

		expect(failure(() => decompress(ovbaCompress(new Uint8Array(11)), budget))).toBe("limit")
		expect(decompress(ovbaCompress(new Uint8Array(10)), budget).length).toBe(10)
		expect(budget.remaining).toBe(0)
	})

	it("allocates for the bytes produced, never for sizes the data declares", () => {
		// Headers that each declare a full chunk while the data holds almost nothing.
		const liars = Uint8Array.from([0x01, ...chunkHeader(4098, true), 0x00, 0x61])

		expect(decompress(liars).buffer.byteLength).toBe(1)

		// Many empty compressed chunks (a lone flag byte each): no output, no buffer.
		const empty = [0x01]

		for (let i = 0; i < 1000; i++) {
			empty.push(...chunkHeader(3, true), 0x00)
		}

		expect(decompress(Uint8Array.from(empty)).buffer.byteLength).toBe(0)

		// A small stream gets a buffer of its own size, not the 64 KB starting capacity or a cap.
		const small = decompress(ovbaCompress(ascii("Sub A()\r\nEnd Sub\r\n")))

		expect(small.buffer.byteLength).toBe(small.length)

		// A large stream grows to fit and is returned at its exact length.
		const large = decompress(ovbaCompress(noise(300_000, 7)))

		expect(large.length).toBe(300_000)
		expect(large.buffer.byteLength).toBe(large.length)
	})

	it("fails closed on a NaN project cap", () => {
		const budget = new OvbaDecompressBudget(Number.NaN)

		expect(budget.remaining).toBe(0)
		expect(failure(() => decompress(ovbaCompress(ascii("Sub A()\r\nEnd Sub\r\n")), budget))).toBe("limit")
		expect(budget.remaining).toBe(0)
		expect(failure(() => budget.charge(Number.NaN))).toBe("limit")
		expect(failure(() => new OvbaDecompressBudget().charge(Number.NaN))).toBe("limit")
		expect(failure(() => new OvbaDecompressBudget().charge(-1))).toBe("limit")
	})

	it("fails closed on a NaN stream cap", () => {
		const budget = new OvbaDecompressBudget()

		expect(failure(() => decompressContainer(ovbaCompress(ascii("Sub A()\r\nEnd Sub\r\n")), budget, { streamCap: Number.NaN }))).toBe(
			"limit"
		)
		expect(failure(() => decompressContainer(ovbaCompress(new Uint8Array(9 * MB)), budget, { streamCap: Number.NaN }))).toBe("limit")
		expect(failure(() => decompressContainer(ovbaCompress(ascii("Sub A()")), budget, { streamCap: -1 }))).toBe("limit")
		expect(budget.remaining).toBe(MACRO_PROJECT_LIMITS.decompressedPerProject)
	})
})
