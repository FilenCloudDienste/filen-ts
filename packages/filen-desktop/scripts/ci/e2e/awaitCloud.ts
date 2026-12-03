import { setTimeout as sleep } from "node:timers/promises"
import { errorMessage, seconds, TestFailure } from "../support.ts"
import {
	type GrantTiming,
	type GrantWindow,
	grantWindow,
	HEAVY_WAIT_MS,
	type LockLog,
	type PageToast,
	pageWriteWait,
	type PageWriteState,
	type PageWriteWait
} from "./driveLock.ts"

// Every wait on the cloud or on a sync pass: until `probe` gives a value, timed by what the work waits for.
//   host  a write or read N's native engine does (a pass, an upload, a plan): the window runs from N's latest
//         drive-write grant after `since` (driveLock.ts grantWindow), so a wait behind other clients' holds reads as one
//   page  a write the page's own SDK does (a move, an upload): it logs nothing while it waits for the lock, its toast
//         shows it (driveLock.ts pageWriteWait)
// Each probe is bounded by the time left. A probe's infrastructure error (InfraError: rclone, the network) is "not yet",
// kept as the last infra error. A timeout fails with the standard fields and a kind: infra (the last probe failed),
// contention (N never got the lock, or an acquire still running), product (N logged an error since the start, or the
// page showed one) or unproven (what the harness waited for never came and N reported nothing wrong: not proof of a
// product bug).

// The harness's own reach of the cloud failed (rclone, the network), not the product.
export class InfraError extends TestFailure {}

export function infraFail(message: string): never {
	throw new InfraError(message.startsWith("infra: ") ? message : `infra: ${message}`)
}

export type CloudKind = "contention" | "product" | "infra" | "unproven"

export interface CloudFailure {
	what: string
	kind: CloudKind
	since: number
	elapsedMs: number
	// N's latest drive-write grant after `since` (null for none, or a page write), and whether an acquire still ran.
	grant: number | null
	waiting: boolean
	lockNote: string
	// What the last sample showed ("" when the wait has none).
	last: string
	infra: string | null
	// The first error N logged (or the page showed) since `since`, null for none.
	error: string | null
}

export function describeCloudFailure(failure: CloudFailure): string {
	const grant = failure.grant === null ? "none" : `${seconds(failure.since, failure.grant)} after the start`

	return `${failure.kind}: ${failure.what} not within ${seconds(0, failure.elapsedMs)} (from ${new Date(failure.since).toISOString()}); N's latest drive-write: ${grant}; acquire still running: ${failure.waiting ? "yes" : "no"}; ${failure.lockNote}; N's error: ${failure.error ?? "none"}; last: ${failure.last || "none"}; last infra error: ${failure.infra ?? "none"}`
}

export class CloudTimeout extends TestFailure {
	readonly failure: CloudFailure

	constructor(failure: CloudFailure) {
		super(describeCloudFailure(failure))
		this.failure = failure
	}
}

// A probe gets the time it has left (ms); never less than this, so a probe at the window's end can still answer.
export const PROBE_MIN_MS = 15_000

export type CloudVia =
	| { host: LockLog; timing: GrantTiming }
	| { page: { name: string; since: number; toasts: () => Promise<readonly PageToast[]> } }

export interface CloudWait<T> {
	what: string
	via: CloudVia
	probe: (remainingMs: number) => T | null | undefined | Promise<T | null | undefined>
	pollMs?: number
	// The last sample, for a failure.
	describe?: () => string | Promise<string>
}

export interface CloudArrival<T> {
	value: T
	at: number
	// The grant window when it arrived (host); null for a page write.
	window: GrantWindow | null
}

// The host wait without the failure: what arrived, or null when the window closed first, and the window then.
export async function hostWindow<T>(
	log: LockLog,
	timing: GrantTiming,
	probe: CloudWait<T>["probe"],
	pollMs: number
): Promise<{ value: T | null; at: number; window: GrantWindow; infra: string | null; infraLast: boolean }> {
	let end = timing.since + Math.max(timing.minMs ?? 0, timing.untilGrantMs)
	let infra: string | null = null

	for (;;) {
		let value: T | null | undefined = null
		// Whether this probe failed on infrastructure: the kind of a timeout right after it.
		let infraLast = false

		try {
			value = await probe(Math.max(PROBE_MIN_MS, end - Date.now()))
		} catch (error) {
			if (!(error instanceof InfraError)) {
				throw error
			}

			infra = errorMessage(error)
			infraLast = true
		}

		const window = grantWindow(log.read(), timing)

		end = window.end

		if (value !== null && value !== undefined) {
			return { value, at: Date.now(), window, infra, infraLast: false }
		}

		if (Date.now() >= window.end) {
			return { value: null, at: Date.now(), window, infra, infraLast }
		}

		await sleep(Math.min(pollMs, Math.max(0, window.end - Date.now())))
	}
}

export async function awaitCloud<T>(wait: CloudWait<T>): Promise<CloudArrival<T>> {
	const pollMs = wait.pollMs ?? 2000
	const last = async () => (wait.describe === undefined ? "" : await Promise.resolve(wait.describe()).catch(errorMessage))

	if ("host" in wait.via) {
		const { host, timing } = wait.via
		const result = await hostWindow(host, timing, wait.probe, pollMs)

		if (result.value !== null) {
			return { value: result.value, at: result.at, window: result.window }
		}

		const log = host.read()
		const contention = result.window.waiting || (result.window.grant === null && log.waitedSince(timing.since))
		const error = log.errorSince(timing.since)

		throw new CloudTimeout({
			what: wait.what,
			kind: result.infraLast ? "infra" : contention ? "contention" : error === null ? "unproven" : "product",
			since: timing.since,
			elapsedMs: result.at - timing.since,
			grant: result.window.grant,
			waiting: result.window.waiting,
			lockNote: log.note(),
			error,
			last: await last(),
			infra: result.infra
		})
	}

	const { name, since, toasts } = wait.via.page
	let shown: PageWriteState = { seen: "nothing" }
	let infra: string | null = null

	for (;;) {
		// Toasts first: a toast gone by the probe means the probe already sees whatever the write did.
		const seen = await toasts().catch(() => null)
		let value: T | null | undefined = null
		let infraLast = false

		try {
			value = await wait.probe(Math.max(PROBE_MIN_MS, since + HEAVY_WAIT_MS - Date.now()))
		} catch (error) {
			if (!(error instanceof InfraError)) {
				throw error
			}

			infra = errorMessage(error)
			infraLast = true
		}

		if (value !== null && value !== undefined) {
			return { value, at: Date.now(), window: null }
		}

		const toast: PageWriteWait = seen === null ? { state: shown } : pageWriteWait(seen, name, Date.now() - since, shown)

		if ("failure" in toast) {
			const pending = toast.failure.startsWith("still pending")

			throw new CloudTimeout({
				what: wait.what,
				kind: infraLast ? "infra" : pending ? "contention" : toast.error === null ? "unproven" : "product",
				since,
				elapsedMs: Date.now() - since,
				grant: null,
				waiting: pending,
				lockNote: `the page: ${toast.failure}`,
				error: toast.error,
				last: await last(),
				infra
			})
		}

		shown = toast.state
		await sleep(pollMs)
	}
}
