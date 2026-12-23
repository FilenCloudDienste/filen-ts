import { describe, expect, it } from "vitest"
import {
	languageTag,
	normalizeLanguage,
	rememberSubtitle,
	selectSubtitleTrack,
	subtitleLanguageTag,
	variantAgreement,
	type SelectSubtitleOptions,
	type SubtitleTrackInfo
} from "@filen/shared/videos"

function sub(lang: string | null, extra: Partial<SubtitleTrackInfo> = {}): SubtitleTrackInfo {
	return { lang, forced: false, default: false, hi: false, external: true, ...extra }
}

describe("languageTag", () => {
	it.each([
		["zh-Hans", "zh-hans"],
		["zh_Hant", "zh-hant"],
		["zho-Hant-TW", "zh-hant-tw"],
		["zh-TW", "zh-tw"],
		["Traditional Chinese", "zh-hant"],
		["Chinese (Simplified)", "zh-hans"],
		["pt-BR", "pt-br"],
		["por", "pt"],
		["Brazilian", "pt-br"],
		["Portuguese (Brazil)", "pt-br"],
		["Portuguese (Portugal)", "pt-pt"],
		["es-419", "es-419"],
		["Spanish (Latin America)", "es-419"],
		["es-LA", "es-419"],
		["Português (do Brasil)", "pt-br"],
		["English (US)", "en-us"],
		["sr-Latn", "sr-latn"],
		["en", "en"],
		["Northern Sami", "se"],
		// Markers of a file name, not regions or scripts.
		["en-cc", "en"],
		["en-hi", "en"],
		["en-full", "en"],
		["en-forced", "en"]
	])("%s → %s", (input, expected) => {
		expect(languageTag(input)).toBe(expected)
		expect(normalizeLanguage(expected)).toBe(normalizeLanguage(input))
	})

	it("is null for an unknown or undetermined language", () => {
		expect(languageTag("und")).toBeNull()
		expect(languageTag("Signs")).toBeNull()
		expect(languageTag(null)).toBeNull()
	})
})

describe("variantAgreement", () => {
	it("reads a Chinese region as its script", () => {
		expect(variantAgreement("zh-Hant", "zh-TW")).toBeGreaterThan(variantAgreement("zh-Hans", "zh-TW"))
		expect(variantAgreement("zh-HK", "zh-TW")).toBeGreaterThan(variantAgreement("zh-CN", "zh-TW"))
		expect(variantAgreement("zh-TW", "zh-TW")).toBeGreaterThan(variantAgreement("zh-HK", "zh-TW"))
		expect(variantAgreement("zh-Hans", "zh-CN")).toBeGreaterThan(variantAgreement("zh-Hant", "zh-CN"))
		// An explicit script wins over the region.
		expect(variantAgreement("zh-Hans-TW", "zh-TW")).toBeLessThan(variantAgreement("zh", "zh-TW"))
	})

	it.each([
		// Every Spanish but Spain's reads the Latin American track, every Portuguese but Brazil's the European one.
		["es-MX", "es-419", "es-ES"],
		["es-419", "es-AR", "es-ES"],
		["es-ES", "es-ES", "es-419"],
		["pt-AO", "pt-PT", "pt-BR"],
		["pt-BR", "pt-BR", "pt-PT"],
		["en-US", "en-US", "en-GB"],
		["zh-TW", "zh-HK", "zh-CN"],
		["sr-Latn-RS", "sr-Latn", "sr-Cyrl"]
	])("%s is met by %s, then by the bare language, then by %s", (wanted, near, far) => {
		const bare = normalizeLanguage(wanted)

		expect(variantAgreement(near, wanted)).toBeGreaterThan(variantAgreement(bare, wanted))
		expect(variantAgreement(bare, wanted)).toBeGreaterThan(variantAgreement(far, wanted))
	})

	it("prefers the exact region within a group", () => {
		expect(variantAgreement("es-MX", "es-MX")).toBeGreaterThan(variantAgreement("es-419", "es-MX"))
	})
})

describe("subtitleLanguageTag", () => {
	it.each<[string, string | null, string | null]>([
		["Show S01E01.zh-Hant.srt", "zh", "zh-hant"],
		["Show S01E01.zh-Hans.forced.srt", "zh", "zh-hans"],
		["Film.2001.pt-BR.sdh.srt", "pt", "pt-br"],
		["3_Chinese (Traditional).srt", "zh", "zh-hant"],
		["Film.en.srt", "en", "en"],
		["Film.srt", null, null],
		["Film.srt", "zh", "zh"],
		["Film.hi.srt", "hi", "hi"]
	])("%s (%s) → %s", (name, language, expected) => {
		expect(subtitleLanguageTag(name, language)).toBe(expected)
	})
})

