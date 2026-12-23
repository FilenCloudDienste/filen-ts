import { useEffect } from "react"
import { AppState } from "react-native"
import logger from "@/lib/logger"
import cameraUpload, { useCameraUploadConfig, isOnPower } from "@/features/cameraUpload/cameraUpload"
import * as Battery from "expo-battery"
import useCameraUploadStore from "@/features/cameraUpload/store/useCameraUpload.store"
import { registerBackgroundSync, unregisterBackgroundSync } from "@/features/cameraUpload/backgroundTask"
import { debounce } from "es-toolkit/function"
import { useSecureStore } from "@/lib/secureStore"
import { OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY } from "@/features/offline/offlineHelpers"
import useNotesOfflineStore from "@/features/notes/store/useNotesOffline.store"
import auth from "@/lib/auth"
import { Semaphore } from "@filen/shared"
import reachability from "@/lib/reachability"
import useForegroundTrigger from "@/hooks/useForegroundTrigger"
import { requestMediaFollowUp, type MediaTriggerSettings } from "@/modules/filen-media-trigger"
import { mediaTriggerConfigKey } from "@/features/cameraUpload/mediaTriggerConfig"

function mountSync(): void {
	cameraUpload.sync().catch(err => logger.warn("cameraUpload", "Mount sync failed", { error: err }))
}

function foregroundSync(): void {
	cameraUpload.sync().catch(err => logger.warn("cameraUpload", "Foreground transition sync failed", { error: err }))
}

// Reads first so the common case (nothing waiting) writes nothing.
function clearWaitingForPower(): void {
	const store = useCameraUploadStore.getState()

	if (store.waitingForPower) {
		store.setWaitingForPower(false)
	}
}

const syncDebounced = debounce(
	() => {
		cameraUpload.sync().catch(err => logger.warn("cameraUpload", "Debounced sync failed", { error: err }))
	},
	5000,
	{
		edges: ["trailing"]
	}
)

let lastShouldRegisterBackground = false
// Camera upload's media trigger (Android), or null; see registerBackgroundSync.
let lastMediaTrigger: MediaTriggerSettings | null = null

// register/unregister both mutate the SAME OS task name and are async. Serialize them so the
// LAST requested state always wins: the 1s debounce only coalesces toggles inside one quiet
// window, so two toggles spaced >1s apart would otherwise run as two un-ordered in-flight
// native round trips whose completion order isn't guaranteed. One-permit lock + reading
// the desired state AFTER acquiring it means a stale in-flight op can never overtake a newer one.
const backgroundTaskRegistrationMutex = new Semaphore(1)

async function applyBackgroundTaskRegistration(): Promise<void> {
	await backgroundTaskRegistrationMutex.acquire()

	try {
		// Read the desired state here, under the lock, so the op that actually runs reflects the
		// latest requested value rather than the snapshot captured when the debounce fired.
		if (lastShouldRegisterBackground) {
			// Never (re-)register for a logged-out app: the 1s register debounce can elapse
			// inside the logout window — after auth.doLogout()'s Phase-1 unregisterBackgroundSync()
			// resolved but before this component's async (re-render-driven) unmount cleanup runs and
			// before Phase-7 reloadAppAsync() tears down the JS context — and would otherwise
			// re-register the task using the stale pre-logout lastShouldRegisterBackground. Once the
			// auth secret is wiped (logout Phase 6) isAuthed() is false, so the register is refused;
			// the residual pre-wipe sub-window stays backstopped by the JS-bundle reload.
			const { isAuthed } = await auth.isAuthed()

			if (!isAuthed) {
				return
			}

			await registerBackgroundSync({
				mediaTrigger: lastMediaTrigger
			})
		} else {
			await unregisterBackgroundSync()
		}
	} finally {
		backgroundTaskRegistrationMutex.release()
	}
}

const updateBackgroundTask = debounce(
	() => {
		applyBackgroundTaskRegistration().catch(err =>
			logger.warn("cameraUpload", "Background task registration update failed", { error: err })
		)
	},
	1000,
	{
		edges: ["trailing"]
	}
)

// A photo saved while the app was open (split screen, or a camera opened from within the app) gets no
// foreground edge, and the trigger defers to the open app, which syncs only on those edges. Leaving the app
// asks the trigger for one filtered follow-up, which uploads it in the background if nothing else has.
function onAppStateChange(nextAppState: string): void {
	if (nextAppState !== "background" || lastMediaTrigger === null) {
		return
	}

	try {
		requestMediaFollowUp()
	} catch (e) {
		logger.warn("cameraUpload", "Requesting a media follow-up on backgrounding failed", { error: e })
	}
}

