/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope

import initSdk, {
	fromStringified,
	setNetworkOnline,
	type Client as SwClient,
	type StringifiedClient as SwStringifiedClient,
	type JsClientConfig as SwClientConfig,
	type AnyFile as SwAnyFile,
	type AnyItemWithContext as SwZipItem,
	type TransferNetState as SwTransferNetState
} from "@filen/sdk-rs/service-worker/sdk-rs.js"
import {
	SW_PROTOCOL_VERSION,
	SW_MSG_STREAM_GONE,
	SW_MSG_PREVIEW_DELIVERED,
	SW_MSG_PREVIEW_HEAD,
	SW_PREVIEW_HEAD_BYTES,
	previewHeadPosted,
	SW_STREAM_GONE_INTERVAL_MS,
	SW_SKIP_WAITING_MESSAGE,
	SW_MSG_BUILD,
	SW_MSG_ACTIVE_STREAMS,
	SW_MSG_CLAIM,
	SW_MSG_DUMP_LOGS,
	SW_DOWNLOAD_PREFIX,
	SW_MSG_INIT_CLIENT,
	SW_MSG_REGISTER_DOWNLOAD,
	SW_MSG_REGISTER_ZIP_DOWNLOAD,
	SW_MSG_REGISTER_STREAM_DOWNLOAD,
	SW_MSG_REGISTER_PREVIEW,
	SW_MSG_REGISTER_PORT_PREVIEW,
	SW_MSG_RELEASE_PREVIEW,
	SW_MSG_REREGISTER,
	SW_MSG_LOG,
	SW_MSG_NETWORK,
	SW_LOGOUT_REFUSAL_MS,
	SW_REREGISTER_ANSWER_MS,
	SW_REREGISTER_DONE_MS,
	SW_MSG_PREVIEW_STATUS,
	SW_ERROR_NO_CLIENT,
	SW_ERROR_SUPERSEDED,
	SW_MSG_LOGOUT,
	SW_MSG_WATCH_DOWNLOAD,
	SW_MSG_CANCEL_DOWNLOAD,
	SW_MSG_KEEPALIVE,
	SW_PREVIEW_BUCKET_PLAYER,
	SW_PREVIEW_BUCKET_TRANSIENT,
	isAllowedInlineContentType,
	type PreviewStreamStatus
} from "@/lib/sw/protocol"
import { PendingRegistry } from "@/lib/sw/pendingRegistry"
import { GenerationGate } from "@/lib/sw/generationGate"
import { DownloadReporter, type ReportedStream } from "@/lib/sw/downloadReporter"
import { heldBackBody } from "@/lib/sw/heldBackBody"
import { headTap } from "@/lib/sw/headTap"
import { streamDownloadHeaders } from "@/lib/sw/streamDownloadHeaders"
import { errorLogText, plainErrorDTO, toErrorDTO } from "@/lib/sdk/errors"
import { contentDispositionAttachment } from "@/lib/filename"
import { log } from "@/lib/log"
import { createLogCap, heldBackLine, logId } from "@/lib/sw/logCap"
import { BLOCK_BYTES } from "@filen/shared/videos"
import { transferRetryStateOf } from "@filen/shared/transferRetry"
import { rangePortReader, type RangePortReader } from "@/lib/media/rangePort"
import { parseRange, previewPieceBytes, previewServedEnd, type ByteRange } from "@/sw/range"

// ── SW-hosted trimmed SDK (single-threaded — no COI, no rayon pool) ─────────────────────────────
// Lazy: only fetch+compile the 2 MB wasm and reconstruct the Client when a session is handed over, so
// mere SW registration on every page load stays cheap. The StringifiedClient (decrypted key material)
// and the resolved AnyFile arrive ONLY via structured-clone postMessage — never a URL.
let sdkReady: Promise<void> | null = null
let swClient: SwClient | null = null

// This worker instance: a browser stops an idle worker and starts it again with every global empty, so the page tells
// a restart by this id changing (it comes with every ack, the preview status, its own messages and /__sw/version).
const SW_INSTANCE = crypto.randomUUID().slice(0, 8)
const SW_STARTED_AT = Date.now()
const instanceFields = { instance: SW_INSTANCE, startedAt: SW_STARTED_AT }

// One of the worker's own diagnostic lines: into its ring, and to its pages' (SW_MSG_LOG), since the ring goes with the
// restart it would explain. Only rate-limited lines come here.
function swLog(level: "info" | "warn", msg: string): void {
	log[level]("sw", msg)
	void postToWindows({ type: SW_MSG_LOG, level, msg, ...instanceFields })
}

swLog("info", `sw started id=${SW_INSTANCE}`)

// A broken stream or a stale page can fail every range request it makes: these lines stay few.
const LOG_CAP_LINES = 10
const LOG_CAP_WINDOW_MS = 60_000

function cap(what: string): (now: number) => boolean {
	return createLogCap(LOG_CAP_LINES, LOG_CAP_WINDOW_MS, count => {
		swLog("warn", heldBackLine(what, count))
	})
}

const streamFailureCap = cap("stream failed")
const notFoundCap = cap("not found")
const healCap = cap("re-registration")
const emptyAudioEndCap = cap("audio stream empty")

// A response that was not a whole watched download (an inline preview's piece, a ranged probe of a file) failed
// mid-stream: the SDK's error kind and server code. One the browser cancelled (a seek, an element let go) is not.
function logStreamFailure(
	what: "preview" | "file",
	id: string,
	range: { start: number; end: number; total: number },
	error: unknown,
	delivered?: number
): void {
	if (!streamFailureCap(Date.now())) {
		return
	}

	swLog(
		"warn",
		`${what} stream failed id=${logId(id)} range=${String(range.start)}-${String(range.end)}/${String(range.total)}${delivered === undefined ? "" : ` delivered=${String(delivered)}`} err=${errorLogText(toErrorDTO(error))}`
	)
}

// How a range port body ended: past its last byte, cancelled by the browser (a seek, an element let go), closed where
// it stood as its page released the registration, or failed.
type PortBodyOutcome = "complete" | "cancelled" | "released" | "error"

// An audio response that ended without handing on a byte (cancelled, or its registration released): the element that
// asked for it got nothing from it. Warn, so the page's console (and an e2e run's) shows it; a seek or a skip after
// bytes went out, and every other kind of response, log nothing.
function logEmptyAudioEnd(id: string, range: { start: number; end: number; total: number }, outcome: "cancelled" | "released"): void {
	if (!emptyAudioEndCap(Date.now())) {
		return
	}

	swLog("warn", `audio stream ${outcome} empty id=${logId(id)} range=${String(range.start)}-${String(range.end)}/${String(range.total)}`)
}

// A range or download request for an id this worker cannot serve (404).
function logNotFound(event: FetchEvent, id: string, kind: string): void {
	if (!notFoundCap(Date.now())) {
		return
	}

	swLog(
		"warn",
		`not found id=${logId(id)} entry=${kind} client=${swClient === null ? "none" : "yes"} entries=${String(downloads.size)} mode=${event.request.mode}`
	)
}

// The windows open when a sign-out reached this worker, and when: a session handover or a re-registration from one of
// them soon after is refused (SW_LOGOUT_REFUSAL_MS), so a tab that had not heard of it yet cannot put the session back.
// A tab loaded since (a reload, a new sign-in) is another client, and goes through.
const signedOutClients = new Map<string, number>()

