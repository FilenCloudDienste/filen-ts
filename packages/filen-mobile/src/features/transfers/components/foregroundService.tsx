import { useEffect } from "react"
import { Platform, AppState } from "react-native"
import logger from "@/lib/logger"
import foregroundService, {
	TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY,
	DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED,
	type TransferProgressSnapshot
} from "@/features/transfers/foregroundService"
import useTransfersStore, { type TransfersStore } from "@/features/transfers/store/useTransfers.store"
import { useSecureStore } from "@/lib/secureStore"
import { copyingItemCount } from "@/features/copy/copyRowText"
import { transfersRetryState } from "@/features/transfers/retryState"
import useAppStore from "@/stores/useApp.store"
import { router } from "@/lib/router"
import { isUnlockedForeground, onUnlockedForegroundChange } from "@/lib/unlockedForeground"

// How long the service outlives the last transfer row. A batch has moments without a row (hashing, converting
// or staging the next file), and a stopped service cannot start again until the app is reopened. The foreground
// grace covers leaving the app during such a moment.
const BACKGROUND_STOP_GRACE_MS = 20_000
const FOREGROUND_STOP_GRACE_MS = 5_000

function snapshotOf(state: TransfersStore): TransferProgressSnapshot {
	return {
		count: state.transfers.length,
		progress: state.stats.progress,
		speed: state.stats.speed,
		copyingItems: copyingItemCount(state.transfers),
		retryState: transfersRetryState(state.transfers)
	}
}