const CameraUploadSync = () => {
	const { config } = useCameraUploadConfig()
	// The single OS background task serves EVERY background producer (camera upload, the budgeted
	// offline-files pass, and the offline-notes refresh) — registration must follow the OR of their
	// opt-ins, or enabling one alone would never schedule the task. This component is always mounted
	// while authenticated, so it owns the combined registration.
	const [offlineBackgroundSync] = useSecureStore<boolean>(OFFLINE_BACKGROUND_SYNC_SECURE_STORE_KEY, false)
	// Offline notes have no settings toggle — marking a note IS the opt-in, so the ledger being
	// non-empty is this producer's "enabled". Without it, a user who only marks notes (and leaves
	// camera upload and offline-files alone, both default off) would have the task unregistered and
	// their marked bodies would never refresh in the background at all.
	const hasOfflineNotes = useNotesOfflineStore(state => Object.keys(state.marked).length > 0)

	const shouldSync = config.enabled && config.remoteDir !== null && config.albumIds.length > 0
	const shouldTriggerOnMedia = shouldSync && config.background
	const mediaTriggerAvoidCellular = !config.cellular
	const mediaTriggerConfig = mediaTriggerConfigKey(config)
	const shouldRegisterBackground = shouldTriggerOnMedia || offlineBackgroundSync === true || hasOfflineNotes
	const albumIdsKey = config.albumIds.join(",")
	const remoteDirUuid = config.remoteDir?.inner[0].uuid

	useForegroundTrigger(mountSync, foregroundSync)

	useEffect(() => {
		const subscription = AppState.addEventListener("change", onAppStateChange)

		return () => {
			subscription.remove()
		}
	}, [])

	useEffect(() => {
		return () => {
			cameraUpload.cancel()

			// Symmetric timer hygiene with updateBackgroundTask.cancel() below: the 5s
			// syncDebounced is armed by the config-change effect. The component's only unmount path
			// is logout (it is gated on isAuthed), so a pending fire would otherwise call
			// cameraUpload.sync() up to 5s later against torn-down/cleared post-logout state.
			syncDebounced.cancel()
		}
	}, [])

	// "Only while charging": a pass skipped (or stopped) off power resumes when the device is plugged back
	// in while the app is open. Subscribed only while the setting is on; only an unplugged → on-power
	// transition syncs, since the state event also fires on every level change while charging.
	const syncOnPlugIn = shouldSync && config.onlyWhileCharging

	useEffect(() => {
		if (!syncOnPlugIn) {
			// Setting or camera upload off: nothing is waiting for power any more.
			clearWaitingForPower()

			return
		}

		let onPower: boolean | null = null
		let active = true
		const subscription = Battery.addBatteryStateListener(({ batteryState }) => {
			const next = isOnPower(batteryState)

			if (next) {
				clearWaitingForPower()
			}

			if (next && onPower === false && AppState.currentState === "active") {
				syncDebounced()
			}

			onPower = next
		})

		// A read clears a stale "waiting for power" line (the device may have been plugged in while the
		// listener could not hear it: expo-battery's Android listener is off while the app is backgrounded).
		// `fresh`: the listener may have missed changes (foreground return), so the read replaces its state.
		const readPower = (fresh: boolean): void => {
			Battery.getBatteryStateAsync()
				.then(state => {
					if (!active) {
						return
					}

					const next = isOnPower(state)

					if (next) {
						clearWaitingForPower()
					}

					// On mount an event may already have answered.
					if (fresh || onPower === null) {
						onPower = next
					}
				})
				.catch(err => logger.warn("cameraUpload", "Reading the battery state failed", { error: err }))
		}

		readPower(false)

		const appStateSubscription = AppState.addEventListener("change", nextAppState => {
			if (nextAppState === "active") {
				readPower(true)
			}
		})

		return () => {
			active = false

			subscription.remove()
			appStateSubscription.remove()
		}
	}, [syncOnPlugIn])

	// Cellular off: a pass skipped (or stopped) on mobile data resumes once another network takes over while
	// the app is open. The reconnect sync misses a direct switch, which never goes offline.
	const syncOffCellular = shouldSync && !config.cellular

	useEffect(() => {
		if (!syncOffCellular) {
			return
		}

		let wasCellular = reachability.getInterfaceType() === "cellular"

		return reachability.subscribeInterface(() => {
			if (reachability.getInterfaceType() === "cellular") {
				wasCellular = true

				return
			}

			// In between networks: wait for the next one.
			if (!wasCellular || reachability.getInterfaceConnected() === false) {
				return
			}

			wasCellular = false

			if (AppState.currentState === "active") {
				syncDebounced()
			}
		})
	}, [syncOffCellular])

	useEffect(() => {
		// Same mount-vs-foreground rule as useForegroundTrigger: the initial run of this effect must
		// not fire an unbudgeted sync during a background launch. Genuine config changes only
		// happen from foreground UI, so the guard never skips a real change.
		if (shouldSync && AppState.currentState === "active") {
			syncDebounced()
		}
	}, [
		shouldSync,
		albumIdsKey,
		remoteDirUuid,
		config.afterActivation,
		config.activationTimestamp,
		config.includeVideos,
		config.onlyWhileCharging
	])

	useEffect(() => {
		lastShouldRegisterBackground = shouldRegisterBackground
		lastMediaTrigger = shouldTriggerOnMedia
			? {
					avoidCellular: mediaTriggerAvoidCellular,
					pauseOnPowerSave: config.lowBattery,
					requireCharging: config.onlyWhileCharging,
					// From albumIdsKey, so this effect follows the selected albums' contents rather than the
					// config array's identity, which is new whenever any camera-upload setting changes. Album
					// ids are MediaStore bucket ids on Android, which never contain a comma.
					albumIds: albumIdsKey === "" ? [] : albumIdsKey.split(","),
					configKey: mediaTriggerConfig
				}
			: null

		updateBackgroundTask()

		return () => {
			// Cancel the pending debounced register/unregister on unmount (and between
			// re-runs): a register left pending across logout would fire AFTER
			// auth.logout()'s unregisterBackgroundSync and re-register the task for a
			// logged-out app.
			updateBackgroundTask.cancel()
		}
	}, [
		shouldRegisterBackground,
		shouldTriggerOnMedia,
		mediaTriggerAvoidCellular,
		config.lowBattery,
		config.onlyWhileCharging,
		albumIdsKey,
		mediaTriggerConfig
	])

	return null
}

export default CameraUploadSync
