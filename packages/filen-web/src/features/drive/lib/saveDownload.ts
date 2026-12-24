import type { AnyFile, AnyItemWithContext } from "@filen/sdk-rs"
import { isAbortError } from "@filen/shared"
import { transferById, useTransfersStore } from "@/features/transfers/store/useTransfersStore"
import { onSessionEpoch } from "@/lib/sdk/sessionEpoch"
import { sessionHandoff } from "@/lib/sdk/sessionHandoff"
import { sdkApi } from "@/lib/sdk/client"
import {
	DOWNLOAD_NEEDS_RELOAD,
	DOWNLOAD_SAVE_FAILED,
	DOWNLOAD_STALLED,
	DOWNLOAD_WORKER_UNAVAILABLE,
	ErrorWithDTO,
	asErrorDTO,
	errorLogText,
	plainErrorDTO
} from "@/lib/sdk/errors"
import { allowNextUnload } from "@/lib/unloadGuard"
import { pipeWorkerToSink } from "@/lib/pipeWorkerToSink"
import {
	SW_DOWNLOAD_PREFIX,
	SW_DOWNLOAD_STALL_MS,
	SW_ERROR_NO_CLIENT,
	SW_KEEPALIVE_MS,
	SW_MSG_CANCEL_DOWNLOAD,
	SW_MSG_INIT_CLIENT,
	SW_MSG_KEEPALIVE,
	SW_MSG_LOGOUT,
	SW_MSG_REGISTER_DOWNLOAD,
	SW_MSG_REGISTER_STREAM_DOWNLOAD,
	SW_MSG_REGISTER_ZIP_DOWNLOAD,
	SW_MSG_WATCH_DOWNLOAD,
	SW_REQUEST_TIMEOUT_MS,
	SW_INIT_CLIENT_TIMEOUT_MS,
	SW_CONTROL_TIMEOUT_MS,
	type SwDownloadStatus
} from "@/lib/sw/protocol"
import { awaitTakeover, controllerIsCurrent, knownControllerProtocolVersion } from "@/lib/sw/register"
import { withSwFailureLog } from "@/lib/sw/downloadFailureLog"
import { log } from "@/lib/log"
import { noteSwInstance } from "@/lib/sw/instance"

// The disk mechanism a download writes to, picked once per saveDownload() call by capability —
// callers (features/drive/lib/download.ts) branch on `kind`, never on the browser directly. FSA carries a
// real writable sink; the SW branch carries just enough (an opaque token + the virtual URL) for
// triggerSwDownload to register the concrete file against it once one is known.
export interface FsaSaveTarget {
	kind: "fsa"
	handle: FileSystemFileHandle
	writable: FileSystemWritableFileStream
}

export interface SwSaveTarget {
	kind: "sw"
	id: string
	url: string
	name: string
}

export type SaveTarget = FsaSaveTarget | SwSaveTarget

// Chromium-only feature detect — Firefox/Safari fall through to the SW route in saveDownload below.
export function isFsaAvailable(): boolean {
	return typeof window.showSaveFilePicker === "function"
}

// showSaveFilePicker() rejects with a DOMException named "AbortError" when the user dismisses the
// save dialog without choosing a location — that is a deliberate no-op, never an error toast.
// isAbortError's duck-typed name check also recognizes a plain `{name: "AbortError"}` test double.
export function isPickerCancelled(e: unknown): boolean {
	return isAbortError(e)
}

export async function pickFsaTarget(suggestedName: string): Promise<FsaSaveTarget> {
	const picker = window.showSaveFilePicker

	if (picker === undefined) {
		throw new Error("File System Access is not available")
	}

	const handle = await picker({ suggestedName })
	const writable = await handle.createWritable()

	return { kind: "fsa", handle, writable }
}

// Picking a location already created the file, emptying one the user chose to overwrite, and aborting
// the write only drops the browser's swap copy. A download that fails or is cancelled therefore
// deletes the file too, rather than leaving an empty one behind. Best effort: remove() is Chromium
// 110+ and fails while a writer still holds the file, so the write is aborted first. Once per target.
const discardedTargets = new WeakSet<FsaSaveTarget>()

export async function discardPickedFile(target: FsaSaveTarget): Promise<void> {
	if (discardedTargets.has(target)) {
		return
	}

	discardedTargets.add(target)

	await target.writable.abort().catch(() => undefined)
	await target.handle.remove?.().catch(() => undefined)
}

