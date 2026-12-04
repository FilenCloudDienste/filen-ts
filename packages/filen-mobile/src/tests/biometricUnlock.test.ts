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

import { attemptUnlock, effectiveLockout } from "@/components/biometric"
import useAppLockoutStore from "@/stores/useAppLockout.store"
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
	vi.restoreAllMocks()
	useAppLockoutStore.getState().clearLockout()
	mocks.stored = null
	mocks.secureStoreSet.mockReset().mockImplementation(async (_key: string, value: unknown) => {
		mocks.stored = value
	})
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

describe("attemptUnlock lockout gate", () => {
	const NOW = 1_000_000_000

	function at(ms: number): void {
		vi.spyOn(Date, "now").mockReturnValue(ms)
	}

	it("prompts for nothing while the stored lockout runs", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true, lockedUntil: NOW + 5_000, lockedMultiplier: 4 })
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(mocks.promptInput).not.toHaveBeenCalled()
		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.alertsError).toHaveBeenCalledWith("app_locked")
	})

	it("still locks out after a wrong passcode when the lockout cannot be saved", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		mocks.secureStoreSet.mockRejectedValue(new Error("keychain unavailable"))
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		// The stored lock never changed, yet the next attempt within the lockout window is refused.
		expect(mocks.stored).toMatchObject({ lockedUntil: 0, lockedMultiplier: 1 })
		mocks.promptInput.mockClear()
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(mocks.promptInput).not.toHaveBeenCalled()
		expect(onUnlocked).not.toHaveBeenCalled()
	})

	it("keeps escalating the lockout across failed saves", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		mocks.secureStoreSet.mockRejectedValue(new Error("keychain unavailable"))
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		// First lockout: 2 s. After it, a second wrong passcode must lock for 4 s, not 2 s again.
		at(NOW + 2_001)
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		at(NOW + 2_001 + 3_999)
		mocks.promptInput.mockClear()

		await attemptUnlock(false, vi.fn())

		expect(mocks.promptInput).not.toHaveBeenCalled()

		at(NOW + 2_001 + 4_001)
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(onUnlocked).toHaveBeenCalledOnce()
	})

	it("blocks the biometric prompt too during a lockout that could not be saved", async () => {
		at(NOW)
		mocks.stored = lock()
		mocks.secureStoreSet.mockRejectedValue(new Error("keychain unavailable"))
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).not.toHaveBeenCalled()
		expect(onUnlocked).not.toHaveBeenCalled()
	})

	it("keeps the saved and in-memory lockouts identical when the save works", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		const { lockedUntil, lockedMultiplier } = useAppLockoutStore.getState()

		expect(mocks.stored).toMatchObject({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
		expect({ lockedUntil, lockedMultiplier }).toEqual({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
	})

	it("clears the in-memory lockout after a successful unlock", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		mocks.secureStoreSet.mockRejectedValue(new Error("keychain unavailable"))
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		at(NOW + 2_001)
		passcodeEntered("1234")

		await attemptUnlock(false, vi.fn())

		// Unlocked: a wrong passcode now starts again from the initial 2 s lockout, not 4 s.
		passcodeEntered("0000")

		await attemptUnlock(false, vi.fn())

		at(NOW + 2_001 + 2_001)
		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(onUnlocked).toHaveBeenCalledOnce()
	})
})

describe("effectiveLockout (what the overlay counts down and enforces)", () => {
	it("uses the in-memory lockout when a failed save left the stored one behind", () => {
		expect(effectiveLockout(lock({ lockedUntil: 0, lockedMultiplier: 1 }), { lockedUntil: 5_000, lockedMultiplier: 4 })).toEqual({
			lockedUntil: 5_000,
			lockSeconds: 4
		})
	})

	it("uses the stored lockout when it ends later (e.g. after an app restart cleared memory)", () => {
		expect(effectiveLockout(lock({ lockedUntil: 9_000, lockedMultiplier: 8 }), { lockedUntil: 0, lockedMultiplier: 1 })).toEqual({
			lockedUntil: 9_000,
			lockSeconds: 8
		})
	})

	it("is no lockout while the lock is disabled", () => {
		expect(effectiveLockout({ enabled: false }, { lockedUntil: 5_000, lockedMultiplier: 4 })).toEqual({ lockedUntil: 0, lockSeconds: 0 })
	})
})

