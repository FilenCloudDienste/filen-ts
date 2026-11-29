import { classifyProbeErrorKind, type ProbeOutcome } from "@filen/shared/reachability"
import { sdkApi } from "@/lib/sdk/client"
import { asErrorDTO } from "@/lib/sdk/errors"

// What a rejected health call says about the network.
export function classifyProbeError(error: unknown): ProbeOutcome {
	const dto = asErrorDTO(error)

	return classifyProbeErrorKind({ hasSdkError: dto.species === "sdk", kind: dto.kind })
}

// The worker's health call still in flight. Neither wasm nor Comlink can cancel it, so a probe whose
// interest was dropped (a timeout) leaves it running, and the next probe waits on it instead of sending another.
let pending: Promise<void> | null = null

// True while that call is outstanding: its own rejection, and any other failure meanwhile, is the probe's to answer.
export function isProbeCallPending(): boolean {
	return pending !== null
}

function health(): Promise<void> {
	if (pending !== null) {
		return pending
	}

	const call = sdkApi.health()
	const clear = (): void => {
		if (pending === call) {
			pending = null
		}
	}

	pending = call

	call.then(clear, clear)

	return call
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
