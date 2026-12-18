import { describe, expect, it } from "vitest"
import { kinsokuFor } from "../core/presentation/text/body"
import { KINSOKU_JAPANESE, KINSOKU_KOREAN, KINSOKU_SIMPLIFIED_CHINESE, KINSOKU_TRADITIONAL_CHINESE, kinsokuOf } from "../core/text/kinsoku"

// A run's kinsoku is the compiled list shared per list object, never one compiled (and kept) per rPr@lang string the
// file carries: a deck with many distinct East Asian tags reuses four compiled lists.

describe("presentation run kinsoku", () => {
	it("shares the compiled lists across every tag of a language", () => {
		const japanese = kinsokuOf(KINSOKU_JAPANESE)

		for (let i = 0; i < 1000; i++) expect(kinsokuFor(`ja-x-${String(i)}`)).toBe(japanese)

		expect(kinsokuFor("ja")).toBe(japanese)
		expect(kinsokuFor("JA-jp")).toBe(japanese)
		expect(kinsokuFor("ko-KR")).toBe(kinsokuOf(KINSOKU_KOREAN))
		expect(kinsokuFor("zh-CN")).toBe(kinsokuOf(KINSOKU_SIMPLIFIED_CHINESE))
		expect(kinsokuFor("zh-Hant-TW")).toBe(kinsokuOf(KINSOKU_TRADITIONAL_CHINESE))
	})

	it("has none for other languages or no language", () => {
		expect(kinsokuFor(undefined)).toBeNull()
		expect(kinsokuFor("en-US")).toBeNull()
		expect(kinsokuFor("")).toBeNull()
	})
})