// Saves a fully-buffered blob via a transient anchor. The object URL is revoked after a delay so the
// browser has grabbed the download before it is released (an immediate revoke cancels the save in some
// browsers).
export function saveBlob(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob)
	const anchor = document.createElement("a")

	anchor.href = url
	anchor.download = name
	document.body.appendChild(anchor)
	anchor.click()
	anchor.remove()

	setTimeout(() => {
		URL.revokeObjectURL(url)
	}, 10_000)
}

// What the picked file's writable or handle rejects with when the file itself cannot take the bytes: it changed on
// disk since the write began (InvalidStateError, e.g. a sync app or scanner touched it), it was removed or cannot be
// written (NotFoundError, NoModificationAllowedError, NotReadableError), or the disk is full (QuotaExceededError).
// Only meaningful for the picked file's own calls: other APIs use these names for unrelated failures.
const SAVE_FAILURE_NAMES: ReadonlySet<string> = new Set([
	"InvalidStateError",
	"NoModificationAllowedError",
	"NotReadableError",
	"NotFoundError",
	"QuotaExceededError"
])

function isPickedFileFailure(e: unknown): e is DOMException {
	return e instanceof DOMException && SAVE_FAILURE_NAMES.has(e.name)
}

// The browser's own text stays the message, for the logs; the kind is what the user reads.
export function asPickedFileFailure(e: unknown): unknown {
	return isPickedFileFailure(e) ? new ErrorWithDTO(plainErrorDTO(`${e.name}: ${e.message}`, DOWNLOAD_SAVE_FAILED)) : e
}

// The row Cancel and pause of each picked-file write still running, by transfer id: the SDK forgets a transfer once
// its call returns, so one arriving while the file is committed or reopened for the retry reaches only this.
interface PickedFileWrite {
	cancelled: boolean
	paused: boolean
}

const pickedFileWrites = new Map<string, PickedFileWrite>()

export function notePickedFileCancel(transferId: string): void {
	const write = pickedFileWrites.get(transferId)

	if (write !== undefined) {
		write.cancelled = true
	}
}

export function notePickedFilePaused(transferId: string, paused: boolean): void {
	const write = pickedFileWrites.get(transferId)

	if (write !== undefined) {
		write.paused = paused
	}
}

function cancelledError(): ErrorWithDTO {
	return new ErrorWithDTO(plainErrorDTO("cancelled", "Cancelled"))
}

function stalledError(): ErrorWithDTO {
	return new ErrorWithDTO(plainErrorDTO("the download stopped responding", DOWNLOAD_STALLED))
}

// Runs `write` into the picked file, discarding the file if it fails. A file that changed on disk since the write
// began (InvalidStateError, mostly at the commit) is written once more into a fresh writable of the same handle, with
// no picker: `onRetry` runs first, so the caller restarts its progress. `write` must settle only once whatever
// produces its bytes has settled, so the retry's producer is the only one running. `transferId` lets the row's
// Cancel and pause reach the write between the two attempts.
export async function writeToPickedFile(
	target: FsaSaveTarget,
	write: (writable: FileSystemWritableFileStream) => Promise<void>,
	options: { transferId?: string; onRetry?: () => void } = {}
): Promise<void> {
	const { transferId, onRetry } = options
	const state: PickedFileWrite = { cancelled: false, paused: false }

	if (transferId !== undefined) {
		pickedFileWrites.set(transferId, state)
	}

	try {
		try {
			await write(target.writable)

			return
		} catch (e) {
			if (!(e instanceof DOMException && e.name === "InvalidStateError")) {
				throw e
			}
		}

		await target.writable.abort().catch(() => undefined)
		target.writable = await target.handle.createWritable()

		if (state.cancelled) {
			throw cancelledError()
		}

		onRetry?.()

		const retried = write(target.writable)

		// Its bytes start unpaused: a pause made since the first attempt ended is applied to them.
		if (state.paused && transferId !== undefined) {
			void sdkApi.pauseTransfer(transferId)
		}

		await retried
	} catch (e) {
		await discardPickedFile(target)

		throw asPickedFileFailure(e)
	} finally {
		if (transferId !== undefined && pickedFileWrites.get(transferId) === state) {
			pickedFileWrites.delete(transferId)
		}
	}
}