function justLoggedOut(clientId: string | null): boolean {
	const at = clientId === null ? undefined : signedOutClients.get(clientId)

	return at !== undefined && Date.now() - at < SW_LOGOUT_REFUSAL_MS
}

// Records `ids` as open at a sign-out now, dropping records past their window.
function recordSignedOut(ids: Iterable<string>): void {
	const now = Date.now()

	for (const [id, at] of signedOutClients) {
		if (now - at >= SW_LOGOUT_REFUSAL_MS) {
			signedOutClients.delete(id)
		}
	}

	for (const id of ids) {
		signedOutClients.set(id, now)
	}
}

// The window a message came from, null for anything else.
function sourceClientId(event: ExtendableMessageEvent): string | null {
	const source: unknown = event.source

	return typeof source === "object" && source !== null && "id" in source && typeof source.id === "string" ? source.id : null
}

function ack(port: MessagePort | null): void {
	port?.postMessage({ ok: true, ...instanceFields })
}

// Resolved downloads keyed by opaque token — the `/sw/download/<id>` route reads them. A discriminated
// union: a single file streams with Range/206 support, a zip is one non-seekable archive stream (no
// known size upfront, so no `size` field on that arm), and a preview is the same Range/206-capable
// single-file stream as "file" but served INLINE (no Content-Disposition) under an allowlisted
// Content-Type instead of a forced attachment/octet-stream.
interface PendingFileDownload {
	kind: "file"
	file: SwAnyFile
	name: string
	size: number
}
interface PendingZipDownload {
	kind: "zip"
	items: SwZipItem[]
	name: string
}
interface PendingPreviewDownload {
	kind: "preview"
	file: SwAnyFile
	name: string
	size: number
	contentType: string
	// The piece size its page declared (previewPieceBytes clamps it).
	pieceBytes?: number
}
// Bytes the page streams in: one-shot, so `taken` once a GET has it.
interface PendingStreamDownload {
	kind: "stream"
	stream: ReadableStream<Uint8Array>
	name: string
	// Null for bytes the page makes as they stream.
	size: number | null
	taken: boolean
}
// A preview the page's SDK worker reads (SW_MSG_REGISTER_PORT_PREVIEW): no file handle and no Client here,
// only the reading end of its range port. `lost` once the serving side went away; `streams` counts the
// responses reading through the port, which a dropped entry closes it after. `generation` orders it against
// other registrations of its id (null from a page that sends none). `readAhead`: the windows a response reads
// past the one its consumer waits on (none for bytes made as they are read).
interface PendingPortPreview {
	kind: "portPreview"
	reader: RangePortReader
	generation: number | null
	readAhead: number
	name: string
	size: number
	contentType: string
	pieceBytes?: number
	lost: boolean
	streams: number
	dropped: boolean
	// The open responses' quiet endings, run when the page releases the registration.
	ends: Set<() => void>
}
type PendingDownload = PendingFileDownload | PendingZipDownload | PendingPreviewDownload | PendingStreamDownload | PendingPortPreview

// A generous concurrent-download ceiling — bounded retention is the only guard against unbounded growth
// of decrypted key material across the SW's lifetime (no page-side signal ever says a download
// finished, by design — see the registration handlers below). The registry's own eviction policy keeps
// entries that are still being read; its in-flight count is what the page asks this worker, while it is
// the active one, before activating an update (SW_MSG_ACTIVE_STREAMS), since activating it through a
// running save would truncate that download.
const MAX_PENDING_DOWNLOADS = 32
// Players and short-lived preview registrations (a thumbnail's one frame) get buckets of their own, so
// neither a burst of thumbnails nor of downloads can evict a player's entry, paused or not.
const MAX_PLAYER_PREVIEWS = 16
const MAX_TRANSIENT_PREVIEWS = 8
const downloads = new PendingRegistry<PendingDownload>(
	MAX_PENDING_DOWNLOADS,
	{
		[SW_PREVIEW_BUCKET_PLAYER]: MAX_PLAYER_PREVIEWS,
		[SW_PREVIEW_BUCKET_TRANSIENT]: MAX_TRANSIENT_PREVIEWS
	},
	entry => {
		if (entry.kind === "portPreview") {
			entry.dropped = true
			dropSpare(entry)
			closePortIfDone(entry)
		}
	}
)

// The newest generation seen per port-registration id (SW_MSG_REGISTER_PORT_PREVIEW).
const portGenerations = new GenerationGate(256)

function closePortIfDone(entry: PendingPortPreview): void {
	if (entry.dropped && entry.streams === 0) {
		entry.reader.close()
	}
}
// How each attachment download ended, for the page that started it (downloadReporter.ts).
const reporter = new DownloadReporter(MAX_PENDING_DOWNLOADS)

// A failed init is dropped, so the page's next session handover tries again: the SDK's own init fetches
// and compiles anew after a failure.
function ensureSdkInit(): Promise<void> {
	if (sdkReady === null) {
		const attempt = initSdk().then(() => {
			sdkStarted = true

			networkChanged()
		})

		sdkReady = attempt
		attempt.catch(() => {
			if (sdkReady === attempt) {
				sdkReady = null
			}
		})
	}

	return sdkReady
}

// The interface state, read by the worker itself (no page may be open): offline, a download's failed requests wait for
// the network instead of spending their retries. Chromium fires neither event below in a worker, so it is read again
// when a page says it changed (SW_MSG_NETWORK), on a keepalive and as a stream starts.
let sdkStarted = false
// What the SDK was last told; it starts online. Told changes only: an answered request also puts it back online, which
// repeating a wrong "offline" would undo.
let toldOnline = true

function networkChanged(): void {
	const online = navigator.onLine

	if (sdkStarted && online !== toldOnline) {
		toldOnline = online
		setNetworkOnline(online)
	}
}

self.addEventListener("online", networkChanged)
self.addEventListener("offline", networkChanged)

// One worker serves every tab of the origin, so a handover (another tab's or a reloaded tab's INIT_CLIENT)
// or a logout can replace the Client while a stream still borrows it. Freeing it then either throws
// (leaving a dead Client installed and every later stream failing) or cuts the running stream off, so a
// replaced Client is only retired, and freed once its last stream ends.
const clientStreams = new Map<SwClient, number>()
const retiredClients = new Set<SwClient>()
// Bumped by every logout, so an adoption suspended across one cannot reinstall the logged-out session.
let logoutEpoch = 0

function freeClient(client: SwClient): void {
	try {
		client.free()
	} catch (e) {
		log.error("sw", "freeing a Client failed", e)
	}
}

function retireClient(client: SwClient | null): void {
	if (client === null) {
		return
	}

	if (clientStreams.has(client)) {
		retiredClients.add(client)
	} else {
		freeClient(client)
	}
}

function retainClient(client: SwClient): void {
	clientStreams.set(client, (clientStreams.get(client) ?? 0) + 1)
}

function releaseClient(client: SwClient): void {
	const remaining = (clientStreams.get(client) ?? 1) - 1

	if (remaining > 0) {
		clientStreams.set(client, remaining)

		return
	}

	clientStreams.delete(client)

	if (retiredClients.delete(client)) {
		freeClient(client)
	}
}

