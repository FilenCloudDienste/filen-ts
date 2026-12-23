// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// The app lock against a device clock that was set back while the app was away. The holder of an unlocked phone can
// change the clock, so an absence with a negative length must never count as a short one.

const mocks = vi.hoisted(() => ({
	lock: {
		enabled: true,
		fallback: "1234",
		lockAfter: 0,
		lockedUntil: 0,
		lockedMultiplier: 1,
		pinOnly: false
	},
	unlocked: null as boolean | null,
	authenticateAsync: vi.fn(async (): Promise<{ success: true } | { success: false; error: string }> => ({ success: true }))
}))

vi.mock("expo-local-authentication", () => ({
	hasHardwareAsync: async () => true,
	isEnrolledAsync: async () => true,
	supportedAuthenticationTypesAsync: async () => [],
	authenticateAsync: mocks.authenticateAsync
}))
vi.mock("@/lib/secureStore", () => ({
	default: { get: async () => mocks.lock, set: vi.fn(async () => {}) },
	useSecureStore: vi.fn(() => [mocks.lock, vi.fn()])
}))
vi.mock("@/lib/prompts", () => ({ default: { input: vi.fn(async () => ({ cancelled: true })) } }))
vi.mock("@/lib/alerts", () => ({ default: { error: vi.fn() } }))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))
vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))
vi.mock("expo-modules-core", () => ({
	requireNativeModule: vi.fn(() => ({})),
	EventEmitter: class {
		addListener() {}
		removeAllListeners() {}
	}
}))
vi.mock("react-native-screens", () => ({ FullWindowOverlay: ({ children }: { children: unknown }) => children }))
vi.mock("react-native-svg", () => ({ default: () => null, Circle: () => null }))
vi.mock("react-native-reanimated", () => ({ FadeOut: {}, default: {} }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })) }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: () => null }))
vi.mock("@/hooks/useResolveClassNames", () => ({ useResolveClassNames: vi.fn(() => ({})) }))
vi.mock("@/stores/useApp.store", () => ({
	default: {
		getState: () => ({
			setBiometricUnlocked: (unlocked: boolean | null) => {
				mocks.unlocked = unlocked
			}
		})
	}
}))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children: unknown }) => children ?? null }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: () => null }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/rootOverlay", () => ({ ROOT_OVERLAY_CLASSES: "" }))

import Biometric from "@/components/biometric"
import { systemPresentation, useSystemPresentationStore } from "@/lib/systemPresentation"
import usePipStore from "@/stores/usePip.store"
import { AppState, Platform, type AppStateStatus } from "react-native"

const MINUTE = 60_000
const UNLOCKED_AT = new Date("2026-01-01T10:00:00Z").getTime()
const CLOSED_AT = UNLOCKED_AT + 5 * MINUTE

let appStateHandler: (state: AppStateStatus) => void = () => {}

async function goTo(state: AppStateStatus, at: number): Promise<void> {
	vi.setSystemTime(at)
	AppState.currentState = state
	await act(async () => {
		appStateHandler(state)
	})
}

// Mounts the lock and passes its launch prompt; every later prompt is cancelled.
async function unlockedApp(): Promise<void> {
	render(<Biometric />)
	await act(async () => {
		await vi.advanceTimersByTimeAsync(0)
	})

	expect(mocks.unlocked).toBe(true)

	mocks.authenticateAsync.mockResolvedValue({ success: false, error: "user_cancel" })
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.setSystemTime(UNLOCKED_AT)
	AppState.currentState = "active"
	Platform.OS = "ios"
	vi.spyOn(AppState, "addEventListener").mockImplementation((_type, handler) => {
		appStateHandler = handler as (state: AppStateStatus) => void

		return { remove: () => {} }
	})
	useSystemPresentationStore.setState({ activeCount: 0, lastEndedAt: 0 })
	usePipStore.setState({ activeKey: null })
	mocks.lock.lockAfter = 0
	mocks.unlocked = null
	mocks.authenticateAsync.mockReset().mockResolvedValue({ success: true })
})

