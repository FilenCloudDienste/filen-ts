// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest"
import { cleanup, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { DesktopFileProviderState } from "@filen/shared/desktop"
import { mounts } from "@/locales/en/mounts"
import "@/lib/i18n"

vi.mock("@/lib/desktop", () => ({ desktopPlatform: () => "win32", desktopBridge: () => undefined }))
vi.mock("@/lib/keymap/useAction", () => ({ OUTSIDE_OVERLAYS: {}, useAction: () => undefined }))

const { FinderHero } = await import("@/features/mounts/components/finderHero")
const { useFileProviderStore } = await import("@/features/mounts/lib/fileProviderStore")

type StoreState = ReturnType<typeof useFileProviderStore.getState>

const ON: DesktopFileProviderState = { supported: true, enabled: true, lockBlocked: false, userEnabled: true, translocated: false }

function openDisabled(state: DesktopFileProviderState | null, patch: Partial<StoreState> = {}): boolean {
	useFileProviderStore.setState({ state, pending: null, failure: null, ...patch })
	render(createElement(FinderHero, { overview: false }))

	const { disabled } = screen.getByRole<HTMLButtonElement>("button", { name: mounts.finderOpenAction })

	return disabled
}

afterEach(() => {
	cleanup()
})

describe("opening the Filen directory from its card", () => {
	it("is offered while it is served", () => {
		expect(openDisabled(ON)).toBe(false)
	})

	it.each(["unsyncedChanges", "rootInUse"] as const)("is still offered after a switch failed with %s and left it served", code => {
		expect(openDisabled(ON, { failure: { code, read: false } })).toBe(false)
		// The failure itself stays on the card.
		expect(screen.getByText(mounts.stateError)).toBeTruthy()
	})

	it.each<[string, DesktopFileProviderState | null, Partial<StoreState>]>([
		["before the first read", null, {}],
		["off", { ...ON, enabled: false }, {}],
		["switched off in the system", { ...ON, userEnabled: false }, {}],
		["not registered", { ...ON, userEnabled: null }, {}],
		["held", { ...ON, rootHeld: true }, {}],
		["failed", { ...ON, failure: "helperUnavailable" }, {}],
		["mid-switch", ON, { pending: "disable" }]
	])("is not offered while %s", (_name, state, patch) => {
		expect(openDisabled(state, patch)).toBe(true)
	})
})
