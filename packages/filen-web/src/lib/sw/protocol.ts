import type { ErrorDTO } from "@/lib/sdk/errors"
import type { TransferRetryState } from "@filen/shared/transferRetry"

// Single source of truth for the service worker's own contract — the version it reports at
// `/__sw/version` (bump on any change to sw.ts's runtime behavior, never on app/feature versioning)
// and the message types + route prefixes it understands. Imported by both sw.ts and register.ts;
// that import is the only edge between them.
export const SW_PROTOCOL_VERSION = 21

// Shared so the page side (register.ts's applyUpdate) can't drift from sw.ts's message listener with
// a typo'd literal. The waiting worker activates on it unconditionally: the page first waits for the
// active worker to report no streams (SW_MSG_ACTIVE_STREAMS).
export const SW_SKIP_WAITING_MESSAGE = "SKIP_WAITING"

// How long the page lets a registered-but-unclaimed worker finish taking control. A page is uncontrolled for a moment
// after every install and update, so this is the ordinary first-load state, not an error.
export const SW_CONTROL_TIMEOUT_MS = 5_000

// page → SW: answered on `event.ports[0]` with `{ build: string | null }`, the build the worker was
// built from. Asked of a worker that is not (yet) the page's controller, which `/__sw/version` cannot
// reach: the page's own fetches go to its controller.
export const SW_MSG_BUILD = "FILEN_SW_BUILD"

// Every ack, the preview status answer, the worker's own messages and `/__sw/version` also carry `instance` and
// `startedAt` (sw.ts's own id, for the page's log, lib/sw/instance.ts). An older worker leaves them out and the page
// then logs nothing, so they need no protocol bump. The SW_MSG_BUILD answer does not: it may come from a waiting
// worker, not the one serving the page.

// SW → every window client, `{ type, level, msg }`: one of the worker's own rate-limited diagnostic lines, kept in the
// page's log too, since the worker's ring goes with the restart it would explain. An older page ignores it.
export const SW_MSG_LOG = "FILEN_SW_LOG"
// The page's scope for those lines; its log export drops the copies the worker's own ring still holds.
export const SW_FORWARDED_LOG_SCOPE = "sw-worker"

// page → SW: answered on `event.ports[0]` with `{ active: number }`, the streams the worker is pumping for
// every tab. Asked of the active worker before the waiting one is told to activate: the count lives in the
// worker that serves the downloads, and a waiting worker serves none.
export const SW_MSG_ACTIVE_STREAMS = "FILEN_SW_ACTIVE_STREAMS"

// page → SW: claim the clients in scope that no worker controls. In Firefox a page loads uncontrolled beside an
// active worker after any reload (seen with this cross-origin isolated app), and a hard reload does everywhere;
// every download and stream route needs one.
export const SW_MSG_CLAIM = "FILEN_SW_CLAIM"

// page → SW: answered on `event.ports[0]` with the worker's own log ring (LogEntry[]). An older worker never answers,
// which the page's pull treats as no entries, so this needs no protocol bump.
export const SW_MSG_DUMP_LOGS = "FILEN_SW_DUMP_LOGS"

// ── Download route (SW-hosted trimmed SDK stream) ───────────────────────────────────────────────
// Virtual URL the SW answers with a streamed, attachment-forced file download. The `<id>` is an
// opaque per-download token (crypto.randomUUID) — NEVER key material (secrets cross only via
// the postMessage channels below, never a URL/query/log).
export const SW_DOWNLOAD_PREFIX = "/sw/download/"

