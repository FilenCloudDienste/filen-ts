import { useSyncExternalStore } from "react"
import { REACHABILITY_PROBE } from "@filen/shared/reachability"
import { reachability } from "@/lib/reachability"
import { isFsaAvailable } from "@/features/drive/lib/saveDownload"
import { nativeTransfersAvailable } from "@/features/transfers/lib/nativeHost"
import { canRetry } from "@/features/transfers/lib/retry"
import { retryTransfers } from "@/features/transfers/lib/retryActions"
import { useTransfersStore, type Transfer } from "@/features/transfers/store/useTransfersStore"

// A transfer that failed on the network (Transfer["networkFailedAt"]) runs again once, through its row's own Retry,
// when Filen is reachable again. The SDK keeps every retry of its own; this is the user's Retry, pressed for them.

// How long a failure's confirming probe can take to flip reachability: a failure this long before the outage began
// belongs to it.
export const FAILURE_WINDOW_MS = REACHABILITY_PROBE.timeoutMs + REACHABILITY_PROBE.minGapMs

// A page download saving through the save picker needs the user's own click to open it.
function needsUserGesture(row: Transfer): boolean {
	return row.retry?.kind === "download" && isFsaAvailable() && !nativeTransfersAvailable()
}

// Whether the end of an outage whose failure window opens at `since` restarts `row`: the one rule for the restart and
// for the page hold that waits for it.
export function autoRestartCandidate(row: Transfer, since: number): boolean {
	return row.networkFailedAt !== undefined && row.networkFailedAt >= since && canRetry(row) && !needsUserGesture(row)
}

// Restarts the flagged rows that failed around the outage that began at `outageStartedAt`, in one Retry. Every other
// flagged row loses its flag, so a failure the probe found reachable is never restarted at a later outage's end.
export function restartNetworkFailedTransfers(outageStartedAt: number): void {
	const since = outageStartedAt - FAILURE_WINDOW_MS
	const restart: Transfer[] = []
	const stale = new Set<string>()

	for (const row of useTransfersStore.getState().transfers) {
		if (row.networkFailedAt === undefined) {
			continue
		}

		if (autoRestartCandidate(row, since)) {
			restart.push(row)
		} else {
			stale.add(row.id)
		}
	}

	if (stale.size > 0) {
		useTransfersStore.getState().clearNetworkFailed(stale)
	}

	if (restart.length > 0) {
		retryTransfers(restart, { autoRestarted: true })
	}
}

let stop: (() => void) | null = null

// When the current outage began (its first offline), until Filen is confirmed reachable again; null outside one.
let outageStartedAt: number | null = null
const outageListeners = new Set<() => void>()

function setOutageStartedAt(value: number | null): void {
	if (outageStartedAt === value) {
		return
	}

	outageStartedAt = value

	for (const listener of outageListeners) {
		listener()
	}
}

function subscribeOutage(listener: () => void): () => void {
	outageListeners.add(listener)

	return () => {
		outageListeners.delete(listener)
	}
}

function outageSnapshot(): number | null {
	return outageStartedAt
}

function noOutage(): null {
	return null
}

// Whether the current outage's end will restart some row. Scans the rows only during an outage.
export function useAutoRestartPending(): boolean {
	const started = useSyncExternalStore(subscribeOutage, outageSnapshot, noOutage)
	const since = started === null ? null : started - FAILURE_WINDOW_MS

	return useTransfersStore(state => since !== null && state.transfers.some(row => autoRestartCandidate(row, since)))
}

// Follows reachability: an outage's start, then Filen confirmed reachable again (a probe's answer or the socket) restarts
// what failed with it. An online flip alone is not enough: an interface reported up before it routes would fail the
// restarted rows again, and they restart only once. Idempotent; returns the stop.
export function startTransferAutoRestart(): () => void {
	if (stop !== null) {
		return stop
	}

	// The outage lasts until a confirmation, through any unconfirmed online flip: it began at the first offline.
	const unsubscribeOnline = reachability.subscribe(online => {
		if (!online && outageStartedAt === null) {
			setOutageStartedAt(Date.now())
		}
	})

	const unsubscribeConfirmed = reachability.subscribeConfirmed(() => {
		if (outageStartedAt === null || !reachability.isOnline()) {
			return
		}

		const started = outageStartedAt

		setOutageStartedAt(null)

		// After every reachability listener saw the flip, onlineManager's included: the restart's offline gate reads it.
		queueMicrotask(() => {
			restartNetworkFailedTransfers(started)
		})
	})

	stop = () => {
		unsubscribeOnline()
		unsubscribeConfirmed()
		setOutageStartedAt(null)
		stop = null
	}

	return stop
}
