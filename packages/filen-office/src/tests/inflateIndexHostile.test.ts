import { inflateRawSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { crc32, ZipError } from "@filen/office/core/opc"
import { deflateCeiling, InflateIndex, inflateInto, type InflateInput } from "../core/opc/inflateIndex"
import { fixedHuffman } from "./fixedHuffman"
import { budget, cpuMs } from "./timing"

// Deflate streams built to cost time without output: an entry whose compressed bytes pass what its size can need is
// refused before a byte is read, and within that bound a run of empty blocks is decoded in slices the clock bounds,
// with checkpoints by input so a read after it never decodes it again.

function counted(compressed: Uint8Array, reads: { bytes: number }): InflateInput {
	return {
		size: compressed.length,
		read: (offset, length) => {
			reads.bytes += length

			return Promise.resolve(compressed.slice(offset, offset + length))
		}
	}
}

class Bits {
	private readonly bytes: number[] = []
	private acc = 0
	private n = 0

	put(value: number, count: number): void {
		for (let k = 0; k < count; k++) {
			this.acc |= ((value >>> k) & 1) << this.n
			this.n++

			if (this.n === 8) {
				this.bytes.push(this.acc)
				this.acc = 0
				this.n = 0
			}
		}
	}

	// A Huffman code, most significant bit first.
	code(value: number, length: number): void {
		for (let k = length - 1; k >= 0; k--) this.put((value >>> k) & 1, 1)
	}

	get length(): number {
		return this.bytes.length
	}

	done(): Uint8Array {
		if (this.n > 0) this.bytes.push(this.acc)

		return Uint8Array.from(this.bytes)
	}
}

// An empty fixed-code block: its header and the end-of-block code (RFC 1951 §3.2.6: 256 is 0000000).
function emptyFixedBlock(bits: Bits): void {
	bits.put(0, 1)
	bits.put(1, 2)
	bits.code(0, 7)
}

// A final fixed-code block of `count` zero bytes: a literal 0 then matches of 258 at distance 1.
function zeros(bits: Bits, count: number): void {
	bits.put(1, 1)
	bits.put(1, 2)
	bits.code(0x30, 8)

	let left = count - 1

	while (left >= 258) {
		// Length 258: symbol 285, an 8-bit code (280..287 → 11000000 + n); distance 1: code 0 of 5 bits.
		bits.code(0xc0 + 5, 8)
		bits.code(0, 5)
		left -= 258
	}

	for (; left > 0; left--) bits.code(0x30, 8)

	bits.code(0, 7)
}

const SIZE = 4 * 1024 * 1024

// Canonical Huffman codes for `lengths` (RFC 1951 §3.2.2).
function canonical(lengths: readonly number[]): number[] {
	const counts = new Array<number>(16).fill(0)

	for (const length of lengths) counts[length] = (counts[length] ?? 0) + 1

	counts[0] = 0

	const next = new Array<number>(16).fill(0)
	let code = 0

	for (let length = 1; length <= 15; length++) {
		code = (code + (counts[length - 1] ?? 0)) << 1
		next[length] = code
	}

	return lengths.map(length => {
		if (length === 0) return 0

		const assigned = next[length] ?? 0

		next[length] = assigned + 1

		return assigned
	})
}

// Literal/length code lengths: end-of-block 1 bit, length 3 (257) 2 bits, literals 0..12 3..15 bits and 13 15 bits.
const LITERAL_LENGTHS = Array.from({ length: 258 }, (_, symbol) =>
	symbol === 256 ? 1 : symbol === 257 ? 2 : symbol <= 12 ? symbol + 3 : symbol === 13 ? 15 : 0
)
// Distance code lengths 1..14, 15, 15: codes 14 and 15 (distances 129-192 and 193-256) take 15 bits.
const DISTANCE_LENGTHS = Array.from({ length: 16 }, (_, code) => Math.min(code + 1, 15))
const LITERAL_CODES = canonical(LITERAL_LENGTHS)
const DISTANCE_CODES = canonical(DISTANCE_LENGTHS)
// Code length codes: 0..12 take 4 bits, 13..18 take 5 (a complete code, which zlib requires).
const CODE_LENGTH_LENGTHS = Array.from({ length: 19 }, (_, symbol) => (symbol <= 12 ? 4 : 5))
const CODE_LENGTH_CODES = canonical(CODE_LENGTH_LENGTHS)
// The order code length code lengths are sent in (RFC 1951 §3.2.7).
const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15]