// Writes a buffer already in memory to the picked file. The buffer is only read, never detached.
export function writeBytesToPickedFile(target: FsaSaveTarget, bytes: Uint8Array, transferId?: string): Promise<void> {
	return writeToPickedFile(
		target,
		async writable => {
			await writable.write(bytes as Uint8Array<ArrayBuffer>)
			await writable.close()
		},
		transferId === undefined ? {} : { transferId }
	)
}

// Streams a worker's output into the picked file (writeToPickedFile).
export function pipeToPickedFile(
	target: FsaSaveTarget,
	run: (transferred: WritableStream<Uint8Array>) => Promise<void>,
	options: { transferId?: string; onRetry?: () => void } = {}
): Promise<void> {
	return writeToPickedFile(target, writable => pipeWorkerToSink(writable, run, isPickedFileFailure), options)
}

// One MessageChannel round trip to the active service worker: post `{type, ...payload}` with the
// channel's port2 transferred, resolve/reject on its single ack (`{ok: true}` / `{ok: false, error}`)
// — the exact reply shape sw.ts's own message listener posts back for SW_MSG_INIT_CLIENT and
// SW_MSG_REGISTER_DOWNLOAD. The port is closed on every outcome, timeout included, so a wedged worker
// can't stall a download behind an unresolvable promise. `transfer` moves anything else the payload holds.
export function sendToSw(
	target: ServiceWorker,
	type: string,
	payload: Record<string, unknown>,
	transfer: readonly Transferable[] = [],
	timeoutMs: number = SW_REQUEST_TIMEOUT_MS
): Promise<void> {
	return new Promise((resolve, reject) => {
		const channel = new MessageChannel()
		const timeout = setTimeout(() => {
			close()
			reject(new ErrorWithDTO(plainErrorDTO("service worker did not respond", DOWNLOAD_WORKER_UNAVAILABLE)))
		}, timeoutMs)

		function close(): void {
			clearTimeout(timeout)
			channel.port1.close()
		}

		channel.port1.onmessage = (event: MessageEvent<{ ok: boolean; error?: string }>) => {
			close()
			noteSwInstance(event.data)

			if (event.data.ok) {
				resolve()
			} else {
				// The worker's own text stays the message, for the logs; the kind is what the user reads.
				reject(new ErrorWithDTO(plainErrorDTO(event.data.error ?? "service worker request failed", DOWNLOAD_WORKER_UNAVAILABLE)))
			}
		}

		target.postMessage({ type, ...payload }, [channel.port2, ...transfer])
	})
}

export async function activeServiceWorker(): Promise<ServiceWorker> {
	const registration = await navigator.serviceWorker.ready
	const target = registration.active

	if (target === null) {
		throw new ErrorWithDTO(plainErrorDTO("no active service worker", DOWNLOAD_WORKER_UNAVAILABLE))
	}

	return target
}

// Hands the current session's StringifiedClient to the SW so it can reconstruct its own trimmed
// Client (sw.ts's adoptSwClient) — memoized until the session or its transfer preset changes, so a batch of
// downloads only pays for one handoff. A failed attempt clears the memo so the next call retries instead of
// permanently wedging every future download behind one transient failure.
let swClientReady: Promise<void> | null = null

function needsReloadError(): ErrorWithDTO {
	return new ErrorWithDTO(plainErrorDTO("downloads need the page reloaded", DOWNLOAD_NEEDS_RELOAD))
}

async function initSwClient(): Promise<void> {
	// Until this app's worker has taken over (the first load after an update, or after the previous web app's), the
	// page is still controlled by an older one: it would answer the handoff wrongly and must not receive the session.
	if (!(await controllerIsCurrent())) {
		throw needsReloadError()
	}

	// The SW's client runs every download FSA cannot, so it gets the transfer preset this page applied.
	const { blob, config } = await sessionHandoff()
	const target = await activeServiceWorker()

	await sendToSw(target, SW_MSG_INIT_CLIENT, { blob, config }, [], SW_INIT_CLIENT_TIMEOUT_MS)
}

export function ensureSwClientReady(): Promise<void> {
	// Logged once per handoff, however many downloads wait on it.
	swClientReady ??= withSwFailureLog("handoff", initSwClient).catch((e: unknown) => {
		swClientReady = null

		throw e
	})

	return swClientReady
}

