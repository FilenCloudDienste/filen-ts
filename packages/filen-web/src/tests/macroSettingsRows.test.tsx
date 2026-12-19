// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createElement } from "react"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { stringifyEnvelope } from "@filen/shared/session"

// Settings → Office → Files with macros enabled: the count of remembered consents, and Clear all, which deletes every
// one from kv and turns macros off in every open document, removing its sandbox frame. Real consent store over a
// Map-backed fake storage leader.
const hooks = vi.hoisted(() => {
	const store = new Map<string, string>()
	const api = {
		open: () => Promise.resolve(undefined),
		kvGet: (key: string) => Promise.resolve(store.get(key) ?? null),
		kvSet: (key: string, value: string) => {
			store.set(key, value)

			return Promise.resolve()
		},
		kvDelete: (key: string) => {
			store.delete(key)

			return Promise.resolve()
		},
		kvKeys: (prefix: string) => Promise.resolve([...store.keys()].filter(key => key.startsWith(prefix))),
		kvEntries: (prefix: string) => Promise.resolve([...store.entries()].filter(([key]) => key.startsWith(prefix))),
		kvDeletePrefix: (prefix: string) => {
			for (const key of [...store.keys()]) {
				if (key.startsWith(prefix)) {
					store.delete(key)
				}
			}

			return Promise.resolve()
		},
		noteIndexClear: () => Promise.resolve(),
		wipe: () => {
			store.clear()

			return Promise.resolve()
		}
	}

	return { store, api, toastError: vi.fn() }
})

vi.mock("@/lib/storage/leader", () => ({
	acquireStorage: () => Promise.resolve({ role: "leader" as const, api: hooks.api })
}))
vi.mock("sonner", () => ({ toast: { error: hooks.toastError } }))

import "@/lib/i18n"
import { settings as EN_SETTINGS } from "@/locales/en/settings"
import { MACRO_CONSENT_KV_PREFIX, macroConsentKey, openMacroConsent } from "@/features/office/macros/consent"
import { followMacroConsent } from "@/features/office/macros/runController"
import { OfficeMacroRows } from "@/features/settings/components/office/macroRows"

const UUID_A = "0f1e2d3c-4b5a-4968-8776-655443322110"
const UUID_B = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d"
const UUID_C = "2b3c4d5e-6f7a-4b8c-9d0e-1f2a3b4c5d6e"
const DIGEST = "a".repeat(64)

function remember(uuid: string): void {
	hooks.store.set(macroConsentKey(uuid), stringifyEnvelope({ projectDigest: DIGEST, granted: 1 }))
}

async function settle(): Promise<void> {
	await act(async () => {
		await new Promise(resolve => setTimeout(resolve, 0))
	})
}

function clearButton(): HTMLElement {
	return screen.getByRole("button", { name: EN_SETTINGS.settingsOfficeMacroFilesClearLabel })
}

beforeEach(() => {
	hooks.store.clear()
	hooks.toastError.mockClear()
})

afterEach(() => {
	cleanup()
	vi.restoreAllMocks()
})

describe("the files with macros enabled row", () => {
	it("counts the remembered files", async () => {
		remember(UUID_A)
		remember(UUID_B)
		hooks.store.set("office.other", "x")
		render(createElement(OfficeMacroRows))
		await settle()

		expect(screen.getByText("2 files")).toBeTruthy()
		expect(clearButton().hasAttribute("disabled")).toBe(false)
	})

	it("shows None with nothing remembered, and keeps Clear all available", async () => {
		render(createElement(OfficeMacroRows))
		await settle()

		expect(screen.getByText(EN_SETTINGS.settingsOfficeMacroFilesNone)).toBeTruthy()
		expect(clearButton().hasAttribute("disabled")).toBe(false)
	})

	it("clears every entry and turns macros off in open documents, removing their frames", async () => {
		remember(UUID_A)
		remember(UUID_B)

		// One document enabled and remembered, one enabled for this open only (no kv row).
		const remembered = openMacroConsent(UUID_A, DIGEST)
		const session = openMacroConsent(UUID_C, DIGEST)

		expect(await remembered.load()).toBe(true)
		expect(await session.enable(false)).toBe(true)

		const removed: string[] = []
		const frame = (uuid: string) => ({
			setEnabled: (enabled: boolean) => {
				if (!enabled) removed.push(uuid)
			}
		})

		followMacroConsent(frame(UUID_A), remembered)
		followMacroConsent(frame(UUID_C), session)

		render(createElement(OfficeMacroRows))
		await settle()
		fireEvent.click(clearButton())

		// Nothing is cleared before the confirm.
		expect(hooks.store.size).toBe(2)

		fireEvent.click(await screen.findByRole("button", { name: EN_SETTINGS.settingsOfficeMacroFilesClearConfirm }))
		await settle()

		expect([...hooks.store.keys()].filter(key => key.startsWith(MACRO_CONSENT_KV_PREFIX))).toEqual([])
		expect(remembered.enabled).toBe(false)
		expect(session.enabled).toBe(false)
		expect(removed.sort()).toEqual([UUID_A, UUID_C].sort())
		expect(screen.getByText(EN_SETTINGS.settingsOfficeMacroFilesNone)).toBeTruthy()
		expect(hooks.toastError).not.toHaveBeenCalled()

		remembered.dispose()
		session.dispose()
	})

	it("cancelling the confirm clears nothing", async () => {
		remember(UUID_A)
		render(createElement(OfficeMacroRows))
		await settle()
		fireEvent.click(clearButton())
		fireEvent.click(await screen.findByRole("button", { name: "Cancel" }))
		await settle()

		expect(hooks.store.has(macroConsentKey(UUID_A))).toBe(true)
		expect(screen.getByText("1 file")).toBeTruthy()
	})

	it("says so when the entries could not be cleared", async () => {
		remember(UUID_A)
		vi.spyOn(hooks.api, "kvDeletePrefix").mockRejectedValue(new Error("storage"))
		render(createElement(OfficeMacroRows))
		await settle()
		fireEvent.click(clearButton())
		fireEvent.click(await screen.findByRole("button", { name: EN_SETTINGS.settingsOfficeMacroFilesClearConfirm }))
		await settle()

		expect(hooks.toastError).toHaveBeenCalledExactlyOnceWith(EN_SETTINGS.settingsOfficeMacroFilesClearFailed)
		// The count is no longer known, so none is shown; Clear all stays available to retry.
		expect(screen.queryByText("1 file")).toBeNull()
		expect(clearButton().hasAttribute("disabled")).toBe(false)
	})
})