function codeLength(bits: Bits, symbol: number): void {
	bits.code(CODE_LENGTH_CODES[symbol] ?? 0, CODE_LENGTH_LENGTHS[symbol] ?? 0)
}

// A dynamic block header carrying LITERAL_LENGTHS and DISTANCE_LENGTHS, codes up to 15 bits (the most a decoding table
// can need), so a single-level table costs 2 × 2^15 entries to build.
function dynamicHeader(bits: Bits, final: boolean): void {
	bits.put(final ? 1 : 0, 1)
	bits.put(2, 2)
	bits.put(LITERAL_LENGTHS.length - 257, 5)
	bits.put(DISTANCE_LENGTHS.length - 1, 5)
	bits.put(19 - 4, 4)

	for (const symbol of CODE_LENGTH_ORDER) bits.put(CODE_LENGTH_LENGTHS[symbol] ?? 0, 3)

	const all = [...LITERAL_LENGTHS, ...DISTANCE_LENGTHS]

	for (let k = 0; k < all.length;) {
		const length = all[k] ?? 0
		let run = 1

		while (length === 0 && all[k + run] === 0 && run < 138) run++

		if (run >= 11) {
			codeLength(bits, 18)
			bits.put(run - 11, 7)
		} else if (run >= 3) {
			codeLength(bits, 17)
			bits.put(run - 3, 3)
		} else {
			codeLength(bits, length)
			run = 1
		}

		k += run
	}
}

function literal(bits: Bits, symbol: number): void {
	bits.code(LITERAL_CODES[symbol] ?? 0, LITERAL_LENGTHS[symbol] ?? 0)
}

// A copy of 3 bytes from `distance` back, through distance code `code`.
function match(bits: Bits, code: number, distance: number): void {
	const base = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193][code] ?? 0

	literal(bits, 257)
	bits.code(DISTANCE_CODES[code] ?? 0, DISTANCE_LENGTHS[code] ?? 0)
	bits.put(distance - base, Math.max(0, (code >> 1) - 1))
}

function inputOf(compressed: Uint8Array): InflateInput {
	return { size: compressed.length, read: (offset, length) => Promise.resolve(compressed.slice(offset, offset + length)) }
}

// Empty blocks up to the bound's slack, then SIZE zero bytes.
function padded(): Uint8Array {
	const bits = new Bits()

	while (bits.length < SIZE - 64 * 1024) emptyFixedBlock(bits)

	zeros(bits, SIZE)

	return bits.done()
}