// The transfer preset or the session (a password change's new API key) changed: the next download hands the session
// over again, so the service worker's client is built with the new one (handoffs read it when they send). Downloads
// running keep their client.
export function forgetSwClientHandoff(): void {
	swClientReady = null
}

onSessionEpoch(forgetSwClientHandoff)

// The single registration seam for every SW-served route (download, zip, preview). It also heals the
// one failure the page cannot otherwise see: a service worker is terminated whenever it goes idle and
// restarts with empty module globals, so the session Client handed over once per tab is gone while the
// memo above still says it isn't. The worker reports that as SW_ERROR_NO_CLIENT instead of a hollow ok
// — re-hand the session over and retry once, so the download/preview just works instead of 404ing.
export async function registerWithSw(type: string, payload: Record<string, unknown>): Promise<void> {
	const handoff = ensureSwClientReady()

	await handoff

	try {
		await sendToSw(await activeServiceWorker(), type, payload)
	} catch (e) {
		if (!(e instanceof Error) || e.message !== SW_ERROR_NO_CLIENT) {
			throw e
		}

		// Only the first of several concurrent registrations invalidates the memo; the rest await whatever
		// re-init it started, so one restart never triggers several handoffs (each frees the previous
		// Client, which a stream started in between would be holding).
		const first = swClientReady === handoff

		if (first) {
			swClientReady = null
		}

		const startedAt = Date.now()
		// One line per registration that met a worker without its session: how the handover again went, and how long.
		const outcome = (ok: boolean): string =>
			`registration found no session client type=${type} rehandoff=${first ? "sent" : "joined"} ok=${String(ok)} ms=${String(Date.now() - startedAt)}`

		try {
			await ensureSwClientReady()
			await sendToSw(await activeServiceWorker(), type, payload)
		} catch (retryError) {
			log.warn("sw", `${outcome(false)} err=${errorLogText(asErrorDTO(retryError))}`)

			throw retryError
		}

		log.info("sw", outcome(true))
	}
}

// Tells the controlling service worker to drop this session's decrypted key material (its
// reconstructed Client + every pending download) at logout, and forgets the handoff memo
// so a later sign-in re-inits a fresh client. Targets `controller` (never `navigator.serviceWorker.ready`,
// which blocks forever when no worker controls the page — e.g. dev, or before the first activation)
// and never lets a dead-but-registered worker's missing or failed ack wedge sign-out: the imminent
// reload tears the worker down regardless, so a lost ack is not fatal.
// `refuse: false` (a sign-in, or the boot after a sign-out, redoing its wipes from a fresh page): the worker does not refuse
// this page's own session handover that follows.
export async function wipeSwClient({ refuse = true }: { refuse?: boolean } = {}): Promise<void> {
	swClientReady = null

	if (!("serviceWorker" in navigator)) {
		return
	}

	const target = navigator.serviceWorker.controller

	if (target === null) {
		return
	}

	await Promise.race([
		sendToSw(target, SW_MSG_LOGOUT, refuse ? {} : { refuse: false }).catch(() => undefined),
		new Promise<void>(resolve => {
			setTimeout(resolve, 1000)
		})
	])
}

export function swTarget(suggestedName: string): SwSaveTarget {
	const id = crypto.randomUUID()

	return { kind: "sw", id, url: `${SW_DOWNLOAD_PREFIX}${id}`, name: suggestedName }
}

async function prepareSwTarget(suggestedName: string): Promise<SwSaveTarget> {
	await ensureSwClientReady()

	return swTarget(suggestedName)
}

// FSA branch MUST run synchronously off the calling user gesture (no await before
// showSaveFilePicker) — callers invoke this directly inside a click handler, never behind an
// already-awaited step. SW branch has no such constraint (no native picker involved).
export async function saveDownload(suggestedName: string): Promise<SaveTarget> {
	if (isFsaAvailable()) {
		return pickFsaTarget(suggestedName)
	}

	return prepareSwTarget(suggestedName)
}

// saveDownload for bytes the page streams itself (triggerSwStreamDownload): the service worker only pipes
// them, so it is handed no session. Same synchronous-picker rule. Rejects with DownloadNeedsReload when the
// worker controlling the page cannot take the stream (assertSwStreamable).
export async function saveStreamDownload(suggestedName: string): Promise<SaveTarget> {
	if (isFsaAvailable()) {
		return pickFsaTarget(suggestedName)
	}

	await assertSwStreamable()

	return swTarget(suggestedName)
}