// `config` is the page's transfer config (concurrency, memory budget, request rate, files at once, bandwidth limits;
// single-file downloads run interactive inside the SDK, zips take the download limit); a page from before it was sent
// leaves the SDK's defaults.
async function adoptSwClient(blob: SwStringifiedClient, config: SwClientConfig | undefined): Promise<void> {
	const epoch = logoutEpoch

	await ensureSdkInit()

	if (epoch !== logoutEpoch) {
		throw new Error("logged out during the session handover")
	}

	const previous = swClient

	swClient = fromStringified(blob, config ?? null)
	retireClient(previous)
}

// A watched download's Response body: the TransformStream's readable, passed through so the worker sees
// the browser cancel it (the user aborting in the browser's download UI), and can fail it at once when
// the page cancels instead of waiting for the SDK's next write to notice. `onBytes` runs once, as the
// browser is handed the first bytes.
function watchedBody(
	readable: ReadableStream<Uint8Array>,
	onBytes?: () => void
): {
	body: ReadableStream<Uint8Array>
	cancelledByBrowser: () => boolean
	fail: (reason: unknown) => void
} {
	const reader = readable.getReader()
	let cancelled = false
	let handedOn = false
	let control: ReadableStreamDefaultController<Uint8Array> | null = null

	const body = new ReadableStream<Uint8Array>(
		{
			start(controller) {
				control = controller
			},
			async pull(controller) {
				const { done, value } = await reader.read()

				if (done) {
					controller.close()
				} else {
					controller.enqueue(value)

					if (!handedOn) {
						handedOn = true
						onBytes?.()
					}
				}
			},
			cancel(reason) {
				cancelled = true

				return reader.cancel(reason)
			}
		},
		{ highWaterMark: 0 }
	)

	return {
		body,
		cancelledByBrowser: () => cancelled,
		fail: reason => {
			try {
				control?.error(reason)
			} catch {
				// Already closed or errored.
			}

			// Errors the writable the SDK writes into, so it stops too.
			reader.cancel(reason).catch(() => undefined)
		}
	}
}

// The outcome a failed watched stream reports: a cancel from either side is not a failure to show.
function failedOutcome(e: unknown, cancelled: boolean): { type: "failed"; error: ReturnType<typeof toErrorDTO> } {
	return { type: "failed", error: cancelled ? plainErrorDTO("download cancelled", "Cancelled") : toErrorDTO(e) }
}

// Chromium stops a worker when one of its events runs past 5 minutes, cutting off every stream in it, so no event is held
// for a whole stream: its fetch event only this long, and each keepalive of a page (SW_MSG_KEEPALIVE) carries the worker
// on for a while. The keepalive's hold spans the minute a hidden tab's timer may take to send the next one.
const STREAM_HOLD_MS = 60_000
const KEEPALIVE_HOLD_MS = 120_000
// Ends the current keepalive's hold. Nothing of a keepalive hangs off a stream: a paused player's stream stays open for
// hours, with a keepalive every few seconds.
let releaseKeepalive: (() => void) | null = null

// Keeps the worker alive through `event` until the returned function is called, for at most `ms`.
function holdEvent(event: ExtendableEvent, ms: number): () => void {
	const held = Promise.withResolvers<undefined>()
	const timer = setTimeout(held.resolve, ms, undefined)

	event.waitUntil(held.promise)

	return () => {
		clearTimeout(timer)
		held.resolve(undefined)
	}
}

// Holds a keepalive in place of the one before it, which would end sooner.
function holdForKeepalive(event: ExtendableEvent): void {
	if (downloads.activeStreams === 0) {
		return
	}

	const release = holdEvent(event, KEEPALIVE_HOLD_MS)

	releaseKeepalive?.()
	releaseKeepalive = release
}

// Keeps the worker alive for a stream that `event` started. `pump` settles once its stream no longer counts as active.
function holdForStream(event: FetchEvent, pump: Promise<unknown>): void {
	const release = holdEvent(event, STREAM_HOLD_MS)
	const ended = (): void => {
		release()

		if (downloads.activeStreams === 0) {
			releaseKeepalive?.()
			releaseKeepalive = null
		}
	}

	pump.then(ended, ended)
}

// Pumps `run` into a Response the caller has ALREADY built: constructing it validates every header value
// as a ByteString and can throw synchronously, and counting the stream first would leave the in-flight
// count stuck above zero (the finally never runs because nothing consumes the readable), so this worker
// would report a stream for ever and the page would hold every update back. On failure the writable is aborted so the
// Response readable ERRORS (never hangs).
//
// holdForStream is what keeps this worker alive for the pump: respondWith gets an already-resolved Response,
// so the fetch event itself settles immediately and an idle worker is terminated (spec-permitted, ~30 s in
// Firefox) straight through a running download — which the page cannot observe, having handed the save
// off to the browser. Browsers cap that extension (Firefox at about a minute past the last event, Chromium at
// 5 minutes per event): a watched download's page sends SW_MSG_KEEPALIVE events for as long as it streams, and
// a media preview's pieces each bring a fresh fetch event.
function pumpToResponse(
	event: FetchEvent,
	id: string,
	client: SwClient,
	writable: WritableStream<Uint8Array>,
	run: () => Promise<void>,
	watch: { stream: ReportedStream; cancelledByBrowser: () => boolean } | null = null
): void {
	downloads.beginStream(id)
	retainClient(client)
	holdForStream(
		event,
		(async () => {
			try {
				await run()
				watch?.stream.end({ type: "done" })
			} catch (e) {
				await writable.abort().catch(() => undefined)
				watch?.stream.end(failedOutcome(e, watch.stream.cancelRequested || watch.cancelledByBrowser()))
			} finally {
				downloads.endStream(id)
				releaseClient(client)
			}
		})()
	)
}

// Zip branch: a freshly-generated archive is non-seekable, so any Range header is IGNORED — this
// always answers a plain 200 with the full stream (standard behavior for a resource that doesn't
// support range requests), never Content-Length/Accept-Ranges (the total size isn't known upfront
// either). Otherwise mirrors the file branch's streaming/failure contract exactly.
function handleZipDownload(event: FetchEvent, id: string, pending: PendingZipDownload, client: SwClient): Response {
	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
	// Nothing reads the body before the response below is handed to the browser, which `stream` precedes.
	const watched = watchedBody(readable, () => {
		stream.saving()
	})

	// Built BEFORE pumpToResponse counts the stream (see there).
	const response = new Response(watched.body, {
		status: 200,
		headers: {
			"Content-Type": "application/zip",
			"Content-Disposition": contentDispositionAttachment(pending.name),
			"X-Content-Type-Options": "nosniff"
		}
	})

	// This route carries no Content-Length (a generated archive's total isn't known), so a truncated body
	// looks like a COMPLETE download to the browser — which is why keeping the worker alive for the pump matters here, and
	// why the page hears the outcome from the reporter rather than from the browser.
	const stream = reporter.begin(id)

	stream.onCancelRequest(() => {
		watched.fail(new Error("download cancelled"))
	})
	pumpToResponse(
		event,
		id,
		client,
		writable,
		() =>
			client.downloadItemsToZip(
				pending.items,
				writable,
				(bytesWritten, totalBytes) => {
					stream.progress(Number(bytesWritten), Number(totalBytes))
				},
				{},
				(state: SwTransferNetState) => {
					stream.network(transferRetryStateOf(state.type))
				}
			),
		{ stream, cancelledByBrowser: watched.cancelledByBrowser }
	)

	return response
}