// page → SW postMessage types. The StringifiedClient (decrypted key material) and the resolved
// AnyFile cross ONLY through these structured-clone messages (never a URL/query/log). Each carries a
// MessagePort in `event.ports[0]` for its ACK.
export const SW_MSG_INIT_CLIENT = "FILEN_SW_INIT_CLIENT"
export const SW_MSG_REGISTER_DOWNLOAD = "FILEN_SW_REGISTER_DOWNLOAD"
// Same secrets-never-in-a-URL rule as SW_MSG_REGISTER_DOWNLOAD — the AnyItemWithContext[] (each item's
// own decrypted meta/key material) crosses ONLY through this structured-clone postMessage, never a
// URL/query/log. No `size`: a freshly-generated zip's total byte count isn't known upfront.
export const SW_MSG_REGISTER_ZIP_DOWNLOAD = "FILEN_SW_REGISTER_ZIP_DOWNLOAD"
// A download whose bytes the page produces (an archive entry, which only the page's SDK can read): the
// message transfers a ReadableStream the worker only pipes, so no session Client is needed or asked for.
// One-shot: the first GET takes it, Range ignored, and any later GET finds it gone.
export const SW_MSG_REGISTER_STREAM_DOWNLOAD = "FILEN_SW_REGISTER_STREAM_DOWNLOAD"
// Same cross-only-via-structured-clone-postMessage rule, registering an INLINE (non-attachment)
// stream instead — the `<video>`/`<audio>`/`<img>` preview route. `contentType` is the caller's own
// allowlist-checked claim (features/preview/lib/mediaType.ts's allowedMediaContentType); the SW re-validates
// it independently at serve time (isAllowedInlineContentType below) rather than trusting the message,
// so a compromised/buggy sender can never force an arbitrary inline Content-Type through.
export const SW_MSG_REGISTER_PREVIEW = "FILEN_SW_REGISTER_PREVIEW"
// The same inline route for a file only the page's SDK worker can read (a public link's, read without a
// session): `port` (transferred in the message) is the reading end of a range port that worker serves
// (lib/media/rangePort.ts), and the message holds only the file's name, size and contentType. No key, no
// link secret and no Client cross: the worker answers each Range request by reading through the port, and
// a port whose serving side went away answers 404, so the page registers again.
//
// Each port registration carries a `generation`, larger than any the page sent for that id before: two
// registrations of one id can arrive out of order (each waits on the SDK worker first), and the worker never
// lets an older one replace a newer, nor one a release has already covered. It acks such a registration
// with SW_ERROR_SUPERSEDED and closes its port.
export const SW_MSG_REGISTER_PORT_PREVIEW = "FILEN_SW_REGISTER_PORT_PREVIEW"
// Either preview registration may carry `pieceBytes`, how much one request of a media element is answered with: an
// audio player sizes it by the track's bitrate (sw/range.ts). The worker clamps it to whole SDK chunks within its
// bounds, and without it pieces by the content type.
export const SW_ERROR_SUPERSEDED = "superseded"
// page → SW, `{ type, id }`, answered on `event.ports[0]` with `{ status }`: whether the worker can still
// serve preview `id`, read from its registry alone (no port read, no SDK call, no network). "present": it
// can; "missing": it holds no such registration (never made, released, evicted, or lost to a restart);
// "lost": it holds it but its read path is gone (a port whose serving side went away, or a session preview
// with no session Client). The page reads "unknown" where it could not ask: a controller older than this
// protocol, which serves the stream as before and has no answer to give.
export const SW_MSG_PREVIEW_STATUS = "FILEN_SW_PREVIEW_STATUS"
export type PreviewStreamStatus = "present" | "missing" | "lost" | "unknown"
// A preview registration's optional `bucket`, each with its own ceiling so one kind never crowds out
// another: "player" for inline playback (a video or audio element, paused for any length of time),
// "transient" for a short-lived use (a thumbnail's frame). Without one, the entry shares the downloads'.
export const SW_PREVIEW_BUCKET_PLAYER = "player"
export const SW_PREVIEW_BUCKET_TRANSIENT = "transient"
// page → SW, no ack: the page is done with a preview registration (a thumbnail's one frame), so its entry
// (decrypted key material) leaves the registry now rather than waiting to be crowded out. A stream already
// running from it keeps its own handles and ends on its own (a port-backed entry closes its port after it).
// A port registration's release may carry the latest `generation` the page made for the id: one of those
// still on its way is refused when it lands.
export const SW_MSG_RELEASE_PREVIEW = "FILEN_SW_RELEASE_PREVIEW"
// SW → every window client, `{ type, id }`: a range request for preview `id` was answered 404 (the worker
// lost the registration, or its port's server went away). WebKit retries such a request for ever without a
// MediaError, so the page hears it here and recovers at once. Sent at most once per id per
// SW_STREAM_GONE_INTERVAL_MS; the id is the URL's own path segment, nothing secret. Also carries `session`, whether
// the worker holds a session Client (absent from an older worker); without one the page hands it over again.
export const SW_MSG_STREAM_GONE = "FILEN_SW_STREAM_GONE"
export const SW_STREAM_GONE_INTERVAL_MS = 2_000
// SW → the window that asked (every window when it cannot be found), `{ type, id, session }` and a port: a range
// request for preview `id` found no registration (`session` false: nor a session Client), which a restarted worker
// has lost. The page that registered `id` answers `{ state: "healing" }` at once and re-sends the registration (the
// session first when `session` is false), then `{ state: "done", ok }`; any other page answers `{ state: "unknown" }`.
// The request waits for that, up to SW_REREGISTER_ANSWER_MS for the first answer and SW_REREGISTER_DONE_MS for the
// last, then is served, or answered 404 as before. A page older than this message never answers: its 404 only comes
// later. No protocol bump: either side without it behaves as before.
export const SW_MSG_REREGISTER = "FILEN_SW_REREGISTER"
// A session handover or a registration again this soon after SW_MSG_LOGOUT is refused from the windows open at it: a tab
// that had not heard of the sign-out yet must not put the session back. A window loaded since goes through, and a
// LOGOUT carrying `refuse: false` (a sign-in redoing an interrupted sign-out's wipes) refuses nothing.
export const SW_LOGOUT_REFUSAL_MS = 10_000
export const SW_REREGISTER_ANSWER_MS = 2_500
// Covers a cold worker's session handover (SW_INIT_CLIENT_TIMEOUT_MS's 15-20 s on a slow CPU).
export const SW_REREGISTER_DONE_MS = 30_000
// SW → every window client, `{ type, id }`: a response for inline preview `id` enqueued the file's last byte without
// error. An image that fails after it had every byte failed in its decoder, not on the network, and no retry of the
// same bytes changes that. The id is the URL's own path segment, nothing secret.
export const SW_MSG_PREVIEW_DELIVERED = "FILEN_SW_PREVIEW_DELIVERED"
// SW → the requesting window, `{ type, id, bytes }`: the first SW_PREVIEW_HEAD_BYTES (or the whole file, if shorter)
// of an inline response from byte 0 for preview `id` of a type that may animate (previewHeadPosted), as the response
// read them. The page tells a still from an animation by them without a read of its own.
export const SW_MSG_PREVIEW_HEAD = "FILEN_SW_PREVIEW_HEAD"
export const SW_PREVIEW_HEAD_BYTES = 64 * 1024
const PREVIEW_HEAD_TYPES: ReadonlySet<string> = new Set(["image/gif", "image/png", "image/apng", "image/webp", "image/avif"])

