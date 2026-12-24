// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach } from "vitest"

const { mockUseSecureStore, stored } = vi.hoisted(() => {
	const stored = new Map<string, unknown>()

	return {
		stored,
		mockUseSecureStore: vi.fn((key: string, initialValue: unknown) => [stored.get(key) ?? initialValue, vi.fn()])
	}
})

vi.mock("@/lib/secureStore", () => ({
	useSecureStore: mockUseSecureStore
}))

import i18next from "i18next"
import { renderHook } from "@testing-library/react"
import { LANGUAGE_SECURE_STORE_KEY, useLanguage } from "@/lib/language"
import { SUPPORTED_LANGUAGES } from "@/locales/languages"

async function runIn(lng: string): Promise<void> {
	await i18next.init({
		lng,
		fallbackLng: "en",
		supportedLngs: [...SUPPORTED_LANGUAGES],
		resources: {}
	})
}

function currentLanguage(): string {
	return renderHook(() => useLanguage()).result.current[0]
}

describe("useLanguage", () => {
	beforeEach(() => {
		stored.clear()
	})

	it("falls back to 'en' before i18next runs", () => {
		expect(currentLanguage()).toBe("en")
	})

	it.each(["de", "pt-BR", "zh-TW", "no"])("reports the running language %s while nothing is stored", async lng => {
		await runIn(lng)

		expect(currentLanguage()).toBe(lng)
	})

	it("prefers the stored language over the running one", async () => {
		await runIn("de")

		stored.set(LANGUAGE_SECURE_STORE_KEY, "fr")

		expect(currentLanguage()).toBe("fr")
	})

	it("falls back to 'en' when the running language is not supported", async () => {
		await runIn("ar")

		expect(currentLanguage()).toBe("en")
	})
})
