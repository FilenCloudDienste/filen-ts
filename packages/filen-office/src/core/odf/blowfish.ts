// Blowfish (Schneier, 1993) in 64-bit cipher feedback, decryption only: the cipher of ODF 1.0/1.1 packages
// ("Blowfish CFB", ODF 1.2 Part 3 §3.8.2). The P-array and S-boxes are the fractional hexadecimal digits of pi,
// computed once on first use (Machin's formula in fixed point) instead of being shipped as a 4 KiB table.

const P_WORDS = 18
const S_WORDS = 1024
const TABLE_WORDS = P_WORDS + S_WORDS
const GUARD_BITS = 64n

let initial: Uint32Array | undefined

// atan(1/x) scaled by `unity`, by its alternating series.
function arctanInverse(x: bigint, unity: bigint): bigint {
	const square = x * x
	let power = unity / x
	let sum = 0n
	let divisor = 1n
	let add = true

	while (power !== 0n) {
		const term = power / divisor

		sum = add ? sum + term : sum - term
		power /= square
		divisor += 2n
		add = !add
	}

	return sum
}

// The first 1042 32-bit words of pi's fractional part: P1..P18, then S1..S4.
function piWords(): Uint32Array {
	if (initial !== undefined) return initial

	const bits = BigInt(TABLE_WORDS * 32)
	const unity = 1n << (bits + GUARD_BITS)
	const pi = 16n * arctanInverse(5n, unity) - 4n * arctanInverse(239n, unity)
	const fraction = (pi - 3n * unity) >> GUARD_BITS
	const hex = fraction.toString(16).padStart(TABLE_WORDS * 8, "0")
	const words = new Uint32Array(TABLE_WORDS)

	for (let index = 0; index < TABLE_WORDS; index++) words[index] = Number.parseInt(hex.slice(index * 8, index * 8 + 8), 16)

	initial = words

	return words
}

class Blowfish {
	private readonly p: Uint32Array
	private readonly s: Uint32Array
	private left = 0
	private right = 0

	constructor(key: Uint8Array) {
		if (key.length === 0 || key.length > 56) throw new RangeError("A Blowfish key is 1 to 56 bytes")

		const words = piWords()

		this.p = words.slice(0, P_WORDS)
		this.s = words.slice(P_WORDS)

		let at = 0

		for (let index = 0; index < P_WORDS; index++) {
			let word = 0

			for (let byte = 0; byte < 4; byte++) {
				word = (word << 8) | (key[at] ?? 0)
				at = (at + 1) % key.length
			}

			this.p[index] = (this.p[index] ?? 0) ^ word
		}

		this.left = 0
		this.right = 0

		for (let index = 0; index < P_WORDS; index += 2) {
			this.encrypt()
			this.p[index] = this.left
			this.p[index + 1] = this.right
		}

		for (let index = 0; index < S_WORDS; index += 2) {
			this.encrypt()
			this.s[index] = this.left
			this.s[index + 1] = this.right
		}
	}

	private f(x: number): number {
		const s = this.s
		const a = s[x >>> 24] ?? 0
		const b = s[256 + ((x >>> 16) & 0xff)] ?? 0
		const c = s[512 + ((x >>> 8) & 0xff)] ?? 0
		const d = s[768 + (x & 0xff)] ?? 0

		return ((((a + b) >>> 0) ^ c) + d) >>> 0
	}

	// Encrypts (left, right) in place.
	encrypt(): void {
		const p = this.p
		let left = this.left
		let right = this.right

		for (let round = 0; round < 16; round++) {
			left = (left ^ (p[round] ?? 0)) >>> 0
			right = (right ^ this.f(left)) >>> 0

			const swap = left

			left = right
			right = swap
		}

		this.left = (right ^ (p[17] ?? 0)) >>> 0
		this.right = (left ^ (p[16] ?? 0)) >>> 0
	}

	block(left: number, right: number): readonly [number, number] {
		this.left = left >>> 0
		this.right = right >>> 0
		this.encrypt()

		return [this.left, this.right]
	}
}

// One block encrypted: an 8-byte input, big-endian words (for the cipher's published test vectors).
export function blowfishEncryptBlock(key: Uint8Array, block: Uint8Array): Uint8Array {
	const cipher = new Blowfish(key)
	const view = new DataView(block.buffer, block.byteOffset, 8)
	const [left, right] = cipher.block(view.getUint32(0), view.getUint32(4))
	const out = new Uint8Array(8)
	const outView = new DataView(out.buffer)

	outView.setUint32(0, left)
	outView.setUint32(4, right)

	return out
}

// CFB-64 decryption with an 8-byte IV, any length.
export function blowfishCfbDecrypt(key: Uint8Array, iv: Uint8Array, data: Uint8Array): Uint8Array {
	if (iv.length !== 8) throw new RangeError("A Blowfish IV is 8 bytes")

	const cipher = new Blowfish(key)
	const register = iv.slice()
	const view = new DataView(register.buffer)
	const out = new Uint8Array(data.length)

	for (let at = 0; at < data.length; at++) {
		const k = at & 7

		if (k === 0) {
			const [left, right] = cipher.block(view.getUint32(0), view.getUint32(4))

			view.setUint32(0, left)
			view.setUint32(4, right)
		}

		const input = data[at] ?? 0

		out[at] = input ^ (register[k] ?? 0)
		register[k] = input
	}

	return out
}
