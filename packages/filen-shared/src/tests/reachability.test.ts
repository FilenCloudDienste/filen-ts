import { vi, describe, it, expect, beforeEach, afterEach } from "vitest"
import { ConnectionTrust, REACHABILITY_PROBE, Reachability, type ProbeOutcome, type ReachabilityHost } from "@filen/shared/reachability"

interface HostOptions {
	active?: boolean
	idle?: boolean
	recheckWhileInactive?: boolean
}

function fakeHost(options: HostOptions = {}) {
	const activeListeners = new Set<(active: boolean) => void>()
	const socketListeners = new Set<(connected: boolean) => void>()
	const idleListeners = new Set<() => void>()
	let active = options.active ?? true
	let socket = false
	let idle = options.idle ?? true
	const host: ReachabilityHost<AbortSignal> = {
		isActive: () => active,
		onActiveChange: l => {
			activeListeners.add(l)

			return () => {
				activeListeners.delete(l)
			}
		},
		isSocketConnected: () => socket,
		onSocketConnectedChange: l => {
			socketListeners.add(l)

			return () => {
				socketListeners.delete(l)
			}
		},
		trust: new ConnectionTrust(),
		logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
		createAbortController: () => new AbortController(),
		wantsIdleRecheck: () => idle,
		onIdleRecheckChange: l => {
			idleListeners.add(l)

			return () => {
				idleListeners.delete(l)
			}
		},
		recheckWhileInactive: () => options.recheckWhileInactive ?? true
	}

	return {
		host,
		setActive(next: boolean) {
			active = next

			for (const l of activeListeners) {
				l(next)
			}
		},
		setSocket(next: boolean) {
			socket = next

			for (const l of socketListeners) {
				l(next)
			}
		},
		setIdle(next: boolean) {
			idle = next

			for (const l of idleListeners) {
				l()
			}
		}
	}
}

function setup(options: HostOptions = {}) {
	const fake = fakeHost(options)
	const reachability = new Reachability(fake.host)
	const flips: boolean[] = []
	const outcomes: ProbeOutcome[] = []
	const probe = vi.fn(async (_signal: AbortSignal): Promise<ProbeOutcome> => outcomes.shift() ?? "reachable")

	reachability.subscribe(online => flips.push(online))

	return { ...fake, reachability, connectionTrust: fake.host.trust, flips, outcomes, probe }
}

async function settle(): Promise<void> {
	await vi.advanceTimersByTimeAsync(0)
}

beforeEach(() => {
	vi.useFakeTimers()
})

afterEach(() => {
	vi.useRealTimers()
})

describe("reachability: startup", () => {
	it("holds the foreground probe until one is registered, then sends exactly one", async () => {
		const { reachability, probe } = setup()

		reachability.start()
		await settle()

		reachability.setProbe(probe)
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)
		expect(reachability.isOnline()).toBe(true)
		expect(reachability.getReachable()).toBe(true)
	})

	it("reads as online while nothing is known (no interface event, no probe settled)", async () => {
		const { reachability } = setup()

		expect(reachability.getReachable()).toBeNull()
		expect(reachability.isOnline()).toBe(true)
	})

	it("sends nothing at start in the background (a headless launch); the foreground does", async () => {
		const { reachability, probe, setActive } = setup({ active: false })

		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(probe).not.toHaveBeenCalled()

		setActive(true)
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)
	})
})

