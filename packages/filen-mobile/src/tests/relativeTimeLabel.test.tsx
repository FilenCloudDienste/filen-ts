// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const { appState } = vi.hoisted(() => {
	const listeners = new Set<(state: string) => void>()

	const appState = {
		listeners,
		currentState: "active",
		addEventListener: (_type: string, handler: (state: string) => void) => {
			listeners.add(handler)

			return {
				remove: () => {
					listeners.delete(handler)
				}
			}
		},
		emit: (state: string) => {
			appState.currentState = state

			for (const listener of listeners) {
				listener(state)
			}
		}
	}

	return { appState }
})

vi.mock("react-native", () => ({ AppState: appState }))
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))
vi.mock("expo-localization", () => ({ getLocales: () => [{ languageTag: "en-US" }], getCalendars: () => [{ uses24hourClock: false }] }))
vi.mock("react-i18next", () => {
	const t = (key: string, options?: { count?: number }): string =>
		options?.count === undefined ? key : `${key}:${String(options.count)}`

	return { useTranslation: () => ({ t }) }
})

import { act, cleanup, render } from "@testing-library/react"
import { createElement } from "react"
import RelativeTime from "@/components/ui/relativeTime"

const MINUTE_MS = 60_000
const NOW = new Date(2026, 6, 12, 12, 0, 0).getTime()

function renderLabel(timestamp: number): HTMLElement {
	return render(createElement(RelativeTime, { timestamp })).container
}

beforeEach(() => {
	appState.currentState = "active"
	vi.useFakeTimers()
	vi.setSystemTime(NOW)
})

afterEach(() => {
	// While the fake clock is still installed: the timer is shared module state.
	cleanup()
	vi.useRealTimers()
})

describe("RelativeTime", () => {
	it("keeps a mounted label current as the minutes pass", () => {
		const label = renderLabel(NOW)

		expect(label.textContent).toBe("relative_just_now")

		act(() => {
			vi.advanceTimersByTime(5 * MINUTE_MS)
		})

		expect(label.textContent).toBe("relative_minutes_ago:5")
	})

	it("says just now for a time later within the current minute", () => {
		vi.setSystemTime(NOW + 30_000)

		expect(renderLabel(NOW + 30_000).textContent).toBe("relative_just_now")
	})

	it("holds no timer in the background and catches up at once on return", () => {
		const label = renderLabel(NOW)

		act(() => {
			appState.emit("background")
		})

		expect(vi.getTimerCount()).toBe(0)

		vi.setSystemTime(NOW + 90 * MINUTE_MS)

		act(() => {
			appState.emit("inactive")
		})

		expect(label.textContent).toBe("relative_just_now")

		act(() => {
			appState.emit("active")
		})

		expect(label.textContent).toBe("relative_hours_ago:1")
		expect(vi.getTimerCount()).toBe(1)
	})

	it("starts without a timer when mounted in the background", () => {
		appState.currentState = "background"
		renderLabel(NOW)

		expect(vi.getTimerCount()).toBe(0)

		act(() => {
			appState.emit("active")
		})

		expect(vi.getTimerCount()).toBe(1)
	})

	it("shares one timer and one app state listener, released with the last label", () => {
		renderLabel(NOW)
		renderLabel(NOW - MINUTE_MS)

		expect(vi.getTimerCount()).toBe(1)
		expect(appState.listeners.size).toBe(1)

		cleanup()

		expect(vi.getTimerCount()).toBe(0)
		expect(appState.listeners.size).toBe(0)
	})
})