function ForegroundService() {
	const [enabled] = useSecureStore<boolean>(
		TRANSFERS_FOREGROUND_SERVICE_ENABLED_SECURE_STORE_KEY,
		DEFAULT_TRANSFERS_FOREGROUND_SERVICE_ENABLED
	)

	// A notification tap opens Transfers once the app is unlocked and active.
	useEffect(() => {
		if (Platform.OS !== "android") {
			return
		}

		const openIfReady = () => {
			if (!isUnlockedForeground()) {
				return
			}

			if (!foregroundService.consumeOpenTransfersRequest()) {
				return
			}

			if (useAppStore.getState().pathname !== "/transfers") {
				router.push("/transfers")
			}
		}

		const unsubscribeRequest = foregroundService.onOpenTransfersRequest(openIfReady)
		const unsubscribeChange = onUnlockedForegroundChange(openIfReady)

		openIfReady()

		return () => {
			unsubscribeRequest()
			unsubscribeChange()
		}
	}, [])

	useEffect(() => {
		// Re-runs when `enabled` flips: turning it off tears down this effect (its cleanup stops a
		// running service); turning it on re-subscribes and starts one if transfers are already active.
		if (Platform.OS !== "android" || !enabled) {
			return
		}

		let lastCount = 0
		let lastProgress = -1
		let lastSpeed = -1
		let lastCopyingItems: number | null = null
		let lastRetryState: TransferProgressSnapshot["retryState"] = null
		let inFlight: Promise<void> = Promise.resolve()
		let pendingStart: AbortController | null = null
		let stopTimer: ReturnType<typeof setTimeout> | null = null

		// (Re)arm the foreground service for an active transfer. Idempotent: no-ops when there is
		// nothing to protect, a start is already in flight, or the service is already running. The
		// pendingStart controller is cleared once the attempt settles — so a start that was
		// rejected because the app was backgrounded (Android 12+ forbids background FGS starts) can be
		// retried by the AppState→active handler below, where the start is allowed.
		const attemptStart = (snapshot: TransferProgressSnapshot): void => {
			// Only START from the foreground. Calling startForegroundService() while the app is
			// backgrounded/frozen risks ForegroundServiceDidNotStartInTimeException — an UNCATCHABLE
			// async system kill fired when a frozen process fails to run onStartCommand before the
			// OS promotion deadline (30s, plus a 10s ANR grace). A transfer that begins while
			// backgrounded (reconnect → camera-upload/offline sync enqueues) defers here; the
			// AppState→active listener below re-attempts once foreground, where promotion is safe.
			if (snapshot.count === 0 || pendingStart || foregroundService.isRunning() || AppState.currentState !== "active") {
				return
			}

			const controller = new AbortController()

			pendingStart = controller

			inFlight = inFlight
				.then(() => foregroundService.start(snapshot, controller.signal))
				.catch(err => logger.error("transfers-fgs", "Foreground service start failed", { error: err }))
				.finally(() => {
					if (pendingStart === controller) {
						pendingStart = null
					}
				})
		}

		const clearStopTimer = (): void => {
			if (stopTimer) {
				clearTimeout(stopTimer)

				stopTimer = null
			}
		}

		// Re-checks the count when its turn comes: a row may have appeared since, and in the background the
		// service could not be started again for it.
		const queueStop = (): void => {
			clearStopTimer()

			inFlight = inFlight
				.then(() => (useTransfersStore.getState().transfers.length === 0 ? foregroundService.stop() : undefined))
				.catch(err => logger.error("transfers-fgs", "Foreground service stop failed", { error: err }))
		}

		// Android pauses JS timers in the background. This one fires there because the running service keeps a
		// headless task alive; without the service there is nothing to stop.
		const armStopTimer = (): void => {
			clearStopTimer()

			stopTimer = setTimeout(queueStop, AppState.currentState === "active" ? FOREGROUND_STOP_GRACE_MS : BACKGROUND_STOP_GRACE_MS)
		}

		const queueUpdate = (snapshot: TransferProgressSnapshot): void => {
			inFlight = inFlight
				.then(() => foregroundService.update(snapshot))
				.catch(err => logger.warn("transfers-fgs", "Foreground service update failed", { error: err }))
		}

		const handle = (state: TransfersStore) => {
			const snapshot = snapshotOf(state)
			const { count, progress, speed, copyingItems, retryState } = snapshot

			if (count > 0 && lastCount === 0) {
				clearStopTimer()

				// Still running from before the gap: refresh the notification, there is nothing to start.
				if (foregroundService.isRunning()) {
					queueUpdate(snapshot)
				} else {
					attemptStart(snapshot)
				}
			} else if (count === 0 && lastCount > 0) {
				if (pendingStart) {
					pendingStart.abort()
					pendingStart = null
				}

				armStopTimer()
			} else if (
				count > 0 &&
				(count !== lastCount ||
					progress !== lastProgress ||
					speed !== lastSpeed ||
					copyingItems !== lastCopyingItems ||
					retryState !== lastRetryState)
			) {
				queueUpdate(snapshot)
			}

			lastCount = count
			lastProgress = progress
			lastSpeed = speed
			lastCopyingItems = copyingItems
			lastRetryState = retryState
		}

		handle(useTransfersStore.getState())

		const unsubscribe = useTransfersStore.subscribe(handle)

		// A transfer can begin while the app is backgrounded-but-alive (reconnect/foreground-
		// transition kicks camera-upload + offline sync, which enqueue transfers). The 0→>0 edge above
		// then calls start() from the background, where Android rejects it — and the edge never fires
		// again. On return to the foreground, retry start() for any still-active, not-yet-running transfer.
		const appStateSubscription = AppState.addEventListener("change", nextState => {
			// Leaving or returning during a gap: the grace of the new state applies from here.
			if (stopTimer) {
				armStopTimer()
			}

			if (nextState !== "active") {
				return
			}

			attemptStart(snapshotOf(useTransfersStore.getState()))
		})

		return () => {
			unsubscribe()
			appStateSubscription.remove()
			clearStopTimer()

			if (pendingStart) {
				pendingStart.abort()
				pendingStart = null
			}

			inFlight = inFlight.then(() => foregroundService.stop()).catch(err => logger.error("transfers-fgs", "Foreground service stop failed on cleanup", { error: err }))
		}
	}, [enabled])

	return null
}

export default ForegroundService
