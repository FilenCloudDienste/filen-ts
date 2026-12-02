import { onlineManager } from "@tanstack/react-query"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind } from "@filen/shared"
import { Reachability, type SocketReconnectReason } from "@filen/shared/reachability"
import { connectionTrust } from "@/lib/connectionTrust"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { whenBootReady } from "@/lib/sdk/boot"
import { asErrorDTO } from "@/lib/sdk/errors"
import { isProbeCallPending, probeGateway } from "@/lib/sdk/reachabilityProbe"
import { setSdkRejectionObserver } from "@/lib/sdk/sessionHealth"
import { socketBridge, wakeSocket } from "@/lib/sdk/socket"
import { currentSocketEpoch, subscribeSocketLive } from "@/lib/sdk/socketSession"
import { useBootStore } from "@/stores/boot"

// Active is a visible tab; the page's socket survives tab switches, and a hidden tab sets no timed re-check (becoming
// visible probes). Signed out (the authed shell's socket bridge not started) there is no idle re-check, only the
// event-driven probes.
export const reachability = new Reachability<AbortSignal>({
	isActive: () => document.visibilityState === "visible",
	onActiveChange: listener => {
		const onVisibilityChange = (): void => {
			listener(document.visibilityState === "visible")
		}

		document.addEventListener("visibilitychange", onVisibilityChange)

		return () => {
			document.removeEventListener("visibilitychange", onVisibilityChange)
		}
	},
	isSocketConnected: () => currentSocketEpoch() !== null,
	onSocketConnectedChange: subscribeSocketLive,
	trust: connectionTrust,
	logger: log,
	createAbortController: () => new AbortController(),
	wantsIdleRecheck: () => socketBridge.isStarted(),
	onIdleRecheckChange: listener => socketBridge.onStartedChange(listener),
	recheckWhileInactive: () => false
})

// The page's socket waiting out a backoff tries now; in the desktop app the native host's sync socket is told too.
function networkMayBeBack(reason: SocketReconnectReason): void {
	wakeSocket(reason)
	desktopBridge()?.networkOnline()
}

// A failed SDK call is evidence: a certificate rejection marks the connection unverified (the trust listener asks
// for the confirming probe), a network failure while believed online asks for a probe. The probe's own health call
// is excluded: a late failure of one that timed out would otherwise re-run the probe on that same rejected call.
export function noteConnectivityRejection(error: unknown): void {
	const { species, kind } = asErrorDTO(error)

	if (species !== "sdk") {
		return
	}

	if (isTlsVerificationErrorKind(kind)) {
		connectionTrust.markUnverified()

		return
	}

	if (isNetworkClassErrorKind(kind) && reachability.isOnline() && !isProbeCallPending()) {
		reachability.requestProbe()
	}
}

let started = false

// Feeds TanStack's onlineManager from the interface events and Filen's reachability probe. Idempotent.
export function startReachability(): void {
	if (started) {
		return
	}

	started = true

	// Before the reconnect hook, so a page load sends no reconnect and no native-host nudge.
	reachability.setInterface(navigator.onLine, null)
	reachability.setSocketReconnect(networkMayBeBack)
	setSdkRejectionObserver(noteConnectivityRejection)

	window.addEventListener("online", () => {
		reachability.setInterface(true, null)

		// The hook skips the native host while the page's socket is up; it still hears of the network coming back.
		if (currentSocketEpoch() !== null) {
			desktopBridge()?.networkOnline()
		}
	})
	window.addEventListener("offline", () => {
		reachability.setInterface(false, null)
	})

	// Re-run whenever onlineManager regains a listener, so it is re-seeded with the current answer.
	onlineManager.setEventListener(setOnline => {
		setOnline(reachability.isOnline())

		return reachability.subscribe(setOnline)
	})

	reachability.start()

	// A failed boot never gets a probe: an inconclusive one would re-arm every 15 s behind the error screen.
	void whenBootReady().then(() => {
		if (useBootStore.getState().phase !== "error") {
			reachability.setProbe(probeGateway)
		}
	})
}