let streamsTransferable: boolean | null = null

// Whether a ReadableStream can be posted to the service worker (transferable streams), which the SW path
// of triggerSwStreamDownload needs. Probed once.
export function canTransferStreams(): boolean {
	if (streamsTransferable === null) {
		try {
			const probe = new ReadableStream()

			structuredClone(probe, { transfer: [probe] })
			streamsTransferable = true
		} catch {
			streamsTransferable = false
		}
	}

	return streamsTransferable
}

// Whether bytes the page streams itself can save through the service worker (triggerSwStreamDownload): this app's
// worker of this page's protocol controls the page and a stream can be posted to it. The controller's version is
// asked once per controller (controllerIsCurrent), and the stream download reuses that answer. While this app's
// worker is still taking over (from no controller or the previous web app's), its takeover is awaited, briefly,
// rather than leaving the capped in-memory save.
export async function canStreamToSw(): Promise<boolean> {
	if (!("serviceWorker" in navigator) || !canTransferStreams()) {
		return false
	}

	const before = navigator.serviceWorker.controller

	if (before !== null && (await controllerIsCurrent())) {
		return true
	}

	await awaitTakeover(SW_CONTROL_TIMEOUT_MS)

	// Only a new controller is asked again: the one already answered keeps its answer.
	const after = navigator.serviceWorker.controller

	if (after !== null && after !== before && (await controllerIsCurrent())) {
		return true
	}

	log.info("sw-download", `stream unavailable: controller not current protocol=${String(knownControllerProtocolVersion() ?? "?")}`)

	return false
}

// The row's Cancel for a download the service worker streams: the page's own SDK isn't running it, so
// cancelTransfers (features/transfers/lib/control.ts) asks here first. Keyed by transfer id.
const swDownloadCancels = new Map<string, () => void>()

// True when the transfer is a service-worker download, whose cancel has now been sent.
export function cancelSwDownload(transferId: string): boolean {
	const cancel = swDownloadCancels.get(transferId)

	cancel?.()

	return cancel !== undefined
}

// One timer for every streaming download and mounted player, however many: each holds a reference until
// it lets go. Each tick goes to the worker controlling the page then: an update activated since the hold
// began retired the one it started with. `fallback` is for a page no worker controls.
let keepAliveHolds = 0
let keepAliveTimer: ReturnType<typeof setInterval> | undefined

export function holdWorkerAlive(fallback: ServiceWorker | null): () => void {
	keepAliveHolds++

	if (keepAliveHolds === 1) {
		keepAliveTimer = setInterval(() => {
			const target = navigator.serviceWorker.controller ?? fallback

			target?.postMessage({ type: SW_MSG_KEEPALIVE })
		}, SW_KEEPALIVE_MS)
	}

	let held = true

	return () => {
		if (!held) {
			return
		}

		held = false
		keepAliveHolds--

		if (keepAliveHolds === 0) {
			clearInterval(keepAliveTimer)
		}
	}
}

// An uncontrolled page (after a hard reload) would send a download's navigation to the network, which
// answers it with the app itself in place of a file.
export function assertSwControlled(): void {
	if (navigator.serviceWorker.controller === null) {
		throw needsReloadError()
	}
}

// A stream the page produces goes only to this app's worker of this page's protocol (controllerIsCurrent, as a
// drive download's handoff checks): an older one, or the previous web app's, answers the registration wrongly.
export function assertSwStreamable(): Promise<void> {
	return withSwFailureLog("streamable", async () => {
		assertSwControlled()

		if (!(await controllerIsCurrent())) {
			throw needsReloadError()
		}
	})
}

// Until a download's first byte has reached the browser, the page's next navigation cancels it, so the downloads
// navigate one after another. How long a navigated download that has no byte yet (a large zip being prepared, a chunk
// the SDK retries) may hold up the next one: past it, the next one's navigation may end it, which then reads as a failure.
export const SW_DOWNLOAD_TURN_MS = 60_000

let lastTurn: Promise<void> = Promise.resolve()
// Counts the download navigations, so a download can tell that a later one followed its own.
let navigations = 0

