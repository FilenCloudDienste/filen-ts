import { onlineManager } from "@tanstack/react-query"
import { isNetworkClassErrorKind, isTlsVerificationErrorKind, sdkNetworkOnline } from "@filen/shared"
import { Reachability } from "@filen/shared/reachability"
import { connectionTrust } from "@/lib/connectionTrust"
import { desktopBridge } from "@/lib/desktop"
import { log } from "@/lib/log"
import { whenBootReady } from "@/lib/sdk/boot"
import { asErrorDTO } from "@/lib/sdk/errors"
import { isProbeCallPending, probeGateway } from "@/lib/sdk/reachabilityProbe"
import { setSdkNetworkOnline } from "@/lib/sdk/sdkNetwork"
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

	// The interface state, never the probe's answer, reaches the page's SDK instances and the desktop app's native
	// host: offline, their failed transfers wait for the network instead of spending their retries. A return reaches
	// the desktop app as the network coming back (setNetworkBack below).
	reachability.subscribeInterface(() => {
		const online = sdkNetworkOnline(reachability.getInterfaceConnected())

		setSdkNetworkOnline(online)

		if (!online) {
			desktopBridge()?.networkOffline()
		}
	})

	// Before the hooks, so a page load sends no reconnect and no native-host nudge. The page's socket waiting out a
	// backoff tries now; the desktop app hears of the network whatever the page's socket did, and of the page's first
	// reachable answer, as its own socket and saves that waited since before the page may still wait.
	reachability.setInterface(navigator.onLine, null)
	reachability.setSocketReconnect(wakeSocket)
	reachability.setNetworkBack(reason => {
		const bridge = desktopBridge()

		if (bridge) {
			log.info("reachability", `network back (${reason}); told the desktop app`)
			bridge.networkOnline()
		}
	})
	setSdkRejectionObserver(noteConnectivityRejection)

	window.addEventListener("online", () => {
		reachability.setInterface(true, null)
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
