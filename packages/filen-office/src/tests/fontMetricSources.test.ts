import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import { localMetricArchives } from "../scripts/fontTables"

const archive = (text: string): Uint8Array => new TextEncoder().encode(text)
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

const first = archive("first archive")
const second = archive("second archive")
const sources = [
	{ url: "https://example.com/first.tar.gz", sha256: sha256(first) },
	{ url: "https://example.com/second.tar.gz", sha256: sha256(second) }
]

describe("generate:fonts --metric-source", () => {
	it("gives a local archive to the source that pins it and leaves the others to download", () => {
		expect([...localMetricArchives(sources, new Map([["b.tar.gz", second]]))]).toEqual([["https://example.com/second.tar.gz", second]])
		expect(localMetricArchives(sources, new Map()).size).toBe(0)
	})

	it("matches several local archives whatever their order", () => {
		const archives = localMetricArchives(
			sources,
			new Map([
				["b.tar.gz", second],
				["a.tar.gz", first]
			])
		)

		expect(archives.get("https://example.com/first.tar.gz")).toBe(first)
		expect(archives.get("https://example.com/second.tar.gz")).toBe(second)
	})

	it("rejects a local file no source pins", () => {
		expect(() =>
			localMetricArchives(
				sources,
				new Map([
					["a.tar.gz", first],
					["other.tar.gz", archive("other")]
				])
			)
		).toThrow("other.tar.gz matches no metric source of the manifest")
	})
})