afterEach(async () => {
	cleanup()
	await vi.runOnlyPendingTimersAsync()
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe("<Biometric /> with the device clock set back during an absence", () => {
	describe.each([0, 300])("lockAfter %i s", lockAfter => {
		beforeEach(() => {
			mocks.lock.lockAfter = lockAfter
		})

		it.each([
			["between the unlock and the close", CLOSED_AT - 2 * MINUTE],
			["before the unlock", UNLOCKED_AT - 10 * MINUTE]
		])("prompts on return when the clock reads a time %s", async (_name, returnAt) => {
			await unlockedApp()
			await goTo("background", CLOSED_AT)
			await goTo("active", returnAt)

			expect(mocks.unlocked).toBe(false)
			expect(mocks.authenticateAsync).toHaveBeenCalledTimes(2)
		})

		it("locks on return when the picker that suppressed the background lock ended while the app was away", async () => {
			await unlockedApp()
			systemPresentation.begin()
			await goTo("background", CLOSED_AT)

			expect(mocks.unlocked).toBe(true)

			vi.setSystemTime(CLOSED_AT + MINUTE)
			await act(async () => systemPresentation.end())
			await goTo("active", CLOSED_AT - 2 * MINUTE)

			expect(mocks.unlocked).toBe(false)
		})

		it("locks when the picker that suppressed the background lock ends after the return", async () => {
			await unlockedApp()
			systemPresentation.begin()
			await goTo("background", CLOSED_AT)
			await goTo("active", CLOSED_AT - 2 * MINUTE)
			await act(async () => systemPresentation.end())

			expect(mocks.unlocked).toBe(false)
		})

		it("prompts on return after a Picture-in-Picture session that ended while the app was away", async () => {
			await unlockedApp()
			usePipStore.setState({ activeKey: "video" })
			await goTo("background", CLOSED_AT)
			await act(async () => usePipStore.setState({ activeKey: null }))
			await goTo("active", CLOSED_AT - 2 * MINUTE)

			expect(mocks.unlocked).toBe(false)
		})
	})

	it("keeps the background lock when a Picture-in-Picture session starts with the clock before the close", async () => {
		await unlockedApp()
		await goTo("background", CLOSED_AT)
		vi.setSystemTime(CLOSED_AT - 2 * MINUTE)
		await act(async () => usePipStore.setState({ activeKey: "video" }))

		expect(mocks.unlocked).toBe(false)
	})
})

describe("<Biometric /> with a clock that only moves forward", () => {
	it("returns without a prompt within lockAfter", async () => {
		mocks.lock.lockAfter = 300
		await unlockedApp()
		await goTo("background", CLOSED_AT)
		await goTo("active", CLOSED_AT + MINUTE)

		expect(mocks.unlocked).toBe(true)
	})

	it("returns without a prompt straight from a picker", async () => {
		await unlockedApp()
		systemPresentation.begin()
		await goTo("background", CLOSED_AT)
		vi.setSystemTime(CLOSED_AT + MINUTE)
		await act(async () => systemPresentation.end())
		await goTo("active", CLOSED_AT + MINUTE + 100)

		expect(mocks.unlocked).toBe(true)
	})

	it("clears the background lock when the Picture-in-Picture start follows it at once, and on the expand-back", async () => {
		await unlockedApp()
		await goTo("background", CLOSED_AT)
		vi.setSystemTime(CLOSED_AT + 100)
		await act(async () => usePipStore.setState({ activeKey: "video" }))

		expect(mocks.unlocked).toBe(true)

		vi.setSystemTime(CLOSED_AT + MINUTE)
		await act(async () => usePipStore.setState({ activeKey: null }))
		await goTo("active", CLOSED_AT + MINUTE + 100)

		expect(mocks.unlocked).toBe(true)
	})
})