describe("reachability: probe outcomes", () => {
	it("goes offline on no answer and retries on the short interval until Filen answers", async () => {
		const { reachability, probe, outcomes, flips, connectionTrust } = setup()

		outcomes.push("unreachable", "unreachable", "reachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(reachability.isOnline()).toBe(false)
		expect(connectionTrust.isUnverified()).toBe(false)
		expect(flips).toEqual([false])

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(2)
		expect(flips).toEqual([false])

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(3)
		expect(flips).toEqual([false, true])
	})

	it("a rejected certificate pauses the app as offline but keeps the unverified state, which the indicator shows", async () => {
		const { reachability, probe, outcomes, connectionTrust } = setup()

		outcomes.push("unverified")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(reachability.isOnline()).toBe(false)
		expect(connectionTrust.isUnverified()).toBe(true)
		// The probe's own mark does not ask for a second probe.
		expect(probe).toHaveBeenCalledTimes(1)
	})

	it("clears the unverified state once Filen answers over a verified connection", async () => {
		const { reachability, probe, outcomes, connectionTrust, flips } = setup()

		outcomes.push("unverified", "reachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(connectionTrust.isUnverified()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(connectionTrust.isUnverified()).toBe(false)
		expect(flips).toEqual([false, true])
	})

	it("clears the unverified state when the probe then gets no answer (the indicator says offline)", async () => {
		const { reachability, probe, outcomes, connectionTrust } = setup()

		outcomes.push("unverified", "unreachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(connectionTrust.isUnverified()).toBe(false)
		expect(reachability.isOnline()).toBe(false)
	})

	it("leaves the state alone on an inconclusive probe and tries again", async () => {
		const { reachability, probe, outcomes, flips } = setup()

		outcomes.push("unreachable", "inconclusive")
		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(2)
		expect(reachability.getReachable()).toBe(false)
		expect(flips).toEqual([false])
	})

	it("counts a probe the timeout cut off as unreachable", async () => {
		const { reachability } = setup()
		const probe = vi.fn(
			(signal: AbortSignal) =>
				new Promise<ProbeOutcome>(resolve => {
					signal.addEventListener("abort", () => resolve("inconclusive"))
				})
		)

		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(reachability.getReachable()).toBeNull()

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)

		expect(reachability.getReachable()).toBe(false)
		expect(reachability.isOnline()).toBe(false)
	})

	it("a probe that throws is inconclusive", async () => {
		const { reachability } = setup()

		reachability.setProbe(vi.fn(async () => Promise.reject(new Error("boom"))))
		reachability.start()
		await settle()

		expect(reachability.getReachable()).toBeNull()
		expect(reachability.isOnline()).toBe(true)
	})
})

describe("reachability: request volume", () => {
	it("re-checks on the long interval while online in the foreground without a socket", async () => {
		const { reachability, probe } = setup()

		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs - 1)

		expect(probe).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(1)

		expect(probe).toHaveBeenCalledTimes(2)
	})

	it("sends nothing while the socket is connected; the socket is the proof", async () => {
		const { reachability, probe, outcomes, setSocket } = setup()

		outcomes.push("unreachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(reachability.isOnline()).toBe(false)

		setSocket(true)

		expect(reachability.isOnline()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(1)
	})

	it("probes when the socket drops in the foreground, not when it is torn down for the background", async () => {
		const { reachability, probe, setActive, setSocket } = setup()

		reachability.setProbe(probe)
		reachability.start()
		await settle()
		setSocket(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		setSocket(false)
		await settle()

		expect(probe).toHaveBeenCalledTimes(2)

		setSocket(true)
		setActive(false)
		setSocket(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(2)
	})

	it("sends nothing in the background while reachable, and probes again on the foreground", async () => {
		const { reachability, probe, setActive } = setup()

		reachability.setProbe(probe)
		reachability.start()
		await settle()

		setActive(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(1)

		setActive(true)
		await settle()

		expect(probe).toHaveBeenCalledTimes(2)
	})

	it("keeps one probe in flight and spaces probes asked for by evidence", async () => {
		const { reachability } = setup()
		const pending: { resolve?: (outcome: ProbeOutcome) => void } = {}
		const probe = vi.fn(
			() =>
				new Promise<ProbeOutcome>(resolve => {
					pending.resolve = resolve
				})
		)

		reachability.setProbe(probe)
		reachability.start()
		reachability.requestProbe()
		reachability.requestProbe()

		expect(probe).toHaveBeenCalledTimes(1)

		pending.resolve?.("reachable")
		await settle()

		reachability.requestProbe()

		expect(probe).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(probe).toHaveBeenCalledTimes(2)
	})
})

describe("reachability: network interface", () => {
	it("reports the interface state as last set, null before the first report", () => {
		const { reachability } = setup()

		expect(reachability.getInterfaceConnected()).toBeNull()

		reachability.setInterface(false, null)

		expect(reachability.getInterfaceConnected()).toBe(false)

		reachability.setInterface(true, null)

		expect(reachability.getInterfaceConnected()).toBe(true)
	})

	it("goes offline with no interface without a request, clears the certificate state, and probes when it returns", async () => {
		const { reachability, probe, connectionTrust, flips } = setup()

		reachability.setProbe(probe)
		reachability.setInterface(true, "wifi")
		reachability.start()
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)

		connectionTrust.markUnverified()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		probe.mockClear()

		reachability.setInterface(false, "none")

		expect(reachability.isOnline()).toBe(false)
		expect(connectionTrust.isUnverified()).toBe(false)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).not.toHaveBeenCalled()

		reachability.setInterface(true, "cellular")
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)
		expect(flips).toEqual([false, true])
	})

	it("reports the interface type and notifies on a type change that is no online flip", () => {
		const { reachability, flips } = setup()
		const listener = vi.fn()
		const unsubscribe = reachability.subscribeInterface(listener)

		expect(reachability.getInterfaceType()).toBe(null)

		reachability.setInterface(true, "wifi")
		reachability.setInterface(true, "wifi")

		expect(listener).toHaveBeenCalledTimes(1)

		reachability.setInterface(true, "cellular")

		expect(reachability.getInterfaceType()).toBe("cellular")
		expect(listener).toHaveBeenCalledTimes(2)
		expect(flips).toEqual([])

		unsubscribe()
		reachability.setInterface(true, "wifi")

		expect(listener).toHaveBeenCalledTimes(2)
	})

	it("ignores repeated interface events that change nothing", async () => {
		const { reachability, probe } = setup()

		reachability.setProbe(probe)
		reachability.setInterface(true, "wifi")
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		reachability.setInterface(true, "wifi")
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)
	})

	it("drops a probe answer that arrives after the interface went down", async () => {
		const { reachability } = setup()
		const pending: { resolve?: (outcome: ProbeOutcome) => void } = {}
		const probe = vi.fn(
			() =>
				new Promise<ProbeOutcome>(resolve => {
					pending.resolve = resolve
				})
		)

		reachability.setProbe(probe)
		reachability.setInterface(true, "wifi")
		reachability.setInterface(false, "none")
		pending.resolve?.("unverified")
		await settle()

		expect(reachability.getReachable()).toBeNull()
	})
})

describe("reachability: evidence from real traffic", () => {
	it("a certificate failure seen by a request while reachable asks for a confirming probe", async () => {
		const { reachability, probe, outcomes, connectionTrust } = setup()

		outcomes.push("reachable", "unverified")
		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		connectionTrust.markUnverified()
		await settle()

		expect(probe).toHaveBeenCalledTimes(2)
		expect(reachability.isOnline()).toBe(false)
		expect(connectionTrust.isUnverified()).toBe(true)
	})

	it("an authenticated socket proves reachability and clears the certificate state", async () => {
		const { reachability, probe, outcomes, connectionTrust, setSocket } = setup()

		outcomes.push("unverified")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		setSocket(true)

		expect(reachability.isOnline()).toBe(true)
		expect(connectionTrust.isUnverified()).toBe(false)
	})
})

describe("reachability: socket reconnect", () => {
	it("asks for a reconnect when an interface comes up or changes, never when it goes down", async () => {
		const { reachability, probe } = setup()
		const reconnect = vi.fn()

		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)

		reachability.setInterface(true, "wifi")
		reachability.setInterface(true, "wifi")
		expect(reconnect).toHaveBeenCalledTimes(1)

		reachability.setInterface(false, "none")
		expect(reconnect).toHaveBeenCalledTimes(1)

		reachability.setInterface(true, "cellular")
		expect(reconnect).toHaveBeenCalledTimes(2)
		expect(reconnect).toHaveBeenLastCalledWith("interface")
	})

	it("asks on every return to the foreground", async () => {
		const { reachability, probe, setActive } = setup()
		const reconnect = vi.fn()

		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.start()
		await settle()
		reconnect.mockClear()

		setActive(false)
		expect(reconnect).not.toHaveBeenCalled()

		setActive(true)
		setActive(false)
		setActive(true)
		expect(reconnect).toHaveBeenCalledTimes(2)
		expect(reconnect).toHaveBeenLastCalledWith("active")
	})

	it("asks when Filen answers again after the probe found it unreachable", async () => {
		const { reachability, probe, outcomes } = setup()
		const reconnect = vi.fn()

		outcomes.push("unreachable", "reachable")
		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.start()
		await settle()
		expect(reconnect).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)
		expect(reachability.getReachable()).toBe(true)
		expect(reconnect).toHaveBeenCalledTimes(1)
		expect(reconnect).toHaveBeenLastCalledWith("reachable")
	})

	it("asks nothing while the socket is connected", async () => {
		const { reachability, probe, setActive, setSocket } = setup()
		const reconnect = vi.fn()

		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.start()
		await settle()
		setSocket(true)
		reconnect.mockClear()

		reachability.setInterface(true, "wifi")
		setActive(false)
		setActive(true)
		expect(reconnect).not.toHaveBeenCalled()
	})

	it("asks nothing before a reconnect is registered (auth not loaded)", async () => {
		const { reachability } = setup()

		expect(() => reachability.setInterface(true, "wifi")).not.toThrow()
	})
})

