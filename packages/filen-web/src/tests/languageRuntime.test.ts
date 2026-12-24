// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

const { toastError, kv, desktop } = vi.hoisted(() => ({
	toastError: vi.fn(),
	kv: new Map<string, unknown>(),
	desktop: { on: false }
}))

vi.mock("@/lib/desktop", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/desktop")>()),
	isDesktopApp: () => desktop.on
}))

// de, zh and zh-TW ship near-complete catalogs; fr has a partial one.
vi.mock("@/locales/.catalogs.json", () => ({ default: { languages: { de: 1e9, zh: 1e9, "zh-TW": 1e9, fr: 1 } } }))
// The real map only holds catalog files that exist on disk.
vi.mock("@/lib/i18n/catalogUrl", () => ({ catalogUrl: (lang: string) => `/assets/${lang}.json` }))
vi.mock("sonner", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/storage/adapter", () => ({
	kvGetJson: (key: string) => Promise.resolve(kv.get(key) ?? null),
	kvSetJson: (key: string, value: unknown) => {
		kv.set(key, value)

		return Promise.resolve()
	}
}))
// The select itself is the shared row's concern; a button per option drives onChange here.
vi.mock("@/features/settings/components/settingRows", () => ({
	SettingsSelectRow: (props: {
		description: string
		options: readonly { value: string; label: string }[]
		onChange: (value: string) => void
	}) =>
		createElement(
			"div",
			null,
			props.description,
			props.options.map(option =>
				createElement(
					"button",
					{
						key: option.value,
						type: "button",
						title: option.label,
						onClick: () => {
							props.onChange(option.value)
						}
					},
					option.value
				)
			)
		)
}))

const { i18n } = await import("@/lib/i18n")
const language = await import("@/lib/i18n/language")
const { LanguageRow } = await import("@/features/settings/components/appearance/languageRow")

const CATALOGS: Record<string, unknown> = {
	de: { common: { cancel: "Abbrechen" } },
	zh: { common: { cancel: "取消", reset: "重設" } },
	"zh-TW": { common: { cancel: "取消(TW)" } }
}

const fetchMock = vi.fn((url: string) => {
	const lang = /\/([A-Za-z-]+)\.json$/.exec(url)?.[1] ?? ""
	const catalog = CATALOGS[lang]

	return Promise.resolve(catalog === undefined ? new Response(null, { status: 404 }) : Response.json(catalog))
})

function setBrowserLanguages(languages: string[]): void {
	vi.spyOn(navigator, "languages", "get").mockReturnValue(languages)
}

beforeEach(async () => {
	vi.stubGlobal("fetch", fetchMock)
	localStorage.clear()
	kv.clear()
	setBrowserLanguages(["en-US"])
	await language.applyLanguage("en")
	fetchMock.mockClear()
})

afterEach(() => {
	cleanup()
	toastError.mockClear()
	vi.useRealTimers()
})

describe("offered languages", () => {
	it("are English plus the languages whose catalog is near-complete", () => {
		expect(language.AVAILABLE_LANGUAGES).toEqual(["en", "de", "zh", "zh-TW"])
		expect(language.offeredLanguages({ de: 95, fr: 94 }, 100)).toEqual(["en", "de"])
	})
})

describe("detectLanguage", () => {
	it("prefers the stored pick", () => {
		setBrowserLanguages(["zh-TW"])
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "de")

		expect(language.detectLanguage()).toBe("de")
	})

	it("ignores a stored language that is not offered and follows the browser", () => {
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "fr")
		setBrowserLanguages(["fr-FR", "zh-HK", "de"])

		expect(language.readStoredLanguage()).toBeNull()
		expect(language.detectLanguage()).toBe("zh-TW")
	})

	it("falls back to English", () => {
		setBrowserLanguages(["fr-FR", "ja"])

		expect(language.detectLanguage()).toBe("en")
	})
})