// Shared by the "file" (forced attachment) and "preview" (inline) kinds below — both are single-file,
// Range/206-capable streams that only ever differ in which headers they answer with. `disposition:
// null` omits Content-Disposition entirely (the preview route's inline contract); a non-null string
// is used verbatim (the file route's attachment, or a preview that failed its own Content-Type
// re-validation and fell back to one). `sandbox: true` adds a maximally-restrictive
// Content-Security-Policy: sandbox response header (scripts/forms/popups/same-origin all disabled) —
// inert for the intended <video>/<audio>/<img> SUBRESOURCE use (a CSP header only ever governs a
// response loaded as its own browsing context/document, never a media/image fetch), but it closes off
// a direct-navigation edge case: an allowlisted image/svg+xml response, if a URL is copied out of the
// app and navigated to directly rather than embedded, could otherwise execute an embedded <script> as
// a full document with no CSP of its own to stop it. `pieced` answers a long range with one piece
// (previewServedEnd, previewPieceBytes): for inline media only, since a saved file must stay one whole stream.
function streamFileRange(
	event: FetchEvent,
	id: string,
	pending: { file: SwAnyFile; size: number; pieceBytes?: number },
	client: SwClient,
	headers: { contentType: string; disposition: string | null; sandbox?: boolean },
	reported: boolean,
	pieced = false
): Response {
	const total = pending.size
	const served = servedRange(event.request, total, pieced ? previewPieceBytes(headers.contentType, pending.pieceBytes) : null)
	if (served === null) {
		return unsatisfiable(total)
	}

	const { range, start, end } = served
	// An inline body that runs to the file's last byte is acknowledged once it has (SW_MSG_PREVIEW_DELIVERED).
	const delivers = headers.disposition === null && end === total - 1

	const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>()
	// Only the whole file is the download; a ranged request is a probe or a seek.
	const watched =
		reported && start === 0 && end === total - 1
			? watchedBody(readable, () => {
					stream?.saving()
				})
			: null
	// Any other body is passed through too, so a failure log can tell the browser's cancel (a seek) from a failure.
	const passed = watched ?? watchedBody(readable)
	const body = headers.disposition === null ? withHead(event, id, passed.body, served, total, headers.contentType) : passed.body

	// Built BEFORE pumpToResponse counts the stream (see there).
	const response = rangeResponse(body, served, total, headers)

	// Stream the decrypted bytes straight into the Response body's writable end. `end` is EXCLUSIVE on
	// the SDK's `{start,end}` (Rust range convention) — an HTTP inclusive `bytes=0-99` maps to
	// `{start:0,end:100}`. The id is NOT evicted on GET — Safari probes a range then re-fetches, so a
	// download must survive repeated GETs. There is no page-side completion signal either, so nothing
	// ever evicts it on finish — retention is bounded instead (PendingRegistry), which still respects
	// Safari's repeated-GET need for any recent entry.
	const stream = watched === null ? null : reporter.begin(id)

	if (watched !== null && stream !== null) {
		stream.onCancelRequest(() => {
			watched.fail(new Error("download cancelled"))
		})
	}

	pumpToResponse(
		event,
		id,
		client,
		writable,
		() =>
			client
				.downloadFileToWriter({
					file: pending.file,
					writer: writable,
					// Only a reported download has anyone to tell; a preview leaves it out rather than pay a call
					// into JS per write.
					...(stream !== null
						? {
								progress: (bytes: bigint) => {
									stream.progress(Number(bytes), total)
								},
								onNetworkState: (state: SwTransferNetState) => {
									stream.network(transferRetryStateOf(state.type))
								}
							}
						: {}),
					...(range !== null ? { start: BigInt(start), end: BigInt(end + 1) } : {})
				})
				.then(() => (delivers ? announceDelivered(id) : undefined))
				.catch((e: unknown) => {
					if (stream === null && !passed.cancelledByBrowser()) {
						logStreamFailure(headers.disposition === null ? "preview" : "file", id, { start, end, total }, e)
					}

					throw e
				}),
		watched === null || stream === null ? null : { stream, cancelledByBrowser: watched.cancelledByBrowser }
	)

	return response
}

// The range a request is answered with: the whole file without a Range header, null for an unsatisfiable
// one. `end` is inclusive; a `piece` size answers a long range with one piece of it (previewServedEnd).
function servedRange(
	request: Request,
	total: number,
	piece: number | null
): { range: ByteRange | null; start: number; end: number } | null {
	const rangeHeader = request.headers.get("Range")
	const range = rangeHeader !== null ? parseRange(rangeHeader, total) : null
	if (rangeHeader !== null && range === null) {
		return null
	}

	return {
		range,
		start: range?.start ?? 0,
		end: range === null ? total - 1 : piece !== null ? previewServedEnd(range, total, piece) : range.end
	}
}

function unsatisfiable(total: number): Response {
	return new Response("range not satisfiable", { status: 416, headers: { "Content-Range": `bytes */${String(total)}` } })
}

// A 206 for a ranged request, a 200 with Accept-Ranges for the whole file (see streamFileRange for the
// header contract).
function rangeResponse(
	body: ReadableStream<Uint8Array>,
	served: { range: ByteRange | null; start: number; end: number },
	total: number,
	headers: { contentType: string; disposition: string | null; sandbox?: boolean }
): Response {
	const responseHeaders: Record<string, string> = {
		"Content-Type": headers.contentType,
		"X-Content-Type-Options": "nosniff"
	}
	if (headers.disposition !== null) {
		responseHeaders["Content-Disposition"] = headers.disposition
	}
	if (headers.sandbox === true) {
		responseHeaders["Content-Security-Policy"] = "sandbox"
	}

	if (served.range !== null) {
		responseHeaders["Content-Range"] = `bytes ${String(served.start)}-${String(served.end)}/${String(total)}`
		responseHeaders["Content-Length"] = String(served.end - served.start + 1)

		return new Response(body, { status: 206, headers: responseHeaders })
	}

	responseHeaders["Content-Length"] = String(total)
	responseHeaders["Accept-Ranges"] = "bytes"

	return new Response(body, { status: 200, headers: responseHeaders })
}

// Windows read past the one the consumer waits on: every port read is its own SDK download, so a stream read
// one window at a time would pay a full round trip per chunk with nothing overlapping. The depth grows by one
// per pull up to this, so a first window alone (a probe, a seek that cancels at once) reads nothing ahead and a
// stream abandoned at its second (WebKit's habit) has read at most one window it did not take. A registration
// whose bytes are made as they are read (decoded audio) reads none ahead: its reads cost no round trip worth
// hiding, and work done ahead is thrown away at every cancel.
const PORT_READ_AHEAD = 2

// A window a port body read: bytes `start`..`end` (end exclusive).
interface PortWindow {
	start: number
	end: number
	bytes: Uint8Array
}

// Windows one response read and never handed on, for the next response of the same registration: WebKit
// abandons a stream and asks again from where its bytes ended, which would otherwise download them again.
// One registration's at a time and for a short while, so at most PORT_READ_AHEAD chunks wait here.
const SPARE_TTL_MS = 10_000
let spare: { entry: PendingPortPreview; windows: PortWindow[]; timer: ReturnType<typeof setTimeout> } | null = null

