import { type LocalAuthenticationError } from "expo-local-authentication"
import { useSecureStore } from "@/lib/secureStore"

// secureStore key for the biometric/PIN app lock. Read by <Biometric /> (src/components/biometric.tsx),
// written by the Biometric settings screen, and gated against by the file/documents provider.
export const BIOMETRIC_SECURE_STORE_KEY = "biometric"

export type Biometric =
	| {
			enabled: false
	  }
	| {
			enabled: true
			fallback: string
			lockAfter: number
			lockedUntil: number
			lockedMultiplier: number
			pinOnly: boolean
	  }

export const DEFAULT_BIOMETRIC: Biometric = {
	enabled: false
}

export function useBiometric(): [Biometric, (next: Biometric | ((prev: Biometric) => Biometric)) => void] {
	return useSecureStore<Biometric>(BIOMETRIC_SECURE_STORE_KEY, DEFAULT_BIOMETRIC)
}

// Whether the device can unlock with biometrics right now. The app lock itself never depends on this: without
// biometrics it still works, unlocking with the fallback passcode only.
export function biometricsAvailable(localAuthentication: { hasHardware: boolean; isEnrolled: boolean } | undefined): boolean {
	return localAuthentication !== undefined && localAuthentication.hasHardware && localAuthentication.isEnrolled
}

// Biometric prompt errors after which the lock goes straight to the passcode prompt, as opposed to the user
// dismissing the prompt: biometrics cannot be used right now (none, none enrolled, no device passcode, locked
// out), or the user picked the prompt's own "Use passcode" fallback button (user_fallback). Lockout is included
// because the prompt runs with disableDeviceFallback: iOS then fails at once without UI, and only clears the
// lockout once the device passcode is entered elsewhere (e.g. the lock screen), which this prompt never offers.
const PIN_FALLBACK_ERRORS: ReadonlySet<LocalAuthenticationError> = new Set<LocalAuthenticationError>([
	"not_available",
	"not_enrolled",
	"passcode_not_set",
	"lockout",
	"user_fallback"
])

export function biometricErrorFallsBackToPin(error: LocalAuthenticationError): boolean {
	return PIN_FALLBACK_ERRORS.has(error)
}

// The "biometrics unusable" answers iOS can give the first prompt after a cold start although Face ID works a
// moment later (issue #187), so the launch attempt checks again before falling back to the passcode. Lockout and a
// missing device passcode last until the user acts elsewhere, and user_fallback is the user's own choice.
const LAUNCH_TRANSIENT_ERRORS: ReadonlySet<LocalAuthenticationError> = new Set<LocalAuthenticationError>(["not_available", "not_enrolled"])

export function biometricErrorMayBeTransientAtLaunch(error: LocalAuthenticationError): boolean {
	return LAUNCH_TRANSIENT_ERRORS.has(error)
}
