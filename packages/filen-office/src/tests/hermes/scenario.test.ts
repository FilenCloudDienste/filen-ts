import { readFileSync } from "node:fs"
import { describe, expect, it, vi } from "vitest"
import { decodeBase64, decodeBase64Bytes, encodeBase64, encodeBase64Bytes } from "../../core/xml/base64"
import { runScenario } from "../../scripts/hermes/scenario"

// The scenario src/scripts/hermes/run.ts runs under Hermes, here from source under V8: it must stay green
// without a Hermes CLI. CompressionStream is hidden, as in Hermes, so saves deflate through fflate.

function fixture(name: string): { name: string; bytes: Uint8Array } {
	return { name, bytes: new Uint8Array(readFileSync(new URL(`../fixtures/${name}`, import.meta.url))) }
}

describe("Hermes scenario under V8", () => {
	it("opens, lays out, edits, saves and reopens; unedited saves are the source", async () => {
		vi.stubGlobal("CompressionStream", undefined)

		const result = await runScenario([fixture("01-plain.docx"), fixture("04-comments-tracked.docx"), fixture("06-textbox-shape.docx")])

		expect(result.errors).toEqual([])
		expect(result.fixtures).toHaveLength(3)

		for (const done of result.fixtures) {
			expect(done.uneditedIdentical, done.name).toBe(true)
			expect(
				done.steps.every(step => step.endsWith(":true")),
				`${done.name}: ${done.steps.join()}`
			).toBe(true)
			expect(done.changedParts, done.name).toContain("word/document.xml")
			expect(done.reopenedPages, done.name).toBeGreaterThan(0)
			expect(done.reopenedMatches, done.name).toBe(1)
		}
	})

	it("runs the same twice: the result does not depend on timing", async () => {
		vi.stubGlobal("CompressionStream", undefined)

		const [first, second] = [await runScenario([fixture("05-fields-toc.docx")]), await runScenario([fixture("05-fields-toc.docx")])]

		expect(second.fixtures[0]?.structure).toBe(first.fixtures[0]?.structure)
		expect(second.fixtures[0]?.editedStructure).toBe(first.fixtures[0]?.editedStructure)
		expect(Array.from(second.fixtures[0]?.edited ?? [])).toEqual(Array.from(first.fixtures[0]?.edited ?? []))
	})

	it("round-trips base64", () => {
		const bytes = Uint8Array.from({ length: 1000 }, (_, k) => (k * 37) & 255)

		for (const length of [0, 1, 2, 3, 4, 999, 1000]) {
			const part = bytes.subarray(0, length)

			expect(encodeBase64(part)).toBe(Buffer.from(part).toString("base64"))
			expect(Array.from(decodeBase64(encodeBase64(part)) ?? [])).toEqual(Array.from(part))

			const codes = encodeBase64Bytes(part)
			const framed = new Uint8Array(codes.length + 6)

			framed.set([0x3c, 0x61, 0x0a], 0)
			framed.set(codes, 3)
			framed.set([0x0d, 0x0a, 0x3e], codes.length + 3)

			expect(Buffer.from(codes).toString("latin1")).toBe(encodeBase64(part))
			expect(Array.from(decodeBase64Bytes(framed, 2, codes.length + 5) ?? [])).toEqual(Array.from(part))
		}

		for (const bad of ["A", "AB=", "A===", "AB=C", "AB*=", "AAAA="]) {
			expect(decodeBase64(bad)).toBeNull()
			expect(decodeBase64Bytes(Buffer.from(bad, "latin1"))).toBeNull()
		}

		expect(decodeBase64Bytes(Uint8Array.of(0x41, 0x41, 0xc3, 0x41))).toBeNull()
	})
})