function dropSpare(entry?: PendingPortPreview): void {
	if (spare !== null && (entry === undefined || spare.entry === entry)) {
		clearTimeout(spare.timer)
		spare = null
	}
}

function keepSpare(entry: PendingPortPreview, windows: PortWindow[]): void {
	if (windows.length === 0 || entry.dropped || entry.lost) {
		return
	}

	dropSpare()

	const timer = setTimeout(() => {
		dropSpare(entry)
	}, SPARE_TTL_MS)

	spare = { entry, windows, timer }
}

// The part of a spare window of `entry` from `start` on (a view, nothing copied), taken out of the store.
function takeSpare(entry: PendingPortPreview, start: number): PortWindow | undefined {
	if (spare?.entry !== entry) {
		return undefined
	}

	const index = spare.windows.findIndex(window => window.start <= start && start < window.end)
	const window = spare.windows[index]

	if (window === undefined) {
		return undefined
	}

	spare.windows.splice(index, 1)

	if (spare.windows.length === 0) {
		dropSpare()
	}

	return { start, end: window.end, bytes: window.bytes.subarray(start - window.start) }
}

// Where a port body keeps what it read and did not hand on, and finds what an earlier one left.
interface PortSpares {
	take: (start: number) => PortWindow | undefined
	keep: (windows: PortWindow[]) => void
}

// Bytes `start`..`end` (inclusive) read through a range port as the consumer pulls them, one SDK chunk per
// read: each window ends on the next chunk boundary and is enqueued as soon as it arrives, so the first bytes
// leave after one chunk and a slow link shows progress chunk by chunk. Pull n keeps up to min(n - 1,
// `readAhead`) further windows of the served range in flight, so at most that many chunks wait in memory;
// nothing is read past `end`. A cancel aborts every read in flight and leaves the windows that had arrived to
// `spares`, which also serves any window an earlier response left. `ends` holds the body's quiet ending while it is
// open: run (the page released the registration), it aborts the reads and closes the body where it stands, so the
// consumer sees a finished body rather than an error. `finish` hears how the body ended, the bytes it handed on, and
// the error a failed read errored it with.
function portBody(
	reader: RangePortReader,
	start: number,
	end: number,
	readAhead: number,
	finish: (outcome: PortBodyOutcome, delivered: number, error?: unknown) => void,
	spares?: PortSpares,
	ends?: Set<() => void>
): ReadableStream<Uint8Array> {
	const reads = new AbortController()
	// Windows read or being read, in order; the first starts at `position`. `arrived` once its bytes have.
	const queue: { start: number; end: number; bytes: Promise<Uint8Array>; arrived?: Uint8Array }[] = []
	let position = start
	// Where the next window read starts.
	let next = start
	let pulls = 0
	let finished = false
	let ended = false
	let quietEnd: (() => void) | undefined
	const settle = (outcome: PortBodyOutcome, error?: unknown) => {
		if (!finished) {
			finished = true
			reads.abort()

			if (quietEnd !== undefined) {
				ends?.delete(quietEnd)
			}

			finish(outcome, position - start, error)
		}
	}
	const readWindow = () => {
		const kept = spares?.take(next)

		if (kept !== undefined) {
			const windowEnd = Math.min(end + 1, kept.end)
			const bytes = kept.bytes.subarray(0, windowEnd - next)

			queue.push({ start: next, end: windowEnd, bytes: Promise.resolve(bytes), arrived: bytes })
			next = windowEnd

			return
		}

		const windowEnd = Math.min(end + 1, (Math.floor(next / BLOCK_BYTES) + 1) * BLOCK_BYTES)
		const window: (typeof queue)[number] = { start: next, end: windowEnd, bytes: reader.readRange(next, windowEnd, reads.signal) }

		// A window read ahead may fail before anything awaits it; the pull that takes it sees the failure.
		window.bytes.then(
			bytes => {
				window.arrived = bytes
			},
			() => undefined
		)
		queue.push(window)
		next = windowEnd
	}

	return new ReadableStream<Uint8Array>(
		{
			start(controller) {
				if (position > end) {
					controller.close()
					settle("complete")

					return
				}

				quietEnd = () => {
					if (finished) {
						return
					}

					ended = true
					controller.close()
					settle("released")
				}
				ends?.add(quietEnd)
			},
			async pull(controller) {
				pulls++

				const depth = Math.min(pulls, 1 + readAhead)

				while (queue.length < depth && next <= end) {
					readWindow()
				}

				try {
					const window = queue.shift()

					if (window === undefined) {
						throw new Error("range port body pulled past its end")
					}

					const bytes = await window.bytes

					if (ended) {
						return
					}

					// The windows after it start where it was meant to end.
					if (bytes.length !== window.end - position) {
						throw new Error("range port read came back short")
					}

					position = window.end
					controller.enqueue(bytes)

					if (position > end) {
						controller.close()
						settle("complete")
					}
				} catch (e) {
					// Ended quietly while this read waited: its abort is not the body's failure.
					if (ended) {
						return
					}

					controller.error(e)
					settle("error", e)
				}
			},
			cancel(reason) {
				if (!finished) {
					spares?.keep(
						queue.flatMap(window =>
							window.arrived?.length === window.end - window.start
								? [{ start: window.start, end: window.end, bytes: window.arrived }]
								: []
						)
					)
				}

				reads.abort(reason)
				settle("cancelled")
			}
		},
		{ highWaterMark: 0 }
	)
}

// The "portPreview" kind: the preview route's Range/206 contract (inline under a re-validated Content-Type,
// pieced, sandboxed) with the bytes read through the entry's range port. A port whose serving side went
// away answers 404, the status a lost registration has, so the page registers again.
function handlePortPreview(event: FetchEvent, id: string, pending: PendingPortPreview): Response {
	if (pending.lost) {
		logNotFound(event, id, "portPreview-lost")
		downloads.delete(id)
		reportStreamGone(event, id)

		return notFound(event)
	}

	const inline = isAllowedInlineContentType(pending.contentType)
	const total = pending.size
	const served = servedRange(event.request, total, inline ? previewPieceBytes(pending.contentType, pending.pieceBytes) : null)
	if (served === null) {
		return unsatisfiable(total)
	}

	const done = Promise.withResolvers<boolean>()
	const read = portBody(
		pending.reader,
		served.start,
		served.end,
		pending.readAhead,
		(outcome, delivered, error) => {
			const what = inline ? "preview" : "file"
			const range = { start: served.start, end: served.end, total }

			if (outcome === "error") {
				logStreamFailure(what, id, range, error, delivered)
			} else if (outcome !== "complete" && delivered === 0 && pending.contentType.startsWith("audio/")) {
				logEmptyAudioEnd(id, range, outcome)
			}

			done.resolve(outcome === "complete")
		},
		{
			take: start => takeSpare(pending, start),
			keep: windows => {
				keepSpare(pending, windows)
			}
		},
		pending.ends
	)
	const body = inline ? withHead(event, id, read, served, total, pending.contentType) : read
	// Built BEFORE the stream is counted (see pumpToResponse).
	const response = rangeResponse(
		body,
		served,
		total,
		inline ? { contentType: pending.contentType, disposition: null, sandbox: true } : attachmentHeaders(pending.name)
	)

	pending.streams++
	downloads.beginStream(id)
	// Keeps the worker alive while the browser reads, as pumpToResponse does.
	holdForStream(
		event,
		done.promise
			.then(complete => (complete && inline && served.end === total - 1 ? announceDelivered(id) : undefined))
			.finally(() => {
				downloads.endStream(id)
				pending.streams--
				closePortIfDone(pending)
			})
	)

	return response
}