export function previewHeadPosted(contentType: string): boolean {
	return PREVIEW_HEAD_TYPES.has(contentType.toLowerCase().trim())
}
// Ack error a registration answers with when the worker holds no session Client. An idle worker is
// terminated and restarts with empty module globals, so the handed-over Client is gone while the page's
// handoff memo still believes otherwise — the page heals on this by re-handing the session over and
// retrying once (features/drive/lib/saveDownload.ts's registerWithSw). Anything the SW registered before
// that restart is gone too, which is why the acks must never blindly report ok.
export const SW_ERROR_NO_CLIENT = "no-client"
// page → SW logout signal: nulls the reconstructed Client and clears the pending-downloads map so no
// decrypted key material survives sign-out inside the worker. Sent (and acked) from runLogout before
// the page reload.
export const SW_MSG_LOGOUT = "FILEN_SW_LOGOUT"

// page → SW, sent once a download is registered and before its navigation: `event.ports[0]` is the port the
// SW reports that download's SwDownloadStatus on (no ack). The browser's download manager owns the save
// once the navigation starts, so this is the page's only way to learn how it ended.
export const SW_MSG_WATCH_DOWNLOAD = "FILEN_SW_WATCH_DOWNLOAD"
// page → SW: cut a watched download's stream off (the transfer row's Cancel). Reported back as a
// Cancelled failure.
export const SW_MSG_CANCEL_DOWNLOAD = "FILEN_SW_CANCEL_DOWNLOAD"