describe("attemptUnlock while another attempt is open", () => {
	const NOW = 1_000_000_000

	function at(ms: number): void {
		vi.spyOn(Date, "now").mockReturnValue(ms)
	}

	// The passcode dialog stays open until the returned function answers it.
	function openPasscodeDialog(): (value: string) => void {
		let answer: (value: string) => void = () => {}

		mocks.promptInput.mockImplementationOnce(
			async () =>
				await new Promise(resolve => {
					answer = value => {
						resolve({ cancelled: false, value })
					}
				})
		)

		return value => {
			answer(value)
		}
	}

	async function flush(): Promise<void> {
		for (let i = 0; i < 10; i++) {
			await Promise.resolve()
		}
	}

	it("queues no second passcode prompt behind an open one (lock screen remounted on return)", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		const answer = openPasscodeDialog()
		const first = attemptUnlock(true, vi.fn())

		await flush()

		const onUnlocked = vi.fn()
		const second = attemptUnlock(true, onUnlocked)

		await second

		expect(mocks.promptInput).toHaveBeenCalledOnce()
		expect(onUnlocked).not.toHaveBeenCalled()

		answer("0000")

		await first
	})

	it("prompts again for biometrics on a foreground return while the previous biometric prompt has not settled yet", async () => {
		at(NOW)
		mocks.stored = lock()
		let settleFirst: (result: { success: false; error: string }) => void = () => {}

		mocks.authenticateAsync.mockImplementationOnce(
			async () =>
				await new Promise(resolve => {
					settleFirst = resolve
				})
		)
		const first = attemptUnlock(true, vi.fn())

		await flush()

		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(mocks.authenticateAsync).toHaveBeenCalledTimes(2)
		expect(onUnlocked).toHaveBeenCalledOnce()

		settleFirst({ success: false, error: "system_cancel" })

		await first

		expect(mocks.promptInput).not.toHaveBeenCalled()
	})

	it("shows no biometric prompt over an open passcode dialog", async () => {
		at(NOW)
		mocks.stored = lock()
		mocks.authenticateAsync.mockResolvedValueOnce({ success: false, error: "user_fallback" })
		const answer = openPasscodeDialog()
		const first = attemptUnlock(true, vi.fn())

		await flush()
		await attemptUnlock(true, vi.fn())

		expect(mocks.authenticateAsync).toHaveBeenCalledOnce()
		expect(mocks.promptInput).toHaveBeenCalledOnce()

		answer("1234")

		await first
	})

	it("refuses the correct passcode when a lockout started while its dialog was open, without revealing the match", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		const answer = openPasscodeDialog()
		const onUnlocked = vi.fn()
		const attempt = attemptUnlock(false, onUnlocked)

		await flush()
		useAppLockoutStore.getState().setLockout({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
		answer("1234")

		await attempt

		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.alertsError).toHaveBeenCalledWith("app_locked")
		expect(mocks.alertsError).not.toHaveBeenCalledWith("invalid_pin")
		expect(mocks.secureStoreSet).not.toHaveBeenCalled()
		expect(useAppLockoutStore.getState()).toMatchObject({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
	})

	it("answers a wrong passcode entered during such a lockout the same way, without escalating", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })
		const answer = openPasscodeDialog()
		const attempt = attemptUnlock(false, vi.fn())

		await flush()
		useAppLockoutStore.getState().setLockout({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
		answer("0000")

		await attempt

		expect(mocks.alertsError).toHaveBeenCalledWith("app_locked")
		expect(mocks.alertsError).not.toHaveBeenCalledWith("invalid_pin")
		expect(mocks.secureStoreSet).not.toHaveBeenCalled()
		expect(useAppLockoutStore.getState()).toMatchObject({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })
	})

	it("refuses a biometric success when a lockout started while its prompt was open", async () => {
		at(NOW)
		mocks.stored = lock()
		mocks.authenticateAsync.mockImplementationOnce(async () => {
			useAppLockoutStore.getState().setLockout({ lockedUntil: NOW + 2_000, lockedMultiplier: 2 })

			return { success: true }
		})
		const onUnlocked = vi.fn()

		await attemptUnlock(true, onUnlocked)

		expect(onUnlocked).not.toHaveBeenCalled()
		expect(mocks.alertsError).toHaveBeenCalledWith("app_locked")
	})

	it("accepts a new attempt once the open one has ended", async () => {
		at(NOW)
		mocks.stored = lock({ pinOnly: true })

		await attemptUnlock(false, vi.fn())

		passcodeEntered("1234")
		const onUnlocked = vi.fn()

		await attemptUnlock(false, onUnlocked)

		expect(onUnlocked).toHaveBeenCalledOnce()
	})
})
