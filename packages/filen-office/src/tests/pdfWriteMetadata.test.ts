import { describe, expect, it } from "vitest"
import { xmpMetadata } from "../core/pdfwrite/metadata"

function titleOf(title: string): string {
	const xml = new TextDecoder().decode(xmpMetadata({ title, lang: undefined, pdfua: false }))
	const match = /<rdf:li xml:lang="x-default">([\s\S]*?)<\/rdf:li>/u.exec(xml)

	if (!match) throw new Error("no title in the XMP packet")

	return match[1] ?? ""
}

describe("xmpMetadata", () => {
	it("keeps every character XML 1.0 allows, up to the ends of each range", () => {
		const kept = "\t\n\r \u00E9\uD7FF\uE000\uFFFD\u{10000}\u{1F600}\u{10FFFF}"

		expect(titleOf(kept)).toBe(kept)
	})

	it("drops the characters XML 1.0 forbids", () => {
		expect(titleOf("a\u0000b\u0008c\u000Bd\u001Fe\uFFFEf\uFFFFg")).toBe("abcdefg")
	})

	it("drops lone surrogates, the gap between the two allowed BMP ranges", () => {
		expect(titleOf("a\uD800b\uDFFFc")).toBe("abc")
	})

	it("escapes markup characters", () => {
		expect(titleOf('<a & "b">')).toBe("&lt;a &amp; &quot;b&quot;&gt;")
	})
})