// What the SW reports on a watched download's port. `total` is null while unknown (a zip's grows as the
// SDK walks its items). A cancel, from the page or the browser's own download UI, is a failure of kind
// "Cancelled".
// `retry`: where the SDK holds the download on the network; absent while it moves.
// `saving`: the browser was handed the first bytes, so the navigation has become a download that a later one leaves
// alone. Neither the byte count (the SDK counts what it still buffers) nor `reading` says so. An older worker leaves it
// out, and the page then waits longer before its next download, so it needs no protocol bump.
export type SwDownloadStatus =
	| { type: "progress"; bytes: number; total: number | null; retry?: TransferRetryState; saving?: true }
	| { type: "reading" }
	| { type: "done" }
	| { type: "failed"; error: ErrorDTO }

// A streaming download repeats its latest progress this often even when no byte moved, and the page
// fails a watched download that stays silent for SW_DOWNLOAD_STALL_MS: a worker the browser terminated
// mid-stream sends nothing at all.
export const SW_DOWNLOAD_HEARTBEAT_MS = 5_000
export const SW_DOWNLOAD_STALL_MS = 30_000

// Sent by the page to the worker itself (never over a port) while any watched download streams or a player is mounted.
// A whole download is one fetch event: Chromium can stop a worker whose event runs past 5 minutes, so the worker lets go
// of it early, and Firefox terminates a worker about a minute after its last event even with waitUntil pending. A
// client's message is an event that restarts the idle timeout, and the worker holds it for a bounded time while a stream
// runs, since a hidden tab's timer may fire only once a minute.
export const SW_MSG_KEEPALIVE = "FILEN_SW_KEEPALIVE"
export const SW_KEEPALIVE_MS = 10_000

// page → SW, no port and no payload: the page's network state changed. Chromium fires no online or offline event in a
// worker, so the worker reads its own navigator.onLine again. An older worker ignores it, so it needs no protocol bump.
export const SW_MSG_NETWORK = "FILEN_SW_NETWORK"

// How long the page waits for a message's ack before rejecting, so a wedged worker cannot hold a caller
// forever.
export const SW_REQUEST_TIMEOUT_MS = 15_000

// INIT_CLIENT's own bound: a cold worker compiles and instantiates the SDK wasm before it can reply, which
// takes 15-20 s on a slow CPU. Giving up sooner abandons a worker that is about to answer, and the preview
// that asked falls back to downloading the whole file into memory.
export const SW_INIT_CLIENT_TIMEOUT_MS = 60_000

// ── Inline-preview Content-Type allowlist ───────────────────────────────────────────────────────
// The SW's inline route (SW_MSG_REGISTER_PREVIEW) only ever serves a Content-Type the shared allowlist
// accepts. Used by the page-side gate (features/preview/lib/mediaType.ts's allowedMediaContentType, which
// decides what to even attempt registering) and by the SW's own independent re-check in sw.ts (defense in
// depth: the SW re-validates whatever contentType it actually received over postMessage).
export { isAllowedInlineContentType } from "@filen/shared/inlineContentType"
