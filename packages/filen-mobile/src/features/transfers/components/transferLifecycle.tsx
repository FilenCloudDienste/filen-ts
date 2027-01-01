import { useEffect } from "react"
import { AppState, type AppStateStatus, Platform } from "react-native"
import { runEffect } from "@filen/shared"
import transfers from "@/features/transfers/transfers"
import persistQueuedCreates from "@/features/drive/persistQueuedCreates"
import foregroundService from "@/features/transfers/foregroundService"
import { shouldCancelAfterPresentation, shouldCancelForegroundOnBackground } from "@/features/transfers/components/transferLifecycle.utils"
import useTransfersStore from "@/features/transfers/store/useTransfers.store"
import { createUnlockedToaster } from "@/lib/unlockedForeground"
import alerts from "@/lib/alerts"
import i18n from "@/lib/i18n"
import { RELOCK_SUPPRESSION_GRACE_MS, systemPresentation, useSystemPresentationStore } from "@/lib/systemPresentation"

// Shell component (renders nothing): on app→background, cancel the FOREGROUND transfer scope so manual
// transfers and copies that cannot complete while backgrounded are torn down immediately instead of
// stalling on a dead socket and pinning the SDK's shared permits. Sync-engine transfers run in the
// BACKGROUND scope and are untouched. isRunning() is a best-effort mirror; on drift it falls back to the
// SDK's keepalive teardown. Resuming cancelled transfers on foreground is out of scope; the user is told once.
const TransferLifecycle = () => {
	useEffect(() => {
		const { cleanup } = runEffect(defer => {
			let backgroundedBehindPresentation = false
			let presentationEndCheck: ReturnType<typeof setTimeout> | null = null
			// The app was left and nobody has been told yet what that stopped.
			let noticeDue = false
			const toaster = createUnlockedToaster(message => alerts.notice(message))

			const leave = () => {
				noticeDue = true

				transfers.cancelForegroundTransfers()
			}

			// Stopped transfers settle one by one, some only once the app runs again. Copies and what an engine repeats
			// by itself settle without such a row.
			const unsubscribeFinished = useTransfersStore.subscribe(({ finishedTransfers }, prevState) => {
				const latest = finishedTransfers.at(-1)

				if (!noticeDue || latest?.outcome !== "interrupted" || prevState.finishedTransfers.includes(latest)) {
					return
				}

				noticeDue = false
				toaster.notify("interrupted", i18n.t("transfers_interrupted_notice"))
			})

			const clearPresentationEndCheck = () => {
				if (presentationEndCheck) {
					clearTimeout(presentationEndCheck)

					presentationEndCheck = null
				}
			}

			const subscription = AppState.addEventListener("change", (nextAppState: AppStateStatus) => {
				if (nextAppState === "active") {
					backgroundedBehindPresentation = false

					clearPresentationEndCheck()

					return
				}

				// The query cache was persisted as the app went to the background, without what finished in the last second.
				if (nextAppState === "background") {
					void persistQueuedCreates()
				}

				const fgsRunning = foregroundService.isRunning()
				const presentationActive = systemPresentation.isActive()

				if (shouldCancelForegroundOnBackground(nextAppState, Platform.OS, fgsRunning, presentationActive)) {
					leave()

					return
				}

				if (nextAppState === "background" && presentationActive) {
					backgroundedBehindPresentation = true
				}
			})

			// A picker's result reaches JS before the app reports "active" again, so the check waits out the
			// same grace the biometric re-lock uses.
			const presentationSubscription = useSystemPresentationStore.subscribe((state, prevState) => {
				if (!backgroundedBehindPresentation || !(prevState.activeCount > 0 && state.activeCount === 0)) {
					return
				}

				clearPresentationEndCheck()

				presentationEndCheck = setTimeout(() => {
					presentationEndCheck = null

					if (
						shouldCancelAfterPresentation(
							backgroundedBehindPresentation,
							AppState.currentState,
							Platform.OS,
							foregroundService.isRunning()
						)
					) {
						leave()
					}

					backgroundedBehindPresentation = false
				}, RELOCK_SUPPRESSION_GRACE_MS)
			})

			defer(() => {
				subscription.remove()
				presentationSubscription()
				unsubscribeFinished()
				toaster.dispose()
				clearPresentationEndCheck()
			})
		})

		return () => {
			cleanup()
		}
	}, [])

	return null
}

export default TransferLifecycle
