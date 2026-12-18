// @vitest-environment happy-dom
import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { act, cleanup, render } from "@testing-library/react"

vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// The lock screen's wiring of the launch re-check (issue #187): only the cold start's lock screen re-checks a
// launch-time "biometrics unusable", and a foreground return's re-key cancels a re-check that is still waiting.
// The unlock attempt itself is covered by biometricUnlock.test.ts.

const LOCK = {
	enabled: true,
	fallback: "1234",
	lockAfter: 0,
	lockedUntil: 0,
	lockedMultiplier: 1,
	pinOnly: false
} as const

const mocks = vi.hoisted(() => ({
	hasHardwareAsync: vi.fn(async () => true),
	isEnrolledAsync: vi.fn(async () => true),
	authenticateAsync: vi.fn(async (): Promise<{ success: true } | { success: false; error: string }> => ({ success: true })),
	promptInput: vi.fn(async (): Promise<{ cancelled: true } | { cancelled: false; value: string }> => ({ cancelled: true }))
}))

vi.mock("expo-local-authentication", () => ({
	hasHardwareAsync: mocks.hasHardwareAsync,
	isEnrolledAsync: mocks.isEnrolledAsync,
	supportedAuthenticationTypesAsync: async () => [],
	authenticateAsync: mocks.authenticateAsync
}))
vi.mock("@/lib/secureStore", () => ({
	default: { get: async () => LOCK, set: vi.fn(async () => {}) },
	useSecureStore: vi.fn(() => [LOCK, vi.fn()])
}))
vi.mock("@/lib/prompts", () => ({ default: { input: mocks.promptInput } }))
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
vi.mock("@/stores/useApp.store", () => ({ default: { getState: vi.fn(() => ({ setBiometricUnlocked: vi.fn() })) } }))
vi.mock("@/components/ui/view", () => ({ default: ({ children }: { children: unknown }) => children ?? null }))
vi.mock("@/components/ui/text", () => ({ default: () => null }))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: () => null }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: ({ children }: { children: unknown }) => children }))
vi.mock("@/components/rootOverlay", () => ({ ROOT_OVERLAY_CLASSES: "" }))

import Biometric, { LAUNCH_RECHECK_INTERVAL_MS, LAUNCH_RECHECKS } from "@/components/biometric"
import { AppState, Platform, type AppStateStatus } from "react-native"

let appStateHandler: (state: AppStateStatus) => void = () => {}

async function settle(ms = 0): Promise<void> {
	await act(async () => {
		await vi.advanceTimersByTimeAsync(ms)
	})
}

async function goTo(state: AppStateStatus): Promise<void> {
	AppState.currentState = state
	await act(async () => {
		appStateHandler(state)
	})
}

beforeEach(() => {
	vi.useFakeTimers()
	vi.clearAllMocks()
	AppState.currentState = "active"
	Platform.OS = "ios"
	vi.spyOn(AppState, "addEventListener").mockImplementation((_type, handler) => {
		appStateHandler = handler as (state: AppStateStatus) => void

		return { remove: () => {} }
	})
	mocks.hasHardwareAsync.mockReset().mockResolvedValue(true)
	mocks.isEnrolledAsync.mockReset().mockResolvedValue(true)
	mocks.authenticateAsync.mockReset().mockResolvedValue({ success: false, error: "user_cancel" })
	mocks.promptInput.mockReset().mockResolvedValue({ cancelled: true })
})

afterEach(async () => {
	cleanup()
	await vi.runOnlyPendingTimersAsync()
	vi.restoreAllMocks()
	vi.useRealTimers()
})

describe("<Biometric /> launch re-check wiring", () => {
	it("re-checks a launch-time 'not available' on the cold start's lock screen instead of asking for the passcode", async () => {
		mocks.hasHardwareAsync.mockResolvedValueOnce(false)

		render(<Biometric />)
		await settle()

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(mocks.promptInput).not.toHaveBeenCalled()

		await settle(LAUNCH_RECHECK_INTERVAL_MS)

		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
		expect(mocks.promptInput).not.toHaveBeenCalled()
	})

	it("asks for the passcode at once on the lock screen of a foreground return", async () => {
		render(<Biometric />)
		await settle()

		// The cold start's prompt was cancelled; the app goes to the background and comes back.
		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()

		await goTo("background")
		mocks.hasHardwareAsync.mockResolvedValueOnce(false)
		await goTo("active")
		await settle()

		expect(mocks.promptInput).toHaveBeenCalledOnce()
	})

	it("cancels a waiting launch re-check when a foreground return re-keys the lock screen", async () => {
		mocks.hasHardwareAsync.mockResolvedValueOnce(false)

		render(<Biometric />)
		await settle()
		await goTo("background")
		await goTo("active")
		await settle()

		// The return's own attempt prompted once; the cold start's re-check must not add another prompt.
		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()

		await settle(LAUNCH_RECHECK_INTERVAL_MS * LAUNCH_RECHECKS)

		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
		expect(mocks.promptInput).not.toHaveBeenCalled()
	})
})
