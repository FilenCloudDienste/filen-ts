// @vitest-environment happy-dom

import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"

const h = vi.hoisted(() => {
	const listeners = new Set<(state: string) => void>()

	return {
		platform: { OS: "android" as "ios" | "android" },
		appState: {
			currentState: "active",
			addEventListener: (_type: string, handler: (state: string) => void) => {
				listeners.add(handler)

				return { remove: () => listeners.delete(handler) }
			}
		},
		listeners,
		cancelForegroundTransfers: vi.fn(),
		notice: vi.fn(),
		persistQueuedCreates: vi.fn(async () => {}),
		fgsRunning: { value: false }
	}
})

vi.mock("react-native", () => ({ Platform: h.platform, AppState: h.appState }))
vi.mock("@/features/transfers/transfers", () => ({ default: { cancelForegroundTransfers: h.cancelForegroundTransfers } }))
vi.mock("@/features/transfers/foregroundService", () => ({ default: { isRunning: () => h.fgsRunning.value } }))

vi.mock("@/features/drive/persistQueuedCreates", () => ({ default: h.persistQueuedCreates }))
vi.mock("@/lib/alerts", () => ({ default: { notice: h.notice } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@/stores/useApp.store", async () => {
	const { create } = await import("zustand")

	return { default: create(() => ({ biometricUnlocked: true })) }
})

import { render, cleanup, act } from "@testing-library/react"
import TransferLifecycle from "@/features/transfers/components/transferLifecycle"
import useTransfersStore, { type FinishedTransfer } from "@/features/transfers/store/useTransfers.store"
import useAppStore from "@/stores/useApp.store"
import { RELOCK_SUPPRESSION_GRACE_MS, systemPresentation, useSystemPresentationStore } from "@/lib/systemPresentation"

function setAppState(state: string): void {
	h.appState.currentState = state

	for (const listener of h.listeners) {
		listener(state)
	}
}

beforeEach(() => {
	vi.useFakeTimers()
	h.cancelForegroundTransfers.mockReset()
	h.notice.mockReset()
	h.persistQueuedCreates.mockClear()
	useTransfersStore.setState({ finishedTransfers: [] })
	useAppStore.setState({ biometricUnlocked: true })
	h.platform.OS = "android"
	h.appState.currentState = "active"
	h.fgsRunning.value = false
	useSystemPresentationStore.setState({ activeCount: 0, lastEndedAt: 0 })
})

afterEach(() => {
	cleanup()
	vi.useRealTimers()
})

describe("TransferLifecycle", () => {
	it("the notification-permission prompt does not cancel the first manual transfer on Android", () => {
		render(<TransferLifecycle />)

		act(() => {
			systemPresentation.begin()
			setAppState("background")
		})

		// The result lands before the app reports active again.
		act(() => systemPresentation.end())
		act(() => setAppState("active"))
		act(() => vi.advanceTimersByTime(RELOCK_SUPPRESSION_GRACE_MS))

		expect(h.cancelForegroundTransfers).not.toHaveBeenCalled()
	})

	it("a real background on Android still cancels", () => {
		render(<TransferLifecycle />)

		act(() => setAppState("background"))

		expect(h.cancelForegroundTransfers).toHaveBeenCalledOnce()
	})

	it("Android: still backgrounded once the presentation ends and its grace passes, the transfers are cancelled", () => {
		render(<TransferLifecycle />)

		act(() => {
			systemPresentation.begin()
			setAppState("background")
			systemPresentation.end()
		})

		act(() => vi.advanceTimersByTime(RELOCK_SUPPRESSION_GRACE_MS - 1))

		expect(h.cancelForegroundTransfers).not.toHaveBeenCalled()

		act(() => vi.advanceTimersByTime(1))

		expect(h.cancelForegroundTransfers).toHaveBeenCalledOnce()
	})

	it("Android: a presentation ending with no ignored background schedules nothing", () => {
		render(<TransferLifecycle />)

		act(() => {
			systemPresentation.begin()
			systemPresentation.end()
		})

		act(() => vi.advanceTimersByTime(RELOCK_SUPPRESSION_GRACE_MS))

		expect(h.cancelForegroundTransfers).not.toHaveBeenCalled()
		expect(vi.getTimerCount()).toBe(0)
	})

	it("iOS: a background during a presentation is real and cancels at once", () => {
		h.platform.OS = "ios"

		render(<TransferLifecycle />)

		act(() => {
			systemPresentation.begin()
			setAppState("background")
		})

		expect(h.cancelForegroundTransfers).toHaveBeenCalledOnce()

		act(() => systemPresentation.end())
		act(() => vi.advanceTimersByTime(RELOCK_SUPPRESSION_GRACE_MS))

		expect(h.cancelForegroundTransfers).toHaveBeenCalledOnce()
	})

	it("Android with the foreground service running never cancels", () => {
		h.fgsRunning.value = true

		render(<TransferLifecycle />)

		act(() => setAppState("background"))

		expect(h.cancelForegroundTransfers).not.toHaveBeenCalled()
	})
})

describe("TransferLifecycle persisting", () => {
	it.each([
		["iOS", "ios", false],
		["Android", "android", false],
		["Android with the foreground service running", "android", true]
	] as const)("%s: writes finished uploads still queued for Photos and Recents to disk as the app is left", (_, os, fgsRunning) => {
		h.platform.OS = os
		h.fgsRunning.value = fgsRunning

		render(<TransferLifecycle />)

		act(() => setAppState("inactive"))

		expect(h.persistQueuedCreates).not.toHaveBeenCalled()

		act(() => setAppState("background"))
		act(() => setAppState("active"))

		expect(h.persistQueuedCreates).toHaveBeenCalledOnce()
	})
})

describe("TransferLifecycle notice", () => {
	const settle = async (id: string, outcome: FinishedTransfer["outcome"]) => {
		await act(async () => {
			useTransfersStore.getState().addFinishedTransfer({
				id,
				type: "uploadFile",
				name: id,
				size: 1,
				bytesTransferred: 0,
				startedAt: 0,
				finishedAt: 0,
				outcome,
				errorMessage: null,
				errorCount: 0
			})
		})
	}

	const go = async (state: string) => {
		await act(async () => setAppState(state))
	}

	beforeEach(() => {
		h.platform.OS = "ios"
	})

	it("tells once, on return, about the transfers leaving the app stopped", async () => {
		render(<TransferLifecycle />)

		await go("background")
		await settle("a", "interrupted")
		await settle("b", "interrupted")

		expect(h.notice).not.toHaveBeenCalled()

		await go("active")
		await settle("c", "interrupted")
		await act(async () => vi.advanceTimersByTime(60_000))

		expect(h.notice).toHaveBeenCalledExactlyOnceWith("transfers_interrupted_notice")

		await go("background")
		await settle("d", "interrupted")
		await go("active")
		await act(async () => vi.advanceTimersByTime(60_000))

		expect(h.notice).toHaveBeenCalledTimes(2)
	})

	it("also when the first of them settles only after the return", async () => {
		render(<TransferLifecycle />)

		await go("background")
		await go("active")

		expect(h.notice).not.toHaveBeenCalled()

		await settle("a", "interrupted")

		expect(h.notice).toHaveBeenCalledOnce()
	})

	it("waits for the biometric lock", async () => {
		render(<TransferLifecycle />)

		await go("background")
		useAppStore.setState({ biometricUnlocked: false })
		await settle("a", "interrupted")
		await go("active")

		expect(h.notice).not.toHaveBeenCalled()

		await act(async () => useAppStore.setState({ biometricUnlocked: true }))

		expect(h.notice).toHaveBeenCalledOnce()
	})

	it("says nothing when leaving stopped nothing", async () => {
		render(<TransferLifecycle />)

		await go("background")
		await settle("a", "succeeded")
		await go("active")

		expect(h.notice).not.toHaveBeenCalled()
	})
})
