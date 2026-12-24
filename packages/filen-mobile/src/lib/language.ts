import i18next from "i18next"
import { useSecureStore } from "@/lib/secureStore"

import type { SUPPORTED_LANGUAGES } from "@/locales/languages"
import { LANGUAGE_LABELS as SHARED_LANGUAGE_LABELS, isSupportedLanguage } from "@filen/shared/languages"

export const LANGUAGE_SECURE_STORE_KEY = "appearance.language"

export type Language = (typeof SUPPORTED_LANGUAGES)[number]

export const DEFAULT_LANGUAGE: Language = "en"

// Native names — NEVER translated, never t() keys; one list shared with the web app. Typed by Language so a new
// language forces a label (compile error if missing).
export const LANGUAGE_LABELS: Record<Language, string> = SHARED_LANGUAGE_LABELS

// Without a stored pick the app runs in the detected device language, which is never persisted. Read from i18next
// itself: @/lib/i18n imports this module.
export function useLanguage(): [Language, (next: Language | ((prev: Language) => Language)) => void] {
	return useSecureStore<Language>(LANGUAGE_SECURE_STORE_KEY, isSupportedLanguage(i18next.language) ? i18next.language : DEFAULT_LANGUAGE)
}
