// @vitest-environment jsdom

// Settings > Desktop > Updates: one row whose text and button follow main's update state.
import { afterEach, describe, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { createElement } from "react"
import type { DesktopUpdateState } from "@filen/shared/desktop"

const desktop = vi.hoisted(() => {
	let listener: ((state: unknown) => void) | null = null
	let current: unknown = null

	return {
		t: vi.fn((key: string, params?: Record<string, unknown>) => (params === undefined ? key : `${key} ${JSON.stringify(params)}`)),
		bridge: {
			app: {
				version: "4.0.0",
				onUpdateState: (callback: (state: unknown) => void) => {
					listener = callback

					if (current !== null) {
						callback(current)
					}

					return () => {
						listener = null
					}
				},
				checkForUpdates: vi.fn(() => Promise.resolve()),
				installUpdate: vi.fn()
			}
		},
		set: (state: unknown) => {
			current = state
			listener?.(state)
		}
	}
})

// The minute tick, fixed: the relative label is checked against a known now.
const NOW = 1_800_000_000_000

vi.mock("@/lib/useNowMinute", () => ({ useNowMinute: () => NOW }))
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), { dismiss: vi.fn(), error: vi.fn() }) }))
vi.mock("@/lib/desktop", () => ({ desktopBridge: () => desktop.bridge }))
vi.mock("react-i18next", async importOriginal => ({
	...(await importOriginal<typeof import("react-i18next")>()),
	useTranslation: () => ({ t: desktop.t, i18n: { language: "en" } })
}))

const { UpdateSettings } = await import("@/features/desktop/components/updateSettings")

const idle: DesktopUpdateState = {
	available: true,
	ready: null,
	checking: false,
	downloading: null,
	lastCheck: null,
	failure: null
}

function show(state: DesktopUpdateState): void {
	desktop.set(state)
	render(createElement(UpdateSettings))
}

afterEach(() => {
	cleanup()
	desktop.t.mockClear()
	desktop.bridge.app.checkForUpdates.mockClear()
	desktop.bridge.app.installUpdate.mockClear()
})

describe("update settings row", () => {
	it.each([
		["no updater", { ...idle, available: false, ready: "4.0.1" }, "settingsUpdatesUnavailable", null, false],
		["ready", { ...idle, ready: "4.0.1", checking: true }, "settingsUpdatesReady", "settingsUpdatesRestartNow", false],
		[
			"downloading",
			{ ...idle, checking: true, downloading: { version: "4.0.1", percent: 3 } },
			"settingsUpdatesDownloadingStatus",
			"settingsUpdatesDownloadingButton",
			true
		],
		[
			"checking",
			{ ...idle, checking: true, lastCheck: { at: 1, ok: true } },
			"settingsUpdatesChecking",
			"settingsUpdatesCheckNow",
			true
		],
		["up to date", { ...idle, lastCheck: { at: NOW, ok: true } }, "settingsUpdatesUpToDate", "settingsUpdatesCheckNow", false],
		["check failed", { ...idle, lastCheck: { at: NOW, ok: false } }, "settingsUpdatesCheckFailed", "settingsUpdatesCheckNow", false],
		[
			"download failed",
			{ ...idle, lastCheck: { at: NOW, ok: true }, failure: "download" },
			"settingsUpdatesDownloadFailed",
			"settingsUpdatesCheckNow",
			false
		],
		[
			"prepare failed (macOS)",
			{ ...idle, lastCheck: { at: NOW, ok: true }, failure: "prepare" },
			"settingsUpdatesPrepareFailed",
			"settingsUpdatesCheckNow",
			false
		],
		[
			"checking after a failed download",
			{ ...idle, checking: true, lastCheck: { at: NOW, ok: true }, failure: "prepare" },
			"settingsUpdatesChecking",
			"settingsUpdatesCheckNow",
			true
		],
		["no check yet", idle, "settingsUpdatesAuto", "settingsUpdatesCheckNow", false]
	] as const)("%s", (_name, state, description, button, disabled) => {
		show(state)

		expect(screen.getByText(new RegExp(`^${description}`))).toBeTruthy()
		expect(screen.getByText('settingsUpdatesVersion {"version":"4.0.0"}')).toBeTruthy()

		const buttons = screen.queryAllByRole<HTMLButtonElement>("button")

		if (button === null) {
			expect(buttons).toHaveLength(0)
		} else {
			expect(buttons).toHaveLength(1)
			expect(buttons[0]?.textContent).toMatch(new RegExp(`^${button}`))
			expect(buttons[0]?.disabled).toBe(disabled)
		}
	})

	it("Check now asks main once", async () => {
		show(idle)

		const button = screen.getByRole<HTMLButtonElement>("button", { name: /^settingsUpdatesCheckNow/ })

		fireEvent.click(button)
		// Disabled until the ask settles, before main reports the check.
		expect(button.disabled).toBe(true)
		fireEvent.click(button)

		await act(async () => {
			await Promise.resolve()
		})
		expect(button.disabled).toBe(false)

		expect(desktop.bridge.app.checkForUpdates).toHaveBeenCalledTimes(1)
		expect(desktop.bridge.app.installUpdate).not.toHaveBeenCalled()
	})

	it("Restart now installs", () => {
		show({ ...idle, ready: "4.0.1" })

		fireEvent.click(screen.getByRole("button", { name: /^settingsUpdatesRestartNow/ }))

		expect(desktop.bridge.app.installUpdate).toHaveBeenCalledTimes(1)
		expect(desktop.bridge.app.checkForUpdates).not.toHaveBeenCalled()
	})

	it("shows the percent while downloading", () => {
		show({ ...idle, downloading: { version: "4.0.1", percent: 41 } })

		expect(screen.getByRole("button").textContent).toBe('settingsUpdatesDownloadingButton {"percent":41}')
		expect(desktop.t).toHaveBeenCalledWith("settingsUpdatesDownloadingStatus", { version: "4.0.1" })
	})

	it("the up-to-date line uses the common relative time for inside a sentence", () => {
		show({ ...idle, lastCheck: { at: NOW - 5 * 60_000, ok: true } })

		expect(desktop.t).toHaveBeenCalledWith("relativeMinutesAgoInline", expect.objectContaining({ count: 5 }))
		expect(desktop.t).toHaveBeenCalledWith("settingsUpdatesUpToDate", {
			time: "relativeMinutesAgoInline " + JSON.stringify({ count: 5 })
		})
	})
})
