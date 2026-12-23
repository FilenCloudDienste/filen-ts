import type { ConnectionTrust } from "./connectionTrust"
import { computeOnline } from "./connectivity"
import { REACHABILITY_PROBE } from "./constants"
import type { ProbeOutcome, ReachabilityProbe } from "./probeOutcome"

export interface ReachabilityLogger {
	info(scope: string, message: string, data?: Record<string, unknown>): void
	warn(scope: string, message: string, data?: Record<string, unknown>): void
	error(scope: string, message: string, data?: Record<string, unknown>): void
}

/** What the platform supplies. `Signal` is its abort signal type. */
export interface ReachabilityHost<Signal extends { readonly aborted: boolean }> {
	/** In the foreground (mobile) or a visible tab (web). Read once at start(). */
	isActive(): boolean
	onActiveChange(listener: (active: boolean) => void): () => void
	/** An authenticated realtime socket is up. */
	isSocketConnected(): boolean
	onSocketConnectedChange(listener: (connected: boolean) => void): () => void
	readonly trust: ConnectionTrust
	readonly logger: ReachabilityLogger
	createAbortController(): { readonly signal: Signal; abort(): void }
	/** False: no idle re-check while reachable (web: signed out). Read at each schedule. */
	wantsIdleRecheck(): boolean
	/** Called when wantsIdleRecheck() may have changed (web: sign-in), so the schedule is read again. */
	onIdleRecheckChange(listener: () => void): () => void
	/** False: no timed re-check at all while inactive (web: a hidden tab); becoming active probes. Read at each schedule. */
	recheckWhileInactive(): boolean
}

/**
 * Whether Filen is reachable, as the SDK sees it: the probe is an SDK request, so it goes through the
 * same certificate verifier as all real traffic, and a certificate the SDK rejects is its own state
 * ("unverified") instead of offline. The interface only contributes whether a network interface is up.
 *
 * Requests are kept to what nothing else answers. An authenticated socket is a live verified
 * connection, so while it is up there is no probe; a probe is asked for by evidence (a request failing
 * on the network or on the certificate, the socket dropping, the network changing, becoming active
 * without a socket) and re-checked on an interval only while the answer can change unseen: offline or
 * unverified (while inactive only where the host wants it), or online while active without a socket. Never more than one in flight, and probes
 * asked for by evidence are spaced by REACHABILITY_PROBE.minGapMs.
 *
 * Also owns the host's `trust` for the probe's own answers: marks it on "unverified", clears it on
 * "reachable" (a verified round trip), on "unreachable" and when the interface goes down (the next
 * network is unproven). The probe itself is registered by the SDK client owner (auth), so this module
 * does not pull the SDK into the boot path.
 *
 * A network change discards a probe in flight: it is aborted, its answer (about the network that is gone)
 * is dropped, and the new network is probed as soon as it ends, without the evidence spacing; probes replaced
 * again before one answers keep it. The first interface report is no change: it discards nothing.
 *
 * The socket authenticating discards a probe in flight too: the socket is the newer proof, so no probe
 * replaces it. Evidence that arrives before a discarded probe ends gets its own, spaced probe after it.
 *
 * The same evidence that the network may be back (a network interface coming up or changing, becoming
 * active, Filen answering again) asks the SDK to cut its socket's reconnect backoff short, through the
 * hook auth registers, while no authenticated socket is up. The app hears of it through its own hook
 * whatever the socket's state: the socket may come back before anything else learns the network did. The app also
 * hears of a reachable first answer after launch, since its work may have waited since before this started.
 */
/** Why the network may be back: an interface came up or changed, the app became active, Filen answered again. */
export type NetworkBackReason = "interface" | "active" | "reachable"

export type SocketReconnectReason = NetworkBackReason

export class Reachability<Signal extends { readonly aborted: boolean }> {
	private interfaceConnected: boolean | null = null
	private interfaceType: string | null = null
	private reachable: boolean | null = null
	private online = true
	private active = true
	private socketConnected = false
	private started = false
	private probe: ReachabilityProbe<Signal> | null = null
	private reconnectSocket: ((reason: SocketReconnectReason) => void) | null = null
	private networkBack: ((reason: NetworkBackReason) => void) | null = null
	private probePending = false
	private inFlight = false
	private inFlightAbort: (() => void) | null = null
	// The network changed or the socket authenticated since the probe in flight started: its answer is out of date.
	private discarded = false
	// The probe a discarded flight ends with: of the network that replaced the old one, or for evidence since the discard.
	private reprobe: "network" | "evidence" | null = null
	// The first probe of a new network skips the evidence spacing; until one answers, the next ones keep it (a flapping handover).
	private unspacedReprobeUsed = false
	private lastProbeAt: number | null = null
	private timer: ReturnType<typeof setTimeout> | null = null
	private readonly listeners = new Set<(online: boolean) => void>()
	private readonly confirmedListeners = new Set<() => void>()
	private readonly interfaceListeners = new Set<() => void>()