interface DownloadTurn {
	granted: Promise<void>
	// Lets the next one go once this one's turn came; safe to call before that, and more than once.
	pass: () => void
}

function takeDownloadTurn(): DownloadTurn {
	const granted = lastTurn
	const { promise: passed, resolve: pass } = Promise.withResolvers<undefined>()

	lastTurn = granted.then(() => passed)

	return {
		granted,
		pass: () => {
			pass(undefined)
		}
	}
}

interface SwDownloadRun {
	save: SwSaveTarget
	transferId: string
	// Makes the download known to the worker, once its turn has come: a worker stopped while it waited has lost
	// everything registered before.
	register: () => Promise<void>
	onProgress: (bytes: number, total: number | null) => void
	// Also stops what produces the bytes, when the page does.
	onCancel?: (() => void) | undefined
	// The browser reads the download (a stream download's `reading` report).
	onReading?: (() => void) | undefined
	// Aborted once nothing produces the bytes any more: a download not yet navigated to is dropped, with its reason.
	signal?: AbortSignal | undefined
}

// Registers a download at its turn, navigates to it and settles as it ends. The row's Cancel works throughout: before
// the navigation it ends this at once and nothing navigates (a session handover under way still completes, for the
// others waiting on it), after it the worker stops the stream and reports the end. The worker is kept alive
// (SW_MSG_KEEPALIVE) meanwhile.
async function runSwDownload(run: SwDownloadRun): Promise<void> {
	const { save, transferId, signal } = run
	const releaseWorker = holdWorkerAlive(navigator.serviceWorker.controller)
	const turn = takeDownloadTurn()
	const dropped = new AbortController()
	const drop = (reason: unknown): void => {
		dropped.abort(reason)
	}
	const whenDropped = new Promise<never>((_resolve, reject) => {
		dropped.signal.addEventListener("abort", () => {
			reject(dropped.signal.reason as Error)
		})
	})
	const navigated: { target: ServiceWorker | null } = { target: null }
	const cancel = (): void => {
		drop(cancelledError())
		turn.pass()
		navigated.target?.postMessage({ type: SW_MSG_CANCEL_DOWNLOAD, id: save.id })
		run.onCancel?.()
	}
	const onAbort = (): void => {
		drop(signal?.reason)
	}

	swDownloadCancels.set(transferId, cancel)
	signal?.addEventListener("abort", onAbort)

	if (signal?.aborted === true) {
		onAbort()
	}

	try {
		await Promise.race([turn.granted, whenDropped])
		await Promise.race([run.register(), whenDropped])
		assertSwControlled()

		const target = await Promise.race([activeServiceWorker(), whenDropped])

		// A drop since that settled.
		dropped.signal.throwIfAborted()
		// From here the stream's own end tells how a producer that gave up ended it.
		signal?.removeEventListener("abort", onAbort)
		navigated.target = target
		await navigateAndWatch(run, target, turn, dropped.signal)
	} finally {
		signal?.removeEventListener("abort", onAbort)
		turn.pass()
		releaseWorker()

		if (swDownloadCancels.get(transferId) === cancel) {
			swDownloadCancels.delete(transferId)
		}
	}
}