describe("applyLanguage", () => {
	it("fetches the language and its base, sets the page language, and resolves through the chain", async () => {
		await language.applyLanguage("zh-TW")

		expect(fetchMock).toHaveBeenCalledTimes(2)
		expect(i18n.language).toBe("zh-TW")
		expect(document.documentElement.lang).toBe("zh-TW")
		expect(i18n.t("common:cancel")).toBe("取消(TW)")
		expect(i18n.t("common:reset")).toBe("重設")
	})

	it("drops the previous language's catalogs on a switch", async () => {
		await language.applyLanguage("zh-TW")
		await language.applyLanguage("de")

		expect(i18n.hasResourceBundle("zh-TW", "common")).toBe(false)
		expect(i18n.hasResourceBundle("zh", "common")).toBe(false)
		expect(i18n.t("common:cancel")).toBe("Abbrechen")

		await language.applyLanguage("en")

		expect(i18n.hasResourceBundle("de", "common")).toBe(false)
		expect(document.documentElement.lang).toBe("en")
	})

	it("resolves true when the language is in place", async () => {
		await expect(language.applyLanguage("de")).resolves.toBe(true)
		await expect(language.applyLanguage("en")).resolves.toBe(true)
	})

	it("stays in English when the catalog cannot be loaded, and resolves false", async () => {
		fetchMock.mockImplementationOnce(() => Promise.reject(new TypeError("offline")))

		await expect(language.applyLanguage("de")).resolves.toBe(false)

		expect(i18n.language).toBe("en")
		expect(i18n.hasResourceBundle("de", "common")).toBe(false)
	})

	it("lets a later pick win over one still loading", async () => {
		const first = language.applyLanguage("de")
		const second = language.applyLanguage("zh")

		// The superseded call is not a failure.
		await expect(Promise.all([first, second])).resolves.toEqual([true, true])

		expect(i18n.language).toBe("zh")
		expect(i18n.hasResourceBundle("de", "common")).toBe(false)
	})
})

describe("parseCatalog", () => {
	it("accepts namespace → key → string only", () => {
		expect(language.parseCatalog({ common: { a: "b" } })).toEqual({ common: { a: "b" } })
		expect(language.parseCatalog({ common: { a: 1 } })).toBeNull()
		expect(language.parseCatalog({ common: ["a"] })).toBeNull()
		expect(language.parseCatalog([])).toBeNull()
	})
})

describe("setLanguagePreference", () => {
	it("stores a pick, and removes it to follow the browser again", async () => {
		const listener = vi.fn()
		const unsubscribe = language.subscribeLanguagePreference(listener)

		await language.setLanguagePreference("de")

		expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBe("de")
		expect(i18n.language).toBe("de")

		setBrowserLanguages(["zh-CN"])
		await language.setLanguagePreference(null)

		expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBeNull()
		expect(i18n.language).toBe("zh")
		expect(listener).toHaveBeenCalledTimes(2)
		// Each pick is kept in kv too, "follow the browser" included.
		expect(kv.get(language.LANGUAGE_KV_KEY)).toEqual({ pick: null })

		unsubscribe()
	})
})

describe("reconcileLanguagePreference", () => {
	it("makes the localStorage pick the durable one when kv holds none", async () => {
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "de")

		await expect(language.reconcileLanguagePreference()).resolves.toBe(false)
		expect(kv.get(language.LANGUAGE_KV_KEY)).toEqual({ pick: "de" })
	})

	it("puts back a pick localStorage lost, and applies it", async () => {
		kv.set(language.LANGUAGE_KV_KEY, { pick: "de" })

		await expect(language.reconcileLanguagePreference()).resolves.toBe(true)
		expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBe("de")
		expect(i18n.language).toBe("de")
	})

	it("prefers the durable pick over one refilled since, including following the browser", async () => {
		kv.set(language.LANGUAGE_KV_KEY, { pick: null })
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "de")

		await expect(language.reconcileLanguagePreference()).resolves.toBe(true)
		expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBeNull()
		expect(i18n.language).toBe("en")
	})

	it("changes nothing when both agree", async () => {
		kv.set(language.LANGUAGE_KV_KEY, { pick: "de" })
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "de")

		await expect(language.reconcileLanguagePreference()).resolves.toBe(false)
		expect(fetchMock).not.toHaveBeenCalled()
	})
})

