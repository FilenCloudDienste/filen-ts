import { describe, expect, it } from "vitest"
import { stripVerbatim, stripVerbatimIn } from "../shared/verbatimPath.ts"

describe("stripVerbatimIn", () => {
	it.each([
		[
			String.raw`net gone (os error 64) about ["\\\\?\\UNC\\server\\share\\Work"]`,
			String.raw`net gone (os error 64) about ["\\\\server\\share\\Work"]`
		],
		[String.raw`x about ["\\\\?\\C:\\x"]`, String.raw`x about ["C:\\x"]`],
		[String.raw`x about ["\\\\?\\C:\\a", "\\\\?\\UNC\\server\\b"]`, String.raw`x about ["C:\\a", "\\\\server\\b"]`]
	])("strips the escaped prefix of a watcher error's paths and keeps its escaping: %s", (text, shown) => {
		expect(stripVerbatimIn(text)).toBe(shown)
	})

	it.each([
		[String.raw`denied: \\?\UNC\server\share\a`, String.raw`denied: \\server\share\a`],
		[String.raw`\\?\C:\Sync\deep: too many watched directories`, String.raw`C:\Sync\deep: too many watched directories`],
		[String.raw`x about ["C:\\x"]`, String.raw`x about ["C:\\x"]`],
		["/home/u/Work: gone", "/home/u/Work: gone"]
	])("spells an unescaped path as Windows shows it and leaves other text alone: %s", (text, shown) => {
		expect(stripVerbatimIn(text)).toBe(shown)
	})
})

describe("stripVerbatim", () => {
	it("strips the prefix of a path itself only", () => {
		expect(stripVerbatim(String.raw`\\?\UNC\server\share\Work`)).toBe(String.raw`\\server\share\Work`)
		expect(stripVerbatim(String.raw`\\?\C:\x`)).toBe(String.raw`C:\x`)
		expect(stripVerbatim(String.raw`\\\\?\\C:\\x`)).toBe(String.raw`\\\\?\\C:\\x`)
	})
})
