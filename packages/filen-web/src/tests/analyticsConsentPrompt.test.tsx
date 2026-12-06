// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { cleanup, fireEvent, render, screen } from "@testing-library/react"

// The consent card and the Advanced settings switch, over the real consent store (kv mocked). The card shows only on
// the production web host, once boot is ready, while the visitor is undecided.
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
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: (key: string) => key }) }))
vi.mock("@/features/settings/components/settingRows", () => ({
	PreferenceToggleRow: ({ checked, onCheckedChange }: { checked: boolean; onCheckedChange: (checked: boolean) => void }) =>
		createElement("input", {
			type: "checkbox",
			role: "switch",
			checked,
			onChange: (event: { target: { checked: boolean } }) => {
				onCheckedChange(event.target.checked)
			}
		})
}))

const KEY = "privacy.analyticsConsent.v1"

async function mountPrompt({ phase = "ready" }: { phase?: "ready" | "booting" } = {}) {
	vi.resetModules()

	const [{ AnalyticsConsentPrompt }, analytics, { useBootStore }] = await Promise.all([
		import("@/features/shell/components/analyticsConsentPrompt"),
		import("@/lib/analytics"),
		import("@/stores/boot")
	])

	await analytics.loadAnalyticsConsent()
	useBootStore.setState({ phase })
	render(createElement(AnalyticsConsentPrompt))

	return { useBootStore }
}

beforeEach(() => {
	kv.clear()
	env.desktop = false
	env.prodHost = true
})

afterEach(() => {
	cleanup()
})

describe("AnalyticsConsentPrompt", () => {
	it("asks an undecided visitor on the production web host, without taking focus", async () => {
		await mountPrompt()

		const region = screen.getByRole("region")

		expect(region.textContent).toContain("cookieConsentDescription")
		expect(region.getAttribute("aria-labelledby")).toBe(screen.getByText("cookieConsentDescription").id)
		expect(region.contains(document.activeElement)).toBe(false)
		expect(screen.getByRole("button", { name: "cookieConsentOnlyNeeded" })).toBeTruthy()
		expect(screen.getByRole("button", { name: "cookieConsentAccept" })).toBeTruthy()
	})

	it.each([
		["full", "cookieConsentAccept"],
		["needed", "cookieConsentOnlyNeeded"]
	] as const)("stores %s and goes away", async (choice, button) => {
		await mountPrompt()

		fireEvent.click(screen.getByRole("button", { name: button }))
		await Promise.resolve()

		expect(kv.get(KEY)).toBe(choice)
		expect(screen.queryByRole("region")).toBeNull()
	})

	it("stays away once the visitor chose", async () => {
		kv.set(KEY, "needed")
		await mountPrompt()

		expect(screen.queryByRole("region")).toBeNull()
	})

	it("waits for boot, so a stored choice never flashes the card", async () => {
		await mountPrompt({ phase: "booting" })

		expect(screen.queryByRole("region")).toBeNull()
	})

	it("never shows off the production host", async () => {
		env.prodHost = false
		await mountPrompt()

		expect(screen.queryByRole("region")).toBeNull()
	})

	it("never shows in the desktop app", async () => {
		env.desktop = true
		await mountPrompt()

		expect(screen.queryByRole("region")).toBeNull()
	})
})

describe("AnalyticsRow", () => {
	async function mountRow() {
		vi.resetModules()

		const [{ AnalyticsRow }, analytics] = await Promise.all([
			import("@/features/settings/components/advanced/analyticsRow"),
			import("@/lib/analytics")
		])

		await analytics.loadAnalyticsConsent()
		render(createElement(AnalyticsRow))

		return screen.getByRole<HTMLInputElement>("switch")
	}

	it("reads undecided as off, and opts in and out", async () => {
		const toggle = await mountRow()

		expect(toggle.checked).toBe(false)

		fireEvent.click(toggle)
		await Promise.resolve()

		expect(kv.get(KEY)).toBe("full")
		expect(toggle.checked).toBe(true)

		fireEvent.click(toggle)
		await Promise.resolve()

		expect(kv.get(KEY)).toBe("needed")
		expect(toggle.checked).toBe(false)
	})

	it("shows a stored opt-in as on", async () => {
		kv.set(KEY, "full")

		const toggle = await mountRow()

		expect(toggle.checked).toBe(true)
	})
})
