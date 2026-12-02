import { vi, describe, it, expect, beforeEach } from "vitest"
vi.mock("@/lib/logger", async () => await import("@/tests/mocks/logger"))

// The unlock flow of the app lock on devices with and without biometrics: the device capability check
// (expo-local-authentication), the biometric prompt and the passcode prompt are the seams.

const mocks = vi.hoisted(() => ({
	stored: null as unknown,
	secureStoreSet: vi.fn(async (_key: string, value: unknown) => {
		mocks.stored = value
	}),
	hasHardwareAsync: vi.fn(async () => true),
	isEnrolledAsync: vi.fn(async () => true),
	authenticateAsync: vi.fn(async (): Promise<{ success: true } | { success: false; error: string }> => ({ success: true })),
	promptInput: vi.fn(async (): Promise<{ cancelled: true } | { cancelled: false; value: string }> => ({ cancelled: true })),
	alertsError: vi.fn()
}))

vi.mock("expo-local-authentication", () => ({
	hasHardwareAsync: mocks.hasHardwareAsync,
	isEnrolledAsync: mocks.isEnrolledAsync,
	supportedAuthenticationTypesAsync: async () => [],
	authenticateAsync: mocks.authenticateAsync
}))
vi.mock("@/lib/secureStore", () => ({
	default: { get: async () => mocks.stored, set: mocks.secureStoreSet },
	useSecureStore: vi.fn(() => [{ enabled: false }, vi.fn()])
}))
vi.mock("@/lib/prompts", () => ({ default: { input: mocks.promptInput } }))
vi.mock("@/lib/alerts", () => ({ default: { error: mocks.alertsError } }))
vi.mock("@/lib/systemPresentation", () => ({
	withSystemPresentation: async <T>(fn: () => Promise<T>): Promise<T> => await fn(),
	systemPresentation: {},
	useSystemPresentationStore: vi.fn()
}))
vi.mock("@/lib/i18n", async () => await import("@/tests/mocks/i18n"))
vi.mock("@filen/shared", async () => await import("@/tests/mocks/filenShared"))
vi.mock("react-i18next", async () => await import("@/tests/mocks/reactI18next"))

// Render-only dependencies of biometric.tsx; attemptUnlock never touches them.
vi.mock("expo-secure-store", async () => await import("@/tests/mocks/expoSecureStore"))
vi.mock("expo-modules-core", () => ({
	requireNativeModule: vi.fn(() => ({})),
	EventEmitter: class {
		addListener() {}
		removeAllListeners() {}
	}
}))
vi.mock("react-native-screens", () => ({ FullWindowOverlay: "FullWindowOverlay" }))
vi.mock("react-native-svg", () => ({ default: "Svg", Circle: "Circle" }))
vi.mock("react-native-reanimated", () => ({ FadeOut: {}, default: {} }))
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: vi.fn(() => ({ top: 0, bottom: 0, left: 0, right: 0 })) }))
vi.mock("@expo/vector-icons/Ionicons", () => ({ default: "Ionicons" }))
vi.mock("uniwind", () => ({ useResolveClassNames: vi.fn(() => ({})) }))
vi.mock("@/stores/useApp.store", () => ({ default: { getState: vi.fn(() => ({ setBiometricUnlocked: vi.fn() })) } }))
vi.mock("@/stores/usePip.store", () => ({ default: { getState: vi.fn(() => ({})) } }))
vi.mock("@/hooks/useEffectOnce", () => ({ default: vi.fn() }))
vi.mock("@/components/ui/view", () => ({ default: "View" }))
vi.mock("@/components/ui/text", () => ({ default: "Text" }))
vi.mock("@/components/ui/pressables", () => ({ PressableOpacity: "PressableOpacity" }))
vi.mock("@/components/ui/animated", () => ({ AnimatedView: "AnimatedView" }))

import { attemptUnlock } from "@/components/biometric"
import { biometricErrorFallsBackToPin, biometricsAvailable, type Biometric } from "@/features/settings/biometric"

function lock(over: Partial<Extract<Biometric, { enabled: true }>> = {}): Biometric {
	return {
		enabled: true,
		fallback: "1234",
		lockAfter: 0,
		lockedUntil: 0,
		lockedMultiplier: 1,
		pinOnly: false,
		...over
	}
}

function withoutBiometrics(): void {
	mocks.hasHardwareAsync.mockResolvedValue(false)
	mocks.isEnrolledAsync.mockResolvedValue(false)
}

function passcodeEntered(value: string): void {
	mocks.promptInput.mockResolvedValueOnce({ cancelled: false, value })
}

beforeEach(() => {
	vi.clearAllMocks()
	mocks.stored = null
	mocks.hasHardwareAsync.mockResolvedValue(true)
	mocks.isEnrolledAsync.mockResolvedValue(true)
	// mockReset, not just clearAllMocks: a queued once-value a failed test left unconsumed must not leak on.
	mocks.authenticateAsync.mockReset().mockResolvedValue({ success: true })
	mocks.promptInput.mockReset().mockResolvedValue({ cancelled: true })
})

describe("biometricsAvailable", () => {
	it("is true only with biometric hardware and an enrolled biometric", () => {
		expect(biometricsAvailable({ hasHardware: true, isEnrolled: true })).toBe(true)
		expect(biometricsAvailable({ hasHardware: true, isEnrolled: false })).toBe(false)
		expect(biometricsAvailable({ hasHardware: false, isEnrolled: false })).toBe(false)
	})

	it("is false while the capability check has no data (pending or failed)", () => {
		expect(biometricsAvailable(undefined)).toBe(false)
	})
})