describe("reachability: network back", () => {
	it("tells the app when the socket coming up ends an unreachable answer, without asking the connected socket", async () => {
		const { reachability, probe, outcomes, setSocket } = setup()
		const reconnect = vi.fn()
		const networkBack = vi.fn()

		outcomes.push("unreachable")
		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.setNetworkBack(networkBack)
		reachability.start()
		await settle()
		expect(reachability.getReachable()).toBe(false)
		expect(networkBack).not.toHaveBeenCalled()

		setSocket(true)
		expect(reachability.getReachable()).toBe(true)
		expect(networkBack).toHaveBeenCalledTimes(1)
		expect(networkBack).toHaveBeenLastCalledWith("reachable")
		expect(reconnect).not.toHaveBeenCalled()
	})

	it("tells the app on a reachable first answer after launch, without asking the socket, and nothing on re-checks that stay reachable", async () => {
		const { reachability, probe } = setup()
		const reconnect = vi.fn()
		const networkBack = vi.fn()

		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.setNetworkBack(networkBack)
		reachability.start()
		await settle()
		expect(networkBack).toHaveBeenCalledTimes(1)
		expect(networkBack).toHaveBeenLastCalledWith("reachable")

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 5)

		expect(probe.mock.calls.length).toBeGreaterThan(1)
		expect(networkBack).toHaveBeenCalledTimes(1)
		expect(reconnect).not.toHaveBeenCalled()
	})

	it("tells the app when the socket is the first answer after launch", () => {
		const { reachability, setSocket } = setup()
		const reconnect = vi.fn()
		const networkBack = vi.fn()

		reachability.setSocketReconnect(reconnect)
		reachability.setNetworkBack(networkBack)
		reachability.start()
		setSocket(true)

		expect(networkBack).toHaveBeenCalledTimes(1)
		expect(networkBack).toHaveBeenLastCalledWith("reachable")
		expect(reconnect).not.toHaveBeenCalled()
	})

	it("tells nothing on an unreachable first answer after launch", async () => {
		const { reachability, probe, outcomes } = setup()
		const networkBack = vi.fn()

		outcomes.push("unreachable")
		reachability.setProbe(probe)
		reachability.setNetworkBack(networkBack)
		reachability.start()
		await settle()

		expect(reachability.getReachable()).toBe(false)
		expect(networkBack).not.toHaveBeenCalled()
	})

	it("tells on an interface coming up or changing and on becoming active with an interface up, with the socket connected", async () => {
		const { reachability, probe, setActive, setSocket } = setup()
		const networkBack = vi.fn()

		reachability.setProbe(probe)
		reachability.setNetworkBack(networkBack)
		reachability.start()
		await settle()
		setSocket(true)
		// The first answer after launch.
		expect(networkBack).toHaveBeenCalledTimes(1)
		networkBack.mockClear()

		reachability.setInterface(true, "wifi")
		reachability.setInterface(true, "wifi")
		expect(networkBack).toHaveBeenCalledTimes(1)
		expect(networkBack).toHaveBeenLastCalledWith("interface")

		reachability.setInterface(false, "none")
		setActive(false)
		setActive(true)
		expect(networkBack).toHaveBeenCalledTimes(1)

		reachability.setInterface(true, "cellular")
		expect(networkBack).toHaveBeenCalledTimes(2)

		setActive(false)
		expect(networkBack).toHaveBeenCalledTimes(2)
		setActive(true)
		expect(networkBack).toHaveBeenCalledTimes(3)
		expect(networkBack).toHaveBeenLastCalledWith("active")
	})
})

