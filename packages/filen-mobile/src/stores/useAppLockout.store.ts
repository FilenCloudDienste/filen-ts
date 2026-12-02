import { create } from "zustand"

// In-memory copy of the app lock's latest failed-passcode lockout (components/biometric.tsx). The lockout is
// persisted to secureStore with the rest of the lock state, but that write can fail; without this copy a failed
// write would leave lockedUntil at its old value and allow unlimited passcode attempts. The overlay enforces and
// shows whichever of the stored and in-memory lockouts ends later. Memory only: it does not survive an app
// restart, so it bounds attempts within one running app, not across relaunches.
export type AppLockoutStore = {
	lockedUntil: number
	lockedMultiplier: number
	setLockout: (next: { lockedUntil: number; lockedMultiplier: number }) => void
	clearLockout: () => void
}

export const APP_LOCKOUT_INITIAL_MULTIPLIER = 1

export const useAppLockoutStore = create<AppLockoutStore>()(set => ({
	lockedUntil: 0,
	lockedMultiplier: APP_LOCKOUT_INITIAL_MULTIPLIER,
	setLockout(next) {
		set({
			lockedUntil: next.lockedUntil,
			lockedMultiplier: next.lockedMultiplier
		})
	},
	clearLockout() {
		set({
			lockedUntil: 0,
			lockedMultiplier: APP_LOCKOUT_INITIAL_MULTIPLIER
		})
	}
}))

export default useAppLockoutStore