describe("biometricErrorFallsBackToPin", () => {
	it.each(["not_available", "not_enrolled", "passcode_not_set", "lockout", "user_fallback"] as const)("falls back to the passcode for %s", error => {
		expect(biometricErrorFallsBackToPin(error)).toBe(true)
	})

	it.each(["user_cancel", "system_cancel", "app_cancel", "authentication_failed", "unknown"] as const)(
		"leaves %s to the user (no passcode prompt pushed on them)",
		error => {
			expect(biometricErrorFallsBackToPin(error)).toBe(false)
		}
	)
})

describe("attemptUnlock on a device without biometrics", () => {
	it("unlocks a passcode-only lock with the passcode, never showing a biometric prompt", async () => {
		withoutBiometrics()
		mocks.stored = lock({ pinOnly: true })
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(mocks.promptInput).toHaveBeenCalledOnce()
		expect(onUnlocked).toHaveBeenCalledOnce()
	})

	it("goes straight to the passcode when the lock prefers biometrics but the device has none", async () => {
		withoutBiometrics()
		mocks.stored = lock({ pinOnly: false })
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(mocks.promptInput).toHaveBeenCalledOnce()
		expect(onUnlocked).toHaveBeenCalledOnce()
	})

	it("starts using biometrics, with no settings change, once they are enrolled after the lock was set up", async () => {
		withoutBiometrics()
		mocks.stored = lock()
		passcodeEntered("1234")

		await attemptUnlock(true, vi.fn())

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()

		// The user enrolls a fingerprint / Face ID; the stored lock is whatever the first unlock left behind.
		mocks.hasHardwareAsync.mockResolvedValue(true)
		mocks.isEnrolledAsync.mockResolvedValue(true)
		mocks.promptInput.mockClear()
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
		expect(mocks.promptInput).not.toHaveBeenCalled()
		expect(onUnlocked).toHaveBeenCalledOnce()
	})

	it("stays locked and escalates the lockout on a wrong passcode", async () => {
		withoutBiometrics()
		mocks.stored = lock({ pinOnly: true })
		passcodeEntered("0000")
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.alertsError).toHaveBeenCalledWith("invalid_pin")
		expect(mocks.stored).toMatchObject({ enabled: true, lockedMultiplier: 2 })
	})

	it("stays locked when the passcode prompt is cancelled", async () => {
		withoutBiometrics()
		mocks.stored = lock({ pinOnly: true })
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.secureStoreSet).not.toHaveBeenCalled()
	})
})

describe("attemptUnlock on a device with biometrics", () => {
	it("unlocks with the biometric prompt alone", async () => {
		mocks.stored = lock()
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
		expect(mocks.promptInput).not.toHaveBeenCalled()
		expect(onUnlocked).toHaveBeenCalledOnce()
	})

	it.each(["not_enrolled", "not_available", "lockout", "user_fallback"])(
		"falls back to the passcode when the biometric prompt itself ends with %s",
		async error => {
			mocks.stored = lock()
			mocks.authenticateAsync.mockResolvedValueOnce({ success: false, error })
			passcodeEntered("1234")
			const onUnlocked = vi.fn()

			await attemptUnlock(true, onUnlocked)

			expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
			expect(mocks.promptInput).toHaveBeenCalledOnce()
			expect(onUnlocked).toHaveBeenCalledOnce()
		}
	)

	it("escalates the lockout on a wrong passcode after falling back from unusable biometrics", async () => {
		mocks.stored = lock()
		mocks.authenticateAsync.mockResolvedValueOnce({ success: false, error: "not_enrolled" })
		passcodeEntered("0000")
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.alertsError).toHaveBeenCalledWith("invalid_pin")
		expect(mocks.stored).toMatchObject({ enabled: true, lockedMultiplier: 2 })
	})

	it("does not escalate the lockout when the passcode prompt is cancelled after the automatic fallback", async () => {
		mocks.stored = lock()
		mocks.authenticateAsync.mockResolvedValueOnce({ success: false, error: "not_enrolled" })
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.promptInput).toHaveBeenCalledOnce()
		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.secureStoreSet).not.toHaveBeenCalled()
		expect(mocks.alertsError).not.toHaveBeenCalled()
	})

	it.each(["user_cancel", "system_cancel", "authentication_failed", "unknown: boom", undefined])(
		"stays locked without pushing the passcode prompt when the biometric prompt fails with %s",
		async error => {
			mocks.stored = lock()
			mocks.authenticateAsync.mockResolvedValueOnce({ success: false, error } as { success: false; error: string })
			const onUnlocked = vi.fn()

			await attemptUnlock(true, onUnlocked)

			expect(mocks.promptInput).not.toHaveBeenCalled()
			expect(onUnlocked).not.toHaveBeenCalled()
			expect(mocks.secureStoreSet).not.toHaveBeenCalled()
		}
	)

	it("uses the passcode when asked for it explicitly (Use passcode button)", async () => {
		mocks.stored = lock()
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(onUnlocked).toHaveBeenCalledOnce()
	})
})

it("does nothing when the lock is disabled", async () => {
	mocks.stored = { enabled: false }
	const onUnlocked = vi.fn()

	await attemptUnlock(true, onUnlocked)

	expect(mocks.authenticateAsync).not.toHaveBeenCalled()
	expect(mocks.promptInput).not.toHaveBeenCalled()
	expect(onUnlocked).not.toHaveBeenCalled()
})