describe("reachability: host", () => {
	it("ignores host notifications that repeat the current active or socket state", async () => {
		const { reachability, probe, setActive, setSocket } = setup()

		reachability.setProbe(probe)
		reachability.start()
		await settle()

		setActive(true)
		setActive(true)
		setSocket(false)
		setSocket(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(probe).toHaveBeenCalledTimes(1)
	})

	it("sets no idle re-check while the host wants none, yet re-checks every 15 s while offline and probes on evidence", async () => {
		const { reachability, probe, outcomes } = setup({ idle: false })

		outcomes.push("reachable", "unreachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(1)

		reachability.requestProbe()
		await settle()

		expect(probe).toHaveBeenCalledTimes(2)
		expect(reachability.isOnline()).toBe(false)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(3)
	})

	it("reads the idle re-check again when the host says it changed (a sign-in after a reachable answer)", async () => {
		const { reachability, probe, setIdle } = setup({ idle: false })

		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 2)

		expect(probe).toHaveBeenCalledTimes(1)

		setIdle(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(2)

		setIdle(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(2)
	})

	it("an idle re-check change before any answer sets no timer", async () => {
		const { reachability, probe, setIdle } = setup({ active: false, idle: false })

		reachability.setProbe(probe)
		reachability.start()
		setIdle(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).not.toHaveBeenCalled()
	})

	it("without inactive re-checks, an inactive host sets no timer while offline; becoming active probes", async () => {
		const { reachability, probe, outcomes, setActive } = setup({ recheckWhileInactive: false })

		outcomes.push("unreachable", "unreachable", "unreachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(reachability.isOnline()).toBe(false)

		setActive(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(1)

		setActive(true)
		await settle()

		expect(probe).toHaveBeenCalledTimes(2)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(3)
	})

	it("with inactive re-checks (mobile), an inactive host keeps re-checking every 15 s while offline", async () => {
		const { reachability, probe, outcomes, setActive } = setup()

		outcomes.push("unreachable", "unreachable", "unreachable")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		setActive(false)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs * 2)

		expect(probe).toHaveBeenCalledTimes(3)
	})

	it("becoming active with the socket connected asks for a reconnect check but sends no probe", async () => {
		const { reachability, probe, setActive, setSocket } = setup()
		const reconnect = vi.fn()

		reachability.setProbe(probe)
		reachability.setSocketReconnect(reconnect)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		setSocket(true)
		setActive(false)
		setActive(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(probe).toHaveBeenCalledTimes(1)
		expect(reconnect).not.toHaveBeenCalled()
	})
})

// A probe that answers only when told to, or "inconclusive" once its signal aborts.
function heldProbe() {
	const flights: { signal: AbortSignal; resolve: (outcome: ProbeOutcome) => void }[] = []
	const probe = vi.fn(
		(signal: AbortSignal) =>
			new Promise<ProbeOutcome>(resolve => {
				flights.push({ signal, resolve })
				signal.addEventListener("abort", () => resolve("inconclusive"))
			})
	)

	return { probe, flights }
}

describe("reachability: interface change during a probe", () => {
	async function onlineWithProbeInFlight(reachability: Reachability<AbortSignal>, held: ReturnType<typeof heldProbe>) {
		reachability.setInterface(true, "wifi")
		reachability.setProbe(held.probe)
		reachability.start()
		await settle()
		held.flights[0]?.resolve("reachable")
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		reachability.requestProbe()

		expect(held.probe).toHaveBeenCalledTimes(2)
	}

	it("aborts the probe on the old network, ignores its answer and probes the new network at once", async () => {
		const { reachability, flips } = setup()
		const held = heldProbe()

		await onlineWithProbeInFlight(reachability, held)

		reachability.setInterface(true, "cellular")

		expect(held.flights[1]?.signal.aborted).toBe(true)

		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)
		expect(reachability.isOnline()).toBe(true)

		held.flights[2]?.resolve("reachable")
		await settle()

		expect(reachability.isOnline()).toBe(true)
		expect(flips).toEqual([])
	})

	it("ignores a late unreachable answer from the old network", async () => {
		const { reachability } = setup()
		const flights: ((outcome: ProbeOutcome) => void)[] = []
		const probe = vi.fn(
			(_signal: AbortSignal) =>
				new Promise<ProbeOutcome>(resolve => {
					flights.push(resolve)
				})
		)

		reachability.setInterface(true, "wifi")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		reachability.setInterface(true, "cellular")
		flights[0]?.("unreachable")
		await settle()

		expect(reachability.getReachable()).toBeNull()
		expect(probe).toHaveBeenCalledTimes(2)

		flights[1]?.("reachable")
		await settle()

		expect(reachability.getReachable()).toBe(true)
	})

	it("the web pattern (offline then online with no type) during a probe probes again at once", async () => {
		const { reachability, flips } = setup()
		const held = heldProbe()

		await onlineWithProbeInFlight(reachability, held)

		reachability.setInterface(false, null)
		reachability.setInterface(true, null)

		expect(held.flights[1]?.signal.aborted).toBe(true)

		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)

		held.flights[2]?.resolve("reachable")
		await settle()

		expect(reachability.isOnline()).toBe(true)
		expect(flips).toEqual([false, true])
	})

	it("the interface going down during a probe drops its answer and probes nothing until it returns", async () => {
		const { reachability } = setup()
		const held = heldProbe()

		await onlineWithProbeInFlight(reachability, held)

		reachability.setInterface(false, null)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs * 4)

		expect(held.probe).toHaveBeenCalledTimes(2)
		expect(reachability.getReachable()).toBe(true)
	})

	it("a timeout with no interface change still reads unreachable", async () => {
		const { reachability } = setup()
		const held = heldProbe()

		await onlineWithProbeInFlight(reachability, held)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)

		expect(reachability.getReachable()).toBe(false)
		expect(reachability.isOnline()).toBe(false)
		expect(held.probe).toHaveBeenCalledTimes(2)
	})

	it("the first interface report during the launch probe keeps it and sends no second probe", async () => {
		const { reachability } = setup()
		const held = heldProbe()

		reachability.setProbe(held.probe)
		reachability.start()
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(1)

		reachability.setInterface(true, "wifi")

		expect(held.flights[0]?.signal.aborted).toBe(false)

		held.flights[0]?.resolve("reachable")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(1)
		expect(reachability.getReachable()).toBe(true)
	})

	it("a first report of no interface during the launch probe still drops its answer", async () => {
		const { reachability } = setup()
		const held = heldProbe()

		reachability.setProbe(held.probe)
		reachability.start()
		await settle()

		reachability.setInterface(false, "none")
		held.flights[0]?.resolve("reachable")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(1)
		expect(reachability.getReachable()).toBeNull()
		expect(reachability.isOnline()).toBe(false)
	})

	it("a flapping handover probes the first new network at once, then spaces the probes that replace it", async () => {
		const { reachability } = setup()
		const held = heldProbe()

		await onlineWithProbeInFlight(reachability, held)

		reachability.setInterface(true, "cellular")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)

		reachability.setInterface(true, "wifi")
		await settle()

		expect(held.flights[2]?.signal.aborted).toBe(true)
		expect(held.probe).toHaveBeenCalledTimes(3)

		reachability.setInterface(true, "cellular")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(held.probe).toHaveBeenCalledTimes(4)

		// A stale answer still never wins: the old network's late answer is dropped.
		reachability.setInterface(true, "wifi")
		held.flights[3]?.resolve("unreachable")
		await settle()

		expect(reachability.getReachable()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(held.probe).toHaveBeenCalledTimes(5)

		held.flights[4]?.resolve("reachable")
		await settle()

		// An answered probe ends the flapping: the next replaced probe is sent at once again.
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		reachability.requestProbe()

		expect(held.probe).toHaveBeenCalledTimes(6)

		reachability.setInterface(true, "cellular")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(7)
	})

	it("a change with no probe in flight probes as before (spaced)", async () => {
		const { reachability, probe } = setup()

		reachability.setInterface(true, "wifi")
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)

		reachability.setInterface(true, "cellular")
		await settle()

		expect(probe).toHaveBeenCalledTimes(1)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(probe).toHaveBeenCalledTimes(2)
	})
})

