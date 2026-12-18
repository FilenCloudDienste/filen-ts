import { describe, expect, it } from "vitest"
import { matchBlocks } from "../core/odt/write/match"

function lcsLength(a: readonly string[], b: readonly string[]): number {
	let row = new Uint32Array(b.length + 1)

	for (let i = a.length - 1; i >= 0; i--) {
		const next = new Uint32Array(b.length + 1)

		for (let j = b.length - 1; j >= 0; j--) {
			next[j] = a[i] === b[j] ? (row[j + 1] ?? 0) + 1 : Math.max(row[j] ?? 0, next[j + 1] ?? 0)
		}

		row = next
	}

	return row[0] ?? 0
}

// Checks the match is an order-preserving pairing of equal keys and returns its size.
function checkMatch(a: readonly string[], b: readonly string[], out: Int32Array): number {
	let last = -1
	let count = 0

	for (let i = 0; i < a.length; i++) {
		const j = out[i] ?? -1

		if (j === -1) continue

		expect(j).toBeGreaterThan(last)
		expect(b[j]).toBe(a[i])
		last = j
		count++
	}

	return count
}

function seeded(seed: number): () => number {
	let s = seed >>> 0

	return () => {
		s = (Math.imul(s, 1664525) + 1013904223) >>> 0

		return s / 2 ** 32
	}
}

describe("matchBlocks", () => {
	it("finds a longest common subsequence on random edits", () => {
		const random = seeded(7)

		for (let round = 0; round < 300; round++) {
			const alphabet = 1 + Math.floor(random() * 6)
			const a = Array.from({ length: Math.floor(random() * 40) }, () => String(Math.floor(random() * alphabet)))
			const b = Array.from({ length: Math.floor(random() * 40) }, () => String(Math.floor(random() * alphabet)))
			const out = matchBlocks(a, b)

			expect(checkMatch(a, b, out)).toBe(lcsLength(a, b))
		}
	})

	it("keeps the rest of a long document matched after a large paste and edits at both ends", () => {
		const source = Array.from({ length: 6000 }, (_, i) => `p${i}`)
		const pasted = Array.from({ length: 500 }, (_, i) => `new${i}`)
		const edited = ["first changed", ...source.slice(1, 100), ...pasted, ...source.slice(100, 5999), "last changed"]
		const out = matchBlocks(source, edited)

		expect(checkMatch(source, edited, out)).toBe(5998)
		expect(out[100]).toBe(600)
		expect(out[5998]).toBe(edited.length - 2)
	})

	it("keeps every distinct block matched when pasted blocks repeat an existing key", () => {
		const source = ["head", ...Array.from({ length: 3000 }, (_, i) => (i % 3 === 0 ? "" : `p${i}`)), "tail"]
		const pasted = Array.from({ length: 200 }, () => "")
		const edited = ["head changed", ...pasted, ...source.slice(1, 3001), "tail changed"]
		const out = matchBlocks(source, edited)

		expect(checkMatch(source, edited, out)).toBe(3000)

		// Empty paragraphs may pair with any equal copy; every other block keeps its own place.
		for (let i = 1; i <= 3000; i++) if (source[i] !== "") expect(out[i]).toBe(i + 200)
	})

	it("matches unique keys when the middle is too costly to diff in full", () => {
		const random = seeded(11)
		const shuffled = Array.from({ length: 40000 }, (_, i) => `x${i}`)
		const replaced = shuffled.map(() => `y${Math.floor(random() * 1e9)}`)
		// Every other block replaced in both directions: d is about the whole length, past the budget.
		const source = shuffled.flatMap((key, i) => (i % 2 === 0 ? [key] : [key, `a${i}`]))
		const edited = shuffled.flatMap((key, i) => (i % 2 === 0 ? [replaced[i] ?? "", key] : [key]))
		const out = matchBlocks(source, edited)

		expect(checkMatch(source, edited, out)).toBe(40000)
	})
	it("matches nothing, at once, when no edited key is in the source", () => {
		const source = Array.from({ length: 20000 }, (_, i) => `p${i}`)
		const out = matchBlocks(
			source,
			source.map((_, i) => `q${i}`)
		)

		expect(out.every(j => j === -1)).toBe(true)
	})

	it("keeps repeated blocks matched in a long document whose other blocks all changed", () => {
		const source = Array.from({ length: 20000 }, (_, i) => (i % 3 === 0 ? "" : `p${i}`))
		const edited = source.map((_, i) => (i % 3 === 0 ? "" : `r${i}`))
		const out = matchBlocks(source, edited)

		expect(checkMatch(source, edited, out)).toBe(6667)

		for (let i = 0; i < source.length; i += 3) expect(out[i]).toBe(i)
	})

	it("returns a valid match for a reversed long document", () => {
		const source = Array.from({ length: 20000 }, (_, i) => (i % 5 === 0 ? "" : `p${i}`))
		const edited = [...source].reverse()

		expect(checkMatch(source, edited, matchBlocks(source, edited))).toBeGreaterThan(0)
	})
})
