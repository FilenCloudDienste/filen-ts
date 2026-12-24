import { describe, expect, it } from "vitest"
import { comparePdfText, PDF_COMPARE_MAX_CHANGES, PDF_COMPARE_SNIPPET_CHARS } from "../../core/pdfedit/compare"
import { rng } from "../mulberry32"

const words = (text: string): number => (text.length === 0 ? 0 : text.split(" ").length)

// Longest common subsequence length, the reference a minimal diff keeps.
function lcs(a: readonly string[], b: readonly string[]): number {
	let row = new Array<number>(b.length + 1).fill(0)

	for (const word of a) {
		const next = [0]

		b.forEach((other, j) => {
			next.push(word === other ? (row[j] ?? 0) + 1 : Math.max(row[j + 1] ?? 0, next[j] ?? 0))
		})
		row = next
	}

	return row[b.length] ?? 0
}

describe("comparePdfText", () => {
	it("finds nothing between the same text, whatever its spacing, line breaks or normal form", () => {
		const result = comparePdfText(["The  quick\nbrown fox", "café"], ["The quick brown\nfox", "café"])

		expect(result.changes).toEqual([])
		expect(result.oldWords).toBe(5)
		expect(result.newWords).toBe(5)
	})

	it("does not count text that moved across a page break", () => {
		const result = comparePdfText(["one two three", "four five"], ["one two", "three four five"])

		expect(result.changes).toEqual([])
	})

	it("reports added, removed and changed words with their pages", () => {
		const result = comparePdfText(
			["The parties agree to pay 100 euros", "within 30 days of notice."],
			["The parties agree to pay 250 euros", "within 30 days of written notice.", "Signed."]
		)

		expect(result.changes).toEqual([
			{ kind: "changed", oldPage: 0, newPage: 0, removed: "100", added: "250" },
			{ kind: "added", oldPage: 1, newPage: 1, removed: "", added: "written" },
			{ kind: "added", oldPage: 1, newPage: 2, removed: "", added: "Signed." }
		])
	})

	it("reports a removal on the page of the text that follows it", () => {
		const result = comparePdfText(["alpha beta", "gamma delta"], ["alpha", "gamma delta"])

		expect(result.changes).toEqual([{ kind: "removed", oldPage: 0, newPage: 1, removed: "beta", added: "" }])
	})

	it("diffs repeated words (no word unique to both sides) minimally", () => {
		const result = comparePdfText(["a b a b a b"], ["a b b a b"])

		expect(result.changes).toEqual([{ kind: "removed", oldPage: 0, newPage: 0, removed: "a", added: "" }])
	})

	it("reports everything as added or removed when one side has no text", () => {
		expect(comparePdfText([""], ["new text"]).changes).toEqual([
			{ kind: "added", oldPage: 0, newPage: 0, removed: "", added: "new text" }
		])
		expect(comparePdfText(["old text", ""], [""]).changes).toEqual([
			{ kind: "removed", oldPage: 0, newPage: 0, removed: "old text", added: "" }
		])
		expect(comparePdfText([], []).changes).toEqual([])
	})

	it("keeps every word once: kept words plus removed are the old text, plus added the new", () => {
		const random = rng(7)

		for (let round = 0; round < 200; round++) {
			const vocabulary = 2 + Math.floor(random() * 12)
			const make = (): string[] =>
				Array.from({ length: Math.floor(random() * 40) }, () => `w${String(Math.floor(random() * vocabulary))}`)
			const a = make()
			const b = make()
			const result = comparePdfText([a.join(" ")], [b.join(" ")])
			const removed = result.changes.reduce((sum, change) => sum + words(change.removed), 0)
			const added = result.changes.reduce((sum, change) => sum + words(change.added), 0)

			expect(a.length - removed).toBe(b.length - added)
			// A short text is diffed minimally.
			expect(a.length - removed).toBe(lcs(a, b))
		}
	})

	it("cuts a long change's text and caps the list", () => {
		const long = Array.from({ length: 200 }, (_, index) => `word${String(index)}`).join(" ")
		const cut = comparePdfText([""], [long]).changes[0]

		expect(cut?.added.length).toBe(PDF_COMPARE_SNIPPET_CHARS + 1)
		expect(cut?.added.endsWith("…")).toBe(true)

		const before = Array.from({ length: PDF_COMPARE_MAX_CHANGES + 10 }, (_, index) => `keep${String(index)} old`).join(" ")
		const after = Array.from({ length: PDF_COMPARE_MAX_CHANGES + 10 }, (_, index) => `keep${String(index)} new`).join(" ")
		const capped = comparePdfText([before], [after])

		expect(capped.changes).toHaveLength(PDF_COMPARE_MAX_CHANGES)
		expect(capped.capped).toBe(true)
	})

	it("never cuts a change's text inside a surrogate pair", () => {
		// 239 code units, then a two-unit character straddling the cut.
		const cut = comparePdfText([""], [`${"a".repeat(238)} 𝒜b`]).changes[0]?.added ?? ""

		expect(cut).toBe(`${"a".repeat(238)} …`)

		const fits = comparePdfText([""], [`${"a".repeat(237)} 𝒜b`]).changes[0]?.added ?? ""

		expect(fits).toBe(`${"a".repeat(237)} 𝒜…`)
	})

	it("bounds many fully rewritten stretches between unchanged markers", () => {
		const paragraphs = 400
		const paragraph = (index: number, side: string): string =>
			`marker${String(index)} ${Array.from({ length: 300 }, (_, word) => `${side}${String(index)}x${String(word)}`).join(" ")}`
		const before = [Array.from({ length: paragraphs }, (_, index) => paragraph(index, "old")).join(" ")]
		const after = [Array.from({ length: paragraphs }, (_, index) => paragraph(index, "new")).join(" ")]
		const started = performance.now()
		const result = comparePdfText(before, after)

		expect(performance.now() - started).toBeLessThan(5_000)
		expect(result.changes).toHaveLength(paragraphs)
		expect(result.changes.every(change => change.kind === "changed")).toBe(true)
	})

	it("keeps the unchanged text between two long insertions in a short document", () => {
		const run = (name: string, count: number): string =>
			Array.from({ length: count }, (_, index) => `${name}${String(index)}`).join(" ")
		const parts = [run("a", 80), run("b", 80), run("c", 80)] as const
		const before = parts.join(" ")
		const after = [parts[0], run("x", 270), parts[1], run("y", 270), parts[2]].join(" ")
		// Also behind unchanged text, which leaves the stretch to diff as short.
		const head = run("head", 1_000)

		for (const [old, current] of [
			[before, after],
			[`${head} ${before}`, `${head} ${after}`]
		] as const) {
			const { changes } = comparePdfText([old], [current])

			expect(changes.map(({ kind, removed }) => ({ kind, removed }))).toEqual([
				{ kind: "added", removed: "" },
				{ kind: "added", removed: "" }
			])
			expect(changes[0]?.added.startsWith("x0 x1 ")).toBe(true)
			expect(changes[1]?.added.startsWith("y0 y1 ")).toBe(true)
		}
	})

	it("compares a long document in near-linear time", () => {
		const page = (index: number): string =>
			Array.from({ length: 400 }, (_, word) => `p${String(index)}w${String(word % 50)} the and of`).join(" ")
		const before = Array.from({ length: 300 }, (_, index) => page(index))
		const after = before.map((text, index) => (index % 10 === 0 ? `${text} inserted${String(index)}` : text))
		const started = performance.now()
		const result = comparePdfText(before, after)

		expect(result.changes).toHaveLength(30)
		expect(result.changes.every(change => change.kind === "added")).toBe(true)
		expect(performance.now() - started).toBeLessThan(5_000)
	})
})
