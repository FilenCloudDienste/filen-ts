// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// The consent store, the sign-out wipe that keeps it, and the reporting it gates: against a kv map, a fake router, and
// the host and desktop checks set per test. Each test imports the module fresh, as a page load would.
const { kv, env } = vi.hoisted(() => ({
	kv: new Map<string, unknown>(),
	env: { desktop: false, prodHost: true }
}))

vi.mock("@/lib/storage/adapter", async () => {
	const { type } = await import("arktype")

	return {
		kvGetJson: (key: string, schema: (value: unknown) => unknown) => {
			const value = kv.has(key) ? schema(kv.get(key)) : null

			return Promise.resolve(value instanceof type.errors ? null : value)
		},
		kvSetJson: (key: string, value: unknown) => {
			kv.set(key, value)

			return Promise.resolve()
		}
	}
})
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => (env.desktop ? {} : undefined) }))
vi.mock("@/lib/analytics.logic", async importOriginal => ({
	...(await importOriginal<typeof import("@/lib/analytics.logic")>()),
	isAnalyticsHost: () => env.prodHost
}))

const KEY = "privacy.analyticsConsent.v1"
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e"

type Listener = (info: { toLocation: { pathname: string } }) => void

function fakeRouter(pathname = "/login") {
	const listeners = new Set<Listener>()
	const router = {
		routesByPath: { "/": {}, "/login": {}, "/drive/$": {}, "/f/$uuid": {}, "/settings/advanced": {} },
		state: { location: { pathname } },
		subscribe: (_event: "onResolved", listener: Listener) => {
			listeners.add(listener)

			return () => {
				listeners.delete(listener)
			}
		}
	}

	return {
		router,
		navigate: (next: string) => {
			router.state.location.pathname = next

			for (const listener of listeners) {
				listener({ toLocation: { pathname: next } })
			}
		}
	}
}

function scripts(): HTMLScriptElement[] {
	return [...document.head.querySelectorAll("script")]
}

async function load() {
	vi.resetModules()

	return import("@/lib/analytics")
}

beforeEach(() => {
	kv.clear()
	env.desktop = false
	env.prodHost = true
	delete window.plausible
	document.head.replaceChildren()
})

afterEach(() => {
	vi.restoreAllMocks()
})

describe("consent storage", () => {
	it("reads absent as undecided, and stores a choice", async () => {
		const analytics = await load()

		await analytics.loadAnalyticsConsent()
		expect(kv.has(KEY)).toBe(false)

		analytics.setAnalyticsConsent("needed")
		await Promise.resolve()

		expect(kv.get(KEY)).toBe("needed")
	})

	it("reads a stored choice at boot", async () => {
		kv.set(KEY, "full")

		const analytics = await load()

		analytics.startAnalytics(fakeRouter().router)
		await analytics.loadAnalyticsConsent()

		expect(scripts()).toHaveLength(1)
		expect(window.plausible?.q).toEqual([["pageview", { u: "https://app.filen.io/login" }]])
	})

	it("reads a value it does not know as undecided", async () => {
		kv.set(KEY, "undecided")

		const analytics = await load()

		analytics.startAnalytics(fakeRouter().router)
		await analytics.loadAnalyticsConsent()

		expect(scripts()).toHaveLength(0)
	})

	it("survives a sign-out's wipe, on the web only", async () => {
		kv.set(KEY, "full")
		kv.set("other", 1)

		const analytics = await load()

		await analytics.keepAnalyticsConsentAcrossWipe(() => {
			kv.clear()

			return Promise.resolve()
		})

		expect([...kv.entries()]).toEqual([[KEY, "full"]])

		kv.clear()
		await analytics.keepAnalyticsConsentAcrossWipe(() => Promise.resolve())
		expect(kv.size).toBe(0)
	})
})

describe("reporting", () => {
	it("adds the manual script and reports the redacted page once consent is full", async () => {
		const analytics = await load()
		const { router, navigate } = fakeRouter(`/f/${UUID}`)

		analytics.startAnalytics(router)
		await analytics.loadAnalyticsConsent()
		navigate("/login")

		expect(scripts()).toHaveLength(0)
		expect(window.plausible).toBeUndefined()

		analytics.setAnalyticsConsent("full")

		const [script] = scripts()

		expect(script?.src).toBe("https://analytics.filen.io/js/script.manual.js")
		expect(script?.defer).toBe(true)
		expect(script?.dataset["domain"]).toBe("app.filen.io")
		expect(window.plausible?.q).toEqual([["pageview", { u: "https://app.filen.io/login" }]])

		navigate(`/drive/${UUID}`)
		navigate(`/drive/${UUID}`)
		navigate(`/f/${UUID}`)

		expect(window.plausible?.q).toEqual([
			["pageview", { u: "https://app.filen.io/login" }],
			["pageview", { u: "https://app.filen.io/drive/:id" }],
			["pageview", { u: "https://app.filen.io/f/:id" }]
		])
		expect(scripts()).toHaveLength(1)
	})

	it("calls the loaded script directly, and stops at once on opt-out", async () => {
		const analytics = await load()
		const { router, navigate } = fakeRouter("/login")
		const plausible = vi.fn()

		analytics.startAnalytics(router)
		window.plausible = plausible
		analytics.setAnalyticsConsent("full")

		expect(plausible).toHaveBeenCalledWith("pageview", { u: "https://app.filen.io/login" })

		analytics.setAnalyticsConsent("needed")
		navigate("/settings/advanced")

		expect(plausible).toHaveBeenCalledTimes(1)

		// Opting in again counts the page on screen again.
		analytics.setAnalyticsConsent("full")

		expect(plausible).toHaveBeenLastCalledWith("pageview", { u: "https://app.filen.io/settings/advanced" })
		expect(plausible).toHaveBeenCalledTimes(2)
	})

	it("never reports off the production host", async () => {
		env.prodHost = false
		kv.set(KEY, "full")

		const analytics = await load()
		const { router, navigate } = fakeRouter("/login")

		analytics.startAnalytics(router)
		await analytics.loadAnalyticsConsent()
		navigate("/settings/advanced")

		expect(analytics.analyticsActive()).toBe(false)
		expect(scripts()).toHaveLength(0)
		expect(window.plausible).toBeUndefined()
	})

	it("never reports in the desktop app", async () => {
		env.desktop = true
		kv.set(KEY, "full")

		const analytics = await load()
		const { router, navigate } = fakeRouter("/login")

		analytics.startAnalytics(router)
		await analytics.loadAnalyticsConsent()
		navigate("/settings/advanced")

		expect(analytics.analyticsActive()).toBe(false)
		expect(scripts()).toHaveLength(0)
	})
})
