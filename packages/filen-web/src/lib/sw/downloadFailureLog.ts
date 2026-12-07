import { log } from "@/lib/log"
import { asErrorDTO, errorLogText } from "@/lib/sdk/errors"
import { knownControllerProtocolVersion } from "@/lib/sw/register"

// The registration is asked after the failure, never ahead of the download; one that does not answer in time logs
// as "?".
const STATE_TIMEOUT_MS = 2_000

// Failures already logged: a handoff's rejection reaches every download waiting on it, and the file or zip step
// that awaited it, and is logged once.
const logged = new WeakSet<object>()

function withTimeout<T>(promise: Promise<T>, fallback: T): Promise<T> {
	let timeout: ReturnType<typeof setTimeout> | undefined

	return Promise.race([
		promise.catch(() => fallback),
		new Promise<T>(resolve => {
			timeout = setTimeout(() => {
				resolve(fallback)
			}, STATE_TIMEOUT_MS)
		})
	]).finally(() => {
		clearTimeout(timeout)
	})
}

function registrationStates(registration: ServiceWorkerRegistration | undefined | "?"): string {
	if (registration === "?") {
		return "?"
	}

	if (registration === undefined) {
		return "none"
	}

	return `active:${registration.active?.state ?? "-"},waiting:${registration.waiting?.state ?? "-"},installing:${registration.installing?.state ?? "-"}`
}

// One line for a download through the service worker that failed (a cancel is not a failure): which failure, how
// long it ran, and the worker's state. `what` names the step (file, zip, stream, handoff). Starts no request.
export function logSwDownloadFailure(what: string, startedAt: number, error: unknown): void {
	const dto = asErrorDTO(error)

	if (dto.kind === "Cancelled") {
		return
	}

	if (typeof error === "object" && error !== null) {
		if (logged.has(error)) {
			return
		}

		logged.add(error)
	}

	const ms = Date.now() - startedAt
	const container = "serviceWorker" in navigator ? navigator.serviceWorker : null
	const controller = container?.controller?.scriptURL ?? "none"
	const protocol = knownControllerProtocolVersion() ?? "?"
	// Asked through a promise chain, so a worker API that throws logs "?".
	const registration =
		container === null
			? Promise.resolve(undefined)
			: withTimeout<ServiceWorkerRegistration | undefined | "?">(
					Promise.resolve().then(() => container.getRegistration()),
					"?"
				)

	void registration.then(reg => {
		log.warn(
			"sw-download",
			`failed what=${what} ms=${String(ms)} controller=${controller} reg=${registrationStates(reg)} protocol=${String(protocol)} err=${errorLogText(dto)}`
		)
	})
}

// Runs one service-worker download step, logging its failure; the step's own error always propagates.
export async function withSwFailureLog<T>(what: string, run: () => Promise<T>): Promise<T> {
	const startedAt = Date.now()

	try {
		return await run()
	} catch (e) {
		try {
			logSwDownloadFailure(what, startedAt, e)
		} catch {
			// Diagnostics never replace the step's error.
		}

		throw e
	}
}