	private readonly host: ReachabilityHost<Signal>

	public constructor(host: ReachabilityHost<Signal>) {
		this.host = host
	}

	public isOnline(): boolean {
		return computeOnline(this.interfaceConnected, this.reachable)
	}

	/** The probe's last answer: true reachable, false unreachable or unverified, null not known yet. */
	public getReachable(): boolean | null {
		return this.reachable
	}

	/** Called with the new value on every online/offline flip. */
	public subscribe(listener: (online: boolean) => void): () => void {
		this.listeners.add(listener)

		return () => {
			this.listeners.delete(listener)
		}
	}

	/** Called whenever Filen is confirmed reachable: a probe answered or an authenticated socket came up. */
	public subscribeConfirmed(listener: () => void): () => void {
		this.confirmedListeners.add(listener)

		return () => {
			this.confirmedListeners.delete(listener)
		}
	}

	/** Whether the platform last reported a network interface up, null before the first report. */
	public getInterfaceConnected(): boolean | null {
		return this.interfaceConnected
	}

	/** The interface type as the platform last reported it (mobile: NetInfo's), null before the first report. */
	public getInterfaceType(): string | null {
		return this.interfaceType
	}

	/** Called on every interface change, an online one to another type included. */
	public subscribeInterface(listener: () => void): () => void {
		this.interfaceListeners.add(listener)

		return () => {
			this.interfaceListeners.delete(listener)
		}
	}

	public setProbe(probe: ReachabilityProbe<Signal>): void {
		this.probe = probe

		if (this.probePending) {
			this.probePending = false

			this.requestProbe()
		}
	}

	public setSocketReconnect(reconnect: (reason: SocketReconnectReason) => void): void {
		this.reconnectSocket = reconnect
	}

	/**
	 * Called on each sign the network may be back, transitions only, whether or not the socket is up; also on a
	 * reachable first answer after launch, as the app may hold work that waited since before it.
	 */
	public setNetworkBack(networkBack: (reason: NetworkBackReason) => void): void {
		this.networkBack = networkBack
	}

	/** Subscribes to the active state, the socket and the certificate state. Idempotent. */
	public start(): void {
		if (this.started) {
			return
		}

		this.started = true
		this.active = this.host.isActive()
		this.socketConnected = this.host.isSocketConnected()

		this.host.onActiveChange(active => {
			if (active === this.active) {
				return
			}

			this.active = active

			if (active) {
				this.networkMayBeBack("active")

				// A socket that survived inactivity (a web tab) is still the proof; nothing to ask.
				if (!this.host.isSocketConnected()) {
					this.requestProbe()
				}

				return
			}

			this.schedule()
		})

		// Only the reachable answer's re-check depends on it.
		this.host.onIdleRecheckChange(() => {
			if (this.reachable === true) {
				this.schedule()
			}
		})

		this.host.onSocketConnectedChange(connected => {
			if (connected === this.socketConnected) {
				return
			}

			this.socketConnected = connected

			if (connected) {
				// An authenticated socket is a verified round trip to Filen, newer than whatever a probe in flight finds.
				this.discardInFlight(null)
				this.unspacedReprobeUsed = false
				this.apply("reachable")
				this.schedule()

				return
			}

			// Torn down while inactive is not news about the network.
			if (this.active) {
				this.requestProbe()
			}
		})

		// A certificate failure seen by real traffic while believed reachable: find out whether the
		// network now in use serves one for every request. The probe's own mark comes with reachable
		// already false, so it never asks for another.
		this.host.trust.subscribe(() => {
			if (this.host.trust.isUnverified() && this.reachable !== false) {
				this.requestProbe()
			}
		})

		if (this.active) {
			this.requestProbe()
		}
	}

	/** The platform's interface state. A change of network asks for a probe; no interface sends none. */
	public setInterface(isConnected: boolean | null, type: string | null): void {
		if (isConnected === this.interfaceConnected && type === this.interfaceType) {
			return
		}

		// The first report only says what the network in use is, so a probe in flight (the launch probe) already asks it.
		const changed = this.interfaceConnected !== null

		this.interfaceConnected = isConnected
		this.interfaceType = type

		for (const listener of this.interfaceListeners) {
			listener()
		}

		if (changed) {
			// The probe in flight asks the network that is gone; its end probes the new one (if any).
			this.discardInFlight(isConnected === false ? null : "network")
		}

		if (isConnected === false) {
			this.cancelTimer()
			this.host.trust.clear()
			this.emit()

			return
		}

		this.emit()

		if (isConnected === true) {
			this.networkMayBeBack("interface")
		}

		this.requestProbe()
	}

	/** Asks for a probe as soon as the spacing allows. One already in flight answers it, unless it was discarded. */
	public requestProbe(): void {
		if (this.interfaceConnected === false) {
			return
		}

		if (this.inFlight) {
			if (this.discarded) {
				this.reprobe ??= "evidence"
			}

			return
		}

		if (!this.probe) {
			this.probePending = true

			return
		}

		const wait = this.lastProbeAt === null ? 0 : this.lastProbeAt + REACHABILITY_PROBE.minGapMs - Date.now()

		// A probe due inside the gap is due at its end: the periodic intervals are all longer than it.
		if (wait > 0) {
			this.setTimer(wait)

			return
		}

		this.run(this.probe)
	}