describe("hostile deflate streams", () => {
	it("refuses an entry whose compressed bytes pass what its size can need, before reading any", async () => {
		const reads = { bytes: 0 }
		const compressed = new Uint8Array(deflateCeiling(1000) + 1)

		await expect(InflateIndex.build(counted(compressed, reads), { size: 1000, crc32: 0 })).rejects.toBeInstanceOf(ZipError)
		expect(reads.bytes).toBe(0)
	})

	it("indexes a fixed-Huffman stream larger than its incompressible data", async () => {
		const data = new Uint8Array(300_000)
		let seed = 0x2545f491

		for (let at = 0; at < data.length; at++) {
			seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0
			data[at] = seed >>> 24
		}

		const compressed = fixedHuffman(data)

		// Past what an encoder that falls back to stored blocks would emit.
		expect(compressed.length).toBeGreaterThan(data.length + 5 * Math.ceil(data.length / 16_383) + 1024)
		expect(new Uint8Array(inflateRawSync(compressed))).toEqual(data)

		const index = await InflateIndex.build(inputOf(compressed), { size: data.length, crc32: crc32(data), every: 64 * 1024 })

		for (const [offset, length] of [
			[0, 1000],
			[65_000, 70_000],
			[data.length - 10, 10]
		] as const)
			expect(await index.read(offset, length)).toEqual(data.slice(offset, offset + length))
	})

	it("decodes empty blocks in slices the clock bounds, and reads after them start past them", async () => {
		const compressed = padded()
		const raw = new Uint8Array(SIZE)

		expect(compressed.length).toBeLessThanOrEqual(deflateCeiling(SIZE))

		// The longest slice in this thread's CPU time: what a slice computed between two yields, not the wall time a
		// busy machine adds while the thread waits.
		let longest = 0
		let last = cpuMs()
		const slicing = {
			sliceMs: 8,
			now: () => performance.now(),
			pause: () => {
				longest = Math.max(longest, cpuMs() - last)

				return new Promise<void>(resolve => {
					setImmediate(() => {
						last = cpuMs()
						resolve()
					})
				})
			}
		}
		const reads = { bytes: 0 }
		const start = cpuMs()
		const index = await InflateIndex.build(counted(compressed, reads), { size: SIZE, crc32: crc32(raw), slicing })
		const spent = cpuMs() - start
		const perMiB = spent / (compressed.length / 1_048_576)

		process.stdout.write(
			`empty fixed blocks: ${String(compressed.length)} B → ${String(SIZE)} B, ${spent.toFixed(0)} ms CPU (${perMiB.toFixed(0)} ms/MiB), longest slice ${longest.toFixed(1)} ms, ${String(index.checkpoints.length)} checkpoints\n`
		)
		expect(perMiB).toBeLessThan(budget(200))
		expect(longest).toBeLessThan(budget(50))

		// The first byte's checkpoint is past the empty blocks: the read takes the zeros' block only.
		reads.bytes = 0

		expect(Array.from(await index.read(0, 4))).toEqual([0, 0, 0, 0])
		expect(reads.bytes).toBeLessThanOrEqual(3 * 1024 * 1024)
	}, 60_000)

	it("decodes 15-bit codes through the tables' second level", async () => {
		const bits = new Bits()

		dynamicHeader(bits, true)

		for (let round = 0; round < 20; round++) for (let symbol = 0; symbol <= 13; symbol++) literal(bits, symbol)

		match(bits, 15, 200)
		match(bits, 14, 150)
		match(bits, 13, 100)
		match(bits, 0, 1)
		literal(bits, 256)

		const compressed = bits.done()
		const expected = new Uint8Array(inflateRawSync(compressed))
		const out = new Uint8Array(expected.length)

		expect(expected.length).toBe(20 * 14 + 4 * 3)
		expect(await inflateInto(inputOf(compressed), out, () => undefined)).toBe(expected.length)
		expect(out).toEqual(expected)

		// Checkpoints inside the block restore its two-level tables from its code lengths.
		const index = await InflateIndex.build(inputOf(compressed), { size: expected.length, crc32: crc32(expected), every: 64 })

		expect(index.checkpoints.length).toBeGreaterThan(3)

		for (let offset = 0; offset < expected.length; offset += 37) {
			const length = Math.min(50, expected.length - offset)

			expect(await index.read(offset, length)).toEqual(expected.subarray(offset, offset + length))
		}
	})

	it("builds a 15-bit block header in time linear in its symbols, not in 2^15", async () => {
		// Empty dynamic blocks with 15-bit codes up to what deflateCeiling lets a 1 MiB entry carry, then its zeros.
		const size = 1024 * 1024
		const bits = new Bits()
		let blocks = 0

		while (bits.length < deflateCeiling(size) - 16 * 1024) {
			dynamicHeader(bits, false)
			literal(bits, 256)
			blocks++
		}

		zeros(bits, size)

		const compressed = bits.done()

		expect(compressed.length).toBeLessThanOrEqual(deflateCeiling(size))

		const out = new Uint8Array(size)
		let spent = Infinity

		// The least of a few runs: CPU time this thread spent.
		for (let run = 0; run < 3; run++) {
			const start = cpuMs()

			expect(await inflateInto(inputOf(compressed), out, () => undefined)).toBe(size)

			spent = Math.min(spent, cpuMs() - start)
		}

		const perMiB = spent / (compressed.length / 1_048_576)

		process.stdout.write(
			`empty 15-bit dynamic blocks: ${String(blocks)} in ${String(compressed.length)} B, ${spent.toFixed(0)} ms CPU (${perMiB.toFixed(0)} ms/MiB)\n`
		)
		// Single-level tables spent about 900 ms/MiB here; two-level ones about 50.
		expect(perMiB).toBeLessThan(budget(150))
	}, 60_000)
})