describe("subtitle selection among variants of one language", () => {
	const select = (tracks: SubtitleTrackInfo[], userLanguages: string[], extra: Partial<SelectSubtitleOptions> = {}) =>
		selectSubtitleTrack(tracks, { mode: "smart", audioLang: "jpn", userLanguages, ...extra })
	const hans = sub("zh-hans")
	const hant = sub("zh-hant")

	it("follows the user's variant, whatever the order", () => {
		expect(select([hans, hant], ["zh-TW", "zh"])).toBe(1)
		expect(select([hant, hans], ["zh-TW", "zh"])).toBe(0)
		expect(select([hant, hans], ["zh-CN", "zh"])).toBe(1)
		expect(select([sub("pt-PT"), sub("pt-BR")], ["pt-BR", "pt"])).toBe(1)
		expect(select([sub("pt-PT"), sub("pt-BR")], ["pt"])).toBe(0)
	})

	it("follows the Spanish and Portuguese the user's region reads", () => {
		const spain = sub("es-ES")
		const latin = sub("es-419")

		for (const languages of [["es-MX", "es"], ["es-US"], ["en", "es-AR"]]) {
			expect(select([spain, latin], languages)).toBe(1)
			expect(select([latin, spain], languages)).toBe(0)
		}

		expect(select([latin, spain], ["es-ES", "es"])).toBe(1)
		expect(select([sub("pt-BR"), sub("pt-PT")], ["pt-AO"])).toBe(1)
		// A language remembered without a variant: the user's.
		expect(select([spain, latin], ["es-MX"], { remembered: { lang: "es", forced: false, hi: false } })).toBe(1)
	})

	it.each([
		["pt-PT", "pt-BR", "pt"],
		["es-ES", "es-419", "es"],
		["es-MX", "es-ES", "es"],
		["en-US", "en-GB", "en"],
		["zh-TW", "zh-hans", "zh"]
	])("for %s takes a track that states no variant over one that states another (%s)", (language, other, bare) => {
		expect(select([sub(other), sub(bare)], [language])).toBe(1)
		expect(select([sub(bare), sub(other)], [language])).toBe(0)

		const remembered = { lang: language, forced: false, hi: false }

		expect(select([sub(other), sub(bare)], ["xx"], { remembered })).toBe(1)
		expect(select([sub(bare), sub(other)], ["xx"], { remembered })).toBe(0)
	})

	it("takes hearing-impaired captions over a track in another script", () => {
		expect(select([hans, sub("zh", { hi: true })], ["zh-TW"])).toBe(1)
	})

	it("takes hearing-impaired captions for the user's script, never for a mere region", () => {
		const usSdh = sub("en-US", { hi: true })

		for (const plain of [sub("en"), sub("en-GB")]) {
			expect(select([usSdh, plain], ["en-US", "en"])).toBe(1)
			expect(select([plain, usSdh], ["en-US", "en"])).toBe(0)
		}

		expect(select([sub("es-419", { hi: true }), sub("es-ES")], ["es-MX"])).toBe(1)
		expect(select([hans, sub("zh-hant", { hi: true })], ["zh-TW"])).toBe(1)
		expect(select([sub("sr-Cyrl"), sub("sr-Latn", { hi: true })], ["sr-Latn-RS"])).toBe(1)
		expect(select([sub("en-GB"), sub("en-US")], ["en-US", "en"])).toBe(1)
	})

	it("keeps the tier and the language's rank ahead of the variant", () => {
		expect(select([sub("zh-hans"), sub("zh-hant", { external: false })], ["zh-TW"])).toBe(0)
		expect(select([sub("pt-BR"), sub("en-GB")], ["en-US", "pt-BR"])).toBe(1)
	})

	it("remembers the variant picked", () => {
		const remembered = rememberSubtitle(sub("zh-Hant"))

		expect(remembered).toEqual({ lang: "zh-hant", forced: false, hi: false })
		expect(select([hans, hant], ["en"], { remembered })).toBe(1)
		expect(select([hant, hans], ["en"], { remembered })).toBe(0)
		// Only another variant there: still the language.
		expect(select([sub("en"), hans], ["en"], { remembered })).toBe(1)
	})

	it("keeps the forced and hearing-impaired flags ahead of the variant", () => {
		const remembered = { lang: "zh-hant", forced: true, hi: false }

		expect(select([hant, sub("zh-hans", { forced: true })], ["en"], { remembered })).toBe(1)
		expect(select([sub("zh-hant", { forced: true, hi: true }), sub("zh-hans", { forced: true })], ["en"], { remembered })).toBe(1)
	})

	it("matches any variant for a language remembered without one, the user's first", () => {
		const remembered = { lang: "zh", forced: false, hi: false }

		expect(select([sub("en"), hant], ["en"], { remembered })).toBe(1)
		expect(select([hans, hant], ["en"], { remembered })).toBe(0)
		expect(select([hans, hant], ["en", "zh-TW"], { remembered })).toBe(1)
		expect(select([hans, sub("zh")], ["en"], { remembered })).toBe(1)
	})

	it("ranks the user's variant over a bare track, unless the bare one was picked beside a variant", () => {
		const remembered = { lang: "pt", forced: false, hi: false }
		const tracks = [sub("pt-BR"), sub("pt")]

		expect(select(tracks, ["pt-BR", "pt", "en"], { remembered })).toBe(0)
		expect(select(tracks, ["pt-PT", "pt", "en"], { remembered })).toBe(1)
		expect(select([hant, sub("zh")], ["zh-TW"], { remembered: { ...remembered, lang: "zh" } })).toBe(0)
		expect(select(tracks, ["pt-BR", "pt", "en"], { remembered: { ...remembered, bare: true } })).toBe(1)
		expect(select([sub("pt"), sub("pt-BR")], ["pt-BR", "pt", "en"], { remembered: { ...remembered, bare: true } })).toBe(0)
	})
})