describe("reachability: socket connecting during a probe", () => {
	// Reachable with the socket up, then dropped: the drop's probe is in flight.
	async function droppedWithProbeInFlight(options: HostOptions = {}) {
		const context = setup(options)
		const held = heldProbe()

		context.reachability.setInterface(true, "wifi")
		context.reachability.setProbe(held.probe)
		context.reachability.start()
		await settle()
		held.flights[0]?.resolve("reachable")
		await settle()
		context.setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		context.setSocket(false)

		expect(held.probe).toHaveBeenCalledTimes(2)

		return { ...context, held }
	}

	it("aborts the probe, stays online and sends no other", async () => {
		const { reachability, flips, setSocket, held } = await droppedWithProbeInFlight()

		await vi.advanceTimersByTimeAsync(1_000)
		setSocket(true)

		expect(held.flights[1]?.signal.aborted).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs + REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(reachability.isOnline()).toBe(true)
		expect(flips).toEqual([])
		expect(held.probe).toHaveBeenCalledTimes(2)
	})

	it.each(["unreachable", "unverified"] as const)("ignores a late %s answer of a probe that does not heed the abort", async outcome => {
		const { reachability, connectionTrust, flips, setSocket } = setup()
		const flights: ((outcome: ProbeOutcome) => void)[] = []

		reachability.setProbe(
			() =>
				new Promise<ProbeOutcome>(resolve => {
					flights.push(resolve)
				})
		)
		reachability.start()
		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)
		flights[0]?.(outcome)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(reachability.isOnline()).toBe(true)
		expect(connectionTrust.isUnverified()).toBe(false)
		expect(flips).toEqual([])
		expect(flights).toHaveLength(1)
	})

	it("ignores the probe sent on becoming active once the socket is up", async () => {
		const { reachability, flips, setActive, setSocket } = setup({ active: false })
		const held = heldProbe()

		reachability.setProbe(held.probe)
		reachability.start()
		setActive(true)

		expect(held.probe).toHaveBeenCalledTimes(1)

		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.timeoutMs)

		expect(reachability.isOnline()).toBe(true)
		expect(flips).toEqual([])
		expect(held.probe).toHaveBeenCalledTimes(1)
	})

	it("a second drop before the discarded probe ends gets exactly one new probe, spaced", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		setSocket(false)
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(2)
		expect(reachability.isOnline()).toBe(true)

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(held.probe).toHaveBeenCalledTimes(3)

		held.flights[2]?.resolve("unreachable")
		await settle()

		expect(reachability.isOnline()).toBe(false)
		expect(held.probe).toHaveBeenCalledTimes(3)
	})

	it("a socket that came back again before the discarded probe ends needs no new probe", async () => {
		const { setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		setSocket(false)
		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(held.probe).toHaveBeenCalledTimes(2)
	})

	it("a certificate failure before the discarded probe ends gets its own probe", async () => {
		const { reachability, connectionTrust, setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		connectionTrust.markUnverified()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(held.probe).toHaveBeenCalledTimes(3)

		held.flights[2]?.resolve("reachable")
		await settle()

		expect(connectionTrust.isUnverified()).toBe(false)
		expect(reachability.isOnline()).toBe(true)
	})

	it("a failed request before the discarded probe ends gets its own probe, whose answer counts", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		reachability.requestProbe()
		reachability.requestProbe()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)

		expect(held.probe).toHaveBeenCalledTimes(3)

		held.flights[2]?.resolve("unreachable")
		await settle()

		expect(reachability.isOnline()).toBe(false)
	})

	it("an interface change before the discarded probe ends probes the new network at once", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		reachability.setInterface(true, "cellular")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)
	})

	it("proves the new network too: the probe an interface change wanted is not sent", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		reachability.setInterface(true, "cellular")
		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.reachableIntervalMs * 10)

		expect(held.probe).toHaveBeenCalledTimes(2)
		expect(reachability.isOnline()).toBe(true)
	})

	it("ends a flapping handover like an answered probe does", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		reachability.setInterface(true, "cellular")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(3)

		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		reachability.requestProbe()

		expect(held.probe).toHaveBeenCalledTimes(4)

		reachability.setInterface(true, "wifi")
		await settle()

		expect(held.probe).toHaveBeenCalledTimes(5)
	})

	it("a probe asked for by an interface change while the socket reads connected still counts", async () => {
		const { reachability, setSocket, held } = await droppedWithProbeInFlight()

		setSocket(true)
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.minGapMs)
		reachability.setInterface(true, "cellular")

		expect(held.probe).toHaveBeenCalledTimes(3)

		held.flights[2]?.resolve("unreachable")
		await settle()

		expect(reachability.isOnline()).toBe(false)
	})
})

describe("reachability: confirmed reachable", () => {
	it("fires on a probe's reachable answer and on a socket connect, never on other answers", async () => {
		const { reachability, probe, outcomes, setSocket } = setup()
		const confirmed = vi.fn()

		reachability.subscribeConfirmed(confirmed)
		outcomes.push("unreachable", "unverified", "inconclusive")
		reachability.setProbe(probe)
		reachability.start()
		await settle()
		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs * 2)

		expect(probe).toHaveBeenCalledTimes(3)
		expect(confirmed).not.toHaveBeenCalled()

		await vi.advanceTimersByTimeAsync(REACHABILITY_PROBE.unreachableIntervalMs)

		expect(probe).toHaveBeenCalledTimes(4)
		expect(confirmed).toHaveBeenCalledTimes(1)

		setSocket(true)

		expect(confirmed).toHaveBeenCalledTimes(2)
	})

	it("stops after unsubscribing", async () => {
		const { reachability, probe } = setup()
		const confirmed = vi.fn()

		reachability.subscribeConfirmed(confirmed)()
		reachability.setProbe(probe)
		reachability.start()
		await settle()

		expect(confirmed).not.toHaveBeenCalled()
	})
})
