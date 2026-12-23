import { classifyProbeErrorKind, type ProbeOutcome } from "@filen/shared/reachability"
import { sdkApi } from "@/lib/sdk/client"
import { asErrorDTO } from "@/lib/sdk/errors"

// What a rejected health call says about the network.
export function classifyProbeError(error: unknown): ProbeOutcome {
	const dto = asErrorDTO(error)

	return classifyProbeErrorKind({ hasSdkError: dto.species === "sdk", kind: dto.kind })
}

// Neither wasm nor Comlink can cancel a health call, so one a probe gave up on keeps running.
// `current` is the call the live probe waits on; the next probe reuses it while it is outstanding.
// A probe that gives up (a timeout, a network change, or the socket authenticating) abandons `current` to
// `stale`, so the next probe sends a fresh call instead of waiting on one that may be stuck on a network that is gone.
// While a stale call is still outstanding `current` stays shared: at most two calls are ever alive.
let current: Promise<void> | null = null
let stale: Promise<void> | null = null

// True while the live probe's call is outstanding: its own rejection, and any other failure meanwhile, is
// the probe's to answer. An abandoned call does not count; its late rejection may ask for one spaced probe.
export function isProbeCallPending(): boolean {
	return current !== null
}

function health(): Promise<void> {
	if (current !== null) {
		return current
	}

	const call = sdkApi.health()
	const clear = (): void => {
		if (current === call) {
			current = null
		}

		if (stale === call) {
			stale = null
		}
	}

	current = call

	call.then(clear, clear)

	return call
}

function abandon(call: Promise<void>): void {
	if (call === current && stale === null) {
		stale = call
		current = null
	}
}

// One reachability probe: Filen's health endpoint, given up on (inconclusive) when the signal aborts.
export function probeGateway(signal: AbortSignal): Promise<ProbeOutcome> {
	if (signal.aborted) {
		return Promise.resolve("inconclusive")
	}

	const call = health()

	return new Promise<ProbeOutcome>(resolve => {
		const settle = (outcome: ProbeOutcome): void => {
			signal.removeEventListener("abort", onAbort)
			resolve(outcome)
		}
		const onAbort = (): void => {
			abandon(call)
			settle("inconclusive")
		}

		signal.addEventListener("abort", onAbort)

		// Both arms handled, so the call losing the race to an abort never surfaces as an unhandled rejection.
		call.then(
			() => {
				settle("reachable")
			},
			(e: unknown) => {
				settle(classifyProbeError(e))
			}
		)
	})
}