// The download trigger is a top-level NAVIGATION, so answering it with a body would commit that body as the
// new document and destroy the running app. 204 abandons the navigation instead, leaving the page untouched
// (the registration itself self-heals page-side, see SW_ERROR_NO_CLIENT). Anything else — a media
// element's range fetch — gets the plain 404 its error handling expects.
function notFound(event: FetchEvent): Response {
	return event.request.mode === "navigate" ? new Response(null, { status: 204 }) : new Response("download not found", { status: 404 })
}

const streamGoneAt = new Map<string, number>()

// A media element's range request for `id` found nothing: its page hears so (SW_MSG_STREAM_GONE), at most
// once per id per interval however fast the element retries.
function reportStreamGone(event: FetchEvent, id: string): void {
	if (event.request.mode === "navigate") {
		return
	}

	const now = Date.now()
	const last = streamGoneAt.get(id)

	if (last !== undefined && now - last < SW_STREAM_GONE_INTERVAL_MS) {
		return
	}

	streamGoneAt.set(id, now)

	// Bounded: a long session's ids drop out once the map holds more than a few hundred.
	if (streamGoneAt.size > 256) {
		const oldest = streamGoneAt.keys().next().value

		if (oldest !== undefined) {
			streamGoneAt.delete(oldest)
		}
	}

	event.waitUntil(postToWindows({ type: SW_MSG_STREAM_GONE, id, session: swClient !== null, ...instanceFields }))
}

// Posts `message` to every window client; never rejects.
function postToWindows(message: { type: string } & Record<string, unknown>): Promise<void> {
	return self.clients
		.matchAll({ type: "window" })
		.then(clients => {
			for (const client of clients) {
				client.postMessage(message)
			}
		})
		.catch(() => undefined)
}

// An inline body from byte 0 of a type that may animate, handing its head to the window that asked
// (SW_MSG_PREVIEW_HEAD) as it passes: the page needs no read of its own to tell a still from an animation.
function withHead(
	event: FetchEvent,
	id: string,
	body: ReadableStream<Uint8Array>,
	served: { start: number; end: number },
	total: number,
	contentType: string
): ReadableStream<Uint8Array> {
	const limit = Math.min(SW_PREVIEW_HEAD_BYTES, total)
	const clientId = event.clientId

	if (served.start !== 0 || served.end + 1 < limit || clientId === "" || !previewHeadPosted(contentType)) {
		return body
	}

	return headTap(body, limit, bytes => {
		self.clients
			.get(clientId)
			.then(client => {
				client?.postMessage({ type: SW_MSG_PREVIEW_HEAD, id, bytes }, [bytes.buffer])
			})
			.catch(() => undefined)
	})
}

// An inline response for preview `id` enqueued the file's last byte (SW_MSG_PREVIEW_DELIVERED).
function announceDelivered(id: string): Promise<void> {
	return postToWindows({ type: SW_MSG_PREVIEW_DELIVERED, id })
}

// The "stream" kind: the page's own stream, which only one response can read. Range is ignored and a whole
// 200 answered, never Accept-Ranges, so nothing has reason to probe and come back for more; a later GET of
// a taken stream finds it gone. Content-Length is the entry's size, and heldBackBody ends a failed stream
// short of it, so the browser fails that download rather than keep a damaged file. No Client and no SDK
// call: the page's SDK writes the bytes, and its stop or a failure reaches here as the stream's error.
function handleStreamDownload(event: FetchEvent, id: string, pending: PendingStreamDownload): Response {
	if (pending.taken) {
		return notFound(event)
	}

	pending.taken = true

	// No running progress: the page counts what its SDK writes, and the reporter's heartbeat tells it the worker
	// still streams. The browser's first read is reported (`reading`), and its first bytes (`saving`).
	const stream = reporter.begin(id)
	const held = heldBackBody(
		pending.stream,
		() => {
			stream.reading()
		},
		() => {
			stream.saving()
		}
	)

	// Built BEFORE the stream is counted (see pumpToResponse).
	const response = new Response(held.body, {
		status: 200,
		headers: streamDownloadHeaders(pending.name, pending.size)
	})

	stream.onCancelRequest(() => {
		held.fail(new Error("download cancelled"))
	})
	downloads.beginStream(id)
	// Keeps the worker alive while the browser reads, as pumpToResponse does.
	holdForStream(
		event,
		held.ended
			.then(end => {
				stream.end(end.type === "done" ? end : failedOutcome(end.error, stream.cancelRequested || end.cancelledByBrowser))
			})
			.finally(() => {
				downloads.endStream(id)
			})
	)

	return response
}

// A forced-attachment octet-stream response — the "file" kind's own contract, and the fallback a
// "preview" kind takes when its contentType fails the SW's own re-validation.
function attachmentHeaders(name: string): { contentType: string; disposition: string } {
	return { contentType: "application/octet-stream", disposition: contentDispositionAttachment(name) }
}

// Re-registrations asked for, by id: every request for the id waits on the one ask.
const heals = new Map<string, Promise<boolean>>()

// Asks the page that registered `id` to register it again (SW_MSG_REREGISTER): the window the request came from, or
// every window when it cannot be found. True once one says it did, false when none owns it, none answers in time, or
// the one that does fails.
async function requestRegistration(clientId: string, id: string): Promise<boolean> {
	const asker = clientId === "" ? undefined : await self.clients.get(clientId)
	const targets = asker !== undefined ? [asker] : await self.clients.matchAll({ type: "window" }).catch(() => [])

	if (targets.length === 0) {
		return false
	}

	return await new Promise<boolean>(resolve => {
		const channels: MessageChannel[] = []
		let unknown = 0
		let timer = setTimeout(() => {
			settle(false)
		}, SW_REREGISTER_ANSWER_MS)
		let healing = false

		function settle(ok: boolean): void {
			clearTimeout(timer)

			for (const channel of channels) {
				channel.port1.close()
			}

			resolve(ok)
		}

		for (const target of targets) {
			const channel = new MessageChannel()

			channels.push(channel)
			channel.port1.onmessage = (event: MessageEvent<unknown>) => {
				const data = event.data
				const state = typeof data === "object" && data !== null && "state" in data ? data.state : null

				if (state === "healing" && !healing) {
					healing = true
					clearTimeout(timer)
					timer = setTimeout(() => {
						settle(false)
					}, SW_REREGISTER_DONE_MS)
				} else if (state === "unknown" && ++unknown === targets.length) {
					settle(false)
				} else if (state === "done") {
					settle(typeof data === "object" && data !== null && "ok" in data && data.ok === true)
				}
			}
			target.postMessage({ type: SW_MSG_REREGISTER, id, session: swClient !== null, ...instanceFields }, [channel.port2])
		}
	})
}