// Starts a registered download and settles when the service worker reports how it ended: the browser's
// download manager owns the save from the navigation on, so without this a failed or cancelled download
// would read as finished. Rejects with the reported ErrorDTO (kind "Cancelled" for a cancel from the row
// or from the browser's own download UI), or once the worker has been silent for SW_DOWNLOAD_STALL_MS — it
// repeats its progress while streaming, so silence means the browser terminated it.
function navigateAndWatch(run: SwDownloadRun, target: ServiceWorker, turn: DownloadTurn, dropped: AbortSignal): Promise<void> {
	const { save, transferId } = run
	const channel = new MessageChannel()
	const navigation = ++navigations

	const outcome = new Promise<void>((resolve, reject) => {
		const turnEnd = setTimeout(turn.pass, SW_DOWNLOAD_TURN_MS)
		// Whether the browser has bytes of it, so that no later navigation cancels it.
		let saving = false
		let stall: ReturnType<typeof setTimeout> | undefined

		function finish(): void {
			clearTimeout(turnEnd)
			clearTimeout(stall)
			channel.port1.close()
		}

		function armStall(): void {
			clearTimeout(stall)
			stall = setTimeout(() => {
				finish()
				// Cancelled before the browser ever asked the worker for it, there is nothing left to report the end.
				reject(dropped.aborted ? cancelledError() : stalledError())
			}, SW_DOWNLOAD_STALL_MS)
		}

		channel.port1.onmessage = (event: MessageEvent<SwDownloadStatus>) => {
			const status = event.data

			if (status.type === "progress") {
				armStall()

				if (!saving && status.saving === true) {
					saving = true
					turn.pass()
				}

				run.onProgress(status.bytes, status.total)

				const next = status.retry ?? null
				const store = useTransfersStore.getState()

				// Changes only, against the row's own state: the worker repeats its status while it streams.
				if (next !== (transferById(store.transfers, transferId)?.retryState ?? null)) {
					store.setProgressMany({}, { [transferId]: next })
				}

				return
			}

			if (status.type === "reading") {
				armStall()
				run.onReading?.()

				return
			}

			finish()

			if (status.type === "done") {
				resolve()
			} else if (status.error.kind === "Cancelled" && !dropped.aborted && !saving && navigations !== navigation) {
				// A later download's navigation ended it, not the user.
				reject(stalledError())
			} else {
				reject(new ErrorWithDTO(status.error))
			}
		}

		armStall()
	})

	target.postMessage({ type: SW_MSG_WATCH_DOWNLOAD, id: save.id }, [channel.port2])

	// Starts a download, not a page change: the leave-page prompt must stay out of it.
	allowNextUnload()
	window.location.href = save.url

	return outcome
}

// Finalizes a "sw" SaveTarget once the concrete file is known: registers it against the token
// saveDownload minted (SW_MSG_REGISTER_DOWNLOAD), then triggers a PLAIN navigation — never `<a
// download>`, which bypasses the controlling service worker entirely (verified empirically: the
// download attribute routes the request through the browser's own download manager, never through
// this origin's SW). The SW's Content-Disposition: attachment response turns the navigation into a
// browser-native file save without actually leaving the page.
export async function triggerSwDownload(
	file: AnyFile,
	save: SwSaveTarget,
	transferId: string,
	onProgress: (bytes: number) => void
): Promise<void> {
	await withSwFailureLog("file", async () => {
		await runSwDownload({
			save,
			transferId,
			register: () => registerWithSw(SW_MSG_REGISTER_DOWNLOAD, { id: save.id, file, name: save.name, size: Number(file.size) }),
			onProgress: bytes => {
				onProgress(bytes)
			}
		})
	})
}

// Zip flavor of triggerSwDownload above — same registration-then-plain-navigation shape, just a
// different message type and no `size` (a zip's total isn't known until the SW streams it).
export async function triggerSwZipDownload(
	items: AnyItemWithContext[],
	save: SwSaveTarget,
	transferId: string,
	onProgress: (bytesWritten: number, totalBytes: number | null) => void
): Promise<void> {
	await withSwFailureLog("zip", async () => {
		await runSwDownload({
			save,
			transferId,
			register: () => registerWithSw(SW_MSG_REGISTER_ZIP_DOWNLOAD, { id: save.id, items, name: save.name }),
			onProgress
		})
	})
}

// The page's own bytes (an archive entry the page's SDK reads, an archive the page writes) saved through the
// service worker: `readable` moves to the worker, which only pipes it into the navigation's response,
// Content-Length `size` (none when null: bytes made as they stream). Settles as the worker reports the download;
// `onCancel` is the row's Cancel for the producer. `onStarted` runs once the browser reads the download. A `signal`
// aborted while the download still waits for its turn drops it: its producer gave up.
export async function triggerSwStreamDownload(
	save: SwSaveTarget,
	transferId: string,
	readable: ReadableStream<Uint8Array>,
	size: number | null,
	onCancel: () => void,
	onStarted?: () => void,
	signal?: AbortSignal
): Promise<void> {
	await withSwFailureLog("stream", async () => {
		await runSwDownload({
			save,
			transferId,
			register: async () => {
				await assertSwStreamable()
				await sendToSw(
					await activeServiceWorker(),
					SW_MSG_REGISTER_STREAM_DOWNLOAD,
					{ id: save.id, name: save.name, size, stream: readable },
					[readable]
				)
			},
			onProgress: () => undefined,
			onCancel,
			onReading: onStarted,
			signal
		})
	})
}