describe("LanguageRow", () => {
	afterEach(() => {
		desktop.on = false
	})

	it("speaks of the browser on the web and of the system in the desktop app", () => {
		const { container } = render(createElement(LanguageRow))

		expect(screen.getByRole("button", { name: "system" }).title).toBe("Browser default")
		expect(container.textContent).toContain("Dates and numbers follow your browser's region.")
		cleanup()

		desktop.on = true

		const app = render(createElement(LanguageRow))

		expect(screen.getByRole("button", { name: "system" }).title).toBe("System default")
		expect(app.container.textContent).toContain("Dates and numbers follow your system's language.")
		expect(app.container.textContent).not.toContain("browser")
	})

	it("stores the pick and shows an error when its catalog cannot be fetched", async () => {
		fetchMock.mockImplementationOnce(() => Promise.resolve(new Response(null, { status: 404 })))
		render(createElement(LanguageRow))

		fireEvent.click(screen.getByRole("button", { name: "de" }))

		await vi.waitFor(() => {
			expect(toastError).toHaveBeenCalledWith("The language couldn't be loaded. Check your connection and reload the page.")
		})
		expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBe("de")
		expect(i18n.language).toBe("en")
	})

	it("does not report a pick superseded by a later one", async () => {
		let release: (response: Response) => void = () => undefined

		fetchMock.mockImplementationOnce(
			() =>
				new Promise<Response>(resolve => {
					release = resolve
				})
		)
		render(createElement(LanguageRow))

		fireEvent.click(screen.getByRole("button", { name: "de" }))
		fireEvent.click(screen.getByRole("button", { name: "zh" }))

		await vi.waitFor(() => {
			expect(i18n.language).toBe("zh")
		})

		// The first pick's catalog fails after the second pick has applied.
		release(new Response(null, { status: 404 }))
		await vi.waitFor(() => {
			expect(fetchMock).toHaveBeenCalledTimes(2)
		})
		await new Promise(resolve => setTimeout(resolve, 0))

		expect(toastError).not.toHaveBeenCalled()
		expect(i18n.language).toBe("zh")
	})
})

describe("startLanguage", () => {
	it("renders in English after the wait when the catalog is late, then switches when it arrives", async () => {
		vi.useFakeTimers()
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "de")

		let release: (response: Response) => void = () => undefined

		fetchMock.mockImplementationOnce(
			() =>
				new Promise<Response>(resolve => {
					release = resolve
				})
		)

		const ready = language.startLanguage(100)

		await vi.advanceTimersByTimeAsync(100)
		await ready

		expect(i18n.language).toBe("en")

		release(Response.json(CATALOGS["de"]))
		await vi.waitFor(() => {
			expect(i18n.language).toBe("de")
		})

		// Another tab's pick.
		localStorage.setItem(language.LANGUAGE_STORAGE_KEY, "zh")
		window.dispatchEvent(new StorageEvent("storage", { key: language.LANGUAGE_STORAGE_KEY, newValue: "zh" }))

		await vi.waitFor(() => {
			expect(i18n.language).toBe("zh")
		})

		// A cleared storage (a previous-app tab signing out): the pick comes back from kv.
		kv.set(language.LANGUAGE_KV_KEY, { pick: "zh" })
		localStorage.clear()
		window.dispatchEvent(new StorageEvent("storage", { key: null }))

		await vi.waitFor(() => {
			expect(localStorage.getItem(language.LANGUAGE_STORAGE_KEY)).toBe("zh")
		})
		expect(i18n.language).toBe("zh")
	})
})