// A media range request for an id this worker does not hold (it was stopped and started again since, losing every
// registration and the session): the response waits while the page registers it again, then is served, or answered
// 404 as before.
async function healThenServe(event: FetchEvent, url: URL, id: string): Promise<Response> {
	// Right after a sign-out no page is asked: one that had not heard of it would hand the session back.
	if (justLoggedOut(event.clientId === "" ? null : event.clientId)) {
		return notServed(event, id, "none")
	}

	const startedAt = Date.now()
	let heal = heals.get(id)

	if (heal === undefined) {
		heal = requestRegistration(event.clientId, id)
			.catch(() => false)
			.finally(() => {
				heals.delete(id)
			})
		heals.set(id, heal)
	}

	const healed = await heal
	// Healed, the page logs it; a failure only the worker sees.
	if (!healed && healCap(Date.now())) {
		swLog("info", `re-registration asked id=${logId(id)} healed=false ms=${String(Date.now() - startedAt)}`)
	}

	if (healed) {
		return handleDownload(event, url, false)
	}

	return notServed(event, id, downloads.get(id)?.kind ?? "none")
}

function notServed(event: FetchEvent, id: string, kind: string): Response {
	logNotFound(event, id, kind)
	reportStreamGone(event, id)

	return notFound(event)
}

// `heal`: a media request for an id it does not hold first asks its page to register it again (healThenServe).
function handleDownload(event: FetchEvent, url: URL, heal = true): Response | Promise<Response> {
	const id = decodeURIComponent(url.pathname.slice(SW_DOWNLOAD_PREFIX.length))
	const pending = downloads.get(id)

	if (pending?.kind === "stream") {
		return handleStreamDownload(event, id, pending)
	}

	// Needs no Client: the page's SDK worker reads the bytes.
	if (pending?.kind === "portPreview") {
		return handlePortPreview(event, id, pending)
	}

	const client = swClient
	if (pending === undefined || client === null) {
		if (heal && event.request.mode !== "navigate") {
			return healThenServe(event, url, id)
		}

		return notServed(event, id, pending?.kind ?? "none")
	}

	if (pending.kind === "zip") {
		return handleZipDownload(event, id, pending, client)
	}

	if (pending.kind === "file") {
		return streamFileRange(event, id, pending, client, attachmentHeaders(pending.name), true)
	}

	// "preview": defense-in-depth re-validation — never trust the page's own registration call alone.
	// An unrecognized contentType degrades to the same forced-attachment response as a plain file
	// download rather than ever serving an unvalidated Content-Type inline.
	if (!isAllowedInlineContentType(pending.contentType)) {
		return streamFileRange(event, id, pending, client, attachmentHeaders(pending.name), false)
	}

	return streamFileRange(event, id, pending, client, { contentType: pending.contentType, disposition: null, sandbox: true }, false, true)
}

