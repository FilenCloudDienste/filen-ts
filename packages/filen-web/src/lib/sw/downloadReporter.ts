import { DOWNLOAD_GONE, plainErrorDTO, type ErrorDTO } from "@/lib/sdk/errors"
import { SW_DOWNLOAD_HEARTBEAT_MS, type SwDownloadStatus } from "@/lib/sw/protocol"
import { PROGRESS_THROTTLE_MS, throttle } from "@filen/shared/throttle"
import type { TransferRetryState } from "@filen/shared/transferRetry"

// The service worker's side of a browser-streamed download's outcome. The browser's download manager
// owns the save, so without this the page never learns whether the stream finished, failed or was
// cancelled from the browser's own download UI. Split out of sw.ts so it is unit-testable.
//
// One entry per download id. Statuses go to the page's watcher port once it attaches (the watch
// message can arrive after the stream has begun, so the latest status is replayed on attach). Only a
// full-body stream reports: a ranged request is a probe or a media seek, not the download. One id can be
// streamed more than once at a time (a repeated GET), so the outcome is settled by the last stream to
// end, and a completed stream wins over one cut short.
interface Entry {
	port: MessagePort | null
	last: SwDownloadStatus | null
	streams: number
	completed: boolean
	cancelRequested: boolean
	aborts: Set<() => void>
	heartbeat: ReturnType<typeof setInterval> | null
	// The browser reads the body: said once, and again to a watcher attaching later. Not `last`, which the heartbeat
	// repeats.
	reading: boolean
	// Where the SDK holds the download on the network, carried by its progress statuses; the SDK's resume clears it.
	retry: TransferRetryState | null
	// The browser was handed the first bytes, carried by every progress status from then on.
	saving: boolean
}

export interface ReportedStream {
	progress(bytes: number, total: number | null): void
	// The SDK's onNetworkState, as a retry state (null: resumed or ended).
	network(retry: TransferRetryState | null): void
	// The browser reads the body.
	reading(): void
	// The browser was handed the body's first bytes.
	saving(): void
	// `abort` cuts this stream off; called when the page cancels the download.
	onCancelRequest(abort: () => void): void
	// Whether the page asked for the cancel, so a failure that follows reports as a cancel.
	readonly cancelRequested: boolean
	end(outcome: { type: "done" } | { type: "failed"; error: ErrorDTO }): void
}

function progressStatus(entry: Entry, bytes: number, total: number | null, retry: TransferRetryState | null): SwDownloadStatus {
	return {
		type: "progress",
		bytes,
		total,
		...(retry === null ? {} : { retry }),
		...(entry.saving ? { saving: true } : {})
	}
}

export class DownloadReporter {
	private readonly entries = new Map<string, Entry>()
	private readonly max: number

	public constructor(max: number) {
		this.max = max
	}

	private entry(id: string): Entry {
		let entry = this.entries.get(id)

		if (entry === undefined) {
			entry = {
				port: null,
				last: null,
				streams: 0,
				completed: false,
				cancelRequested: false,
				aborts: new Set(),
				heartbeat: null,
				reading: false,
				retry: null,
				saving: false
			}
			this.entries.set(id, entry)
			this.evict()
		}

		return entry
	}

	// Bounded like the download registry: a watcher that never attaches (the page closed) must not
	// keep its entry forever. An entry still streaming is never the one dropped.
	private evict(): void {
		if (this.entries.size <= this.max) {
			return
		}

		for (const [id, entry] of this.entries) {
			if (entry.streams === 0) {
				this.drop(id, entry)

				return
			}
		}
	}

	private drop(id: string, entry: Entry): void {
		if (entry.heartbeat !== null) {
			clearInterval(entry.heartbeat)
		}

		entry.port?.close()
		this.entries.delete(id)
	}

	private post(id: string, entry: Entry, status: SwDownloadStatus): void {
		entry.last = status
		entry.port?.postMessage(status)

		// A final status delivered to a watcher ends the entry; one nobody watches yet waits for the attach.
		if (status.type !== "progress" && entry.port !== null) {
			this.drop(id, entry)
		}
	}

