import i18n, { type ParseKeysWithoutVariables } from "i18next"
import { initReactI18next } from "react-i18next"
import { EN_CATALOGS, type EnNamespace } from "@/lib/i18n/catalog"

// Per-namespace key unions, derived from the same object that is registered as i18next's `resources`
// below, so a union can never name a key the app does not actually ship. `Extract<..., string>`
// (not `keyof … & string` — flagged as a redundant intersection by
// typescript/no-redundant-type-constituents for these literal-keyed objects; identical
// resulting type, matches the `Extract<>` idiom already used in @/stores/boot.ts) guards the same
// way against a future non-string key.
//
// The keymap's `ActionDef.descriptionKey` composes these into namespace-PREFIXED literals
// (`ShortcutDescriptionKey`, lib/keymap/registry.ts) — a bare key would only ever resolve in
// whichever namespace `t` happened to default to.
//
// `NamespaceKey` (and the per-namespace aliases) holds only the keys `t()` takes without options: their string has
// no variables, as a label, a table of labels or a prop naming one needs. A key whose string has variables is typed
// as `AnyNamespaceKey` where it is passed on with them, so a raw `{{name}}` can never reach the UI.
export type AnyNamespaceKey<N extends EnNamespace> = Extract<keyof (typeof EN_CATALOGS)[N], string>

export type NamespaceKey<N extends EnNamespace> = Extract<AnyNamespaceKey<N>, ParseKeysWithoutVariables<N>>

export type CommonKey = NamespaceKey<"common">

export type DriveKey = NamespaceKey<"drive">

export type ContactsKey = NamespaceKey<"contacts">

export type PreviewKey = NamespaceKey<"preview">

export type NotesKey = NamespaceKey<"notes">

export type ChatsKey = NamespaceKey<"chats">

export type SettingsKey = NamespaceKey<"settings">

export type AudioKey = NamespaceKey<"audio">

export type PhotosKey = NamespaceKey<"photos">

export type VideosKey = NamespaceKey<"videos">

export type ArchiveKey = NamespaceKey<"archive">

export type EventsKey = NamespaceKey<"events">

export type AssistantKey = NamespaceKey<"assistant">

export type SyncKey = NamespaceKey<"sync">

export type MountsKey = NamespaceKey<"mounts">

// `Intl.PluralRules` gate: i18next's plural-key resolution (`_one`/
// `_other` suffixes, unused by rev 1's catalogs but load-bearing the moment a count-based key
// lands) needs it. Unlike React Native/Hermes — which mobile polyfills via `intl-pluralrules` —
// every browser capable of `self.crossOriginIsolated` (this app's hard boot floor, gated in
// @/workers/sdk.worker's pre-flight) ships `Intl.PluralRules` natively. No polyfill import here,
// by design.
//
// `resources`/`react.useSuspense`: English is the only bundled language and is registered here, synchronously, so
// module-level `i18n.t` callers and the first render always resolve. Every other language is a static JSON file
// that @/lib/i18n/language fetches and registers before it switches the language (startLanguage, the picker).
// Suspense-throw i18n is OFF: it interacts poorly with the React Compiler and complicates the boot gate.
void i18n.use(initReactI18next).init({
	resources: { en: EN_CATALOGS },
	lng: "en",
	fallbackLng: "en",
	defaultNS: "common",
	returnNull: false,
	interpolation: {
		escapeValue: false // every t() result renders through a React text node, which already escapes.
	},
	react: {
		useSuspense: false
	}
})

type NumberOptions = Pick<Intl.NumberFormatOptions, "style" | "minimumFractionDigits">

const numberFormats = new Map<string, Intl.NumberFormat>()

// {{value, number}} follows the browser's region, as every other number does, where i18next's own formatter follows
// the UI language. `options` holds all of t()'s options beside the format's, so only the two in use are read, and
// they alone key the cache: the catalogs give the style, a call's formatParams the minimumFractionDigits.
i18n.services.formatter?.add("number", (value: number, _language, { style, minimumFractionDigits }: NumberOptions) => {
	const key = `${style ?? ""} ${String(minimumFractionDigits ?? "")}`
	let format = numberFormats.get(key)

	if (format === undefined) {
		format = new Intl.NumberFormat(undefined, { style, minimumFractionDigits })
		numberFormats.set(key, format)
	}

	return format.format(value)
})

// Screen readers, hyphenation and spellcheck read the page language.
i18n.on("languageChanged", language => {
	if (typeof document !== "undefined") {
		document.documentElement.lang = language
	}
})

// The key for `count` things: `single`, a sentence of its own without {{count}}, for exactly one, and the plural
// `counted` for any other number. A plural `_one` is a CLDR category, not "one thing": Russian and Ukrainian put 21,
// 31 and 101 in it, so every English `_one` carries {{count}} and the one-thing wording lives under its own key.
export function singleOrCountKey<S extends string, C extends string>(count: number, single: S, counted: C): S | C {
	return count === 1 ? single : counted
}

export { i18n }