function isGeneration(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

// Whether a range request for `id` would be served (SW_MSG_PREVIEW_STATUS).
function previewStatus(id: string): PreviewStreamStatus {
	const entry = downloads.peek(id)

	if (entry === undefined) {
		return "missing"
	}

	if (entry.kind === "portPreview") {
		return entry.lost ? "lost" : "present"
	}

	if (entry.kind === "stream") {
		return entry.taken ? "lost" : "present"
	}

	return swClient !== null ? "present" : "lost"
}

// A declared piece size, kept when it is a number (previewPieceBytes clamps it when serving).
function pieceOf(pieceBytes: unknown): { pieceBytes?: number } {
	return typeof pieceBytes === "number" && Number.isFinite(pieceBytes) ? { pieceBytes } : {}
}

function previewBucket(bucket: unknown): string | undefined {
	return bucket === SW_PREVIEW_BUCKET_TRANSIENT || bucket === SW_PREVIEW_BUCKET_PLAYER ? bucket : undefined
}

// A registration is only worth anything with a session Client to stream it: an idle-terminated worker
// restarts with every module global empty, so acking ok there would hand the page a token that can only
// 404 later. Reporting it lets the page re-hand the session over and retry (registerWithSw).
function hasClient(port: MessagePort | null): boolean {
	if (swClient !== null) {
		return true
	}

	port?.postMessage({ ok: false, error: SW_ERROR_NO_CLIENT, ...instanceFields })

	return false
}

// Update policy: no skipWaiting at install — a new worker stays in "waiting" until the page confirms
// the update prompt (register.ts's applyUpdate posts this message). The page posts it only once the
// active worker reports no stream in flight (SW_MSG_ACTIVE_STREAMS), since the count lives there: a
// waiting worker serves no fetch and always counts none. Hence: no install handler at all.
self.addEventListener("message", (event: ExtendableMessageEvent) => {
	const data = event.data as { type?: string } | null
	const type = data?.type

	if (type === SW_MSG_NETWORK) {
		networkChanged()
		return
	}

	// Receiving it restarts the idle timeout by itself (see SW_MSG_KEEPALIVE).
	if (type === SW_MSG_KEEPALIVE) {
		networkChanged()
		holdForKeepalive(event)
		return
	}

	if (type === SW_MSG_CLAIM) {
		event.waitUntil(self.clients.claim())
		return
	}

	if (type === SW_SKIP_WAITING_MESSAGE) {
		void self.skipWaiting()
		return
	}

	const port = event.ports[0] ?? null

	if (type === SW_MSG_BUILD) {
		port?.postMessage({ build: import.meta.env.VITE_BUILD_ID ?? null })
		return
	}

	if (type === SW_MSG_ACTIVE_STREAMS) {
		port?.postMessage({ active: downloads.activeStreams })
		return
	}

	if (type === SW_MSG_DUMP_LOGS) {
		port?.postMessage(log.dump())
		return
	}

	if (type === SW_MSG_WATCH_DOWNLOAD) {
		const id = (event.data as { id: string }).id

		if (port !== null) {
			reporter.attach(id, port, downloads.get(id) !== undefined)
		}
		return
	}

	if (type === SW_MSG_CANCEL_DOWNLOAD) {
		reporter.cancel((event.data as { id: string }).id)
		return
	}

	if (type === SW_MSG_INIT_CLIENT) {
		const { blob, config } = event.data as { blob: SwStringifiedClient; config?: SwClientConfig }

		if (justLoggedOut(sourceClientId(event))) {
			swLog("warn", "session handover refused right after a sign-out")
			port?.postMessage({ ok: false, error: "signed out" })
			return
		}

		// Held by the event, so the worker is not stopped while it compiles the SDK and adopts the session.
		event.waitUntil(
			adoptSwClient(blob, config).then(
				() => {
					ack(port)
				},
				(e: unknown) => port?.postMessage({ ok: false, error: e instanceof Error ? e.message : String(e) })
			)
		)
		return
	}

	if (type === SW_MSG_REGISTER_DOWNLOAD) {
		if (!hasClient(port)) {
			return
		}
		const msg = event.data as { id: string; file: SwAnyFile; name: string; size: number }
		downloads.set(msg.id, { kind: "file", file: msg.file, name: msg.name, size: msg.size })
		ack(port)
		return
	}

	if (type === SW_MSG_REGISTER_ZIP_DOWNLOAD) {
		if (!hasClient(port)) {
			return
		}
		const msg = event.data as { id: string; items: SwZipItem[]; name: string }
		downloads.set(msg.id, { kind: "zip", items: msg.items, name: msg.name })
		ack(port)
		return
	}

	// Needs no Client: the page streams the bytes.
	if (type === SW_MSG_REGISTER_STREAM_DOWNLOAD) {
		const msg = event.data as { id: string; name: string; size: unknown; stream: unknown }

		if (!(msg.stream instanceof ReadableStream)) {
			port?.postMessage({ ok: false, error: "no stream" })
			return
		}

		downloads.set(msg.id, {
			kind: "stream",
			stream: msg.stream as ReadableStream<Uint8Array>,
			name: msg.name,
			size: typeof msg.size === "number" && Number.isSafeInteger(msg.size) && msg.size >= 0 ? msg.size : null,
			taken: false
		})
		ack(port)
		return
	}

	if (type === SW_MSG_REGISTER_PREVIEW) {
		if (!hasClient(port)) {
			return
		}
		const msg = event.data as {
			id: string
			file: SwAnyFile
			name: string
			size: number
			contentType: string
			bucket?: unknown
			pieceBytes?: unknown
		}
		downloads.set(
			msg.id,
			{
				kind: "preview",
				file: msg.file,
				name: msg.name,
				size: msg.size,
				contentType: msg.contentType,
				...pieceOf(msg.pieceBytes)
			},
			previewBucket(msg.bucket)
		)
		ack(port)
		return
	}

	// Needs no Client: the bytes come through the transferred range port.
	if (type === SW_MSG_REGISTER_PORT_PREVIEW) {
		const msg = event.data as {
			id?: unknown
			name?: unknown
			size?: unknown
			contentType?: unknown
			bucket?: unknown
			port?: unknown
			generation?: unknown
			readAhead?: unknown
			pieceBytes?: unknown
		}

		if (!(msg.port instanceof MessagePort)) {
			port?.postMessage({ ok: false, error: "no port" })
			return
		}

		if (
			typeof msg.id !== "string" ||
			typeof msg.name !== "string" ||
			typeof msg.contentType !== "string" ||
			typeof msg.size !== "number" ||
			!Number.isSafeInteger(msg.size) ||
			msg.size < 0 ||
			(msg.generation !== undefined && !isGeneration(msg.generation)) ||
			(msg.readAhead !== undefined && typeof msg.readAhead !== "boolean")
		) {
			msg.port.close()
			port?.postMessage({ ok: false, error: "invalid registration" })
			return
		}

		const generation = isGeneration(msg.generation) ? msg.generation : null

		// Behind a newer registration of the id, or a release that covered it: its port is already dead.
		if (generation !== null && !portGenerations.admit(msg.id, generation)) {
			msg.port.close()
			port?.postMessage({ ok: false, error: SW_ERROR_SUPERSEDED })
			return
		}

		const entry: PendingPortPreview = {
			kind: "portPreview",
			reader: rangePortReader(msg.port),
			generation,
			readAhead: msg.readAhead === false ? 0 : PORT_READ_AHEAD,
			name: msg.name,
			size: msg.size,
			contentType: msg.contentType,
			...pieceOf(msg.pieceBytes),
			lost: false,
			streams: 0,
			dropped: false,
			ends: new Set()
		}

		entry.reader.onLost(() => {
			entry.lost = true
			dropSpare(entry)
		})
		downloads.set(msg.id, entry, previewBucket(msg.bucket))
		ack(port)
		return
	}

	// Only a preview's entry: a download's id never reaches this message. A generation also refuses any port
	// registration of the id up to it still on its way, and spares one newer than it.
	if (type === SW_MSG_RELEASE_PREVIEW) {
		const { id, generation } = event.data as { id?: unknown; generation?: unknown }

		if (typeof id !== "string") {
			return
		}

		const released = isGeneration(generation) ? generation : null
		const entry = downloads.peek(id)

		if (released !== null) {
			portGenerations.retire(id, released)
		}

		if (
			entry?.kind === "preview" ||
			(entry?.kind === "portPreview" && (released === null || entry.generation === null || entry.generation <= released))
		) {
			downloads.delete(id)

			// Its page has let go: a response still open ends where it stands, as a finished body (an errored one is
			// reported as a failed load by Firefox), and the port closes once the last has.
			if (entry.kind === "portPreview") {
				for (const quiet of [...entry.ends]) {
					quiet()
				}
			}
		}
		return
	}

	// Answered from the registry alone: no port read, no SDK call.
	if (type === SW_MSG_PREVIEW_STATUS) {
		const id = (event.data as { id?: unknown }).id

		port?.postMessage({ status: typeof id === "string" ? previewStatus(id) : "missing", ...instanceFields })
		return
	}

	if (type === SW_MSG_LOGOUT) {
		// Logout must leave no decrypted key material resident in the worker: free the reconstructed
		// Client and drop every pending download (each holds a decrypted AnyFile/AnyItemWithContext). The
		// page sends this before its reload; the SW keeps running independently of that navigation, so the
		// wipe lands regardless of reload timing. A stream still running keeps its Client until it ends.
		const previous = swClient

		// A sign-in finishing an interrupted sign-out's wipes (`refuse: false`) comes from a page about to hand a new
		// session over: nothing to refuse there.
		if ((event.data as { refuse?: unknown }).refuse !== false) {
			const sender = sourceClientId(event)

			recordSignedOut(sender === null ? [] : [sender])
			event.waitUntil(
				self.clients
					.matchAll({ type: "window", includeUncontrolled: true })
					.then(windows => {
						recordSignedOut(windows.map(window => window.id))
					})
					.catch(() => undefined)
			)
		}

		logoutEpoch++
		swClient = null
		downloads.clear()
		reporter.clear()
		retireClient(previous)
		ack(port)
	}
})

// Claims the page that installed it without holding activation on the claim. Firefox cannot finish a claim
// while a page worker is blocked in Atomics.wait, which the SDK's idle wasm threads always are; waited on,
// the worker stays "activating" (about a minute, until Firefox kills it) and every fetch and worker load
// meanwhile, the SDK's included, waits on it.
self.addEventListener("activate", () => {
	void self.clients.claim()
})

self.addEventListener("fetch", event => {
	const url = new URL(event.request.url)

	// Scope to a same-origin GET: a controlled client's cross-origin requests also route through this
	// worker, and only our own origin's GET should ever receive a synthetic response.
	if (url.origin !== self.location.origin || event.request.method !== "GET") {
		return
	}

	if (url.pathname === "/__sw/version") {
		event.respondWith(
			new Response(JSON.stringify({ v: SW_PROTOCOL_VERSION, build: import.meta.env.VITE_BUILD_ID, ...instanceFields }), {
				headers: { "Content-Type": "application/json" }
			})
		)
		return
	}

	// A plain navigation to this route (NOT an `<a download>` — the download attribute makes the browser
	// fetch via its download manager, bypassing the SW) is intercepted here; the attachment response
	// turns it into the file save. A `<video>`/`<audio>`/`<img src>` subresource fetch (never a
	// navigation) and its own Range probes/seeks hit the same handler and the same route prefix — only
	// the registered PendingDownload's own `kind` decides attachment vs. inline.
	if (url.pathname.startsWith(SW_DOWNLOAD_PREFIX)) {
		networkChanged()
		event.respondWith(handleDownload(event, url))
	}
})