	private discardInFlight(reprobe: "network" | null): void {
		if (!this.inFlight) {
			return
		}

		this.discarded = true
		this.reprobe = reprobe
		this.inFlightAbort?.()
	}

	private run(probe: ReachabilityProbe<Signal>): void {
		this.cancelTimer()

		this.inFlight = true
		this.discarded = false
		this.lastProbeAt = Date.now()

		const controller = this.host.createAbortController()
		const timeout = setTimeout(() => {
			controller.abort()
		}, REACHABILITY_PROBE.timeoutMs)

		this.inFlightAbort = () => {
			controller.abort()
		}

		probe(controller.signal)
			.catch((e: unknown): ProbeOutcome => {
				this.host.logger.warn("reachability", "probe threw", { error: e })

				return "inconclusive"
			})
			.then(outcome => {
				clearTimeout(timeout)

				this.inFlight = false
				this.inFlightAbort = null

				if (this.discarded) {
					const reprobe = this.reprobe

					this.reprobe = null

					if (reprobe === null) {
						this.schedule()

						return
					}

					// The new network is fresh evidence and the dropped probe answered nothing: no spacing, once.
					if (reprobe === "network" && !this.unspacedReprobeUsed) {
						this.unspacedReprobeUsed = true
						this.lastProbeAt = null
					}

					this.requestProbe()

					return
				}

				this.unspacedReprobeUsed = false

				// A probe cut off by the timeout got no answer in time, whatever it reported for the abort.
				this.apply(controller.signal.aborted && outcome === "inconclusive" ? "unreachable" : outcome)
				this.schedule()
			})
			.catch((e: unknown) => {
				this.host.logger.error("reachability", "applying the probe outcome failed", { error: e })
			})
	}

	private apply(outcome: ProbeOutcome): void {
		// The interface went down while the probe ran: its answer is about a network that is gone.
		if (outcome === "inconclusive" || this.interfaceConnected === false) {
			return
		}

		const prevReachable = this.reachable

		if (outcome === "unverified") {
			// reachable first, so the trust listener sees it and asks for no second probe.
			this.reachable = false
			this.host.trust.markUnverified()
		} else {
			this.reachable = outcome === "reachable"
			this.host.trust.clear()
		}

		if (this.reachable !== prevReachable) {
			this.host.logger.info("reachability", "changed", { outcome })

			// Back from unreachable or unverified. The first answer after launch is no return for the socket, which
			// connects anyway, but the app is told: what it holds may have waited for the network since before launch.
			if (this.reachable && prevReachable === false) {
				this.networkMayBeBack("reachable")
			} else if (this.reachable && prevReachable === null) {
				this.tellNetworkBack("reachable")
			}
		}

		this.emit()

		if (outcome === "reachable") {
			for (const listener of this.confirmedListeners) {
				listener()
			}
		}
	}

	// A connected socket has nothing to cut short; otherwise the SDK ignores the call while it has no socket
	// (signed out, or inactive with the socket closed) and coalesces a burst into one attempt. Becoming active
	// with no interface is no sign for the app.
	private networkMayBeBack(reason: NetworkBackReason): void {
		this.tellNetworkBack(reason)

		if (this.reconnectSocket && !this.host.isSocketConnected()) {
			this.reconnectSocket(reason)
		}
	}

	private tellNetworkBack(reason: NetworkBackReason): void {
		if (this.networkBack && this.interfaceConnected !== false) {
			this.networkBack(reason)
		}
	}

	// The periodic re-check, only while the answer can change unseen.
	private schedule(): void {
		if (this.inFlight || this.interfaceConnected === false) {
			return
		}

		if (!this.active && !this.host.recheckWhileInactive()) {
			this.cancelTimer()

			return
		}

		if (this.reachable === true && (!this.active || this.host.isSocketConnected() || !this.host.wantsIdleRecheck())) {
			this.cancelTimer()

			return
		}

		this.setTimer(this.reachable === true ? REACHABILITY_PROBE.reachableIntervalMs : REACHABILITY_PROBE.unreachableIntervalMs)
	}

	private setTimer(delayMs: number): void {
		this.cancelTimer()

		this.timer = setTimeout(() => {
			this.timer = null

			if (this.probe && !this.inFlight && this.interfaceConnected !== false) {
				this.run(this.probe)
			}
		}, delayMs)
	}

	private cancelTimer(): void {
		if (this.timer !== null) {
			clearTimeout(this.timer)

			this.timer = null
		}
	}

	private emit(): void {
		const online = this.isOnline()

		if (online === this.online) {
			return
		}

		this.online = online

		for (const listener of this.listeners) {
			listener(online)
		}
	}
}
