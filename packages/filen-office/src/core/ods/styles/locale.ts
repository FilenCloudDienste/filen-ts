import { LOCALES, type LocaleFacts } from "../../sheet/numfmt/languages"

// The languages an ODF data style names (number:language, number:country: ISO 639 and 3166 codes), as the locale ids
// a number format's [$-xxxx] tag carries.

// A language alone (no country) takes its main country's facts.
const MAIN_COUNTRY: ReadonlyMap<string, string> = new Map([
	["en", "US"],
	["de", "DE"],
	["fr", "FR"],
	["it", "IT"],
	["es", "ES"],
	["nl", "NL"],
	["pt", "PT"],
	["da", "DK"],
	["sv", "SE"],
	["nb", "NO"],
	["fi", "FI"],
	["pl", "PL"],
	["cs", "CZ"],
	["ru", "RU"],
	["tr", "TR"],
	["hu", "HU"],
	["ja", "JP"],
	["zh", "CN"]
])

export interface OdsLocale extends LocaleFacts {
	readonly tag: string
}

// The facts for a language and country as an ODF data style names them; undefined for one not listed (and for none).
export function odsLocale(language: string | undefined, country: string | undefined): OdsLocale | undefined {
	if (language === undefined || language === "" || language === "zxx") return undefined

	const lang = language.toLowerCase()
	const exact = country === undefined || country === "" ? undefined : `${lang}-${country.toUpperCase()}`
	const tag = exact !== undefined && LOCALES.has(exact) ? exact : `${lang}-${MAIN_COUNTRY.get(lang) ?? ""}`
	const facts = LOCALES.get(tag)

	return facts === undefined ? undefined : { ...facts, tag }
}

// A [$-xxxx] tag for a locale id.
export function lcidTag(lcid: number): string {
	return `[$-${lcid.toString(16).toUpperCase()}]`
}

// The language and country of a locale id, as a data style names them (number:language, number:country); undefined
// for one not listed.
export function localeOfLcid(lcid: number): { readonly language: string; readonly country: string } | undefined {
	for (const [tag, facts] of LOCALES) {
		if (facts.lcid !== (lcid & 0xffff)) continue

		const [language = "", country = ""] = tag.split("-")

		return { language, country }
	}

	return undefined
}