	public attach(id: string, port: MessagePort, known: boolean): void {
		const existing = this.entries.get(id)

		if (existing === undefined && !known) {
			// The worker restarted since the registration (its globals are gone), so this download can
			// never stream. Saying so now fails the row instead of leaving it waiting out the stall timer.
			port.postMessage({
				type: "failed",
				error: plainErrorDTO("download is no longer available", DOWNLOAD_GONE)
			} satisfies SwDownloadStatus)
			port.close()

			return
		}

		const entry = existing ?? this.entry(id)

		entry.port?.close()
		entry.port = port

		if (entry.reading) {
			port.postMessage({ type: "reading" } satisfies SwDownloadStatus)
		}

		if (entry.last !== null) {
			this.post(id, entry, entry.last)
		}
	}

	public cancel(id: string): void {
		const entry = this.entries.get(id)

		if (entry === undefined) {
			return
		}

		entry.cancelRequested = true

		for (const abort of entry.aborts) {
			abort()
		}
	}

	public begin(id: string): ReportedStream {
		const entry = this.entry(id)
		let abort: (() => void) | null = null
		let ended = false
		// This stream's own state: a repeated GET of the id streams beside it, and only the stream that set the shown
		// state takes it back.
		let retry: TransferRetryState | null = null

		entry.streams++
		// The page treats a long silence as a dead worker, so a stream that is alive but stalled (the SDK
		// retrying a chunk) still says so.
		entry.heartbeat ??= setInterval(() => {
			if (entry.last?.type === "progress") {
				entry.port?.postMessage(entry.last)
			}
		}, SW_DOWNLOAD_HEARTBEAT_MS)
		this.post(id, entry, progressStatus(entry, 0, null, null))

		// The SDK reports every 64 KiB written; each report is a message the page handles on its main thread.
		const progress = throttle((bytes: number, total: number | null) => {
			if (!ended) {
				this.post(id, entry, progressStatus(entry, bytes, total, retry))
			}
		}, PROGRESS_THROTTLE_MS)

		return {
			progress,
			network: next => {
				if (ended || next === retry) {
					return
				}

				retry = next
				entry.retry = next

				// Said at once, with the figures last posted (none yet: nothing moved).
				const last = entry.last?.type === "progress" ? entry.last : null

				this.post(id, entry, progressStatus(entry, last?.bytes ?? 0, last?.total ?? null, next))
			},
			reading: () => {
				if (!entry.reading) {
					entry.reading = true
					entry.port?.postMessage({ type: "reading" } satisfies SwDownloadStatus)
				}
			},
			saving: () => {
				if (ended || entry.saving) {
					return
				}

				entry.saving = true

				// Said at once, with the figures last posted.
				const last = entry.last?.type === "progress" ? entry.last : null

				this.post(id, entry, progressStatus(entry, last?.bytes ?? 0, last?.total ?? null, last?.retry ?? null))
			},
			onCancelRequest: fn => {
				abort = fn
				entry.aborts.add(fn)

				if (entry.cancelRequested) {
					fn()
				}
			},
			get cancelRequested() {
				return entry.cancelRequested
			},
			end: outcome => {
				if (ended) {
					return
				}

				progress.flush()
				ended = true
				entry.streams--

				if (abort !== null) {
					entry.aborts.delete(abort)
				}

				if (outcome.type === "done") {
					entry.completed = true
				}

				// A state this stream set goes with it: another stream of the id must not go on showing it.
				const held = retry !== null && entry.retry === retry

				retry = null

				if (held) {
					entry.retry = null
				}

				if (entry.streams > 0) {
					if (held && entry.last?.type === "progress") {
						this.post(id, entry, progressStatus(entry, entry.last.bytes, entry.last.total, null))
					}

					return
				}

				if (entry.heartbeat !== null) {
					clearInterval(entry.heartbeat)
					entry.heartbeat = null
				}

				this.post(id, entry, entry.completed ? { type: "done" } : outcome)
			}
		}
	}

	// Sign-out: no watcher keeps listening to a session that is gone.
	public clear(): void {
		for (const [id, entry] of [...this.entries]) {
			this.drop(id, entry)
		}
	}
}
